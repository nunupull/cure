import path from 'node:path';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import {
  buildFtsMatchQuery,
  fuseRrf,
  restoreFtsText,
  tokenizeForFts,
  type SearchHit
} from '@cure/core';
import type { SqlitePool } from '../db/pool';
import { isValidVaultBlobId } from '../blobProtocol';
import type { LocalEmbeddingIndexer } from '../embeddings';
import type { NativeOcrService } from '../ocr';
import { normalizeSourceKind, safeParseJsonRow } from '../vaultRepository';
import type {
  OcrPageResultPayload,
  OcrWordBoxPayload,
  SourceSearchHit
} from '../../shared/ipc';
import {
  extractAffectedSourceIdsFromCommit,
  extractAffectedSourceIdsFromRemoteOps,
  getIndexedPdfPageCount,
  indexPdfPagesInSourceFts,
  syncSourceAndAnnotationFtsInDb
} from './sourceFtsIndexer';

export {
  extractAffectedSourceIdsFromCommit,
  extractAffectedSourceIdsFromRemoteOps,
  getIndexedPdfPageCount,
  indexPdfPagesInSourceFts,
  syncSourceAndAnnotationFtsInDb
};

export interface RegisterSearchOcrIpcDeps {
  ipcMain: Pick<IpcMain, 'handle'>;
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  getPool: () => SqlitePool;
  blobsDir: string;
  ocrService: NativeOcrService;
  embeddingIndexer: LocalEmbeddingIndexer;
}

export function registerSearchOcrIpc(deps: RegisterSearchOcrIpcDeps): void {
  const { ipcMain, isTrustedSender, getPool, blobsDir, ocrService, embeddingIndexer } = deps;

  ipcMain.handle('cure:search:leaves', async (event, query: string, limit = 30): Promise<SearchHit[]> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const trimmed = String(query ?? '').trim();
    if (!trimmed) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const fetchLimit = Math.min(200, safeLimit * 2);
    const match = buildFtsMatchQuery(trimmed);

    const ftsCandidatesLimit = Math.min(256, fetchLimit + 16);
    const [ftsHits, semHits] = await Promise.all([
      match
        ? getPool()
            .query<{ leaf_id: string; title: string; snip: string; rank: number }>(
              `WITH top_fts AS (
                 SELECT leaf_id,
                        replace(snippet(search_fts, 2, '[[', ']]', '…', 24), 'ㅤ', '') AS snip,
                        bm25(search_fts, 0.0, 6.0, 1.0) AS rank
                   FROM search_fts
                  WHERE search_fts MATCH ?
                  ORDER BY rank ASC
                  LIMIT ?
               )
               SELECT l.id AS leaf_id, l.title AS title, top_fts.snip AS snip, top_fts.rank AS rank
                 FROM top_fts
                 JOIN leaves l ON l.id = top_fts.leaf_id
                WHERE l.deleted_at_hlc IS NULL
                ORDER BY top_fts.rank ASC
                LIMIT ?`,
              [match, ftsCandidatesLimit, fetchLimit]
            )
            .then((rows) =>
              rows.map((r) => ({
                leafId: r.leaf_id,
                title: r.title,
                snippet: restoreFtsText(r.snip ?? ''),
                rank: Number(r.rank)
              }))
            )
        : Promise.resolve<SearchHit[]>([]),
      // Return Stage-1 FTS5 immediately (< 10ms) without blocking on 1,500ms HTTP /embeddings;
      // cached query vectors fuse synchronously against the contiguous Float32Array slab.
      typeof embeddingIndexer.searchSemanticNonBlocking === 'function'
        ? embeddingIndexer.searchSemanticNonBlocking(trimmed, fetchLimit, 0)
        : embeddingIndexer.searchSemantic(trimmed, fetchLimit, 1500)
    ]);

    if (semHits.length === 0) return ftsHits.slice(0, safeLimit);

    const fused = fuseRrf(
      ftsHits.map((h) => ({ id: h.leafId })),
      semHits.map((h) => ({ id: h.leafId })),
      { k: 60 }
    ).slice(0, safeLimit);

    const ftsById = new Map(ftsHits.map((h) => [h.leafId, h]));
    const missingIds = fused.map((f) => f.id).filter((id) => !ftsById.has(id));
    const extraById = new Map<string, { title: string; plain_text: string }>();
    if (missingIds.length > 0) {
      const extraRows = await getPool().query<{ id: string; title: string; plain_text: string }>(
        `SELECT id, title, plain_text FROM leaves WHERE id IN (${missingIds.map(() => '?').join(',')}) AND deleted_at_hlc IS NULL`,
        missingIds
      );
      for (const r of extraRows) {
        extraById.set(r.id, { title: String(r.title), plain_text: String(r.plain_text ?? '') });
      }
    }

    const out: SearchHit[] = [];
    for (const entry of fused) {
      const hit = ftsById.get(entry.id);
      if (hit) out.push({ ...hit, rank: -entry.score });
      else {
        const extra = extraById.get(entry.id);
        if (!extra) continue;
        out.push({
          leafId: entry.id,
          title: extra.title,
          snippet: extra.plain_text.replace(/\s+/g, ' ').trim().slice(0, 110),
          rank: -entry.score
        });
      }
    }
    return out;
  });

  ipcMain.handle('cure:search:sources', async (event, query: string, limit = 12): Promise<SourceSearchHit[]> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const match = buildFtsMatchQuery(String(query ?? ''));
    if (!match) return [];
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const sourceFetchLimit = Math.min(160, safeLimit * 3);
    const rows = await getPool().query<{
      source_id: string; page: string | number; title: string; kind: string; snip: string; rank: number;
    }>(
      `WITH top_src_fts AS (
         SELECT source_id,
                CAST(page AS INTEGER) AS page,
                replace(snippet(source_fts, 3, '[[', ']]', '…', 24), 'ㅤ', '') AS snip,
                bm25(source_fts, 0.0, 0.0, 4.0, 1.0) AS rank
           FROM source_fts
          WHERE source_fts MATCH ?
          ORDER BY rank ASC
          LIMIT ?
       )
       SELECT s.id AS source_id,
              top_src_fts.page AS page,
              s.title AS title,
              s.kind AS kind,
              top_src_fts.snip AS snip,
              top_src_fts.rank AS rank
         FROM top_src_fts
         JOIN sources s ON s.id = top_src_fts.source_id
        WHERE s.deleted_at_hlc IS NULL
        ORDER BY top_src_fts.rank ASC
        LIMIT ?`,
      [match, sourceFetchLimit + 16, sourceFetchLimit]
    );
    const seen = new Set<string>();
    const out: SourceSearchHit[] = [];
    for (const r of rows) {
      const pageNum = Math.max(0, Number.parseInt(String(r.page), 10) || 0);
      const dedupeKey = `${r.source_id}:${pageNum}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        sourceId: String(r.source_id),
        title: String(r.title),
        kind: normalizeSourceKind(r.kind),
        page: pageNum,
        snippet: restoreFtsText(r.snip ?? ''),
        rank: Number(r.rank)
      });
      if (out.length >= safeLimit) break;
    }
    return out;
  });

  ipcMain.handle('cure:search:pdf-indexed-count', async (event, sourceId: string): Promise<number> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getIndexedPdfPageCount(getPool(), sourceId);
  });

  ipcMain.handle(
    'cure:search:index-pdf-pages',
    async (
      event,
      params: { sourceId: string; pages: Array<{ page: number; text: string }> }
    ): Promise<{ indexedPages: number }> => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      return indexPdfPagesInSourceFts(getPool(), params);
    }
  );

  ipcMain.handle('cure:ocr:status', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return ocrService.getStatus();
  });

  ipcMain.handle(
    'cure:ocr:get-page',
    async (event, sourceId: string, page: number): Promise<OcrPageResultPayload | null> => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const sid = String(sourceId ?? '').trim();
      const pageNum = Math.floor(Number(page) || 0);
      if (!sid || pageNum < 1) return null;
      const rows = await getPool().query<{ lang: string; text: string; words_json: string }>(
        'SELECT lang, text, words_json FROM source_page_ocr WHERE source_id = ? AND page = ?',
        [sid, pageNum]
      );
      if (!rows[0]) return null;
      return {
        ok: true,
        lang: String(rows[0].lang ?? ''),
        text: String(rows[0].text ?? ''),
        words: safeParseJsonRow<OcrWordBoxPayload[]>(rows[0].words_json, []),
        cached: true
      };
    }
  );

  ipcMain.handle(
    'cure:ocr:run-page',
    async (
      event,
      params: { sourceId: string; page: number; pngBase64?: string; pngBytes?: Uint8Array; lang?: string }
    ): Promise<OcrPageResultPayload> => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const sid = String(params?.sourceId ?? '').trim();
      const pageNum = Math.floor(Number(params?.page) || 0);
      if (!sid || pageNum < 1) {
        return { ok: false, lang: '', text: '', words: [], error: '无效的文献标识或页码' };
      }
      const db = getPool();
      const cachedRows = await db.queryOnWriter<{ lang: string; text: string; words_json: string }>(
        'SELECT lang, text, words_json FROM source_page_ocr WHERE source_id = ? AND page = ?',
        [sid, pageNum]
      );
      if (cachedRows[0] && (!params.lang || String(cachedRows[0].lang ?? '') === params.lang)) {
        return {
          ok: true, lang: String(cachedRows[0].lang ?? ''), text: String(cachedRows[0].text ?? ''),
          words: safeParseJsonRow<OcrWordBoxPayload[]>(cachedRows[0].words_json, []), cached: true
        };
      }
      const srcRows = await db.queryOnWriter<{ title: string; deleted_at_hlc: string | null }>(
        'SELECT title, deleted_at_hlc FROM sources WHERE id = ?',
        [sid]
      );
      if (!srcRows[0] || srcRows[0].deleted_at_hlc !== null) {
        return { ok: false, lang: '', text: '', words: [], error: '未找到对应文献' };
      }

      const encodedPng =
        params.pngBytes instanceof Uint8Array && params.pngBytes.byteLength > 0
          ? Buffer.from(params.pngBytes).toString('base64')
          : String(params.pngBase64 ?? '');
      const res = await ocrService.recognizePng(encodedPng, params.lang);
      if (!res.ok) return res;

      const stillExists = await db.queryOnWriter<{ title: string; deleted_at_hlc: string | null }>(
        'SELECT title, deleted_at_hlc FROM sources WHERE id = ?',
        [sid]
      );
      if (!stillExists[0] || stillExists[0].deleted_at_hlc !== null) return res;

      const stmts: Array<{ sql: string; params: unknown[] }> = [
        {
          sql: `INSERT INTO source_page_ocr(source_id, page, lang, text, words_json, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_id, page) DO UPDATE SET
                  lang = excluded.lang, text = excluded.text,
                  words_json = excluded.words_json, updated_at = excluded.updated_at`,
          params: [sid, pageNum, res.lang, res.text, JSON.stringify(res.words), Date.now()]
        },
        {
          sql: 'DELETE FROM source_fts WHERE source_id = ? AND CAST(page AS TEXT) = ?',
          params: [sid, String(pageNum)]
        }
      ];
      if (res.text.trim().length > 0) {
        stmts.push({
          sql: 'INSERT INTO source_fts(source_id, page, title, body) VALUES (?, ?, ?, ?)',
          params: [sid, String(pageNum), tokenizeForFts(String(stillExists[0].title)), tokenizeForFts(res.text)]
        });
      }
      await db.execute(stmts);
      return res;
    }
  );

  ipcMain.handle(
    'cure:ocr:image-blob',
    async (event, blobId: string): Promise<OcrPageResultPayload> => {
      if (!isTrustedSender(event) || !isValidVaultBlobId(String(blobId ?? ''))) {
        return { ok: false, lang: '', text: '', words: [], error: '无效的图片标识' };
      }
      return ocrService.recognizeFile(path.join(blobsDir, blobId));
    }
  );

  ipcMain.handle('cure:embed:status', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return embeddingIndexer.getStatus();
  });

  ipcMain.handle('cure:embed:rebuild', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return embeddingIndexer.indexDirtyLeaves();
  });
}

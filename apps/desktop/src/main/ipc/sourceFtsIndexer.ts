import { markdownToPlainText, tokenizeForFts } from '@cure/core';
import type { SqlitePool } from '../db/pool';
import type { IncomingRemoteOp } from '../syncRepository';
import type { FieldMutation, UpsertEntityPayload } from '../../shared/ipc';

function cleanAnnotationSearchText(quote: string, note: string): string {
  const withoutBlobUrl = String(quote ?? '').replace(
    /!\[([^\]]*)\]\(cure-blob:\/\/[^)]+\)/gi,
    '$1'
  );
  return `${withoutBlobUrl}\n${String(note ?? '')}`.replace(/\s+/g, ' ').trim();
}

export async function extractAffectedSourceIdsFromCommit(
  db: SqlitePool,
  params: { entities?: UpsertEntityPayload[]; fieldOps?: FieldMutation[] }
): Promise<Set<string>> {
  const ids = new Set<string>();
  const annIdsToLookup: string[] = [];
  for (const ent of params.entities ?? []) {
    if (ent.source?.id) ids.add(ent.source.id);
    if (ent.annotation?.sourceId) ids.add(ent.annotation.sourceId);
  }
  for (const op of params.fieldOps ?? []) {
    if (op.entityType === 'source' && op.entityId) ids.add(op.entityId);
    else if (op.entityType === 'annotation' && op.entityId) {
      if (op.field === 'sourceId' && typeof op.value === 'string' && op.value) ids.add(op.value);
      else annIdsToLookup.push(op.entityId);
    }
  }
  if (annIdsToLookup.length > 0) {
    const uniq = [...new Set(annIdsToLookup)];
    const rows = await db.queryOnWriter<{ source_id: string }>(
      `SELECT DISTINCT source_id FROM annotations WHERE id IN (${uniq.map(() => '?').join(',')})`,
      uniq
    );
    for (const r of rows) if (r.source_id) ids.add(String(r.source_id));
  }
  return ids;
}

export async function extractAffectedSourceIdsFromRemoteOps(
  db: SqlitePool,
  ops: ReadonlyArray<IncomingRemoteOp>
): Promise<Set<string>> {
  const ids = new Set<string>();
  const annIds: string[] = [];
  for (const op of ops) {
    if (op.entityType === 'source' && op.entityId) ids.add(op.entityId);
    else if (op.entityType === 'annotation' && op.entityId) annIds.push(op.entityId);
  }
  if (annIds.length > 0) {
    const uniq = [...new Set(annIds)];
    const rows = await db.queryOnWriter<{ source_id: string }>(
      `SELECT DISTINCT source_id FROM annotations WHERE id IN (${uniq.map(() => '?').join(',')})`,
      uniq
    );
    for (const r of rows) if (r.source_id) ids.add(String(r.source_id));
  }
  return ids;
}

export async function syncSourceAndAnnotationFtsInDb(
  db: SqlitePool,
  sourceIds?: Iterable<string>
): Promise<number> {
  const targetIds = sourceIds ? [...new Set([...sourceIds].filter(Boolean))] : null;
  if (targetIds && targetIds.length === 0) return 0;

  const srcRows = targetIds
    ? await db.queryOnWriter<{
        id: string; title: string; content_md: string; excerpt: string;
        author: string; site_name: string; deleted_at_hlc: string | null;
      }>(
        `SELECT id, title, content_md, excerpt, author, site_name, deleted_at_hlc
           FROM sources WHERE id IN (${targetIds.map(() => '?').join(',')})`,
        targetIds
      )
    : await db.queryOnWriter<{
        id: string; title: string; content_md: string; excerpt: string;
        author: string; site_name: string; deleted_at_hlc: string | null;
      }>(
        'SELECT id, title, content_md, excerpt, author, site_name, deleted_at_hlc FROM sources'
      );

  const seenIds = new Set(srcRows.map((r) => String(r.id)));
  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  if (targetIds) {
    for (const id of targetIds) {
      if (!seenIds.has(id)) stmts.push({ sql: 'DELETE FROM source_fts WHERE source_id = ?', params: [id] });
    }
  }

  const activeIds = srcRows.filter((s) => s.deleted_at_hlc === null).map((s) => String(s.id));
  const annsBySource = new Map<string, Array<{ page: number; quote: string; note: string }>>();
  if (activeIds.length > 0) {
    const annRows = await db.queryOnWriter<{
      source_id: string; page: number; quote: string; note: string;
    }>(
      `SELECT source_id, page, quote, note FROM annotations
        WHERE deleted_at_hlc IS NULL AND source_id IN (${activeIds.map(() => '?').join(',')})`,
      activeIds
    );
    for (const a of annRows) {
      const sid = String(a.source_id);
      const list = annsBySource.get(sid) ?? [];
      list.push({ page: Math.max(0, Math.floor(Number(a.page) || 0)), quote: a.quote, note: a.note });
      annsBySource.set(sid, list);
    }
  }

  let indexedCount = 0;
  for (const src of srcRows) {
    const sid = String(src.id);
    if (src.deleted_at_hlc !== null) {
      stmts.push({ sql: 'DELETE FROM source_fts WHERE source_id = ?', params: [sid] });
      continue;
    }
    // Preserve digital PDF / OCR page rows (page = '1'..'N') while refreshing page='0' and '<p>:ann'
    stmts.push({
      sql: "DELETE FROM source_fts WHERE source_id = ? AND (CAST(page AS TEXT) = '0' OR CAST(page AS TEXT) LIKE '%:ann')",
      params: [sid]
    });

    const titleTok = tokenizeForFts(String(src.title ?? ''));
    const anns = annsBySource.get(sid) ?? [];
    const page0AnnText = anns
      .filter((a) => a.page === 0)
      .map((a) => cleanAnnotationSearchText(a.quote, a.note))
      .filter(Boolean)
      .join('\n');
    const docBody = [
      markdownToPlainText(String(src.content_md || src.excerpt || '')),
      String(src.author ?? '').trim(),
      String(src.site_name ?? '').trim(),
      page0AnnText
    ]
      .filter(Boolean)
      .join('\n')
      .trim();

    if (String(src.title ?? '').trim() || docBody) {
      stmts.push({
        sql: "INSERT INTO source_fts(source_id, page, title, body) VALUES (?, '0', ?, ?)",
        params: [sid, titleTok, tokenizeForFts(docBody)]
      });
      indexedCount += 1;
    }

    const byPage = new Map<number, string[]>();
    for (const a of anns) {
      if (a.page <= 0) continue;
      const cleaned = cleanAnnotationSearchText(a.quote, a.note);
      if (!cleaned) continue;
      const arr = byPage.get(a.page) ?? [];
      arr.push(cleaned);
      byPage.set(a.page, arr);
    }
    for (const [pageNum, texts] of byPage) {
      stmts.push({
        sql: 'INSERT INTO source_fts(source_id, page, title, body) VALUES (?, ?, ?, ?)',
        params: [sid, `${pageNum}:ann`, titleTok, tokenizeForFts(texts.join('\n'))]
      });
      indexedCount += 1;
    }
  }

  if (stmts.length > 0) await db.execute(stmts);
  return indexedCount;
}

export async function getIndexedPdfPageCount(db: SqlitePool, sourceId: string): Promise<number> {
  const sid = String(sourceId ?? '').trim();
  if (!sid) return 0;
  const rows = await db.query<{ cnt: number }>(
    "SELECT COUNT(DISTINCT CAST(page AS INTEGER)) AS cnt FROM source_fts WHERE source_id = ? AND CAST(page AS INTEGER) > 0 AND CAST(page AS TEXT) NOT LIKE '%:ann'",
    [sid]
  );
  return Number(rows[0]?.cnt ?? 0);
}

export async function indexPdfPagesInSourceFts(
  db: SqlitePool,
  params: { sourceId: string; pages: ReadonlyArray<{ page: number; text: string }> }
): Promise<{ indexedPages: number }> {
  const sid = String(params?.sourceId ?? '').trim();
  if (!sid || !Array.isArray(params.pages) || params.pages.length === 0) return { indexedPages: 0 };
  const srcRows = await db.queryOnWriter<{ title: string; deleted_at_hlc: string | null }>(
    'SELECT title, deleted_at_hlc FROM sources WHERE id = ? LIMIT 1',
    [sid]
  );
  if (!srcRows[0] || srcRows[0].deleted_at_hlc !== null) return { indexedPages: 0 };
  const titleTok = tokenizeForFts(String(srcRows[0].title ?? ''));
  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  let indexedPages = 0;
  for (const item of params.pages) {
    const pageNum = Math.floor(Number(item?.page) || 0);
    if (pageNum < 1 || pageNum > 20_000) continue;
    const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim();
    stmts.push({
      sql: 'DELETE FROM source_fts WHERE source_id = ? AND CAST(page AS TEXT) = ?',
      params: [sid, String(pageNum)]
    });
    if (text.length > 0) {
      stmts.push({
        sql: 'INSERT INTO source_fts(source_id, page, title, body) VALUES (?, ?, ?, ?)',
        params: [sid, String(pageNum), titleTok, tokenizeForFts(text)]
      });
      indexedPages += 1;
    }
  }
  if (stmts.length > 0) await db.execute(stmts);
  return { indexedPages };
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import {
  extractAffectedSourceIdsFromCommit,
  extractAffectedSourceIdsFromRemoteOps,
  getIndexedPdfPageCount,
  indexPdfPagesInSourceFts,
  registerSearchOcrIpc,
  syncSourceAndAnnotationFtsInDb
} from '../ipc/searchOcrIpc';

function toSqlParams(params?: unknown[]): SQLInputValue[] {
  if (!params || params.length === 0) return [];
  return params.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v instanceof Uint8Array) return v;
    return JSON.stringify(v);
  });
}

describe('v0.5.0 Full-Corpus source_fts Indexing & Multi-Target Auto-Sync Guards', () => {
  let tmpDir = '';
  let rawDb: DatabaseSync | null = null;
  let pool: SqlitePool;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-source-fts-v050-'));
    const db = await openAndMigrateDatabase(path.join(tmpDir, 'cure.db'), 'writer');
    rawDb = db;
    const query = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = []
    ): Promise<T[]> =>
      db
        .prepare(sql)
        .all(...toSqlParams(params))
        .map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];
    pool = {
      query,
      queryOnWriter: query,
      run: async (sql: string, params: unknown[] = []) => {
        const info = db.prepare(sql).run(...toSqlParams(params));
        return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
      },
      execute: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
        if (statements.length === 0) return;
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const s of statements) db.prepare(s.sql).run(...toSqlParams(s.params));
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
    } as unknown as SqlitePool;
  });

  afterEach(() => {
    try { rawDb?.close(); } catch {}
    rawDb = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('indexes digital PDF embedded pages (1..N), imported docs, and pdf_area/text annotations into source_fts without clobbering page text', async () => {
    const now = Date.now();
    await pool.execute([
      {
        sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES ('src-pdf-1', 'pdf', 'Attention Is All You Need', NULL, ?, '', '', '6.12 MB', 15, 'Vaswani et al.', 'NeurIPS 2017', ?, ?, NULL)`,
        params: ['a'.repeat(64), now, now]
      },
      {
        sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES ('src-doc-1', 'docx', '实验方案设计', NULL, ?, '## 样本筛选标准\n\n采用分层随机抽样与双盲对照验证。', '<p>样本筛选</p>', '分层随机抽样', 3, '张伟', '方案.docx', ?, ?, NULL)`,
        params: ['b'.repeat(64), now, now]
      },
      {
        sql: `INSERT INTO annotations(id, source_id, kind, page, rotation, rects_json, quote, note, color, anchor_prefix, anchor_suffix, sort_key, leaf_id, created_at, updated_at, deleted_at_hlc)
              VALUES ('ann-fig-14', 'src-pdf-1', 'pdf_area', 14, 0, '[]', ?, '消融实验关键拐点', 'amber', '', '', '000014:00100:00100', NULL, ?, ?, NULL)`,
        params: [
          `![第 14 页图表摘录](cure-blob://vault/${'c'.repeat(64)})\n\nFigure 7: Multi-head ablation curve`,
          now,
          now
        ]
      }
    ]);

    // 1. Index digital PDF embedded text pages (pages 1, 5, 14)
    const idxRes = await indexPdfPagesInSourceFts(pool, {
      sourceId: 'src-pdf-1',
      pages: [
        { page: 1, text: 'The dominant sequence transduction models are based on complex recurrent networks.' },
        { page: 5, text: 'Scaled Dot-Product Attention divides by square root of dk.' },
        { page: 14, text: 'Appendix visualizations of attention heads in layer 5.' }
      ]
    });
    expect(idxRes.indexedPages).toBe(3);
    expect(await getIndexedPdfPageCount(pool, 'src-pdf-1')).toBe(3);

    // 2. Sync sources + annotations into source_fts (must NOT clobber digital PDF page 5 or 14!)
    await syncSourceAndAnnotationFtsInDb(pool);
    expect(await getIndexedPdfPageCount(pool, 'src-pdf-1')).toBe(3);

    const handlers = new Map<string, (ev: unknown, ...args: unknown[]) => Promise<unknown>>();
    registerSearchOcrIpc({
      ipcMain: { handle: (channel, fn) => { handlers.set(channel, fn as never); } },
      isTrustedSender: () => true,
      getPool: () => pool,
      blobsDir: tmpDir,
      ocrService: { getStatus: async () => ({ available: false, platform: 'win32', lang: null, langs: [] }) } as never,
      embeddingIndexer: { searchSemantic: async () => [], getStatus: () => ({ enabled: false, model: '', indexed: 0, total: 0, indexing: false, lastError: null }), indexDirtyLeaves: async () => ({ indexed: 0, skipped: 0 }) } as never
    });
    const searchSources = (q: string) =>
      handlers.get('cure:search:sources')!({}, q, 12) as Promise<
        Array<{ sourceId: string; page: number; title: string; snippet: string }>
      >;

    // Digital PDF page 5 embedded text hit -> exact page 5 + [[...]] highlight markers
    const hitPage5 = await searchSources('Dot-Product');
    expect(hitPage5).toHaveLength(1);
    expect(hitPage5[0]?.sourceId).toBe('src-pdf-1');
    expect(hitPage5[0]?.page).toBe(5);
    expect(hitPage5[0]?.snippet).toContain('[[');

    // Annotation note & OCR caption on page 14 -> jumps to page 14, zero duplicate (src-pdf-1, 14) rows
    const hitAnnNote = await searchSources('消融实验关键拐点');
    expect(hitAnnNote).toHaveLength(1);
    expect(hitAnnNote[0]?.sourceId).toBe('src-pdf-1');
    expect(hitAnnNote[0]?.page).toBe(14);

    // Page 14 digital PDF text ALSO still intact and deduplicated when both match!
    const hitPage14Text = await searchSources('Appendix');
    expect(hitPage14Text).toHaveLength(1);
    expect(hitPage14Text[0]?.page).toBe(14);

    // Imported Word (.docx) full-text hit -> page 0
    const hitDocx = await searchSources('分层随机抽样');
    expect(hitDocx).toHaveLength(1);
    expect(hitDocx[0]?.sourceId).toBe('src-doc-1');
    expect(hitDocx[0]?.page).toBe(0);

    // Commit & remote op affected source extraction covers annotation field mutations
    const commitTouched = await extractAffectedSourceIdsFromCommit(pool, {
      fieldOps: [
        {
          clientOpId: 'op-1',
          hlc: '00001700000000000:0001:dev',
          entityType: 'annotation',
          entityId: 'ann-fig-14',
          field: 'note',
          value: '补充新的消融结论'
        }
      ]
    });
    expect([...commitTouched]).toEqual(['src-pdf-1']);

    const remoteTouched = await extractAffectedSourceIdsFromRemoteOps(pool, [
      {
        clientOpId: 'rem-1',
        hlc: '00001700000000001:0001:rem',
        entityType: 'annotation',
        entityId: 'ann-fig-14',
        kind: 'field',
        payload: ''
      }
    ]);
    expect([...remoteTouched]).toEqual(['src-pdf-1']);
  });

  it('activates hasActiveTarget() across cure-server, WebDAV, and S3 sessions in syncController', async () => {
    const { syncController } = await import('../../renderer/src/store/syncClient');
    syncController.resetLocalSyncRuntime();
    expect(syncController.hasActiveTarget()).toBe(false);
    expect(syncController.getActiveBackend()).toBe('none');

    // Simulate hydrated WebDAV target (where getSession() is null, previously breaking App.tsx auto-sync!)
    const priv = syncController as unknown as {
      webdavSession: Record<string, unknown> | null;
      s3Session: Record<string, unknown> | null;
    };
    priv.webdavSession = {
      kind: 'webdav',
      url: 'https://dav.jianguoyun.com/dav/',
      remotePath: '/CureSync',
      username: 'researcher@example.com',
      password: 'secret',
      vaultId: 'v-1',
      targetKey: 'webdav:test'
    };
    expect(syncController.getSession()).toBeNull();
    expect(syncController.hasActiveTarget()).toBe(true);
    expect(syncController.getActiveBackend()).toBe('webdav');

    // Simulate hydrated S3 / Cloudflare R2 target
    priv.webdavSession = null;
    priv.s3Session = {
      kind: 's3',
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      bucket: 'cure-vault',
      region: 'auto',
      accessKeyId: 'AKIA123',
      secretAccessKey: 'SECRET',
      keyPrefix: '',
      vaultId: 'v-1',
      targetKey: 's3:test'
    };
    expect(syncController.getSession()).toBeNull();
    expect(syncController.hasActiveTarget()).toBe(true);
    expect(syncController.getActiveBackend()).toBe('s3');

    syncController.resetLocalSyncRuntime();
    expect(syncController.hasActiveTarget()).toBe(false);
  });
});

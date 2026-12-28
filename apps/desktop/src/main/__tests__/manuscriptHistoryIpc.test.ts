import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HlcClock } from '@cure/core';
import type { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import { listLeafRevisions } from '../leafHistory';
import {
  applyRemoteWithHistoryGuard,
  buildManuscriptExportBytes,
  captureCommitLeafHistory,
  registerManuscriptHistoryIpc,
  restoreLeafRevisionInDb
} from '../manuscriptHistoryIpc';
import { applyRemoteOpsInDb } from '../syncRepository';
import { reconcileYjsUpdatesToMarkdown } from '../yjsReconcile';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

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

describe('manuscriptHistoryIpc (Phase 2A native export + non-destructive leaf history & sync-conflict restore)', () => {
  let tmpDir = '';
  let vaultDir = '';
  let blobsDir = '';
  let rawDb: DatabaseSync | null = null;
  let pool: SqlitePool;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-ms-hist-ipc-'));
    vaultDir = path.join(tmpDir, 'vault');
    blobsDir = path.join(vaultDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const db = await openAndMigrateDatabase(path.join(vaultDir, 'cure.db'), 'writer');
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
          for (const s of statements) {
            db.prepare(s.sql).run(...toSqlParams(s.params));
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
    } as unknown as SqlitePool;
    await pool.run("INSERT OR REPLACE INTO vault_meta(key, value) VALUES ('device_id', 'win-pc-1')");
  });

  afterEach(async () => {
    try {
      rawDb?.close();
    } catch {}
    rawDb = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exports .docx, .html, .zip, and .md from live SQLite desk + blobsDir media via cure:manuscript:export', async () => {
    const pngBuf = Buffer.from(TINY_PNG_BASE64, 'base64');
    const blobId = crypto.createHash('sha256').update(pngBuf).digest('hex');
    fs.writeFileSync(path.join(blobsDir, blobId), pngBuf);

    const now = Date.now();
    await pool.execute([
      {
        sql: 'INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at) VALUES (?, ?, ?, ?, 1, 1, ?)',
        params: [blobId, 'image/png', pngBuf.byteLength, 'diagram.png', now]
      },
      {
        sql: 'INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)',
        params: ['desk-1', '空间长文成稿', 'spatial', '{"x":0,"y":0,"zoom":1}', now, now]
      },
      {
        sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, '[]', 'note', 'note', '', '{}', ?, ?, NULL)`,
        params: [
          'leaf-body',
          '核心论点',
          '主正文含架构图',
          `## 核心论点\n\n主正文含架构图：\n\n![架构图](cure-blob://vault/${blobId}?type=image%2Fpng)`,
          now,
          now
        ]
      },
      {
        sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, '[]', 'note', 'note', '', '{}', ?, ?, NULL)`,
        params: ['leaf-aside', '方法旁注', '补充实验边界条件', '补充实验边界条件 & <校验>', now, now]
      },
      {
        sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
              VALUES ('place-body', 'desk-1', 'leaf-body', NULL, 100, 100, 320, 200, 1, 0, 'paper', 'body', 'a0', '', 0, 1, NULL)`
      },
      {
        sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
              VALUES ('place-aside', 'desk-1', 'leaf-aside', NULL, 480, 100, 280, 160, 1, 0, 'amber', 'aside', 'a1', '', 0, 2, NULL)`
      },
      {
        sql: `INSERT INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
              VALUES ('thr-1', 'desk-1', 'reference', 'placement', 'place-body', 'right', 'placement', 'place-aside', 'left', 'smooth', '实验注解', 'ink', '[]', NULL)`
      }
    ]);

    const mdOut = await buildManuscriptExportBytes({
      db: pool,
      blobsDir,
      deskId: 'desk-1',
      format: 'md'
    });
    expect(mdOut.bytes.toString('utf8')).toContain('补充实验边界条件');

    const docxOut = await buildManuscriptExportBytes({
      db: pool,
      blobsDir,
      deskId: 'desk-1',
      format: 'docx',
      suggestedName: '空间长文成稿'
    });
    const docxParts = unzipSync(new Uint8Array(docxOut.bytes));
    expect(Object.keys(docxParts)).toContain('word/document.xml');
    expect(Object.keys(docxParts)).toContain('word/footnotes.xml');
    expect(Object.keys(docxParts).some((k) => k.startsWith('word/media/'))).toBe(true);
    const footnotesXml = Buffer.from(docxParts['word/footnotes.xml']!).toString('utf8');
    expect(footnotesXml).toContain('补充实验边界条件 &amp; &lt;校验&gt;');

    const htmlOut = await buildManuscriptExportBytes({
      db: pool,
      blobsDir,
      deskId: 'desk-1',
      format: 'html'
    });
    const htmlStr = htmlOut.bytes.toString('utf8');
    expect(htmlStr).toContain('data:image/png;base64,');
    expect(htmlStr).toContain('补充实验边界条件 &amp; &lt;校验&gt;');

    const zipOut = await buildManuscriptExportBytes({
      db: pool,
      blobsDir,
      deskId: 'desk-1',
      format: 'zip'
    });
    const zipParts = unzipSync(new Uint8Array(zipOut.bytes));
    expect(Object.keys(zipParts)).toContain('manuscript.md');
    expect(Object.keys(zipParts).some((k) => k.startsWith('assets/'))).toBe(true);

    // Also test registered IPC channel end-to-end with mock save dialog
    const handlers = new Map<string, (ev: unknown, arg: unknown) => Promise<unknown>>();
    const savedFile = path.join(tmpDir, 'exported.docx');
    registerManuscriptHistoryIpc({
      app: { getPath: () => tmpDir },
      dialog: { showSaveDialog: async () => ({ canceled: false, filePath: savedFile }) } as never,
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn as never) },
      isTrustedSender: () => true,
      getMainWindow: () => ({ isDestroyed: () => false }) as never,
      getPool: () => pool,
      vaultDir,
      blobsDir,
      tickHlc: async () => new HlcClock('win-pc-1').tick(),
      onVaultMutated: () => {}
    });

    const exportRes = (await handlers.get('cure:manuscript:export')!(
      {},
      { deskId: 'desk-1', format: 'docx', suggestedName: '测试导出' }
    )) as { saved: boolean; filePath?: string };
    expect(exportRes).toEqual({ saved: true, filePath: savedFile });
    expect(fs.existsSync(savedFile)).toBe(true);
    expect(fs.statSync(savedFile).size).toBeGreaterThan(500);
  });

  it('auto-records pre-edit baseline, sync-conflict snapshots on remote overwrite, line diff, and 1-click Yjs/SQLite restore', async () => {
    const clock = new HlcClock('win-pc-1');
    const now = Date.now();
    await pool.run(
      `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
       VALUES ('leaf-1', '初稿标题', '本地初稿第一段', '## 初稿标题\n\n本地初稿第一段\n保留行', '[]', 'note', 'note', '', '{}', ?, ?, NULL)`,
      [now, now]
    );

    // 1. Commit local edit -> seeds baseline ('初稿标题') + records edited state ('二稿标题')
    const editHlc = clock.tick();
    await captureCommitLeafHistory(
      pool,
      vaultDir,
      {
        fieldOps: [
          {
            clientOpId: 'op-local-1',
            hlc: editHlc,
            entityType: 'leaf',
            entityId: 'leaf-1',
            field: 'contentMd',
            value: '## 二稿标题\n\n本地深入推导段落\n保留行'
          }
        ]
      },
      'before'
    );
    await pool.run('UPDATE leaves SET title = ?, content_md = ? WHERE id = ?', [
      '二稿标题',
      '## 二稿标题\n\n本地深入推导段落\n保留行',
      'leaf-1'
    ]);
    await captureCommitLeafHistory(
      pool,
      vaultDir,
      {
        fieldOps: [
          {
            clientOpId: 'op-local-1',
            hlc: editHlc,
            entityType: 'leaf',
            entityId: 'leaf-1',
            field: 'contentMd',
            value: '## 二稿标题\n\n本地深入推导段落\n保留行'
          }
        ]
      },
      'after'
    );

    // 2. Remote sync arrives with higher HLC overwriting contentMd -> local '二稿标题' promoted/saved as 'sync-conflict'!
    let futureMs = Date.now() + 10_000;
    const remoteClock = new HlcClock('remote-laptop', null, () => {
      futureMs += 1;
      return futureMs;
    });
    const remoteOps = [
      {
        clientOpId: 'remote-op-title',
        hlc: remoteClock.tick(),
        entityType: 'leaf',
        entityId: 'leaf-1',
        kind: 'field',
        payload: Buffer.from(JSON.stringify({ field: 'title', value: '远端覆盖标题' }), 'utf8').toString('base64')
      },
      {
        clientOpId: 'remote-op-md',
        hlc: remoteClock.tick(),
        entityType: 'leaf',
        entityId: 'leaf-1',
        kind: 'field',
        payload: Buffer.from(
          JSON.stringify({ field: 'contentMd', value: '## 远端覆盖标题\n\n远端简短文本\n保留行' }),
          'utf8'
        ).toString('base64')
      }
    ];
    await applyRemoteWithHistoryGuard(pool, vaultDir, remoteOps, () =>
      applyRemoteOpsInDb(pool, clock, remoteOps)
    );

    const revsBeforeRestore = await listLeafRevisions(vaultDir, 'leaf-1', { order: 'desc' });
    const conflictRev = revsBeforeRestore.find((r) => r.source === 'sync-conflict');
    expect(conflictRev).toBeDefined();
    expect(conflictRev?.contentMd).toContain('本地深入推导段落');

    // 3. Restore the sync-conflict revision -> snapshots '远端覆盖标题' as 'restore-backup', updates SQLite + Yjs + sync_outbox!
    let mutatedCalls = 0;
    const restored = await restoreLeafRevisionInDb({
      db: pool,
      vaultDir,
      leafId: 'leaf-1',
      targetRevId: conflictRev!.revId,
      tickHlc: async () => clock.tick(),
      onVaultMutated: () => {
        mutatedCalls += 1;
      }
    });

    expect(mutatedCalls).toBe(1);
    expect(restored.contentMd).toBe('## 二稿标题\n\n本地深入推导段落\n保留行');
    expect(restored.backupRevision.source).toBe('restore-backup');
    expect(restored.backupRevision.contentMd).toContain('远端简短文本');
    expect(restored.yjsUpdateBase64.length).toBeGreaterThan(8);

    // Verify SQLite leaves + yjs_updates + sync_outbox all reflect the restored version
    const dbLeaf = await pool.queryOnWriter<{ title: string; content_md: string }>(
      'SELECT title, content_md FROM leaves WHERE id = ?',
      ['leaf-1']
    );
    expect(dbLeaf[0]?.title).toBe('二稿标题');
    expect(dbLeaf[0]?.content_md).toContain('本地深入推导段落');

    const yjsRows = await pool.queryOnWriter<{ update_blob: Uint8Array }>(
      'SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC',
      ['leaf-1']
    );
    const reconciled = reconcileYjsUpdatesToMarkdown(yjsRows.map((r) => r.update_blob));
    expect(reconciled?.contentMd).toContain('本地深入推导段落');

    const outboxCnt = await pool.queryOnWriter<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM sync_outbox');
    expect(outboxCnt[0]?.cnt).toBeGreaterThanOrEqual(5);
  });

  it('expands cross-desk & unplaced transclusions, compiles citationStyle on .md/.html/.docx, and exports cited-only .bib', async () => {
    const { embedBibMetaInHtml, parseBibTeX } = await import('@cure/core');
    const now = Date.now();
    const parsedBib = parseBibTeX(`
      @inproceedings{vaswani2017attention,
        title = {Attention Is All You Need},
        author = {Vaswani, Ashish and Shazeer, Noam},
        booktitle = {Advances in Neural Information Processing Systems},
        year = {2017}
      }
      @book{uncited2020book,
        title = {Uncited Handbook},
        author = {Doe, Jane},
        publisher = {Academic Press},
        year = {2020}
      }
    `);

    await pool.execute([
      {
        sql: 'INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)',
        params: ['desk-main', '跨白板引用论文', 'spatial', '{"x":0,"y":0,"zoom":1}', now, now]
      },
      {
        sql: 'INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)',
        params: ['desk-other', '实验副白板', 'spatial', '{"x":0,"y":0,"zoom":1}', now, now]
      },
      {
        sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES ('src-vaswani', 'pdf', ?, NULL, NULL, '', ?, '', 15, 'Vaswani, Ashish', 'NeurIPS', ?, ?, NULL)`,
        params: [parsedBib[0]!.title, embedBibMetaInHtml('', parsedBib[0]!), now, now]
      },
      {
        sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES ('src-uncited', 'pdf', ?, NULL, NULL, '', ?, '', 200, 'Doe, Jane', 'Academic Press', ?, ?, NULL)`,
        params: [parsedBib[1]!.title, embedBibMetaInHtml('', parsedBib[1]!), now, now]
      },
      // Off-desk unplaced card containing a section + inline [@citekey]
      {
        sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
              VALUES ('leaf-unplaced', '跨白板定理卡', '跨白板定理正文', ?, '[]', 'note', 'note', '', '{}', ?, ?, NULL)`,
        params: [
          '## 核心引理\n\n注意力权重归一化满足概率单纯形约束 [@vaswani2017attention, p. 5]。\n\n## 无关附录\n\n不应被切片包含。',
          now,
          now
        ]
      },
      // Main-desk body card transcluding `![[跨白板定理卡#核心引理]]`
      {
        sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
              VALUES ('leaf-desk-main', '第一章导论', '导论', ?, '[]', 'note', 'note', '', '{}', ?, ?, NULL)`,
        params: ['主白板导论如下：\n\n![[跨白板定理卡#核心引理]]', now, now]
      },
      {
        sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
              VALUES ('place-main', 'desk-main', 'leaf-desk-main', NULL, 80, 80, 320, 200, 1, 0, 'paper', 'body', 'a0', '', 0, 1, NULL)`
      }
    ]);

    // 1) `.md` export expands off-desk `![[跨白板定理卡#核心引理]]` AND compiles APA 7 citations
    const mdApa = await buildManuscriptExportBytes({
      db: pool,
      blobsDir,
      deskId: 'desk-main',
      format: 'md',
      citationStyle: 'apa7'
    });
    const mdText = mdApa.bytes.toString('utf8');
    expect(mdText).toContain('注意力权重归一化满足概率单纯形约束');
    expect(mdText).not.toContain('不应被切片包含');
    expect(mdText).toContain('(Vaswani & Shazeer, 2017, p. 5)');
    expect(mdText).toContain('## 参考文献');
    expect(mdText).toContain('Vaswani, A., Shazeer, N. (2017). Attention Is All You Need.');

    // 2) `.bib` export includes ONLY `vaswani2017attention` (discovered via transcluded card!) and excludes `uncited2020book`
    const bibOut = await buildManuscriptExportBytes({
      db: pool,
      blobsDir,
      deskId: 'desk-main',
      format: 'bib'
    });
    const bibEntries = parseBibTeX(bibOut.bytes.toString('utf8'));
    expect(bibEntries.map((e) => e.citekey)).toEqual(['vaswani2017attention']);
  });
});

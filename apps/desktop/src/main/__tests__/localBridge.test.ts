import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createAcademicYjsCodec, embedBibMetaInHtml, parseBibTeX } from '@cure/core';
import type { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import { indexPdfPagesInSourceFts } from '../ipc/searchOcrIpc';
import {
  createMainOperationAdapter,
  getExtendedMcpTools,
  invokeExtendedOperation,
  resolveLocalCliMcpEntryPath
} from '../localBridge';

function toSqlParams(params?: unknown[]): SQLInputValue[] {
  if (!params || params.length === 0) return [];
  return params.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v instanceof Uint8Array ? v : JSON.stringify(v);
  });
}

describe('v0.6.0 localBridge Causal Academic Yjs Writes & Literature Grounding Tools', () => {
  let tmpDir = '';
  let rawDb: DatabaseSync | null = null;
  let pool: SqlitePool;
  let externalChangeCount = 0;

  beforeEach(async () => {
    externalChangeCount = 0;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-local-bridge-v060-'));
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

  it('appends causal yjs_updates and sync_outbox yjs_update ops on createLeaf & updateLeaf without wiping CRDT history', async () => {
    const adapter = createMainOperationAdapter({
      getPool: () => pool,
      getMainWindow: () => null,
      notifyExternalChange: () => { externalChangeCount += 1; }
    });
    const codec = createAcademicYjsCodec(Y);
    const figHash = 'a'.repeat(64);
    const initialMd = [
      '## 注意力消融总结',
      '',
      '核心复杂度对比如 [@vaswani2017, p. 5] 所示：',
      '',
      '| 层类型 | 每层复杂度 |',
      '| :--- | ---: |',
      '| Self-Attention | $O(n^2 \\cdot d)$ |',
      '',
      `![架构图](cure-blob://vault/${figHash})`,
      '',
      '![[方法论卡片#实验设置]]'
    ].join('\n');

    const created = await adapter.createLeaf({
      contentMd: initialMd,
      createdBy: 'ai',
      tags: ['实验/消融']
    });
    expect(created.leafId).toMatch(/^leaf-/);
    expect(externalChangeCount).toBe(1);

    const updates1 = await pool.query<{ update_blob: Uint8Array }>(
      'SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC',
      [created.leafId]
    );
    expect(updates1).toHaveLength(1);

    const outbox1 = await pool.query<{ kind: string; entity_id: string }>(
      "SELECT kind, entity_id FROM sync_outbox WHERE entity_id = ? AND kind = 'yjs_update'",
      [created.leafId]
    );
    expect(outbox1).toHaveLength(1);

    // Update the card via AI/bridge — must APPEND a second causal Yjs update (never DELETE!)
    const updatedMd = `${initialMd}\n\n> [!IMPORTANT] 结论\n> 多头注意力显著提升长程依赖建模。`;
    const updRes = await adapter.updateLeaf({ leafId: created.leafId, contentMd: updatedMd });
    expect(updRes.ok).toBe(true);
    expect(externalChangeCount).toBe(2);

    const updates2 = await pool.query<{ update_blob: Uint8Array }>(
      'SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC',
      [created.leafId]
    );
    expect(updates2).toHaveLength(2);

    const outbox2 = await pool.query<{ kind: string }>(
      "SELECT kind FROM sync_outbox WHERE entity_id = ? AND kind = 'yjs_update'",
      [created.leafId]
    );
    expect(outbox2).toHaveLength(2);

    const reconciled = codec.reconcileYjsUpdatesToMarkdown(
      updates2.map((r) => new Uint8Array(r.update_blob))
    );
    expect(reconciled).not.toBeNull();
    expect(reconciled?.contentMd).toContain('[@vaswani2017, p. 5]');
    expect(reconciled?.contentMd).toContain('Self-Attention');
    expect(reconciled?.contentMd).toContain(`cure-blob://vault/${figHash}`);
    expect(reconciled?.contentMd).toContain('![[方法论卡片#实验设置]]');
    expect(reconciled?.contentMd).toContain('[!IMPORTANT]');
  });

  it('exposes search_sources (source_fts + @citekey) and get_source_annotations + resolved CLI MCP path', async () => {
    const now = Date.now();
    const [bibMeta] = parseBibTeX(`
      @inproceedings{vaswani2017attention,
        title = {Attention Is All You Need},
        author = {Vaswani, Ashish and Shazeer, Noam},
        booktitle = {NeurIPS},
        year = {2017}
      }
    `);
    expect(bibMeta).toBeDefined();

    await pool.execute([
      {
        sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES ('src-attn', 'pdf', 'Attention Is All You Need', NULL, ?, '', ?, 'Transformer architecture', 15, 'Ashish Vaswani, Noam Shazeer', 'NeurIPS', ?, ?, NULL)`,
        params: ['f'.repeat(64), embedBibMetaInHtml('', bibMeta!), now, now]
      },
      {
        sql: `INSERT INTO annotations(id, source_id, kind, page, rotation, rects_json, quote, note, color, anchor_prefix, anchor_suffix, sort_key, leaf_id, created_at, updated_at, deleted_at_hlc)
              VALUES ('ann-p5', 'src-attn', 'pdf_text', 5, 0, '[]', 'Scaled Dot-Product Attention divides by sqrt(dk)', '缩放因子防止梯度消失', 'amber', '', '', '000005:00100:00100', NULL, ?, ?, NULL)`,
        params: [now, now]
      }
    ]);
    await indexPdfPagesInSourceFts(pool, {
      sourceId: 'src-attn',
      pages: [{ page: 5, text: 'Scaled Dot-Product Attention divides dot products by sqrt(dk).' }]
    });

    const adapter = createMainOperationAdapter({
      getPool: () => pool,
      getMainWindow: () => null,
      notifyExternalChange: () => {}
    });

    const mcpNames = getExtendedMcpTools().map((t) => t.name);
    expect(mcpNames).toContain('search_sources');
    expect(mcpNames).toContain('get_source_annotations');

    const pageHits = (await invokeExtendedOperation(
      'search_sources',
      { query: 'Dot-Product', limit: 5 },
      { actor: 'ai', adapter }
    )) as Array<{ sourceId: string; citekey: string; page: number; snippet: string }>;
    expect(pageHits).toHaveLength(1);
    expect(pageHits[0]?.sourceId).toBe('src-attn');
    expect(pageHits[0]?.citekey).toBe('vaswani2017attention');
    expect(pageHits[0]?.page).toBe(5);

    const citeHits = (await invokeExtendedOperation(
      'search_sources',
      { query: '@vaswani2017attention' },
      { actor: 'ai', adapter }
    )) as Array<{ sourceId: string; citekey: string }>;
    expect(citeHits[0]?.citekey).toBe('vaswani2017attention');

    const annRes = (await invokeExtendedOperation(
      'get_source_annotations',
      { sourceId: 'src-attn', page: 5 },
      { actor: 'ai', adapter }
    )) as {
      source: { citekey: string } | null;
      annotations: Array<{ page: number; note: string }>;
    };
    expect(annRes.source?.citekey).toBe('vaswani2017attention');
    expect(annRes.annotations).toHaveLength(1);
    expect(annRes.annotations[0]?.note).toContain('缩放因子');

    const mcpPath = resolveLocalCliMcpEntryPath();
    expect(mcpPath).not.toContain('/path/to/cure');
    expect(path.isAbsolute(mcpPath)).toBe(true);
  });
});

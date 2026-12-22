import http from 'node:http';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildFtsMatchQuery,
  fuseRrf,
  restoreFtsText,
  tokenizeForFts
} from '@cure/core';
import type { AiConfigPayload } from '../../shared/ipc';
import { DB_MIGRATIONS } from '../db/migrations';
import type { SqlitePool } from '../db/pool';
import { LocalEmbeddingIndexer } from '../embeddings';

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

function createPoolForDb(db: DatabaseSync): SqlitePool {
  const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    return db.prepare(sql).all(...toSqlParams(params)).map((r) => Object.assign({}, r)) as T[];
  };
  return {
    query,
    queryOnWriter: query,
    run: async (sql: string, params: unknown[] = []) => {
      const info = db.prepare(sql).run(...toSqlParams(params));
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },
    execute: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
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
}

function createMigratedDb(maxVersion = Infinity) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const m of DB_MIGRATIONS) {
    if (m.version > maxVersion) break;
    for (const stmt of m.statements) db.exec(stmt);
    db.exec(`PRAGMA user_version = ${m.version}`);
  }
  return { db, pool: createPoolForDb(db) };
}

function vectorFor(text: string): number[] {
  if (/宣纸|松烟|排版|配色/.test(text)) return [0.95, 0.25, 0.05, 0.0];
  if (/SQLite|WAL|数据库|同步/.test(text)) return [0.05, 0.95, 0.2, 0.0];
  if (/OCR|扫描|识别/.test(text)) return [0.0, 0.1, 0.98, 0.15];
  return [0.2, 0.2, 0.2, 0.9];
}

describe('DB migration v3 -> v4 and source_fts', () => {
  it('preserves existing v3 data and adds v4 OCR, source_fts, and embedding tables', () => {
    const { db } = createMigratedDb(3);
    try {
      const now = Date.now();
      db.prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
         VALUES ('leaf-v3', '旧卡片', '既有正文', '既有正文', ?, ?, NULL)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
         VALUES ('src-v3', 'pdf', '旧扫描文献', NULL, NULL, '', '', '', 3, '', '', ?, ?, NULL)`
      ).run(now, now);

      const v4 = DB_MIGRATIONS.find((m) => m.version === 4);
      expect(v4).toBeDefined();
      for (const stmt of v4!.statements) db.exec(stmt);
      db.exec('PRAGMA user_version = 4');

      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(4);
      const leaf = db.prepare('SELECT title FROM leaves WHERE id = ?').get('leaf-v3') as { title: string } | undefined;
      expect(leaf?.title).toBe('旧卡片');

      db.prepare(
        `INSERT INTO source_page_ocr(source_id, page, lang, text, words_json, updated_at)
         VALUES ('src-v3', 2, 'zh-Hans-CN', '墨迹与宣纸肌理', '[]', ?)`
      ).run(now);
      db.prepare('INSERT INTO source_fts(source_id, page, title, body) VALUES (?, ?, ?, ?)').run(
        'src-v3',
        2,
        tokenizeForFts('旧扫描文献'),
        tokenizeForFts('墨迹与宣纸肌理')
      );

      const match = buildFtsMatchQuery('宣纸肌理');
      const rows = db
        .prepare(
          `SELECT s.id AS source_id,
                  CAST(source_fts.page AS INTEGER) AS page,
                  s.title AS title,
                  replace(snippet(source_fts, 3, '[[', ']]', '…', 24), 'ㅤ', '') AS snip,
                  bm25(source_fts, 0.0, 0.0, 4.0, 1.0) AS rank
             FROM source_fts
             JOIN sources s ON s.id = source_fts.source_id
            WHERE source_fts MATCH ? AND s.deleted_at_hlc IS NULL
            ORDER BY rank ASC`
        )
        .all(match) as Array<{ source_id: string; page: number; snip: string }>;

      expect(rows).toHaveLength(1);
      expect(rows[0]?.source_id).toBe('src-v3');
      expect(rows[0]?.page).toBe(2);
      expect(restoreFtsText(rows[0]?.snip ?? '').replaceAll('[[', '').replaceAll(']]', '')).toContain('宣纸');
    } finally {
      db.close();
    }
  });
});

describe('LocalEmbeddingIndexer', () => {
  const servers: http.Server[] = [];
  const dbs: DatabaseSync[] = [];
  const openSockets = new Set<import('node:net').Socket>();

  afterEach(async () => {
    for (const sock of openSockets) sock.destroy();
    openSockets.clear();
    for (const srv of servers.splice(0)) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    for (const db of dbs.splice(0)) db.close();
  });

  async function startServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
  ): Promise<string> {
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
    });
    srv.on('connection', (sock) => {
      openSockets.add(sock);
      sock.on('close', () => openSockets.delete(sock));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    servers.push(srv);
    const addr = srv.address() as { port: number };
    return `http://127.0.0.1:${addr.port}/v1`;
  }

  function baseConfig(baseUrl: string, embeddingModel = 'test-embed'): AiConfigPayload {
    return {
      baseUrl,
      model: 'test-chat',
      embeddingModel,
      apiKey: '',
      maxSteps: 4,
      maxTotalTokens: 4000,
      maxWriteOps: 4
    };
  }

  it('indexes dirty leaves, skips unchanged rows, fuses via RRF, and prunes soft-deleted leaves', async () => {
    let requestCount = 0;
    const baseUrl = await startServer((req, res, body) => {
      requestCount += 1;
      expect(req.url).toBe('/v1/embeddings');
      const parsed = JSON.parse(body) as { input: string[] };
      const data = parsed.input.map((text, index) => ({ index, embedding: vectorFor(text) }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    });

    const { db, pool } = createMigratedDb();
    dbs.push(db);
    const now = Date.now();
    const ins = db.prepare(
      `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`
    );
    ins.run('l-design', '配色笔记', '宣纸与松烟的排版节奏', '宣纸与松烟的排版节奏', now, now);
    ins.run('l-db', '存储记录', 'SQLite WAL 同步协议设计', 'SQLite WAL 同步协议设计', now, now);
    ins.run('l-ocr', '扫描文档', 'Windows OCR 文字识别', 'Windows OCR 文字识别', now, now);

    const indexer = new LocalEmbeddingIndexer(
      () => pool,
      () => baseConfig(baseUrl)
    );
    expect(indexer.isEnabled()).toBe(true);

    const first = await indexer.indexDirtyLeaves();
    expect(first).toEqual({ indexed: 3, skipped: 0 });
    const status = await indexer.getStatus();
    expect(status.indexed).toBe(3);
    expect(status.total).toBe(3);
    expect(status.lastError).toBeNull();

    // Second pass skips unchanged leaves without issuing HTTP calls
    const countAfterFirst = requestCount;
    const second = await indexer.indexDirtyLeaves();
    expect(second).toEqual({ indexed: 0, skipped: 3 });
    expect(requestCount).toBe(countAfterFirst);

    // Semantic search picks l-design first for a 宣纸/松烟 query
    const sem = await indexer.searchSemantic('松烟 排版', 5, 1500);
    expect(sem[0]?.leafId).toBe('l-design');

    // Fusing with a lexical list where l-ocr (low semantic overlap) is #1 and l-design is #2 boosts l-design to #1
    const fused = fuseRrf(
      [{ id: 'l-ocr' }, { id: 'l-design' }],
      sem.map((s) => ({ id: s.leafId })),
      { k: 60 }
    );
    expect(fused[0]?.id).toBe('l-design');

    // Soft-delete excludes immediately and prunes on rebuild
    db.prepare('UPDATE leaves SET deleted_at_hlc = ? WHERE id = ?').run('2026-01-01:0:a', 'l-design');
    const semAfterDel = await indexer.searchSemantic('松烟 排版', 5, 1500);
    expect(semAfterDel.some((h) => h.leafId === 'l-design')).toBe(false);
    await indexer.indexDirtyLeaves();
    const rowCount = (db.prepare('SELECT COUNT(*) AS cnt FROM leaf_embeddings').get() as { cnt: number }).cnt;
    expect(rowCount).toBe(2);
    indexer.dispose();
  });

  it('falls back cleanly to [] on timeout, server error, or empty embeddingModel', async () => {
    let mode: 'ok' | 'hang' | 'error' = 'ok';
    let hits = 0;
    const baseUrl = await startServer((_req, res, body) => {
      hits += 1;
      if (mode === 'hang') return; // intentionally never respond
      if (mode === 'error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      const parsed = JSON.parse(body) as { input: string[] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: parsed.input.map((t, index) => ({ index, embedding: vectorFor(t) })) }));
    });

    const { db, pool } = createMigratedDb();
    dbs.push(db);
    const now = Date.now();
    db.prepare(
      `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
       VALUES ('l-1', '数据库', 'SQLite WAL', 'SQLite WAL', ?, ?, NULL)`
    ).run(now, now);

    // Disabled config makes zero requests
    const disabled = new LocalEmbeddingIndexer(
      () => pool,
      () => baseConfig(baseUrl, '')
    );
    expect(disabled.isEnabled()).toBe(false);
    expect(await disabled.searchSemantic('SQLite', 5, 200)).toEqual([]);
    expect(hits).toBe(0);

    // Index once so searchSemantic does not short-circuit on empty table
    const indexer = new LocalEmbeddingIndexer(
      () => pool,
      () => baseConfig(baseUrl)
    );
    await indexer.indexDirtyLeaves();

    // Hanging server aborts within timeout and returns []
    mode = 'hang';
    const t0 = Date.now();
    const timedOut = await indexer.searchSemantic('SQLite', 5, 150);
    const elapsed = Date.now() - t0;
    expect(timedOut).toEqual([]);
    expect(elapsed).toBeLessThan(1500);

    // HTTP 500 on rebuild sets lastError and search returns []
    mode = 'error';
    db.prepare('UPDATE leaves SET plain_text = ? WHERE id = ?').run('SQLite WAL updated', 'l-1');
    const failed = await indexer.indexDirtyLeaves();
    expect(failed.error).toBeTruthy();
    expect((await indexer.getStatus()).lastError).toBeTruthy();
    expect(await indexer.searchSemantic('SQLite', 5, 300)).toEqual([]);
    indexer.dispose();
  });
});

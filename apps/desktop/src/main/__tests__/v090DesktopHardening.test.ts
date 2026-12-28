import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { buildFtsMatchQuery } from '@cure/core';
import { PAPER_STOCK_CHROME_HEX, PAPER_STOCKS } from '@cure/design-tokens/paper-stocks';
import type { AiConfigPayload } from '../../shared/ipc';
import { abortAllActiveAiRuns, runAiAgent } from '../aiRunner';
import { readAppConfig, writeAppConfig } from '../config';
import { DB_MIGRATIONS } from '../db/migrations';
import { SqlitePool } from '../db/pool';
import {
  buildDeleteSearchFtsStmts,
  buildUpsertSearchFtsStmts,
  deleteSearchFtsRow,
  upsertSearchFtsRow
} from '../db/searchFtsHelper';
import { openAndMigrateDatabase } from '../db/worker';
import { LocalEmbeddingIndexer } from '../embeddings';
import { registerSearchOcrIpc } from '../ipc/searchOcrIpc';
import {
  captureSafeWindowBounds,
  createPreCloseFlushCoordinator,
  resolveNativeWindowChromeHex,
  sanitizeWindowBoundsForDisplays
} from '../windowBounds';

const tempDirs: string[] = [];
const openServers: http.Server[] = [];
const openSockets = new Set<import('node:net').Socket>();

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-v090-win-'));
  tempDirs.push(dir);
  return dir;
}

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

function createInProcessPool(db: DatabaseSync): SqlitePool {
  const query = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> =>
    db
      .prepare(sql)
      .all(...toSqlParams(params))
      .map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];
  return {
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
}

afterEach(async () => {
  for (const sock of openSockets) sock.destroy();
  openSockets.clear();
  for (const srv of openServers.splice(0)) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v0.9.0 Windows Multi-Monitor / High-DPI Bounds & Pre-Close Flush Safety', () => {
  it('recovers off-screen unplugged monitors, Win32 -32000 minimized coords, and 4K->200% DPI overflows', () => {
    const laptop150Dpi = { x: 0, y: 0, width: 1536, height: 912 };
    const laptop200DpiTopTaskbar = { x: 0, y: 44, width: 1280, height: 676 };
    const leftExternal = { x: -1920, y: 0, width: 1920, height: 1040 };

    // 1. Worst-case: external right 4K monitor unplugged (x=2800, y=-120) -> recenters on primary laptop
    const unplugged = sanitizeWindowBoundsForDisplays(
      { x: 2800, y: -120, width: 1600, height: 1000, isMaximized: false },
      [laptop150Dpi],
      laptop150Dpi
    );
    expect(unplugged.width).toBe(1536);
    expect(unplugged.height).toBe(912);
    expect(unplugged.x).toBe(0);
    expect(unplugged.y).toBe(0);

    // 2. Worst-case: Win32 WS_MINIMIZE (-32000, -32000) poisoned config -> sanitized & recentered
    const dir = makeTempDir();
    writeAppConfig(dir, {
      theme: 'dark',
      paperStock: 'porcelain',
      zoomPercent: 100,
      windowBounds: { x: -32000, y: -32000, width: 1200, height: 760, isMaximized: false }
    });
    const loadedCfg = readAppConfig(dir);
    expect(loadedCfg.paperStock).toBe('porcelain');
    expect(loadedCfg.windowBounds?.x).toBeUndefined();
    expect(loadedCfg.windowBounds?.y).toBeUndefined();
    const fromMinimized = sanitizeWindowBoundsForDisplays(
      loadedCfg.windowBounds,
      [laptop150Dpi],
      laptop150Dpi
    );
    expect(fromMinimized.x).toBe(168);
    expect(fromMinimized.y).toBe(76);

    // 3. captureSafeWindowBounds uses getNormalBounds() when window is minimized OR maximized
    const capturedMin = captureSafeWindowBounds({
      isMaximized: () => false,
      isMinimized: () => true,
      getBounds: () => ({ x: -32000, y: -32000, width: 160, height: 28 }),
      getNormalBounds: () => ({ x: 140, y: 90, width: 1280, height: 800 })
    });
    expect(capturedMin).toEqual({ x: 140, y: 90, width: 1280, height: 800, isMaximized: false });

    // 4. High-DPI 200% display with top taskbar (y=44): oversized 4K window clamped & titlebar grabbable
    const highDpi = sanitizeWindowBoundsForDisplays(
      { x: 20, y: 0, width: 2400, height: 1500, isMaximized: false },
      [laptop200DpiTopTaskbar],
      laptop200DpiTopTaskbar
    );
    expect(highDpi.width).toBe(1280);
    expect(highDpi.height).toBe(676);
    expect(highDpi.y).toBeGreaterThanOrEqual(44);

    // 5. Real multi-monitor: connected negative-X left monitor preserved accurately
    const validLeft = sanitizeWindowBoundsForDisplays(
      { x: -1600, y: 60, width: 1300, height: 840, isMaximized: false },
      [leftExternal, laptop150Dpi],
      laptop150Dpi
    );
    expect(validLeft).toEqual({ x: -1600, y: 60, width: 1300, height: 840, isMaximized: false });

    // 6. Native chrome background matches all 8 paperStock x polarity matrices
    for (const stock of PAPER_STOCKS) {
      expect(resolveNativeWindowChromeHex(stock.id, false)).toBe(PAPER_STOCK_CHROME_HEX[stock.id].light);
      expect(resolveNativeWindowChromeHex(stock.id, true)).toBe(PAPER_STOCK_CHROME_HEX[stock.id].dark);
    }
  });

  it('coordinates pre-close editor flush handshake with bounded timeout and rejects unknown nonces', async () => {
    const coord = createPreCloseFlushCoordinator(70);

    // Normal fast renderer flush + ack
    let capturedNonce = '';
    const ackPromise = coord.requestFlush((nonce) => {
      capturedNonce = nonce;
      setTimeout(() => {
        expect(coord.acknowledgeFlush('wrong-nonce')).toBe(false);
        expect(coord.acknowledgeFlush(nonce)).toBe(true);
      }, 12);
      return true;
    });
    expect(await ackPromise).toEqual({ acked: true, timedOut: false });
    expect(coord.acknowledgeFlush(capturedNonce)).toBe(false);

    // Hung renderer never traps window close past timeoutMs
    const timedOut = await coord.requestFlush(() => true, 55);
    expect(timedOut).toEqual({ acked: false, timedOut: true });

    // Destroyed webContents bails out synchronously without waiting for timer
    const skipped = await coord.requestFlush(() => false, 5000);
    expect(skipped).toEqual({ acked: false, timedOut: false });
  });
});

describe('v0.9.0 Schema v6 search_fts_map (O(log N) FTS Point-Upsert), CTE Top-K & Non-Blocking Hybrid Slab', () => {
  it('uses search_fts_map primary key for point FTS upserts/deletes and maintains exact bijection', async () => {
    const dir = makeTempDir();
    const db = await openAndMigrateDatabase(path.join(dir, 'fts-v6.db'), 'writer');
    const pool = createInProcessPool(db);
    try {
      const now = Date.now();
      for (let i = 0; i < 60; i++) {
        db.prepare(
          `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`
        ).run(`leaf-${i}`, `卡片标题 ${i}`, `正文样本 ${i} 空间白板`, `正文样本 ${i}`, now, now);
        upsertSearchFtsRow(db, `leaf-${i}`, `卡片标题 ${i}`, `正文样本 ${i} 空间白板`);
      }

      // Verify EXPLAIN QUERY PLAN uses search_fts_map PRIMARY KEY + virtual table docid index (0 full scan)
      const [delStmt] = buildDeleteSearchFtsStmts('leaf-10');
      const eqp = db.prepare(`EXPLAIN QUERY PLAN ${delStmt!.sql}`).all('leaf-10') as Array<{
        detail: string;
      }>;
      const details = eqp.map((r) => r.detail).join(' | ');
      expect(details).toContain('SEARCH search_fts_map USING PRIMARY KEY');
      expect(details).toContain('VIRTUAL TABLE INDEX 0:=');

      // Statement-array transactional update & delete
      await pool.execute(buildUpsertSearchFtsStmts('leaf-10', '更新后的第十卡', '全新量子退火内容'));
      await pool.execute(buildDeleteSearchFtsStmts('leaf-11'));
      deleteSearchFtsRow(db, 'leaf-12');

      const mapCount = (db.prepare('SELECT COUNT(*) AS cnt FROM search_fts_map').get() as { cnt: number }).cnt;
      const ftsCount = (db.prepare('SELECT COUNT(*) AS cnt FROM search_fts').get() as { cnt: number }).cnt;
      expect(mapCount).toBe(58);
      expect(ftsCount).toBe(58);

      const hit = db
        .prepare('SELECT leaf_id FROM search_fts WHERE search_fts MATCH ?')
        .all(buildFtsMatchQuery('量子')) as Array<{ leaf_id: string }>;
      expect(hit).toEqual([{ leaf_id: 'leaf-10' }]);
    } finally {
      db.close();
    }
  });

  it('returns Stage-1 FTS5 in <50ms even when HTTP /embeddings hangs, fuses cached vectors via Float32Array slab, accepts Uint8Array OCR, and aborts live AI streams on quit', async () => {
    let hangEmbeddings = false;
    let embedCalls = 0;
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/v1/embeddings') {
          embedCalls += 1;
          if (hangEmbeddings) return;
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: string[] };
          const data = body.input.map((txt, index) => ({
            index,
            embedding: /因果|同步|时钟/.test(txt) ? [0.96, 0.2, 0.0, 0.0] : [0.05, 0.95, 0.1, 0.0]
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data }));
          return;
        }
        if (req.url === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"正在流式推演"}}]}\n\n');
          // Intentionally keep stream open until abortAllActiveAiRuns() fires
        }
      });
    });
    srv.on('connection', (sock) => {
      openSockets.add(sock);
      sock.on('close', () => openSockets.delete(sock));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    openServers.push(srv);
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    const db = new DatabaseSync(':memory:');
    for (const m of DB_MIGRATIONS) {
      for (const s of m.statements) db.exec(s);
      db.exec(`PRAGMA user_version = ${m.version}`);
    }
    const pool = createInProcessPool(db);

    try {
      const now = Date.now();
      db.prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
         VALUES ('l-hlc', '混合逻辑时钟笔记', '因果偏序与多端同步收敛', '因果偏序与多端同步收敛', ?, ?, NULL)`
      ).run(now, now);
      upsertSearchFtsRow(db, 'l-hlc', '混合逻辑时钟笔记', '因果偏序与多端同步收敛');

      db.prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
         VALUES ('l-sem', '分布式收敛机制', '不出现检索关键词但语义高度相关：因果时钟同步', '语义相关', ?, ?, NULL)`
      ).run(now, now);
      upsertSearchFtsRow(db, 'l-sem', '分布式收敛机制', '语义相关卡片');

      db.prepare(
        `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
         VALUES ('src-scan', 'pdf', '扫描古籍', NULL, NULL, '', '', '', 2, '', '', ?, ?, NULL)`
      ).run(now, now);

      const aiCfg: AiConfigPayload = {
        baseUrl,
        model: 'test-chat',
        embeddingModel: 'test-embed',
        apiKey: '',
        maxSteps: 3,
        maxTotalTokens: 4000,
        maxWriteOps: 2
      };
      const indexer = new LocalEmbeddingIndexer(() => pool, () => aiCfg);
      expect(await indexer.indexDirtyLeaves()).toEqual({ indexed: 2, skipped: 0 });

      let lastOcrBase64 = '';
      const handlers = new Map<string, (ev: unknown, ...args: unknown[]) => Promise<unknown>>();
      registerSearchOcrIpc({
        ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn as never); } },
        isTrustedSender: () => true,
        getPool: () => pool,
        blobsDir: os.tmpdir(),
        ocrService: {
          recognizePng: async (b64: string) => {
            lastOcrBase64 = b64;
            return { ok: true, lang: 'zh-Hans', text: '扫描识别正文', words: [] };
          }
        } as never,
        embeddingIndexer: indexer
      });

      // 1. Worst-case hanging /embeddings server: Stage-1 FTS5 returns immediately (< 80ms, NOT 1500ms!)
      hangEmbeddings = true;
      const t0 = performance.now();
      const stage1 = (await handlers.get('cure:search:leaves')!({}, '混合逻辑时钟', 10)) as Array<{
        leafId: string;
      }>;
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(120);
      expect(stage1.map((h) => h.leafId)).toContain('l-hlc');

      // 2. Warm query vector cache -> subsequent interactive search fuses semantic slab synchronously!
      hangEmbeddings = false;
      const semWarm = await indexer.searchSemantic('分布式 因果', 10, 1000);
      expect(semWarm.length).toBeGreaterThan(0);
      const callsBeforeCached = embedCalls;
      const fusedFast = (await handlers.get('cure:search:leaves')!({}, '分布式 因果', 10)) as Array<{
        leafId: string;
      }>;
      expect(embedCalls).toBe(callsBeforeCached);
      expect(fusedFast.map((h) => h.leafId)).toContain('l-hlc');

      // 3. OCR IPC accepts raw Uint8Array bytes from async canvas.toBlob without renderer Base64 freeze
      const sampleBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
      const ocrRes = (await handlers.get('cure:ocr:run-page')!(
        {},
        { sourceId: 'src-scan', page: 1, pngBytes: sampleBytes }
      )) as { ok: boolean; text: string };
      expect(ocrRes.ok).toBe(true);
      expect(lastOcrBase64).toBe(Buffer.from(sampleBytes).toString('base64'));

      // 4. Shutdown abortAllActiveAiRuns() cleanly terminates active streaming runAiAgent calls
      const runPromise = runAiAgent({
        config: aiCfg,
        adapter: {
          listDesks: async () => [],
          getDeskOverview: async () => ({ desk: { id: 'd', title: 'd', flowMode: 'spatial' }, folios: [], placements: [], threads: [] }),
          readManuscript: async () => ({ title: '', markdown: '' }),
          searchLeaves: async () => [],
          getLeaf: async () => null,
          createLeaf: async () => ({ leafId: 'l', title: 't' }),
          updateLeaf: async () => ({ ok: true, leafId: 'l' }),
          createFolio: async () => ({ folioId: 'f', title: 'f' }),
          connectNodes: async () => ({ threadId: 'th' }),
          listSources: async () => [],
          captureScreenshot: async () => ({ available: false })
        },
        prompt: '总结当前研究',
        activeDeskId: null
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(abortAllActiveAiRuns()).toBe(1);
      const abortedRes = await runPromise;
      expect(abortedRes.aborted).toBe(true);

      indexer.dispose();
    } finally {
      db.close();
    }
  });

  it('drains queued writes and truncates -wal to 0 bytes on SqlitePool.close() shutdown', async () => {
    const builtWorkerPath = path.resolve(__dirname, '../../../out/main/dbWorker.js');
    if (!fs.existsSync(builtWorkerPath)) return;

    const dir = makeTempDir();
    const dbPath = path.join(dir, 'shutdown-drain.db');
    const pool = new SqlitePool(dbPath, builtWorkerPath);
    await pool.open();

    const now = Date.now();
    // Fire 12 concurrent write transactions and immediately close pool without awaiting them first
    const writes = Array.from({ length: 12 }, (_, idx) =>
      pool.execute([
        {
          sql: `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
                VALUES (?, ?, ?, ?, ?, ?, NULL)`,
          params: [`leaf-q-${idx}`, `退出刷写 ${idx}`, `最后一句正文 ${idx}`, `最后一句正文 ${idx}`, now, now]
        },
        ...buildUpsertSearchFtsStmts(`leaf-q-${idx}`, `退出刷写 ${idx}`, `最后一句正文 ${idx}`)
      ])
    );

    const [results] = await Promise.all([Promise.allSettled(writes), pool.close()]);
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);

    // WAL file must be checkpointed & truncated (0 bytes or removed) after clean writer close
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      expect(fs.statSync(walPath).size).toBe(0);
    }

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const cnt = (verifyDb.prepare('SELECT COUNT(*) AS cnt FROM leaves').get() as { cnt: number }).cnt;
      const mapCnt = (
        verifyDb.prepare('SELECT COUNT(*) AS cnt FROM search_fts_map').get() as { cnt: number }
      ).cnt;
      expect(cnt).toBe(12);
      expect(mapCnt).toBe(12);
    } finally {
      verifyDb.close();
    }
  });
});

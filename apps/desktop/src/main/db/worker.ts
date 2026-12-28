import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { tokenizeForFts } from '@cure/core';
import { DB_MIGRATIONS } from './migrations';

interface WorkerInit {
  role: 'reader' | 'writer';
  dbPath: string;
}

interface WorkerRequest {
  id: number;
  op: 'open' | 'query' | 'run' | 'execute' | 'backup' | 'close';
  sql?: string;
  params?: unknown[];
  statements?: Array<{ sql: string; params?: unknown[] }>;
  destPath?: string;
}

const MAX_PREPARED_CACHE = 128;
const init = workerData as Partial<WorkerInit> | null;
let db: DatabaseSync | null = null;
const stmtCache = new Map<string, StatementSync>();

function prepareCached(instance: DatabaseSync, sql: string): StatementSync {
  const hit = stmtCache.get(sql);
  if (hit) {
    stmtCache.delete(sql);
    stmtCache.set(sql, hit);
    return hit;
  }
  const compiled = instance.prepare(sql);
  if (stmtCache.size >= MAX_PREPARED_CACHE) {
    const oldest = stmtCache.keys().next().value;
    if (oldest !== undefined) stmtCache.delete(oldest);
  }
  stmtCache.set(sql, compiled);
  return compiled;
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

function normalizeRow(row: unknown): Record<string, unknown> {
  if (row && typeof row === 'object') {
    return Object.assign({}, row as Record<string, unknown>);
  }
  return {};
}

/**
 * Fast writer-open Schema v6 count & PK-coverage invariant check:
 * ensures `COUNT(search_fts) === COUNT(search_fts_map) === COUNT(active leaves)` and
 * every non-deleted leaf has a `search_fts_map` entry. Rebuilds idempotently on drift.
 */
export function reconcileSearchFtsIndex(instance: DatabaseSync): boolean {
  const ftsCount = Number(
    (instance.prepare('SELECT COUNT(*) AS cnt FROM search_fts').get() as { cnt?: number } | undefined)?.cnt ?? 0
  );
  const mapCount = Number(
    (instance.prepare('SELECT COUNT(*) AS cnt FROM search_fts_map').get() as { cnt?: number } | undefined)?.cnt ?? 0
  );
  const activeLeaves = Number(
    (
      instance
        .prepare('SELECT COUNT(*) AS cnt FROM leaves WHERE deleted_at_hlc IS NULL')
        .get() as { cnt?: number } | undefined
    )?.cnt ?? 0
  );
  const missingRow = instance
    .prepare(
      `SELECT 1 AS hit
         FROM leaves l
         LEFT JOIN search_fts_map m ON m.leaf_id = l.id
        WHERE l.deleted_at_hlc IS NULL AND m.leaf_id IS NULL
        LIMIT 1`
    )
    .get() as { hit?: number } | undefined;

  if (ftsCount === mapCount && mapCount === activeLeaves && !missingRow?.hit) {
    return false;
  }

  const rows = instance
    .prepare('SELECT id, title, plain_text FROM leaves WHERE deleted_at_hlc IS NULL')
    .all() as Array<{ id: string; title: string; plain_text: string }>;

  instance.exec('BEGIN IMMEDIATE');
  try {
    instance.exec('DELETE FROM search_fts;');
    instance.exec('DELETE FROM search_fts_map;');
    const insertFts = instance.prepare('INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)');
    const insertMap = instance.prepare(
      'INSERT INTO search_fts_map(leaf_id, fts_rowid) VALUES (?, last_insert_rowid())'
    );
    for (const r of rows) {
      const leafId = String(r.id);
      insertFts.run(leafId, tokenizeForFts(String(r.title ?? '')), tokenizeForFts(String(r.plain_text ?? '')));
      insertMap.run(leafId);
    }
    instance.exec('COMMIT');
  } catch (err) {
    instance.exec('ROLLBACK');
    throw err;
  }
  return true;
}

export async function openAndMigrateDatabase(
  dbPath: string,
  role: 'reader' | 'writer'
): Promise<DatabaseSync> {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const instance = new DatabaseSync(dbPath, {
    readOnly: role === 'reader'
  });
  instance.exec('PRAGMA busy_timeout = 5000;');

  const maxKnownVersion = DB_MIGRATIONS.reduce((mx, m) => Math.max(mx, m.version), 0);
  const preVerRow = instance.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const currentVersion = Number(preVerRow?.user_version ?? 0);
  if (currentVersion > maxKnownVersion) {
    try {
      instance.close();
    } catch {
      // ignore
    }
    throw new Error(
      `数据库结构版本 (v${currentVersion}) 高于当前软件支持的版本 (v${maxKnownVersion})，为保护本地数据未执行打开，请升级 Cure 客户端。`
    );
  }

  if (role === 'writer') {
    instance.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -32000;
      BEGIN IMMEDIATE;
      COMMIT;
    `);
    const pending = DB_MIGRATIONS.filter((m) => m.version > currentVersion);
    if (pending.length > 0) {
      const backupPath = `${dbPath}.${Date.now()}.bak`;
      if (fs.existsSync(dbPath) && currentVersion > 0) {
        if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true });
        instance.prepare('VACUUM INTO ?').run(backupPath);
      }
      try {
        for (const migration of pending) {
          instance.exec('BEGIN IMMEDIATE');
          try {
            for (const stmt of migration.statements) {
              instance.exec(stmt);
            }
            instance.exec(`PRAGMA user_version = ${migration.version}`);
            instance.exec('COMMIT');
          } catch (inner) {
            instance.exec('ROLLBACK');
            throw inner;
          }
        }
        if (fs.existsSync(backupPath)) fs.rmSync(backupPath, { force: true });
      } catch (err) {
        // Close handle BEFORE restoring backup so Windows does not throw EBUSY
        try {
          instance.close();
        } catch {
          // ignore
        }
        if (fs.existsSync(backupPath)) {
          fs.rmSync(`${dbPath}-wal`, { force: true });
          fs.rmSync(`${dbPath}-shm`, { force: true });
          fs.copyFileSync(backupPath, dbPath);
          fs.rmSync(backupPath, { force: true });
        }
        throw err;
      }
    }
    reconcileSearchFtsIndex(instance);
  } else {
    instance.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16000;
    `);
  }

  return instance;
}

async function openAndMigrate(): Promise<void> {
  if (db) return;
  if (!init?.dbPath || (init.role !== 'reader' && init.role !== 'writer')) {
    throw new Error('Invalid SQLite worker initialization payload');
  }
  db = await openAndMigrateDatabase(init.dbPath, init.role);
}

function closeDb(): void {
  stmtCache.clear();
  if (db) {
    try {
      if (init?.role === 'writer') {
        try {
          db.exec('PRAGMA optimize;');
          db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // Best-effort checkpoint; may be busy if an external CLI reader holds a lock
        }
      }
      db.close();
    } finally {
      db = null;
    }
  }
}

if (parentPort && init && typeof init.dbPath === 'string' && (init.role === 'reader' || init.role === 'writer')) {
  parentPort.on('message', async (req: WorkerRequest) => {
  try {
    if (req.op === 'open') {
      await openAndMigrate();
      parentPort?.postMessage({ id: req.id, ok: true, result: null });
      return;
    }
    if (req.op === 'close') {
      closeDb();
      parentPort?.postMessage({ id: req.id, ok: true, result: null });
      return;
    }
    if (!db) {
      await openAndMigrate();
    }
    const instance = db!;
    if (req.op === 'query') {
      const rows = prepareCached(instance, req.sql!).all(...toSqlParams(req.params)).map(normalizeRow);
      parentPort?.postMessage({ id: req.id, ok: true, result: rows });
      return;
    }
    if (req.op === 'run') {
      const info = prepareCached(instance, req.sql!).run(...toSqlParams(req.params));
      parentPort?.postMessage({
        id: req.id,
        ok: true,
        result: { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) }
      });
      return;
    }
    if (req.op === 'execute') {
      instance.exec('BEGIN IMMEDIATE');
      try {
        for (const s of req.statements ?? []) {
          prepareCached(instance, s.sql).run(...toSqlParams(s.params));
        }
        instance.exec('COMMIT');
      } catch (err) {
        instance.exec('ROLLBACK');
        throw err;
      }
      parentPort?.postMessage({ id: req.id, ok: true, result: null });
      return;
    }
    if (req.op === 'backup') {
      if (!req.destPath) throw new Error('Missing backup destination path');
      fs.mkdirSync(path.dirname(req.destPath), { recursive: true });
      if (fs.existsSync(req.destPath)) fs.rmSync(req.destPath, { force: true });
      instance.prepare('VACUUM INTO ?').run(req.destPath);
      parentPort?.postMessage({ id: req.id, ok: true, result: null });
      return;
    }
    throw new Error(`Unknown worker op: ${String(req.op)}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    parentPort?.postMessage({ id: req.id, ok: false, error: message });
  }
  });
}

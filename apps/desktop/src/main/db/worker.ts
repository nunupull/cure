import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup, type SQLInputValue } from 'node:sqlite';
import { DB_MIGRATIONS } from './migrations';

interface WorkerInit {
  role: 'reader' | 'writer';
  dbPath: string;
}

interface WorkerRequest {
  id: number;
  op: 'open' | 'query' | 'run' | 'execute' | 'close';
  sql?: string;
  params?: unknown[];
  statements?: Array<{ sql: string; params?: unknown[] }>;
}

const init = workerData as WorkerInit;
let db: DatabaseSync | null = null;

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

async function openAndMigrate(): Promise<void> {
  if (db) return;
  fs.mkdirSync(path.dirname(init.dbPath), { recursive: true });
  const instance = new DatabaseSync(init.dbPath, {
    readOnly: init.role === 'reader'
  });

  if (init.role === 'writer') {
    instance.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -32000;
    `);
    const verRow = instance.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const currentVersion = Number(verRow?.user_version ?? 0);
    const pending = DB_MIGRATIONS.filter((m) => m.version > currentVersion);
    if (pending.length > 0) {
      const backupPath = `${init.dbPath}.${Date.now()}.bak`;
      if (fs.existsSync(init.dbPath) && currentVersion > 0) {
        await backup(instance, backupPath);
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
          fs.copyFileSync(backupPath, init.dbPath);
          fs.rmSync(backupPath, { force: true });
        }
        throw err;
      }
    }
  } else {
    instance.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16000;
    `);
  }

  db = instance;
}

function closeDb(): void {
  if (db) {
    try {
      db.close();
    } finally {
      db = null;
    }
  }
}

parentPort?.on('message', async (req: WorkerRequest) => {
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
      const rows = instance.prepare(req.sql!).all(...toSqlParams(req.params)).map(normalizeRow);
      parentPort?.postMessage({ id: req.id, ok: true, result: rows });
      return;
    }
    if (req.op === 'run') {
      const info = instance.prepare(req.sql!).run(...toSqlParams(req.params));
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
          instance.prepare(s.sql).run(...toSqlParams(s.params));
        }
        instance.exec('COMMIT');
      } catch (err) {
        instance.exec('ROLLBACK');
        throw err;
      }
      parentPort?.postMessage({ id: req.id, ok: true, result: null });
      return;
    }
    throw new Error(`Unknown worker op: ${String(req.op)}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    parentPort?.postMessage({ id: req.id, ok: false, error: message });
  }
});

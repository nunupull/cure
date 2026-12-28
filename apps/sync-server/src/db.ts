import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface ServerDb {
  db: DatabaseSync;
  blobsDir: string;
  transaction: <T>(fn: () => T) => T;
  backupTo: (destPath: string) => void;
  checkpointAndClose: () => void;
}

export function openServerDb(dataDir: string): ServerDb {
  fs.mkdirSync(dataDir, { recursive: true });
  const blobsDir = path.join(dataDir, 'blobs');
  fs.mkdirSync(blobsDir, { recursive: true });
  const dbPath = path.join(dataDir, 'sync.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -32000;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS vaults (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      encryption_mode TEXT NOT NULL DEFAULT 'none',
      min_retained_seq INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS devices (
      id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      last_seen_at INTEGER NOT NULL,
      revoked_at INTEGER,
      PRIMARY KEY (user_id, id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      family_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      consumed_attempt_id TEXT,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_rt_family ON refresh_tokens(family_id);

    CREATE TABLE IF NOT EXISTS ops (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      vault_id TEXT NOT NULL,
      client_op_id TEXT NOT NULL,
      hlc TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      encryption_mode TEXT NOT NULL DEFAULT 'none',
      key_id TEXT,
      nonce TEXT,
      payload TEXT NOT NULL,
      server_time INTEGER NOT NULL,
      UNIQUE (vault_id, client_op_id),
      FOREIGN KEY (vault_id) REFERENCES vaults(id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_ops_vault_seq ON ops(vault_id, seq);

    CREATE TABLE IF NOT EXISTS blobs (
      vault_id TEXT NOT NULL,
      blob_id TEXT NOT NULL,
      size INTEGER NOT NULL,
      mime TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (vault_id, blob_id),
      FOREIGN KEY (vault_id) REFERENCES vaults(id) ON DELETE CASCADE
    ) STRICT;
  `);

  // Upgrade legacy `refresh_tokens` table to include `consumed_attempt_id` for idempotent retry grace
  const rtCols = db.prepare('PRAGMA table_info(refresh_tokens)').all() as Array<{ name: string }>;
  if (!rtCols.some((c) => c.name === 'consumed_attempt_id')) {
    db.exec('ALTER TABLE refresh_tokens ADD COLUMN consumed_attempt_id TEXT;');
  }

  // Upgrade legacy `devices` table (single PRIMARY KEY (id)) to composite PRIMARY KEY (user_id, id)
  const devCols = db.prepare('PRAGMA table_info(devices)').all() as Array<{ name: string; pk: number }>;
  const userIdCol = devCols.find((c) => c.name === 'user_id');
  if (userIdCol && userIdCol.pk === 0) {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE devices_v2 (
        id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER,
        PRIMARY KEY (user_id, id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      ) STRICT;
      INSERT OR IGNORE INTO devices_v2(id, user_id, name, last_seen_at, revoked_at)
        SELECT id, user_id, name, last_seen_at, revoked_at FROM devices;
      DROP TABLE devices;
      ALTER TABLE devices_v2 RENAME TO devices;
      COMMIT;
    `);
  }

  const transaction = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      db.exec('COMMIT');
      return res;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  let closed = false;
  const backupTo = (destPath: string): void => {
    const resolved = path.resolve(destPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) fs.rmSync(resolved, { force: true });
    db.prepare('VACUUM INTO ?').run(resolved);
  };

  const checkpointAndClose = (): void => {
    if (closed) return;
    closed = true;
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore checkpoint failure on already-closing handle
    }
    try {
      db.close();
    } catch {
      // ignore duplicate close
    }
  };

  return { db, blobsDir, transaction, backupTo, checkpointAndClose };
}

export function hashPassword(password: string): { salt: string; hash: string } {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return { salt, hash };
}

export function verifyPassword(password: string, salt: string, expectedHex: string): boolean {
  const actual = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function safeBlobPath(blobsDir: string, vaultId: string, blobId: string): string | null {
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(vaultId) || !/^[a-fA-F0-9]{32,128}$/.test(blobId)) {
    return null;
  }
  const base = path.resolve(blobsDir);
  const candidate = path.resolve(base, `${vaultId}_${blobId}`);
  if (!candidate.startsWith(base + path.sep)) return null;
  return candidate;
}

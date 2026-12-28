import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { DB_MIGRATIONS } from '../db/migrations';
import { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-migration-smoke-'));
  tempDirs.push(dir);
  return dir;
}

function seedV1Database(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    for (const stmt of DB_MIGRATIONS[0]!.statements) {
      db.exec(stmt);
    }
    db.exec('PRAGMA user_version = 1;');

    const now = 1700000000000;
    db.prepare(`INSERT INTO vault_meta(key, value) VALUES (?, ?)`).run('device_id', 'v1-device');
    db.prepare(
      `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`
    ).run('leaf-v1', '旧版卡片', '来自 v1 数据库的正文内容', '# 旧版卡片\n\n来自 v1 数据库的正文内容', now, now);

    db.prepare(
      `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
       VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)`
    ).run('desk-v1-ok', '正常案台', 'free', JSON.stringify({ x: 120, y: 80, zoom: 1 }), now, now);

    db.prepare(
      `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
       VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)`
    ).run('desk-v1-badjson', '异常 JSON 案台', 'free', '{corrupted-viewport', now, now);

    db.prepare(
      `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
       VALUES (?, ?, ?, NULL, 10, 20, 320, 220, 1, 0, 'paper', 'body', 'a0', '', 0, 1, NULL)`
    ).run('pl-v1', 'desk-v1-ok', 'leaf-v1');
    db.prepare('INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)').run(
      'leaf-v1',
      '旧版卡片 过时索引',
      '过时内容'
    );
    db.prepare('INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)').run(
      'leaf-v1',
      '旧版卡片',
      '来自 v1 数据库的正文内容'
    );
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite binary migration smoke & downgrade guard', () => {
  it('upgrades a real binary v1 SQLite database on disk to v6 while preserving all v1 rows, deduplicating search_fts_map, and cleaning backups', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'vault-v1.db');
    seedV1Database(dbPath);

    const latestVersion = DB_MIGRATIONS[DB_MIGRATIONS.length - 1]!.version;
    expect(latestVersion).toBe(6);

    const upgraded = await openAndMigrateDatabase(dbPath, 'writer');
    try {
      const verRow = upgraded.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(verRow.user_version).toBe(6);

      const leaf = upgraded
        .prepare('SELECT id, title, plain_text, tags_json, status, kind, created_by FROM leaves WHERE id = ?')
        .get('leaf-v1') as Record<string, unknown>;
      expect(leaf.title).toBe('旧版卡片');
      expect(leaf.plain_text).toBe('来自 v1 数据库的正文内容');
      expect(leaf.tags_json).toBe('[]');
      expect(leaf.status).toBe('note');
      expect(leaf.kind).toBe('note');
      expect(leaf.created_by).toBe('user');

      const desks = upgraded
        .prepare('SELECT id, viewport_json FROM desks ORDER BY id')
        .all() as Array<{ id: string; viewport_json: string }>;
      expect(desks).toHaveLength(2);
      expect(desks.find((d) => d.id === 'desk-v1-badjson')?.viewport_json).toBe('{corrupted-viewport');

      const tables = (
        upgraded
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      for (const expected of [
        'sources',
        'annotations',
        'ink_strokes',
        'source_page_ocr',
        'leaf_embeddings',
        'staged_remote_fields',
        'search_fts_map'
      ]) {
        expect(tables).toContain(expected);
      }
      const ftsMapRows = upgraded
        .prepare('SELECT leaf_id, fts_rowid FROM search_fts_map')
        .all() as Array<{ leaf_id: string; fts_rowid: number }>;
      expect(ftsMapRows).toHaveLength(1);
      expect(ftsMapRows[0]?.leaf_id).toBe('leaf-v1');
      const ftsCount = (
        upgraded.prepare('SELECT COUNT(*) AS cnt FROM search_fts').get() as { cnt: number }
      ).cnt;
      expect(ftsCount).toBe(1);
    } finally {
      upgraded.close();
    }

    const leftovers = fs.readdirSync(dir).filter((f) => f.endsWith('.bak'));
    expect(leftovers).toHaveLength(0);
  });

  it('rejects opening a future-version (v99) database without mutating PRAGMA user_version', async () => {
    const dir = createTempDir();
    const futureDbPath = path.join(dir, 'vault-v99.db');
    const raw = new DatabaseSync(futureDbPath);
    raw.exec('PRAGMA user_version = 99;');
    raw.close();

    await expect(openAndMigrateDatabase(futureDbPath, 'writer')).rejects.toThrow(/高于当前软件支持的版本/);

    const verify = new DatabaseSync(futureDbPath, { readOnly: true });
    try {
      const verRow = verify.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(verRow.user_version).toBe(99);
    } finally {
      verify.close();
    }
  });

  it('upgrades v1 and rejects v99 end-to-end through SqlitePool worker threads when desktop worker bundle is built', async () => {
    const builtWorkerPath = path.resolve(__dirname, '../../../out/main/dbWorker.js');
    if (!fs.existsSync(builtWorkerPath)) {
      return;
    }

    const dir = createTempDir();
    const dbPath = path.join(dir, 'pool-v1.db');
    seedV1Database(dbPath);

    const pool = new SqlitePool(dbPath, builtWorkerPath);
    try {
      await pool.open();
      const ver = await pool.query<{ user_version: number }>('PRAGMA user_version');
      expect(ver[0]?.user_version).toBe(6);
      const leaves = await pool.query<{ id: string; title: string }>('SELECT id, title FROM leaves');
      expect(leaves).toEqual([{ id: 'leaf-v1', title: '旧版卡片' }]);
    } finally {
      await pool.close();
    }

    const futureDbPath = path.join(dir, 'pool-v99.db');
    const raw = new DatabaseSync(futureDbPath);
    raw.exec('PRAGMA user_version = 99;');
    raw.close();

    const futurePool = new SqlitePool(futureDbPath, builtWorkerPath);
    try {
      await expect(futurePool.open()).rejects.toThrow(/高于当前软件支持的版本/);
    } finally {
      await futurePool.close();
    }
  });
});

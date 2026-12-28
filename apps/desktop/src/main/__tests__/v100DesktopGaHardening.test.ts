import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { buildFtsMatchQuery } from '@cure/core';
import { DB_MIGRATIONS } from '../db/migrations';
import { resolveWorkerScriptPath } from '../db/pool';
import { openAndMigrateDatabase, reconcileSearchFtsIndex } from '../db/worker';
import { resolveLocalCliMcpEntryPath } from '../localBridge';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-v100-ga-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Cure v1.0.0 Desktop GA packaging & Schema v6 FTS self-heal', () => {
  it('rewrites app.asar worker script paths to app.asar.unpacked on both Windows and POSIX when unpacked exists', () => {
    const winPacked = 'C:\\Program Files\\Cure\\resources\\app.asar\\out\\main\\dbWorker.js';
    const winUnpacked = 'C:\\Program Files\\Cure\\resources\\app.asar.unpacked\\out\\main\\dbWorker.js';
    expect(resolveWorkerScriptPath(winPacked, (p) => p === winUnpacked)).toBe(winUnpacked);
    expect(resolveWorkerScriptPath(winPacked, () => false)).toBe(winPacked);

    const posixPacked = '/Applications/Cure.app/Contents/Resources/app.asar/out/main/dbWorker.js';
    const posixUnpacked =
      '/Applications/Cure.app/Contents/Resources/app.asar.unpacked/out/main/dbWorker.js';
    expect(resolveWorkerScriptPath(posixPacked, (p) => p === posixUnpacked)).toBe(posixUnpacked);

    const devPath = 'd:\\workspace\\cure\\apps\\desktop\\out\\main\\dbWorker.js';
    expect(resolveWorkerScriptPath(devPath, () => true)).toBe(devPath);
  });

  it('prefers packaged resources/cli-dist/index.mjs in resolveLocalCliMcpEntryPath when bundled', () => {
    const dir = createTempDir();
    const resourcesDir = path.join(dir, 'resources');
    const cliDistEntry = path.join(resourcesDir, 'cli-dist', 'index.mjs');
    fs.mkdirSync(path.dirname(cliDistEntry), { recursive: true });
    fs.writeFileSync(cliDistEntry, '// bundled cli\n', 'utf8');

    const fakeAsarMainDir = path.join(resourcesDir, 'app.asar', 'out', 'main');
    expect(resolveLocalCliMcpEntryPath(fakeAsarMainDir, resourcesDir)).toBe(cliDistEntry);

    const emptyResourcesDir = path.join(dir, 'empty-resources');
    const devBaseDir = path.resolve(__dirname, '..');
    const fallback = resolveLocalCliMcpEntryPath(devBaseDir, emptyResourcesDir);
    expect(fallback.replace(/\\/g, '/')).toContain('packages/cli/dist/index.mjs');
  });

  it('purges tombstoned/orphaned search_fts rows in migration v6 and backfills missing active leaves on writer open', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'dirty-v5.db');
    const seed = new DatabaseSync(dbPath);
    try {
      seed.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      for (const m of DB_MIGRATIONS.filter((item) => item.version <= 5)) {
        for (const stmt of m.statements) {
          seed.exec(stmt);
        }
      }
      seed.exec('PRAGMA user_version = 5;');

      const now = 1710000000000;
      const insertLeaf = seed.prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      insertLeaf.run('leaf-active-indexed', '量子计算综述', '容错量子比特与纠错码', '# 量子计算综述', now, now, null);
      insertLeaf.run('leaf-active-missing-fts', '空间白板手稿', '连续长文双向同步', '# 空间白板手稿', now, now, null);
      insertLeaf.run('leaf-tombstoned', '已删除旧卡片', '不应出现在全文检索中', '# 已删除', now, now, '1710000001000-0001-node');

      const insertFts = seed.prepare('INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)');
      insertFts.run('leaf-active-indexed', '旧标题', '旧正文');
      insertFts.run('leaf-active-indexed', '量子计算综述', '容错量子比特与纠错码');
      insertFts.run('leaf-tombstoned', '已删除旧卡片', '不应出现在全文检索中');
      insertFts.run('leaf-orphan-ghost', '孤儿索引行', '主表早已不存在');
    } finally {
      seed.close();
    }

    const db = await openAndMigrateDatabase(dbPath, 'writer');
    try {
      const ver = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      expect(ver).toBe(6);

      const ftsCount = Number((db.prepare('SELECT COUNT(*) AS cnt FROM search_fts').get() as { cnt: number }).cnt);
      const mapCount = Number((db.prepare('SELECT COUNT(*) AS cnt FROM search_fts_map').get() as { cnt: number }).cnt);
      expect(ftsCount).toBe(2);
      expect(mapCount).toBe(2);

      // Healthy database takes the O(1) fast path without rewriting
      expect(reconcileSearchFtsIndex(db)).toBe(false);

      const hitMissing = db
        .prepare('SELECT CAST(leaf_id AS TEXT) AS id FROM search_fts WHERE search_fts MATCH ?')
        .all(buildFtsMatchQuery('空间白板')) as Array<{ id: string }>;
      expect(hitMissing.map((r) => r.id)).toEqual(['leaf-active-missing-fts']);

      const hitDeleted = db
        .prepare('SELECT CAST(leaf_id AS TEXT) AS id FROM search_fts WHERE search_fts MATCH ?')
        .all(buildFtsMatchQuery('已删除')) as Array<{ id: string }>;
      expect(hitDeleted).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('self-heals balanced-count search_fts_map drift on writer open when a stale map key masks a new unindexed leaf', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'balanced-drift-v6.db');
    const first = await openAndMigrateDatabase(dbPath, 'writer');
    const now = 1715000000000;
    first
      .prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`
      )
      .run('leaf-a', '第一张卡片', '拓扑排序算法', '# 第一张卡片', now, now);
    expect(reconcileSearchFtsIndex(first)).toBe(true);
    expect(reconcileSearchFtsIndex(first)).toBe(false);

    // Simulate balanced-count drift: leaf-a tombstoned without clearing search_fts_map,
    // while leaf-b was inserted without populating search_fts_map (active=1, fts=1, map=1, wrong key!)
    first
      .prepare('UPDATE leaves SET deleted_at_hlc = ? WHERE id = ?')
      .run('1715000009000-0001-node', 'leaf-a');
    first
      .prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`
      )
      .run('leaf-b', '新导入卡片', '跨平台双向同步引擎', '# 新导入卡片', now + 1, now + 1);
    first.close();

    const reopened = await openAndMigrateDatabase(dbPath, 'writer');
    try {
      const mapRows = reopened
        .prepare('SELECT leaf_id FROM search_fts_map')
        .all() as Array<{ leaf_id: string }>;
      expect(mapRows).toEqual([{ leaf_id: 'leaf-b' }]);

      const hits = reopened
        .prepare('SELECT CAST(leaf_id AS TEXT) AS id FROM search_fts WHERE search_fts MATCH ?')
        .all(buildFtsMatchQuery('双向同步')) as Array<{ id: string }>;
      expect(hits.map((r) => r.id)).toEqual(['leaf-b']);
    } finally {
      reopened.close();
    }
  });
});

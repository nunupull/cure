import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { tokenizeForFts } from '@cure/core';
import { DB_MIGRATIONS } from '../../../../apps/desktop/src/main/db/migrations.ts';
import {
  runCliBackup,
  runCliExportDesk,
  runCliGarbageCollectBlobs,
  runCliRestoreBackup
} from '../maintenanceCommands.ts';
import { createHeadlessSqliteAdapter } from '../sqliteAdapter.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function seedLegacyV1Vault(dbPath: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    for (const st of DB_MIGRATIONS[0]!.statements) db.exec(st);
    db.exec('PRAGMA user_version = 1;');
    const now = 1_700_000_000_000;
    db.prepare("INSERT INTO vault_meta(key, value) VALUES ('device_id', 'legacy-v1-dev')").run();
    db.prepare(
      `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
       VALUES ('desk-1', '早期研究案台', 'spatial', NULL, '{"x":0,"y":0,"zoom":1}', ?, ?, NULL)`
    ).run(now, now);
    const title = '量子退火实验笔记';
    const body = '## 量子退火实验笔记\n\n记录低温超导比特退相干测量结果 Alpha100';
    db.prepare(
      `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
       VALUES ('leaf-1', ?, ?, ?, ?, ?, NULL)`
    ).run(title, body, body, now, now);
    db.prepare('INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)').run(
      'leaf-1',
      tokenizeForFts(title),
      tokenizeForFts(body)
    );
  } finally {
    db.close();
  }
}

describe('Cure v1.0.0 GA Headless CLI Search bm25(), Auto-Migration & Future-Schema Refusal', () => {
  it('auto-migrates a legacy Schema v1 database on headless createHeadlessSqliteAdapter open and runs search_leaves without bm25() arity error', async () => {
    const dir = makeTempDir('cure-cli-v100-v1-');
    const dbPath = path.join(dir, 'vault', 'cure.db');
    seedLegacyV1Vault(dbPath);

    // Read-only export on unmigrated v1 DB also works without missing sources/annotations crash
    const mdOut = path.join(dir, 'v1-export.md');
    const expRes = await runCliExportDesk({
      deskIdOrTitle: 'desk-1',
      format: 'md',
      outPath: mdOut,
      dbPath
    });
    expect(expRes.ok).toBe(true);

    const headless = createHeadlessSqliteAdapter(dbPath);
    try {
      const hits = await headless.adapter.searchLeaves('量子退火', 10);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.leafId).toBe('leaf-1');

      const created = await headless.adapter.createLeaf({
        deskId: 'desk-1',
        contentMd: '## 新增 CLI 卡片\n\n无头命令行检索关键字 Beta200',
        createdBy: 'user'
      });
      const hits2 = await headless.adapter.searchLeaves('Beta200', 10);
      expect(hits2.map((h) => h.leafId)).toContain(created.leafId);

      await headless.adapter.updateLeaf({
        leafId: created.leafId,
        contentMd: '## 新增 CLI 卡片\n\n更新后关键字 Gamma300'
      });
      const staleHits = await headless.adapter.searchLeaves('Beta200', 10);
      expect(staleHits).toHaveLength(0);
      const freshHits = await headless.adapter.searchLeaves('Gamma300', 10);
      expect(freshHits.map((h) => h.leafId)).toEqual([created.leafId]);
    } finally {
      headless.close();
    }

    // Verify database is now at Schema v6 with zero leftover .bak files
    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = (check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      expect(ver).toBe(6);
    } finally {
      check.close();
    }
    expect(fs.readdirSync(path.dirname(dbPath)).filter((f) => f.endsWith('.bak'))).toHaveLength(0);

    // Backup (encrypted CUREBAK2) -> restore via CLI round-trip
    const bakPath = path.join(dir, 'v100.curebak');
    await runCliBackup({
      outPath: bakPath,
      dbPath,
      passphrase: 'cli-ga-strong-passphrase',
      pbkdf2Iterations: 10_000
    });
    const restoredDir = path.join(dir, 'restored-vault');
    const restoredRes = await runCliRestoreBackup({
      archivePath: bakPath,
      dbPath: path.join(restoredDir, 'cure.db'),
      passphrase: 'cli-ga-strong-passphrase',
      skipLiveBridgeCheck: true
    });
    expect(restoredRes.ok).toBe(true);
    expect(restoredRes.encrypted).toBe(true);
  });

  it('strictly refuses opening or operating on a future-schema (v99) database across headless adapter, backup, export, and gc', async () => {
    const dir = makeTempDir('cure-cli-v100-future-');
    const futureDb = path.join(dir, 'future.db');
    const raw = new DatabaseSync(futureDb);
    raw.exec('PRAGMA user_version = 99;');
    raw.close();

    expect(() => createHeadlessSqliteAdapter(futureDb)).toThrow(/高于当前 CLI 支持版本/);
    await expect(runCliBackup({ outPath: path.join(dir, 'x.curebak'), dbPath: futureDb })).rejects.toThrow(/高于当前 CLI 支持版本/);
    await expect(runCliExportDesk({ deskIdOrTitle: 'd', format: 'md', dbPath: futureDb })).rejects.toThrow(/高于当前 CLI 支持版本/);
    await expect(runCliGarbageCollectBlobs({ dbPath: futureDb })).rejects.toThrow(/高于当前 CLI 支持版本/);
  });
});

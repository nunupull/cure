import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { HlcClock, buildFtsMatchQuery, tokenizeForFts } from '@cure/core';
import { DB_MIGRATIONS } from '../db/migrations';
import type { SqlitePool } from '../db/pool';
import { buildUpsertSearchFtsStmts } from '../db/searchFtsHelper';
import { openAndMigrateDatabase } from '../db/worker';
import { createMobileBridgeStore } from '../mobileBridgeStore';
import { compactLeafYjsUpdatesInDb, loadLeafYjsChunksInDb } from '../syncRepository';
import { exportVaultBackupFile, restoreVaultBackupFile } from '../vaultBackup';
import { createDirectSqliteImportExecutor, importMarkdownFolderToVault } from '../vaultFolderImporter';
import { VaultMirrorManager } from '../vaultMirror';
import { loadVaultSnapshot } from '../vaultRepository';
import { buildMarkdownYjsUpdate, reconcileYjsUpdatesToMarkdown } from '../yjsReconcile';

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

function createDirectPool(db: DatabaseSync): SqlitePool {
  return {
    async open() {},
    async close() { db.close(); },
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      return db.prepare(sql).all(...toSqlParams(params)).map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];
    },
    async queryOnWriter<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      return db.prepare(sql).all(...toSqlParams(params)).map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];
    },
    async run(sql: string, params?: unknown[]) {
      const info = db.prepare(sql).run(...toSqlParams(params));
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },
    async execute(stmts: Array<{ sql: string; params?: unknown[] }>) {
      if (stmts.length === 0) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of stmts) db.prepare(s.sql).run(...toSqlParams(s.params));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    async backupTo(destPath: string) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
      db.prepare('VACUUM INTO ?').run(destPath);
    }
  } as unknown as SqlitePool;
}

function seedDatabaseAtSchemaVersion(dbPath: string, targetVer: 1 | 2 | 3 | 4 | 5): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    for (const mig of DB_MIGRATIONS) {
      if (mig.version > targetVer) break;
      for (const st of mig.statements) db.exec(st);
      db.exec(`PRAGMA user_version = ${mig.version}`);
    }
    const now = 1_710_000_000_000 + targetVer;
    db.prepare("INSERT INTO vault_meta(key, value) VALUES ('vault_id', ?)").run(`vault-v${targetVer}`);
    db.prepare("INSERT INTO vault_meta(key, value) VALUES ('device_id', ?)").run(`dev-v${targetVer}`);
    db.prepare(
      `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
       VALUES (?, ?, 'spatial', NULL, '{"x":0,"y":0,"zoom":1}', ?, ?, NULL)`
    ).run(`desk-v${targetVer}`, `历史白板 v${targetVer}`, now, now);

    const leafId = `leaf-v${targetVer}`;
    const title = `跨版本迁移卡片 v${targetVer} "引号" '单引'`;
    const body = `## ${title}\n\n包含中文检索词、公式 $E=mc^2$ 与特殊字符 [括号] #研究/迁移`;
    if (targetVer === 1) {
      db.prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`
      ).run(leafId, title, body, body, now, now);
    } else if (targetVer === 2) {
      db.prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_at, updated_at, deleted_at_hlc)
         VALUES (?, ?, ?, ?, '["研究/迁移"]', 'draft', NULL, NULL, NULL, '2026-12-28', ?, ?, NULL)`
      ).run(leafId, title, body, body, now, now);
    } else {
      db.prepare(
        `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
         VALUES (?, ?, ?, ?, '["研究/迁移"]', 'done', NULL, NULL, NULL, NULL, 'user', 'note', '', '{}', ?, ?, NULL)`
      ).run(leafId, title, body, body, now, now);
    }
    // Insert duplicate legacy FTS rows to verify v6 deduplication + search_fts_map backfill
    db.prepare('INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)').run(
      leafId,
      tokenizeForFts('旧过时标题'),
      tokenizeForFts('旧过时正文')
    );
    db.prepare('INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)').run(
      leafId,
      tokenizeForFts(title),
      tokenizeForFts(body)
    );
  } finally {
    db.close();
  }
}

describe('Cure v1.0.0 GA Cross-Version Migration, Legacy .curebak Restore & Secondary FTS/Yjs Integrity', () => {
  it('upgrades every historical SQLite schema (v1, v2, v3, v4, v5 -> v6) losslessly, deduplicates search_fts_map, and refuses v99 downgrades', async () => {
    const baseDir = makeTempDir('cure-v100-all-schemas-');
    for (const startVer of [1, 2, 3, 4, 5] as const) {
      const dbPath = path.join(baseDir, `sub-v${startVer}`, 'cure.db');
      seedDatabaseAtSchemaVersion(dbPath, startVer);

      const upgraded = await openAndMigrateDatabase(dbPath, 'writer');
      try {
        const ver = (upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
        expect(ver).toBe(6);

        const ftsCnt = (upgraded.prepare('SELECT COUNT(*) AS c FROM search_fts').get() as { c: number }).c;
        const mapCnt = (upgraded.prepare('SELECT COUNT(*) AS c FROM search_fts_map').get() as { c: number }).c;
        expect(ftsCnt).toBe(1);
        expect(mapCnt).toBe(1);

        // Subsequent Schema-v6 point-upsert must replace the single FTS row cleanly (count remains 1)
        const pool = createDirectPool(upgraded);
        await pool.execute(buildUpsertSearchFtsStmts(`leaf-v${startVer}`, `升级后标题 v${startVer}`, '升级后唯一正文'));
        const ftsAfter = (upgraded.prepare('SELECT COUNT(*) AS c FROM search_fts').get() as { c: number }).c;
        expect(ftsAfter).toBe(1);
        const staleHits = upgraded
          .prepare('SELECT leaf_id FROM search_fts WHERE search_fts MATCH ?')
          .all(buildFtsMatchQuery('旧过时正文')) as Array<{ leaf_id: string }>;
        expect(staleHits).toHaveLength(0);
      } finally {
        upgraded.close();
      }
      const leftBaks = fs.readdirSync(path.dirname(dbPath)).filter((f) => f.endsWith('.bak'));
      expect(leftBaks).toHaveLength(0);
    }

    const futurePath = path.join(baseDir, 'future-v99.db');
    const rawFuture = new DatabaseSync(futurePath);
    rawFuture.exec('PRAGMA user_version = 99;');
    rawFuture.close();
    await expect(openAndMigrateDatabase(futurePath, 'writer')).rejects.toThrow(/高于当前软件支持的版本/);
  });

  it('restores historical v1-plaintext (Schema v3) and CUREBAK2-encrypted (Schema v5) .curebak archives and upgrades cleanly to Schema v6', async () => {
    const root = makeTempDir('cure-v100-legacy-bak-');

    for (const spec of [
      { schemaVer: 3 as const, passphrase: '' },
      { schemaVer: 5 as const, passphrase: 'cure-v100-ga-passphrase' }
    ]) {
      const srcVault = path.join(root, `src-v${spec.schemaVer}`);
      const srcDbPath = path.join(srcVault, 'cure.db');
      const srcBlobs = path.join(srcVault, 'blobs');
      const srcHistory = path.join(srcVault, 'history');
      fs.mkdirSync(srcBlobs, { recursive: true });
      fs.mkdirSync(srcHistory, { recursive: true });
      seedDatabaseAtSchemaVersion(srcDbPath, spec.schemaVer);

      const blobBytes = Buffer.from(`pdf-payload-v${spec.schemaVer}`, 'utf8');
      const blobId = crypto.createHash('sha256').update(blobBytes).digest('hex');
      fs.writeFileSync(path.join(srcBlobs, blobId), blobBytes);
      const rawDb = new DatabaseSync(srcDbPath);
      rawDb
        .prepare('INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at) VALUES (?, ?, ?, ?, 1, 1, ?)')
        .run(blobId, 'application/pdf', blobBytes.length, `paper-v${spec.schemaVer}.pdf`, 1_710_000_000_000);
      rawDb.close();

      const archivePath = path.join(root, `legacy-v${spec.schemaVer}.curebak`);
      const exportDb = new DatabaseSync(srcDbPath);
      try {
        const exported = await exportVaultBackupFile({
          db: createDirectPool(exportDb),
          blobsDir: srcBlobs,
          historyDir: srcHistory,
          destPath: archivePath,
          appVersion: `0.${spec.schemaVer}.0`,
          passphrase: spec.passphrase || undefined,
          pbkdf2Iterations: 10_000
        });
        expect(exported.encrypted).toBe(Boolean(spec.passphrase));
        expect(exported.manifest.schemaVersion).toBe(spec.schemaVer);
      } finally {
        exportDb.close();
      }

      const dstVault = path.join(root, `restored-v${spec.schemaVer}`);
      const migratedRef: { db: DatabaseSync | null } = { db: null };
      await restoreVaultBackupFile({
        archivePath,
        vaultDir: dstVault,
        passphrase: spec.passphrase || undefined,
        stopLiveServices: async () => {},
        reopenLiveServices: async () => {
          migratedRef.db = await openAndMigrateDatabase(path.join(dstVault, 'cure.db'), 'writer');
        }
      });

      const migratedDb = migratedRef.db;
      expect(migratedDb).not.toBeNull();
      try {
        const ver = (migratedDb!.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
        expect(ver).toBe(6);
        const mapCnt = (migratedDb!.prepare('SELECT COUNT(*) AS c FROM search_fts_map').get() as { c: number }).c;
        expect(mapCnt).toBe(1);
        expect(fs.readFileSync(path.join(dstVault, 'blobs', blobId)).equals(blobBytes)).toBe(true);
      } finally {
        migratedDb?.close();
      }
    }
  });

  it('keeps search_fts & search_fts_map 1:1 across vaultFolderImporter, mobileBridgeStore, and VaultMirrorManager and preserves compacted yjs_snapshots on mirror edits', async () => {
    const root = makeTempDir('cure-v100-secondary-writers-');
    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const dbPath = path.join(vaultDir, 'cure.db');
    const db = await openAndMigrateDatabase(dbPath, 'writer');
    const pool = createDirectPool(db);
    const clock = new HlcClock('desktop-ga');

    try {
      // 1. Markdown folder importer (subdesks mode -> portal leaves + note leaves)
      const importSrc = path.join(root, 'md-notes', '子课题');
      fs.mkdirSync(importSrc, { recursive: true });
      fs.writeFileSync(path.join(importSrc, 'note1.md'), '---\ntitle: 导入独有旧词条\n---\n初始导入独特关键词Alpha', 'utf8');

      const imported = await importMarkdownFolderToVault({
        folderPath: path.join(root, 'md-notes'),
        db: createDirectSqliteImportExecutor(db),
        blobsDir,
        subfolderMode: 'subdesks'
      });
      expect(imported.importedLeaves).toBe(1);

      // 2. Mobile LAN bridge captureCard, uploadBlobCard & patchLeaf
      const mobileStore = createMobileBridgeStore({
        getPool: () => pool,
        blobsDir,
        tickHlc: async () => clock.tick(),
        notifyAll: () => {}
      });
      const captured = await mobileStore.captureCard({
        deskId: imported.rootDeskId,
        contentMd: '## 手机速记旧标题\n\n局域网旧正文Beta'
      });
      expect(captured.status).toBe(200);
      const mobileLeafId = String(captured.payload.leafId);

      const uploaded = await mobileStore.uploadBlobCard({
        deskId: imported.rootDeskId,
        filename: 'diagram.png',
        mime: 'image/png',
        caption: '架构配图卡',
        base64: Buffer.from('fake-png-bytes').toString('base64')
      });
      expect(uploaded.status).toBe(200);

      const patched = await mobileStore.patchLeaf(mobileLeafId, {
        contentMd: '## 手机速记新标题\n\n局域网更新后正文Gamma'
      });
      expect(patched.status).toBe(200);

      // Verify zero ghost FTS hits for overwritten mobile text ('局域网旧正文Beta')
      const ghostBeta = db
        .prepare('SELECT leaf_id FROM search_fts WHERE search_fts MATCH ?')
        .all(buildFtsMatchQuery('Beta')) as Array<{ leaf_id: string }>;
      expect(ghostBeta).toHaveLength(0);

      // Verify 1:1 bijection between active leaves, search_fts, and search_fts_map
      const activeLeavesCnt = (db.prepare('SELECT COUNT(*) AS c FROM leaves WHERE deleted_at_hlc IS NULL').get() as { c: number }).c;
      const ftsCnt = (db.prepare('SELECT COUNT(*) AS c FROM search_fts').get() as { c: number }).c;
      const mapCnt = (db.prepare('SELECT COUNT(*) AS c FROM search_fts_map').get() as { c: number }).c;
      expect(ftsCnt).toBe(activeLeavesCnt);
      expect(mapCnt).toBe(activeLeavesCnt);

      // 3. Compact mobileLeafId into yjs_snapshots (>64 updates), then edit via VaultMirrorManager!
      for (let i = 0; i < 66; i++) {
        const md = `## 压实快照标题\n\n第 ${i} 版压实前内容`;
        const { snapshot, updates } = await loadLeafYjsChunksInDb(pool, mobileLeafId);
        const delta = buildMarkdownYjsUpdate(updates, md, { snapshot });
        await pool.run(
          'INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
          [mobileLeafId, Buffer.from(delta), `op-compact-${i}`, Date.now() + i]
        );
        await pool.run('UPDATE leaves SET content_md = ?, plain_text = ? WHERE id = ?', [md, md, mobileLeafId]);
      }
      const compacted = await compactLeafYjsUpdatesInDb(pool, mobileLeafId, 64);
      expect(compacted.compacted).toBe(true);
      const snapCnt = (db.prepare('SELECT COUNT(*) AS c FROM yjs_snapshots WHERE leaf_id = ?').get(mobileLeafId) as { c: number }).c;
      expect(snapCnt).toBe(1);

      const mirrorDir = path.join(root, 'live-mirror');
      const mirror = new VaultMirrorManager({
        loadSnapshot: () => loadVaultSnapshot(pool),
        getPool: () => pool,
        tickHlc: async () => clock.tick(),
        onExternalChange: () => {}
      });
      await mirror.start(mirrorDir);
      try {
        const leavesDir = path.join(mirrorDir, 'leaves');
        const targetMdFile = fs.readdirSync(leavesDir).find((f) => f.includes(mobileLeafId.slice(-8)))!;
        expect(targetMdFile).toBeTruthy();

        const rawBefore = fs.readFileSync(path.join(leavesDir, targetMdFile), 'utf8');
        const rawAfter = rawBefore.replace(/## 压实快照标题[\s\S]*$/, '## 外部编辑器改写标题\n\n镜像文件夹新正文Omega\n');
        fs.writeFileSync(path.join(leavesDir, targetMdFile), rawAfter, 'utf8');
        await mirror.handleExternalFileChange(targetMdFile);

        // Reconcile from (yjs_snapshots + yjs_updates) as cold restart / remote sync does:
        const { snapshot, updates } = await loadLeafYjsChunksInDb(pool, mobileLeafId);
        expect(snapshot).not.toBeNull();
        expect(updates.length).toBeGreaterThanOrEqual(1);
        const reconciled = reconcileYjsUpdatesToMarkdown(updates, snapshot);
        expect(reconciled?.contentMd ?? '').toContain('镜像文件夹新正文Omega');
        expect(reconciled?.contentMd ?? '').not.toContain('压实前内容');

        // And FTS map remains 1:1 with zero ghost hits!
        const ftsCntAfter = (db.prepare('SELECT COUNT(*) AS c FROM search_fts').get() as { c: number }).c;
        const mapCntAfter = (db.prepare('SELECT COUNT(*) AS c FROM search_fts_map').get() as { c: number }).c;
        expect(ftsCntAfter).toBe(mapCntAfter);
        const omegaHits = db
          .prepare('SELECT leaf_id FROM search_fts WHERE search_fts MATCH ?')
          .all(buildFtsMatchQuery('Omega')) as Array<{ leaf_id: string }>;
        expect(omegaHits.map((h) => h.leaf_id)).toEqual([mobileLeafId]);
      } finally {
        mirror.stop();
      }
    } finally {
      db.close();
    }
  });
});

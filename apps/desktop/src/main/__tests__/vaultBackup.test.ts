import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { Zip, ZipDeflate } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { HlcClock, tokenizeForFts } from '@cure/core';
import { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import { listLeafRevisions, recordLeafRevision } from '../leafHistory';
import {
  CURE_BACKUP_FORMAT,
  CURE_BACKUP_FORMAT_VERSION,
  exportVaultBackupFile,
  inspectVaultBackupFile,
  restoreVaultBackupFile,
  type CureBackupManifest
} from '../vaultBackup';
import {
  buildEntityUpserts,
  buildFieldOpStmts,
  loadVaultSnapshot
} from '../vaultRepository';
import { ensureVaultSeeded } from '../welcomeSeedRefresh';
import { buildMarkdownYjsUpdate, reconcileYjsUpdatesToMarkdown } from '../yjsReconcile';

const tempDirs: string[] = [];

function createTempDir(prefix = 'cure-vault-backup-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

/**
 * Real on-disk WAL SQLite pool harness (works both before and after `npm run build` in CI).
 */
async function openDiskTestPool(dbPath: string): Promise<{
  pool: SqlitePool;
  close: () => Promise<void>;
}> {
  let db: DatabaseSync | null = await openAndMigrateDatabase(dbPath, 'writer');
  const stmtCache = new Map<string, StatementSync>();
  const prep = (sql: string): StatementSync => {
    if (!db) throw new Error('Test DB is closed');
    const hit = stmtCache.get(sql);
    if (hit) return hit;
    const compiled = db.prepare(sql);
    if (stmtCache.size >= 128) {
      const first = stmtCache.keys().next().value;
      if (first !== undefined) stmtCache.delete(first);
    }
    stmtCache.set(sql, compiled);
    return compiled;
  };

  const query = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> => {
    return prep(sql)
      .all(...toSqlParams(params))
      .map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];
  };

  const close = async (): Promise<void> => {
    stmtCache.clear();
    if (db) {
      db.close();
      db = null;
    }
  };

  const pool = {
    query,
    queryOnWriter: query,
    run: async (sql: string, params: unknown[] = []) => {
      const info = prep(sql).run(...toSqlParams(params));
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },
    execute: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      if (!db || statements.length === 0) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) {
          prep(s.sql).run(...toSqlParams(s.params));
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    backupTo: async (destPath: string) => {
      if (!db) throw new Error('Test DB is closed');
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
      db.prepare('VACUUM INTO ?').run(destPath);
    },
    close
  } as unknown as SqlitePool;

  return { pool, close };
}

function writeRawZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  const zip = new Zip((err, dat) => {
    if (err) throw err;
    chunks.push(Buffer.from(dat));
  });
  for (const e of entries) {
    const entry = new ZipDeflate(e.name, { level: 6 });
    zip.add(entry);
    entry.push(e.data, true);
  }
  zip.end();
  return Buffer.concat(chunks);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe(
  'Single-file offline vault backup (.curebak) & atomic restore (CURE-007)',
  { timeout: 25_000 },
  () => {
  it('roundtrips a realistic multi-entity vault preserving cards, multi-step Yjs history, coordinates, threads, OCR pages, and attachment SHA-256 digests', async () => {
    const root = createTempDir();
    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    const dbPath = path.join(vaultDir, 'cure.db');
    fs.mkdirSync(blobsDir, { recursive: true });

    let handle = await openDiskTestPool(dbPath);
    try {
      await ensureVaultSeeded(handle.pool);

      const now = 1_735_000_000_000;
      const clock = new HlcClock('backup-device');

      // Real binary PDF-like & Markdown attachments in CAS blobs/
      const pdfBytes = Buffer.from(
        '%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n' + '学术双栏论文内容段落 '.repeat(120),
        'utf8'
      );
      const pdfBlobId = crypto.createHash('sha256').update(pdfBytes).digest('hex');
      fs.writeFileSync(path.join(blobsDir, pdfBlobId), pdfBytes);

      const imgBytes = crypto.randomBytes(4096);
      const imgBlobId = crypto.createHash('sha256').update(imgBytes).digest('hex');
      fs.writeFileSync(path.join(blobsDir, imgBlobId), imgBytes);

      await handle.pool.execute([
        {
          sql: `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
                VALUES (?, 'application/pdf', ?, 'paper-2026.pdf', 1, 1, ?)`,
          params: [pdfBlobId, pdfBytes.byteLength, now]
        },
        {
          sql: `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
                VALUES (?, 'image/png', ?, 'diagram.png', 0, 1, ?)`,
          params: [imgBlobId, imgBytes.byteLength, now]
        }
      ]);

      // Create custom research card with multi-step Yjs CRDT incremental updates, source + OCR, annotation, placement, and spine thread
      const yjsStep1 = buildMarkdownYjsUpdate([], '## 备份恢复验证卡\n\n第一段初始手稿。');
      const yjsStep2 = buildMarkdownYjsUpdate(
        [yjsStep1],
        '## 备份恢复验证卡\n\n第一段初始手稿。\n\n第二段增量协同修订，含公式 $E=mc^2$ 与标签。'
      );
      const finalMd = reconcileYjsUpdatesToMarkdown([yjsStep1, yjsStep2])!.contentMd;

      await handle.pool.execute([
        ...buildEntityUpserts([
          {
            source: {
              id: 'src-paper-1',
              kind: 'pdf',
              title: '分布式存储与本地优先架构',
              url: null,
              blobId: pdfBlobId,
              contentMd: '',
              contentHtml: '',
              excerpt: 'WAL 快照与内容寻址摘要校验',
              pageCount: 12,
              author: 'Chen',
              siteName: '',
              createdAt: now,
              updatedAt: now,
              deletedAtHlc: null
            },
            annotation: {
              id: 'ann-1',
              sourceId: 'src-paper-1',
              kind: 'pdf_text',
              page: 3,
              rotation: 0,
              rects: [{ x: 0.12, y: 0.25, width: 0.64, height: 0.05 }],
              quote: '所有离线归档必须在替换前完成全量 SHA-256 校验。',
              note: '核心设计约束',
              color: 'amber',
              anchorPrefix: '第3节',
              anchorSuffix: '结论',
              sortKey: '000003:02500:01200',
              leafId: 'leaf-custom-yjs',
              createdAt: now,
              updatedAt: now,
              deletedAtHlc: null
            },
            leaf: {
              id: 'leaf-custom-yjs',
              title: '备份恢复验证卡',
              plainText: '备份恢复验证卡 第一段初始手稿 第二段增量协同修订',
              contentMd: finalMd,
              tags: ['架构', '可靠性'],
              status: 'draft',
              sourceId: 'src-paper-1',
              sourcePage: 3,
              sourceAnnotationId: 'ann-1',
              daybookDate: '2026-12-24',
              createdBy: 'user',
              kind: 'note',
              widgetCode: '',
              widgetData: {},
              createdAt: now,
              updatedAt: now,
              deletedAtHlc: null
            },
            placement: {
              id: 'place-custom-yjs',
              deskId: 'desk-welcome',
              leafId: 'leaf-custom-yjs',
              folioId: 'folio-intro',
              x: 412,
              y: 688,
              width: 340,
              height: 224,
              isAutoHeight: false,
              isFolded: false,
              tint: 'celadon',
              flowRole: 'body',
              orderKey: 'z9',
              bridgeNote: '过渡引语',
              headingShift: 1,
              zIndex: 42,
              deletedAtHlc: null
            },
            thread: {
              id: 'thread-custom-spine',
              deskId: 'desk-welcome',
              kind: 'spine',
              fromType: 'placement',
              fromId: 'place-1',
              fromSide: 'bottom',
              toType: 'placement',
              toId: 'place-custom-yjs',
              toSide: 'top',
              routeStyle: 'curve',
              label: '推导',
              tint: 'camellia',
              controlPoints: [{ id: 'cp-1', x: 380, y: 520 }],
              deletedAtHlc: null
            },
            inkStroke: {
              id: 'ink-1',
              deskId: 'desk-welcome',
              points: [
                [100, 120, 0.6],
                [160, 145, 0.8]
              ],
              color: 'var(--accent-seal)',
              size: 5,
              opacity: 0.9,
              createdAt: now,
              deletedAtHlc: null
            }
          }
        ]),
        ...buildFieldOpStmts([
          {
            clientOpId: 'op-custom-1',
            hlc: clock.tick(),
            entityType: 'placement',
            entityId: 'place-custom-yjs',
            field: 'x',
            value: 412
          }
        ]),
        {
          sql: 'INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
          params: ['leaf-custom-yjs', Buffer.from(yjsStep1), 'yjs-op-1', now]
        },
        {
          sql: 'INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
          params: ['leaf-custom-yjs', Buffer.from(yjsStep2), 'yjs-op-2', now + 1]
        },
        {
          sql: `INSERT INTO source_page_ocr(source_id, page, lang, text, words_json, updated_at)
                VALUES ('src-paper-1', 3, 'zh-Hans', '扫描版双栏 OCR 识别文本', '[{"text":"OCR","x":0.1,"y":0.2,"width":0.08,"height":0.03,"line":0}]', ?)`,
          params: [now]
        }
      ]);

      const beforeSnap = await loadVaultSnapshot(handle.pool);
      const archivePath = path.join(root, 'exports', 'full-backup.curebak');
      const exported = await exportVaultBackupFile({
        db: handle.pool,
        blobsDir,
        destPath: archivePath,
        appVersion: '0.2.1'
      });

      expect(exported.archiveBytes).toBeGreaterThan(1024);
      expect(exported.manifest.counts.blobs).toBe(2);
      expect(exported.manifest.counts.missingRemoteBlobs).toBe(0);
      expect(exported.manifest.counts.yjsUpdates).toBe(2);
      expect(exported.manifest.counts.ocrPages).toBe(1);

      const inspected = await inspectVaultBackupFile(archivePath);
      expect(inspected.database.sha256).toBe(exported.manifest.database.sha256);

      // Mutate and destructively alter the live vault after backup was taken
      await handle.pool.execute([
        { sql: 'DELETE FROM threads WHERE id = ?', params: ['thread-custom-spine'] },
        { sql: 'DELETE FROM leaves WHERE id = ?', params: ['leaf-custom-yjs'] },
        {
          sql: `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
                VALUES ('leaf-after-backup', '误操作新增卡', '将被恢复覆盖', '将被恢复覆盖', ?, ?, NULL)`,
          params: [now + 5000, now + 5000]
        },
        {
          sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
          params: ['leaf-after-backup', tokenizeForFts('误操作新增卡'), tokenizeForFts('将被恢复覆盖')]
        }
      ]);
      fs.rmSync(path.join(blobsDir, pdfBlobId), { force: true });
      fs.writeFileSync(path.join(blobsDir, 'deadbeef'.repeat(8)), 'stale-untracked-blob');

      // Atomically restore over the live vault
      await restoreVaultBackupFile({
        archivePath,
        vaultDir,
        stopLiveServices: async () => {
          await handle.close();
        },
        reopenLiveServices: async () => {
          handle = await openDiskTestPool(dbPath);
        }
      });

      const afterSnap = await loadVaultSnapshot(handle.pool);

      // 1. Card count, titles, content, and Yjs history must match 100%
      expect(afterSnap.leaves.map((l) => l.id).sort()).toEqual(
        beforeSnap.leaves.map((l) => l.id).sort()
      );
      expect(afterSnap.leaves.find((l) => l.id === 'leaf-after-backup')).toBeUndefined();
      const restoredCustomLeaf = afterSnap.leaves.find((l) => l.id === 'leaf-custom-yjs')!;
      expect(restoredCustomLeaf.contentMd).toBe(finalMd);
      expect(restoredCustomLeaf.tags).toEqual(['架构', '可靠性']);
      expect(restoredCustomLeaf.daybookDate).toBe('2026-12-24');

      const restoredYjsList = JSON.parse(afterSnap.yjsStates['leaf-custom-yjs']!) as string[];
      expect(restoredYjsList).toHaveLength(2);
      const mergedRestoredYjs = reconcileYjsUpdatesToMarkdown(
        restoredYjsList.map((b64) => new Uint8Array(Buffer.from(b64, 'base64')))
      );
      expect(mergedRestoredYjs?.contentMd).toBe(finalMd);

      // 2. Placement coordinates, dimensions, bridgeNote, and orderKey must match 100%
      expect(afterSnap.placements).toEqual(beforeSnap.placements);
      expect(afterSnap.folios).toEqual(beforeSnap.folios);

      // 3. Threads & controlPoints + inkStrokes + sources + annotations + OCR cache must match 100%
      expect(afterSnap.threads).toEqual(beforeSnap.threads);
      expect(afterSnap.inkStrokes).toEqual(beforeSnap.inkStrokes);
      expect(afterSnap.sources).toEqual(beforeSnap.sources);
      expect(afterSnap.annotations).toEqual(beforeSnap.annotations);

      const ocrRows = await handle.pool.query<{ text: string }>(
        "SELECT text FROM source_page_ocr WHERE source_id = 'src-paper-1' AND page = 3"
      );
      expect(ocrRows[0]?.text).toBe('扫描版双栏 OCR 识别文本');

      // 4. Every attachment's on-disk bytes & SHA-256 digest must match 100%, with stale blobs removed
      const restoredPdfHash = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(blobsDir, pdfBlobId)))
        .digest('hex');
      const restoredImgHash = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(blobsDir, imgBlobId)))
        .digest('hex');
      expect(restoredPdfHash).toBe(pdfBlobId);
      expect(restoredImgHash).toBe(imgBlobId);
      expect(fs.existsSync(path.join(blobsDir, 'deadbeef'.repeat(8)))).toBe(false);

      // Zero staging or .pre-restore directories left behind
      const leftovers = fs
        .readdirSync(vaultDir)
        .filter((name) => name.startsWith('.restore-staging') || name.startsWith('.pre-restore'));
      expect(leftovers).toHaveLength(0);
    } finally {
      await handle.close();
    }
  });

  it('rejects tampered attachments, tampered database, truncated archives, path traversal, and future schema versions without touching live vault', async () => {
    const root = createTempDir('cure-backup-adversarial-');
    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    const dbPath = path.join(vaultDir, 'cure.db');
    fs.mkdirSync(blobsDir, { recursive: true });

    let handle = await openDiskTestPool(dbPath);
    try {
      await ensureVaultSeeded(handle.pool);
      const blobBytes = Buffer.from('immutable-attachment-content-for-tamper-check', 'utf8');
      const blobId = crypto.createHash('sha256').update(blobBytes).digest('hex');
      fs.writeFileSync(path.join(blobsDir, blobId), blobBytes);
      await handle.pool.run(
        `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
         VALUES (?, 'text/plain', ?, 'note.txt', 0, 1, ?)`,
        [blobId, blobBytes.byteLength, Date.now()]
      );

      const goodArchive = path.join(root, 'valid.curebak');
      const { manifest } = await exportVaultBackupFile({
        db: handle.pool,
        blobsDir,
        destPath: goodArchive,
        appVersion: '0.2.1'
      });

      let stopCalled = 0;
      const attemptRestore = (filePath: string) =>
        restoreVaultBackupFile({
          archivePath: filePath,
          vaultDir,
          stopLiveServices: async () => {
            stopCalled += 1;
            await handle.close();
          },
          reopenLiveServices: async () => {
            handle = await openDiskTestPool(dbPath);
          }
        });

      // 1) Non-ZIP garbage file
      const garbageFile = path.join(root, 'garbage.curebak');
      fs.writeFileSync(garbageFile, 'not a zip file at all', 'utf8');
      await expect(attemptRestore(garbageFile)).rejects.toThrow(/ZIP|归档/);

      // 2) Truncated ZIP archive (missing EOCD tail)
      const rawGood = fs.readFileSync(goodArchive);
      const truncatedFile = path.join(root, 'truncated.curebak');
      fs.writeFileSync(truncatedFile, rawGood.subarray(0, Math.floor(rawGood.length * 0.6)));
      await expect(attemptRestore(truncatedFile)).rejects.toThrow(/不完整|截断/);

      // 3) Path traversal entry inside ZIP
      const traversalFile = path.join(root, 'traversal.curebak');
      fs.writeFileSync(
        traversalFile,
        writeRawZip([
          { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
          { name: '../../evil.dll', data: Buffer.from('pwn') }
        ])
      );
      await expect(attemptRestore(traversalFile)).rejects.toThrow(/不安全路径/);

      // 4) 1-byte bit-flip inside attachment payload (SHA-256 mismatch)
      const tamperedBlobData = Buffer.from(blobBytes);
      tamperedBlobData[0]! ^= 0xff;
      const fakeDbFile = path.join(root, 'tmp-db-copy.db');
      await handle.pool.backupTo(fakeDbFile);
      const fakeDbBytes = fs.readFileSync(fakeDbFile);
      const fakeDbSha = crypto.createHash('sha256').update(fakeDbBytes).digest('hex');
      const tamperedBlobManifest: CureBackupManifest = {
        ...manifest,
        database: {
          entryPath: 'vault/cure.db',
          size: fakeDbBytes.byteLength,
          sha256: fakeDbSha
        }
      };
      const tamperedBlobZip = path.join(root, 'tampered-blob.curebak');
      fs.writeFileSync(
        tamperedBlobZip,
        writeRawZip([
          { name: 'manifest.json', data: Buffer.from(JSON.stringify(tamperedBlobManifest)) },
          { name: 'vault/cure.db', data: fakeDbBytes },
          { name: `vault/blobs/${blobId}`, data: tamperedBlobData }
        ])
      );
      await expect(attemptRestore(tamperedBlobZip)).rejects.toThrow(/SHA-256 摘要校验失败/);

      // 5) Future Schema v99 database inside a validly-hashed .curebak (downgrade guard)
      const futureDbPath = path.join(root, 'future-v99.db');
      const fdb = new DatabaseSync(futureDbPath);
      fdb.exec('CREATE TABLE t(x INT); PRAGMA user_version = 99;');
      fdb.close();
      const futureDbBytes = fs.readFileSync(futureDbPath);
      const futureDbSha = crypto.createHash('sha256').update(futureDbBytes).digest('hex');
      const futureManifest: CureBackupManifest = {
        format: CURE_BACKUP_FORMAT,
        formatVersion: CURE_BACKUP_FORMAT_VERSION,
        appVersion: '9.9.0',
        createdAt: Date.now(),
        schemaVersion: 99,
        database: {
          entryPath: 'vault/cure.db',
          size: futureDbBytes.byteLength,
          sha256: futureDbSha
        },
        counts: { ...manifest.counts, blobs: 0 },
        blobs: []
      };
      const futureZip = path.join(root, 'future-v99.curebak');
      fs.writeFileSync(
        futureZip,
        writeRawZip([
          { name: 'manifest.json', data: Buffer.from(JSON.stringify(futureManifest)) },
          { name: 'vault/cure.db', data: futureDbBytes }
        ])
      );
      await expect(attemptRestore(futureZip)).rejects.toThrow(/高于当前客户端支持版本/);

      // Live services were NEVER even stopped during any of the 5 rejected restore attempts!
      expect(stopCalled).toBe(0);
      const stillAlive = await loadVaultSnapshot(handle.pool);
      expect(stillAlive.desks.length).toBeGreaterThan(0);
      expect(fs.readFileSync(path.join(blobsDir, blobId))).toEqual(blobBytes);
    } finally {
      await handle.close();
    }
  });

  it('rolls back atomically to .pre-restore snapshot if reopening live services fails, and guards missing local blobs on export', async () => {
    const root = createTempDir('cure-backup-rollback-');
    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    const dbPath = path.join(vaultDir, 'cure.db');
    fs.mkdirSync(blobsDir, { recursive: true });

    let handle = await openDiskTestPool(dbPath);
    try {
      await ensureVaultSeeded(handle.pool);
      const archivePath = path.join(root, 'baseline.curebak');
      await exportVaultBackupFile({
        db: handle.pool,
        blobsDir,
        destPath: archivePath,
        appVersion: '0.2.1'
      });

      // Add a precious card to the live vault AFTER the backup
      const now = Date.now();
      await handle.pool.run(
        `INSERT INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
         VALUES ('leaf-precious', '绝不能丢失的本地卡片', '回滚保护验证', '## 绝不能丢失的本地卡片', ?, ?, NULL)`,
        [now, now]
      );

      // Simulate failure on the FIRST reopen attempt during restore -> Phase D must roll back to pre-restore DB!
      let failFirstReopen = true;
      await expect(
        restoreVaultBackupFile({
          archivePath,
          vaultDir,
          stopLiveServices: async () => {
            await handle.close();
          },
          reopenLiveServices: async () => {
            if (failFirstReopen) {
              failFirstReopen = false;
              throw new Error('模拟挂载新库时意外中断');
            }
            handle = await openDiskTestPool(dbPath);
          }
        })
      ).rejects.toThrow(/模拟挂载新库时意外中断/);

      const afterRollback = await loadVaultSnapshot(handle.pool);
      expect(afterRollback.leaves.find((l) => l.id === 'leaf-precious')?.title).toBe(
        '绝不能丢失的本地卡片'
      );

      // Also verify export honesty: local_present=1 with missing file must throw, local_present=0 must count missingRemoteBlobs
      const ghostId = 'a'.repeat(64);
      const remoteOnlyId = 'b'.repeat(64);
      await handle.pool.execute([
        {
          sql: `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
                VALUES (?, 'application/pdf', 100, 'missing-local.pdf', 0, 1, ?)`,
          params: [ghostId, now]
        }
      ]);
      await expect(
        exportVaultBackupFile({
          db: handle.pool,
          blobsDir,
          destPath: path.join(root, 'should-fail.curebak'),
          appVersion: '0.2.1'
        })
      ).rejects.toThrow(/本地附件文件缺失/);

      await handle.pool.execute([
        { sql: 'DELETE FROM blobs WHERE blob_id = ?', params: [ghostId] },
        {
          sql: `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
                VALUES (?, 'application/pdf', 200, 'cloud-only.pdf', 1, 0, ?)`,
          params: [remoteOnlyId, now]
        }
      ]);
      const honestExport = await exportVaultBackupFile({
        db: handle.pool,
        blobsDir,
        destPath: path.join(root, 'honest-remote.curebak'),
        appVersion: '0.2.1'
      });
      expect(honestExport.manifest.counts.missingRemoteBlobs).toBe(1);
    } finally {
      await handle.close();
    }
  });

  it('executes backupTo and live swap end-to-end across worker_threads SqlitePool when dbWorker.js is built', async () => {
    const builtWorkerPath = path.resolve(__dirname, '../../../out/main/dbWorker.js');
    if (!fs.existsSync(builtWorkerPath)) {
      return;
    }

    const root = createTempDir('cure-backup-worker-');
    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    const dbPath = path.join(vaultDir, 'cure.db');
    fs.mkdirSync(blobsDir, { recursive: true });

    let pool: SqlitePool | null = new SqlitePool(dbPath, builtWorkerPath);
    try {
      await pool.open();
      await ensureVaultSeeded(pool);

      const archivePath = path.join(root, 'worker-pool.curebak');
      const exported = await exportVaultBackupFile({
        db: pool,
        blobsDir,
        destPath: archivePath,
        appVersion: '0.2.1'
      });
      expect(exported.manifest.counts.leaves).toBeGreaterThanOrEqual(5);

      await pool.run('DELETE FROM leaves WHERE id = ?', ['leaf-welcome-1']);

      await restoreVaultBackupFile({
        archivePath,
        vaultDir,
        stopLiveServices: async () => {
          if (pool) {
            await pool.close();
            pool = null;
          }
        },
        reopenLiveServices: async () => {
          const next = new SqlitePool(dbPath, builtWorkerPath);
          await next.open();
          pool = next;
        }
      });

      const restoredRows = await pool!.query<{ id: string }>(
        "SELECT id FROM leaves WHERE id = 'leaf-welcome-1'"
      );
      expect(restoredRows).toHaveLength(1);
    } finally {
      await pool?.close();
    }
  });

  it('blocks duplicate manifest.blobs rogue-file injection, rejects archives inside vaultDir, rotates device_id on migration, handles manifest-last >64KiB archives, and retries transient Windows EBUSY/EPERM locks', async () => {
    const root = createTempDir('cure-backup-hardening-');
    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    const dbPath = path.join(vaultDir, 'cure.db');
    fs.mkdirSync(blobsDir, { recursive: true });

    let handle = await openDiskTestPool(dbPath);
    try {
      await ensureVaultSeeded(handle.pool);
      const sourceMeta = await handle.pool.query<{ value: string }>(
        "SELECT value FROM vault_meta WHERE key = 'device_id'"
      );
      const sourceDeviceId = sourceMeta[0]!.value;
      expect(sourceDeviceId.length).toBeGreaterThan(8);

      // Multi-chunk (>64 KiB * 3 = 200 KiB) binary attachment to exercise streaming chunk boundaries
      const bigBytes = crypto.randomBytes(200 * 1024 + 371);
      const bigBlobId = crypto.createHash('sha256').update(bigBytes).digest('hex');
      fs.writeFileSync(path.join(blobsDir, bigBlobId), bigBytes);
      await handle.pool.run(
        `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
         VALUES (?, 'application/octet-stream', ?, 'corpus.bin', 0, 1, ?)`,
        [bigBlobId, bigBytes.byteLength, Date.now()]
      );

      const exportedPath = path.join(root, 'migration.curebak');
      const { manifest } = await exportVaultBackupFile({
        db: handle.pool,
        blobsDir,
        destPath: exportedPath,
        appVersion: '0.2.1'
      });

      // Prepare snapshot DB bytes for adversarial & manifest-last ZIP tests
      const snapDbFile = path.join(root, 'raw-snap.db');
      await handle.pool.backupTo(snapDbFile);
      const sdb = new DatabaseSync(snapDbFile);
      sdb.exec(
        "PRAGMA journal_mode = DELETE; DELETE FROM vault_meta WHERE key = 'device_id';"
      );
      sdb.close();
      const snapDbBytes = fs.readFileSync(snapDbFile);
      const snapDbSha = crypto.createHash('sha256').update(snapDbBytes).digest('hex');

      // 1) Adversarial duplicate manifest.blobs + undeclared rogue blob MUST be rejected
      const rogueBlobId = 'f'.repeat(64);
      const dupBlobEntry = manifest.blobs[0]!;
      const bypassManifest: CureBackupManifest = {
        ...manifest,
        database: { entryPath: 'vault/cure.db', size: snapDbBytes.byteLength, sha256: snapDbSha },
        blobs: [dupBlobEntry, dupBlobEntry]
      };
      const bypassZip = path.join(root, 'dup-manifest-rogue.curebak');
      fs.writeFileSync(
        bypassZip,
        writeRawZip([
          { name: 'manifest.json', data: Buffer.from(JSON.stringify(bypassManifest)) },
          { name: 'vault/cure.db', data: snapDbBytes },
          { name: `vault/blobs/${bigBlobId}`, data: bigBytes },
          { name: `vault/blobs/${rogueBlobId}`, data: Buffer.from('unverified-rogue-payload') }
        ])
      );
      await expect(inspectVaultBackupFile(bypassZip)).rejects.toThrow(/重复附件记录|未声明/);

      // 2) Directory path-traversal entry (`../../evil/`) MUST be rejected
      const dirTraversalZip = path.join(root, 'dir-traversal.curebak');
      fs.writeFileSync(
        dirTraversalZip,
        writeRawZip([
          { name: '../../evil/', data: Buffer.alloc(0) },
          { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }
        ])
      );
      await expect(inspectVaultBackupFile(dirTraversalZip)).rejects.toThrow(/目录条目|不安全/);

      // 3) Archive stored inside live vaultDir MUST be rejected without deleting the archive
      const insideArchive = path.join(blobsDir, 'accidentally-inside.curebak');
      fs.copyFileSync(exportedPath, insideArchive);
      await expect(
        restoreVaultBackupFile({
          archivePath: insideArchive,
          vaultDir,
          stopLiveServices: async () => {
            await handle.close();
          },
          reopenLiveServices: async () => {
            handle = await openDiskTestPool(dbPath);
          }
        })
      ).rejects.toThrow(/移出当前应用内部文库目录/);
      expect(fs.existsSync(insideArchive)).toBe(true);
      fs.rmSync(insideArchive, { force: true });

      // 4) Archive with `manifest.json` placed LAST (after >64 KiB blob & cure.db) + 3 transient EBUSY/EPERM rename locks
      const manifestLast: CureBackupManifest = {
        ...manifest,
        database: { entryPath: 'vault/cure.db', size: snapDbBytes.byteLength, sha256: snapDbSha }
      };
      const manifestLastZip = path.join(root, 'manifest-last.curebak');
      fs.writeFileSync(
        manifestLastZip,
        writeRawZip([
          { name: `vault/blobs/${bigBlobId}`, data: bigBytes },
          { name: 'vault/cure.db', data: snapDbBytes },
          { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifestLast)) }
        ])
      );

      let transientFaultsRemaining = 3;
      await restoreVaultBackupFile({
        archivePath: exportedPath,
        vaultDir,
        renameImpl: (from, to) => {
          if (transientFaultsRemaining > 0) {
            transientFaultsRemaining -= 1;
            const err = Object.assign(new Error('Simulated Windows Defender transient lock'), {
              code: transientFaultsRemaining % 2 === 0 ? 'EBUSY' : 'EPERM'
            });
            throw err;
          }
          fs.renameSync(from, to);
        },
        stopLiveServices: async () => {
          await handle.close();
        },
        reopenLiveServices: async () => {
          handle = await openDiskTestPool(dbPath);
          await ensureVaultSeeded(handle.pool);
        }
      });
      expect(transientFaultsRemaining).toBe(0);

      // Verify manifest-last archive also passes full cryptographic inspection & restore
      const lastInspected = await inspectVaultBackupFile(manifestLastZip);
      expect(lastInspected.blobs[0]?.sha256).toBe(bigBlobId);
      expect(fs.readFileSync(path.join(blobsDir, bigBlobId))).toEqual(bigBytes);

      // 5) Restored vault must receive a fresh device_id so old & new machines never collide in HLC or /v1/devices
      const restoredMeta = await handle.pool.query<{ value: string }>(
        "SELECT value FROM vault_meta WHERE key = 'device_id'"
      );
      const restoredDeviceId = restoredMeta[0]!.value;
      expect(restoredDeviceId.length).toBeGreaterThan(8);
      expect(restoredDeviceId).not.toBe(sourceDeviceId);
    } finally {
      await handle.close();
    }
  });

  it('preserves 50-revision card history & sync-conflict snapshots across .curebak export/restore, rolls back history on reopen failure, supports legacy v0.4.0 archives without histories, and blocks history bijection/tamper attacks (v0.5.0)', async () => {
    const root = createTempDir('cure-backup-histories-');
    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    const historyDir = path.join(vaultDir, 'history');
    const dbPath = path.join(vaultDir, 'cure.db');
    fs.mkdirSync(blobsDir, { recursive: true });

    let handle = await openDiskTestPool(dbPath);
    try {
      await ensureVaultSeeded(handle.pool);

      // Record 52 revisions on leaf-welcome-1 (pruned to 50) + a sync-conflict revision on leaf:special
      for (let i = 1; i <= 52; i++) {
        await recordLeafRevision({
          vaultDir,
          leafId: 'leaf-welcome-1',
          title: `修订版标题 #${i}`,
          contentMd: `## 修订版标题 #${i}\n\n第 ${i} 次本地离线保存内容。`,
          source: i === 52 ? 'restore-backup' : 'edit',
          deviceId: 'win-desktop-dev',
          createdAt: 1_736_000_000_000 + i * 1000
        });
      }
      await recordLeafRevision({
        vaultDir,
        leafId: 'leaf:colon-id',
        title: '多端并发冲突快照',
        contentMd: '## 多端并发冲突快照\n\n保留远端合并前的冲突副本。',
        source: 'sync-conflict',
        deviceId: 'android-phone-dev',
        createdAt: 1_736_000_100_000
      });
      // Transient `.tmp-*` file inside history/ must be ignored on export
      fs.writeFileSync(path.join(historyDir, 'leaf-welcome-1.jsonl.tmp-orphan'), 'partial-crash', 'utf8');

      const beforeRevs1 = await listLeafRevisions(vaultDir, 'leaf-welcome-1', { order: 'asc' });
      const beforeRevs2 = await listLeafRevisions(vaultDir, 'leaf:colon-id', { order: 'asc' });
      expect(beforeRevs1).toHaveLength(50);
      expect(beforeRevs1[0]?.title).toBe('修订版标题 #3');
      expect(beforeRevs1[49]?.source).toBe('restore-backup');
      expect(beforeRevs2).toHaveLength(1);
      expect(beforeRevs2[0]?.source).toBe('sync-conflict');

      const archiveV050 = path.join(root, 'with-histories.curebak');
      const exported = await exportVaultBackupFile({
        db: handle.pool,
        blobsDir,
        destPath: archiveV050,
        appVersion: '0.5.0'
      });
      expect(exported.manifest.histories).toHaveLength(2);

      const inspected = await inspectVaultBackupFile(archiveV050);
      expect(inspected.histories).toHaveLength(2);

      // Mutate live history after backup: wipe leaf-welcome-1 history and add an untracked post-backup leaf history
      fs.rmSync(path.join(historyDir, 'leaf-welcome-1.jsonl'), { force: true });
      await recordLeafRevision({
        vaultDir,
        leafId: 'leaf-post-backup',
        title: '备份后新增的历史',
        contentMd: '如果恢复失败回滚，本条历史绝不能丢失；如果恢复成功，本条应被替换。'
      });

      // 1) Simulate reopen failure -> atomic rollback MUST restore post-backup `history/` untouched!
      let failOnce = true;
      await expect(
        restoreVaultBackupFile({
          archivePath: archiveV050,
          vaultDir,
          stopLiveServices: async () => {
            await handle.close();
          },
          reopenLiveServices: async () => {
            if (failOnce) {
              failOnce = false;
              throw new Error('模拟恢复后重启失败');
            }
            handle = await openDiskTestPool(dbPath);
          }
        })
      ).rejects.toThrow(/模拟恢复后重启失败/);

      const rolledBackPost = await listLeafRevisions(vaultDir, 'leaf-post-backup');
      expect(rolledBackPost).toHaveLength(1);
      expect(rolledBackPost[0]?.title).toBe('备份后新增的历史');

      // 2) Full atomic restore succeeds -> 50 revisions + sync-conflict snapshot recovered byte-for-byte!
      await restoreVaultBackupFile({
        archivePath: archiveV050,
        vaultDir,
        stopLiveServices: async () => {
          await handle.close();
        },
        reopenLiveServices: async () => {
          handle = await openDiskTestPool(dbPath);
        }
      });

      expect(await listLeafRevisions(vaultDir, 'leaf-welcome-1', { order: 'asc' })).toEqual(beforeRevs1);
      expect(await listLeafRevisions(vaultDir, 'leaf:colon-id', { order: 'asc' })).toEqual(beforeRevs2);
      expect(await listLeafRevisions(vaultDir, 'leaf-post-backup')).toHaveLength(0);

      // Prepare clean snapshot DB bytes for legacy v0.4.0 & adversarial history archives
      const snapDbFile = path.join(root, 'snap-v040.db');
      await handle.pool.backupTo(snapDbFile);
      const sdb = new DatabaseSync(snapDbFile);
      sdb.exec("PRAGMA journal_mode = DELETE; DELETE FROM vault_meta WHERE key = 'device_id';");
      sdb.close();
      const snapDbBytes = fs.readFileSync(snapDbFile);
      const snapDbSha = crypto.createHash('sha256').update(snapDbBytes).digest('hex');

      const baseManifestNoHistory: CureBackupManifest = {
        format: CURE_BACKUP_FORMAT,
        formatVersion: CURE_BACKUP_FORMAT_VERSION,
        appVersion: '0.4.0',
        createdAt: Date.now(),
        schemaVersion: exported.manifest.schemaVersion,
        database: { entryPath: 'vault/cure.db', size: snapDbBytes.byteLength, sha256: snapDbSha },
        counts: { ...exported.manifest.counts, blobs: 0 },
        blobs: []
      };

      // 3) Adversarial: Tampered `vault/history/leaf-welcome-1.jsonl` SHA-256 mismatch
      const goodHistPayload = Buffer.from('{"revId":"r1","contentMd":"ok","createdAt":1}\n', 'utf8');
      const goodHistSha = crypto.createHash('sha256').update(goodHistPayload).digest('hex');
      const tamperedHistZip = path.join(root, 'tampered-history.curebak');
      fs.writeFileSync(
        tamperedHistZip,
        writeRawZip([
          {
            name: 'manifest.json',
            data: Buffer.from(
              JSON.stringify({
                ...baseManifestNoHistory,
                histories: [{ fileName: 'leaf-1.jsonl', size: goodHistPayload.byteLength, sha256: goodHistSha }]
              })
            )
          },
          { name: 'vault/cure.db', data: snapDbBytes },
          { name: 'vault/history/leaf-1.jsonl', data: Buffer.from('{"revId":"r1","contentMd":"TAMPER","createdAt":1}\n') }
        ])
      );
      await expect(inspectVaultBackupFile(tamperedHistZip)).rejects.toThrow(/卡片历史记录.*SHA-256/);

      // 4) Adversarial: Undeclared rogue `vault/history/rogue.jsonl` inside ZIP
      const rogueHistZip = path.join(root, 'rogue-history.curebak');
      fs.writeFileSync(
        rogueHistZip,
        writeRawZip([
          { name: 'manifest.json', data: Buffer.from(JSON.stringify(baseManifestNoHistory)) },
          { name: 'vault/cure.db', data: snapDbBytes },
          { name: 'vault/history/rogue.jsonl', data: goodHistPayload }
        ])
      );
      await expect(inspectVaultBackupFile(rogueHistZip)).rejects.toThrow(/清单未声明的条目/);

      // 5) Adversarial: Windows reserved filename `CON.jsonl` and NTFS case-collision `leafA.jsonl` + `LEAFA.jsonl`
      const reservedHistZip = path.join(root, 'reserved-con.curebak');
      fs.writeFileSync(
        reservedHistZip,
        writeRawZip([
          {
            name: 'manifest.json',
            data: Buffer.from(
              JSON.stringify({
                ...baseManifestNoHistory,
                histories: [{ fileName: 'CON.jsonl', size: goodHistPayload.byteLength, sha256: goodHistSha }]
              })
            )
          },
          { name: 'vault/cure.db', data: snapDbBytes },
          { name: 'vault/history/CON.jsonl', data: goodHistPayload }
        ])
      );
      await expect(inspectVaultBackupFile(reservedHistZip)).rejects.toThrow(/非法卡片历史/);

      const caseCollisionZip = path.join(root, 'case-collision.curebak');
      fs.writeFileSync(
        caseCollisionZip,
        writeRawZip([
          {
            name: 'manifest.json',
            data: Buffer.from(
              JSON.stringify({
                ...baseManifestNoHistory,
                histories: [
                  { fileName: 'leafA.jsonl', size: goodHistPayload.byteLength, sha256: goodHistSha },
                  { fileName: 'LEAFA.jsonl', size: goodHistPayload.byteLength, sha256: goodHistSha }
                ]
              })
            )
          },
          { name: 'vault/cure.db', data: snapDbBytes },
          { name: 'vault/history/leafA.jsonl', data: goodHistPayload },
          { name: 'vault/history/LEAFA.jsonl', data: goodHistPayload }
        ])
      );
      await expect(inspectVaultBackupFile(caseCollisionZip)).rejects.toThrow(/重复或大小写冲突/);

      // 6) Backward compatibility: restoring a legacy v0.4.0 `.curebak` (no `histories` field) succeeds and clears stale live history
      const legacyV040Zip = path.join(root, 'legacy-v040.curebak');
      fs.writeFileSync(
        legacyV040Zip,
        writeRawZip([
          { name: 'manifest.json', data: Buffer.from(JSON.stringify(baseManifestNoHistory)) },
          { name: 'vault/cure.db', data: snapDbBytes }
        ])
      );
      await restoreVaultBackupFile({
        archivePath: legacyV040Zip,
        vaultDir,
        stopLiveServices: async () => {
          await handle.close();
        },
        reopenLiveServices: async () => {
          handle = await openDiskTestPool(dbPath);
        }
      });
      expect(await listLeafRevisions(vaultDir, 'leaf-welcome-1')).toHaveLength(0);
    } finally {
      await handle.close();
    }
  });
});

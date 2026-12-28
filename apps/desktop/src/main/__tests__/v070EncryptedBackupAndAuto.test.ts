import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getDefaultAutoBackupsDir,
  listAutoBackups,
  runAutoBackupIfDue
} from '../autoBackup';
import { readAppConfig, writeAppConfig } from '../config';
import { DB_MIGRATIONS } from '../db/migrations';
import {
  ENCRYPTED_BACKUP_MAGIC,
  EncryptedBackupError,
  exportVaultBackupFile,
  inspectVaultBackupFile,
  isEncryptedVaultBackupFile,
  restoreVaultBackupFile
} from '../vaultBackup';

function createSeededVaultDir(rootDir: string): {
  vaultDir: string;
  dbPath: string;
  blobsDir: string;
  historyDir: string;
  bigBlobId: string;
  bigBlobBytes: Buffer;
} {
  const vaultDir = path.join(rootDir, 'vault');
  const blobsDir = path.join(vaultDir, 'blobs');
  const historyDir = path.join(vaultDir, 'history');
  fs.mkdirSync(blobsDir, { recursive: true });
  fs.mkdirSync(historyDir, { recursive: true });
  const dbPath = path.join(vaultDir, 'cure.db');

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  for (const mig of DB_MIGRATIONS) {
    for (const stmt of mig.statements) db.exec(stmt);
    db.exec(`PRAGMA user_version = ${mig.version}`);
  }

  // Create a 180 KiB attachment so encryption spans 3 full 64 KiB AES-256-GCM chunks
  const bigBlobBytes = crypto.randomBytes(180 * 1024);
  const bigBlobId = crypto.createHash('sha256').update(bigBlobBytes).digest('hex');
  fs.writeFileSync(path.join(blobsDir, bigBlobId), bigBlobBytes);

  const now = 1_766_900_000_000;
  db.prepare(
    `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
     VALUES ('desk-secret-1', 'CONFIDENTIAL_THESIS_BOARD_MARKER', 'spatial', NULL, '{}', ?, ?, NULL)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
     VALUES ('leaf-secret-1', 'TOP_SECRET_RESEARCH_FINDING', 'TOP_SECRET_RESEARCH_FINDING', '# TOP_SECRET_RESEARCH_FINDING', '[]', 'note', 'user', 'note', '', '{}', ?, ?, NULL)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
     VALUES (?, 'application/pdf', ?, 'confidential-paper.pdf', 1, 1, ?)`
  ).run(bigBlobId, bigBlobBytes.byteLength, now);
  db.prepare(
    `INSERT INTO field_clocks(entity_type, entity_id, field, hlc)
     VALUES ('leaf', 'leaf-secret-1', 'title', '01766900000000:0001:dev-main')`
  ).run();
  db.close();

  fs.writeFileSync(
    path.join(historyDir, 'leaf-secret-1.jsonl'),
    `${JSON.stringify({ id: 'rev-1', createdAt: now, reason: 'edit', title: 'TOP_SECRET_RESEARCH_FINDING', contentMd: '# Rev 1', charCount: 7 })}\n`,
    'utf8'
  );

  return { vaultDir, dbPath, blobsDir, historyDir, bigBlobId, bigBlobBytes };
}

function makeDirectBackupSource(dbPath: string) {
  return {
    backupTo: async (destPath: string) => {
      const db = new DatabaseSync(dbPath);
      try {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
        db.prepare('VACUUM INTO ?').run(destPath);
      } finally {
        db.close();
      }
    },
    queryOnWriter: async <T = Record<string, unknown>>(sql: string): Promise<T[]> => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return db.prepare(sql).all() as unknown as T[];
      } finally {
        db.close();
      }
    }
  };
}

describe('v0.7.0 Encrypted CUREBAK2 Streaming AES-256-GCM Backups & Rolling Daily Auto-Backup', { timeout: 25_000 }, () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      try {
        fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
      } catch {}
    }
  });

  it('encrypts multi-chunk .curebak archives with CUREBAK2 AES-256-GCM, rejects tamper/truncation/wrong passphrase, and preserves v1 plaintext compatibility', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-v070-encbak-'));
    tempDirs.push(root);
    const seeded = createSeededVaultDir(root);
    const dbAdapter = makeDirectBackupSource(seeded.dbPath);

    // 1. Short passphrase (< 8 chars) rejected cleanly
    await expect(
      exportVaultBackupFile({
        db: dbAdapter,
        blobsDir: seeded.blobsDir,
        historyDir: seeded.historyDir,
        destPath: path.join(root, 'short.curebak'),
        appVersion: '0.7.0',
        passphrase: 'short'
      })
    ).rejects.toMatchObject({ code: 'PASSPHRASE_TOO_SHORT' });

    // 2. Export encrypted CUREBAK2 archive (using default 210k PBKDF2 iterations!)
    const encPath = path.join(root, 'encrypted.curebak');
    const encOut = await exportVaultBackupFile({
      db: dbAdapter,
      blobsDir: seeded.blobsDir,
      historyDir: seeded.historyDir,
      destPath: encPath,
      appVersion: '0.7.0',
      passphrase: 'strong-research-vault-passphrase'
    });
    expect(encOut.encrypted).toBe(true);
    expect(isEncryptedVaultBackupFile(encPath)).toBe(true);

    const rawBytes = fs.readFileSync(encPath);
    expect(rawBytes.subarray(0, 8).toString('ascii')).toBe(ENCRYPTED_BACKUP_MAGIC);
    expect(rawBytes.includes(Buffer.from('TOP_SECRET_RESEARCH_FINDING', 'utf8'))).toBe(false);
    expect(rawBytes.includes(Buffer.from('CONFIDENTIAL_THESIS_BOARD_MARKER', 'utf8'))).toBe(false);
    expect(rawBytes.includes(Buffer.from('manifest.json', 'utf8'))).toBe(false);

    // 3. Missing & wrong passphrase rejected before touching any live vault
    await expect(inspectVaultBackupFile(encPath)).rejects.toBeInstanceOf(EncryptedBackupError);
    await expect(inspectVaultBackupFile(encPath)).rejects.toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
    await expect(
      inspectVaultBackupFile(encPath, { passphrase: 'wrong-passphrase-attempt' })
    ).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });

    // 4. Bit-flip tamper in middle chunk & truncated archive without terminal isFinal=1 chunk rejected
    const flippedPath = path.join(root, 'flipped.curebak');
    const flippedBuf = Buffer.from(rawBytes);
    const midIdx = Math.floor(flippedBuf.length / 2);
    flippedBuf[midIdx] = (flippedBuf[midIdx] ?? 0) ^ 0xff;
    fs.writeFileSync(flippedPath, flippedBuf);
    await expect(
      inspectVaultBackupFile(flippedPath, { passphrase: 'strong-research-vault-passphrase' })
    ).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });

    // Truncate right after the first 64 KiB encrypted chunk (36B header + 17B meta + 65536B ct + 16B tag = 65605B)
    const truncatedAfterChunk0 = path.join(root, 'truncated-chunk0.curebak');
    fs.writeFileSync(truncatedAfterChunk0, rawBytes.subarray(0, 36 + 17 + 65536 + 16));
    await expect(
      inspectVaultBackupFile(truncatedAfterChunk0, { passphrase: 'strong-research-vault-passphrase' })
    ).rejects.toMatchObject({ code: 'CORRUPT_ENCRYPTED_ARCHIVE' });

    // 5. Restore encrypted archive into a fresh target vault directory and verify byte-for-byte integrity
    const targetVaultDir = path.join(root, 'restored-vault');
    const restoredManifest = await restoreVaultBackupFile({
      archivePath: encPath,
      vaultDir: targetVaultDir,
      passphrase: 'strong-research-vault-passphrase',
      stopLiveServices: async () => {},
      reopenLiveServices: async () => {}
    });
    expect(restoredManifest.counts.leaves).toBe(1);
    expect(restoredManifest.counts.blobs).toBe(1);
    expect(fs.readFileSync(path.join(targetVaultDir, 'blobs', seeded.bigBlobId))).toEqual(
      seeded.bigBlobBytes
    );
    expect(
      fs.readFileSync(path.join(targetVaultDir, 'history', 'leaf-secret-1.jsonl'), 'utf8')
    ).toContain('TOP_SECRET_RESEARCH_FINDING');

    // 6. Plaintext v1 .curebak remains 100% backward-compatible with empty/omitted passphrase
    const plainPath = path.join(root, 'plain-v1.curebak');
    const plainOut = await exportVaultBackupFile({
      db: dbAdapter,
      blobsDir: seeded.blobsDir,
      historyDir: seeded.historyDir,
      destPath: plainPath,
      appVersion: '0.7.0'
    });
    expect(plainOut.encrypted).toBe(false);
    expect(isEncryptedVaultBackupFile(plainPath)).toBe(false);
    const plainInspected = await inspectVaultBackupFile(plainPath);
    expect(plainInspected.counts.leaves).toBe(1);
  }, 25_000);

  it('runs rolling daily auto-backups, skips unchanged vault days, prunes beyond keepLast=7 while sparing manual backups, and persists AppConfig.autoBackup', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-v070-autobak-'));
    tempDirs.push(root);
    const seeded = createSeededVaultDir(root);
    const dbAdapter = makeDirectBackupSource(seeded.dbPath);
    const backupsDir = getDefaultAutoBackupsDir(root);
    fs.mkdirSync(backupsDir, { recursive: true });

    // Place a manual user backup in the same folder — must NEVER be pruned!
    const manualFile = path.join(backupsDir, 'manual-milestone-before-defense.curebak');
    fs.writeFileSync(manualFile, 'keep-me');

    // Config round-trip
    writeAppConfig(root, {
      theme: 'light',
      zoomPercent: 100,
      autoBackup: { enabled: true, keepLast: 7, backupsDir }
    });
    const cfg = readAppConfig(root);
    expect(cfg.autoBackup).toEqual({ enabled: true, keepLast: 7, backupsDir });

    // Disabled flag skips immediately
    const disabledRes = await runAutoBackupIfDue({
      db: dbAdapter,
      blobsDir: seeded.blobsDir,
      historyDir: seeded.historyDir,
      backupsDir,
      appVersion: '0.7.0',
      enabled: false
    });
    expect(disabledRes.status).toBe('disabled');

    // Day 1: creates auto-2026-12-01.curebak
    const dayMs = (day: number) => new Date(2026, 11, day, 12, 0, 0).getTime();
    const d1 = await runAutoBackupIfDue({
      db: dbAdapter,
      blobsDir: seeded.blobsDir,
      historyDir: seeded.historyDir,
      backupsDir,
      appVersion: '0.7.0',
      nowMs: dayMs(1)
    });
    expect(d1.status).toBe('created');
    expect(path.basename(d1.archivePath!)).toBe('auto-2026-12-01.curebak');

    // Same Day 1 again: skipped_already_today
    const d1Repeat = await runAutoBackupIfDue({
      db: dbAdapter,
      blobsDir: seeded.blobsDir,
      historyDir: seeded.historyDir,
      backupsDir,
      appVersion: '0.7.0',
      nowMs: dayMs(1) + 3_600_000
    });
    expect(d1Repeat.status).toBe('skipped_already_today');

    // Day 2 with ZERO vault edits: skipped_unchanged!
    const d2Unchanged = await runAutoBackupIfDue({
      db: dbAdapter,
      blobsDir: seeded.blobsDir,
      historyDir: seeded.historyDir,
      backupsDir,
      appVersion: '0.7.0',
      nowMs: dayMs(2)
    });
    expect(d2Unchanged.status).toBe('skipped_unchanged');
    expect(listAutoBackups(backupsDir)).toHaveLength(1);

    // Days 2..10 with real vault edits each day -> retains newest 7 (days 4..10) and prunes days 1..3
    for (let day = 2; day <= 10; day++) {
      const db = new DatabaseSync(seeded.dbPath);
      db.prepare('UPDATE leaves SET updated_at = ?, title = ? WHERE id = ?').run(
        dayMs(day),
        `Updated Day ${day}`,
        'leaf-secret-1'
      );
      db.prepare(
        "UPDATE field_clocks SET hlc = ? WHERE entity_type = 'leaf' AND entity_id = 'leaf-secret-1' AND field = 'title'"
      ).run(`${String(dayMs(day)).padStart(13, '0')}:0001:dev-main`);
      db.close();

      const res = await runAutoBackupIfDue({
        db: dbAdapter,
        blobsDir: seeded.blobsDir,
        historyDir: seeded.historyDir,
        backupsDir,
        appVersion: '0.7.0',
        keepLast: 7,
        nowMs: dayMs(day)
      });
      expect(res.status).toBe('created');
    }

    const retained = listAutoBackups(backupsDir);
    expect(retained).toHaveLength(7);
    expect(retained[0]!.fileName).toBe('auto-2026-12-10.curebak');
    expect(retained[6]!.fileName).toBe('auto-2026-12-04.curebak');
    expect(fs.existsSync(path.join(backupsDir, 'auto-2026-12-01.curebak'))).toBe(false);
    expect(fs.existsSync(manualFile)).toBe(true);
  }, 25_000);
});

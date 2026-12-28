import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';
import { HlcClock, createAcademicYjsCodec } from '@cure/core';
import {
  compactOpsForCheckpoint,
  decodeSyncPairingBundle,
  decryptSyncOpBatch,
  deriveVaultKeyring,
  deriveVaultKeys,
  encodeSyncPairingBundle,
  encryptSyncOpEnvelope,
  generateSaltBase64,
  packCasBlobForUpload,
  resolveCasBlobLookupNames,
  unpackAndVerifyCasBlobDownload,
  type SequencedOp
} from '@cure/sync-protocol';
import {
  getDefaultAutoBackupsDir,
  listAutoBackups,
  readAutoBackupState,
  runAutoBackupIfDue
} from '../autoBackup';
import type { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import { registerBlobClipperIpc } from '../ipc/blobClipperIpc';
import {
  buildCheckpointSnapshotOpsFromDb,
  registerSyncAiBridgeIpc
} from '../ipc/syncAiBridgeIpc';
import { applyRemoteOpsInDb } from '../syncRepository';
import { exportVaultBackupFile, extractAndVerifyVaultBackup } from '../vaultBackup';
import { EncryptedBackupError, isEncryptedVaultBackupFile } from '../vaultBackupCrypto';
import {
  buildEntityUpserts,
  buildFieldOpStmts,
  loadVaultSnapshot
} from '../vaultRepository';

const academicYjs = createAcademicYjsCodec(Y);
const tempDirs: string[] = [];

function makeTempDir(prefix = 'cure-v070-desktop-'): string {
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
    return v instanceof Uint8Array ? v : JSON.stringify(v);
  });
}

async function openTestPool(dbFile: string): Promise<{ pool: SqlitePool; close: () => void }> {
  let db: DatabaseSync | null = await openAndMigrateDatabase(dbFile, 'writer');
  const query = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> =>
    db!
      .prepare(sql)
      .all(...toSqlParams(params))
      .map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];

  const pool = {
    query,
    queryOnWriter: query,
    run: async (sql: string, params: unknown[] = []) => {
      const info = db!.prepare(sql).run(...toSqlParams(params));
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },
    execute: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      if (!db || statements.length === 0) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) db.prepare(s.sql).run(...toSqlParams(s.params));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    backupTo: async (destFile: string) => {
      if (!db) throw new Error('DB closed');
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      const escaped = destFile.replaceAll("'", "''");
      db.exec(`VACUUM INTO '${escaped}'`);
    }
  } as unknown as SqlitePool;

  return {
    pool,
    close: () => {
      try { db?.close(); } catch {}
      db = null;
    }
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('v0.7.0 Multi-Epoch E2EE Keyring, SQLite Checkpoint Ops & Encrypted/Auto-Backup IPCs', { timeout: 25_000 }, () => {
  it('builds HLC-exact checkpoint ops from SQLite, excludes untouched local seed rows, and bootstraps a new device across rotated E2EE epochs', async () => {
    const dir = makeTempDir('cure-v070-ckpt-ipc-');
    const src = await openTestPool(path.join(dir, 'src.db'));
    const dst = await openTestPool(path.join(dir, 'dst.db'));

    try {
      const now = 1_766_000_000_000;
      const clock = new HlcClock('dev-alpha');

      // 1. Untouched welcome seed row (no field_clocks) — MUST NOT leak into remote checkpoint
      await src.pool.execute(
        buildEntityUpserts([
          {
            desk: {
              id: 'desk-untouched-welcome',
              title: '本地初始示例白板',
              flowMode: 'spatial',
              parentDeskId: null,
              viewport: { x: 0, y: 0, zoom: 1 },
              createdAt: now,
              updatedAt: now,
              deletedAtHlc: null
            }
          }
        ])
      );

      // 2. Active synced desk + leaf + placement + tombstoned leaf
      const desk = {
        id: 'desk-research-1',
        title: '文献综述白板',
        flowMode: 'curated' as const,
        parentDeskId: null,
        viewport: { x: 40, y: 60, zoom: 0.95 },
        createdAt: now,
        updatedAt: now + 100,
        deletedAtHlc: null
      };
      const leafLive = {
        id: 'leaf-live-1',
        title: '跨世代密钥轮换实验',
        plainText: '初始段落 第二次增量修订',
        contentMd: '初始段落\n\n第二次增量修订',
        tags: ['e2ee', 'checkpoint'],
        status: 'draft' as const,
        sourceId: null,
        sourcePage: null,
        sourceAnnotationId: null,
        daybookDate: null,
        createdBy: 'user' as const,
        kind: 'note' as const,
        widgetCode: '',
        widgetData: {},
        createdAt: now,
        updatedAt: now + 200,
        deletedAtHlc: null
      };
      const tombstoneHlc = clock.tick();
      const leafDeleted = {
        ...leafLive,
        id: 'leaf-deleted-2',
        title: '已归档删除的旧卡',
        deletedAtHlc: tombstoneHlc
      };

      const emitAllFields = (entityType: 'desk' | 'leaf', entity: Record<string, unknown>) =>
        Object.entries(entity)
          .filter(([k]) => k !== 'id')
          .map(([field, value]) => ({
            clientOpId: crypto.randomUUID(),
            hlc: field === 'deletedAtHlc' && value ? String(value) : clock.tick(),
            entityType,
            entityId: String(entity.id),
            field,
            value
          }));

      await src.pool.execute([
        ...buildEntityUpserts([{ desk }, { leaf: leafLive }, { leaf: leafDeleted }]),
        ...buildFieldOpStmts([
          ...emitAllFields('desk', desk),
          ...emitAllFields('leaf', leafLive),
          ...emitAllFields('leaf', leafDeleted)
        ])
      ]);

      // Two incremental Yjs updates on leafLive
      const u1 = academicYjs.buildMarkdownYjsUpdate([], '初始段落');
      const u2 = academicYjs.buildMarkdownYjsUpdate([u1], '初始段落\n\n第二次增量修订');
      await src.pool.execute([
        {
          sql: 'INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
          params: [leafLive.id, Buffer.from(u1), 'yjs-u1', now + 10]
        },
        {
          sql: 'INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
          params: [leafLive.id, Buffer.from(u2), 'yjs-u2', now + 20]
        }
      ]);

      // Invoke via registered IPC handler
      const handlers = new Map<string, (ev: unknown, arg?: unknown) => Promise<unknown>>();
      registerSyncAiBridgeIpc({
        ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn as never); } },
        safeStorage: {
          isEncryptionAvailable: () => false,
          encryptString: (s) => Buffer.from(s, 'utf8'),
          decryptString: (b) => b.toString('utf8')
        },
        isTrustedSender: () => true,
        getPool: () => src.pool,
        ensureMainHlcClock: async () => clock,
        userDataPath: dir,
        vaultDir: dir,
        embeddingIndexer: { scheduleBackgroundIndex: () => {}, dispose: () => {} } as never,
        mainOperationAdapter: { captureScreenshot: async () => ({ available: false }) } as never,
        getLocalBridge: () => null,
        getMobileBridge: () => null,
        getBlockedLoopbackPorts: () => [],
        onRemoteApplied: () => {}
      });

      const rawOps = (await handlers.get('cure:sync:checkpoint-ops')!({})) as Awaited<
        ReturnType<typeof buildCheckpointSnapshotOpsFromDb>
      >;
      expect(rawOps.length).toBeGreaterThan(20);
      expect(rawOps.every((o) => o.clientOpId.length <= 128)).toBe(true);
      expect(rawOps.some((o) => o.entityId === 'desk-untouched-welcome')).toBe(false);
      expect(rawOps.filter((o) => o.kind === 'yjs_snapshot' && o.entityId === leafLive.id)).toHaveLength(1);

      const compacted = compactOpsForCheckpoint(rawOps);

      // Encrypt half with Epoch 1 key and half with Epoch 2 rotated key (fast 12k iterations for unit test)
      const salt1 = generateSaltBase64();
      const salt2 = generateSaltBase64();
      const keyEpoch1 = await deriveVaultKeys('passphrase-epoch-1', salt1, 12_000);
      const keyringRotated = await deriveVaultKeyring(
        { passphrase: 'passphrase-epoch-2', saltBase64: salt2, iterations: 12_000 },
        [{ passphrase: 'passphrase-epoch-1', saltBase64: salt1, iterations: 12_000 }]
      );

      const mid = Math.floor(compacted.length / 2);
      const encryptedMixed = await Promise.all(
        compacted.map((op, idx) =>
          encryptSyncOpEnvelope(op, idx < mid ? keyEpoch1 : keyringRotated)
        )
      );
      expect(new Set(encryptedMixed.map((o) => o.keyId)).size).toBe(2);

      // Decrypt mixed-epoch batch with rotated keyring and apply into empty destination SQLite DB
      const decrypted = await decryptSyncOpBatch(encryptedMixed, keyringRotated);
      const sequenced: SequencedOp[] = decrypted.map((op, idx) => ({
        ...op,
        seq: idx + 1,
        serverTime: now + idx
      }));
      const dstClock = new HlcClock('dev-beta');
      const applied = await applyRemoteOpsInDb(dst.pool, dstClock, sequenced);
      expect(applied.applied).toBeGreaterThan(0);

      const dstSnap = await loadVaultSnapshot(dst.pool);
      expect(dstSnap.desks.find((d) => d.id === desk.id)?.title).toBe('文献综述白板');
      expect(dstSnap.leaves.find((l) => l.id === leafLive.id)?.contentMd).toBe(
        '初始段落\n\n第二次增量修订'
      );
      expect(dstSnap.leaves.find((l) => l.id === leafDeleted.id)?.deletedAtHlc).toBe(tombstoneHlc);
      expect(dstSnap.yjsStates[leafLive.id]).toBeTruthy();
    } finally {
      src.close();
      dst.close();
    }
  });

  it('preserves previousEpochs across cure-sync://v1 pairing bundles and decrypts Epoch-1 CAS blobs after rotation', async () => {
    const salt1 = generateSaltBase64();
    const salt2 = generateSaltBase64();
    const epoch1Key = await deriveVaultKeys('old-passphrase-123', salt1, 12_000);
    const rotatedKeyring = await deriveVaultKeyring(
      { passphrase: 'new-passphrase-456', saltBase64: salt2, iterations: 12_000 },
      [{ passphrase: 'old-passphrase-123', saltBase64: salt1, iterations: 12_000 }]
    );

    const uriWithSecrets = encodeSyncPairingBundle({
      includeSecrets: true,
      profile: {
        kind: 's3',
        endpoint: 'https://s3.example.com',
        bucket: 'cure-vault',
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'secret-key-example',
        e2ee: {
          enabled: true,
          salt: salt2,
          keyId: rotatedKeyring.primary.keyId,
          passphrase: 'new-passphrase-456',
          previousEpochs: [
            { salt: salt1, keyId: epoch1Key.keyId, passphrase: 'old-passphrase-123' }
          ]
        }
      }
    });
    const decodedFull = decodeSyncPairingBundle(uriWithSecrets);
    expect(decodedFull.profile.kind).toBe('s3');
    if (decodedFull.profile.kind === 's3') {
      expect(decodedFull.profile.e2ee?.previousEpochs).toEqual([
        { salt: salt1, keyId: epoch1Key.keyId, passphrase: 'old-passphrase-123' }
      ]);
    }

    const uriPublic = encodeSyncPairingBundle({
      includeSecrets: false,
      profile: decodedFull.profile
    });
    const decodedPublic = decodeSyncPairingBundle(uriPublic);
    if (decodedPublic.profile.kind === 's3') {
      expect(decodedPublic.profile.e2ee?.passphrase).toBeUndefined();
      expect(decodedPublic.profile.e2ee?.previousEpochs).toEqual([
        { salt: salt1, keyId: epoch1Key.keyId }
      ]);
    }

    // Upload CAS blob under Epoch 1, then locate & decrypt under rotated Epoch 2 keyring
    const pdfBytes = new TextEncoder().encode('%PDF-1.7 epoch-1 encrypted attachment payload');
    const plainSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
    const epoch1Lookup = await resolveCasBlobLookupNames(plainSha, epoch1Key, true);
    const cipherPayload = await packCasBlobForUpload(plainSha, pdfBytes, epoch1Key);

    const rotatedLookup = await resolveCasBlobLookupNames(plainSha, rotatedKeyring, true);
    expect(rotatedLookup.primaryName).not.toBe(epoch1Lookup.primaryName);
    expect(rotatedLookup.fallbackNames).toContain(epoch1Lookup.primaryName);

    const recovered = await unpackAndVerifyCasBlobDownload(
      plainSha,
      cipherPayload,
      rotatedKeyring,
      '同步服务'
    );
    expect(new TextDecoder().decode(recovered)).toBe('%PDF-1.7 epoch-1 encrypted attachment payload');
  });

  it('handles encrypted .curebak export/restore needsPassphrase IPC flow and rolling daily auto-backup IPCs', async () => {
    const root = makeTempDir('cure-v070-backup-ipc-');
    const vaultDir = path.join(root, 'vault');
    const blobsDir = path.join(vaultDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const handle = await openTestPool(path.join(vaultDir, 'cure.db'));

    try {
      const encryptedBakPath = path.join(root, 'encrypted-export.curebak');
      let pendingArchive: string | null = null;
      let autoEnabled = false;
      let autoKeepLast = 7;
      const backupsDir = getDefaultAutoBackupsDir(root);

      const buildAutoStatus = () => {
        const list = listAutoBackups(backupsDir);
        const st = readAutoBackupState(backupsDir);
        return {
          enabled: autoEnabled,
          keepLast: autoKeepLast,
          backupsDir,
          backupsCount: list.length,
          lastBackupAt: st?.lastBackupAt ?? null,
          lastFileName: st?.lastFileName ?? null,
          lastArchiveBytes: st?.lastArchiveBytes ?? 0
        };
      };

      const handlers = new Map<string, (ev: unknown, arg?: unknown) => Promise<unknown>>();
      registerBlobClipperIpc({
        app: { getPath: () => root, getPreferredSystemLanguages: () => ['zh-CN'] },
        dialog: {
          showOpenDialog: async () => ({ canceled: false, filePaths: [encryptedBakPath] }),
          showSaveDialog: async () => ({ canceled: false, filePath: encryptedBakPath })
        },
        shell: { openPath: async () => '', showItemInFolder: () => {} },
        ipcMain: { handle: (ch, fn) => { handlers.set(ch, fn as never); } },
        isTrustedSender: () => true,
        getMainWindow: () => null,
        getPool: () => handle.pool,
        userDataPath: root,
        vaultDir,
        blobsDir,
        vaultMirror: {
          getStatus: () => ({ enabled: false, dir: null, leafCount: 0, deskCount: 0, lastSyncedAt: null, lastError: null }),
          start: async () => ({ enabled: false, dir: null, leafCount: 0, deskCount: 0, lastSyncedAt: null, lastError: null }),
          syncAllToDisk: async () => ({ enabled: false, dir: null, leafCount: 0, deskCount: 0, lastSyncedAt: null, lastError: null }),
          stop: () => {}
        } as never,
        onMirrorDirChanged: () => {},
        promptExportVaultBackup: async (opts) => {
          const out = await exportVaultBackupFile({
            db: handle.pool,
            blobsDir,
            destPath: encryptedBakPath,
            appVersion: '0.7.0',
            passphrase: opts?.passphrase,
            pbkdf2Iterations: 12_000
          });
          return {
            saved: true,
            filePath: encryptedBakPath,
            archiveBytes: out.archiveBytes,
            encrypted: out.encrypted,
            counts: out.manifest.counts
          };
        },
        promptRestoreVaultBackup: async (opts) => {
          const target = opts?.usePendingArchive ? pendingArchive : encryptedBakPath;
          if (!target) throw new Error('missing pending archive');
          if (isEncryptedVaultBackupFile(target) && !opts?.passphrase) {
            pendingArchive = target;
            return { restored: false, needsPassphrase: true, archiveName: path.basename(target) };
          }
          const stage = path.join(root, `stage-${crypto.randomUUID().slice(0, 6)}`);
          try {
            const manifest = await extractAndVerifyVaultBackup(target, stage, {
              passphrase: opts?.passphrase
            });
            pendingArchive = null;
            return { restored: true, appVersion: manifest.appVersion, counts: manifest.counts };
          } catch (err) {
            if (!(err instanceof EncryptedBackupError && err.code === 'DECRYPT_FAILED')) {
              pendingArchive = null;
            }
            throw err;
          } finally {
            fs.rmSync(stage, { recursive: true, force: true });
          }
        },
        getAutoBackupStatus: async () => buildAutoStatus(),
        setAutoBackupEnabled: async ({ enabled, keepLast }) => {
          autoEnabled = enabled;
          if (keepLast) autoKeepLast = keepLast;
          if (enabled) {
            await runAutoBackupIfDue({
              db: handle.pool,
              blobsDir,
              backupsDir,
              appVersion: '0.7.0',
              enabled: true,
              keepLast: autoKeepLast
            });
          }
          return buildAutoStatus();
        },
        runAutoBackupNow: async () => {
          await runAutoBackupIfDue({
            db: handle.pool,
            blobsDir,
            backupsDir,
            appVersion: '0.7.0',
            enabled: autoEnabled,
            keepLast: autoKeepLast,
            force: true
          });
          return buildAutoStatus();
        }
      });

      // 1. Export encrypted CUREBAK2 archive
      const exp = (await handlers.get('cure:backup:export')!({}, {
        passphrase: 'backup-passphrase-99'
      })) as { saved: boolean; encrypted?: boolean };
      expect(exp.saved).toBe(true);
      expect(exp.encrypted).toBe(true);
      expect(isEncryptedVaultBackupFile(encryptedBakPath)).toBe(true);

      // 2. First restore attempt without passphrase -> returns needsPassphrase + basename only
      const step1 = (await handlers.get('cure:backup:pick-restore')!({})) as {
        restored: boolean;
        needsPassphrase?: boolean;
        archiveName?: string;
      };
      expect(step1).toEqual({
        restored: false,
        needsPassphrase: true,
        archiveName: 'encrypted-export.curebak'
      });

      // 3. Wrong passphrase throws DECRYPT_FAILED while preserving pendingArchive for retry
      await expect(
        handlers.get('cure:backup:pick-restore')!({}, {
          passphrase: 'wrong-passphrase-00',
          usePendingArchive: true
        })
      ).rejects.toThrow(/口令不正确/);

      // 4. Correct passphrase succeeds without re-picking file
      const step3 = (await handlers.get('cure:backup:pick-restore')!({}, {
        passphrase: 'backup-passphrase-99',
        usePendingArchive: true
      })) as { restored: boolean; appVersion?: string };
      expect(step3.restored).toBe(true);
      expect(step3.appVersion).toBe('0.7.0');

      // 5. Enable rolling daily auto-backup via IPC
      const autoOn = (await handlers.get('cure:backup:auto-set')!({}, {
        enabled: true,
        keepLast: 7
      })) as { enabled: boolean; backupsCount: number; lastFileName: string | null };
      expect(autoOn.enabled).toBe(true);
      expect(autoOn.backupsCount).toBe(1);
      expect(autoOn.lastFileName).toMatch(/^auto-\d{4}-\d{2}-\d{2}\.curebak$/);
    } finally {
      handle.close();
    }
  });
});

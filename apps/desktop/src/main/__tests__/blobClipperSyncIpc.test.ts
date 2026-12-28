import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import {
  readLocalBlobBytesFromCas,
  registerBlobClipperIpc,
  storeBlobBytesInCas
} from '../ipc/blobClipperIpc';
import { registerSyncAiBridgeIpc } from '../ipc/syncAiBridgeIpc';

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

describe('Zero-copy binary blob IPC & isolated S3/WebDAV target cursors', () => {
  let tmpDir = '';
  let vaultDir = '';
  let blobsDir = '';
  let rawDb: DatabaseSync | null = null;
  let pool: SqlitePool;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-zero-copy-ipc-'));
    vaultDir = path.join(tmpDir, 'vault');
    blobsDir = path.join(vaultDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const db = await openAndMigrateDatabase(path.join(vaultDir, 'cure.db'), 'writer');
    rawDb = db;
    const query = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = []
    ): Promise<T[]> =>
      db
        .prepare(sql)
        .all(...toSqlParams(params))
        .map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];
    pool = {
      query,
      queryOnWriter: query,
      run: async (sql: string, params: unknown[] = []) => {
        const info = db.prepare(sql).run(...toSqlParams(params));
        return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
      },
      execute: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
        if (statements.length === 0) return;
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const s of statements) db.prepare(s.sql).run(...toSqlParams(s.params));
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
    } as unknown as SqlitePool;
  });

  afterEach(() => {
    try { rawDb?.close(); } catch {}
    rawDb = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists and reads Uint8Array blobs without Base64 encoding and enforces expectedBlobId SHA-256 verification', async () => {
    const sample = new Uint8Array(4096);
    for (let i = 0; i < sample.length; i += 1) sample[i] = (i * 31) & 0xff;
    const expectedSha = crypto.createHash('sha256').update(sample).digest('hex');

    const handlers = new Map<string, (ev: unknown, arg?: unknown) => Promise<unknown>>();
    registerBlobClipperIpc({
      app: { getPath: () => tmpDir, getPreferredSystemLanguages: () => ['zh-CN'] },
      dialog: {
        showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
        showSaveDialog: async () => ({ canceled: true, filePath: '' })
      },
      shell: { openPath: async () => '', showItemInFolder: () => {} },
      ipcMain: { handle: (channel, fn) => { handlers.set(channel, fn as never); } },
      isTrustedSender: () => true,
      getMainWindow: () => null,
      getPool: () => pool,
      userDataPath: tmpDir,
      vaultDir,
      blobsDir,
      vaultMirror: { getStatus: () => ({ enabled: false, dir: null, leafCount: 0, deskCount: 0, lastSyncedAt: null, lastError: null }), start: async () => ({ enabled: false, dir: null, leafCount: 0, deskCount: 0, lastSyncedAt: null, lastError: null }), syncAllToDisk: async () => ({ enabled: false, dir: null, leafCount: 0, deskCount: 0, lastSyncedAt: null, lastError: null }), stop: () => {} } as never,
      onMirrorDirChanged: () => {},
      promptExportVaultBackup: async () => ({ saved: false }),
      promptRestoreVaultBackup: async () => ({ restored: false })
    });

    const meta = (await handlers.get('cure:blob:write-bytes')!({}, {
      filename: 'figure-p3.png',
      mime: 'image/png',
      bytes: sample,
      expectedBlobId: expectedSha
    })) as { blobId: string; size: number };

    expect(meta.blobId).toBe(expectedSha);
    expect(meta.size).toBe(4096);

    const readBack = (await handlers.get('cure:blob:read-bytes')!({}, expectedSha)) as Uint8Array | null;
    expect(readBack).toBeInstanceOf(Uint8Array);
    expect(Buffer.compare(Buffer.from(readBack!), Buffer.from(sample))).toBe(0);

    // Tampered SHA-256 must be rejected before writing corrupt file
    const wrongSha = 'f'.repeat(64);
    await expect(
      storeBlobBytesInCas({
        db: pool,
        blobsDir,
        filename: 'corrupt.pdf',
        mime: 'application/pdf',
        bytes: sample,
        expectedBlobId: wrongSha,
        isUploaded: true
      })
    ).rejects.toThrow(/SHA-256/);
    expect(await readLocalBlobBytesFromCas(blobsDir, wrongSha)).toBeNull();
  });

  it('isolates s3_cursor and webdav_cursor per targetKey and routes S3 Uint8Array payloads cleanly', async () => {
    const handlers = new Map<string, (ev: unknown, arg?: unknown) => Promise<unknown>>();
    let seenS3Body: Uint8Array | null = null;

    registerSyncAiBridgeIpc({
      ipcMain: { handle: (channel, fn) => { handlers.set(channel, fn as never); } },
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8')
      },
      isTrustedSender: () => true,
      getPool: () => pool,
      ensureMainHlcClock: async () => ({ tick: () => '', receive: () => '' }) as never,
      userDataPath: tmpDir,
      vaultDir,
      embeddingIndexer: { scheduleBackgroundIndex: () => {}, dispose: () => {} } as never,
      mainOperationAdapter: { captureScreenshot: async () => ({ available: false }) } as never,
      getLocalBridge: () => null,
      getMobileBridge: () => null,
      getBlockedLoopbackPorts: () => [19876],
      onRemoteApplied: () => {},
      executeS3Request: async (req) => {
        seenS3Body = req.body ?? null;
        return { status: 200, headers: { etag: '"ok"' }, body: new Uint8Array([1, 2, 3, 4]) };
      }
    });

    await handlers.get('cure:sync:s3-cursor-set')!({}, { targetKey: 's3://bucket-a/vault', cursor: '{"d1":"k1"}' });
    await handlers.get('cure:sync:webdav-cursor-set')!({}, { targetKey: 'webdav://nas/vault', cursor: '{"d1":"w1"}' });

    expect(await handlers.get('cure:sync:s3-cursor-get')!({}, 's3://bucket-a/vault')).toBe('{"d1":"k1"}');
    expect(await handlers.get('cure:sync:s3-cursor-get')!({}, 's3://bucket-b/vault')).toBeNull();
    expect(await handlers.get('cure:sync:webdav-cursor-get')!({}, 'webdav://nas/vault')).toBe('{"d1":"w1"}');

    const payload = new Uint8Array([9, 8, 7]);
    const res = (await handlers.get('cure:sync:s3-request')!({}, {
      method: 'PUT',
      url: 'https://r2.example.com/cure-vault-v1/manifest.json',
      body: payload
    })) as { status: number; body: Uint8Array };
    expect(res.status).toBe(200);
    expect(Array.from(seenS3Body!)).toEqual([9, 8, 7]);
    expect(Array.from(res.body)).toEqual([1, 2, 3, 4]);
  });
});

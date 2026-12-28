/**
 * Offline-first IndexedDB storage for Cure Mobile (v4):
 * - Store `kv`: full vault snapshot (including tombstones & PDF annotations), sessions & atomic outboxes
 * - Store `blob_meta` + `blobs`: split metadata/binary CAS attachment stores (`0` 50-PDF heap OOM)
 * - Store `revisions`: bounded per-card SHA-256-deduplicated revision history & `'sync-conflict'` snapshots
 */

import type { Annotation, Desk, Folio, Leaf, Placement, Thread } from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import type { MobileBlob, MobileSource } from '../store/mobileTransport';
import { safeRandomUUID, safeSha256Hex } from '../utils/ids';
import {
  DEFAULT_OFFLINE_BLOB_MAX_BYTES,
  STORE_KV,
  STORE_REVISIONS,
  atomicAppendOutboxOps,
  atomicConsumeOutboxOps,
  clearAllOfflineBlobs,
  deleteOfflineBlobRecord,
  getDetailedOfflineBlobCacheStats,
  getOfflineBlobCacheStats,
  getOfflineBlobMeta,
  getOfflineBlobRecord,
  hasOfflineBlobRecord,
  isBlobMetaSafelyUploaded,
  listUnuploadedOfflineBlobMetasForTarget,
  listUnuploadedOfflineBlobsForTarget,
  markOfflineBlobUploadedForTarget,
  memoryKvFallback,
  openVaultDb,
  pruneEvictableOfflineBlobs,
  resetOfflineVaultDbCache,
  saveOfflineBlobVerified,
  withSerializedOutbox,
  type OfflineBlobMetaRecord
} from './offlineVaultBlobStore';

export {
  DEFAULT_OFFLINE_BLOB_MAX_BYTES,
  clearAllOfflineBlobs,
  deleteOfflineBlobRecord,
  getDetailedOfflineBlobCacheStats,
  getOfflineBlobCacheStats,
  getOfflineBlobMeta,
  getOfflineBlobRecord,
  hasOfflineBlobRecord,
  isBlobMetaSafelyUploaded,
  listUnuploadedOfflineBlobMetasForTarget,
  listUnuploadedOfflineBlobsForTarget,
  markOfflineBlobUploadedForTarget,
  pruneEvictableOfflineBlobs,
  resetOfflineVaultDbCache,
  saveOfflineBlobVerified,
  type OfflineBlobMetaRecord
};

export interface MobileE2eeEpoch {
  passphrase?: string;
  salt: string;
  keyId: string;
}

export interface MobileE2eeSessionConfig {
  enabled: boolean;
  passphrase: string;
  salt: string;
  keyId: string;
  previousEpochs?: MobileE2eeEpoch[];
}

export interface CloudSyncSession {
  serverUrl: string;
  username: string;
  userId: string;
  vaultId: string;
  deviceId: string;
  accessToken: string;
  refreshToken: string;
  syncTargetKey: string;
  e2ee?: MobileE2eeSessionConfig;
}

export interface WebDavSyncSession {
  serverUrl: string;
  username: string;
  password: string;
  remotePath: string;
  deviceId: string;
  syncTargetKey: string;
  cursor?: string;
  e2ee?: MobileE2eeSessionConfig;
}

export interface S3SyncSession {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
  deviceId: string;
  syncTargetKey: string;
  cursor?: string;
  e2ee?: MobileE2eeSessionConfig;
}

export interface LanBridgeSession {
  serverUrl: string;
  token: string;
}

export interface QueuedLanRequest {
  id: string;
  method: 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  createdAt: number;
}

export interface CachedVaultRecord {
  desks: Desk[];
  folios: Folio[];
  placements: Placement[];
  threads: Thread[];
  leaves: Leaf[];
  sources: MobileSource[];
  annotations?: Annotation[];
  blobs: MobileBlob[];
  fieldClocks?: Record<string, string>;
  tombstones?: Record<string, string>;
  stagedFields?: Record<string, Record<string, unknown>>;
  yjsByLeaf?: Record<string, string[]>;
  lastPulledSeq?: number;
  webdavCursor?: string;
  s3Cursor?: string;
  syncTargetKey?: string | null;
  updatedAt: number;
}

export interface OfflineCachedBlobRecord {
  blobId: string;
  mime: string;
  size: number;
  bytes: Uint8Array;
  sha256: string;
  filename?: string;
  uploadedTargets?: string[];
  cachedAt: number;
  lastAccessedAt: number;
}

export interface OfflineBlobCacheStats {
  count: number;
  totalBytes: number;
  blobIds: string[];
}

export interface DetailedOfflineBlobCacheStats {
  totalCount: number;
  totalBytes: number;
  pdfBytes: number;
  imageBytes: number;
  audioBytes: number;
  otherBytes: number;
  protectedUnuploadedCount: number;
  protectedUnuploadedBytes: number;
  evictableOrphanCount: number;
  evictableOrphanBytes: number;
  evictableSyncedCount: number;
  evictableSyncedBytes: number;
}

export type MobileLeafRevisionSource = 'edit' | 'sync-conflict' | 'restore-backup';

export interface MobileLeafRevisionRecord {
  revId: string;
  leafId: string;
  contentHash: string;
  createdAt: number;
  source: MobileLeafRevisionSource;
  title: string;
  contentMd: string;
  deviceId: string;
}

export const DEFAULT_MOBILE_MAX_LEAF_REVISIONS = 30;
const utf8Encoder = new TextEncoder();

const KEY_VAULT = 'vault_snapshot';
const KEY_CLOUD_SESSION = 'cloud_session';
const KEY_WEBDAV_SESSION = 'webdav_session';
const KEY_S3_SESSION = 's3_session';
const KEY_LAN_SESSION = 'lan_session';
const KEY_CLOUD_OUTBOX = 'cloud_outbox';
const KEY_WEBDAV_OUTBOX = 'webdav_outbox';
const KEY_S3_OUTBOX = 's3_outbox';
const KEY_LAN_OUTBOX = 'lan_outbox';

const memoryRevisionFallback = new Map<string, MobileLeafRevisionRecord>();

async function kvGet<T>(key: string): Promise<T | null> {
  const db = await openVaultDb();
  if (!db) {
    return (memoryKvFallback.get(key) as T | undefined) ?? null;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_KV, 'readonly');
      const req = tx.objectStore(STORE_KV).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function kvSet(key: string, value: unknown): Promise<void> {
  memoryKvFallback.set(key, value);
  const db = await openVaultDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_KV, 'readwrite');
      tx.objectStore(STORE_KV).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function kvDelete(key: string): Promise<void> {
  memoryKvFallback.delete(key);
  const db = await openVaultDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_KV, 'readwrite');
      tx.objectStore(STORE_KV).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/* ---------- Card Revision History & `'sync-conflict'` Snapshots (`STORE_REVISIONS`) ---------- */

async function idbListRevisionsByLeaf(
  db: IDBDatabase,
  leafId: string
): Promise<MobileLeafRevisionRecord[]> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_REVISIONS, 'readonly');
      const store = tx.objectStore(STORE_REVISIONS);
      if (store.indexNames.contains('byLeafId')) {
        const req = store.index('byLeafId').getAll(leafId);
        req.onsuccess = () =>
          resolve((req.result as MobileLeafRevisionRecord[] | undefined) ?? []);
        req.onerror = () => resolve([]);
      } else {
        const req = store.getAll();
        req.onsuccess = () => {
          const all = (req.result as MobileLeafRevisionRecord[] | undefined) ?? [];
          resolve(all.filter((r) => r.leafId === leafId));
        };
        req.onerror = () => resolve([]);
      }
    } catch {
      resolve([]);
    }
  });
}

export async function listMobileLeafRevisions(
  leafId: string,
  order: 'desc' | 'asc' = 'desc'
): Promise<MobileLeafRevisionRecord[]> {
  const cleanId = leafId.trim();
  if (!cleanId) return [];
  const db = await openVaultDb();
  const list =
    !db || !db.objectStoreNames.contains(STORE_REVISIONS)
      ? [...memoryRevisionFallback.values()].filter((r) => r.leafId === cleanId)
      : await idbListRevisionsByLeaf(db, cleanId);
  const sorted = [...list].sort(
    (a, b) => a.createdAt - b.createdAt || a.revId.localeCompare(b.revId)
  );
  return order === 'asc' ? sorted : sorted.reverse();
}

export async function recordMobileLeafRevision(params: {
  leafId: string;
  title: string;
  contentMd: string;
  source?: MobileLeafRevisionSource;
  deviceId?: string;
  createdAt?: number;
  maxRevisions?: number;
}): Promise<{ recorded: boolean; revision: MobileLeafRevisionRecord; count: number }> {
  const leafId = params.leafId.trim();
  if (!leafId) throw new Error('缺少卡片标识');
  const normMd = (params.contentMd ?? '').replace(/\r\n?/g, '\n');
  const title = (params.title ?? '').trim();
  const source: MobileLeafRevisionSource = params.source ?? 'edit';
  const deviceId = (params.deviceId ?? 'mobile').trim() || 'mobile';
  const createdAt = params.createdAt ?? Date.now();
  const maxRevisions = Math.max(2, params.maxRevisions ?? DEFAULT_MOBILE_MAX_LEAF_REVISIONS);
  const contentHash = await safeSha256Hex(utf8Encoder.encode(JSON.stringify([title, normMd])));

  const chronological = await listMobileLeafRevisions(leafId, 'asc');
  const last = chronological[chronological.length - 1];
  if (last && last.contentHash === contentHash) {
    if (source === 'sync-conflict' && last.source !== 'sync-conflict') {
      const promoted: MobileLeafRevisionRecord = { ...last, source: 'sync-conflict' };
      const db = await openVaultDb();
      if (!db || !db.objectStoreNames.contains(STORE_REVISIONS)) {
        memoryRevisionFallback.set(promoted.revId, promoted);
      } else {
        await new Promise<void>((resolve) => {
          const tx = db.transaction(STORE_REVISIONS, 'readwrite');
          tx.objectStore(STORE_REVISIONS).put(promoted);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
      }
      return { recorded: false, revision: promoted, count: chronological.length };
    }
    return { recorded: false, revision: last, count: chronological.length };
  }

  const nextRec: MobileLeafRevisionRecord = {
    revId: `rev-${contentHash.slice(0, 12)}-${createdAt.toString(36)}-${safeRandomUUID().slice(0, 6)}`,
    leafId,
    contentHash,
    createdAt,
    source,
    title,
    contentMd: normMd,
    deviceId
  };

  const combined = [...chronological, nextRec];
  const evictCount = Math.max(0, combined.length - maxRevisions);
  const evicted = combined.slice(0, evictCount);
  const kept = combined.slice(evictCount);

  const db = await openVaultDb();
  if (!db || !db.objectStoreNames.contains(STORE_REVISIONS)) {
    for (const ev of evicted) memoryRevisionFallback.delete(ev.revId);
    memoryRevisionFallback.set(nextRec.revId, nextRec);
    return { recorded: true, revision: nextRec, count: kept.length };
  }

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_REVISIONS, 'readwrite');
      const store = tx.objectStore(STORE_REVISIONS);
      for (const ev of evicted) store.delete(ev.revId);
      store.put(nextRec);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  return { recorded: true, revision: nextRec, count: kept.length };
}

export async function clearAllMobileRevisions(): Promise<void> {
  memoryRevisionFallback.clear();
  const db = await openVaultDb();
  if (!db || !db.objectStoreNames.contains(STORE_REVISIONS)) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_REVISIONS, 'readwrite');
      tx.objectStore(STORE_REVISIONS).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

const rawLoadCloudOutbox = async (): Promise<SyncOpEnvelope[]> =>
  (await kvGet<SyncOpEnvelope[]>(KEY_CLOUD_OUTBOX)) ?? [];
const rawLoadWebDavOutbox = async (): Promise<SyncOpEnvelope[]> =>
  (await kvGet<SyncOpEnvelope[]>(KEY_WEBDAV_OUTBOX)) ?? [];
const rawLoadS3Outbox = async (): Promise<SyncOpEnvelope[]> =>
  (await kvGet<SyncOpEnvelope[]>(KEY_S3_OUTBOX)) ?? [];

export const offlineVaultCache = {
  loadVault: () => kvGet<CachedVaultRecord>(KEY_VAULT),
  saveVault: (record: CachedVaultRecord) => kvSet(KEY_VAULT, record),
  clearVault: () => kvDelete(KEY_VAULT),

  loadCloudSession: () => kvGet<CloudSyncSession>(KEY_CLOUD_SESSION),
  saveCloudSession: (session: CloudSyncSession) => kvSet(KEY_CLOUD_SESSION, session),
  clearCloudSession: () => kvDelete(KEY_CLOUD_SESSION),

  loadWebDavSession: () => kvGet<WebDavSyncSession>(KEY_WEBDAV_SESSION),
  saveWebDavSession: (session: WebDavSyncSession) => kvSet(KEY_WEBDAV_SESSION, session),
  clearWebDavSession: () => kvDelete(KEY_WEBDAV_SESSION),

  loadS3Session: () => kvGet<S3SyncSession>(KEY_S3_SESSION),
  saveS3Session: (session: S3SyncSession) => kvSet(KEY_S3_SESSION, session),
  clearS3Session: () => kvDelete(KEY_S3_SESSION),

  loadLanSession: () => kvGet<LanBridgeSession>(KEY_LAN_SESSION),
  saveLanSession: (session: LanBridgeSession) => kvSet(KEY_LAN_SESSION, session),
  clearLanSession: () => kvDelete(KEY_LAN_SESSION),

  loadCloudOutbox: () => withSerializedOutbox(KEY_CLOUD_OUTBOX, rawLoadCloudOutbox),
  saveCloudOutbox: (ops: SyncOpEnvelope[]) =>
    withSerializedOutbox(KEY_CLOUD_OUTBOX, () => kvSet(KEY_CLOUD_OUTBOX, ops)),
  appendCloudOutbox: (ops: ReadonlyArray<SyncOpEnvelope>) =>
    atomicAppendOutboxOps(KEY_CLOUD_OUTBOX, ops, rawLoadCloudOutbox, (n) => kvSet(KEY_CLOUD_OUTBOX, n)),
  consumeCloudOutbox: (pushedIds: ReadonlySet<string>) =>
    atomicConsumeOutboxOps(KEY_CLOUD_OUTBOX, pushedIds, rawLoadCloudOutbox, (n) =>
      kvSet(KEY_CLOUD_OUTBOX, n)
    ),

  loadWebDavOutbox: () => withSerializedOutbox(KEY_WEBDAV_OUTBOX, rawLoadWebDavOutbox),
  saveWebDavOutbox: (ops: SyncOpEnvelope[]) =>
    withSerializedOutbox(KEY_WEBDAV_OUTBOX, () => kvSet(KEY_WEBDAV_OUTBOX, ops)),
  appendWebDavOutbox: (ops: ReadonlyArray<SyncOpEnvelope>) =>
    atomicAppendOutboxOps(KEY_WEBDAV_OUTBOX, ops, rawLoadWebDavOutbox, (n) =>
      kvSet(KEY_WEBDAV_OUTBOX, n)
    ),
  consumeWebDavOutbox: (pushedIds: ReadonlySet<string>) =>
    atomicConsumeOutboxOps(KEY_WEBDAV_OUTBOX, pushedIds, rawLoadWebDavOutbox, (n) =>
      kvSet(KEY_WEBDAV_OUTBOX, n)
    ),

  loadS3Outbox: () => withSerializedOutbox(KEY_S3_OUTBOX, rawLoadS3Outbox),
  saveS3Outbox: (ops: SyncOpEnvelope[]) =>
    withSerializedOutbox(KEY_S3_OUTBOX, () => kvSet(KEY_S3_OUTBOX, ops)),
  appendS3Outbox: (ops: ReadonlyArray<SyncOpEnvelope>) =>
    atomicAppendOutboxOps(KEY_S3_OUTBOX, ops, rawLoadS3Outbox, (n) => kvSet(KEY_S3_OUTBOX, n)),
  consumeS3Outbox: (pushedIds: ReadonlySet<string>) =>
    atomicConsumeOutboxOps(KEY_S3_OUTBOX, pushedIds, rawLoadS3Outbox, (n) =>
      kvSet(KEY_S3_OUTBOX, n)
    ),

  loadLanOutbox: async (): Promise<QueuedLanRequest[]> =>
    (await kvGet<QueuedLanRequest[]>(KEY_LAN_OUTBOX)) ?? [],
  saveLanOutbox: (reqs: QueuedLanRequest[]) => kvSet(KEY_LAN_OUTBOX, reqs),

  saveBlob: saveOfflineBlobVerified,
  getBlob: getOfflineBlobRecord,
  getBlobMeta: getOfflineBlobMeta,
  hasBlob: hasOfflineBlobRecord,
  markBlobUploaded: markOfflineBlobUploadedForTarget,
  listUnuploadedBlobMetas: listUnuploadedOfflineBlobMetasForTarget,
  listUnuploadedBlobs: listUnuploadedOfflineBlobsForTarget,
  deleteBlob: deleteOfflineBlobRecord,
  clearBlobs: clearAllOfflineBlobs,
  getBlobStats: getOfflineBlobCacheStats,
  getDetailedBlobStats: getDetailedOfflineBlobCacheStats,
  pruneBlobs: pruneEvictableOfflineBlobs,

  recordRevision: recordMobileLeafRevision,
  listRevisions: listMobileLeafRevisions,
  clearRevisions: clearAllMobileRevisions
};

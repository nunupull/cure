/**
 * Offline-first IndexedDB storage for Cure Mobile (v3):
 * - Store `kv`: full vault snapshot (including PDF annotations), Cloud/WebDAV/S3/LAN sessions & outboxes
 * - Store `blobs`: content-addressed binary PDF, image & voice-memo attachments verified by SHA-256
 *   with per-target `uploadedTargets` tracking and automatic LRU byte-budget eviction
 * - Store `revisions`: bounded per-card SHA-256-deduplicated revision history & `'sync-conflict'` snapshots
 */

import type { Annotation, Desk, Folio, Leaf, Placement, Thread } from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import type { MobileBlob, MobileSource } from '../store/mobileTransport';
import { safeRandomUUID, safeSha256Hex } from '../utils/ids';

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

export const DEFAULT_OFFLINE_BLOB_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MOBILE_MAX_LEAF_REVISIONS = 30;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const utf8Encoder = new TextEncoder();

const DB_NAME = 'cure_mobile_vault_v1';
const DB_VERSION = 3;
const STORE_KV = 'kv';
const STORE_BLOBS = 'blobs';
const STORE_REVISIONS = 'revisions';

const KEY_VAULT = 'vault_snapshot';
const KEY_CLOUD_SESSION = 'cloud_session';
const KEY_WEBDAV_SESSION = 'webdav_session';
const KEY_S3_SESSION = 's3_session';
const KEY_LAN_SESSION = 'lan_session';
const KEY_CLOUD_OUTBOX = 'cloud_outbox';
const KEY_WEBDAV_OUTBOX = 'webdav_outbox';
const KEY_S3_OUTBOX = 's3_outbox';
const KEY_LAN_OUTBOX = 'lan_outbox';

const memoryKvFallback = new Map<string, unknown>();
const memoryBlobFallback = new Map<string, OfflineCachedBlobRecord>();
const memoryRevisionFallback = new Map<string, MobileLeafRevisionRecord>();

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KV)) {
          db.createObjectStore(STORE_KV);
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS, { keyPath: 'blobId' });
        }
        if (!db.objectStoreNames.contains(STORE_REVISIONS)) {
          const revStore = db.createObjectStore(STORE_REVISIONS, { keyPath: 'revId' });
          revStore.createIndex('byLeafId', 'leafId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function kvGet<T>(key: string): Promise<T | null> {
  const db = await openDb();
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
  const db = await openDb();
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
  const db = await openDb();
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

async function idbListAllBlobs(db: IDBDatabase): Promise<OfflineCachedBlobRecord[]> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_BLOBS, 'readonly');
      const req = tx.objectStore(STORE_BLOBS).getAll();
      req.onsuccess = () => resolve((req.result as OfflineCachedBlobRecord[] | undefined) ?? []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

async function idbPutBlob(db: IDBDatabase, rec: OfflineCachedBlobRecord): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_BLOBS, 'readwrite');
      tx.objectStore(STORE_BLOBS).put(rec);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbDeleteBlobs(db: IDBDatabase, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_BLOBS, 'readwrite');
      const store = tx.objectStore(STORE_BLOBS);
      for (const id of ids) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function saveOfflineBlobVerified(params: {
  blobId: string;
  bytes: Uint8Array;
  mime?: string;
  filename?: string;
  uploadedTargetKey?: string | null;
  maxCacheBytes?: number;
}): Promise<OfflineCachedBlobRecord> {
  const normalizedId = params.blobId.trim().toLowerCase();
  if (!normalizedId) {
    throw new Error('缺少附件标识');
  }
  const ownedBytes = new Uint8Array(params.bytes.byteLength);
  ownedBytes.set(params.bytes);
  const actualSha = await safeSha256Hex(ownedBytes);
  if (SHA256_HEX_RE.test(normalizedId) && actualSha !== normalizedId) {
    throw new Error(
      `附件 SHA-256 校验未通过（期望 ${normalizedId.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）`
    );
  }

  const maxBytes = params.maxCacheBytes ?? DEFAULT_OFFLINE_BLOB_MAX_BYTES;
  if (ownedBytes.byteLength > maxBytes) {
    throw new Error('单个附件体积超出离线缓存预算');
  }

  const prev = await getOfflineBlobRecord(normalizedId);
  const mergedTargets = new Set<string>(prev?.uploadedTargets ?? []);
  if (params.uploadedTargetKey) mergedTargets.add(params.uploadedTargetKey);

  const now = Date.now();
  const record: OfflineCachedBlobRecord = {
    blobId: normalizedId,
    mime: params.mime || prev?.mime || 'application/octet-stream',
    size: ownedBytes.byteLength,
    bytes: ownedBytes,
    sha256: actualSha,
    filename: params.filename ?? prev?.filename,
    uploadedTargets: [...mergedTargets],
    cachedAt: prev?.cachedAt ?? now,
    lastAccessedAt: now
  };

  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) {
    memoryBlobFallback.set(normalizedId, record);
    let total = 0;
    for (const item of memoryBlobFallback.values()) total += item.size;
    if (total > maxBytes) {
      const victims = [...memoryBlobFallback.values()]
        .filter((b) => b.blobId !== normalizedId)
        .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
      for (const v of victims) {
        if (total <= maxBytes) break;
        memoryBlobFallback.delete(v.blobId);
        total -= v.size;
      }
    }
    return record;
  }

  const existing = await idbListAllBlobs(db);
  let totalBytes = record.size;
  for (const b of existing) {
    if (b.blobId !== normalizedId) totalBytes += b.size;
  }
  if (totalBytes > maxBytes) {
    const victims = existing
      .filter((b) => b.blobId !== normalizedId)
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    const evictIds: string[] = [];
    for (const v of victims) {
      if (totalBytes <= maxBytes) break;
      evictIds.push(v.blobId);
      totalBytes -= v.size;
    }
    await idbDeleteBlobs(db, evictIds);
  }
  await idbPutBlob(db, record);
  return record;
}

export async function getOfflineBlobRecord(blobId: string): Promise<OfflineCachedBlobRecord | null> {
  const normalizedId = blobId.trim().toLowerCase();
  if (!normalizedId) return null;
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) {
    const hit = memoryBlobFallback.get(normalizedId);
    if (!hit) return null;
    const touched = { ...hit, lastAccessedAt: Date.now() };
    memoryBlobFallback.set(normalizedId, touched);
    return touched;
  }
  const found = await new Promise<OfflineCachedBlobRecord | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_BLOBS, 'readonly');
      const req = tx.objectStore(STORE_BLOBS).get(normalizedId);
      req.onsuccess = () => resolve((req.result as OfflineCachedBlobRecord[] | OfflineCachedBlobRecord | undefined) as OfflineCachedBlobRecord ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  if (!found) return null;
  const bytes =
    found.bytes instanceof Uint8Array
      ? found.bytes
      : new Uint8Array(found.bytes as unknown as ArrayBuffer);
  const touched: OfflineCachedBlobRecord = { ...found, bytes, lastAccessedAt: Date.now() };
  void idbPutBlob(db, touched);
  return touched;
}

export async function markOfflineBlobUploadedForTarget(
  blobId: string,
  targetKey: string
): Promise<void> {
  if (!targetKey) return;
  const rec = await getOfflineBlobRecord(blobId);
  if (!rec) return;
  const targets = new Set<string>(rec.uploadedTargets ?? []);
  if (targets.has(targetKey)) return;
  targets.add(targetKey);
  const updated: OfflineCachedBlobRecord = { ...rec, uploadedTargets: [...targets] };
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) {
    memoryBlobFallback.set(rec.blobId, updated);
    return;
  }
  await idbPutBlob(db, updated);
}

export async function listUnuploadedOfflineBlobsForTarget(
  targetKey: string
): Promise<OfflineCachedBlobRecord[]> {
  if (!targetKey) return [];
  const db = await openDb();
  const list =
    !db || !db.objectStoreNames.contains(STORE_BLOBS)
      ? [...memoryBlobFallback.values()]
      : await idbListAllBlobs(db);
  return list
    .filter((b) => !(b.uploadedTargets ?? []).includes(targetKey))
    .map((b) => ({
      ...b,
      bytes:
        b.bytes instanceof Uint8Array ? b.bytes : new Uint8Array(b.bytes as unknown as ArrayBuffer)
    }));
}

export async function hasOfflineBlobRecord(blobId: string): Promise<boolean> {
  const rec = await getOfflineBlobRecord(blobId);
  return Boolean(rec && rec.bytes.byteLength >= 0);
}

export async function deleteOfflineBlobRecord(blobId: string): Promise<void> {
  const normalizedId = blobId.trim().toLowerCase();
  memoryBlobFallback.delete(normalizedId);
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) return;
  await idbDeleteBlobs(db, [normalizedId]);
}

export async function clearAllOfflineBlobs(): Promise<void> {
  memoryBlobFallback.clear();
  const db = await openDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_BLOBS, 'readwrite');
      tx.objectStore(STORE_BLOBS).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function isBlobSafelyUploadedForTarget(
  rec: OfflineCachedBlobRecord,
  activeTargetKey?: string | null
): boolean {
  const uploaded = rec.uploadedTargets ?? [];
  if (activeTargetKey) {
    return uploaded.includes(activeTargetKey);
  }
  return uploaded.length > 0;
}

export async function getDetailedOfflineBlobCacheStats(params: {
  referencedBlobIds: ReadonlySet<string>;
  activeTargetKey?: string | null;
}): Promise<DetailedOfflineBlobCacheStats> {
  const db = await openDb();
  const list =
    !db || !db.objectStoreNames.contains(STORE_BLOBS)
      ? [...memoryBlobFallback.values()]
      : await idbListAllBlobs(db);

  const out: DetailedOfflineBlobCacheStats = {
    totalCount: list.length,
    totalBytes: 0,
    pdfBytes: 0,
    imageBytes: 0,
    audioBytes: 0,
    otherBytes: 0,
    protectedUnuploadedCount: 0,
    protectedUnuploadedBytes: 0,
    evictableOrphanCount: 0,
    evictableOrphanBytes: 0,
    evictableSyncedCount: 0,
    evictableSyncedBytes: 0
  };

  for (const item of list) {
    const sz = item.size || item.bytes?.byteLength || 0;
    const mime = (item.mime || '').toLowerCase();
    out.totalBytes += sz;
    if (mime.includes('pdf')) out.pdfBytes += sz;
    else if (mime.startsWith('image/')) out.imageBytes += sz;
    else if (mime.startsWith('audio/')) out.audioBytes += sz;
    else out.otherBytes += sz;

    const uploadedSafe = isBlobSafelyUploadedForTarget(item, params.activeTargetKey);
    if (!uploadedSafe) {
      out.protectedUnuploadedCount += 1;
      out.protectedUnuploadedBytes += sz;
      continue;
    }
    out.evictableSyncedCount += 1;
    out.evictableSyncedBytes += sz;
    if (!params.referencedBlobIds.has(item.blobId.toLowerCase())) {
      out.evictableOrphanCount += 1;
      out.evictableOrphanBytes += sz;
    }
  }
  return out;
}

export async function pruneEvictableOfflineBlobs(params: {
  referencedBlobIds: ReadonlySet<string>;
  activeTargetKey?: string | null;
  mode: 'orphans-only' | 'all-synced';
}): Promise<{ evictedCount: number; freedBytes: number; protectedUnuploadedCount: number }> {
  const db = await openDb();
  const list =
    !db || !db.objectStoreNames.contains(STORE_BLOBS)
      ? [...memoryBlobFallback.values()]
      : await idbListAllBlobs(db);

  const evictIds: string[] = [];
  let freedBytes = 0;
  let protectedUnuploadedCount = 0;

  for (const item of list) {
    const uploadedSafe = isBlobSafelyUploadedForTarget(item, params.activeTargetKey);
    if (!uploadedSafe) {
      protectedUnuploadedCount += 1;
      continue;
    }
    const isReferenced = params.referencedBlobIds.has(item.blobId.toLowerCase());
    if (params.mode === 'orphans-only' && isReferenced) {
      continue;
    }
    evictIds.push(item.blobId);
    freedBytes += item.size || item.bytes?.byteLength || 0;
  }

  for (const id of evictIds) {
    memoryBlobFallback.delete(id);
  }
  if (db && db.objectStoreNames.contains(STORE_BLOBS) && evictIds.length > 0) {
    await idbDeleteBlobs(db, evictIds);
  }
  return { evictedCount: evictIds.length, freedBytes, protectedUnuploadedCount };
}

export async function getOfflineBlobCacheStats(): Promise<OfflineBlobCacheStats> {
  const db = await openDb();
  const list =
    !db || !db.objectStoreNames.contains(STORE_BLOBS)
      ? [...memoryBlobFallback.values()]
      : await idbListAllBlobs(db);
  let totalBytes = 0;
  const blobIds: string[] = [];
  for (const item of list) {
    totalBytes += item.size || item.bytes?.byteLength || 0;
    blobIds.push(item.blobId);
  }
  return { count: list.length, totalBytes, blobIds };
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
  const db = await openDb();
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
      const db = await openDb();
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

  const db = await openDb();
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
  const db = await openDb();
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

  loadCloudOutbox: async (): Promise<SyncOpEnvelope[]> =>
    (await kvGet<SyncOpEnvelope[]>(KEY_CLOUD_OUTBOX)) ?? [],
  saveCloudOutbox: (ops: SyncOpEnvelope[]) => kvSet(KEY_CLOUD_OUTBOX, ops),

  loadWebDavOutbox: async (): Promise<SyncOpEnvelope[]> =>
    (await kvGet<SyncOpEnvelope[]>(KEY_WEBDAV_OUTBOX)) ?? [],
  saveWebDavOutbox: (ops: SyncOpEnvelope[]) => kvSet(KEY_WEBDAV_OUTBOX, ops),

  loadS3Outbox: async (): Promise<SyncOpEnvelope[]> =>
    (await kvGet<SyncOpEnvelope[]>(KEY_S3_OUTBOX)) ?? [],
  saveS3Outbox: (ops: SyncOpEnvelope[]) => kvSet(KEY_S3_OUTBOX, ops),

  loadLanOutbox: async (): Promise<QueuedLanRequest[]> =>
    (await kvGet<QueuedLanRequest[]>(KEY_LAN_OUTBOX)) ?? [],
  saveLanOutbox: (reqs: QueuedLanRequest[]) => kvSet(KEY_LAN_OUTBOX, reqs),

  saveBlob: saveOfflineBlobVerified,
  getBlob: getOfflineBlobRecord,
  hasBlob: hasOfflineBlobRecord,
  markBlobUploaded: markOfflineBlobUploadedForTarget,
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

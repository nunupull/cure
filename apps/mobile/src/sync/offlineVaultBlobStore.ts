/**
 * IndexedDB v4 singleton connection manager, lightweight `STORE_BLOB_META` split
 * (preventing 50+ PDF `Uint8Array` deserialization OOM during stats/LRU checks),
 * unuploaded-capture-safe LRU eviction, and mutex-serialized atomic outbox queues.
 */

import type { SyncOpEnvelope } from '@cure/sync-protocol';
import { safeSha256Hex } from '../utils/ids';
import type {
  DetailedOfflineBlobCacheStats,
  OfflineBlobCacheStats,
  OfflineCachedBlobRecord
} from './offlineVaultCache';

export interface OfflineBlobMetaRecord {
  blobId: string;
  mime: string;
  size: number;
  sha256: string;
  filename?: string;
  uploadedTargets?: string[];
  protectUntilUploaded?: boolean;
  cachedAt: number;
  lastAccessedAt: number;
}

export const DB_NAME = 'cure_mobile_vault_v1';
export const DB_VERSION = 4;
export const STORE_KV = 'kv';
export const STORE_BLOBS = 'blobs';
export const STORE_BLOB_META = 'blob_meta';
export const STORE_REVISIONS = 'revisions';

export const DEFAULT_OFFLINE_BLOB_MAX_BYTES = 256 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export const memoryKvFallback = new Map<string, unknown>();
export const memoryBlobFallback = new Map<string, Uint8Array>();
export const memoryBlobMetaFallback = new Map<string, OfflineBlobMetaRecord>();

let cachedDbPromise: Promise<IDBDatabase | null> | null = null;
let metaBackfillPromise: Promise<void> | null = null;

function toMetaRecord(
  rec: {
    blobId: string;
    mime?: string;
    size?: number;
    bytes?: Uint8Array;
    sha256?: string;
    filename?: string;
    uploadedTargets?: string[];
    protectUntilUploaded?: boolean;
    cachedAt?: number;
    lastAccessedAt?: number;
  },
  options?: { fromLegacyMigration?: boolean }
): OfflineBlobMetaRecord {
  const now = Date.now();
  const sz = rec.size ?? rec.bytes?.byteLength ?? 0;
  const isLegacyCached =
    Boolean(options?.fromLegacyMigration) &&
    rec.uploadedTargets === undefined &&
    !rec.protectUntilUploaded;
  const uploadedTargets = isLegacyCached
    ? ['legacy-cached']
    : [...(rec.uploadedTargets ?? [])];
  return {
    blobId: rec.blobId,
    mime: rec.mime || 'application/octet-stream',
    size: sz,
    sha256: rec.sha256 || rec.blobId,
    ...(rec.filename !== undefined ? { filename: rec.filename } : {}),
    uploadedTargets,
    ...(rec.protectUntilUploaded ? { protectUntilUploaded: true } : {}),
    cachedAt: rec.cachedAt ?? now,
    lastAccessedAt: rec.lastAccessedAt ?? now
  };
}

export function resetOfflineVaultDbCache(): void {
  cachedDbPromise = null;
  metaBackfillPromise = null;
}

export function openVaultDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (cachedDbPromise) return cachedDbPromise;

  cachedDbPromise = new Promise<IDBDatabase | null>((resolve) => {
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
        if (!db.objectStoreNames.contains(STORE_BLOB_META)) {
          db.createObjectStore(STORE_BLOB_META, { keyPath: 'blobId' });
        }
        if (!db.objectStoreNames.contains(STORE_REVISIONS)) {
          const revStore = db.createObjectStore(STORE_REVISIONS, { keyPath: 'revId' });
          revStore.createIndex('byLeafId', 'leafId', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {}
          cachedDbPromise = null;
          metaBackfillPromise = null;
        };
        db.onclose = () => {
          cachedDbPromise = null;
          metaBackfillPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        cachedDbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        cachedDbPromise = null;
        resolve(null);
      };
    } catch {
      cachedDbPromise = null;
      resolve(null);
    }
  });
  return cachedDbPromise;
}

/**
 * Non-destructive self-healing cursor backfill from `v1/v2/v3` `STORE_BLOBS` into v4 `STORE_BLOB_META`,
 * streaming 1 record at a time via `openCursor()` whenever `metaCount < blobCount` so partial/historical
 * upgrades recover cleanly and 50+ PDFs never accumulate in V8 heap.
 */
async function ensureBlobMetaBackfilled(db: IDBDatabase): Promise<void> {
  if (
    !db.objectStoreNames.contains(STORE_BLOB_META) ||
    !db.objectStoreNames.contains(STORE_BLOBS)
  ) {
    return;
  }
  if (metaBackfillPromise) return metaBackfillPromise;
  metaBackfillPromise = new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([STORE_BLOB_META, STORE_BLOBS], 'readwrite');
      const metaStore = tx.objectStore(STORE_BLOB_META);
      const blobStore = tx.objectStore(STORE_BLOBS);
      let metaCount = -1;
      let blobCount = -1;
      const maybeRunBackfill = () => {
        if (metaCount < 0 || blobCount < 0) return;
        if (metaCount >= blobCount) return;
        const keysReq = metaStore.getAllKeys();
        keysReq.onsuccess = () => {
          const existingKeys = new Set(
            ((keysReq.result as IDBValidKey[] | undefined) ?? []).map((k) => String(k))
          );
          const cursorReq = blobStore.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const val = cursor.value as Partial<OfflineCachedBlobRecord> & {
              blobId?: string;
              protectUntilUploaded?: boolean;
            };
            const bid = val?.blobId || String(cursor.primaryKey ?? '');
            if (bid && !existingKeys.has(bid)) {
              existingKeys.add(bid);
              metaStore.put(
                toMetaRecord({ ...val, blobId: bid }, { fromLegacyMigration: true })
              );
            }
            cursor.continue();
          };
        };
      };
      const metaCountReq = metaStore.count();
      metaCountReq.onsuccess = () => {
        metaCount = metaCountReq.result ?? 0;
        maybeRunBackfill();
      };
      const blobCountReq = blobStore.count();
      blobCountReq.onsuccess = () => {
        blobCount = blobCountReq.result ?? 0;
        maybeRunBackfill();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        metaBackfillPromise = null;
        resolve();
      };
    } catch {
      metaBackfillPromise = null;
      resolve();
    }
  });
  return metaBackfillPromise;
}

async function idbListAllBlobMetas(db: IDBDatabase): Promise<OfflineBlobMetaRecord[]> {
  await ensureBlobMetaBackfilled(db);
  if (!db.objectStoreNames.contains(STORE_BLOB_META)) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_BLOB_META, 'readonly');
      const req = tx.objectStore(STORE_BLOB_META).getAll();
      req.onsuccess = () => resolve((req.result as OfflineBlobMetaRecord[] | undefined) ?? []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

async function idbGetBlobMeta(
  db: IDBDatabase,
  blobId: string
): Promise<OfflineBlobMetaRecord | null> {
  await ensureBlobMetaBackfilled(db);
  if (!db.objectStoreNames.contains(STORE_BLOB_META)) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_BLOB_META, 'readonly');
      const req = tx.objectStore(STORE_BLOB_META).get(blobId);
      req.onsuccess = () => resolve((req.result as OfflineBlobMetaRecord | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPutBlobAndMeta(
  db: IDBDatabase,
  meta: OfflineBlobMetaRecord,
  bytes?: Uint8Array
): Promise<void> {
  const stores =
    bytes !== undefined && db.objectStoreNames.contains(STORE_BLOB_META)
      ? [STORE_BLOBS, STORE_BLOB_META]
      : db.objectStoreNames.contains(STORE_BLOB_META)
        ? [STORE_BLOB_META]
        : [STORE_BLOBS];
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(stores, 'readwrite');
      if (db.objectStoreNames.contains(STORE_BLOB_META)) {
        tx.objectStore(STORE_BLOB_META).put(meta);
      }
      if (bytes !== undefined) {
        tx.objectStore(STORE_BLOBS).put({ blobId: meta.blobId, bytes });
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbDeleteBlobsAndMetas(db: IDBDatabase, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const stores = db.objectStoreNames.contains(STORE_BLOB_META)
    ? [STORE_BLOBS, STORE_BLOB_META]
    : [STORE_BLOBS];
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(stores, 'readwrite');
      const blobStore = tx.objectStore(STORE_BLOBS);
      const metaStore = db.objectStoreNames.contains(STORE_BLOB_META)
        ? tx.objectStore(STORE_BLOB_META)
        : null;
      for (const id of ids) {
        blobStore.delete(id);
        metaStore?.delete(id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function isBlobMetaSafelyUploaded(
  meta: Pick<OfflineBlobMetaRecord, 'uploadedTargets' | 'protectUntilUploaded'>,
  activeTargetKey?: string | null
): boolean {
  if (meta.protectUntilUploaded) return false;
  const uploaded = meta.uploadedTargets ?? [];
  if (uploaded.includes('legacy-cached')) return true;
  if (activeTargetKey) {
    return uploaded.includes(activeTargetKey);
  }
  return uploaded.length > 0;
}

export async function saveOfflineBlobVerified(params: {
  blobId: string;
  bytes: Uint8Array;
  mime?: string;
  filename?: string;
  uploadedTargetKey?: string | null;
  activeTargetKey?: string | null;
  protectUntilUploaded?: boolean;
  maxCacheBytes?: number;
}): Promise<OfflineCachedBlobRecord> {
  const normalizedId = params.blobId.trim().toLowerCase();
  if (!normalizedId) throw new Error('缺少附件标识');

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

  const db = await openVaultDb();
  const prevMeta =
    !db || !db.objectStoreNames.contains(STORE_BLOBS)
      ? memoryBlobMetaFallback.get(normalizedId) ?? null
      : await idbGetBlobMeta(db, normalizedId);

  const mergedTargets = new Set<string>(prevMeta?.uploadedTargets ?? []);
  if (params.uploadedTargetKey) mergedTargets.add(params.uploadedTargetKey);
  const protectUntilUploaded =
    mergedTargets.size === 0 &&
    Boolean(
      params.protectUntilUploaded ||
        params.uploadedTargetKey === null ||
        prevMeta?.protectUntilUploaded
    );

  const now = Date.now();
  const meta: OfflineBlobMetaRecord = {
    blobId: normalizedId,
    mime: params.mime || prevMeta?.mime || 'application/octet-stream',
    size: ownedBytes.byteLength,
    sha256: actualSha,
    ...(params.filename ?? prevMeta?.filename
      ? { filename: params.filename ?? prevMeta?.filename }
      : {}),
    uploadedTargets: [...mergedTargets],
    ...(protectUntilUploaded ? { protectUntilUploaded: true } : {}),
    cachedAt: prevMeta?.cachedAt ?? now,
    lastAccessedAt: now
  };
  const targetGuard = params.activeTargetKey ?? params.uploadedTargetKey ?? null;
  const canEvict = (b: OfflineBlobMetaRecord): boolean =>
    b.blobId !== normalizedId &&
    (isBlobMetaSafelyUploaded(b, targetGuard) || !b.protectUntilUploaded);
  const evictPriority = (a: OfflineBlobMetaRecord, b: OfflineBlobMetaRecord): number => {
    const aSynced = isBlobMetaSafelyUploaded(a, targetGuard) ? 0 : 1;
    const bSynced = isBlobMetaSafelyUploaded(b, targetGuard) ? 0 : 1;
    return aSynced - bSynced || a.lastAccessedAt - b.lastAccessedAt;
  };

  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) {
    memoryBlobMetaFallback.set(normalizedId, meta);
    memoryBlobFallback.set(normalizedId, ownedBytes);
    let total = 0;
    for (const item of memoryBlobMetaFallback.values()) total += item.size;
    if (total > maxBytes) {
      const victims = [...memoryBlobMetaFallback.values()].filter(canEvict).sort(evictPriority);
      for (const v of victims) {
        if (total <= maxBytes) break;
        memoryBlobMetaFallback.delete(v.blobId);
        memoryBlobFallback.delete(v.blobId);
        total -= v.size;
      }
    }
    return { ...meta, bytes: ownedBytes };
  }

  // Zero-OOM LRU calculation using lightweight STORE_BLOB_META only!
  const existingMetas = await idbListAllBlobMetas(db);
  let totalBytes = meta.size;
  for (const b of existingMetas) {
    if (b.blobId !== normalizedId) totalBytes += b.size;
  }
  if (totalBytes > maxBytes) {
    const victims = existingMetas.filter(canEvict).sort(evictPriority);
    const evictIds: string[] = [];
    for (const v of victims) {
      if (totalBytes <= maxBytes) break;
      evictIds.push(v.blobId);
      totalBytes -= v.size;
    }
    await idbDeleteBlobsAndMetas(db, evictIds);
  }
  await idbPutBlobAndMeta(db, meta, ownedBytes);
  return { ...meta, bytes: ownedBytes };
}

export async function getOfflineBlobRecord(
  blobId: string
): Promise<OfflineCachedBlobRecord | null> {
  const normalizedId = blobId.trim().toLowerCase();
  if (!normalizedId) return null;
  const db = await openVaultDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) {
    const meta = memoryBlobMetaFallback.get(normalizedId);
    const bytes = memoryBlobFallback.get(normalizedId);
    if (!meta || !bytes) return null;
    const touchedMeta = { ...meta, lastAccessedAt: Date.now() };
    memoryBlobMetaFallback.set(normalizedId, touchedMeta);
    return { ...touchedMeta, bytes };
  }

  await ensureBlobMetaBackfilled(db);
  const rawPayload = await new Promise<{ bytes?: Uint8Array | ArrayBuffer } & Partial<OfflineBlobMetaRecord> | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_BLOBS, 'readonly');
      const req = tx.objectStore(STORE_BLOBS).get(normalizedId);
      req.onsuccess = () => resolve((req.result as { bytes?: Uint8Array } | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  if (!rawPayload || !rawPayload.bytes) return null;
  const bytes =
    rawPayload.bytes instanceof Uint8Array
      ? rawPayload.bytes
      : new Uint8Array(rawPayload.bytes);
  const storedMeta = (await idbGetBlobMeta(db, normalizedId)) ?? toMetaRecord({
    ...rawPayload,
    blobId: normalizedId,
    bytes
  });
  const touchedMeta: OfflineBlobMetaRecord = { ...storedMeta, lastAccessedAt: Date.now() };
  void idbPutBlobAndMeta(db, touchedMeta);
  return { ...touchedMeta, bytes };
}

export async function getOfflineBlobMeta(
  blobId: string
): Promise<OfflineBlobMetaRecord | null> {
  const normalizedId = blobId.trim().toLowerCase();
  if (!normalizedId) return null;
  const db = await openVaultDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) {
    return memoryBlobMetaFallback.get(normalizedId) ?? null;
  }
  return idbGetBlobMeta(db, normalizedId);
}

export async function listUnuploadedOfflineBlobMetasForTarget(
  targetKey: string
): Promise<OfflineBlobMetaRecord[]> {
  if (!targetKey) return [];
  const db = await openVaultDb();
  const metas =
    !db || !db.objectStoreNames.contains(STORE_BLOBS)
      ? [...memoryBlobMetaFallback.values()]
      : await idbListAllBlobMetas(db);
  return metas.filter((m) => !(m.uploadedTargets ?? []).includes(targetKey));
}

export async function hasOfflineBlobRecord(blobId: string): Promise<boolean> {
  const normalizedId = blobId.trim().toLowerCase();
  if (!normalizedId) return false;
  const db = await openVaultDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) {
    return memoryBlobMetaFallback.has(normalizedId) && memoryBlobFallback.has(normalizedId);
  }
  const meta = await idbGetBlobMeta(db, normalizedId);
  return Boolean(meta && meta.size >= 0);
}

export async function markOfflineBlobUploadedForTarget(
  blobId: string,
  targetKey: string
): Promise<void> {
  const normalizedId = blobId.trim().toLowerCase();
  if (!normalizedId || !targetKey) return;
  const db = await openVaultDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) {
    const meta = memoryBlobMetaFallback.get(normalizedId);
    if (!meta) return;
    const targets = new Set<string>(meta.uploadedTargets ?? []);
    targets.add(targetKey);
    memoryBlobMetaFallback.set(normalizedId, {
      ...meta,
      uploadedTargets: [...targets],
      protectUntilUploaded: false
    });
    return;
  }
  const meta = await idbGetBlobMeta(db, normalizedId);
  if (!meta) return;
  const targets = new Set<string>(meta.uploadedTargets ?? []);
  if (targets.has(targetKey) && !meta.protectUntilUploaded) return;
  targets.add(targetKey);
  await idbPutBlobAndMeta(db, {
    ...meta,
    uploadedTargets: [...targets],
    protectUntilUploaded: false
  });
}

export async function listUnuploadedOfflineBlobsForTarget(
  targetKey: string
): Promise<OfflineCachedBlobRecord[]> {
  const pendingMetas = await listUnuploadedOfflineBlobMetasForTarget(targetKey);
  if (pendingMetas.length === 0) return [];
  const out: OfflineCachedBlobRecord[] = [];
  for (const m of pendingMetas) {
    const rec = await getOfflineBlobRecord(m.blobId);
    if (rec) out.push(rec);
  }
  return out;
}

export async function deleteOfflineBlobRecord(blobId: string): Promise<void> {
  const normalizedId = blobId.trim().toLowerCase();
  memoryBlobMetaFallback.delete(normalizedId);
  memoryBlobFallback.delete(normalizedId);
  const db = await openVaultDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) return;
  await idbDeleteBlobsAndMetas(db, [normalizedId]);
}

export async function clearAllOfflineBlobs(): Promise<void> {
  memoryBlobMetaFallback.clear();
  memoryBlobFallback.clear();
  const db = await openVaultDb();
  if (!db || !db.objectStoreNames.contains(STORE_BLOBS)) return;
  const stores = db.objectStoreNames.contains(STORE_BLOB_META)
    ? [STORE_BLOBS, STORE_BLOB_META]
    : [STORE_BLOBS];
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(stores, 'readwrite');
      tx.objectStore(STORE_BLOBS).clear();
      if (db.objectStoreNames.contains(STORE_BLOB_META)) {
        tx.objectStore(STORE_BLOB_META).clear();
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function getOfflineBlobCacheStats(): Promise<OfflineBlobCacheStats> {
  const db = await openVaultDb();
  const metas =
    !db || !db.objectStoreNames.contains(STORE_BLOBS)
      ? [...memoryBlobMetaFallback.values()]
      : await idbListAllBlobMetas(db);
  let totalBytes = 0;
  const blobIds: string[] = [];
  for (const item of metas) {
    totalBytes += item.size || 0;
    blobIds.push(item.blobId);
  }
  return { count: metas.length, totalBytes, blobIds };
}

export async function getDetailedOfflineBlobCacheStats(params: {
  referencedBlobIds: ReadonlySet<string>;
  activeTargetKey?: string | null;
}): Promise<DetailedOfflineBlobCacheStats> {
  const db = await openVaultDb();
  const list =
    !db || !db.objectStoreNames.contains(STORE_BLOBS)
      ? [...memoryBlobMetaFallback.values()]
      : await idbListAllBlobMetas(db);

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
    const sz = item.size || 0;
    const mime = (item.mime || '').toLowerCase();
    out.totalBytes += sz;
    if (mime.includes('pdf')) out.pdfBytes += sz;
    else if (mime.startsWith('image/')) out.imageBytes += sz;
    else if (mime.startsWith('audio/')) out.audioBytes += sz;
    else out.otherBytes += sz;

    if (!isBlobMetaSafelyUploaded(item, params.activeTargetKey)) {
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
  const db = await openVaultDb();
  const list =
    !db || !db.objectStoreNames.contains(STORE_BLOBS)
      ? [...memoryBlobMetaFallback.values()]
      : await idbListAllBlobMetas(db);

  const evictIds: string[] = [];
  let freedBytes = 0;
  let protectedUnuploadedCount = 0;

  for (const item of list) {
    if (!isBlobMetaSafelyUploaded(item, params.activeTargetKey)) {
      protectedUnuploadedCount += 1;
      continue;
    }
    if (params.mode === 'orphans-only' && params.referencedBlobIds.has(item.blobId.toLowerCase())) {
      continue;
    }
    evictIds.push(item.blobId);
    freedBytes += item.size || 0;
  }

  for (const id of evictIds) {
    memoryBlobMetaFallback.delete(id);
    memoryBlobFallback.delete(id);
  }
  if (db && db.objectStoreNames.contains(STORE_BLOBS) && evictIds.length > 0) {
    await idbDeleteBlobsAndMetas(db, evictIds);
  }
  return { evictedCount: evictIds.length, freedBytes, protectedUnuploadedCount };
}

/* ---------- Mutex-Serialized Atomic Outbox Helpers (Zero In-Flight Edit Loss) ---------- */

const outboxLocks = new Map<string, Promise<unknown>>();

export function withSerializedOutbox<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = outboxLocks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  outboxLocks.set(
    key,
    run.finally(() => {
      if (outboxLocks.get(key) === run) outboxLocks.delete(key);
    })
  );
  return run;
}

export async function atomicAppendOutboxOps(
  key: string,
  ops: ReadonlyArray<SyncOpEnvelope>,
  loadFn: () => Promise<SyncOpEnvelope[]>,
  saveFn: (next: SyncOpEnvelope[]) => Promise<void>
): Promise<SyncOpEnvelope[]> {
  return withSerializedOutbox(key, async () => {
    const existing = await loadFn();
    const seen = new Set(existing.map((o) => o.clientOpId));
    const next = [...existing];
    for (const op of ops) {
      if (!seen.has(op.clientOpId)) {
        seen.add(op.clientOpId);
        next.push(op);
      }
    }
    await saveFn(next);
    return next;
  });
}

export async function atomicConsumeOutboxOps(
  key: string,
  pushedClientOpIds: ReadonlySet<string>,
  loadFn: () => Promise<SyncOpEnvelope[]>,
  saveFn: (next: SyncOpEnvelope[]) => Promise<void>
): Promise<SyncOpEnvelope[]> {
  return withSerializedOutbox(key, async () => {
    const existing = await loadFn();
    if (pushedClientOpIds.size === 0) return existing;
    const remaining = existing.filter((o) => !pushedClientOpIds.has(o.clientOpId));
    await saveFn(remaining);
    return remaining;
  });
}

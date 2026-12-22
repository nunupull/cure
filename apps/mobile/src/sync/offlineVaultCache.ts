/**
 * Offline-first IndexedDB storage for Cure Mobile:
 * - Persists the full real vault snapshot (desks, folios, placements, threads, leaves, sources, blobs, HLC clocks, Yjs updates)
 * - Persists Cloud Sync session credentials & sync cursor per target
 * - Persists queued offline mutations (both Cloud `SyncOpEnvelope` ops and LAN API mutations) so airplane/subway captures never drop
 */

import type { Desk, Folio, Leaf, Placement, Thread } from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import type { MobileBlob, MobileSource } from '../store/mobileStore';

export interface CloudSyncSession {
  serverUrl: string;
  username: string;
  userId: string;
  vaultId: string;
  deviceId: string;
  accessToken: string;
  refreshToken: string;
  syncTargetKey: string;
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
  blobs: MobileBlob[];
  /** Cloud sync materialization metadata */
  fieldClocks?: Record<string, string>;
  stagedFields?: Record<string, Record<string, unknown>>;
  yjsByLeaf?: Record<string, string[]>;
  lastPulledSeq?: number;
  syncTargetKey?: string | null;
  updatedAt: number;
}

const DB_NAME = 'cure_mobile_vault_v1';
const DB_VERSION = 1;
const STORE_KV = 'kv';

const KEY_VAULT = 'vault_snapshot';
const KEY_CLOUD_SESSION = 'cloud_session';
const KEY_CLOUD_OUTBOX = 'cloud_outbox';
const KEY_LAN_OUTBOX = 'lan_outbox';

const memoryFallback = new Map<string, unknown>();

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
    return (memoryFallback.get(key) as T | undefined) ?? null;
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
  memoryFallback.set(key, value);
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
  memoryFallback.delete(key);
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

export const offlineVaultCache = {
  loadVault: () => kvGet<CachedVaultRecord>(KEY_VAULT),
  saveVault: (record: CachedVaultRecord) => kvSet(KEY_VAULT, record),
  clearVault: () => kvDelete(KEY_VAULT),

  loadCloudSession: () => kvGet<CloudSyncSession>(KEY_CLOUD_SESSION),
  saveCloudSession: (session: CloudSyncSession) => kvSet(KEY_CLOUD_SESSION, session),
  clearCloudSession: () => kvDelete(KEY_CLOUD_SESSION),

  loadCloudOutbox: async (): Promise<SyncOpEnvelope[]> => (await kvGet<SyncOpEnvelope[]>(KEY_CLOUD_OUTBOX)) ?? [],
  saveCloudOutbox: (ops: SyncOpEnvelope[]) => kvSet(KEY_CLOUD_OUTBOX, ops),

  loadLanOutbox: async (): Promise<QueuedLanRequest[]> => (await kvGet<QueuedLanRequest[]>(KEY_LAN_OUTBOX)) ?? [],
  saveLanOutbox: (reqs: QueuedLanRequest[]) => kvSet(KEY_LAN_OUTBOX, reqs)
};

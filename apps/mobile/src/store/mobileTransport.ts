/**
 * Mobile theme/token persistence and LAN/Cloud dual-mode transport helpers
 * extracted from `mobileStore.ts` so state shape and transport orchestration stay modular (<= 800 lines).
 */

import type {
  Desk,
  FlowRole,
  Folio,
  Leaf,
  Placement,
  ThemePreference,
  Thread
} from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import {
  offlineVaultCache,
  type CachedVaultRecord,
  type CloudSyncSession,
  type QueuedLanRequest
} from '../sync/offlineVaultCache';
import { safeRandomUUID } from '../utils/ids';

export interface MobileSource {
  id: string;
  kind: string;
  title: string;
  url: string | null;
  blobId: string | null;
  excerpt: string;
  pageCount: number;
  author: string;
  siteName: string;
}

export interface MobileBlob {
  id: string;
  mime: string;
  size: number;
  filename: string;
  localPresent: boolean;
}

export interface MobileSearchHit {
  leafId: string;
  title: string;
  snippet: string;
}

export interface AutoFileBanner {
  id: number;
  message: string;
  placementId?: string;
  folioTitle?: string | null;
  canRefile?: boolean;
}

export type ConnectionMode = 'connecting' | 'lan' | 'cloud' | 'offline' | 'demo' | 'auth-required';
export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'offline' | 'error';
export type ViewDepth = 'stream' | 'spatial';

export const TOKEN_STORAGE_KEY = 'cure:mobile:pair-token';
export const THEME_STORAGE_KEY = 'cure:mobile:theme';
export const DEVICE_ID_KEY = 'cure:mobile:device-id';

export interface MobileState {
  connectionMode: ConnectionMode;
  syncStatus: SyncStatus;
  syncError: string | null;
  pendingOutboxCount: number;
  hostedOnSyncServer: boolean;
  token: string;
  cloudSession: CloudSyncSession | null;
  lastSyncedAt: number | null;

  desks: Desk[];
  folios: Folio[];
  placements: Placement[];
  threads: Thread[];
  leaves: Leaf[];
  sources: MobileSource[];
  blobs: MobileBlob[];

  activeDeskId: string | null;
  viewDepth: ViewDepth;
  walletOpen: boolean;
  journalOpen: boolean;
  syncSettingsOpen: boolean;
  readingLeafId: string | null;
  lightboxImage: { src: string; title: string; leafId?: string } | null;
  captureOpen: boolean;
  captureAttachPlacementId: string | null;
  editingLeafId: string | null;
  asideDrawerPlacementId: string | null;
  refilePlacementId: string | null;
  searchOpen: boolean;
  focusPlacementId: string | null;
  banner: AutoFileBanner | null;
  theme: ThemePreference;

  bootstrap: () => Promise<void>;
  pairWithToken: (token: string) => Promise<boolean>;
  connectCloudSync: (params: {
    mode: 'login' | 'register';
    serverUrl: string;
    username: string;
    password: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  testCloudServer: (serverUrl: string) => Promise<{ ok: boolean; latencyMs: number; error?: string }>;
  disconnectCloudSync: () => Promise<void>;
  syncNow: () => Promise<void>;
  enterDemoMode: () => void;
  refreshSnapshot: () => Promise<void>;

  setActiveDesk: (deskId: string) => void;
  setViewDepth: (depth: ViewDepth) => void;
  setWalletOpen: (open: boolean) => void;
  setJournalOpen: (open: boolean) => void;
  setSyncSettingsOpen: (open: boolean) => void;
  setReadingLeafId: (leafId: string | null) => void;
  setLightboxImage: (img: { src: string; title: string; leafId?: string } | null) => void;
  openCapture: (attachToPlacementId?: string | null) => void;
  closeCapture: () => void;
  setEditingLeafId: (leafId: string | null) => void;
  setAsideDrawerPlacementId: (placementId: string | null) => void;
  setRefilePlacementId: (placementId: string | null) => void;
  setSearchOpen: (open: boolean) => void;
  jumpToPlacement: (placementId: string) => void;
  clearBanner: () => void;
  showBanner: (banner: Omit<AutoFileBanner, 'id'>) => void;
  setTheme: (pref: ThemePreference) => void;

  ensureDailyJournal: (dateIso?: string) => Promise<Leaf | null>;
  createDesk: (title: string) => Promise<string | null>;
  captureCard: (params: {
    contentMd: string;
    folioId?: string | null;
    flowRole?: FlowRole;
    attachToPlacementId?: string | null;
    sourceId?: string | null;
    sourcePage?: number | null;
  }) => Promise<boolean>;
  uploadFileCard: (file: File, caption?: string) => Promise<boolean>;
  updateLeaf: (leafId: string, contentMd: string) => Promise<void>;
  attachAside: (placementId: string, targetPlacementId: string) => Promise<void>;
  reorderCard: (params: {
    placementId: string;
    afterPlacementId?: string | null;
    beforePlacementId?: string | null;
    folioId?: string | null;
  }) => Promise<void>;
  updatePlacement: (
    placementId: string,
    patch: { flowRole?: FlowRole; folioId?: string | null; tint?: string }
  ) => Promise<void>;
  deletePlacement: (placementId: string) => Promise<void>;
  searchVault: (query: string) => Promise<MobileSearchHit[]>;
  resolveBlobUrl: (blobId: string) => string;
}

export interface MobileCachedSyncMeta {
  fieldClocks?: Record<string, string>;
  stagedFields?: Record<string, Record<string, unknown>>;
  yjsByLeaf: Record<string, string[]>;
  lastPulledSeq: number;
  syncTargetKey: string | null;
}

export function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing) return existing;
    const id = `mobile-${safeRandomUUID().slice(0, 12)}`;
    localStorage.setItem(DEVICE_ID_KEY, id);
    return id;
  } catch {
    return `mobile-${safeRandomUUID().slice(0, 12)}`;
  }
}

export function readStoredToken(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    const pairFromUrl = params.get('pair')?.trim();
    if (pairFromUrl) {
      localStorage.setItem(TOKEN_STORAGE_KEY, pairFromUrl);
      const cleanUrl = `${window.location.pathname}${window.location.hash}`;
      window.history.replaceState({}, '', cleanUrl || '/');
      return pairFromUrl;
    }
    return localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function applyMobileTheme(pref: ThemePreference): void {
  const dark =
    pref === 'dark' ||
    (pref === 'system' &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const resolved = dark ? 'dark' : 'light';
  const r = document.documentElement;
  r.dataset.theme = resolved;
  r.style.colorScheme = resolved;
  r.style.backgroundColor = dark ? '#1d1b19' : '#f8f5ef';
}

export function readStoredTheme(): ThemePreference {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {
    // ignore storage errors
  }
  return 'system';
}

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result ?? '');
      resolve(s.includes(',') ? s.slice(s.indexOf(',') + 1) : s);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function buildVaultRecord(s: MobileState, meta: MobileCachedSyncMeta): CachedVaultRecord {
  return {
    desks: s.desks,
    folios: s.folios,
    placements: s.placements,
    threads: s.threads,
    leaves: s.leaves,
    sources: s.sources,
    blobs: s.blobs,
    fieldClocks: meta.fieldClocks,
    stagedFields: meta.stagedFields,
    yjsByLeaf: meta.yjsByLeaf,
    lastPulledSeq: meta.lastPulledSeq,
    syncTargetKey: meta.syncTargetKey,
    updatedAt: Date.now()
  };
}

export async function enqueueCloudOutboxOps(ops: SyncOpEnvelope[]): Promise<number> {
  const existing = await offlineVaultCache.loadCloudOutbox();
  const next = [...existing, ...ops];
  await offlineVaultCache.saveCloudOutbox(next);
  return next.length;
}

export async function enqueueLanOutboxRequest(
  req: Omit<QueuedLanRequest, 'id' | 'createdAt'>
): Promise<number> {
  const existing = await offlineVaultCache.loadLanOutbox();
  const next = [...existing, { ...req, id: safeRandomUUID(), createdAt: Date.now() }];
  await offlineVaultCache.saveLanOutbox(next);
  return next.length;
}

export async function flushLanOutboxQueue(
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>
): Promise<{ flushed: number; remaining: number }> {
  const queue = await offlineVaultCache.loadLanOutbox();
  if (queue.length === 0) return { flushed: 0, remaining: 0 };
  let flushed = 0;
  const remaining: QueuedLanRequest[] = [];
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i]!;
    try {
      const res = await apiFetch(item.path, {
        method: item.method,
        ...(item.body !== undefined ? { body: JSON.stringify(item.body) } : {})
      });
      if (!res.ok) {
        remaining.push(...queue.slice(i));
        break;
      }
      flushed += 1;
    } catch {
      remaining.push(...queue.slice(i));
      break;
    }
  }
  await offlineVaultCache.saveLanOutbox(remaining);
  return { flushed, remaining: remaining.length };
}

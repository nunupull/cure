import { create } from 'zustand';
import {
  classifyFile,
  createWelcomeSeed,
  formatFileSize,
  generateKeyBetween,
  type Desk,
  type FlowRole,
  type Folio,
  type Leaf,
  type LeafAssetData,
  type Placement,
  type ThemePreference,
  type Thread
} from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import {
  MobileCloudSyncClient,
  createEmptyCachedVault
} from '../sync/cloudSyncEngine';
import {
  offlineVaultCache,
  type CachedVaultRecord,
  type CloudSyncSession,
  type QueuedLanRequest
} from '../sync/offlineVaultCache';
import {
  buildCaptureCardMutation,
  buildCreateDeskMutation,
  buildDailyJournalLeafMutation,
  buildUpdateLeafMutation,
  todayIsoDate
} from '../sync/mobileMutations';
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

const TOKEN_STORAGE_KEY = 'cure:mobile:pair-token';
const THEME_STORAGE_KEY = 'cure:mobile:theme';
const DEVICE_ID_KEY = 'cure:mobile:device-id';

function getOrCreateDeviceId(): string {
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

function readStoredToken(): string {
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

function readStoredTheme(): ThemePreference {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {}
  return 'system';
}

interface MobileState {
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

const cloudClient = new MobileCloudSyncClient(getOrCreateDeviceId());
let eventSource: EventSource | null = null;
let bannerTimer: number | null = null;
let syncInFlight = false;
let onlineListenerBound = false;

let cachedMeta: {
  fieldClocks?: Record<string, string>;
  stagedFields?: Record<string, Record<string, unknown>>;
  yjsByLeaf: Record<string, string[]>;
  lastPulledSeq: number;
  syncTargetKey: string | null;
} = {
  yjsByLeaf: {},
  lastPulledSeq: 0,
  syncTargetKey: null
};

function connectSse(token: string, onEvent: () => void): void {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  const es = new EventSource(`/api/mobile/events?token=${encodeURIComponent(token)}`);
  es.addEventListener('vault-change', () => onEvent());
  es.onerror = () => {
    // EventSource retries automatically over Wi-Fi
  };
  eventSource = es;
}

function buildVaultRecord(s: MobileState): CachedVaultRecord {
  return {
    desks: s.desks,
    folios: s.folios,
    placements: s.placements,
    threads: s.threads,
    leaves: s.leaves,
    sources: s.sources,
    blobs: s.blobs,
    fieldClocks: cachedMeta.fieldClocks,
    stagedFields: cachedMeta.stagedFields,
    yjsByLeaf: cachedMeta.yjsByLeaf,
    lastPulledSeq: cachedMeta.lastPulledSeq,
    syncTargetKey: cachedMeta.syncTargetKey,
    updatedAt: Date.now()
  };
}

export const useMobileStore = create<MobileState>((set, get) => {
  const apiFetch = async (path: string, init?: RequestInit): Promise<Response> => {
    const tok = get().token;
    return fetch(path, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
        ...(init?.headers ?? {})
      }
    });
  };

  const persistCurrentVault = async () => {
    const s = get();
    if (s.connectionMode === 'demo') return;
    await offlineVaultCache.saveVault(buildVaultRecord(s));
  };

  const applyVaultRecord = (rec: CachedVaultRecord) => {
    cachedMeta = {
      fieldClocks: rec.fieldClocks,
      stagedFields: rec.stagedFields,
      yjsByLeaf: rec.yjsByLeaf ?? {},
      lastPulledSeq: rec.lastPulledSeq ?? 0,
      syncTargetKey: rec.syncTargetKey ?? null
    };
    const curDesk = get().activeDeskId;
    const nextDeskId =
      curDesk && rec.desks.some((d) => d.id === curDesk) ? curDesk : rec.desks[0]?.id ?? null;
    set({
      desks: rec.desks,
      folios: rec.folios,
      placements: rec.placements,
      threads: rec.threads,
      leaves: rec.leaves,
      sources: rec.sources,
      blobs: rec.blobs,
      activeDeskId: nextDeskId
    });
  };

  const enqueueCloudOps = async (ops: SyncOpEnvelope[]) => {
    const existing = await offlineVaultCache.loadCloudOutbox();
    const next = [...existing, ...ops];
    await offlineVaultCache.saveCloudOutbox(next);
    set({ pendingOutboxCount: next.length });
    void get().syncNow();
  };

  const enqueueLanMutation = async (req: Omit<QueuedLanRequest, 'id' | 'createdAt'>) => {
    const existing = await offlineVaultCache.loadLanOutbox();
    const next = [...existing, { ...req, id: safeRandomUUID(), createdAt: Date.now() }];
    await offlineVaultCache.saveLanOutbox(next);
    set({ pendingOutboxCount: next.length, connectionMode: 'offline', syncStatus: 'offline' });
  };

  const flushLanOutbox = async (): Promise<number> => {
    const queue = await offlineVaultCache.loadLanOutbox();
    if (queue.length === 0) return 0;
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
    set({ pendingOutboxCount: remaining.length });
    return flushed;
  };

  const runCloudSync = async (): Promise<void> => {
    const session = get().cloudSession;
    if (!session || syncInFlight) return;
    syncInFlight = true;
    set({ syncStatus: 'syncing', syncError: null });
    let activeSession = session;
    const onSessionUpdated = (next: CloudSyncSession) => {
      activeSession = next;
      set({ cloudSession: next });
      void offlineVaultCache.saveCloudSession(next);
    };
    try {
      const outbox = await offlineVaultCache.loadCloudOutbox();
      if (outbox.length > 0) {
        const res = await cloudClient.pushOps(activeSession, outbox, onSessionUpdated);
        activeSession = res.session;
        await offlineVaultCache.saveCloudOutbox([]);
        set({ pendingOutboxCount: 0 });
      }
      const curVault = buildVaultRecord(get());
      const pulled = await cloudClient.pullAllIncremental(activeSession, curVault, onSessionUpdated);
      activeSession = pulled.session;
      applyVaultRecord(pulled.vault);
      await offlineVaultCache.saveVault(pulled.vault);
      set({
        connectionMode: 'cloud',
        syncStatus: 'synced',
        syncError: null,
        lastSyncedAt: Date.now()
      });
    } catch (err) {
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      set({
        connectionMode: get().desks.length > 0 ? 'offline' : get().connectionMode,
        syncStatus: offline ? 'offline' : 'error',
        syncError: offline ? null : err instanceof Error ? err.message : '同步失败'
      });
    } finally {
      syncInFlight = false;
    }
  };

  const bindConnectivityListeners = () => {
    if (onlineListenerBound || typeof window === 'undefined') return;
    onlineListenerBound = true;
    const wake = () => {
      if (navigator.onLine) void get().syncNow();
    };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') wake();
    });
  };

  return {
    connectionMode: 'connecting',
    syncStatus: 'idle',
    syncError: null,
    pendingOutboxCount: 0,
    hostedOnSyncServer: false,
    token: readStoredToken(),
    cloudSession: null,
    lastSyncedAt: null,

    desks: [],
    folios: [],
    placements: [],
    threads: [],
    leaves: [],
    sources: [],
    blobs: [],

    activeDeskId: null,
    viewDepth: 'stream',
    walletOpen: false,
    journalOpen: false,
    syncSettingsOpen: false,
    readingLeafId: null,
    lightboxImage: null,
    captureOpen: false,
    captureAttachPlacementId: null,
    editingLeafId: null,
    asideDrawerPlacementId: null,
    refilePlacementId: null,
    searchOpen: false,
    focusPlacementId: null,
    banner: null,
    theme: readStoredTheme(),

    bootstrap: async () => {
      applyMobileTheme(get().theme);
      bindConnectivityListeners();

      // 1. Instant offline-first hydration from IndexedDB (<30ms cold start even in airplane mode!)
      const [cachedVault, savedCloud, cloudOutbox, lanOutbox] = await Promise.all([
        offlineVaultCache.loadVault(),
        offlineVaultCache.loadCloudSession(),
        offlineVaultCache.loadCloudOutbox(),
        offlineVaultCache.loadLanOutbox()
      ]);

      if (cachedVault && (cachedVault.desks.length > 0 || cachedVault.leaves.length > 0)) {
        applyVaultRecord(cachedVault);
      }
      set({ pendingOutboxCount: cloudOutbox.length + lanOutbox.length });

      // 2. If user signed into a self-hosted Cloud Sync Server, prioritize cloud sync
      if (savedCloud) {
        set({ cloudSession: savedCloud, connectionMode: cachedVault ? 'cloud' : 'connecting' });
        await runCloudSync();
        cloudClient.connectStream(get().cloudSession ?? savedCloud, () => {
          void runCloudSync();
        });
        return;
      }

      // 3. Check same-origin LAN Desktop Bridge
      const token = get().token;
      try {
        const pingRes = await fetch(
          `/api/mobile/ping${token ? `?token=${encodeURIComponent(token)}` : ''}`
        );
        if (pingRes.ok) {
          const ping = (await pingRes.json()) as { ok?: boolean; authenticated?: boolean };
          if (ping.ok && ping.authenticated) {
            set({ connectionMode: 'lan', syncStatus: 'synced' });
            const flushed = await flushLanOutbox();
            await get().refreshSnapshot();
            if (flushed > 0) {
              get().showBanner({ message: `已自动同步 ${flushed} 条离线修改` });
            }
            connectSse(token, () => {
              void get().refreshSnapshot();
            });
            return;
          }
          if (ping.ok && !ping.authenticated) {
            set({ connectionMode: 'auth-required' });
            return;
          }
        }
      } catch {
        // LAN bridge unreachable -> check if hosted on sync-server or cached offline
      }

      // 4. Detect if hosted directly on `apps/sync-server` over HTTPS
      try {
        const healthRes = await fetch('/health');
        if (healthRes.ok) {
          const h = (await healthRes.json()) as { service?: string };
          if (h.service === 'cure-sync-server') {
            set({
              hostedOnSyncServer: true,
              connectionMode: cachedVault ? 'offline' : 'demo',
              syncSettingsOpen: !cachedVault
            });
            if (!cachedVault) get().enterDemoMode();
            return;
          }
        }
      } catch {
        // Offline!
      }

      if (cachedVault && (cachedVault.desks.length > 0 || cachedVault.leaves.length > 0)) {
        set({ connectionMode: 'offline', syncStatus: 'offline' });
        return;
      }

      get().enterDemoMode();
    },

    pairWithToken: async (nextToken: string) => {
      const cleaned = nextToken.trim();
      if (!cleaned) return false;
      try {
        const res = await fetch('/api/mobile/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: cleaned })
        });
        if (!res.ok) return false;
        localStorage.setItem(TOKEN_STORAGE_KEY, cleaned);
        set({ token: cleaned, connectionMode: 'lan', syncStatus: 'synced' });
        await get().refreshSnapshot();
        connectSse(cleaned, () => {
          void get().refreshSnapshot();
        });
        return true;
      } catch {
        return false;
      }
    },

    testCloudServer: (serverUrl) => cloudClient.testConnection(serverUrl),

    connectCloudSync: async ({ mode, serverUrl, username, password }) => {
      try {
        const deviceId = getOrCreateDeviceId();
        const session = await cloudClient.authenticate({
          mode,
          serverUrl,
          username,
          password,
          deviceId,
          deviceName: `Cure 手机端`
        });
        // Per-target isolation: reset cursor & outbox when switching server/vault
        if (cachedMeta.syncTargetKey !== session.syncTargetKey) {
          await offlineVaultCache.saveCloudOutbox([]);
          const empty = createEmptyCachedVault(session.syncTargetKey);
          applyVaultRecord(empty);
          await offlineVaultCache.saveVault(empty);
        }
        await offlineVaultCache.saveCloudSession(session);
        if (eventSource) {
          eventSource.close();
          eventSource = null;
        }
        set({
          cloudSession: session,
          connectionMode: 'cloud',
          syncSettingsOpen: false,
          walletOpen: false,
          pendingOutboxCount: 0
        });
        await runCloudSync();
        cloudClient.connectStream(get().cloudSession ?? session, () => {
          void runCloudSync();
        });
        get().showBanner({ message: `已连接同步服 · ${session.username}` });
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : '登录失败，请检查地址与账号密码'
        };
      }
    },

    disconnectCloudSync: async () => {
      cloudClient.disconnectStream();
      await offlineVaultCache.clearCloudSession();
      await offlineVaultCache.saveCloudOutbox([]);
      set({ cloudSession: null, pendingOutboxCount: 0, syncStatus: 'idle', syncError: null });
      await get().bootstrap();
    },

    syncNow: async () => {
      if (get().cloudSession) {
        await runCloudSync();
        return;
      }
      if (get().token) {
        try {
          const flushed = await flushLanOutbox();
          await get().refreshSnapshot();
          if (get().connectionMode === 'offline') {
            set({ connectionMode: 'lan', syncStatus: 'synced' });
            connectSse(get().token, () => void get().refreshSnapshot());
          }
          if (flushed > 0) {
            get().showBanner({ message: `已同步 ${flushed} 条离线修改` });
          }
        } catch {
          set({ syncStatus: 'offline' });
        }
      }
    },

    enterDemoMode: () => {
      const seed = createWelcomeSeed(Date.now());
      set({
        connectionMode: 'demo',
        desks: [seed.desk],
        folios: seed.folios,
        placements: seed.placements,
        threads: seed.threads,
        leaves: seed.leaves,
        sources: [],
        blobs: [],
        activeDeskId: get().activeDeskId ?? seed.desk.id,
        lastSyncedAt: Date.now()
      });
    },

    refreshSnapshot: async () => {
      if (get().connectionMode !== 'lan' && !get().token) return;
      try {
        const res = await apiFetch('/api/mobile/snapshot');
        if (res.status === 401) {
          set({ connectionMode: 'auth-required' });
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        const rec: CachedVaultRecord = {
          desks: data.desks ?? [],
          folios: data.folios ?? [],
          placements: data.placements ?? [],
          threads: data.threads ?? [],
          leaves: data.leaves ?? [],
          sources: data.sources ?? [],
          blobs: data.blobs ?? [],
          yjsByLeaf: cachedMeta.yjsByLeaf,
          lastPulledSeq: cachedMeta.lastPulledSeq,
          syncTargetKey: 'lan',
          updatedAt: Date.now()
        };
        applyVaultRecord(rec);
        await offlineVaultCache.saveVault(rec);
        set({ connectionMode: 'lan', syncStatus: 'synced', lastSyncedAt: Date.now() });
      } catch {
        if (get().desks.length > 0) {
          set({ connectionMode: 'offline', syncStatus: 'offline' });
        }
      }
    },

    setActiveDesk: (deskId) => set({ activeDeskId: deskId, walletOpen: false, asideDrawerPlacementId: null }),
    setViewDepth: (depth) => set({ viewDepth: depth, asideDrawerPlacementId: null }),
    setWalletOpen: (open) => set({ walletOpen: open }),
    setJournalOpen: (open) => set({ journalOpen: open, walletOpen: false }),
    setSyncSettingsOpen: (open) => set({ syncSettingsOpen: open }),
    setReadingLeafId: (leafId) => set({ readingLeafId: leafId }),
    setLightboxImage: (img) => set({ lightboxImage: img }),
    openCapture: (attachToPlacementId = null) =>
      set({ captureOpen: true, captureAttachPlacementId: attachToPlacementId }),
    closeCapture: () => set({ captureOpen: false, captureAttachPlacementId: null }),
    setEditingLeafId: (leafId) => set({ editingLeafId: leafId }),
    setAsideDrawerPlacementId: (placementId) => set({ asideDrawerPlacementId: placementId }),
    setRefilePlacementId: (placementId) => set({ refilePlacementId: placementId }),
    setSearchOpen: (open) => set({ searchOpen: open }),
    jumpToPlacement: (placementId) => {
      const p = get().placements.find((x) => x.id === placementId);
      set({
        ...(p ? { activeDeskId: p.deskId } : {}),
        viewDepth: 'stream',
        walletOpen: false,
        searchOpen: false,
        focusPlacementId: placementId
      });
      window.setTimeout(() => {
        const el = document.querySelector(`[data-mobile-placement="${placementId}"]`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
      window.setTimeout(() => {
        if (get().focusPlacementId === placementId) set({ focusPlacementId: null });
      }, 1800);
    },

    clearBanner: () => {
      if (bannerTimer !== null) {
        window.clearTimeout(bannerTimer);
        bannerTimer = null;
      }
      set({ banner: null });
    },

    showBanner: (b) => {
      if (bannerTimer !== null) window.clearTimeout(bannerTimer);
      const id = Date.now();
      set({ banner: { ...b, id } });
      bannerTimer = window.setTimeout(() => {
        if (get().banner?.id === id) set({ banner: null });
      }, 3600);
    },

    setTheme: (pref) => {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, pref);
      } catch {}
      applyMobileTheme(pref);
      set({ theme: pref });
    },

    ensureDailyJournal: async (dateIso = todayIsoDate()) => {
      const existing = get().leaves.find((l) => l.daybookDate === dateIso);
      if (existing) return existing;

      if (get().connectionMode === 'lan') {
        try {
          const res = await apiFetch('/api/mobile/journal', {
            method: 'POST',
            body: JSON.stringify({ date: dateIso })
          });
          if (res.ok) {
            const data = (await res.json()) as { leaf?: Leaf };
            await get().refreshSnapshot();
            return get().leaves.find((l) => l.daybookDate === dateIso) ?? data.leaf ?? null;
          }
        } catch {
          // fall through to offline creation
        }
      }

      const { leaf, yjsB64, ops } = buildDailyJournalLeafMutation(cloudClient, dateIso);
      cachedMeta.yjsByLeaf[leaf.id] = [yjsB64];
      set((s) => ({ leaves: [leaf, ...s.leaves] }));
      await persistCurrentVault();
      if (get().cloudSession) {
        await enqueueCloudOps(ops);
      } else if (get().token) {
        await enqueueLanMutation({ method: 'POST', path: '/api/mobile/journal', body: { date: dateIso } });
      }
      return leaf;
    },

    createDesk: async (title) => {
      const clean = title.trim() || '新白板';
      if (get().connectionMode === 'lan') {
        try {
          const res = await apiFetch('/api/mobile/desks', {
            method: 'POST',
            body: JSON.stringify({ title: clean })
          });
          if (res.ok) {
            const data = (await res.json()) as { deskId: string };
            await get().refreshSnapshot();
            set({ activeDeskId: data.deskId, walletOpen: false });
            return data.deskId;
          }
        } catch {
          // offline fallback below
        }
      }
      const { desk, ops } = buildCreateDeskMutation(cloudClient, clean);
      set((s) => ({ desks: [...s.desks, desk], activeDeskId: desk.id, walletOpen: false }));
      await persistCurrentVault();
      if (get().cloudSession) await enqueueCloudOps(ops);
      else if (get().token) await enqueueLanMutation({ method: 'POST', path: '/api/mobile/desks', body: { title: clean } });
      return desk.id;
    },

    captureCard: async ({ contentMd, folioId, flowRole, attachToPlacementId, sourceId, sourcePage }) => {
      const text = contentMd.trim();
      if (!text) return false;
      const deskId = get().activeDeskId ?? get().desks[0]?.id ?? null;
      if (!deskId) return false;

      if (get().connectionMode === 'lan') {
        const body = {
          deskId,
          folioId: folioId ?? undefined,
          flowRole,
          attachToPlacementId: attachToPlacementId ?? undefined,
          sourceId: sourceId ?? undefined,
          sourcePage: sourcePage ?? undefined,
          contentMd: text,
          autoFile: !folioId && !attachToPlacementId
        };
        try {
          const res = await apiFetch('/api/mobile/capture', {
            method: 'POST',
            body: JSON.stringify(body)
          });
          if (res.ok) {
            const result = (await res.json()) as {
              placementId: string;
              folioTitle?: string | null;
              autoFiled?: boolean;
            };
            await get().refreshSnapshot();
            get().showBanner({
              message: attachToPlacementId
                ? '已挂为旁注，桌面白板已连蓝虚线'
                : result.folioTitle
                  ? `${result.autoFiled ? '已自动归入' : '已放入'}「${result.folioTitle}」`
                  : '已放入当前白板',
              placementId: result.placementId,
              folioTitle: result.folioTitle,
              canRefile: !attachToPlacementId
            });
            return true;
          }
        } catch {
          // Fall through to instant optimistic offline write + outbox queue!
        }
      }

      const built = buildCaptureCardMutation(cloudClient, get(), {
        deskId,
        contentMd: text,
        folioId,
        flowRole,
        attachToPlacementId,
        sourceId,
        sourcePage
      });
      cachedMeta.yjsByLeaf[built.leaf.id] = [built.yjsB64];
      set((s) => ({
        leaves: [...s.leaves, built.leaf],
        placements: [...s.placements, built.placement],
        threads: built.thread ? [...s.threads, built.thread] : s.threads
      }));
      await persistCurrentVault();
      if (get().cloudSession) {
        await enqueueCloudOps(built.ops);
      } else if (get().token) {
        await enqueueLanMutation({
          method: 'POST',
          path: '/api/mobile/capture',
          body: {
            deskId,
            folioId: folioId ?? undefined,
            flowRole,
            attachToPlacementId: attachToPlacementId ?? undefined,
            contentMd: text,
            autoFile: !folioId && !attachToPlacementId
          }
        });
      }
      const offlineSuffix = get().connectionMode === 'offline' ? '（离线已暂存）' : '';
      get().showBanner({
        message: attachToPlacementId
          ? `已挂为旁注${offlineSuffix}`
          : built.folioTitle
            ? `${built.autoFiled ? '已自动归入' : '已放入'}「${built.folioTitle}」${offlineSuffix}`
            : `已放入当前白板${offlineSuffix}`,
        placementId: built.placement.id,
        folioTitle: built.folioTitle,
        canRefile: !attachToPlacementId
      });
      return true;
    },

    uploadFileCard: async (file, caption) => {
      const deskId = get().activeDeskId ?? get().desks[0]?.id ?? null;
      if (!deskId) return false;
      const buf = new Uint8Array(await file.arrayBuffer());
      const mime = file.type || 'application/octet-stream';

      if (get().connectionMode === 'lan') {
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const s = String(reader.result ?? '');
            resolve(s.includes(',') ? s.slice(s.indexOf(',') + 1) : s);
          };
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        const res = await apiFetch('/api/mobile/upload', {
          method: 'POST',
          body: JSON.stringify({ deskId, filename: file.name, mime, base64, caption: caption ?? '' })
        });
        if (!res.ok) return false;
        const result = (await res.json()) as { placementId: string; folioTitle?: string | null };
        await get().refreshSnapshot();
        get().showBanner({
          message: result.folioTitle ? `已上传并归入「${result.folioTitle}」` : '已上传至白板',
          placementId: result.placementId,
          canRefile: true
        });
        return true;
      }

      const session = get().cloudSession;
      if (session) {
        try {
          const uploaded = await cloudClient.uploadBlob(session, buf, mime, (next) => {
            set({ cloudSession: next });
            void offlineVaultCache.saveCloudSession(next);
          });
          const info = classifyFile(file.name, mime);
          const title = caption?.trim() || file.name.replace(/\.[^.]+$/, '') || file.name;
          const contentMd = `## ${title}\n\n${caption?.trim() ? `${caption.trim()}\n\n` : ''}${info.formatLabel} · ${formatFileSize(buf.byteLength)}`;
          const widgetData: LeafAssetData = {
            assetType: info.assetType,
            blobId: uploaded.blobId,
            filename: file.name,
            mime,
            size: buf.byteLength,
            ext: info.ext,
            caption: caption?.trim() || undefined,
            formatLabel: info.formatLabel
          };
          const built = buildCaptureCardMutation(cloudClient, get(), {
            deskId,
            contentMd,
            kind: 'asset',
            widgetData: widgetData as unknown as Record<string, unknown>,
            titleOverride: title
          });
          set((s) => ({
            leaves: [...s.leaves, built.leaf],
            placements: [...s.placements, built.placement],
            blobs: [
              ...s.blobs.filter((b) => b.id !== uploaded.blobId),
              { id: uploaded.blobId, mime, size: buf.byteLength, filename: file.name, localPresent: true }
            ]
          }));
          await persistCurrentVault();
          await enqueueCloudOps(built.ops);
          get().showBanner({
            message: built.folioTitle ? `已上传并归入「${built.folioTitle}」` : '已上传至云端白板',
            placementId: built.placement.id,
            canRefile: true
          });
          return true;
        } catch {
          return false;
        }
      }

      return get().captureCard({
        contentMd: `## ${caption || file.name}\n\n（连接桌面端或同步服后可直接上传原文件：\`${file.name}\`）`
      });
    },

    updateLeaf: async (leafId, contentMd) => {
      const existing = get().leaves.find((l) => l.id === leafId);
      if (!existing) return;

      // Always update local state immediately for zero-latency feel!
      const built = buildUpdateLeafMutation(
        cloudClient,
        existing,
        cachedMeta.yjsByLeaf[leafId] ?? [],
        contentMd
      );
      cachedMeta.yjsByLeaf[leafId] = [...(cachedMeta.yjsByLeaf[leafId] ?? []), built.yjsB64];
      set((s) => ({
        leaves: s.leaves.map((l) => (l.id === leafId ? built.leaf : l))
      }));
      await persistCurrentVault();

      if (get().connectionMode === 'lan') {
        try {
          const res = await apiFetch(`/api/mobile/leaves/${encodeURIComponent(leafId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ contentMd })
          });
          if (res.ok) return;
        } catch {
          await enqueueLanMutation({
            method: 'PATCH',
            path: `/api/mobile/leaves/${encodeURIComponent(leafId)}`,
            body: { contentMd }
          });
          return;
        }
      }
      if (get().cloudSession) {
        await enqueueCloudOps(built.ops);
      }
    },

    attachAside: async (placementId, targetPlacementId) => {
      if (placementId === targetPlacementId) return;
      const target = get().placements.find((p) => p.id === targetPlacementId);
      if (!target) return;

      const x = Math.round(target.x + target.width + 44);
      const y = Math.round(target.y + 12);
      const threadId = `thread-${safeRandomUUID()}`;
      const oldThreads = get().threads.filter((t) => t.fromId === placementId && t.kind === 'reference');

      set((s) => ({
        placements: s.placements.map((p) =>
          p.id === placementId
            ? { ...p, flowRole: 'aside' as const, folioId: target.folioId, tint: 'camellia' as const, x, y }
            : p
        ),
        threads: [
          ...s.threads.filter((t) => !(t.fromId === placementId && t.kind === 'reference')),
          {
            id: threadId,
            deskId: target.deskId,
            kind: 'reference' as const,
            fromType: 'placement' as const,
            fromId: placementId,
            fromSide: 'left' as const,
            toType: 'placement' as const,
            toId: targetPlacementId,
            toSide: 'right' as const,
            routeStyle: 'curve' as const,
            label: '旁注',
            tint: 'camellia' as const,
            controlPoints: [],
            deletedAtHlc: null
          }
        ]
      }));
      await persistCurrentVault();

      if (get().connectionMode === 'lan') {
        try {
          await apiFetch(`/api/mobile/placements/${encodeURIComponent(placementId)}/attach-aside`, {
            method: 'POST',
            body: JSON.stringify({ targetPlacementId })
          });
          await get().refreshSnapshot();
        } catch {
          await enqueueLanMutation({
            method: 'POST',
            path: `/api/mobile/placements/${encodeURIComponent(placementId)}/attach-aside`,
            body: { targetPlacementId }
          });
        }
      } else if (get().cloudSession) {
        const delHlc = cloudClient.tickHlc();
        const ops: SyncOpEnvelope[] = [
          ...cloudClient.makeFieldOps('placement', placementId, {
            flowRole: 'aside',
            folioId: target.folioId,
            tint: 'camellia',
            x,
            y
          }),
          ...oldThreads.flatMap((ot) =>
            cloudClient.makeFieldOps('thread', ot.id, { deletedAtHlc: delHlc })
          ),
          ...cloudClient.makeFieldOps('thread', threadId, {
            deskId: target.deskId,
            kind: 'reference',
            fromType: 'placement',
            fromId: placementId,
            fromSide: 'left',
            toType: 'placement',
            toId: targetPlacementId,
            toSide: 'right',
            routeStyle: 'curve',
            label: '旁注',
            tint: 'camellia',
            controlPoints: []
          })
        ];
        await enqueueCloudOps(ops);
      }
      get().showBanner({ message: '已吸附为旁注并同步' });
    },

    reorderCard: async ({ placementId, afterPlacementId, beforePlacementId, folioId }) => {
      const cur = get().placements.find((p) => p.id === placementId);
      if (!cur) return;
      const peers = get()
        .placements.filter((p) => p.deskId === cur.deskId && p.id !== placementId)
        .sort((a, b) => a.orderKey.localeCompare(b.orderKey));
      const afterKey = afterPlacementId ? peers.find((p) => p.id === afterPlacementId)?.orderKey ?? null : null;
      const beforeKey = beforePlacementId ? peers.find((p) => p.id === beforePlacementId)?.orderKey ?? null : null;
      const orderKey = generateKeyBetween(afterKey, beforeKey);
      const nextFolioId = folioId !== undefined ? folioId : cur.folioId;

      set((s) => ({
        desks: s.desks.map((d) => (d.id === cur.deskId ? { ...d, flowMode: 'curated' as const } : d)),
        placements: s.placements.map((p) =>
          p.id === placementId
            ? { ...p, flowRole: 'body' as const, folioId: nextFolioId, orderKey }
            : p
        )
      }));
      await persistCurrentVault();

      if (get().connectionMode === 'lan') {
        try {
          await apiFetch(`/api/mobile/placements/${encodeURIComponent(placementId)}/reorder`, {
            method: 'POST',
            body: JSON.stringify({ afterPlacementId, beforePlacementId, folioId })
          });
          await get().refreshSnapshot();
        } catch {
          await enqueueLanMutation({
            method: 'POST',
            path: `/api/mobile/placements/${encodeURIComponent(placementId)}/reorder`,
            body: { afterPlacementId, beforePlacementId, folioId }
          });
        }
      } else if (get().cloudSession) {
        await enqueueCloudOps([
          ...cloudClient.makeFieldOps('desk', cur.deskId, { flowMode: 'curated' }),
          ...cloudClient.makeFieldOps('placement', placementId, {
            flowRole: 'body',
            folioId: nextFolioId,
            orderKey
          })
        ]);
      }
      get().showBanner({ message: '已更新顺序并同步' });
    },

    updatePlacement: async (placementId, patch) => {
      set((s) => ({
        placements: s.placements.map((p) =>
          p.id === placementId
            ? {
                ...p,
                ...(patch.flowRole ? { flowRole: patch.flowRole } : {}),
                ...(patch.folioId !== undefined ? { folioId: patch.folioId } : {}),
                ...(patch.tint ? { tint: patch.tint as Placement['tint'] } : {})
              }
            : p
        )
      }));
      await persistCurrentVault();

      if (get().connectionMode === 'lan') {
        try {
          await apiFetch(`/api/mobile/placements/${encodeURIComponent(placementId)}`, {
            method: 'PATCH',
            body: JSON.stringify(patch)
          });
          await get().refreshSnapshot();
        } catch {
          await enqueueLanMutation({
            method: 'PATCH',
            path: `/api/mobile/placements/${encodeURIComponent(placementId)}`,
            body: patch
          });
        }
      } else if (get().cloudSession) {
        await enqueueCloudOps(cloudClient.makeFieldOps('placement', placementId, patch));
      }
    },

    deletePlacement: async (placementId) => {
      set((s) => ({
        placements: s.placements.filter((p) => p.id !== placementId)
      }));
      await persistCurrentVault();

      if (get().connectionMode === 'lan') {
        try {
          await apiFetch(`/api/mobile/placements/${encodeURIComponent(placementId)}`, {
            method: 'DELETE'
          });
          await get().refreshSnapshot();
        } catch {
          await enqueueLanMutation({
            method: 'DELETE',
            path: `/api/mobile/placements/${encodeURIComponent(placementId)}`
          });
        }
      } else if (get().cloudSession) {
        const delHlc = cloudClient.tickHlc();
        await enqueueCloudOps(
          cloudClient.makeFieldOps('placement', placementId, { deletedAtHlc: delHlc })
        );
      }
    },

    searchVault: async (query) => {
      const q = query.trim();
      if (!q) return [];
      if (get().connectionMode === 'lan') {
        try {
          const res = await apiFetch(`/api/mobile/search?q=${encodeURIComponent(q)}`);
          if (res.ok) {
            const data = (await res.json()) as { hits?: MobileSearchHit[] };
            return data.hits ?? [];
          }
        } catch {
          // fallback to instant local cached search!
        }
      }
      const lower = q.toLowerCase();
      return get()
        .leaves.filter(
          (l) => l.title.toLowerCase().includes(lower) || l.plainText.toLowerCase().includes(lower)
        )
        .slice(0, 24)
        .map((l) => ({ leafId: l.id, title: l.title, snippet: l.plainText.slice(0, 100) }));
    },

    resolveBlobUrl: (blobId) => {
      const cloud = get().cloudSession;
      if (cloud) {
        return `${cloud.serverUrl}/v1/vaults/${encodeURIComponent(cloud.vaultId)}/blobs/${encodeURIComponent(
          blobId
        )}?token=${encodeURIComponent(cloud.accessToken)}`;
      }
      const tok = get().token;
      return `/api/mobile/blobs/${encodeURIComponent(blobId)}?token=${encodeURIComponent(tok)}`;
    }
  };
});

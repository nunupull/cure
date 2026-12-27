import { create } from 'zustand';
import { createWelcomeSeed } from '@cure/core';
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
import { createMobileCardActions } from './mobileCardActions';
import {
  THEME_STORAGE_KEY,
  TOKEN_STORAGE_KEY,
  applyMobileTheme,
  buildVaultRecord,
  enqueueCloudOutboxOps,
  enqueueLanOutboxRequest,
  flushLanOutboxQueue,
  getOrCreateDeviceId,
  readStoredTheme,
  readStoredToken,
  type AutoFileBanner,
  type ConnectionMode,
  type MobileBlob,
  type MobileCachedSyncMeta,
  type MobileSearchHit,
  type MobileSource,
  type MobileState,
  type SyncStatus,
  type ViewDepth
} from './mobileTransport';

export {
  applyMobileTheme,
  type AutoFileBanner,
  type ConnectionMode,
  type MobileBlob,
  type MobileSearchHit,
  type MobileSource,
  type MobileState,
  type SyncStatus,
  type ViewDepth
};

const cloudClient = new MobileCloudSyncClient(getOrCreateDeviceId());
let eventSource: EventSource | null = null;
let bannerTimer: number | null = null;
let syncInFlight = false;
let onlineListenerBound = false;

let cachedMeta: MobileCachedSyncMeta = {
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
    await offlineVaultCache.saveVault(buildVaultRecord(s, cachedMeta));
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
    const count = await enqueueCloudOutboxOps(ops);
    set({ pendingOutboxCount: count });
    void get().syncNow();
  };

  const enqueueLanMutation = async (req: Omit<QueuedLanRequest, 'id' | 'createdAt'>) => {
    const count = await enqueueLanOutboxRequest(req);
    set({ pendingOutboxCount: count, connectionMode: 'offline', syncStatus: 'offline' });
  };

  const flushLanOutbox = async (): Promise<number> => {
    const { flushed, remaining } = await flushLanOutboxQueue(apiFetch);
    set({ pendingOutboxCount: remaining });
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
      const curVault = buildVaultRecord(get(), cachedMeta);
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

  const cardActions = createMobileCardActions({
    get,
    set,
    cloudClient,
    getCachedMeta: () => cachedMeta,
    apiFetch,
    persistCurrentVault,
    enqueueCloudOps,
    enqueueLanMutation
  });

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

      if (savedCloud) {
        set({ cloudSession: savedCloud, connectionMode: cachedVault ? 'cloud' : 'connecting' });
        await runCloudSync();
        cloudClient.connectStream(get().cloudSession ?? savedCloud, () => {
          void runCloudSync();
        });
        return;
      }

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
        // LAN bridge unreachable -> check sync-server or cached offline
      }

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
        // Offline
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
          deviceName: 'Cure 手机端'
        });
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
      } catch {
        // ignore storage errors
      }
      applyMobileTheme(pref);
      set({ theme: pref });
    },

    ...cardActions
  };
});

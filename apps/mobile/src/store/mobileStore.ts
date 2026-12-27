import { create } from 'zustand';
import { createWelcomeSeed } from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import { MobileCloudSyncClient } from '../sync/cloudSyncEngine';
import {
  offlineVaultCache,
  type CachedVaultRecord,
  type QueuedLanRequest
} from '../sync/offlineVaultCache';
import { isNativeMobileRuntime, mobileFetch, resolveLanEndpointUrl } from '../utils/mobileHttp';
import { createMobileCardActions } from './mobileCardActions';
import { createMobileSyncActions } from './mobileSyncActions';
import { installMobileProtocolWebDavRunner } from '../sync/mobileWebDavRunner';

installMobileProtocolWebDavRunner();
import {
  THEME_STORAGE_KEY,
  applyMobileTheme,
  buildVaultRecord,
  enqueueCloudOutboxOps,
  enqueueLanOutboxRequest,
  flushLanOutboxQueue,
  getOrCreateDeviceId,
  readStoredLanUrl,
  readStoredTheme,
  readStoredToken,
  type AutoFileBanner,
  type ConnectionMode,
  type MobileBlob,
  type MobileCachedSyncMeta,
  type MobileSearchHit,
  type MobileSource,
  type MobileState,
  type MobileSyncTab,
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
  type MobileSyncTab,
  type SyncStatus,
  type ViewDepth
};

const cloudClient = new MobileCloudSyncClient(getOrCreateDeviceId());
let eventSource: EventSource | null = null;
let lanPollTimer: number | null = null;
let bannerTimer: number | null = null;
let onlineListenerBound = false;

let cachedMeta: MobileCachedSyncMeta = {
  yjsByLeaf: {},
  lastPulledSeq: 0,
  syncTargetKey: null
};

export const useMobileStore = create<MobileState>((set, get) => {
  const disconnectLanLiveUpdates = (): void => {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    if (lanPollTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(lanPollTimer);
      lanPollTimer = null;
    }
  };

  const connectLanLiveUpdates = (lanBaseUrl: string, token: string): void => {
    disconnectLanLiveUpdates();
    // Native Android APK crosses origin (https://localhost -> http://192.168.x.x), so use quiet native polling;
    // same-origin LAN PWA uses zero-overhead Server-Sent Events.
    if (isNativeMobileRuntime() && lanBaseUrl) {
      if (typeof window !== 'undefined') {
        lanPollTimer = window.setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            void get().refreshSnapshot();
          }
        }, 8000);
      }
      return;
    }
    if (typeof EventSource === 'undefined') return;
    try {
      const esUrl = resolveLanEndpointUrl(
        lanBaseUrl,
        `/api/mobile/events?token=${encodeURIComponent(token)}`
      );
      const es = new EventSource(esUrl);
      es.addEventListener('vault-change', () => {
        void get().refreshSnapshot();
      });
      es.onerror = () => {
        // EventSource retries automatically over Wi-Fi
      };
      eventSource = es;
    } catch {
      // ignore if EventSource blocked
    }
  };

  const apiFetch = async (path: string, init?: RequestInit): Promise<Response> => {
    const tok = get().token;
    const lanUrl = get().lanServerUrl;
    const fullUrl = resolveLanEndpointUrl(lanUrl, path);
    return mobileFetch(fullUrl, {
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
      webdavCursor: rec.webdavCursor,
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

  const syncActions = createMobileSyncActions({
    get,
    set,
    cloudClient,
    getCachedMeta: () => cachedMeta,
    applyVaultRecord,
    apiFetch,
    connectLanLiveUpdates,
    disconnectLanLiveUpdates
  });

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
    lanServerUrl: readStoredLanUrl(),
    cloudSession: null,
    webdavSession: null,
    activeSyncTab: 'cloud',
    pendingSyncPrefill: null,
    offlineBlobStats: { count: 0, totalBytes: 0, blobIds: [] },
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
    captureInitialMarkdown: '',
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

      const [
        cachedVault,
        savedCloud,
        savedWebDav,
        savedLan,
        cloudOutbox,
        webdavOutbox,
        lanOutbox,
        blobStats
      ] = await Promise.all([
        offlineVaultCache.loadVault(),
        offlineVaultCache.loadCloudSession(),
        offlineVaultCache.loadWebDavSession(),
        offlineVaultCache.loadLanSession(),
        offlineVaultCache.loadCloudOutbox(),
        offlineVaultCache.loadWebDavOutbox(),
        offlineVaultCache.loadLanOutbox(),
        offlineVaultCache.getBlobStats()
      ]);

      if (cachedVault && (cachedVault.desks.length > 0 || cachedVault.leaves.length > 0)) {
        applyVaultRecord(cachedVault);
      }
      if (savedLan) {
        set({
          lanServerUrl: savedLan.serverUrl || get().lanServerUrl,
          token: savedLan.token || get().token
        });
      }
      set({
        offlineBlobStats: blobStats,
        pendingOutboxCount: cloudOutbox.length + webdavOutbox.length + lanOutbox.length
      });

      if (savedCloud) {
        set({
          cloudSession: savedCloud,
          activeSyncTab: 'cloud',
          connectionMode: cachedVault ? 'cloud' : 'connecting'
        });
        await syncActions.runCloudSync();
        cloudClient.connectStream(get().cloudSession ?? savedCloud, () => {
          void syncActions.runCloudSync();
        });
        return;
      }

      if (savedWebDav) {
        set({
          webdavSession: savedWebDav,
          activeSyncTab: 'webdav',
          connectionMode: 'webdav'
        });
        await syncActions.runWebDavSync();
        return;
      }

      const token = get().token;
      const lanBase = get().lanServerUrl;
      const shouldProbeLan = Boolean(lanBase) || !isNativeMobileRuntime();
      if (shouldProbeLan) {
        try {
          const pingRes = await mobileFetch(
            resolveLanEndpointUrl(
              lanBase,
              `/api/mobile/ping${token ? `?token=${encodeURIComponent(token)}` : ''}`
            )
          );
          if (pingRes.ok) {
            const ping = (await pingRes.json()) as {
              ok?: boolean;
              service?: string;
              authenticated?: boolean;
            };
            if (ping.ok && ping.service === 'cure-mobile-bridge' && ping.authenticated) {
              set({ connectionMode: 'lan', activeSyncTab: 'lan', syncStatus: 'synced' });
              const { flushed, remaining } = await flushLanOutboxQueue(apiFetch);
              set({ pendingOutboxCount: remaining });
              await get().refreshSnapshot();
              if (flushed > 0) {
                get().showBanner({ message: `已自动同步 ${flushed} 条离线修改` });
              }
              connectLanLiveUpdates(lanBase, token);
              return;
            }
            if (ping.ok && ping.service === 'cure-mobile-bridge' && !ping.authenticated) {
              set({ connectionMode: 'auth-required', activeSyncTab: 'lan' });
              return;
            }
          }
        } catch {
          // LAN bridge unreachable -> check sync-server or cached offline
        }
      }

      if (!isNativeMobileRuntime()) {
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
      }

      if (cachedVault && (cachedVault.desks.length > 0 || cachedVault.leaves.length > 0)) {
        set({ connectionMode: 'offline', syncStatus: 'offline' });
        return;
      }

      get().enterDemoMode();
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
        const lanKey = `lan|${get().lanServerUrl || 'same-origin'}`;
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
          syncTargetKey: lanKey,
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

    setActiveDesk: (deskId) =>
      set({ activeDeskId: deskId, walletOpen: false, asideDrawerPlacementId: null }),
    setViewDepth: (depth) => set({ viewDepth: depth, asideDrawerPlacementId: null }),
    setWalletOpen: (open) => set({ walletOpen: open }),
    setJournalOpen: (open) => set({ journalOpen: open, walletOpen: false }),
    setSyncSettingsOpen: (open, tab) =>
      set((s) => ({
        syncSettingsOpen: open,
        ...(tab ? { activeSyncTab: tab } : open ? {} : { activeSyncTab: s.activeSyncTab })
      })),
    setActiveSyncTab: (tab) => set({ activeSyncTab: tab }),
    setReadingLeafId: (leafId) => set({ readingLeafId: leafId }),
    setLightboxImage: (img) => set({ lightboxImage: img }),
    openCapture: (attachToPlacementId = null, initialMarkdown = '') =>
      set({
        captureOpen: true,
        captureAttachPlacementId: attachToPlacementId,
        captureInitialMarkdown: initialMarkdown
      }),
    closeCapture: () =>
      set({ captureOpen: false, captureAttachPlacementId: null, captureInitialMarkdown: '' }),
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

    ...syncActions,
    ...cardActions
  };
});

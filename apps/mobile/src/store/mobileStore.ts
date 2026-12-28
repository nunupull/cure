import { create } from 'zustand';
import { createWelcomeSeed } from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import { MobileCloudSyncClient } from '../sync/cloudSyncEngine';
import {
  offlineVaultCache,
  type CachedVaultRecord,
  type QueuedLanRequest
} from '../sync/offlineVaultCache';
import { installMobileProtocolS3Runner } from '../sync/mobileS3Runner';
import { installMobileProtocolWebDavRunner } from '../sync/mobileWebDavRunner';
import { isNativeMobileRuntime, mobileFetch, resolveLanEndpointUrl } from '../utils/mobileHttp';
import { bindMobileLifecycleSync } from '../utils/mobileLifecycleSync';
import { createMobileCardActions } from './mobileCardActions';
import { createMobileSyncActions } from './mobileSyncActions';
import {
  THEME_STORAGE_KEY,
  applyMobileTheme,
  buildVaultRecord,
  enqueueCloudOutboxOps,
  enqueueLanOutboxRequest,
  flushLanOutboxQueue,
  getOrCreateDeviceId,
  normalizeMobileSource,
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

installMobileProtocolWebDavRunner();
installMobileProtocolS3Runner();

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
let lanPollTimer: ReturnType<typeof setInterval> | null = null;
let bannerTimer: ReturnType<typeof setTimeout> | null = null;

let cachedMeta: MobileCachedSyncMeta = {
  yjsByLeaf: {},
  lastPulledSeq: 0,
  syncTargetKey: null
};

export const useMobileStore = create<MobileState>((set, get) => {
  const disconnectLanLiveUpdates = (): void => {
    eventSource?.close();
    eventSource = null;
    if (lanPollTimer !== null) {
      clearInterval(lanPollTimer);
      lanPollTimer = null;
    }
  };

  const connectLanLiveUpdates = (lanBaseUrl: string, token: string): void => {
    disconnectLanLiveUpdates();
    if (isNativeMobileRuntime() && lanBaseUrl) {
      lanPollTimer = setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          void get().refreshSnapshot();
        }
      }, 8000);
      return;
    }
    if (typeof EventSource === 'undefined') return;
    try {
      const esUrl = resolveLanEndpointUrl(
        lanBaseUrl,
        `/api/mobile/events?token=${encodeURIComponent(token)}`
      );
      const es = new EventSource(esUrl);
      es.addEventListener('vault-change', () => void get().refreshSnapshot());
      es.onerror = () => {};
      eventSource = es;
    } catch {
      // ignore if EventSource blocked
    }
  };

  const apiFetch = (path: string, init?: RequestInit): Promise<Response> => {
    const tok = get().token;
    return mobileFetch(resolveLanEndpointUrl(get().lanServerUrl, path), {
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
      s3Cursor: rec.s3Cursor,
      syncTargetKey: rec.syncTargetKey ?? null
    };
    const curDesk = get().activeDeskId;
    const nextDeskId =
      curDesk && rec.desks.some((d) => d.id === curDesk) ? curDesk : rec.desks[0]?.id ?? null;
    set((s) => ({
      desks: rec.desks,
      folios: rec.folios,
      placements: rec.placements,
      threads: rec.threads,
      leaves: rec.leaves,
      sources: (rec.sources ?? []).map(normalizeMobileSource),
      annotations: rec.annotations ?? [],
      blobs: rec.blobs,
      activeDeskId: nextDeskId,
      deskTrailIds: s.deskTrailIds.length > 0 ? s.deskTrailIds : nextDeskId ? [nextDeskId] : []
    }));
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
    bindMobileLifecycleSync({
      getState: get,
      onPauseLive: () => {
        cloudClient.pauseStream();
        disconnectLanLiveUpdates();
      },
      onResumeLive: () => {
        if (get().cloudSession) cloudClient.resumeStream();
        else if (get().connectionMode === 'lan' && get().token) {
          connectLanLiveUpdates(get().lanServerUrl, get().token);
        }
      },
      onOnlineWake: () => {
        if (get().cloudSession) cloudClient.notifyOnline();
      }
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
    s3Session: null,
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
    annotations: [],
    blobs: [],

    activeDeskId: null,
    deskTrailIds: [],
    viewDepth: 'stream',
    walletOpen: false,
    journalOpen: false,
    syncSettingsOpen: false,
    readingLeafId: null,
    readingSourceTarget: null,
    lightboxImage: null,
    captureOpen: false,
    captureAttachPlacementId: null,
    captureInitialMarkdown: '',
    editingLeafId: null,
    historyLeafId: null,
    asideDrawerPlacementId: null,
    refilePlacementId: null,
    searchOpen: false,
    initialSearchTag: null,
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
        savedS3,
        savedLan,
        cloudOutbox,
        webdavOutbox,
        s3Outbox,
        lanOutbox,
        blobStats
      ] = await Promise.all([
        offlineVaultCache.loadVault(),
        offlineVaultCache.loadCloudSession(),
        offlineVaultCache.loadWebDavSession(),
        offlineVaultCache.loadS3Session(),
        offlineVaultCache.loadLanSession(),
        offlineVaultCache.loadCloudOutbox(),
        offlineVaultCache.loadWebDavOutbox(),
        offlineVaultCache.loadS3Outbox(),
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
        pendingOutboxCount:
          cloudOutbox.length + webdavOutbox.length + s3Outbox.length + lanOutbox.length
      });

      if (savedCloud) {
        set({
          cloudSession: savedCloud,
          activeSyncTab: 'cloud',
          connectionMode: cachedVault ? 'cloud' : 'connecting'
        });
        await syncActions.runCloudSync();
        cloudClient.connectStream(
          get().cloudSession ?? savedCloud,
          () => void syncActions.runCloudSync(),
          {
            getAccessToken: () => get().cloudSession?.accessToken ?? savedCloud.accessToken,
            onSessionUpdated: (next) => {
              set({ cloudSession: next });
              void offlineVaultCache.saveCloudSession(next);
            }
          }
        );
        return;
      }

      if (savedWebDav) {
        set({ webdavSession: savedWebDav, activeSyncTab: 'webdav', connectionMode: 'webdav' });
        await syncActions.runWebDavSync();
        return;
      }

      if (savedS3) {
        set({ s3Session: savedS3, activeSyncTab: 's3', connectionMode: 's3' });
        await syncActions.runS3Sync();
        return;
      }

      const token = get().token;
      const lanBase = get().lanServerUrl;
      if (Boolean(lanBase) || !isNativeMobileRuntime()) {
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
              if (flushed > 0) get().showBanner({ message: `已自动同步 ${flushed} 条离线修改` });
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
      const deskId = get().activeDeskId ?? seed.desk.id;
      set({
        connectionMode: 'demo',
        desks: [seed.desk],
        folios: seed.folios,
        placements: seed.placements,
        threads: seed.threads,
        leaves: seed.leaves,
        sources: [],
        annotations: [],
        blobs: [],
        activeDeskId: deskId,
        deskTrailIds: [deskId],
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
          sources: Array.isArray(data.sources) ? data.sources.map(normalizeMobileSource) : [],
          annotations: data.annotations ?? [],
          blobs: data.blobs ?? [],
          yjsByLeaf: cachedMeta.yjsByLeaf,
          lastPulledSeq: cachedMeta.lastPulledSeq,
          syncTargetKey: `lan|${get().lanServerUrl || 'same-origin'}`,
          updatedAt: Date.now()
        };
        applyVaultRecord(rec);
        await offlineVaultCache.saveVault(rec);
        set({ connectionMode: 'lan', syncStatus: 'synced', lastSyncedAt: Date.now() });
      } catch {
        if (get().desks.length > 0) set({ connectionMode: 'offline', syncStatus: 'offline' });
      }
    },

    setActiveDesk: (deskId) =>
      set({ activeDeskId: deskId, deskTrailIds: [deskId], walletOpen: false, asideDrawerPlacementId: null }),
    enterSubDesk: (deskId) =>
      set((s) => {
        const base = s.deskTrailIds.length > 0 ? s.deskTrailIds : s.activeDeskId ? [s.activeDeskId] : [];
        const idx = base.indexOf(deskId);
        const nextTrail = idx >= 0 ? base.slice(0, idx + 1) : [...base, deskId];
        return { activeDeskId: deskId, deskTrailIds: nextTrail, asideDrawerPlacementId: null };
      }),
    navigateBreadcrumbDesk: (deskId) =>
      set((s) => {
        const idx = s.deskTrailIds.indexOf(deskId);
        return {
          activeDeskId: deskId,
          deskTrailIds: idx >= 0 ? s.deskTrailIds.slice(0, idx + 1) : [deskId],
          asideDrawerPlacementId: null
        };
      }),
    setViewDepth: (depth) => set({ viewDepth: depth, asideDrawerPlacementId: null }),
    setWalletOpen: (open) => set({ walletOpen: open }),
    setJournalOpen: (open) => set({ journalOpen: open, walletOpen: false }),
    setSyncSettingsOpen: (open, tab) =>
      set((s) => ({ syncSettingsOpen: open, ...(tab ? { activeSyncTab: tab } : { activeSyncTab: s.activeSyncTab }) })),
    setActiveSyncTab: (tab) => set({ activeSyncTab: tab }),
    setReadingLeafId: (leafId) => set({ readingLeafId: leafId, ...(leafId === null ? { readingSourceTarget: null } : {}) }),
    openSourceReader: (sourceId, page = null) => set({ readingSourceTarget: { sourceId, page }, readingLeafId: null }),
    closeDocumentReader: () => set({ readingLeafId: null, readingSourceTarget: null }),
    setLightboxImage: (img) => set({ lightboxImage: img }),
    openCapture: (attachToPlacementId = null, initialMarkdown = '') =>
      set({ captureOpen: true, captureAttachPlacementId: attachToPlacementId, captureInitialMarkdown: initialMarkdown }),
    closeCapture: () => set({ captureOpen: false, captureAttachPlacementId: null, captureInitialMarkdown: '' }),
    setEditingLeafId: (leafId) => set({ editingLeafId: leafId }),
    setHistoryLeafId: (leafId) => set({ historyLeafId: leafId }),
    setAsideDrawerPlacementId: (placementId) => set({ asideDrawerPlacementId: placementId }),
    setRefilePlacementId: (placementId) => set({ refilePlacementId: placementId }),
    setSearchOpen: (open) => set((s) => ({ searchOpen: open, initialSearchTag: open ? s.initialSearchTag : null })),
    openSearchWithTag: (tag) => set({ searchOpen: true, initialSearchTag: tag }),
    jumpToPlacement: (placementId) => {
      const p = get().placements.find((x) => x.id === placementId);
      set({
        ...(p ? { activeDeskId: p.deskId } : {}),
        viewDepth: 'stream',
        walletOpen: false,
        searchOpen: false,
        initialSearchTag: null,
        focusPlacementId: placementId
      });
      setTimeout(() => {
        if (typeof document !== 'undefined') {
          document.querySelector(`[data-mobile-placement="${placementId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 120);
      setTimeout(() => {
        if (get().focusPlacementId === placementId) set({ focusPlacementId: null });
      }, 1800);
    },
    clearBanner: () => {
      if (bannerTimer !== null) clearTimeout(bannerTimer);
      bannerTimer = null;
      set({ banner: null });
    },
    showBanner: (b) => {
      if (bannerTimer !== null) clearTimeout(bannerTimer);
      const id = Date.now();
      set({ banner: { ...b, id } });
      bannerTimer = setTimeout(() => {
        if (get().banner?.id === id) set({ banner: null });
      }, b.onUndo ? 5600 : 3600);
    },
    setTheme: (pref) => {
      try { localStorage.setItem(THEME_STORAGE_KEY, pref); } catch {}
      applyMobileTheme(pref);
      set({ theme: pref });
    },

    ...syncActions,
    ...cardActions
  };
});

/**
 * Modular Sync, WebDAV, LAN Direct Bridge, Pairing Bundle, and Offline Blob Cache actions
 * for `@cure/mobile` with monotonic session generation guards and strict `(serverOrigin, vaultId)` isolation.
 */

import {
  MobileCloudSyncClient,
  buildMobileE2eeConfig,
  buildMobileSyncTargetKey,
  collectVaultReferencedBlobs,
  createEmptyCachedVault
} from '../sync/cloudSyncEngine';
import {
  offlineVaultCache,
  type CachedVaultRecord,
  type CloudSyncSession,
  type WebDavSyncSession
} from '../sync/offlineVaultCache';
import { parseMobilePairingInput } from '../sync/pairingCodec';
import {
  diagnoseMobileWebDavEndpoint,
  isNativeMobileRuntime,
  mobileFetch,
  mobileWebDavTransport,
  normalizeHttpBaseUrl,
  resolveLanEndpointUrl
} from '../utils/mobileHttp';
import {
  LAN_URL_STORAGE_KEY,
  TOKEN_STORAGE_KEY,
  buildMobileWebDavTargetKey,
  buildVaultRecord,
  flushLanOutboxQueue,
  getMobileWebDavSyncRunner,
  getOrCreateDeviceId,
  type MobileCachedSyncMeta,
  type MobileState
} from './mobileTransport';

export interface MobileSyncActionContext {
  get: () => MobileState;
  set: (
    partial: Partial<MobileState> | ((state: MobileState) => Partial<MobileState>)
  ) => void;
  cloudClient: MobileCloudSyncClient;
  getCachedMeta: () => MobileCachedSyncMeta;
  applyVaultRecord: (rec: CachedVaultRecord) => void;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  connectLanLiveUpdates: (lanUrl: string, token: string) => void;
  disconnectLanLiveUpdates: () => void;
}

export function createMobileSyncActions(
  ctx: MobileSyncActionContext
): Pick<
  MobileState,
  | 'pairWithToken'
  | 'testLanBridge'
  | 'connectLanBridge'
  | 'disconnectLanBridge'
  | 'testCloudServer'
  | 'connectCloudSync'
  | 'disconnectCloudSync'
  | 'testWebDavServer'
  | 'connectWebDavSync'
  | 'disconnectWebDavSync'
  | 'applyPairingCode'
  | 'ensureBlobCachedOffline'
  | 'cacheAllVaultBlobsOffline'
  | 'refreshOfflineBlobStats'
  | 'syncNow'
> & {
  runCloudSync: () => Promise<void>;
  runWebDavSync: () => Promise<void>;
} {
  const {
    get,
    set,
    cloudClient,
    getCachedMeta,
    applyVaultRecord,
    apiFetch,
    connectLanLiveUpdates,
    disconnectLanLiveUpdates
  } = ctx;

  let syncInFlight = false;
  let sessionGen = 0;

  const refreshOfflineBlobStats = async (): Promise<void> => {
    const stats = await offlineVaultCache.getBlobStats();
    set({ offlineBlobStats: stats });
  };

  const ensureBlobCachedOffline = async (
    blobId: string,
    meta?: { mime?: string; filename?: string }
  ): Promise<{ bytes: Uint8Array; mime: string } | null> => {
    const normalizedId = blobId.trim().toLowerCase();
    if (!normalizedId) return null;

    const existing = await offlineVaultCache.getBlob(normalizedId);
    if (existing) {
      return { bytes: existing.bytes, mime: existing.mime };
    }

    const genAtStart = sessionGen;
    const cloud = get().cloudSession;
    if (cloud) {
      const downloaded = await cloudClient.downloadBlobVerified(cloud, normalizedId, (next) => {
        if (sessionGen === genAtStart) {
          set({ cloudSession: next });
          void offlineVaultCache.saveCloudSession(next);
        }
      });
      if (sessionGen !== genAtStart) return null;
      const saved = await offlineVaultCache.saveBlob({
        blobId: normalizedId,
        bytes: downloaded.bytes,
        mime: meta?.mime || downloaded.mime,
        filename: meta?.filename
      });
      await refreshOfflineBlobStats();
      return { bytes: saved.bytes, mime: saved.mime };
    }

    const webdav = get().webdavSession;
    const runner = getMobileWebDavSyncRunner();
    if (webdav && runner?.downloadBlob) {
      const downloaded = await runner.downloadBlob({
        session: webdav,
        blobId: normalizedId,
        transport: mobileWebDavTransport
      });
      if (sessionGen !== genAtStart) return null;
      const saved = await offlineVaultCache.saveBlob({
        blobId: normalizedId,
        bytes: downloaded.bytes,
        mime: meta?.mime || downloaded.mime,
        filename: meta?.filename
      });
      await refreshOfflineBlobStats();
      return { bytes: saved.bytes, mime: saved.mime };
    }

    const tok = get().token;
    const lanUrl = get().lanServerUrl;
    if (tok || get().connectionMode === 'lan') {
      const endpoint = resolveLanEndpointUrl(
        lanUrl,
        `/api/mobile/blobs/${encodeURIComponent(normalizedId)}${
          tok ? `?token=${encodeURIComponent(tok)}` : ''
        }`
      );
      const res = await mobileFetch(endpoint, {
        method: 'GET',
        headers: tok ? { Authorization: `Bearer ${tok}` } : {}
      });
      if (!res.ok) {
        throw new Error(`附件尚未下载到电脑或拉取失败 (HTTP ${res.status})`);
      }
      if (sessionGen !== genAtStart) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const mime = meta?.mime || res.headers.get('content-type') || 'application/octet-stream';
      const saved = await offlineVaultCache.saveBlob({
        blobId: normalizedId,
        bytes,
        mime,
        filename: meta?.filename
      });
      await refreshOfflineBlobStats();
      return { bytes: saved.bytes, mime: saved.mime };
    }

    return null;
  };

  const cacheAllVaultBlobsOffline = async (): Promise<{ cached: number; failed: number }> => {
    const genAtStart = sessionGen;
    const needed = collectVaultReferencedBlobs(get());
    let cached = 0;
    let failed = 0;
    for (const [blobId, info] of needed) {
      if (sessionGen !== genAtStart) break;
      try {
        const res = await ensureBlobCachedOffline(blobId, info);
        if (res) cached += 1;
        else failed += 1;
      } catch {
        failed += 1;
      }
    }
    await refreshOfflineBlobStats();
    return { cached, failed };
  };

  const runCloudSync = async (): Promise<void> => {
    const session = get().cloudSession;
    if (!session || syncInFlight) return;
    syncInFlight = true;
    const myGen = sessionGen;
    set({ syncStatus: 'syncing', syncError: null });
    let activeSession = session;
    const onSessionUpdated = (next: CloudSyncSession) => {
      if (sessionGen !== myGen) return;
      activeSession = next;
      set({ cloudSession: next });
      void offlineVaultCache.saveCloudSession(next);
    };
    try {
      const outbox = await offlineVaultCache.loadCloudOutbox();
      if (outbox.length > 0) {
        const res = await cloudClient.pushOps(activeSession, outbox, onSessionUpdated);
        if (sessionGen !== myGen) return;
        activeSession = res.session;
        await offlineVaultCache.saveCloudOutbox([]);
        set({ pendingOutboxCount: 0 });
      }
      const curVault = buildVaultRecord(get(), getCachedMeta());
      const pulled = await cloudClient.pullAllIncremental(activeSession, curVault, onSessionUpdated);
      if (sessionGen !== myGen) return;
      activeSession = pulled.session;
      applyVaultRecord(pulled.vault);
      await offlineVaultCache.saveVault(pulled.vault);

      // Verify & cache referenced attachments so `'synced'` honestly reflects attachment integrity
      const blobRes = await cacheAllVaultBlobsOffline();
      if (sessionGen !== myGen) return;

      if (blobRes.failed > 0) {
        set({
          connectionMode: 'cloud',
          syncStatus: 'warning',
          syncError: `文稿已同步，但有 ${blobRes.failed} 个附件下载或 SHA-256 校验未完成，请点击重试`,
          lastSyncedAt: Date.now()
        });
      } else {
        set({
          connectionMode: 'cloud',
          syncStatus: 'synced',
          syncError: null,
          lastSyncedAt: Date.now()
        });
      }
    } catch (err) {
      if (sessionGen !== myGen) return;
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

  const runWebDavSync = async (): Promise<void> => {
    const session = get().webdavSession;
    if (!session || syncInFlight) return;
    const runner = getMobileWebDavSyncRunner();
    if (!runner) {
      const diag = await diagnoseMobileWebDavEndpoint(session, mobileWebDavTransport);
      set({
        connectionMode: diag.ok ? 'webdav' : get().connectionMode,
        syncStatus: diag.ok ? 'synced' : 'error',
        syncError: diag.ok ? null : diag.humanMessage,
        ...(diag.ok ? { lastSyncedAt: Date.now() } : {})
      });
      return;
    }

    syncInFlight = true;
    const myGen = sessionGen;
    set({ syncStatus: 'syncing', syncError: null });
    try {
      const outbox = await offlineVaultCache.loadWebDavOutbox();
      const curVault = buildVaultRecord(get(), getCachedMeta());
      const res = await runner.sync({
        session,
        outbox,
        currentVault: curVault,
        transport: mobileWebDavTransport
      });
      if (sessionGen !== myGen) return;
      await offlineVaultCache.saveWebDavOutbox([]);
      const nextSession: WebDavSyncSession = {
        ...session,
        ...(res.nextCursor !== undefined ? { cursor: res.nextCursor } : {})
      };
      await offlineVaultCache.saveWebDavSession(nextSession);
      applyVaultRecord(res.vault);
      await offlineVaultCache.saveVault(res.vault);
      const failed = res.failedBlobs ?? 0;
      set({
        webdavSession: nextSession,
        connectionMode: 'webdav',
        pendingOutboxCount: 0,
        syncStatus: failed > 0 ? 'warning' : 'synced',
        syncError:
          failed > 0 ? `文稿已同步，但有 ${failed} 个附件校验未通过，请重试` : null,
        lastSyncedAt: Date.now()
      });
    } catch (err) {
      if (sessionGen !== myGen) return;
      set({
        syncStatus: 'error',
        syncError: err instanceof Error ? err.message : 'WebDAV 同步失败'
      });
    } finally {
      syncInFlight = false;
    }
  };

  return {
    runCloudSync,
    runWebDavSync,
    refreshOfflineBlobStats,
    ensureBlobCachedOffline,
    cacheAllVaultBlobsOffline,

    testLanBridge: async (serverUrl, token) => {
      const base = normalizeHttpBaseUrl(serverUrl);
      if (base && !/^https?:\/\//i.test(base)) {
        return { ok: false, latencyMs: 0, error: '电脑局域网地址需以 http:// 开头' };
      }
      if (!base && isNativeMobileRuntime()) {
        return { ok: false, latencyMs: 0, error: '请填写电脑局域网地址（例如 http://192.168.1.5:47821）' };
      }
      const start = Date.now();
      try {
        const cleanTok = (token ?? get().token).trim();
        const url = resolveLanEndpointUrl(
          base,
          `/api/mobile/ping${cleanTok ? `?token=${encodeURIComponent(cleanTok)}` : ''}`
        );
        const res = await mobileFetch(url, { method: 'GET' });
        const latencyMs = Math.max(1, Date.now() - start);
        if (!res.ok) return { ok: false, latencyMs, error: `HTTP ${res.status}` };
        const data = (await res.json()) as {
          ok?: boolean;
          service?: string;
          authenticated?: boolean;
        };
        if (!data.ok || data.service !== 'cure-mobile-bridge') {
          return { ok: false, latencyMs, error: '该地址不是 Cure 桌面局域网桥接服务' };
        }
        return { ok: true, latencyMs, authenticated: Boolean(data.authenticated) };
      } catch {
        return {
          ok: false,
          latencyMs: Math.max(1, Date.now() - start),
          error: '无法连上电脑，请确认手机与电脑处于同一 Wi-Fi'
        };
      }
    },

    pairWithToken: async (nextToken, lanUrlOverride) => {
      const cleaned = nextToken.trim();
      if (!cleaned) return false;
      const base = normalizeHttpBaseUrl(lanUrlOverride ?? get().lanServerUrl);
      try {
        const res = await mobileFetch(resolveLanEndpointUrl(base, '/api/mobile/pair'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: cleaned })
        });
        if (!res.ok) return false;
        try {
          localStorage.setItem(TOKEN_STORAGE_KEY, cleaned);
          if (base) localStorage.setItem(LAN_URL_STORAGE_KEY, base);
        } catch {
          // ignore storage quota errors
        }
        await offlineVaultCache.saveLanSession({ serverUrl: base, token: cleaned });
        set({
          token: cleaned,
          lanServerUrl: base,
          connectionMode: 'lan',
          syncStatus: 'synced',
          syncError: null
        });
        await get().refreshSnapshot();
        connectLanLiveUpdates(base, cleaned);
        return true;
      } catch {
        return false;
      }
    },

    connectLanBridge: async ({ serverUrl, token }) => {
      const base = normalizeHttpBaseUrl(serverUrl);
      const cleanToken = token.trim();
      if (!base && isNativeMobileRuntime()) {
        return { ok: false, error: '请填写电脑局域网地址（如 http://192.168.x.x:47821）' };
      }
      if (!cleanToken) {
        return { ok: false, error: '请填写桌面端配对码' };
      }
      sessionGen += 1;
      cloudClient.disconnectStream();
      const ok = await get().pairWithToken(cleanToken, base);
      if (!ok) {
        return { ok: false, error: '无法连接电脑或配对码已过期，请从桌面端重新复制配置码' };
      }
      set({ syncSettingsOpen: false, walletOpen: false });
      get().showBanner({ message: '已局域网直连 Cure 桌面端' });
      return { ok: true };
    },

    disconnectLanBridge: async () => {
      sessionGen += 1;
      disconnectLanLiveUpdates();
      try {
        localStorage.removeItem(TOKEN_STORAGE_KEY);
        localStorage.removeItem(LAN_URL_STORAGE_KEY);
      } catch {
        // ignore
      }
      await offlineVaultCache.clearLanSession();
      await offlineVaultCache.saveLanOutbox([]);
      set({
        token: '',
        lanServerUrl: '',
        pendingOutboxCount: 0,
        connectionMode: get().desks.length > 0 ? 'offline' : 'demo',
        syncStatus: 'idle',
        syncError: null
      });
    },

    testCloudServer: (serverUrl) => cloudClient.testConnection(serverUrl),

    connectCloudSync: async ({ mode, serverUrl, username, password, e2ee }) => {
      try {
        sessionGen += 1;
        const deviceId = getOrCreateDeviceId();
        const session = await cloudClient.authenticate({
          mode,
          serverUrl,
          username,
          password,
          deviceId,
          deviceName: 'Cure 手机端',
          e2ee
        });
        if (getCachedMeta().syncTargetKey !== session.syncTargetKey) {
          await offlineVaultCache.saveCloudOutbox([]);
          await offlineVaultCache.saveWebDavOutbox([]);
          const empty = createEmptyCachedVault(session.syncTargetKey);
          applyVaultRecord(empty);
          await offlineVaultCache.saveVault(empty);
        }
        await offlineVaultCache.clearWebDavSession();
        await offlineVaultCache.saveCloudSession(session);
        disconnectLanLiveUpdates();
        set({
          cloudSession: session,
          webdavSession: null,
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
      sessionGen += 1;
      cloudClient.disconnectStream();
      await offlineVaultCache.clearCloudSession();
      await offlineVaultCache.saveCloudOutbox([]);
      set({ cloudSession: null, pendingOutboxCount: 0, syncStatus: 'idle', syncError: null });
      await get().bootstrap();
    },

    testWebDavServer: async (params) => {
      const res = await diagnoseMobileWebDavEndpoint(params, mobileWebDavTransport);
      return { ok: res.ok, latencyMs: res.latencyMs, humanMessage: res.humanMessage };
    },

    connectWebDavSync: async ({ serverUrl, username, password, remotePath, e2ee }) => {
      try {
        const diag = await diagnoseMobileWebDavEndpoint(
          { serverUrl, username, password, remotePath },
          mobileWebDavTransport
        );
        if (!diag.ok) {
          return { ok: false, error: diag.humanMessage };
        }
        sessionGen += 1;
        cloudClient.disconnectStream();
        disconnectLanLiveUpdates();

        const e2eeConfig = await buildMobileE2eeConfig(e2ee);
        const normPath = `/${remotePath.trim().replace(/^\/+/, '').replace(/\/+$/, '') || 'CureSync'}`;
        const syncTargetKey = buildMobileWebDavTargetKey(serverUrl, normPath, username);

        if (getCachedMeta().syncTargetKey && getCachedMeta().syncTargetKey !== syncTargetKey) {
          await offlineVaultCache.saveCloudOutbox([]);
          await offlineVaultCache.saveWebDavOutbox([]);
          const empty = createEmptyCachedVault(syncTargetKey);
          applyVaultRecord(empty);
          await offlineVaultCache.saveVault(empty);
        }

        const webdavSession: WebDavSyncSession = {
          serverUrl: normalizeHttpBaseUrl(serverUrl),
          username: username.trim(),
          password,
          remotePath: normPath,
          deviceId: getOrCreateDeviceId(),
          syncTargetKey,
          ...(e2eeConfig ? { e2ee: e2eeConfig } : {})
        };
        await offlineVaultCache.clearCloudSession();
        await offlineVaultCache.saveWebDavSession(webdavSession);
        set({
          cloudSession: null,
          webdavSession,
          connectionMode: 'webdav',
          syncStatus: 'synced',
          syncError: null,
          syncSettingsOpen: false,
          walletOpen: false,
          lastSyncedAt: Date.now()
        });
        await runWebDavSync();
        get().showBanner({ message: `已连接 WebDAV · ${webdavSession.remotePath}` });
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'WebDAV 配置失败'
        };
      }
    },

    disconnectWebDavSync: async () => {
      sessionGen += 1;
      await offlineVaultCache.clearWebDavSession();
      await offlineVaultCache.saveWebDavOutbox([]);
      set({
        webdavSession: null,
        pendingOutboxCount: 0,
        syncStatus: 'idle',
        syncError: null,
        connectionMode: get().desks.length > 0 ? 'offline' : 'demo'
      });
    },

    applyPairingCode: async (rawInput) => {
      const parsed = parseMobilePairingInput(rawInput);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      set({ pendingSyncPrefill: parsed });

      if (parsed.profile === 'lan-bridge') {
        set({ activeSyncTab: 'lan' });
        const res = await get().connectLanBridge({
          serverUrl: parsed.serverUrl,
          token: parsed.token
        });
        return res.ok
          ? { ok: true, connected: true, tab: 'lan', prefill: parsed }
          : { ok: false, tab: 'lan', prefill: parsed, error: res.error };
      }

      if (parsed.profile === 'webdav') {
        set({ activeSyncTab: 'webdav' });
        if (parsed.username && parsed.password) {
          const res = await get().connectWebDavSync({
            serverUrl: parsed.serverUrl,
            username: parsed.username,
            password: parsed.password,
            remotePath: parsed.remotePath,
            e2ee: parsed.e2ee
          });
          return res.ok
            ? { ok: true, connected: true, tab: 'webdav', prefill: parsed }
            : { ok: false, tab: 'webdav', prefill: parsed, error: res.error };
        }
        return { ok: true, connected: false, tab: 'webdav', prefill: parsed };
      }

      set({ activeSyncTab: 'cloud' });
      if (parsed.accessToken && parsed.refreshToken && parsed.vaultId && parsed.username) {
        sessionGen += 1;
        const e2eeConfig = await buildMobileE2eeConfig(parsed.e2ee);
        const syncTargetKey = buildMobileSyncTargetKey(
          parsed.serverUrl,
          parsed.vaultId,
          parsed.username
        );
        if (getCachedMeta().syncTargetKey !== syncTargetKey) {
          await offlineVaultCache.saveCloudOutbox([]);
          const empty = createEmptyCachedVault(syncTargetKey);
          applyVaultRecord(empty);
          await offlineVaultCache.saveVault(empty);
        }
        const session: CloudSyncSession = {
          serverUrl: parsed.serverUrl,
          username: parsed.username,
          userId: parsed.username,
          vaultId: parsed.vaultId,
          deviceId: getOrCreateDeviceId(),
          accessToken: parsed.accessToken,
          refreshToken: parsed.refreshToken,
          syncTargetKey,
          ...(e2eeConfig ? { e2ee: e2eeConfig } : {})
        };
        await offlineVaultCache.clearWebDavSession();
        await offlineVaultCache.saveCloudSession(session);
        set({
          cloudSession: session,
          webdavSession: null,
          connectionMode: 'cloud',
          syncSettingsOpen: false,
          walletOpen: false
        });
        await runCloudSync();
        cloudClient.connectStream(get().cloudSession ?? session, () => void runCloudSync());
        get().showBanner({ message: `已通过配置码连接同步服 · ${session.username}` });
        return { ok: true, connected: true, tab: 'cloud', prefill: parsed };
      }

      if (parsed.username && parsed.password) {
        const res = await get().connectCloudSync({
          mode: 'login',
          serverUrl: parsed.serverUrl,
          username: parsed.username,
          password: parsed.password,
          e2ee: parsed.e2ee
        });
        return res.ok
          ? { ok: true, connected: true, tab: 'cloud', prefill: parsed }
          : { ok: false, tab: 'cloud', prefill: parsed, error: res.error };
      }

      return { ok: true, connected: false, tab: 'cloud', prefill: parsed };
    },

    syncNow: async () => {
      if (get().cloudSession) {
        await runCloudSync();
        return;
      }
      if (get().webdavSession) {
        await runWebDavSync();
        return;
      }
      if (get().token) {
        try {
          const { flushed, remaining } = await flushLanOutboxQueue(apiFetch);
          set({ pendingOutboxCount: remaining });
          await get().refreshSnapshot();
          if (get().connectionMode === 'offline') {
            set({ connectionMode: 'lan', syncStatus: 'synced' });
            connectLanLiveUpdates(get().lanServerUrl, get().token);
          }
          if (flushed > 0) {
            get().showBanner({ message: `已同步 ${flushed} 条离线修改` });
          }
        } catch {
          set({ syncStatus: 'offline' });
        }
      }
    }
  };
}

/**
 * Modular Cloud, WebDAV, S3 Direct & Offline Blob Cache actions for `@cure/mobile`
 * with monotonic session generation guards and strict `(serverOrigin, vaultId)` isolation.
 */

import {
  MobileCloudSyncClient,
  buildMobileE2eeConfig,
  collectVaultReferencedBlobs,
  createEmptyCachedVault
} from '../sync/cloudSyncEngine';
import { diagnoseMobileS3Endpoint } from '../sync/mobileS3Runner';
import {
  offlineVaultCache,
  type CachedVaultRecord,
  type CloudSyncSession,
  type S3SyncSession,
  type WebDavSyncSession
} from '../sync/offlineVaultCache';
import {
  diagnoseMobileWebDavEndpoint,
  mobileFetch,
  mobileWebDavTransport,
  normalizeHttpBaseUrl,
  resolveLanEndpointUrl
} from '../utils/mobileHttp';
import { createMobileLanAndPairingActions } from './mobileLanAndPairingActions';
import { createMobileSyncSecurityActions } from './mobileSyncSecurityActions';
import {
  buildMobileS3TargetKey,
  buildMobileWebDavTargetKey,
  buildVaultRecord,
  flushLanOutboxQueue,
  getMobileS3SyncRunner,
  getMobileWebDavSyncRunner,
  getOrCreateDeviceId,
  type MobileCachedSyncMeta,
  type MobileState
} from './mobileTransport';

export interface MobileSyncActionContext {
  get: () => MobileState;
  set: (partial: Partial<MobileState> | ((state: MobileState) => Partial<MobileState>)) => void;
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
  | 'changeCloudPassword'
  | 'rotateActiveE2eePassphrase'
  | 'getSyncDiagnostics'
  | 'disconnectCloudSync'
  | 'testWebDavServer'
  | 'connectWebDavSync'
  | 'disconnectWebDavSync'
  | 'testS3Server'
  | 'connectS3Sync'
  | 'disconnectS3Sync'
  | 'applyPairingCode'
  | 'ensureBlobCachedOffline'
  | 'cacheAllVaultBlobsOffline'
  | 'refreshOfflineBlobStats'
  | 'syncNow'
> & {
  runCloudSync: () => Promise<void>;
  runWebDavSync: () => Promise<void>;
  runS3Sync: () => Promise<void>;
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
  let resyncRequested = false;
  let sessionGen = 0;
  const bumpSessionGen = () => {
    sessionGen += 1;
    resyncRequested = false;
  };

  const scheduleFollowupIfQueued = (myGen: number): void => {
    if (resyncRequested && sessionGen === myGen) {
      resyncRequested = false;
      queueMicrotask(() => {
        if (sessionGen === myGen) void get().syncNow();
      });
    }
  };

  const resetForTargetKeyIfChanged = async (syncTargetKey: string): Promise<void> => {
    const curKey = getCachedMeta().syncTargetKey;
    if (curKey && curKey !== syncTargetKey) {
      await Promise.all([
        offlineVaultCache.saveCloudOutbox([]),
        offlineVaultCache.saveWebDavOutbox([]),
        offlineVaultCache.saveS3Outbox([])
      ]);
      const empty = createEmptyCachedVault(syncTargetKey);
      applyVaultRecord(empty);
      await offlineVaultCache.saveVault(empty);
    }
  };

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
    if (existing) return { bytes: existing.bytes, mime: existing.mime };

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
        filename: meta?.filename,
        uploadedTargetKey: cloud.syncTargetKey
      });
      await refreshOfflineBlobStats();
      return { bytes: saved.bytes, mime: saved.mime };
    }

    const webdav = get().webdavSession;
    const webdavRunner = getMobileWebDavSyncRunner();
    if (webdav && webdavRunner?.downloadBlob) {
      const downloaded = await webdavRunner.downloadBlob({
        session: webdav,
        blobId: normalizedId,
        transport: mobileWebDavTransport
      });
      if (sessionGen !== genAtStart) return null;
      const saved = await offlineVaultCache.saveBlob({
        blobId: normalizedId,
        bytes: downloaded.bytes,
        mime: meta?.mime || downloaded.mime,
        filename: meta?.filename,
        uploadedTargetKey: webdav.syncTargetKey
      });
      await refreshOfflineBlobStats();
      return { bytes: saved.bytes, mime: saved.mime };
    }

    const s3 = get().s3Session;
    const s3Runner = getMobileS3SyncRunner();
    if (s3 && s3Runner?.downloadBlob) {
      const downloaded = await s3Runner.downloadBlob({
        session: s3,
        blobId: normalizedId,
        transport: mobileWebDavTransport
      });
      if (sessionGen !== genAtStart) return null;
      const saved = await offlineVaultCache.saveBlob({
        blobId: normalizedId,
        bytes: downloaded.bytes,
        mime: meta?.mime || downloaded.mime,
        filename: meta?.filename,
        uploadedTargetKey: s3.syncTargetKey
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
      if (!res.ok) throw new Error(`附件尚未下载到电脑或拉取失败 (HTTP ${res.status})`);
      if (sessionGen !== genAtStart) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const mime = meta?.mime || res.headers.get('content-type') || 'application/octet-stream';
      const saved = await offlineVaultCache.saveBlob({
        blobId: normalizedId,
        bytes,
        mime,
        filename: meta?.filename,
        uploadedTargetKey: 'lan-bridge'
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
        if (await offlineVaultCache.hasBlob(blobId)) {
          cached += 1;
          continue;
        }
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

  const pushUnuploadedCloudBlobs = async (
    initialSession: CloudSyncSession,
    myGen: number,
    onSessionUpdated: (next: CloudSyncSession) => void
  ): Promise<{ session: CloudSyncSession; failedUploads: number }> => {
    let active = initialSession;
    let failedUploads = 0;
    const referenced = collectVaultReferencedBlobs(get());
    const pendingMetas = await offlineVaultCache.listUnuploadedBlobMetas(active.syncTargetKey);
    for (const meta of pendingMetas) {
      if (sessionGen !== myGen) break;
      if (!referenced.has(meta.blobId) || !/^[0-9a-f]{64}$/i.test(meta.blobId)) continue;
      try {
        const rec = await offlineVaultCache.getBlob(meta.blobId);
        if (!rec) continue;
        const up = await cloudClient.uploadBlob(active, rec.bytes, rec.mime, onSessionUpdated);
        active = up.session;
        await offlineVaultCache.markBlobUploaded(rec.blobId, active.syncTargetKey);
      } catch {
        failedUploads += 1;
      }
    }
    return { session: active, failedUploads };
  };

  const runCloudSync = async (): Promise<void> => {
    const session = get().cloudSession;
    if (!session) return;
    if (syncInFlight) {
      resyncRequested = true;
      return;
    }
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
      const preUpload = await pushUnuploadedCloudBlobs(activeSession, myGen, onSessionUpdated);
      if (sessionGen !== myGen) return;
      activeSession = preUpload.session;

      const outbox = await offlineVaultCache.loadCloudOutbox();
      let remainingOutboxCount = outbox.length;
      if (outbox.length > 0) {
        const pushedIds = new Set(outbox.map((o) => o.clientOpId));
        const res = await cloudClient.pushOps(activeSession, outbox, onSessionUpdated);
        if (sessionGen !== myGen) return;
        activeSession = res.session;
        const remaining = await offlineVaultCache.consumeCloudOutbox(pushedIds);
        remainingOutboxCount = remaining.length;
        if (remainingOutboxCount > 0) resyncRequested = true;
        set({ pendingOutboxCount: remainingOutboxCount });
      }
      const curVault = buildVaultRecord(get(), getCachedMeta());
      const pulled = await cloudClient.pullAllIncremental(activeSession, curVault, onSessionUpdated);
      if (sessionGen !== myGen) return;
      activeSession = pulled.session;
      // Re-apply any unpushed local ops that arrived mid-flight so UI never momentarily regresses
      const postOutbox = await offlineVaultCache.loadCloudOutbox();
      const mergedVault =
        postOutbox.length > 0
          ? cloudClient.reapplyLocalOutbox(pulled.vault, postOutbox)
          : pulled.vault;
      applyVaultRecord(mergedVault);
      await offlineVaultCache.saveVault(mergedVault);
      set({ pendingOutboxCount: postOutbox.length });

      const blobRes = await cacheAllVaultBlobsOffline();
      if (sessionGen !== myGen) return;
      const totalFailed = preUpload.failedUploads + blobRes.failed;

      set({
        connectionMode: 'cloud',
        syncStatus: totalFailed > 0 ? 'warning' : 'synced',
        syncError:
          totalFailed > 0
            ? `文稿已同步，但有 ${totalFailed} 个附件传输或校验未完成，请点击重试`
            : null,
        lastSyncedAt: Date.now()
      });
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
      scheduleFollowupIfQueued(myGen);
    }
  };

  const runWebDavSync = async (): Promise<void> => {
    const session = get().webdavSession;
    if (!session) return;
    if (syncInFlight) {
      resyncRequested = true;
      return;
    }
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
      const pushedIds = new Set(outbox.map((o) => o.clientOpId));
      const curVault = buildVaultRecord(get(), getCachedMeta());
      const res = await runner.sync({
        session,
        outbox,
        currentVault: curVault,
        transport: mobileWebDavTransport
      });
      if (sessionGen !== myGen) return;
      const remaining = await offlineVaultCache.consumeWebDavOutbox(pushedIds);
      if (remaining.length > 0) resyncRequested = true;
      const mergedVault =
        remaining.length > 0 ? cloudClient.reapplyLocalOutbox(res.vault, remaining) : res.vault;
      const nextSession: WebDavSyncSession = {
        ...session,
        ...(res.nextCursor !== undefined ? { cursor: res.nextCursor } : {})
      };
      await offlineVaultCache.saveWebDavSession(nextSession);
      applyVaultRecord(mergedVault);
      await offlineVaultCache.saveVault(mergedVault);
      await refreshOfflineBlobStats();
      const failed = res.failedBlobs ?? 0;
      set({
        webdavSession: nextSession,
        connectionMode: 'webdav',
        pendingOutboxCount: remaining.length,
        syncStatus: failed > 0 ? 'warning' : 'synced',
        syncError: failed > 0 ? `文稿已同步，但有 ${failed} 个附件校验未通过，请重试` : null,
        lastSyncedAt: Date.now()
      });
    } catch (err) {
      if (sessionGen !== myGen) return;
      set({ syncStatus: 'error', syncError: err instanceof Error ? err.message : 'WebDAV 同步失败' });
    } finally {
      syncInFlight = false;
      scheduleFollowupIfQueued(myGen);
    }
  };

  const runS3Sync = async (): Promise<void> => {
    const session = get().s3Session;
    if (!session) return;
    if (syncInFlight) {
      resyncRequested = true;
      return;
    }
    const runner = getMobileS3SyncRunner();
    if (!runner) return;

    syncInFlight = true;
    const myGen = sessionGen;
    set({ syncStatus: 'syncing', syncError: null });
    try {
      const outbox = await offlineVaultCache.loadS3Outbox();
      const pushedIds = new Set(outbox.map((o) => o.clientOpId));
      const curVault = buildVaultRecord(get(), getCachedMeta());
      const res = await runner.sync({
        session,
        outbox,
        currentVault: curVault,
        transport: mobileWebDavTransport
      });
      if (sessionGen !== myGen) return;
      const remaining = await offlineVaultCache.consumeS3Outbox(pushedIds);
      if (remaining.length > 0) resyncRequested = true;
      const mergedVault =
        remaining.length > 0 ? cloudClient.reapplyLocalOutbox(res.vault, remaining) : res.vault;
      const nextSession: S3SyncSession = {
        ...session,
        ...(res.nextCursor !== undefined ? { cursor: res.nextCursor } : {})
      };
      await offlineVaultCache.saveS3Session(nextSession);
      applyVaultRecord(mergedVault);
      await offlineVaultCache.saveVault(mergedVault);
      await refreshOfflineBlobStats();
      const failed = res.failedBlobs ?? 0;
      set({
        s3Session: nextSession,
        connectionMode: 's3',
        pendingOutboxCount: remaining.length,
        syncStatus: failed > 0 ? 'warning' : 'synced',
        syncError: failed > 0 ? `文稿已同步，但有 ${failed} 个 S3 附件传输未完成，请重试` : null,
        lastSyncedAt: Date.now()
      });
    } catch (err) {
      if (sessionGen !== myGen) return;
      set({
        syncStatus: 'error',
        syncError: err instanceof Error ? err.message : 'S3 对象存储同步失败'
      });
    } finally {
      syncInFlight = false;
      scheduleFollowupIfQueued(myGen);
    }
  };

  const lanAndPairing = createMobileLanAndPairingActions({
    get,
    set,
    cloudClient,
    bumpSessionGen,
    resetForTargetKeyIfChanged,
    runCloudSync,
    connectLanLiveUpdates,
    disconnectLanLiveUpdates
  });

  const securityActions = createMobileSyncSecurityActions({
    get,
    set,
    cloudClient,
    getCachedMeta,
    runCloudSync
  });

  return {
    ...lanAndPairing,
    ...securityActions,
    runCloudSync,
    runWebDavSync,
    runS3Sync,
    refreshOfflineBlobStats,
    ensureBlobCachedOffline,
    cacheAllVaultBlobsOffline,

    testCloudServer: (serverUrl) => cloudClient.testConnection(serverUrl),

    connectCloudSync: async ({ mode, serverUrl, username, password, e2ee }) => {
      try {
        bumpSessionGen();
        const deviceId = getOrCreateDeviceId();
        const priorE2ee = get().cloudSession?.e2ee;
        const mergedE2ee = e2ee ? await buildMobileE2eeConfig(e2ee, priorE2ee) : undefined;
        const session = await cloudClient.authenticate({
          mode,
          serverUrl,
          username,
          password,
          deviceId,
          deviceName: 'Cure 手机端',
          e2ee: mergedE2ee
        });
        await resetForTargetKeyIfChanged(session.syncTargetKey);
        await Promise.all([
          offlineVaultCache.clearWebDavSession(),
          offlineVaultCache.clearS3Session(),
          offlineVaultCache.saveCloudSession(session)
        ]);
        disconnectLanLiveUpdates();
        set({
          cloudSession: session,
          webdavSession: null,
          s3Session: null,
          connectionMode: 'cloud',
          syncSettingsOpen: false,
          walletOpen: false,
          pendingOutboxCount: 0
        });
        await runCloudSync();
        cloudClient.connectStream(
          get().cloudSession ?? session,
          () => {
            void runCloudSync();
          },
          {
            getAccessToken: () => get().cloudSession?.accessToken ?? session.accessToken,
            onSessionUpdated: (next) => {
              set({ cloudSession: next });
              void offlineVaultCache.saveCloudSession(next);
            }
          }
        );
        get().showBanner({ message: `已连接同步服务 · ${session.username}` });
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : '登录失败，请检查地址与账号密码'
        };
      }
    },

    disconnectCloudSync: async () => {
      bumpSessionGen();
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
        if (!diag.ok) return { ok: false, error: diag.humanMessage };
        bumpSessionGen();
        cloudClient.disconnectStream();
        disconnectLanLiveUpdates();

        const e2eeConfig = await buildMobileE2eeConfig(e2ee, get().webdavSession?.e2ee);
        const normPath = `/${remotePath.trim().replace(/^\/+/, '').replace(/\/+$/, '') || 'CureSync'}`;
        const syncTargetKey = buildMobileWebDavTargetKey(serverUrl, normPath, username);
        await resetForTargetKeyIfChanged(syncTargetKey);

        const webdavSession: WebDavSyncSession = {
          serverUrl: normalizeHttpBaseUrl(serverUrl),
          username: username.trim(),
          password,
          remotePath: normPath,
          deviceId: getOrCreateDeviceId(),
          syncTargetKey,
          ...(e2eeConfig ? { e2ee: e2eeConfig } : {})
        };
        await Promise.all([
          offlineVaultCache.clearCloudSession(),
          offlineVaultCache.clearS3Session(),
          offlineVaultCache.saveWebDavSession(webdavSession)
        ]);
        set({
          cloudSession: null,
          webdavSession,
          s3Session: null,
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
        return { ok: false, error: err instanceof Error ? err.message : 'WebDAV 配置失败' };
      }
    },

    disconnectWebDavSync: async () => {
      bumpSessionGen();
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

    testS3Server: async (params) => {
      const res = await diagnoseMobileS3Endpoint(params, mobileWebDavTransport);
      return { ok: res.ok, latencyMs: res.latencyMs, humanMessage: res.humanMessage };
    },

    connectS3Sync: async ({
      endpoint,
      region,
      bucket,
      prefix,
      accessKeyId,
      secretAccessKey,
      forcePathStyle,
      e2ee
    }) => {
      try {
        const diag = await diagnoseMobileS3Endpoint(
          { endpoint, region, bucket, prefix, accessKeyId, secretAccessKey, forcePathStyle },
          mobileWebDavTransport
        );
        if (!diag.ok) return { ok: false, error: diag.humanMessage };

        bumpSessionGen();
        cloudClient.disconnectStream();
        disconnectLanLiveUpdates();

        const e2eeConfig = await buildMobileE2eeConfig(e2ee, get().s3Session?.e2ee);
        const cleanPrefix = (prefix ?? '').trim().replace(/^\/+|\/+$/g, '');
        const syncTargetKey = buildMobileS3TargetKey({
          endpoint,
          bucket,
          prefix: cleanPrefix,
          accessKeyId
        });
        await resetForTargetKeyIfChanged(syncTargetKey);

        const s3Session: S3SyncSession = {
          endpoint: normalizeHttpBaseUrl(endpoint),
          region: (region ?? 'auto').trim() || 'auto',
          bucket: bucket.trim(),
          prefix: cleanPrefix,
          accessKeyId: accessKeyId.trim(),
          secretAccessKey: secretAccessKey.trim(),
          ...(forcePathStyle !== undefined ? { forcePathStyle } : {}),
          deviceId: getOrCreateDeviceId(),
          syncTargetKey,
          ...(e2eeConfig ? { e2ee: e2eeConfig } : {})
        };
        await Promise.all([
          offlineVaultCache.clearCloudSession(),
          offlineVaultCache.clearWebDavSession(),
          offlineVaultCache.saveS3Session(s3Session)
        ]);
        set({
          cloudSession: null,
          webdavSession: null,
          s3Session,
          connectionMode: 's3',
          syncStatus: 'synced',
          syncError: null,
          syncSettingsOpen: false,
          walletOpen: false,
          lastSyncedAt: Date.now()
        });
        await runS3Sync();
        get().showBanner({ message: `已连接 S3 · ${s3Session.bucket}` });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'S3 对象存储配置失败' };
      }
    },

    disconnectS3Sync: async () => {
      bumpSessionGen();
      await offlineVaultCache.clearS3Session();
      await offlineVaultCache.saveS3Outbox([]);
      set({
        s3Session: null,
        pendingOutboxCount: 0,
        syncStatus: 'idle',
        syncError: null,
        connectionMode: get().desks.length > 0 ? 'offline' : 'demo'
      });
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
      if (get().s3Session) {
        await runS3Sync();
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
          if (flushed > 0) get().showBanner({ message: `已同步 ${flushed} 条离线修改` });
        } catch {
          set({ syncStatus: 'offline' });
        }
      }
    }
  };
}

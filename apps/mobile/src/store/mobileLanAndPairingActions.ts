/**
 * LAN Direct Bridge & 1-tap `cure-sync://v1/` Pairing Bundle actions extracted from
 * `mobileSyncActions.ts` so every store module stays compact and modular (`<= 600` lines).
 */

import {
  MobileCloudSyncClient,
  buildMobileE2eeConfig,
  buildMobileSyncTargetKey
} from '../sync/cloudSyncEngine';
import { extractJwtSubjectUserId } from '../sync/mobileKeyring';
import { offlineVaultCache, type CloudSyncSession } from '../sync/offlineVaultCache';
import { parseMobilePairingInput } from '../sync/pairingCodec';
import {
  isNativeMobileRuntime,
  mobileFetch,
  normalizeHttpBaseUrl,
  resolveLanEndpointUrl
} from '../utils/mobileHttp';
import {
  LAN_URL_STORAGE_KEY,
  TOKEN_STORAGE_KEY,
  getOrCreateDeviceId,
  type MobileState
} from './mobileTransport';

export interface MobileLanAndPairingContext {
  get: () => MobileState;
  set: (partial: Partial<MobileState> | ((state: MobileState) => Partial<MobileState>)) => void;
  cloudClient: MobileCloudSyncClient;
  bumpSessionGen: () => void;
  resetForTargetKeyIfChanged: (syncTargetKey: string) => Promise<void>;
  runCloudSync: () => Promise<void>;
  connectLanLiveUpdates: (lanUrl: string, token: string) => void;
  disconnectLanLiveUpdates: () => void;
}

export function createMobileLanAndPairingActions(
  ctx: MobileLanAndPairingContext
): Pick<
  MobileState,
  | 'testLanBridge'
  | 'pairWithToken'
  | 'connectLanBridge'
  | 'disconnectLanBridge'
  | 'applyPairingCode'
> {
  const {
    get,
    set,
    cloudClient,
    bumpSessionGen,
    resetForTargetKeyIfChanged,
    runCloudSync,
    connectLanLiveUpdates,
    disconnectLanLiveUpdates
  } = ctx;

  return {
    testLanBridge: async (serverUrl, token) => {
      const base = normalizeHttpBaseUrl(serverUrl);
      if (base && !/^https?:\/\//i.test(base)) {
        return { ok: false, latencyMs: 0, error: '电脑局域网地址需以 http:// 开头' };
      }
      if (!base && isNativeMobileRuntime()) {
        return {
          ok: false,
          latencyMs: 0,
          error: '请填写电脑局域网地址（例如 http://192.168.1.5:47821）'
        };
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
      bumpSessionGen();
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
      bumpSessionGen();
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

    applyPairingCode: async (rawInput) => {
      const parsed = parseMobilePairingInput(rawInput);
      if (!parsed.ok) return { ok: false, error: parsed.error };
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

      if (parsed.profile === 's3') {
        set({ activeSyncTab: 's3' });
        if (parsed.accessKeyId && parsed.secretAccessKey) {
          const res = await get().connectS3Sync({
            endpoint: parsed.endpoint,
            region: parsed.region,
            bucket: parsed.bucket,
            prefix: parsed.keyPrefix,
            accessKeyId: parsed.accessKeyId,
            secretAccessKey: parsed.secretAccessKey,
            forcePathStyle: parsed.forcePathStyle,
            e2ee: parsed.e2ee
          });
          return res.ok
            ? { ok: true, connected: true, tab: 's3', prefill: parsed }
            : { ok: false, tab: 's3', prefill: parsed, error: res.error };
        }
        return { ok: true, connected: false, tab: 's3', prefill: parsed };
      }

      set({ activeSyncTab: 'cloud' });
      if (parsed.accessToken && parsed.refreshToken && parsed.vaultId && parsed.username) {
        bumpSessionGen();
        const e2eeConfig = await buildMobileE2eeConfig(parsed.e2ee);
        const resolvedUserId = extractJwtSubjectUserId(parsed.accessToken) ?? parsed.username;
        const syncTargetKey = buildMobileSyncTargetKey(
          parsed.serverUrl,
          parsed.vaultId,
          resolvedUserId
        );
        await resetForTargetKeyIfChanged(syncTargetKey);
        const session: CloudSyncSession = {
          serverUrl: parsed.serverUrl,
          username: parsed.username,
          userId: resolvedUserId,
          vaultId: parsed.vaultId,
          deviceId: getOrCreateDeviceId(),
          accessToken: parsed.accessToken,
          refreshToken: parsed.refreshToken,
          syncTargetKey,
          ...(e2eeConfig ? { e2ee: e2eeConfig } : {})
        };
        await Promise.all([
          offlineVaultCache.clearWebDavSession(),
          offlineVaultCache.clearS3Session(),
          offlineVaultCache.saveCloudSession(session)
        ]);
        set({
          cloudSession: session,
          webdavSession: null,
          s3Session: null,
          connectionMode: 'cloud',
          syncSettingsOpen: false,
          walletOpen: false
        });
        await runCloudSync();
        cloudClient.connectStream(
          get().cloudSession ?? session,
          () => void runCloudSync(),
          {
            getAccessToken: () => get().cloudSession?.accessToken ?? session.accessToken,
            onSessionUpdated: (next) => {
              set({ cloudSession: next });
              void offlineVaultCache.saveCloudSession(next);
            }
          }
        );
        get().showBanner({ message: `已通过配置码连接同步服务 · ${session.username}` });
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
    }
  };
}

/**
 * Unified Desktop Sync Controller:
 * - Supports Cure Self-Hosted Sync Server (REST + WebSocket + S3 redirect) and WebDAV Sync
 *   (`@cure/sync-protocol` + Electron main-process `webdavProxy`).
 * - Monotonic generation guard (`sessionGen`), strict target isolation (`bindSyncTarget`),
 *   dedicated WebDAV cursor key (`webdav_cursor`), and SHA-256 attachment verification.
 */

import {
  SyncEngine, WebDavSyncEngine, WebDavVaultClient,
  base64ToBytes, buildSyncTargetKey, buildWebDavSyncTargetKey, bytesToBase64,
  computeBlobLookupId, decodeSyncPairingBundle, decryptPayload, deriveVaultKeys,
  diagnoseCureSyncServer, diagnoseWebDavEndpoint, encryptPayload, generateSaltBase64,
  normalizeCureServerUrl, normalizeWebDavEndpoint,
  type DerivedVaultKeys, type LocalSyncStore, type PullResponse, type PushResponse,
  type SequencedOp, type SyncEndpointDiagnostic, type SyncOpEnvelope, type SyncPairingBundle,
  type SyncState, type SyncTransport, type WebDavBlobDescriptor, type WebDavConnectionConfig,
  type WebDavHttpTransport
} from '@cure/sync-protocol';
import { classifyFile } from '@cure/core';
import { desktopApi } from './api';
import { useVaultStore } from './vaultStore';
import { ydocHub } from './ydocHub';

export interface SyncE2eeConfig {
  enabled: boolean;
  passphrase: string;
  salt: string;
  keyId: string;
}

export interface SyncSession {
  kind?: 'cure-server';
  serverUrl: string;
  username: string;
  vaultId: string;
  accessToken: string;
  refreshToken: string;
  e2ee?: SyncE2eeConfig;
}

export interface WebDavSyncSession {
  kind: 'webdav';
  url: string;
  remotePath: string;
  username: string;
  password: string;
  vaultId: string | null;
  targetKey: string;
  e2ee?: SyncE2eeConfig;
}

type PersistedSyncSession = SyncSession | WebDavSyncSession;

export interface SyncDeviceInfo {
  id: string;
  name: string;
  last_seen_at: number;
  revoked_at: number | null;
}

const textEncoder = new TextEncoder();

class SyncController {
  private session: SyncSession | null = null;
  private webdavSession: WebDavSyncSession | null = null;
  private engine: SyncEngine | null = null;
  private webdavClient: WebDavVaultClient | null = null;
  private webdavEngine: WebDavSyncEngine | null = null;
  private ws: WebSocket | null = null;
  private sessionGen = 0;
  private cachedKeys: { cacheKey: string; keys: DerivedVaultKeys } | null = null;
  private state: SyncState = { status: 'idle', pendingCount: 0, lastSyncedAt: null, lastError: null, batchSize: 50 };
  private listeners = new Set<() => void>();
  private reconnectTimer: number | null = null;
  private blobSyncing = false;
  private refreshPromise: Promise<boolean> | null = null;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = (): SyncState => this.state;
  getSession = (): SyncSession | null => this.session;
  getWebDavSession = (): WebDavSyncSession | null => this.webdavSession;
  getActiveBackend = (): 'none' | 'cure-server' | 'webdav' =>
    this.webdavSession ? 'webdav' : this.session ? 'cure-server' : 'none';
  hasActiveTarget = (): boolean => Boolean(this.session || this.webdavSession);
  getActiveE2ee = (): SyncE2eeConfig | undefined => this.webdavSession?.e2ee ?? this.session?.e2ee;

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  createDesktopWebDavTransport(): WebDavHttpTransport {
    return {
      request: async (req) => {
        const bodyBase64 =
          typeof req.body === 'string'
            ? bytesToBase64(textEncoder.encode(req.body))
            : req.body instanceof Uint8Array
              ? bytesToBase64(req.body)
              : null;
        const res = await desktopApi.executeWebDavRequest({
          method: req.method, url: req.url, headers: req.headers, bodyBase64, timeoutMs: req.timeoutMs
        });
        return {
          status: res.status,
          headers: res.headers,
          body: res.bodyBase64 ? base64ToBytes(res.bodyBase64) : new Uint8Array(0)
        };
      }
    };
  }

  private async getActiveKeys(): Promise<DerivedVaultKeys | null> {
    const cfg = this.getActiveE2ee();
    if (!cfg?.enabled || !cfg.passphrase || !cfg.salt) return null;
    const cacheKey = `${cfg.passphrase}\0${cfg.salt}`;
    if (this.cachedKeys?.cacheKey === cacheKey) return this.cachedKeys.keys;
    const keys = await deriveVaultKeys(cfg.passphrase, cfg.salt);
    this.cachedKeys = { cacheKey, keys };
    return keys;
  }

  private async buildOptionalE2ee(input?: {
    enabled: boolean; passphrase: string; salt: string;
  }): Promise<SyncE2eeConfig | undefined> {
    if (!input?.enabled) return undefined;
    if (input.passphrase.length < 8) throw new Error('加密口令至少需要 8 个字符');
    const salt = input.salt.trim() || generateSaltBase64();
    const keys = await deriveVaultKeys(input.passphrase, salt);
    this.cachedKeys = { cacheKey: `${input.passphrase}\0${salt}`, keys };
    return { enabled: true, passphrase: input.passphrase, salt, keyId: keys.keyId };
  }

  async hydrate(): Promise<void> {
    const gen = ++this.sessionGen;
    try {
      const raw = await desktopApi.loadSyncSession();
      if (!raw || gen !== this.sessionGen) return;
      const parsed = JSON.parse(raw) as PersistedSyncSession;
      if (parsed.kind === 'webdav' && parsed.url && parsed.username) {
        this.webdavSession = parsed;
        this.session = null;
        await this.initWebDavEngine(gen);
        if (gen !== this.sessionGen) return;
        this.emit();
        void this.syncNow();
        return;
      }
      if ('serverUrl' in parsed && parsed.serverUrl && parsed.accessToken && parsed.vaultId) {
        this.session = { ...parsed, kind: 'cure-server' };
        this.webdavSession = null;
        this.initServerEngine(gen);
        this.connectWs(gen);
        this.emit();
        void this.syncNow();
      }
    } catch {}
  }

  testConnection(rawUrl: string): Promise<SyncEndpointDiagnostic> {
    return diagnoseCureSyncServer(rawUrl);
  }

  testWebDavConnection(config: WebDavConnectionConfig): Promise<SyncEndpointDiagnostic> {
    return diagnoseWebDavEndpoint(config, this.createDesktopWebDavTransport());
  }

  decodePairingUri(rawUri: string): SyncPairingBundle {
    return decodeSyncPairingBundle(rawUri);
  }

  async getAttachmentSummary(): Promise<{ totalRequired: number; missingLocal: number; pendingUpload: number }> {
    const [required, pending] = await Promise.all([
      this.collectRequiredRemoteBlobs(),
      desktopApi.listPendingBlobs().catch(() => [])
    ]);
    let missingLocal = 0;
    for (const item of required) {
      if (!(await desktopApi.hasLocalBlob(item.blobId))) missingLocal += 1;
    }
    return { totalRequired: required.length, missingLocal, pendingUpload: pending.length };
  }

  async authenticate(params: {
    mode: 'login' | 'register';
    serverUrl: string;
    username: string;
    password: string;
    e2ee?: { enabled: boolean; passphrase: string; salt: string };
  }): Promise<void> {
    const base = normalizeCureServerUrl(params.serverUrl);
    const e2eeConfig = await this.buildOptionalE2ee(params.e2ee);
    const gen = ++this.sessionGen;
    const deviceId = useVaultStore.getState().meta?.deviceId ?? crypto.randomUUID();
    const res = await fetch(`${base}/v1/auth/${params.mode}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: params.username.trim(),
        password: params.password,
        deviceId,
        deviceName: `Cure Desktop (${navigator.platform || 'PC'})`
      })
    });
    if (gen !== this.sessionGen) return;

    const data = (await res.json().catch(() => ({}))) as {
      accessToken?: string; refreshToken?: string; defaultVaultId?: string;
      user?: { username: string }; error?: string;
    };
    if (!res.ok || !data.accessToken || !data.refreshToken || !data.defaultVaultId) {
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }

    this.teardownEnginesOnly();
    if (!e2eeConfig) this.cachedKeys = null;
    const resolvedUser = data.user?.username ?? params.username.trim();
    const bindRes = await desktopApi.bindSyncTarget(buildSyncTargetKey(base, data.defaultVaultId, resolvedUser));
    if (gen !== this.sessionGen) return;
    if (bindRes.switched) {
      await desktopApi.setWebDavCursor('', null);
      useVaultStore.setState((cur) => ({ meta: cur.meta ? { ...cur.meta, lastPulledSeq: 0 } : cur.meta }));
    }

    this.webdavSession = null;
    this.session = {
      kind: 'cure-server', serverUrl: base, username: resolvedUser, vaultId: data.defaultVaultId,
      accessToken: data.accessToken, refreshToken: data.refreshToken,
      ...(e2eeConfig ? { e2ee: e2eeConfig } : {})
    };
    await desktopApi.saveSyncSession(JSON.stringify(this.session));
    await useVaultStore.getState().updateSyncSettings({
      serverUrl: base, syncEnabled: true, encryptionMode: e2eeConfig?.enabled ? 'e2ee' : 'none'
    });
    if (gen !== this.sessionGen) return;
    this.initServerEngine(gen);
    this.connectWs(gen);
    this.emit();
    await this.syncNow();
  }

  async connectWebDav(params: {
    url: string;
    remotePath?: string;
    username: string;
    password: string;
    e2ee?: { enabled: boolean; passphrase: string; salt: string };
  }): Promise<SyncEndpointDiagnostic> {
    const cleanUrl = params.url.trim();
    const cleanPath = (params.remotePath ?? '/CureSync').trim() || '/CureSync';
    const cleanUser = params.username.trim();
    const endpoint = normalizeWebDavEndpoint(cleanUrl, cleanPath);
    const e2eeConfig = await this.buildOptionalE2ee(params.e2ee);

    const gen = ++this.sessionGen;
    const diag = await this.testWebDavConnection({
      url: cleanUrl, remotePath: cleanPath, username: cleanUser, password: params.password
    });
    if (!diag.ok) throw new Error(diag.humanMessage);
    if (gen !== this.sessionGen) return diag;

    this.teardownEnginesOnly();
    if (!e2eeConfig) this.cachedKeys = null;
    const targetKey = buildWebDavSyncTargetKey({ url: cleanUrl, remotePath: cleanPath, username: cleanUser });
    const bindRes = await desktopApi.bindSyncTarget(targetKey);
    if (gen !== this.sessionGen) return diag;
    if (bindRes.switched) {
      await desktopApi.setWebDavCursor(targetKey, null);
      useVaultStore.setState((cur) => ({ meta: cur.meta ? { ...cur.meta, lastPulledSeq: 0 } : cur.meta }));
    }

    this.session = null;
    this.webdavSession = {
      kind: 'webdav', url: cleanUrl, remotePath: cleanPath, username: cleanUser, password: params.password,
      vaultId: diag.vaultId ?? useVaultStore.getState().meta?.vaultId ?? null, targetKey,
      ...(e2eeConfig ? { e2ee: e2eeConfig } : {})
    };
    await desktopApi.saveSyncSession(JSON.stringify(this.webdavSession));
    await useVaultStore.getState().updateSyncSettings({
      serverUrl: endpoint.baseUrl, syncEnabled: true, encryptionMode: e2eeConfig?.enabled ? 'e2ee' : 'none'
    });
    if (gen !== this.sessionGen) return diag;
    await this.initWebDavEngine(gen);
    this.emit();
    await this.syncNow();
    return diag;
  }

  async configureE2ee(params: {
    enabled: boolean; passphrase?: string; salt?: string;
  }): Promise<{ enabled: boolean; keyId: string | null; salt: string | null }> {
    if (!this.session && !this.webdavSession) throw new Error('请先连接同步服务器或 WebDAV 网盘');
    if (!params.enabled) {
      this.cachedKeys = null;
      this.webdavClient?.setVaultKeys(null);
      if (this.session) {
        const { e2ee: _r, ...rest } = this.session;
        this.session = rest;
        await desktopApi.saveSyncSession(JSON.stringify(this.session));
      } else if (this.webdavSession) {
        const { e2ee: _r, ...rest } = this.webdavSession;
        this.webdavSession = rest;
        await desktopApi.saveSyncSession(JSON.stringify(this.webdavSession));
      }
      await useVaultStore.getState().updateSyncSettings({ encryptionMode: 'none' });
      this.emit();
      return { enabled: false, keyId: null, salt: null };
    }

    const passphrase = params.passphrase ?? '';
    if (passphrase.length < 8) throw new Error('加密口令至少需要 8 个字符');
    const salt = (params.salt ?? '').trim() || generateSaltBase64();
    const keys = await deriveVaultKeys(passphrase, salt);
    this.cachedKeys = { cacheKey: `${passphrase}\0${salt}`, keys };
    this.webdavClient?.setVaultKeys(keys);
    const e2ee: SyncE2eeConfig = { enabled: true, passphrase, salt, keyId: keys.keyId };
    if (this.session) {
      this.session = { ...this.session, e2ee };
      await desktopApi.saveSyncSession(JSON.stringify(this.session));
    } else if (this.webdavSession) {
      this.webdavSession = { ...this.webdavSession, e2ee };
      await desktopApi.saveSyncSession(JSON.stringify(this.webdavSession));
    }
    await useVaultStore.getState().updateSyncSettings({ encryptionMode: 'e2ee' });
    this.emit();
    return { enabled: true, keyId: keys.keyId, salt };
  }

  private teardownEnginesOnly(): void {
    this.engine?.cancel();
    this.webdavEngine?.cancel();
    this.disconnectWs();
    this.engine = null;
    this.webdavEngine = null;
    this.webdavClient = null;
  }

  resetLocalSyncRuntime(): void {
    this.sessionGen += 1;
    this.teardownEnginesOnly();
    this.cachedKeys = null;
    this.session = null;
    this.webdavSession = null;
    this.state = { ...this.state, status: 'idle', pendingCount: 0, lastSyncedAt: null, lastError: null };
    this.emit();
  }

  async signOut(): Promise<void> {
    const prevServer = this.session;
    this.resetLocalSyncRuntime();
    await desktopApi.saveSyncSession(null);
    await useVaultStore.getState().updateSyncSettings({ syncEnabled: false });
    this.emit();
    if (prevServer?.refreshToken) {
      void fetch(`${prevServer.serverUrl}/v1/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: prevServer.refreshToken })
      }).catch(() => {});
    }
  }

  async listDevices(): Promise<SyncDeviceInfo[]> {
    const res = await this.authedFetch('/v1/devices', { method: 'GET' });
    if (!res.ok) throw new Error(`获取设备列表失败 (${res.status})`);
    return ((await res.json()) as { devices?: SyncDeviceInfo[] }).devices ?? [];
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const res = await this.authedFetch(`/v1/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`踢出设备失败 (${res.status})`);
    if (useVaultStore.getState().meta?.deviceId === deviceId) await this.signOut();
  }

  private async refreshAccessToken(expectedGen: number): Promise<boolean> {
    if (!this.session || expectedGen !== this.sessionGen) return false;
    if (this.refreshPromise) return this.refreshPromise;
    const run = (async (): Promise<boolean> => {
      if (!this.session || expectedGen !== this.sessionGen) return false;
      try {
        const res = await fetch(`${this.session.serverUrl}/v1/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: this.session.refreshToken })
        });
        if (!res.ok || expectedGen !== this.sessionGen || !this.session) return false;
        const data = (await res.json()) as { accessToken?: string; refreshToken?: string };
        if (!data.accessToken || !data.refreshToken || expectedGen !== this.sessionGen || !this.session) return false;
        this.session = { ...this.session, accessToken: data.accessToken, refreshToken: data.refreshToken };
        await desktopApi.saveSyncSession(JSON.stringify(this.session));
        return true;
      } catch {
        return false;
      }
    })().finally(() => { this.refreshPromise = null; });
    this.refreshPromise = run;
    return run;
  }

  private async authedFetch(urlPath: string, init: RequestInit): Promise<Response> {
    if (!this.session) throw new Error('未登录同步服务器');
    const gen = this.sessionGen;
    const baseUrl = this.session.serverUrl;
    const run = (token: string) =>
      fetch(`${baseUrl}${urlPath}`, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` } });
    let res = await run(this.session.accessToken);
    if (res.status === 401 && this.session && (await this.refreshAccessToken(gen)) && this.session) {
      res = await run(this.session.accessToken);
    }
    return res;
  }

  private async applyPlaintextRemoteOps(ops: SequencedOp[], expectedGen: number): Promise<void> {
    if (expectedGen !== this.sessionGen) return;
    const { applied } = await desktopApi.applyRemoteOps(ops);
    if (expectedGen !== this.sessionGen) return;
    for (const op of ops) {
      if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') ydocHub.applyRemoteUpdate(op.entityId, op.payload);
    }
    if (applied > 0) await useVaultStore.getState().bootstrap();
  }

  private async saveDownloadedLocalBlob(desc: WebDavBlobDescriptor, bytes: Uint8Array, expectedGen: number): Promise<void> {
    if (expectedGen !== this.sessionGen) return;
    await desktopApi.saveBlobBytes({
      filename: desc.filename || 'attachment',
      mime: desc.mime || 'application/octet-stream',
      base64: bytesToBase64(bytes),
      isUploaded: true
    });
    this.emit();
  }

  private async collectRequiredRemoteBlobs(): Promise<WebDavBlobDescriptor[]> {
    await useVaultStore.getState().ensureAllLeavesLoaded();
    const st = useVaultStore.getState();
    const needed = new Map<string, WebDavBlobDescriptor>();
    for (const src of st.sources.values()) {
      if (!src.blobId || src.deletedAtHlc !== null || needed.has(src.blobId)) continue;
      const fallbackName =
        src.siteName && /\.[a-z0-9]{1,8}$/i.test(src.siteName)
          ? src.siteName
          : src.kind === 'pdf' ? `${src.title || 'document'}.pdf` : src.title || 'document';
      needed.set(src.blobId, {
        blobId: src.blobId, filename: fallbackName,
        mime: src.kind === 'pdf' ? 'application/pdf' : classifyFile(fallbackName).mime
      });
    }
    for (const leaf of st.leaves.values()) {
      if (leaf.kind !== 'asset' || leaf.deletedAtHlc !== null) continue;
      const bid = typeof leaf.widgetData?.blobId === 'string' ? leaf.widgetData.blobId : null;
      if (!bid || needed.has(bid)) continue;
      needed.set(bid, {
        blobId: bid,
        filename: typeof leaf.widgetData?.filename === 'string' ? leaf.widgetData.filename : leaf.title || 'attachment',
        mime: typeof leaf.widgetData?.mime === 'string' ? leaf.widgetData.mime : 'application/octet-stream'
      });
    }
    return [...needed.values()];
  }

  private async initWebDavEngine(expectedGen: number): Promise<void> {
    if (!this.webdavSession || expectedGen !== this.sessionGen) return;
    const wSession = this.webdavSession;
    const keys = await this.getActiveKeys();
    if (expectedGen !== this.sessionGen) return;
    const client = new WebDavVaultClient({
      url: wSession.url, remotePath: wSession.remotePath,
      username: wSession.username, password: wSession.password,
      transport: this.createDesktopWebDavTransport(), keys
    });
    this.webdavClient = client;
    const engine = new WebDavSyncEngine(
      useVaultStore.getState().meta?.deviceId ?? 'local',
      client,
      {
        getCursor: () => desktopApi.getWebDavCursor(wSession.targetKey),
        setCursor: async (cursor) => {
          if (expectedGen === this.sessionGen) await desktopApi.setWebDavCursor(wSession.targetKey, cursor);
        },
        peekOutbox: (limit) => desktopApi.peekOutbox(limit),
        countOutbox: () => desktopApi.countOutbox(),
        removeOutbox: (ids) => desktopApi.removeOutbox(ids),
        applyRemoteOps: (ops) => this.applyPlaintextRemoteOps(ops, expectedGen),
        listPendingUploadBlobs: async () =>
          (await desktopApi.listPendingBlobs()).map((b) => ({ blobId: b.blobId, mime: b.mime, filename: b.filename })),
        readLocalBlob: async (blobId) => {
          const b64 = await desktopApi.readBlobBase64(blobId);
          return b64 ? base64ToBytes(b64) : null;
        },
        markBlobUploaded: (blobId) => desktopApi.markBlobUploaded(blobId),
        listRequiredRemoteBlobs: () => this.collectRequiredRemoteBlobs(),
        hasLocalBlob: (blobId) => desktopApi.hasLocalBlob(blobId),
        saveDownloadedBlob: (desc, bytes) => this.saveDownloadedLocalBlob(desc, bytes, expectedGen)
      },
      wSession.vaultId ?? useVaultStore.getState().meta?.vaultId ?? undefined
    );
    this.webdavEngine = engine;
    engine.subscribe((next) => {
      if (expectedGen !== this.sessionGen) return;
      this.state = next;
      if (next.vaultId && this.webdavSession && this.webdavSession.vaultId !== next.vaultId) {
        this.webdavSession = { ...this.webdavSession, vaultId: next.vaultId };
        void desktopApi.saveSyncSession(JSON.stringify(this.webdavSession));
      }
      useVaultStore.setState({ outboxCount: next.pendingCount });
      this.emit();
    });
  }

  private initServerEngine(expectedGen: number): void {
    if (!this.session || expectedGen !== this.sessionGen) return;
    const deviceId = useVaultStore.getState().meta?.deviceId ?? 'local';
    const transport: SyncTransport = {
      push: async (vaultId, devId, ops): Promise<PushResponse> => {
        const keys = await this.getActiveKeys();
        const outbound: SyncOpEnvelope[] = keys
          ? await Promise.all(
              ops.map(async (op) => {
                if (op.encryptionMode === 'e2ee') return op;
                const enc = await encryptPayload(keys.encKey, base64ToBytes(op.payload));
                return { ...op, encryptionMode: 'e2ee' as const, keyId: keys.keyId, nonce: enc.nonce, payload: enc.ciphertext };
              })
            )
          : ops;
        const res = await this.authedFetch(`/v1/vaults/${encodeURIComponent(vaultId)}/push`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: devId, ops: outbound })
        });
        if (!res.ok) throw new Error(`push failed (${res.status})`);
        return (await res.json()) as PushResponse;
      },
      pull: async (vaultId, sinceSeq, limit): Promise<PullResponse> => {
        const res = await this.authedFetch(
          `/v1/vaults/${encodeURIComponent(vaultId)}/pull?sinceSeq=${sinceSeq}&limit=${limit}`, { method: 'GET' }
        );
        if (!res.ok) throw new Error(`pull failed (${res.status})`);
        return (await res.json()) as PullResponse;
      }
    };

    const store: LocalSyncStore = {
      getLastPulledSeq: async () => useVaultStore.getState().meta?.lastPulledSeq ?? 0,
      setLastPulledSeq: async (seq) => {
        if (expectedGen !== this.sessionGen) return;
        await desktopApi.updateVaultMeta({ lastPulledSeq: seq });
        useVaultStore.setState((cur) => ({ meta: cur.meta ? { ...cur.meta, lastPulledSeq: seq } : cur.meta }));
      },
      peekOutbox: (limit) => desktopApi.peekOutbox(limit),
      countOutbox: () => desktopApi.countOutbox(),
      removeOutbox: (ids) => desktopApi.removeOutbox(ids),
      applyRemoteOps: async (ops: SequencedOp[]) => {
        if (expectedGen !== this.sessionGen) return;
        const keys = ops.some((o) => o.encryptionMode === 'e2ee') ? await this.getActiveKeys() : null;
        const decrypted: SequencedOp[] = [];
        for (const op of ops) {
          if (op.encryptionMode === 'e2ee') {
            if (!keys || !op.nonce) throw new Error('需要口令解密：请先在同步设置中开启端到端加密，并填入一致的口令与盐值');
            if (op.keyId && op.keyId !== keys.keyId) throw new Error(`需要匹配口令解密：远端密钥指纹 ${op.keyId} 与本机 ${keys.keyId} 不一致`);
            try {
              const plain = await decryptPayload(keys.encKey, op.nonce, op.payload);
              decrypted.push({ ...op, encryptionMode: 'none', keyId: null, nonce: null, payload: bytesToBase64(plain) });
            } catch {
              throw new Error('需要匹配口令解密：口令不正确或密文校验失败');
            }
          } else {
            decrypted.push(op);
          }
        }
        await this.applyPlaintextRemoteOps(decrypted, expectedGen);
      }
    };

    this.engine = new SyncEngine(this.session.vaultId, deviceId, transport, store);
    this.engine.subscribe((next) => {
      if (expectedGen !== this.sessionGen) return;
      this.state = next;
      useVaultStore.setState({ outboxCount: next.pendingCount });
      this.emit();
    });
  }

  private async sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  private async blobAuthedFetch(path: string, init: RequestInit): Promise<Response> {
    const res = await this.authedFetch(path, { ...init, redirect: 'manual' });
    if (res.status === 307 || res.status === 308) {
      const location = res.headers.get('location');
      if (location) {
        const directHeaders = new Headers(init.headers);
        for (const h of ['Authorization', 'x-cure-mime', 'x-cure-e2ee', 'x-cure-sha256']) directHeaders.delete(h);
        return fetch(location, { method: init.method, headers: directHeaders, body: init.body });
      }
    }
    return res;
  }

  async syncBlobs(expectedGen = this.sessionGen): Promise<void> {
    if (!this.session || this.blobSyncing || expectedGen !== this.sessionGen) return;
    this.blobSyncing = true;
    const vaultId = this.session.vaultId;
    let failedBlobs = 0;
    try {
      const keys = await this.getActiveKeys();
      if (expectedGen !== this.sessionGen) return;

      for (const blob of await desktopApi.listPendingBlobs()) {
        if (!this.session || expectedGen !== this.sessionGen) return;
        try {
          const remoteId = keys ? await computeBlobLookupId(keys.macKey, blob.blobId) : blob.blobId;
          const head = await this.blobAuthedFetch(`/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(remoteId)}`, { method: 'HEAD' });
          if (expectedGen !== this.sessionGen) return;
          if (head.ok) { await desktopApi.markBlobUploaded(blob.blobId); continue; }
          const b64 = await desktopApi.readBlobBase64(blob.blobId);
          if (!b64) { failedBlobs += 1; continue; }
          const plain = base64ToBytes(b64);
          let bodyBytes: Uint8Array<ArrayBuffer> = plain;
          let mimeHeader = blob.mime || 'application/octet-stream';
          if (keys) {
            const enc = await encryptPayload(keys.encKey, plain);
            const nonceBytes = base64ToBytes(enc.nonce);
            const ctBytes = base64ToBytes(enc.ciphertext);
            bodyBytes = new Uint8Array(nonceBytes.byteLength + ctBytes.byteLength);
            bodyBytes.set(nonceBytes, 0);
            bodyBytes.set(ctBytes, nonceBytes.byteLength);
            mimeHeader = 'application/octet-stream';
          }
          const put = await this.blobAuthedFetch(`/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(remoteId)}`, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream', 'x-cure-mime': mimeHeader,
              'x-cure-e2ee': keys ? '1' : '0', 'x-cure-sha256': await this.sha256Hex(bodyBytes)
            },
            body: bodyBytes
          });
          if (expectedGen !== this.sessionGen) return;
          if (put.ok) await desktopApi.markBlobUploaded(blob.blobId);
          else failedBlobs += 1;
        } catch { failedBlobs += 1; }
      }

      for (const meta of await this.collectRequiredRemoteBlobs()) {
        if (!this.session || expectedGen !== this.sessionGen) return;
        if (await desktopApi.hasLocalBlob(meta.blobId)) continue;
        try {
          const remoteId = keys ? await computeBlobLookupId(keys.macKey, meta.blobId) : meta.blobId;
          const getRes = await this.blobAuthedFetch(`/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(remoteId)}`, { method: 'GET' });
          if (!getRes.ok || expectedGen !== this.sessionGen) {
            if (!getRes.ok) failedBlobs += 1;
            continue;
          }
          let bytes = new Uint8Array(await getRes.arrayBuffer());
          if (keys) {
            if (bytes.byteLength <= 12) { failedBlobs += 1; continue; }
            bytes = await decryptPayload(keys.encKey, bytesToBase64(bytes.subarray(0, 12)), bytesToBase64(bytes.subarray(12)));
          }
          const actualSha = await this.sha256Hex(bytes);
          if (/^[0-9a-f]{64}$/i.test(meta.blobId) && actualSha !== meta.blobId.toLowerCase()) { failedBlobs += 1; continue; }
          await this.saveDownloadedLocalBlob(meta, bytes, expectedGen);
        } catch { failedBlobs += 1; }
      }

      if (failedBlobs > 0 && expectedGen === this.sessionGen) {
        this.engine?.reportWarning(`文稿数据已同步，但有 ${failedBlobs} 个附件传输或摘要校验未通过，请点击重试。`);
      }
    } catch (err) {
      if (expectedGen === this.sessionGen) {
        this.engine?.reportWarning(`文稿数据已同步，但附件同步未完成：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally { this.blobSyncing = false; }
  }

  private connectWs(expectedGen: number): void {
    this.disconnectWs();
    if (!this.session || expectedGen !== this.sessionGen) return;
    const url = `${this.session.serverUrl.replace(/^http/i, 'ws')}/v1/vaults/${encodeURIComponent(this.session.vaultId)}/stream?token=${encodeURIComponent(this.session.accessToken)}`;
    try {
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onmessage = (ev) => {
        if (expectedGen !== this.sessionGen) return;
        try {
          const msg = JSON.parse(String(ev.data)) as { type?: string; latestSeq?: number };
          if (msg.type === 'seq' && (msg.latestSeq ?? 0) > (useVaultStore.getState().meta?.lastPulledSeq ?? 0)) void this.syncNow();
        } catch {}
      };
      ws.onclose = (ev) => {
        if (!this.session || expectedGen !== this.sessionGen) return;
        const schedule = (): void => {
          if (this.session && expectedGen === this.sessionGen) {
            this.reconnectTimer = window.setTimeout(() => this.connectWs(expectedGen), 5000);
          }
        };
        if (ev.code === 4001) {
          void this.refreshAccessToken(expectedGen).then((ok) => {
            if (ok && expectedGen === this.sessionGen) this.connectWs(expectedGen);
            else schedule();
          });
          return;
        }
        schedule();
      };
      ws.onerror = () => ws.close();
    } catch {}
  }

  private disconnectWs(): void {
    if (this.reconnectTimer !== null) { window.clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.ws) { this.ws.onclose = null; this.ws.close(); this.ws = null; }
  }

  async syncNow(): Promise<void> {
    const gen = this.sessionGen;
    if (this.webdavEngine) { await this.webdavEngine.syncNow(); return; }
    if (!this.engine) return;
    await this.engine.syncNow();
    if (gen === this.sessionGen && this.state.status === 'synced' && this.session) await this.syncBlobs(gen);
  }
}

export const syncController = new SyncController();

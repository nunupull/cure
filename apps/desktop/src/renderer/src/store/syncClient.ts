/**
 * Client-side HLC field-level LWW + Yjs remote op applier, optional zero-knowledge E2EE
 * (plaintext `none` remains the default), CAS blob sync, device management, and WS wakeup connector.
 */

import {
  SyncEngine,
  base64ToBytes,
  bytesToBase64,
  computeBlobLookupId,
  decryptPayload,
  deriveVaultKeys,
  encryptPayload,
  generateSaltBase64,
  type DerivedVaultKeys,
  type LocalSyncStore,
  type PullResponse,
  type PushResponse,
  type SequencedOp,
  type SyncOpEnvelope,
  type SyncState,
  type SyncTransport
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
  serverUrl: string;
  username: string;
  vaultId: string;
  accessToken: string;
  refreshToken: string;
  e2ee?: SyncE2eeConfig;
}

export interface SyncDeviceInfo {
  id: string;
  name: string;
  last_seen_at: number;
  revoked_at: number | null;
}

class SyncController {
  private session: SyncSession | null = null;
  private engine: SyncEngine | null = null;
  private ws: WebSocket | null = null;
  private cachedKeys: { cacheKey: string; keys: DerivedVaultKeys } | null = null;
  private state: SyncState = {
    status: 'idle',
    pendingCount: 0,
    lastSyncedAt: null,
    lastError: null,
    batchSize: 50
  };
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

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  private async getActiveKeys(): Promise<DerivedVaultKeys | null> {
    const cfg = this.session?.e2ee;
    if (!cfg?.enabled || !cfg.passphrase || !cfg.salt) return null;
    const cacheKey = `${cfg.passphrase}\0${cfg.salt}`;
    if (this.cachedKeys && this.cachedKeys.cacheKey === cacheKey) {
      return this.cachedKeys.keys;
    }
    const keys = await deriveVaultKeys(cfg.passphrase, cfg.salt);
    this.cachedKeys = { cacheKey, keys };
    return keys;
  }

  async hydrate(): Promise<void> {
    try {
      const raw = await desktopApi.loadSyncSession();
      if (!raw) return;
      const parsed = JSON.parse(raw) as SyncSession;
      if (parsed.serverUrl && parsed.accessToken && parsed.vaultId) {
        this.session = parsed;
        this.initEngine();
        this.connectWs();
        this.emit();
        void this.syncNow();
      }
    } catch {
      // ignore corrupted session
    }
  }

  private normalizeUrl(raw: string): string {
    return raw.trim().replace(/\/+$/, '');
  }

  async testConnection(rawUrl: string): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const base = this.normalizeUrl(rawUrl);
    if (!/^https?:\/\//i.test(base)) {
      return { ok: false, latencyMs: 0, error: '地址需以 http:// 或 https:// 开头' };
    }
    const start = performance.now();
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(`${base}/health`, { method: 'GET', signal: ctrl.signal });
      const latencyMs = Math.max(1, Math.round(performance.now() - start));
      if (!res.ok) return { ok: false, latencyMs, error: `HTTP ${res.status}` };
      const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
      if (body && body.ok === false) return { ok: false, latencyMs, error: '服务返回异常' };
      return { ok: true, latencyMs };
    } catch (err) {
      const latencyMs = Math.max(1, Math.round(performance.now() - start));
      const msg = err instanceof Error && err.name === 'AbortError' ? '连接超时（5 秒）' : '无法连接到服务器';
      return { ok: false, latencyMs, error: msg };
    } finally {
      window.clearTimeout(timer);
    }
  }

  async authenticate(params: {
    mode: 'login' | 'register';
    serverUrl: string;
    username: string;
    password: string;
    e2ee?: { enabled: boolean; passphrase: string; salt: string };
  }): Promise<void> {
    const base = this.normalizeUrl(params.serverUrl);
    let e2eeConfig: SyncE2eeConfig | undefined;
    if (params.e2ee?.enabled) {
      const salt = params.e2ee.salt.trim() || generateSaltBase64();
      const keys = await deriveVaultKeys(params.e2ee.passphrase, salt);
      e2eeConfig = {
        enabled: true,
        passphrase: params.e2ee.passphrase,
        salt,
        keyId: keys.keyId
      };
      this.cachedKeys = { cacheKey: `${e2eeConfig.passphrase}\0${e2eeConfig.salt}`, keys };
    } else {
      this.cachedKeys = null;
    }

    const meta = useVaultStore.getState().meta;
    const deviceId = meta?.deviceId ?? crypto.randomUUID();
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
    const data = (await res.json().catch(() => ({}))) as {
      accessToken?: string;
      refreshToken?: string;
      defaultVaultId?: string;
      user?: { username: string };
      error?: string;
    };
    if (!res.ok || !data.accessToken || !data.refreshToken || !data.defaultVaultId) {
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }
    this.session = {
      serverUrl: base,
      username: data.user?.username ?? params.username.trim(),
      vaultId: data.defaultVaultId,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      ...(e2eeConfig ? { e2ee: e2eeConfig } : {})
    };
    const bindRes = await desktopApi.bindSyncTarget(
      `${base}|${data.defaultVaultId}|${this.session.username}`
    );
    if (bindRes.switched) {
      useVaultStore.setState((cur) => ({
        meta: cur.meta ? { ...cur.meta, lastPulledSeq: 0 } : cur.meta
      }));
    }
    await desktopApi.saveSyncSession(JSON.stringify(this.session));
    await useVaultStore.getState().updateSyncSettings({
      serverUrl: base,
      syncEnabled: true,
      encryptionMode: e2eeConfig?.enabled ? 'e2ee' : 'none'
    });
    this.initEngine();
    this.connectWs();
    this.emit();
    await this.syncNow();
  }

  async configureE2ee(params: {
    enabled: boolean;
    passphrase?: string;
    salt?: string;
  }): Promise<{ enabled: boolean; keyId: string | null; salt: string | null }> {
    if (!this.session) {
      throw new Error('请先登录同步服务器');
    }
    if (!params.enabled) {
      this.cachedKeys = null;
      const { e2ee: _removed, ...rest } = this.session;
      this.session = rest;
      await desktopApi.saveSyncSession(JSON.stringify(this.session));
      await useVaultStore.getState().updateSyncSettings({ encryptionMode: 'none' });
      this.emit();
      return { enabled: false, keyId: null, salt: null };
    }

    const passphrase = params.passphrase ?? '';
    if (passphrase.length < 8) {
      throw new Error('加密口令至少需要 8 个字符');
    }
    const salt = (params.salt ?? '').trim() || generateSaltBase64();
    const keys = await deriveVaultKeys(passphrase, salt);
    this.cachedKeys = { cacheKey: `${passphrase}\0${salt}`, keys };
    this.session = {
      ...this.session,
      e2ee: { enabled: true, passphrase, salt, keyId: keys.keyId }
    };
    await desktopApi.saveSyncSession(JSON.stringify(this.session));
    await useVaultStore.getState().updateSyncSettings({ encryptionMode: 'e2ee' });
    this.emit();
    return { enabled: true, keyId: keys.keyId, salt };
  }

  resetLocalSyncRuntime(): void {
    this.engine?.cancel();
    this.disconnectWs();
    this.cachedKeys = null;
    this.session = null;
    this.engine = null;
    this.state = {
      ...this.state,
      status: 'idle',
      pendingCount: 0,
      lastSyncedAt: null,
      lastError: null
    };
    this.emit();
  }

  async signOut(): Promise<void> {
    const prev = this.session;
    this.resetLocalSyncRuntime();
    await desktopApi.saveSyncSession(null);
    await useVaultStore.getState().updateSyncSettings({ syncEnabled: false });
    this.emit();
    if (prev?.refreshToken) {
      void fetch(`${prev.serverUrl}/v1/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: prev.refreshToken })
      }).catch(() => {});
    }
  }

  async listDevices(): Promise<SyncDeviceInfo[]> {
    const res = await this.authedFetch('/v1/devices', { method: 'GET' });
    if (!res.ok) throw new Error(`获取设备列表失败 (${res.status})`);
    const data = (await res.json()) as { devices?: SyncDeviceInfo[] };
    return data.devices ?? [];
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const res = await this.authedFetch(`/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE'
    });
    if (!res.ok) throw new Error(`踢出设备失败 (${res.status})`);
    const myDeviceId = useVaultStore.getState().meta?.deviceId;
    if (myDeviceId && myDeviceId === deviceId) {
      await this.signOut();
    }
  }

  private async refreshAccessToken(): Promise<boolean> {
    if (!this.session) return false;
    if (this.refreshPromise) return this.refreshPromise;
    const run = (async (): Promise<boolean> => {
      if (!this.session) return false;
      try {
        const res = await fetch(`${this.session.serverUrl}/v1/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: this.session.refreshToken })
        });
        if (!res.ok) return false;
        const data = (await res.json()) as { accessToken?: string; refreshToken?: string };
        if (!data.accessToken || !data.refreshToken) return false;
        this.session = {
          ...this.session,
          accessToken: data.accessToken,
          refreshToken: data.refreshToken
        };
        await desktopApi.saveSyncSession(JSON.stringify(this.session));
        return true;
      } catch {
        return false;
      }
    })().finally(() => {
      this.refreshPromise = null;
    });
    this.refreshPromise = run;
    return run;
  }

  private async authedFetch(urlPath: string, init: RequestInit): Promise<Response> {
    if (!this.session) throw new Error('未登录同步服务器');
    const run = (token: string) =>
      fetch(`${this.session!.serverUrl}${urlPath}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${token}`
        }
      });
    let res = await run(this.session.accessToken);
    if (res.status === 401 && (await this.refreshAccessToken())) {
      res = await run(this.session.accessToken);
    }
    return res;
  }

  private initEngine(): void {
    if (!this.session) return;
    const deviceId = useVaultStore.getState().meta?.deviceId ?? 'local';
    const transport: SyncTransport = {
      push: async (vaultId, devId, ops): Promise<PushResponse> => {
        const keys = await this.getActiveKeys();
        let outbound: SyncOpEnvelope[] = ops;
        if (keys) {
          outbound = await Promise.all(
            ops.map(async (op) => {
              if (op.encryptionMode === 'e2ee') return op;
              const enc = await encryptPayload(keys.encKey, base64ToBytes(op.payload));
              return {
                ...op,
                encryptionMode: 'e2ee' as const,
                keyId: keys.keyId,
                nonce: enc.nonce,
                payload: enc.ciphertext
              };
            })
          );
        }
        const res = await this.authedFetch(`/v1/vaults/${encodeURIComponent(vaultId)}/push`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: devId, ops: outbound })
        });
        if (!res.ok) throw new Error(`push failed (${res.status})`);
        return (await res.json()) as PushResponse;
      },
      pull: async (vaultId, sinceSeq, limit): Promise<PullResponse> => {
        const res = await this.authedFetch(
          `/v1/vaults/${encodeURIComponent(vaultId)}/pull?sinceSeq=${sinceSeq}&limit=${limit}`,
          { method: 'GET' }
        );
        if (!res.ok) throw new Error(`pull failed (${res.status})`);
        return (await res.json()) as PullResponse;
      }
    };

    const store: LocalSyncStore = {
      getLastPulledSeq: async () => useVaultStore.getState().meta?.lastPulledSeq ?? 0,
      setLastPulledSeq: async (seq) => {
        await desktopApi.updateVaultMeta({ lastPulledSeq: seq });
        useVaultStore.setState((cur) => ({
          meta: cur.meta ? { ...cur.meta, lastPulledSeq: seq } : cur.meta
        }));
      },
      peekOutbox: (limit) => desktopApi.peekOutbox(limit),
      countOutbox: () => desktopApi.countOutbox(),
      removeOutbox: (ids) => desktopApi.removeOutbox(ids),
      applyRemoteOps: async (ops: SequencedOp[]) => {
        const hasEncrypted = ops.some((o) => o.encryptionMode === 'e2ee');
        const keys = hasEncrypted ? await this.getActiveKeys() : null;
        const decrypted: SequencedOp[] = [];
        for (const op of ops) {
          if (op.encryptionMode === 'e2ee') {
            if (!keys || !op.nonce) {
              throw new Error('需要口令解密：请先在同步设置中开启端到端加密，并填入一致的口令与盐值');
            }
            if (op.keyId && op.keyId !== keys.keyId) {
              throw new Error(`需要匹配口令解密：远端密钥指纹 ${op.keyId} 与本机 ${keys.keyId} 不一致`);
            }
            try {
              const plain = await decryptPayload(keys.encKey, op.nonce, op.payload);
              decrypted.push({
                ...op,
                encryptionMode: 'none',
                keyId: null,
                nonce: null,
                payload: bytesToBase64(plain)
              });
            } catch {
              throw new Error('需要匹配口令解密：口令不正确或密文校验失败');
            }
          } else {
            decrypted.push(op);
          }
        }

        const { applied } = await desktopApi.applyRemoteOps(decrypted);
        for (const op of decrypted) {
          if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') {
            ydocHub.applyRemoteUpdate(op.entityId, op.payload);
          }
        }
        if (applied > 0) {
          await useVaultStore.getState().bootstrap();
        }
      }
    };

    this.engine = new SyncEngine(this.session.vaultId, deviceId, transport, store);
    this.engine.subscribe((next) => {
      this.state = next;
      useVaultStore.setState({ outboxCount: next.pendingCount });
      this.emit();
    });
  }

  private async sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  private async blobAuthedFetch(path: string, init: RequestInit): Promise<Response> {
    const res = await this.authedFetch(path, { ...init, redirect: 'manual' });
    if (res.status === 307 || res.status === 308) {
      const location = res.headers.get('location');
      if (location) {
        const directHeaders = new Headers(init.headers);
        directHeaders.delete('Authorization');
        directHeaders.delete('x-cure-mime');
        directHeaders.delete('x-cure-e2ee');
        directHeaders.delete('x-cure-sha256');
        return fetch(location, {
          method: init.method,
          headers: directHeaders,
          body: init.body
        });
      }
    }
    return res;
  }

  async syncBlobs(): Promise<void> {
    if (!this.session || this.blobSyncing) return;
    this.blobSyncing = true;
    let failedBlobs = 0;
    try {
      const vaultId = this.session.vaultId;
      const keys = await this.getActiveKeys();

      // 1. Upload pending local attachments (CAS dedup via HEAD)
      const pending = await desktopApi.listPendingBlobs();
      for (const blob of pending) {
        if (!this.session) return;
        try {
          const remoteId = keys ? await computeBlobLookupId(keys.macKey, blob.blobId) : blob.blobId;
          const head = await this.blobAuthedFetch(
            `/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(remoteId)}`,
            { method: 'HEAD' }
          );
          if (head.ok) {
            await desktopApi.markBlobUploaded(blob.blobId);
            continue;
          }
          const b64 = await desktopApi.readBlobBase64(blob.blobId);
          if (!b64) {
            failedBlobs += 1;
            continue;
          }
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
          const bodySha256 = await this.sha256Hex(bodyBytes);
          const put = await this.blobAuthedFetch(
            `/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(remoteId)}`,
            {
              method: 'PUT',
              headers: {
                'Content-Type': 'application/octet-stream',
                'x-cure-mime': mimeHeader,
                'x-cure-e2ee': keys ? '1' : '0',
                'x-cure-sha256': bodySha256
              },
              body: bodyBytes
            }
          );
          if (put.ok) {
            await desktopApi.markBlobUploaded(blob.blobId);
          } else {
            failedBlobs += 1;
          }
        } catch {
          failedBlobs += 1;
        }
      }

      // 2. Download missing attachments referenced by synced sources and ALL asset cards (including unopened desks)
      await useVaultStore.getState().ensureAllLeavesLoaded();
      const st = useVaultStore.getState();
      const needed = new Map<string, { filename: string; mime: string }>();
      for (const src of st.sources.values()) {
        if (!src.blobId || src.deletedAtHlc !== null) continue;
        if (!needed.has(src.blobId)) {
          const fallbackName =
            src.siteName && /\.[a-z0-9]{1,8}$/i.test(src.siteName)
              ? src.siteName
              : src.kind === 'pdf'
                ? `${src.title || 'document'}.pdf`
                : src.title || 'document';
          const info = classifyFile(fallbackName);
          needed.set(src.blobId, {
            filename: fallbackName,
            mime: src.kind === 'pdf' ? 'application/pdf' : info.mime
          });
        }
      }
      for (const leaf of st.leaves.values()) {
        if (leaf.kind !== 'asset' || leaf.deletedAtHlc !== null) continue;
        const bid = typeof leaf.widgetData?.blobId === 'string' ? leaf.widgetData.blobId : null;
        if (!bid || needed.has(bid)) continue;
        const fname = typeof leaf.widgetData?.filename === 'string' ? leaf.widgetData.filename : leaf.title || 'attachment';
        const mime = typeof leaf.widgetData?.mime === 'string' ? leaf.widgetData.mime : 'application/octet-stream';
        needed.set(bid, { filename: fname, mime });
      }
      for (const [blobId, meta] of needed) {
        if (!this.session) return;
        if (await desktopApi.hasLocalBlob(blobId)) continue;
        try {
          const remoteId = keys ? await computeBlobLookupId(keys.macKey, blobId) : blobId;
          const getRes = await this.blobAuthedFetch(
            `/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(remoteId)}`,
            { method: 'GET' }
          );
          if (!getRes.ok) {
            failedBlobs += 1;
            continue;
          }
          let bytes = new Uint8Array(await getRes.arrayBuffer());
          if (keys) {
            if (bytes.byteLength <= 12) {
              failedBlobs += 1;
              continue;
            }
            const nonce = bytes.subarray(0, 12);
            const ct = bytes.subarray(12);
            bytes = await decryptPayload(keys.encKey, bytesToBase64(nonce), bytesToBase64(ct));
          }
          const actualSha = await this.sha256Hex(bytes);
          if (/^[0-9a-f]{64}$/i.test(blobId) && actualSha !== blobId.toLowerCase()) {
            failedBlobs += 1;
            continue;
          }
          await desktopApi.saveBlobBytes({
            filename: meta.filename,
            mime: meta.mime,
            base64: bytesToBase64(bytes),
            isUploaded: true
          });
        } catch {
          failedBlobs += 1;
        }
      }
      if (failedBlobs > 0) {
        this.engine?.reportWarning(
          `文稿数据已同步，但有 ${failedBlobs} 个附件传输或摘要校验未通过，请点击重试。`
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.engine?.reportWarning(`文稿数据已同步，但附件同步未完成：${msg}`);
    } finally {
      this.blobSyncing = false;
    }
  }

  private connectWs(): void {
    this.disconnectWs();
    if (!this.session) return;
    const wsBase = this.session.serverUrl.replace(/^http/i, 'ws');
    const url = `${wsBase}/v1/vaults/${encodeURIComponent(this.session.vaultId)}/stream?token=${encodeURIComponent(this.session.accessToken)}`;
    try {
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { type?: string; latestSeq?: number };
          if (msg.type === 'seq') {
            const cur = useVaultStore.getState().meta?.lastPulledSeq ?? 0;
            if ((msg.latestSeq ?? 0) > cur) {
              void this.syncNow();
            }
          }
        } catch {
          // ignore
        }
      };
      ws.onclose = (ev) => {
        if (!this.session) return;
        const schedule = (): void => {
          if (!this.session) return;
          this.reconnectTimer = window.setTimeout(() => this.connectWs(), 5000);
        };
        if (ev.code === 4001) {
          void this.refreshAccessToken().then((ok) => {
            if (ok) this.connectWs();
            else schedule();
          });
          return;
        }
        schedule();
      };
      ws.onerror = () => ws.close();
    } catch {
      // fallback to manual/periodic sync
    }
  }

  private disconnectWs(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }

  async syncNow(): Promise<void> {
    if (!this.engine) return;
    await this.engine.syncNow();
    if (this.state.status === 'synced' && this.session) {
      await this.syncBlobs();
    }
  }
}

export const syncController = new SyncController();

/**
 * First-class Cure Self-Hosted Cloud Sync Client for Mobile:
 * - Speaks the exact `@cure/sync-server` HTTP + WebSocket protocol (`?sinceSeq=`)
 * - Supports optional zero-knowledge client-side E2EE (`AES-256-GCM` + `HMAC-SHA256` CAS blob lookup)
 * - Verifies SHA-256 digests on every uploaded and downloaded attachment before marking synced
 */

import { HlcClock } from '@cure/core';
import {
  VaultStreamClient,
  base64ToBytes,
  bytesToBase64,
  computeBlobLookupId,
  decryptPayload,
  decryptSyncOpBatch,
  encryptPayload,
  type PullResponse,
  type PushResponse,
  type SequencedOp,
  type SyncOpEnvelope,
  type VaultKeyring
} from '@cure/sync-protocol';
import type {
  CachedVaultRecord,
  CloudSyncSession,
  MobileE2eeSessionConfig
} from './offlineVaultCache';
import {
  buildKeyringCacheSignature,
  buildMobileE2eeConfigWithRotation,
  deriveMobileSessionKeyring,
  resolveMobileBlobLookupEntries,
  type BuildMobileE2eeInput
} from './mobileKeyring';
import {
  buildBase64YjsUpdateFromMarkdown,
  collectVaultReferencedBlobs,
  createEmptyCachedVault,
  decodeFieldPayload,
  encodeFieldPayload,
  materializeSyncOps,
  reconcileBase64YjsToMarkdown
} from './syncMaterializer';
import { safeRandomUUID, safeSha256Hex } from '../utils/ids';
import { mobileFetch } from '../utils/mobileHttp';

export {
  buildBase64YjsUpdateFromMarkdown,
  collectVaultReferencedBlobs,
  createEmptyCachedVault,
  decodeFieldPayload,
  encodeFieldPayload,
  materializeSyncOps,
  reconcileBase64YjsToMarkdown
};

export function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function buildMobileSyncTargetKey(serverUrl: string, vaultId: string, userId: string): string {
  let origin = normalizeServerUrl(serverUrl).toLowerCase();
  try {
    origin = new URL(origin).origin.toLowerCase();
  } catch {
    // keep normalized url
  }
  return `${origin}|${vaultId}|${userId}`;
}

export async function buildMobileE2eeConfig(
  params?: BuildMobileE2eeInput,
  priorConfig?: MobileE2eeSessionConfig
): Promise<MobileE2eeSessionConfig | undefined> {
  return buildMobileE2eeConfigWithRotation(params, priorConfig);
}

export class MobileCloudSyncClient {
  private deviceId: string;
  private clock: HlcClock;
  private refreshPromise: Promise<CloudSyncSession | null> | null = null;
  private cachedKeyring: { cacheKey: string; keyring: VaultKeyring } | null = null;
  private streamClient: VaultStreamClient | null = null;
  private fetchImpl: typeof fetch;

  constructor(deviceId?: string, fetchImpl?: typeof fetch) {
    const resolvedId = deviceId ?? `mob-${safeRandomUUID().slice(0, 8)}`;
    this.deviceId = resolvedId;
    this.clock = new HlcClock(resolvedId);
    this.fetchImpl = fetchImpl ?? ((...args) => mobileFetch(...args));
  }

  tickHlc(): string {
    return this.clock.tick();
  }

  private async getSessionKeyring(session: CloudSyncSession): Promise<VaultKeyring | null> {
    const cfg = session.e2ee;
    if (!cfg?.enabled || !cfg.passphrase || !cfg.salt) return null;
    const cacheKey = buildKeyringCacheSignature(cfg);
    if (this.cachedKeyring && this.cachedKeyring.cacheKey === cacheKey) {
      return this.cachedKeyring.keyring;
    }
    const keyring = await deriveMobileSessionKeyring(cfg);
    if (keyring) {
      this.cachedKeyring = { cacheKey, keyring };
    }
    return keyring;
  }

  makeFieldOps(
    entityType: SyncOpEnvelope['entityType'],
    entityId: string,
    fields: Record<string, unknown>
  ): SyncOpEnvelope[] {
    const out: SyncOpEnvelope[] = [];
    for (const [field, value] of Object.entries(fields)) {
      out.push({
        clientOpId: safeRandomUUID(),
        hlc: this.clock.tick(),
        entityType,
        entityId,
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload(field, value)
      });
    }
    return out;
  }

  makeYjsOp(leafId: string, b64Delta: string): SyncOpEnvelope {
    return {
      clientOpId: safeRandomUUID(),
      hlc: this.clock.tick(),
      entityType: 'leaf',
      entityId: leafId,
      kind: 'yjs_update',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: b64Delta
    };
  }

  reapplyLocalOutbox(
    vault: CachedVaultRecord,
    localOps: ReadonlyArray<SyncOpEnvelope>
  ): CachedVaultRecord {
    if (localOps.length === 0) return vault;
    const baseSeq = vault.lastPulledSeq ?? 0;
    const seqOps: SequencedOp[] = localOps.map((op, idx) => ({
      ...op,
      seq: baseSeq,
      deviceId: this.deviceId,
      serverTime: Date.now() + idx
    }));
    const merged = materializeSyncOps(vault, seqOps, { isLocalOutbox: true });
    return { ...merged, lastPulledSeq: baseSeq };
  }

  async testConnection(
    rawUrl: string
  ): Promise<{ ok: boolean; latencyMs: number; serverVersion?: string; error?: string }> {
    const base = normalizeServerUrl(rawUrl);
    if (!/^https?:\/\//i.test(base)) {
      return { ok: false, latencyMs: 0, error: '地址需以 http:// 或 https:// 开头' };
    }
    const start = Date.now();
    try {
      const res = await this.fetchImpl(`${base}/health`, { method: 'GET' });
      const latencyMs = Math.max(1, Date.now() - start);
      if (!res.ok) return { ok: false, latencyMs, error: `HTTP ${res.status}` };
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        version?: string;
      } | null;
      if (body && body.ok === false) {
        return { ok: false, latencyMs, error: '服务健康检查返回异常' };
      }
      return { ok: true, latencyMs, serverVersion: body?.version };
    } catch {
      return { ok: false, latencyMs: Math.max(1, Date.now() - start), error: '无法连接到服务器，请检查地址与端口' };
    }
  }

  async authenticate(params: {
    mode: 'login' | 'register';
    serverUrl: string;
    username: string;
    password: string;
    deviceId: string;
    deviceName?: string;
    e2ee?: BuildMobileE2eeInput;
  }): Promise<CloudSyncSession> {
    const base = normalizeServerUrl(params.serverUrl);
    const e2eeConfig = await buildMobileE2eeConfig(params.e2ee);
    const endpoint = params.mode === 'register' ? '/v1/auth/register' : '/v1/auth/login';
    const res = await this.fetchImpl(`${base}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: params.username.trim(),
        password: params.password,
        deviceId: params.deviceId,
        deviceName: params.deviceName ?? 'Cure Mobile'
      })
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      accessToken: string;
      refreshToken: string;
      user: { id: string; username: string };
      defaultVaultId: string;
    };
    const syncTargetKey = buildMobileSyncTargetKey(base, data.defaultVaultId, data.user.id);
    return {
      serverUrl: base,
      username: data.user.username,
      userId: data.user.id,
      vaultId: data.defaultVaultId,
      deviceId: params.deviceId,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      syncTargetKey,
      ...(e2eeConfig ? { e2ee: e2eeConfig } : {})
    };
  }

  async refreshSession(session: CloudSyncSession): Promise<CloudSyncSession | null> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = (async () => {
      try {
        const res = await this.fetchImpl(`${session.serverUrl}/v1/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: session.refreshToken })
        });
        if (!res.ok) return null;
        const data = (await res.json()) as {
          accessToken: string;
          refreshToken: string;
          user: { id: string; username: string };
          defaultVaultId: string;
        };
        return {
          ...session,
          accessToken: data.accessToken,
          refreshToken: data.refreshToken,
          userId: data.user.id,
          username: data.user.username,
          vaultId: data.defaultVaultId
        };
      } catch {
        return null;
      } finally {
        this.refreshPromise = null;
      }
    })();
    return this.refreshPromise;
  }

  private async authedFetch(
    session: CloudSyncSession,
    path: string,
    init: RequestInit,
    onSessionUpdated?: (next: CloudSyncSession) => void
  ): Promise<{ res: Response; session: CloudSyncSession }> {
    const attempt = (tok: string) =>
      this.fetchImpl(`${session.serverUrl}${path}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${tok}`
        }
      });

    let res = await attempt(session.accessToken);
    if (res.status === 401) {
      const refreshed = await this.refreshSession(session);
      if (refreshed) {
        onSessionUpdated?.(refreshed);
        res = await attempt(refreshed.accessToken);
        return { res, session: refreshed };
      }
    }
    return { res, session };
  }

  async changePassword(
    session: CloudSyncSession,
    currentPassword: string,
    newPassword: string
  ): Promise<CloudSyncSession> {
    if (!currentPassword || newPassword.length < 8) {
      throw new Error('新登录密码至少需要 8 个字符');
    }
    const { res, session: authed } = await this.authedFetch(session, '/v1/auth/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword })
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      if (err.error === 'invalid_current_password' || res.status === 401) {
        throw new Error('当前登录密码不正确');
      }
      throw new Error(err.error || `修改密码失败 (HTTP ${res.status})`);
    }
    const data = (await res.json()) as {
      accessToken: string;
      refreshToken: string;
      user?: { id: string; username: string };
      defaultVaultId?: string;
    };
    return {
      ...authed,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      ...(data.user ? { userId: data.user.id, username: data.user.username } : {}),
      ...(data.defaultVaultId ? { vaultId: data.defaultVaultId } : {})
    };
  }

  async pushOps(
    session: CloudSyncSession,
    ops: SyncOpEnvelope[],
    onSessionUpdated?: (next: CloudSyncSession) => void
  ): Promise<{ pushedCount: number; latestSeq: number; session: CloudSyncSession }> {
    let activeSession = session;
    const keyring = await this.getSessionKeyring(activeSession);
    const keys = keyring?.primary ?? null;
    let latestSeq = 0;
    let pushedCount = 0;
    for (let i = 0; i < ops.length; i += 100) {
      const rawBatch = ops.slice(i, i + 100);
      const batch = keys
        ? await Promise.all(
            rawBatch.map(async (op) => {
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
          )
        : rawBatch;
      const { res, session: next } = await this.authedFetch(
        activeSession,
        `/v1/vaults/${encodeURIComponent(activeSession.vaultId)}/push`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: activeSession.deviceId, ops: batch })
        },
        onSessionUpdated
      );
      activeSession = next;
      if (!res.ok) {
        throw new Error(`推送同步记录失败 (HTTP ${res.status})`);
      }
      const data = (await res.json()) as PushResponse;
      pushedCount += batch.length;
      latestSeq = Math.max(latestSeq, data.latestSeq);
    }
    return { pushedCount, latestSeq, session: activeSession };
  }

  private async decryptBatchOps(
    session: CloudSyncSession,
    ops: ReadonlyArray<SequencedOp>
  ): Promise<SequencedOp[]> {
    const hasEncrypted = ops.some((o) => o.encryptionMode === 'e2ee');
    if (!hasEncrypted) return [...ops];
    const keyring = await this.getSessionKeyring(session);
    if (!keyring) {
      throw new Error('远端文库已开启端到端加密，请在同步设置中开启加密并填写一致的口令与盐值');
    }
    return decryptSyncOpBatch(ops, keyring);
  }

  async pullAllIncremental(
    session: CloudSyncSession,
    currentVault: CachedVaultRecord,
    onSessionUpdated?: (next: CloudSyncSession) => void
  ): Promise<{ vault: CachedVaultRecord; pulledOps: number; session: CloudSyncSession }> {
    let activeSession = session;
    let working =
      currentVault.syncTargetKey === session.syncTargetKey
        ? currentVault
        : createEmptyCachedVault(session.syncTargetKey);

    let cursor = working.lastPulledSeq ?? 0;
    let totalPulled = 0;
    let hasMore = true;
    let historyResetRetried = false;

    while (hasMore) {
      const { res, session: next } = await this.authedFetch(
        activeSession,
        `/v1/vaults/${encodeURIComponent(activeSession.vaultId)}/pull?sinceSeq=${cursor}&limit=400`,
        { method: 'GET' },
        onSessionUpdated
      );
      activeSession = next;
      if (!res.ok) {
        throw new Error(`拉取同步记录失败 (HTTP ${res.status})`);
      }
      const data = (await res.json()) as PullResponse & { minRetainedSeq?: number };
      const minRetainedSeq = typeof data.minRetainedSeq === 'number' ? data.minRetainedSeq : 0;
      const historyGapDetected =
        cursor > 0 &&
        !historyResetRetried &&
        ((minRetainedSeq > 1 && cursor + 1 < minRetainedSeq) || data.latestSeq < cursor);
      if (historyGapDetected) {
        historyResetRetried = true;
        cursor = 0;
        working = createEmptyCachedVault(session.syncTargetKey);
        continue;
      }
      if (data.ops.length > 0) {
        const decryptedOps = await this.decryptBatchOps(activeSession, data.ops);
        const prevCursor = cursor;
        for (const op of decryptedOps) {
          try {
            this.clock.receive(op.hlc);
          } catch {
            // tolerate legacy HLC format
          }
        }
        working = materializeSyncOps(working, decryptedOps);
        cursor = working.lastPulledSeq ?? cursor;
        totalPulled += decryptedOps.length;
        if (cursor <= prevCursor) {
          break;
        }
      } else {
        cursor = Math.max(cursor, data.latestSeq);
        working = { ...working, lastPulledSeq: cursor };
        break;
      }
      hasMore = data.hasMore && data.ops.length > 0;
    }

    return { vault: working, pulledOps: totalPulled, session: activeSession };
  }

  async uploadBlob(
    session: CloudSyncSession,
    bytes: Uint8Array,
    mime: string,
    onSessionUpdated?: (next: CloudSyncSession) => void
  ): Promise<{ blobId: string; session: CloudSyncSession }> {
    const plainBlobId = await safeSha256Hex(bytes);
    const keyring = await this.getSessionKeyring(session);
    const keys = keyring?.primary ?? null;
    const remoteBlobId = keys ? await computeBlobLookupId(keys.macKey, plainBlobId) : plainBlobId;

    const head = await this.authedFetch(
      session,
      `/v1/vaults/${encodeURIComponent(session.vaultId)}/blobs/${encodeURIComponent(remoteBlobId)}`,
      { method: 'HEAD', redirect: 'manual' },
      onSessionUpdated
    );
    let active = head.session;
    if (head.res.ok) return { blobId: plainBlobId, session: active };

    let bodyBytes = bytes;
    let mimeHeader = mime || 'application/octet-stream';
    if (keys) {
      const enc = await encryptPayload(keys.encKey, bytes);
      const nonceBytes = base64ToBytes(enc.nonce);
      const ctBytes = base64ToBytes(enc.ciphertext);
      bodyBytes = new Uint8Array(nonceBytes.byteLength + ctBytes.byteLength);
      bodyBytes.set(nonceBytes, 0);
      bodyBytes.set(ctBytes, nonceBytes.byteLength);
      mimeHeader = 'application/octet-stream';
    }
    const bodySha256 = await safeSha256Hex(bodyBytes);

    const put = await this.authedFetch(
      active,
      `/v1/vaults/${encodeURIComponent(active.vaultId)}/blobs/${encodeURIComponent(remoteBlobId)}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-cure-mime': mimeHeader,
          'x-cure-e2ee': keys ? '1' : '0',
          'x-cure-sha256': bodySha256
        },
        body: bodyBytes as BodyInit,
        redirect: 'manual'
      },
      onSessionUpdated
    );
    active = put.session;
    if (put.res.status === 307 || put.res.status === 308 || put.res.status === 302) {
      const loc = put.res.headers.get('location');
      if (!loc) throw new Error('附件预签名重定向地址缺失');
      const s3Res = await this.fetchImpl(loc, {
        method: 'PUT',
        headers: { 'Content-Type': mimeHeader },
        body: bodyBytes as BodyInit
      });
      if (!s3Res.ok) throw new Error(`对象存储上传失败 (${s3Res.status})`);
      return { blobId: plainBlobId, session: active };
    }
    if (!put.res.ok) throw new Error(`附件上传失败 (${put.res.status})`);
    return { blobId: plainBlobId, session: active };
  }

  async downloadBlobVerified(
    session: CloudSyncSession,
    plainBlobId: string,
    onSessionUpdated?: (next: CloudSyncSession) => void
  ): Promise<{ bytes: Uint8Array; mime: string; session: CloudSyncSession }> {
    const normalizedId = plainBlobId.trim().toLowerCase();
    const keyring = await this.getSessionKeyring(session);
    const candidates = keyring
      ? await resolveMobileBlobLookupEntries(keyring, normalizedId)
      : [{ lookupId: normalizedId, keys: null }];

    let active = session;
    let res: Response | null = null;
    let matchedKeys = candidates[0]?.keys ?? null;
    let lastStatus = 404;

    for (const candidate of candidates) {
      const getAttempt = await this.authedFetch(
        active,
        `/v1/vaults/${encodeURIComponent(active.vaultId)}/blobs/${encodeURIComponent(candidate.lookupId)}`,
        { method: 'GET', redirect: 'manual' },
        onSessionUpdated
      );
      active = getAttempt.session;
      let attemptRes = getAttempt.res;
      if (attemptRes.status === 307 || attemptRes.status === 308 || attemptRes.status === 302) {
        const loc = attemptRes.headers.get('location');
        if (!loc) throw new Error('附件下载重定向地址缺失');
        attemptRes = await this.fetchImpl(loc, { method: 'GET' });
      }
      lastStatus = attemptRes.status;
      if (attemptRes.ok) {
        res = attemptRes;
        matchedKeys = candidate.keys;
        break;
      }
      if (attemptRes.status !== 404) {
        throw new Error(`附件下载失败 (HTTP ${attemptRes.status})`);
      }
    }

    if (!res || !res.ok) {
      throw new Error(`附件下载失败 (HTTP ${lastStatus})`);
    }

    let bytes = new Uint8Array(await res.arrayBuffer());
    if (matchedKeys) {
      if (bytes.byteLength <= 12) {
        throw new Error('加密附件数据不完整');
      }
      const nonce = bytes.subarray(0, 12);
      const ct = bytes.subarray(12);
      bytes = await decryptPayload(matchedKeys.encKey, bytesToBase64(nonce), bytesToBase64(ct));
    }

    const actualSha = await safeSha256Hex(bytes);
    if (/^[a-f0-9]{64}$/i.test(normalizedId) && actualSha !== normalizedId) {
      throw new Error('附件 SHA-256 摘要校验未通过');
    }

    const mime = res.headers.get('content-type') || 'application/octet-stream';
    return { bytes, mime, session: active };
  }

  connectStream(
    session: CloudSyncSession,
    onWakeup: () => void,
    options?: {
      getAccessToken?: () => string | null;
      onSessionUpdated?: (next: CloudSyncSession) => void;
    }
  ): void {
    this.disconnectStream();
    if (typeof WebSocket === 'undefined') return;
    let activeSession = session;
    const client = new VaultStreamClient({
      serverUrl: activeSession.serverUrl,
      vaultId: activeSession.vaultId,
      pathStyle: 'vault-stream',
      getAccessToken: () => options?.getAccessToken?.() ?? activeSession.accessToken,
      onSeqWakeup: () => onWakeup(),
      onAuthRefresh: async () => {
        const refreshed = await this.refreshSession(activeSession);
        if (!refreshed) return null;
        activeSession = refreshed;
        options?.onSessionUpdated?.(refreshed);
        return refreshed.accessToken;
      }
    });
    this.streamClient = client;
    client.start();
  }

  pauseStream(): void {
    this.streamClient?.pause();
  }

  resumeStream(): void {
    this.streamClient?.resume();
  }

  notifyOnline(): void {
    this.streamClient?.onOnline();
  }

  disconnectStream(): void {
    if (this.streamClient) {
      this.streamClient.stop();
      this.streamClient = null;
    }
  }
}

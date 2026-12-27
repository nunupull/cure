/**
 * `WebDavVaultClient` — Immutable append-only WebDAV vault client (`cure-vault-v1/`):
 * - Recursive `MKCOL` collection initialization & `manifest.json` bootstrap
 * - Per-device batch push (`ops/<sanitizedDeviceId>/<timestampMs>-<clientBatchId>.json`)
 * - Bounded-concurrency incremental pull sorted deterministically by HLC
 * - Optional AES-256-GCM zero-knowledge E2EE on ops & CAS blobs
 * - Content-addressed `blobs/<sha256>` upload & strict SHA-256 digest verification on download
 */

import type { SequencedOp, SyncPushOp } from './contracts';
import {
  base64ToBytes,
  bytesToBase64,
  computeBlobLookupId,
  decryptPayload,
  encryptPayload,
  type DerivedVaultKeys
} from './e2ee';
import {
  WebDavBatchFileSchema,
  WebDavSyncError,
  WebDavVaultManifestSchema,
  buildBasicAuthHeader,
  computeSha256Hex,
  type WebDavBatchFile,
  type WebDavConnectionConfig,
  type WebDavHttpResponse,
  type WebDavHttpTransport,
  type WebDavMethod,
  type WebDavVaultManifest
} from './webdavTypes';
import {
  WEBDAV_PROPFIND_XML_BODY,
  compareWebDavBatchKeys,
  formatWebDavBatchFilename,
  isValidMultistatusXml,
  normalizeWebDavEndpoint,
  parseBatchKeyParts,
  parseWebDavCursor,
  parseWebDavMultistatusXml,
  sanitizeWebDavDeviceId,
  serializeWebDavCursor,
  type NormalizedWebDavEndpoint,
  type WebDavDeviceCursorMap
} from './webdavXml';

const textDecoder = new TextDecoder();

function randomBatchId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  }
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomVaultId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `vault-${randomBatchId()}`;
}

export interface WebDavVaultClientOptions extends WebDavConnectionConfig {
  transport: WebDavHttpTransport;
  keys?: DerivedVaultKeys | null;
  opaqueE2eeBlobIds?: boolean;
  nowFn?: () => number;
}

export interface WebDavPushBatchResult {
  vaultId: string;
  sanitizedDeviceId: string;
  batchKey: string;
  acceptedCount: number;
}

export interface WebDavPullBatchesResult {
  vaultId: string | null;
  ops: SequencedOp[];
  nextCursor: WebDavDeviceCursorMap;
  serializedCursor: string;
  fetchedBatches: number;
  hasMore: boolean;
}

export class WebDavVaultClient {
  readonly endpoint: NormalizedWebDavEndpoint;
  private readonly transport: WebDavHttpTransport;
  private readonly authHeader: string;
  private readonly timeoutMs: number;
  private keys: DerivedVaultKeys | null;
  private readonly opaqueE2eeBlobIds: boolean;
  private readonly nowFn: () => number;
  private readonly ensuredCollections = new Set<string>();
  private readonly remoteMaxBatchTsByDevice = new Map<string, number>();
  private cachedManifest: WebDavVaultManifest | null = null;
  private lastIssuedBatchTs = 0;

  constructor(opts: WebDavVaultClientOptions) {
    this.endpoint = normalizeWebDavEndpoint(opts.url, opts.remotePath);
    this.transport = opts.transport;
    this.authHeader = buildBasicAuthHeader(opts.username.trim(), opts.password);
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.keys = opts.keys ?? null;
    this.opaqueE2eeBlobIds = opts.opaqueE2eeBlobIds ?? false;
    this.nowFn = opts.nowFn ?? Date.now;
  }

  setVaultKeys(keys: DerivedVaultKeys | null): void {
    this.keys = keys;
  }

  getVaultKeys(): DerivedVaultKeys | null {
    return this.keys;
  }

  private async send(
    method: WebDavMethod,
    url: string,
    headers?: Record<string, string>,
    body?: string | Uint8Array | null
  ): Promise<WebDavHttpResponse> {
    let res: WebDavHttpResponse;
    try {
      res = await this.transport.request({
        method,
        url,
        headers: {
          Authorization: this.authHeader,
          ...(headers ?? {})
        },
        body: body ?? null,
        timeoutMs: this.timeoutMs
      });
    } catch (err) {
      if (err instanceof WebDavSyncError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new WebDavSyncError('NETWORK_ERROR', `WebDAV 网络请求失败：${msg}`);
    }
    if (res.status === 401) {
      throw new WebDavSyncError(
        'AUTH_FAILED',
        'WebDAV 认证失败（HTTP 401），请检查用户名或应用专用密码',
        401
      );
    }
    if (res.status === 403) {
      throw new WebDavSyncError(
        'FORBIDDEN',
        'WebDAV 访问被拒绝（HTTP 403），请检查目录读写权限或应用密码范围',
        403
      );
    }
    if (res.status === 413) {
      throw new WebDavSyncError(
        'PAYLOAD_TOO_LARGE',
        'WebDAV 单次上传超出服务器大小限制（HTTP 413）',
        413
      );
    }
    return res;
  }

  async ensureCollection(collectionUrlNoTrailingSlash: string): Promise<void> {
    const cleanUrl = collectionUrlNoTrailingSlash.replace(/\/+$/, '');
    if (this.ensuredCollections.has(cleanUrl)) return;

    const parsed = new URL(cleanUrl);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      this.ensuredCollections.add(cleanUrl);
      return;
    }

    const slashUrl = `${cleanUrl}/`;
    const probe = await this.send(
      'PROPFIND',
      slashUrl,
      { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      WEBDAV_PROPFIND_XML_BODY
    );
    if (probe.status === 207 || probe.status === 200) {
      this.ensuredCollections.add(cleanUrl);
      return;
    }
    if (probe.status !== 404 && probe.status !== 409) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `检查 WebDAV 目录失败（HTTP ${probe.status}）`,
        probe.status
      );
    }

    const lastSlash = cleanUrl.lastIndexOf('/');
    const parentUrl = cleanUrl.slice(0, lastSlash);
    if (parentUrl.length >= this.endpoint.origin.length) {
      await this.ensureCollection(parentUrl);
    }

    const mk = await this.send('MKCOL', slashUrl);
    if (mk.status === 201 || mk.status === 200 || mk.status === 204 || mk.status === 405) {
      this.ensuredCollections.add(cleanUrl);
      return;
    }
    throw new WebDavSyncError(
      'WEBDAV_HTTP_ERROR',
      `创建 WebDAV 目录失败（HTTP ${mk.status}）`,
      mk.status
    );
  }

  async readManifest(): Promise<WebDavVaultManifest | null> {
    const url = `${this.endpoint.vaultRootUrl}/manifest.json`;
    const res = await this.send('GET', url, { Accept: 'application/json' });
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `读取远端文库清单失败（HTTP ${res.status}）`,
        res.status
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(textDecoder.decode(res.body));
    } catch {
      throw new WebDavSyncError('INVALID_MANIFEST', '远端 manifest.json 不是合法的 JSON 格式');
    }
    const parsed = WebDavVaultManifestSchema.safeParse(json);
    if (!parsed.success) {
      throw new WebDavSyncError('INVALID_MANIFEST', '远端 manifest.json 版本或格式不受支持');
    }
    this.cachedManifest = parsed.data;
    return parsed.data;
  }

  async ensureVaultInitialized(preferredVaultId?: string): Promise<WebDavVaultManifest> {
    if (this.cachedManifest) return this.cachedManifest;

    const existing = await this.readManifest();
    if (existing) {
      await this.ensureCollection(`${this.endpoint.vaultRootUrl}/ops`);
      await this.ensureCollection(`${this.endpoint.vaultRootUrl}/blobs`);
      return existing;
    }

    await this.ensureCollection(this.endpoint.vaultRootUrl);
    await this.ensureCollection(`${this.endpoint.vaultRootUrl}/ops`);
    await this.ensureCollection(`${this.endpoint.vaultRootUrl}/blobs`);

    const secondCheck = await this.readManifest();
    if (secondCheck) return secondCheck;

    const manifest: WebDavVaultManifest = {
      format: 'cure-webdav-v1',
      vaultId: preferredVaultId?.trim() || randomVaultId(),
      createdAt: Date.now()
    };
    const putRes = await this.send(
      'PUT',
      `${this.endpoint.vaultRootUrl}/manifest.json`,
      {
        'Content-Type': 'application/json; charset=utf-8',
        'If-None-Match': '*'
      },
      JSON.stringify(manifest, null, 2)
    );
    if (putRes.status === 412) {
      const concurrent = await this.readManifest();
      if (concurrent) return concurrent;
    }
    if (putRes.status < 200 || putRes.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `写入远端 manifest.json 失败（HTTP ${putRes.status}）`,
        putRes.status
      );
    }
    this.cachedManifest = manifest;
    return manifest;
  }

  private async encryptOutboundOps(ops: SyncPushOp[]): Promise<SyncPushOp[]> {
    const keys = this.keys;
    if (!keys) return ops;
    return Promise.all(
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

  private async decryptInboundOps(ops: SyncPushOp[]): Promise<SyncPushOp[]> {
    const out: SyncPushOp[] = [];
    for (const op of ops) {
      if (op.encryptionMode === 'e2ee') {
        if (!this.keys || !op.nonce) {
          throw new WebDavSyncError(
            'E2EE_REQUIRED',
            '远端包含端到端加密记录，请在同步设置中开启加密并输入对应口令'
          );
        }
        if (op.keyId && op.keyId !== this.keys.keyId) {
          throw new WebDavSyncError(
            'E2EE_KEY_MISMATCH',
            `加密口令或盐值不匹配（远端指纹 ${op.keyId}，当前本机指纹 ${this.keys.keyId}）`
          );
        }
        try {
          const plain = await decryptPayload(this.keys.encKey, op.nonce, op.payload);
          out.push({
            ...op,
            encryptionMode: 'none',
            keyId: null,
            nonce: null,
            payload: bytesToBase64(plain)
          });
        } catch {
          throw new WebDavSyncError('E2EE_DECRYPT_FAILED', '端到端加密口令不正确或远端密文已被篡改');
        }
      } else {
        out.push(op);
      }
    }
    return out;
  }

  async pushOps(
    deviceId: string,
    ops: SyncPushOp[],
    options?: { preferredVaultId?: string; knownLastBatchKey?: string }
  ): Promise<WebDavPushBatchResult> {
    const manifest = await this.ensureVaultInitialized(options?.preferredVaultId);
    const sanitizedDeviceId = sanitizeWebDavDeviceId(deviceId);
    if (ops.length === 0) {
      return {
        vaultId: manifest.vaultId,
        sanitizedDeviceId,
        batchKey: options?.knownLastBatchKey ?? '',
        acceptedCount: 0
      };
    }

    const deviceDirUrl = `${this.endpoint.vaultRootUrl}/ops/${encodeURIComponent(sanitizedDeviceId)}`;
    let remoteDeviceMaxTs = this.remoteMaxBatchTsByDevice.get(sanitizedDeviceId);
    if (remoteDeviceMaxTs === undefined) {
      const probeRes = await this.send(
        'PROPFIND',
        `${deviceDirUrl}/`,
        { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
        WEBDAV_PROPFIND_XML_BODY
      );
      if (probeRes.status === 207 || probeRes.status === 200) {
        this.ensuredCollections.add(deviceDirUrl);
        let maxFound = 0;
        for (const ent of parseWebDavMultistatusXml(
          textDecoder.decode(probeRes.body),
          `${deviceDirUrl}/`
        )) {
          if (!ent.isCollection && ent.name.endsWith('.json')) {
            const ts = parseBatchKeyParts(ent.name)?.timestampMs ?? 0;
            if (ts > maxFound) maxFound = ts;
          }
        }
        remoteDeviceMaxTs = maxFound;
      } else if (probeRes.status === 404 || probeRes.status === 409) {
        await this.ensureCollection(deviceDirUrl);
        remoteDeviceMaxTs = 0;
      } else {
        throw new WebDavSyncError(
          'WEBDAV_HTTP_ERROR',
          `检查设备增量目录失败（HTTP ${probeRes.status}）`,
          probeRes.status
        );
      }
      this.remoteMaxBatchTsByDevice.set(sanitizedDeviceId, remoteDeviceMaxTs);
    } else {
      await this.ensureCollection(deviceDirUrl);
    }

    let maxOpHlcWallMs = 0;
    for (const op of ops) {
      const colonIdx = op.hlc.indexOf(':');
      if (colonIdx > 0) {
        const parsedHlcWall = Number.parseInt(op.hlc.slice(0, colonIdx), 10);
        if (Number.isFinite(parsedHlcWall) && parsedHlcWall > maxOpHlcWallMs) {
          maxOpHlcWallMs = parsedHlcWall;
        }
      }
    }

    const prevKnownTs = options?.knownLastBatchKey
      ? (parseBatchKeyParts(options.knownLastBatchKey)?.timestampMs ?? 0)
      : 0;
    const timestampMs = Math.max(
      this.nowFn(),
      maxOpHlcWallMs,
      this.lastIssuedBatchTs + 1,
      prevKnownTs + 1,
      remoteDeviceMaxTs + 1
    );
    this.lastIssuedBatchTs = timestampMs;
    this.remoteMaxBatchTsByDevice.set(sanitizedDeviceId, timestampMs);

    const batchId = randomBatchId();
    const batchKey = formatWebDavBatchFilename(timestampMs, batchId);
    const outboundOps = await this.encryptOutboundOps(ops);

    const batchPayload: WebDavBatchFile = {
      format: 'cure-webdav-batch-v1',
      vaultId: manifest.vaultId,
      deviceId,
      batchId,
      createdAt: timestampMs,
      ops: outboundOps
    };

    const putRes = await this.send(
      'PUT',
      `${deviceDirUrl}/${encodeURIComponent(batchKey)}`,
      { 'Content-Type': 'application/json; charset=utf-8' },
      JSON.stringify(batchPayload)
    );
    if (putRes.status < 200 || putRes.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `上传增量操作批次失败（HTTP ${putRes.status}）`,
        putRes.status
      );
    }

    return {
      vaultId: manifest.vaultId,
      sanitizedDeviceId,
      batchKey,
      acceptedCount: ops.length
    };
  }

  async pullOps(
    cursorInput: string | WebDavDeviceCursorMap | null | undefined,
    options?: {
      maxBatches?: number;
      baseSeq?: number;
      skipBatchKeys?: ReadonlySet<string> | Record<string, ReadonlySet<string> | readonly string[]>;
    }
  ): Promise<WebDavPullBatchesResult> {
    const prevCursor =
      typeof cursorInput === 'string' || cursorInput == null
        ? parseWebDavCursor(cursorInput)
        : { ...cursorInput };
    const nextCursor: WebDavDeviceCursorMap = { ...prevCursor };

    const isSkippedBatch = (devId: string, batchKey: string): boolean => {
      const sk = options?.skipBatchKeys;
      if (!sk) return false;
      if ('has' in sk && typeof sk.has === 'function') {
        return sk.has(batchKey) || sk.has(`${devId}/${batchKey}`);
      }
      const rec = sk as Record<string, ReadonlySet<string> | readonly string[] | undefined>;
      const devEntry = rec[devId];
      if (!devEntry) return false;
      if (Array.isArray(devEntry)) {
        return devEntry.includes(batchKey);
      }
      return (devEntry as ReadonlySet<string>).has(batchKey);
    };

    const manifest = this.cachedManifest ?? (await this.readManifest());
    if (!manifest) {
      return {
        vaultId: null,
        ops: [],
        nextCursor,
        serializedCursor: serializeWebDavCursor(nextCursor),
        fetchedBatches: 0,
        hasMore: false
      };
    }

    const opsRootUrl = `${this.endpoint.vaultRootUrl}/ops/`;
    const opsPropRes = await this.send(
      'PROPFIND',
      opsRootUrl,
      { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      WEBDAV_PROPFIND_XML_BODY
    );
    if (opsPropRes.status === 404) {
      return {
        vaultId: manifest.vaultId,
        ops: [],
        nextCursor,
        serializedCursor: serializeWebDavCursor(nextCursor),
        fetchedBatches: 0,
        hasMore: false
      };
    }
    if (opsPropRes.status !== 207 && opsPropRes.status !== 200) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `列举 WebDAV ops 目录失败（HTTP ${opsPropRes.status}）`,
        opsPropRes.status
      );
    }

    const opsXml = textDecoder.decode(opsPropRes.body);
    if (!isValidMultistatusXml(opsXml)) {
      throw new WebDavSyncError('WEBDAV_HTTP_ERROR', 'WebDAV 服务器返回的 PROPFIND XML 格式无效');
    }
    const deviceDirs = parseWebDavMultistatusXml(opsXml, opsRootUrl)
      .filter((e) => e.isCollection)
      .sort((a, b) => a.name.localeCompare(b.name));

    interface PendingBatchRef {
      sanitizedDeviceId: string;
      batchKey: string;
      timestampMs: number;
      url: string;
    }
    const unseenBatches: PendingBatchRef[] = [];
    const maxSkippedByDevice = new Map<string, string>();

    for (const devDir of deviceDirs) {
      const devId = devDir.name;
      const devUrl = `${this.endpoint.vaultRootUrl}/ops/${encodeURIComponent(devId)}/`;
      const devRes = await this.send(
        'PROPFIND',
        devUrl,
        { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
        WEBDAV_PROPFIND_XML_BODY
      );
      if (devRes.status === 404) continue;
      if (devRes.status !== 207 && devRes.status !== 200) {
        throw new WebDavSyncError(
          'WEBDAV_HTTP_ERROR',
          `列举设备增量目录 ${devId} 失败（HTTP ${devRes.status}）`,
          devRes.status
        );
      }
      const lastSeen = prevCursor[devId];
      const candidateFiles = parseWebDavMultistatusXml(textDecoder.decode(devRes.body), devUrl)
        .filter((e) => !e.isCollection && e.name.endsWith('.json'))
        .map((e) => e.name)
        .filter((name) => !lastSeen || compareWebDavBatchKeys(name, lastSeen) > 0)
        .sort(compareWebDavBatchKeys);

      for (const batchKey of candidateFiles) {
        if (isSkippedBatch(devId, batchKey)) {
          const prevSkipped = maxSkippedByDevice.get(devId);
          if (!prevSkipped || compareWebDavBatchKeys(batchKey, prevSkipped) > 0) {
            maxSkippedByDevice.set(devId, batchKey);
          }
          continue;
        }
        const ts = parseBatchKeyParts(batchKey)?.timestampMs ?? 0;
        unseenBatches.push({
          sanitizedDeviceId: devId,
          batchKey,
          timestampMs: ts,
          url: `${this.endpoint.vaultRootUrl}/ops/${encodeURIComponent(devId)}/${encodeURIComponent(batchKey)}`
        });
      }
    }

    unseenBatches.sort((a, b) => {
      if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
      const cmpKey = compareWebDavBatchKeys(a.batchKey, b.batchKey);
      if (cmpKey !== 0) return cmpKey;
      return a.sanitizedDeviceId.localeCompare(b.sanitizedDeviceId);
    });

    const maxBatches = Math.max(1, options?.maxBatches ?? 50);
    const hasMore = unseenBatches.length > maxBatches;
    const slice = hasMore ? unseenBatches.slice(0, maxBatches) : unseenBatches;

    const CONCURRENCY = 4;
    const downloadedBatches: Array<{ ref: PendingBatchRef; file: WebDavBatchFile }> = new Array(
      slice.length
    );
    let nextIdx = 0;
    const worker = async (): Promise<void> => {
      while (nextIdx < slice.length) {
        const i = nextIdx++;
        const ref = slice[i]!;
        const getRes = await this.send('GET', ref.url, { Accept: 'application/json' });
        if (getRes.status < 200 || getRes.status >= 300) {
          throw new WebDavSyncError(
            'WEBDAV_HTTP_ERROR',
            `下载增量批次 ${ref.batchKey} 失败（HTTP ${getRes.status}）`,
            getRes.status
          );
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(textDecoder.decode(getRes.body));
        } catch {
          throw new WebDavSyncError('INVALID_BATCH', `远端增量批次 ${ref.batchKey} JSON 已损坏`);
        }
        const validated = WebDavBatchFileSchema.safeParse(parsedJson);
        if (!validated.success) {
          throw new WebDavSyncError('INVALID_BATCH', `远端增量批次 ${ref.batchKey} 数据结构不合法`);
        }
        downloadedBatches[i] = { ref, file: validated.data };
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, slice.length) }, () => worker())
    );

    const rawCollected: Array<{ op: SyncPushOp; createdAt: number }> = [];
    for (const item of downloadedBatches) {
      const prev = nextCursor[item.ref.sanitizedDeviceId];
      if (!prev || compareWebDavBatchKeys(item.ref.batchKey, prev) > 0) {
        nextCursor[item.ref.sanitizedDeviceId] = item.ref.batchKey;
      }
      const decryptedOps = await this.decryptInboundOps(item.file.ops);
      for (const op of decryptedOps) {
        rawCollected.push({ op, createdAt: item.file.createdAt });
      }
    }

    // Once all non-skipped unseen batches are drained (!hasMore), advance cursor over batches
    // uploaded by this client in the current cycle so future cycles do not re-download them.
    if (!hasMore) {
      for (const [devId, maxSkippedKey] of maxSkippedByDevice) {
        const cur = nextCursor[devId];
        if (!cur || compareWebDavBatchKeys(maxSkippedKey, cur) > 0) {
          nextCursor[devId] = maxSkippedKey;
        }
      }
    }

    const byClientOpId = new Map<string, { op: SyncPushOp; createdAt: number }>();
    for (const entry of rawCollected) {
      if (!byClientOpId.has(entry.op.clientOpId)) {
        byClientOpId.set(entry.op.clientOpId, entry);
      }
    }
    const sorted = [...byClientOpId.values()].sort((a, b) => {
      if (a.op.hlc !== b.op.hlc) return a.op.hlc < b.op.hlc ? -1 : 1;
      return a.op.clientOpId < b.op.clientOpId ? -1 : a.op.clientOpId > b.op.clientOpId ? 1 : 0;
    });

    const baseSeq = options?.baseSeq ?? 0;
    const ops: SequencedOp[] = sorted.map((entry, idx) => ({
      ...entry.op,
      seq: baseSeq + idx + 1,
      serverTime: entry.createdAt
    }));

    return {
      vaultId: manifest.vaultId,
      ops,
      nextCursor,
      serializedCursor: serializeWebDavCursor(nextCursor),
      fetchedBatches: slice.length,
      hasMore
    };
  }

  private async resolveRemoteBlobName(plainBlobId: string): Promise<string> {
    const normalized = plainBlobId.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalized)) {
      throw new WebDavSyncError('BLOB_HASH_MISMATCH', `无效的附件 SHA-256 标识：${plainBlobId}`);
    }
    if (this.keys && this.opaqueE2eeBlobIds) {
      return computeBlobLookupId(this.keys.macKey, normalized);
    }
    return normalized;
  }

  async hasRemoteBlob(plainBlobId: string): Promise<boolean> {
    const remoteName = await this.resolveRemoteBlobName(plainBlobId);
    const url = `${this.endpoint.vaultRootUrl}/blobs/${remoteName}`;
    const res = await this.send('HEAD', url);
    if (res.status === 404) return false;
    return res.status >= 200 && res.status < 300;
  }

  async uploadBlob(plainBlobId: string, plainBytes: Uint8Array): Promise<void> {
    const expectedSha = plainBlobId.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new WebDavSyncError('BLOB_HASH_MISMATCH', `无效的附件 SHA-256 标识：${plainBlobId}`);
    }
    const localSha = await computeSha256Hex(plainBytes);
    if (localSha !== expectedSha) {
      throw new WebDavSyncError(
        'BLOB_HASH_MISMATCH',
        `本地附件摘要不匹配（期望 ${expectedSha}，实际 ${localSha}）`
      );
    }

    await this.ensureVaultInitialized();
    if (await this.hasRemoteBlob(expectedSha)) return;

    let uploadBytes: Uint8Array = plainBytes;
    if (this.keys) {
      const enc = await encryptPayload(this.keys.encKey, plainBytes);
      const nonceBytes = base64ToBytes(enc.nonce);
      const ctBytes = base64ToBytes(enc.ciphertext);
      uploadBytes = new Uint8Array(nonceBytes.byteLength + ctBytes.byteLength);
      uploadBytes.set(nonceBytes, 0);
      uploadBytes.set(ctBytes, nonceBytes.byteLength);
    }

    const remoteName = await this.resolveRemoteBlobName(expectedSha);
    const putRes = await this.send(
      'PUT',
      `${this.endpoint.vaultRootUrl}/blobs/${remoteName}`,
      { 'Content-Type': 'application/octet-stream' },
      uploadBytes
    );
    if (putRes.status < 200 || putRes.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `上传附件 ${expectedSha.slice(0, 12)} 失败（HTTP ${putRes.status}）`,
        putRes.status
      );
    }
  }

  async downloadBlob(plainBlobId: string): Promise<Uint8Array | null> {
    const expectedSha = plainBlobId.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new WebDavSyncError('BLOB_HASH_MISMATCH', `无效的附件 SHA-256 标识：${plainBlobId}`);
    }
    const remoteName = await this.resolveRemoteBlobName(expectedSha);
    const getRes = await this.send('GET', `${this.endpoint.vaultRootUrl}/blobs/${remoteName}`);
    if (getRes.status === 404) return null;
    if (getRes.status < 200 || getRes.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `下载附件 ${expectedSha.slice(0, 12)} 失败（HTTP ${getRes.status}）`,
        getRes.status
      );
    }

    let plainBytes = getRes.body;
    if (this.keys) {
      if (plainBytes.byteLength <= 12) {
        throw new WebDavSyncError(
          'E2EE_DECRYPT_FAILED',
          `远端加密附件 ${expectedSha.slice(0, 12)} 长度异常或已损坏`
        );
      }
      const nonce = plainBytes.subarray(0, 12);
      const ct = plainBytes.subarray(12);
      try {
        plainBytes = await decryptPayload(
          this.keys.encKey,
          bytesToBase64(nonce),
          bytesToBase64(ct)
        );
      } catch {
        throw new WebDavSyncError(
          'E2EE_DECRYPT_FAILED',
          `加密附件 ${expectedSha.slice(0, 12)} 解密校验失败（口令不匹配或文件已被篡改）`
        );
      }
    }

    const actualSha = await computeSha256Hex(plainBytes);
    if (actualSha !== expectedSha) {
      throw new WebDavSyncError(
        'BLOB_HASH_MISMATCH',
        `远端附件 ${expectedSha.slice(0, 12)} SHA-256 摘要校验失败（期望 ${expectedSha}，实际 ${actualSha}）`
      );
    }
    return plainBytes;
  }
}

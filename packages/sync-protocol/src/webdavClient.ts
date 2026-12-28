/**
 * `WebDavVaultClient` — Immutable append-only WebDAV vault client (`cure-vault-v1/`):
 * - Recursive `MKCOL` collection initialization & `manifest.json` bootstrap
 * - Per-device batch push (`ops/<sanitizedDeviceId>/<timestampMs>-<clientBatchId>.json`)
 *   + lightweight `heads/<sanitizedDeviceId>.json` index to avoid `O(1 + D)` idle `PROPFIND` storms
 * - `HTTP 429` / `503` (`Retry-After` + jittered backoff) & Nutstore concurrency=1 auto-throttling
 * - Optional AES-256-GCM E2EE ops & HMAC-indexed CAS blobs (with `v0.3.0` plaintext-name fallback)
 * - Strict SHA-256 digest verification on every attachment upload & download
 */

import type { SequencedOp, SyncPushOp } from './contracts';
import { normalizeVaultKeyring, type DerivedVaultKeys, type VaultKeyringInput } from './e2ee';
import { VAULT_CHECKPOINT_REL_PATH, mergeAndSerializeCheckpoint, mergeCheckpointWatermarks, parseAndDecryptCheckpoint, type CompactCheckpointOptions, type VaultCheckpointFile } from './vaultCheckpoints';
import { dedupeAndSequenceInboundOps, decryptVaultInboundOps, encryptVaultOutboundOps, extractMaxHlcWallMs, isBatchKeySkipped, packCasBlobForUpload, resolveCasBlobLookupNames, unpackAndVerifyCasBlobDownload, type BatchSkipSetInput } from './vaultCryptoHelpers';
import { computeWebDavBackoffMs, isNutstoreWebDavUrl, probeWebDavHeadChanges, serializeWebDavDeviceHead, sleepMs, type WebDavHeadCacheEntry, type WebDavRetryPolicy } from './webdavHeadsAndRetry';
import { WebDavBatchFileSchema, WebDavSyncError, WebDavVaultManifestSchema, buildBasicAuthHeader, type WebDavBatchFile, type WebDavConnectionConfig, type WebDavHttpResponse, type WebDavHttpTransport, type WebDavMethod, type WebDavVaultManifest } from './webdavTypes';
import { WEBDAV_PROPFIND_XML_BODY, compareWebDavBatchKeys, formatWebDavBatchFilename, isValidMultistatusXml, normalizeWebDavEndpoint, parseBatchKeyParts, parseWebDavCursor, parseWebDavMultistatusXml, sanitizeWebDavDeviceId, serializeWebDavCursor, type NormalizedWebDavEndpoint, type WebDavDeviceCursorMap } from './webdavXml';

export * from './webdavHeadsAndRetry';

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
  keys?: VaultKeyringInput;
  previousKeys?: ReadonlyArray<DerivedVaultKeys>;
  opaqueE2eeBlobIds?: boolean;
  nowFn?: () => number;
  maxConcurrency?: number;
  retryPolicy?: WebDavRetryPolicy;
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
  usedCheckpoint?: boolean;
  hasMore: boolean;
}

export class WebDavVaultClient {
  readonly endpoint: NormalizedWebDavEndpoint;
  private readonly transport: WebDavHttpTransport;
  private readonly authHeader: string;
  private readonly timeoutMs: number;
  private keys: VaultKeyringInput;
  private readonly opaqueE2eeBlobIds: boolean;
  private readonly nowFn: () => number;
  private readonly concurrency: number;
  private readonly retryPolicy: WebDavRetryPolicy | undefined;
  private readonly ensuredCollections = new Set<string>();
  private readonly remoteMaxBatchTsByDevice = new Map<string, number>();
  private readonly cachedHeadByDevice = new Map<string, WebDavHeadCacheEntry>();
  private readonly lastWrittenHeadBytesByDevice = new Map<string, number>();
  private legacyHeadlessDevicesKnown = true;
  private idleFastPollsSinceFullScan = 0;
  private cachedManifest: WebDavVaultManifest | null = null;
  private lastIssuedBatchTs = 0;

  constructor(opts: WebDavVaultClientOptions) {
    this.endpoint = normalizeWebDavEndpoint(opts.url, opts.remotePath);
    this.transport = opts.transport;
    this.authHeader = buildBasicAuthHeader(opts.username.trim(), opts.password);
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.keys = normalizeVaultKeyring(opts.keys ?? null, opts.previousKeys);
    this.opaqueE2eeBlobIds = opts.opaqueE2eeBlobIds ?? true;
    this.nowFn = opts.nowFn ?? Date.now;
    this.concurrency = Math.max(
      1,
      opts.maxConcurrency ?? (isNutstoreWebDavUrl(this.endpoint.origin) ? 1 : 4)
    );
    this.retryPolicy = opts.retryPolicy;
  }

  setVaultKeys(keys: VaultKeyringInput, previousKeys?: ReadonlyArray<DerivedVaultKeys>): void {
    this.keys = normalizeVaultKeyring(keys, previousKeys);
  }

  getVaultKeys(): DerivedVaultKeys | null {
    return normalizeVaultKeyring(this.keys)?.primary ?? null;
  }

  private async send(
    method: WebDavMethod,
    url: string,
    headers?: Record<string, string>,
    body?: string | Uint8Array | null
  ): Promise<WebDavHttpResponse> {
    const maxRetries = Math.max(0, this.retryPolicy?.maxRetries ?? 3);
    for (let attempt = 0; ; attempt++) {
      let res: WebDavHttpResponse;
      try {
        res = await this.transport.request({
          method,
          url,
          headers: { Authorization: this.authHeader, ...(headers ?? {}) },
          body: body ?? null,
          timeoutMs: this.timeoutMs
        });
      } catch (err) {
        if (err instanceof WebDavSyncError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        throw new WebDavSyncError('NETWORK_ERROR', `WebDAV 网络请求失败：${msg}`);
      }

      if (res.status === 429 || res.status === 503) {
        if (attempt < maxRetries) {
          await sleepMs(
            computeWebDavBackoffMs(attempt, res.headers, this.retryPolicy, this.nowFn())
          );
          continue;
        }
        throw new WebDavSyncError(
          'RATE_LIMITED',
          `WebDAV 请求过于频繁触发服务端限流（HTTP ${res.status}），请稍后重试`,
          res.status
        );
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
    const res = await this.send('GET', `${this.endpoint.vaultRootUrl}/manifest.json`, {
      Accept: 'application/json'
    });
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
    await this.ensureCollection(`${this.endpoint.vaultRootUrl}/heads`);

    const secondCheck = await this.readManifest();
    if (secondCheck) return secondCheck;

    const manifest: WebDavVaultManifest = {
      format: 'cure-webdav-v1',
      vaultId: preferredVaultId?.trim() || randomVaultId(),
      createdAt: this.nowFn()
    };
    const putRes = await this.send(
      'PUT',
      `${this.endpoint.vaultRootUrl}/manifest.json`,
      { 'Content-Type': 'application/json; charset=utf-8', 'If-None-Match': '*' },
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

  private async writeDeviceHeadHint(
    sanitizedDeviceId: string,
    latestBatchKey: string,
    updatedAt: number
  ): Promise<void> {
    try {
      const headsDir = `${this.endpoint.vaultRootUrl}/heads`;
      await this.ensureCollection(headsDir);
      const prevLen = this.lastWrittenHeadBytesByDevice.get(sanitizedDeviceId);
      const { json, byteLength } = serializeWebDavDeviceHead(
        { sanitizedDeviceId, latestBatchKey, updatedAt },
        prevLen
      );
      const putRes = await this.send(
        'PUT',
        `${headsDir}/${encodeURIComponent(`${sanitizedDeviceId}.json`)}`,
        { 'Content-Type': 'application/json; charset=utf-8' },
        json
      );
      if (putRes.status >= 200 && putRes.status < 300) {
        this.lastWrittenHeadBytesByDevice.set(sanitizedDeviceId, byteLength);
        this.cachedHeadByDevice.set(sanitizedDeviceId, { signature: null, latestBatchKey });
      }
    } catch {
      // Best-effort index hint; authoritative op batches live under `ops/<deviceId>/`
    }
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

    const maxOpHlcWallMs = extractMaxHlcWallMs(ops);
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
    const outboundOps = await encryptVaultOutboundOps(ops, this.keys);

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

    await this.writeDeviceHeadHint(sanitizedDeviceId, batchKey, timestampMs);
    return { vaultId: manifest.vaultId, sanitizedDeviceId, batchKey, acceptedCount: ops.length };
  }

  private async fetchRawCheckpointWithEtag(): Promise<{
    parsed: { checkpoint: VaultCheckpointFile; plaintextOps: SyncPushOp[] };
    etag: string | null;
  } | null> {
    const res = await this.send('GET', `${this.endpoint.vaultRootUrl}/${VAULT_CHECKPOINT_REL_PATH}`, {
      Accept: 'application/json'
    });
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new WebDavSyncError('WEBDAV_HTTP_ERROR', `读取 WebDAV 检查点失败（HTTP ${res.status}）`, res.status);
    }
    const rawEtag = res.headers['etag']?.trim() ?? '';
    const strongEtag = rawEtag && !/^W\//i.test(rawEtag) ? rawEtag : null;
    const parsed = await parseAndDecryptCheckpoint(res.body, this.keys, 'WebDAV');
    return { parsed, etag: strongEtag };
  }

  async readCheckpoint(): Promise<{ checkpoint: VaultCheckpointFile; plaintextOps: SyncPushOp[] } | null> {
    const fetched = await this.fetchRawCheckpointWithEtag();
    return fetched ? fetched.parsed : null;
  }

  async writeCheckpoint(params: {
    ops: readonly SyncPushOp[];
    coveredThroughByDevice: WebDavDeviceCursorMap;
    preferredVaultId?: string;
    compactOptions?: CompactCheckpointOptions;
  }): Promise<VaultCheckpointFile> {
    const manifest = await this.ensureVaultInitialized(params.preferredVaultId);
    await this.ensureCollection(`${this.endpoint.vaultRootUrl}/checkpoints`);

    for (let attempt = 0; attempt < 2; attempt++) {
      const existing = await this.fetchRawCheckpointWithEtag().catch(() => null);
      const { checkpoint, json } = await mergeAndSerializeCheckpoint({
        vaultId: manifest.vaultId,
        coveredThroughByDevice: params.coveredThroughByDevice,
        plaintextOps: params.ops,
        existingCheckpoint: existing?.parsed ?? null,
        keys: this.keys,
        nowMs: this.nowFn(),
        compactOptions: params.compactOptions
      });
      const putHeaders: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };
      if (existing?.etag) putHeaders['If-Match'] = existing.etag;
      const putRes = await this.send('PUT', `${this.endpoint.vaultRootUrl}/${VAULT_CHECKPOINT_REL_PATH}`, putHeaders, json);
      if (putRes.status === 412 && attempt === 0) continue;
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new WebDavSyncError('WEBDAV_HTTP_ERROR', `写入 WebDAV 检查点失败（HTTP ${putRes.status}）`, putRes.status);
      }
      return checkpoint;
    }
    throw new WebDavSyncError('WEBDAV_HTTP_ERROR', '写入 WebDAV 检查点失败（并发冲突重试耗尽）', 412);
  }

  async pullOps(
    cursorInput: string | WebDavDeviceCursorMap | null | undefined,
    options?: {
      maxBatches?: number;
      baseSeq?: number;
      skipBatchKeys?: BatchSkipSetInput;
      ignoreCheckpoint?: boolean;
    }
  ): Promise<WebDavPullBatchesResult> {
    let prevCursor =
      typeof cursorInput === 'string' || cursorInput == null
        ? parseWebDavCursor(cursorInput)
        : { ...cursorInput };
    let nextCursor: WebDavDeviceCursorMap = { ...prevCursor };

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

    const checkpointCollected: Array<{ op: SyncPushOp; createdAt: number }> = [];
    if (Object.keys(prevCursor).length === 0 && !options?.ignoreCheckpoint) {
      const cp = await this.readCheckpoint();
      if (cp) {
        prevCursor = mergeCheckpointWatermarks(prevCursor, cp.checkpoint.coveredThroughByDevice);
        nextCursor = { ...prevCursor };
        for (const op of cp.plaintextOps) checkpointCollected.push({ op, createdAt: cp.checkpoint.createdAt });
      }
    }

    const headProbe = await probeWebDavHeadChanges({
      vaultRootUrl: this.endpoint.vaultRootUrl,
      prevCursor,
      cachedHeadByDevice: this.cachedHeadByDevice,
      send: (method, url, headers, body) => this.send(method, url, headers, body)
    });
    const forceFullDeviceScan = this.idleFastPollsSinceFullScan >= 8;
    if (
      checkpointCollected.length === 0 &&
      headProbe.supported &&
      !this.legacyHeadlessDevicesKnown &&
      !forceFullDeviceScan &&
      headProbe.candidateDevices.size === 0
    ) {
      this.idleFastPollsSinceFullScan += 1;
      return {
        vaultId: manifest.vaultId,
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

    if (forceFullDeviceScan) {
      this.idleFastPollsSinceFullScan = 0;
    }

    interface PendingBatchRef {
      sanitizedDeviceId: string;
      batchKey: string;
      timestampMs: number;
      url: string;
    }
    const unseenBatches: PendingBatchRef[] = [];
    const maxSkippedByDevice = new Map<string, string>();
    let skippedAnyDeviceViaHeadCache = false;

    for (const devDir of deviceDirs) {
      const devId = devDir.name;
      if (
        !forceFullDeviceScan &&
        headProbe.supported &&
        this.cachedHeadByDevice.has(devId) &&
        !headProbe.candidateDevices.has(devId)
      ) {
        skippedAnyDeviceViaHeadCache = true;
        continue;
      }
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
      const allBatchNames = parseWebDavMultistatusXml(textDecoder.decode(devRes.body), devUrl)
        .filter((e) => !e.isCollection && e.name.endsWith('.json'))
        .map((e) => e.name)
        .sort(compareWebDavBatchKeys);

      if (allBatchNames.length > 0 && headProbe.probedHeadSigs.has(devId)) {
        this.cachedHeadByDevice.set(devId, {
          signature: headProbe.probedHeadSigs.get(devId) ?? null,
          latestBatchKey: allBatchNames[allBatchNames.length - 1]!
        });
      }

      const lastSeen = prevCursor[devId];
      const candidateFiles = allBatchNames.filter(
        (name) => !lastSeen || compareWebDavBatchKeys(name, lastSeen) > 0
      );

      for (const batchKey of candidateFiles) {
        if (isBatchKeySkipped(devId, batchKey, options?.skipBatchKeys)) {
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

    if (skippedAnyDeviceViaHeadCache) {
      this.idleFastPollsSinceFullScan += 1;
    } else if (!forceFullDeviceScan) {
      this.idleFastPollsSinceFullScan = 0;
    }

    this.legacyHeadlessDevicesKnown =
      !headProbe.supported || deviceDirs.some((d) => !headProbe.probedHeadSigs.has(d.name));

    unseenBatches.sort((a, b) => {
      if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
      const cmpKey = compareWebDavBatchKeys(a.batchKey, b.batchKey);
      if (cmpKey !== 0) return cmpKey;
      return a.sanitizedDeviceId.localeCompare(b.sanitizedDeviceId);
    });

    const maxBatches = Math.max(1, options?.maxBatches ?? 50);
    const hasMore = unseenBatches.length > maxBatches;
    const slice = hasMore ? unseenBatches.slice(0, maxBatches) : unseenBatches;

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
      Array.from({ length: Math.min(this.concurrency, slice.length) }, () => worker())
    );

    const rawCollected: Array<{ op: SyncPushOp; createdAt: number }> = [...checkpointCollected];
    for (const item of downloadedBatches) {
      const prev = nextCursor[item.ref.sanitizedDeviceId];
      if (!prev || compareWebDavBatchKeys(item.ref.batchKey, prev) > 0) {
        nextCursor[item.ref.sanitizedDeviceId] = item.ref.batchKey;
      }
      const decryptedOps = await decryptVaultInboundOps(item.file.ops, this.keys, 'WebDAV');
      for (const op of decryptedOps) rawCollected.push({ op, createdAt: item.file.createdAt });
    }

    if (!hasMore) {
      for (const [devId, maxSkippedKey] of maxSkippedByDevice) {
        const cur = nextCursor[devId];
        if (!cur || compareWebDavBatchKeys(maxSkippedKey, cur) > 0) {
          nextCursor[devId] = maxSkippedKey;
        }
      }
    }

    const ops = dedupeAndSequenceInboundOps(rawCollected, options?.baseSeq ?? 0);
    const usedCheckpoint = checkpointCollected.length > 0;
    return {
      vaultId: manifest.vaultId,
      ops,
      nextCursor,
      serializedCursor: serializeWebDavCursor(nextCursor),
      fetchedBatches: slice.length + (usedCheckpoint ? 1 : 0),
      usedCheckpoint,
      hasMore
    };
  }

  async hasRemoteBlob(plainBlobId: string): Promise<boolean> {
    const { primaryName, fallbackNames } = await resolveCasBlobLookupNames(
      plainBlobId,
      this.keys,
      this.opaqueE2eeBlobIds
    );
    for (const candidateName of [primaryName, ...fallbackNames]) {
      const res = await this.send('HEAD', `${this.endpoint.vaultRootUrl}/blobs/${candidateName}`);
      if (res.status >= 200 && res.status < 300) return true;
      if (res.status !== 404) break;
    }
    return false;
  }

  async uploadBlob(plainBlobId: string, plainBytes: Uint8Array): Promise<void> {
    const { expectedSha, primaryName } = await resolveCasBlobLookupNames(
      plainBlobId,
      this.keys,
      this.opaqueE2eeBlobIds
    );
    await this.ensureVaultInitialized();
    const headPrimary = await this.send(
      'HEAD',
      `${this.endpoint.vaultRootUrl}/blobs/${primaryName}`
    );
    if (headPrimary.status >= 200 && headPrimary.status < 300) return;

    const uploadBytes = await packCasBlobForUpload(expectedSha, plainBytes, this.keys);
    const putRes = await this.send(
      'PUT',
      `${this.endpoint.vaultRootUrl}/blobs/${primaryName}`,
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
    const { expectedSha, primaryName, fallbackNames } = await resolveCasBlobLookupNames(
      plainBlobId,
      this.keys,
      this.opaqueE2eeBlobIds
    );
    let getRes: WebDavHttpResponse | null = null;
    for (const candidateName of [primaryName, ...fallbackNames]) {
      getRes = await this.send('GET', `${this.endpoint.vaultRootUrl}/blobs/${candidateName}`);
      if (getRes.status !== 404) break;
    }
    if (!getRes || getRes.status === 404) return null;
    if (getRes.status < 200 || getRes.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `下载附件 ${expectedSha.slice(0, 12)} 失败（HTTP ${getRes.status}）`,
        getRes.status
      );
    }
    return unpackAndVerifyCasBlobDownload(expectedSha, getRes.body, this.keys, 'WebDAV');
  }
}

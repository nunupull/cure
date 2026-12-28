/**
 * `S3VaultClient` — Serverless S3-Compatible Direct Sync Vault Client:
 * - Runs Cure's chunked HLC/Yjs op-log + CAS attachments directly over Cloudflare R2, MinIO,
 *   Aliyun OSS, Backblaze B2, or AWS S3 using WebCrypto AWS SigV4.
 * - Uses `ListObjectsV2` `delimiter=/` + `start-after=<lastSeenKey>` for `O(unseen)` server-side incremental pull.
 * - Supports optional AES-256-GCM E2EE ops & HMAC-indexed CAS blobs and strict SHA-256 verification.
 */

import { z } from 'zod';
import type { SequencedOp, SyncPushOp } from './contracts';
import { normalizeVaultKeyring, type DerivedVaultKeys, type VaultKeyringInput } from './e2ee';
import {
  VAULT_CHECKPOINT_REL_PATH,
  mergeAndSerializeCheckpoint,
  mergeCheckpointWatermarks,
  parseAndDecryptCheckpoint,
  type CompactCheckpointOptions,
  type VaultCheckpointFile
} from './vaultCheckpoints';
import {
  buildSignedS3HttpRequest,
  normalizeS3Endpoint,
  parseS3ListObjectsV2Xml,
  type NormalizedS3Endpoint,
  type S3ConnectionConfig,
  type S3HttpMethod,
  type S3HttpResponse,
  type S3HttpTransport
} from './s3SigV4';
import {
  dedupeAndSequenceInboundOps,
  decryptVaultInboundOps,
  encryptVaultOutboundOps,
  extractMaxHlcWallMs,
  isBatchKeySkipped,
  packCasBlobForUpload,
  resolveCasBlobLookupNames,
  unpackAndVerifyCasBlobDownload,
  type BatchSkipSetInput
} from './vaultCryptoHelpers';
import { computeWebDavBackoffMs, sleepMs, type WebDavRetryPolicy } from './webdavHeadsAndRetry';
import {
  WebDavBatchFileSchema,
  WebDavSyncError,
  computeSha256Hex,
  type WebDavBatchFile,
  type WebDavLocalSyncStore
} from './webdavTypes';
import {
  compareWebDavBatchKeys,
  formatWebDavBatchFilename,
  parseBatchKeyParts,
  parseWebDavCursor,
  sanitizeWebDavDeviceId,
  serializeWebDavCursor,
  type WebDavDeviceCursorMap
} from './webdavXml';

export const S3VaultManifestSchema = z.object({
  format: z.enum(['cure-s3-v1', 'cure-webdav-v1']),
  vaultId: z.string().min(1).max(128),
  createdAt: z.number().int().nonnegative()
});
export type S3VaultManifest = z.infer<typeof S3VaultManifestSchema>;

export type S3LocalSyncStore = WebDavLocalSyncStore;

export interface S3VaultClientOptions extends S3ConnectionConfig {
  transport: S3HttpTransport;
  keys?: VaultKeyringInput;
  previousKeys?: ReadonlyArray<DerivedVaultKeys>;
  opaqueE2eeBlobIds?: boolean;
  nowFn?: () => number;
  maxConcurrency?: number;
  retryPolicy?: WebDavRetryPolicy;
}

export interface S3PushBatchResult {
  vaultId: string;
  sanitizedDeviceId: string;
  batchKey: string;
  acceptedCount: number;
}

export interface S3PullBatchesResult {
  vaultId: string | null;
  ops: SequencedOp[];
  nextCursor: WebDavDeviceCursorMap;
  serializedCursor: string;
  fetchedBatches: number;
  usedCheckpoint?: boolean;
  hasMore: boolean;
}

const textDecoder = new TextDecoder();

function randomIdHex(byteLen = 8): string {
  const bytes = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomVaultUuid(): string {
  return typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `vault-${randomIdHex(8)}`;
}

export class S3VaultClient {
  readonly endpoint: NormalizedS3Endpoint;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly transport: S3HttpTransport;
  private readonly timeoutMs: number;
  private keys: VaultKeyringInput;
  private readonly opaqueE2eeBlobIds: boolean;
  private readonly nowFn: () => number;
  private readonly concurrency: number;
  private readonly retryPolicy: WebDavRetryPolicy | undefined;
  private readonly remoteMaxBatchTsByDevice = new Map<string, number>();
  private cachedManifest: S3VaultManifest | null = null;
  private lastIssuedBatchTs = 0;

  constructor(opts: S3VaultClientOptions) {
    this.endpoint = normalizeS3Endpoint(opts);
    this.accessKeyId = opts.accessKeyId.trim();
    this.secretAccessKey = opts.secretAccessKey.trim();
    if (!this.accessKeyId || !this.secretAccessKey) {
      throw new Error('S3 Access Key ID 与 Secret Access Key 不能为空');
    }
    this.transport = opts.transport;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.keys = normalizeVaultKeyring(opts.keys ?? null, opts.previousKeys);
    this.opaqueE2eeBlobIds = opts.opaqueE2eeBlobIds ?? true;
    this.nowFn = opts.nowFn ?? Date.now;
    this.concurrency = Math.max(1, opts.maxConcurrency ?? 4);
    this.retryPolicy = opts.retryPolicy;
  }

  setVaultKeys(keys: VaultKeyringInput, previousKeys?: ReadonlyArray<DerivedVaultKeys>): void {
    this.keys = normalizeVaultKeyring(keys, previousKeys);
  }

  getVaultKeys(): DerivedVaultKeys | null {
    return normalizeVaultKeyring(this.keys)?.primary ?? null;
  }

  private async sendS3(params: {
    method: S3HttpMethod;
    objectKey?: string;
    query?: Record<string, string | undefined>;
    headers?: Record<string, string>;
    body?: string | Uint8Array | null;
  }): Promise<S3HttpResponse> {
    const maxRetries = Math.max(0, this.retryPolicy?.maxRetries ?? 3);
    for (let attempt = 0; ; attempt++) {
      const signed = await buildSignedS3HttpRequest({
        endpoint: this.endpoint,
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        method: params.method,
        objectKey: params.objectKey,
        query: params.query,
        headers: params.headers,
        body: params.body,
        now: new Date(this.nowFn())
      });
      let res: S3HttpResponse;
      try {
        res = await this.transport.request({
          method: params.method,
          url: signed.url,
          headers: signed.headers,
          body: signed.body,
          timeoutMs: this.timeoutMs
        });
      } catch (err) {
        if (err instanceof WebDavSyncError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        throw new WebDavSyncError('NETWORK_ERROR', `S3 对象存储网络请求失败：${msg}`);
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
          `S3 对象存储触发请求限流（HTTP ${res.status}），请稍后重试`,
          res.status
        );
      }
      if (res.status === 401 || res.status === 403) {
        const xmlBody = textDecoder.decode(res.body);
        const isSigErr = /SignatureDoesNotMatch|InvalidAccessKeyId/i.test(xmlBody);
        throw new WebDavSyncError(
          res.status === 401 || isSigErr ? 'AUTH_FAILED' : 'FORBIDDEN',
          isSigErr
            ? 'S3 密钥认证或签名失败（HTTP 403），请检查 AccessKey、SecretKey 与 Region 配置'
            : `S3 存储桶访问被拒绝（HTTP ${res.status}），请检查该密钥是否具备读写与列举权限`,
          res.status
        );
      }
      return res;
    }
  }

  private manifestObjectKey(): string {
    return `${this.endpoint.vaultPrefix}/manifest.json`;
  }

  async readManifest(): Promise<S3VaultManifest | null> {
    const res = await this.sendS3({
      method: 'GET',
      objectKey: this.manifestObjectKey(),
      headers: { Accept: 'application/json' }
    });
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `读取 S3 文库清单失败（HTTP ${res.status}）`,
        res.status
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(textDecoder.decode(res.body));
    } catch {
      throw new WebDavSyncError('INVALID_MANIFEST', 'S3 manifest.json 不是合法的 JSON 格式');
    }
    const parsed = S3VaultManifestSchema.safeParse(json);
    if (!parsed.success) {
      throw new WebDavSyncError('INVALID_MANIFEST', 'S3 manifest.json 版本或格式不受支持');
    }
    this.cachedManifest = parsed.data;
    return parsed.data;
  }

  async ensureVaultInitialized(preferredVaultId?: string): Promise<S3VaultManifest> {
    if (this.cachedManifest) return this.cachedManifest;
    const existing = await this.readManifest();
    if (existing) return existing;

    const manifest: S3VaultManifest = {
      format: 'cure-s3-v1',
      vaultId: preferredVaultId?.trim() || randomVaultUuid(),
      createdAt: this.nowFn()
    };
    const putRes = await this.sendS3({
      method: 'PUT',
      objectKey: this.manifestObjectKey(),
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'If-None-Match': '*'
      },
      body: JSON.stringify(manifest, null, 2)
    });
    if (putRes.status === 412 || putRes.status === 409) {
      const concurrent = await this.readManifest();
      if (concurrent) return concurrent;
    }
    if (putRes.status < 200 || putRes.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `初始化 S3 manifest.json 失败（HTTP ${putRes.status}）`,
        putRes.status
      );
    }
    this.cachedManifest = manifest;
    return manifest;
  }

  private async listAllKeysUnderPrefix(params: {
    prefix: string;
    delimiter?: string;
    startAfter?: string;
  }): Promise<{ keys: string[]; commonPrefixes: string[] }> {
    const keys: string[] = [];
    const commonPrefixes: string[] = [];
    let continuationToken: string | undefined;

    for (let page = 0; page < 100; page++) {
      const res = await this.sendS3({
        method: 'GET',
        query: {
          'list-type': '2',
          prefix: params.prefix,
          ...(params.delimiter ? { delimiter: params.delimiter } : {}),
          ...(!continuationToken && params.startAfter ? { 'start-after': params.startAfter } : {}),
          ...(continuationToken ? { 'continuation-token': continuationToken } : {}),
          'max-keys': '1000'
        }
      });
      if (res.status === 404) break;
      if (res.status < 200 || res.status >= 300) {
        throw new WebDavSyncError(
          'WEBDAV_HTTP_ERROR',
          `列举 S3 对象列表失败（HTTP ${res.status}）`,
          res.status
        );
      }
      const parsed = parseS3ListObjectsV2Xml(textDecoder.decode(res.body));
      for (const item of parsed.contents) keys.push(item.key);
      for (const cp of parsed.commonPrefixes) commonPrefixes.push(cp);
      if (!parsed.isTruncated || !parsed.nextContinuationToken) break;
      continuationToken = parsed.nextContinuationToken;
    }
    return { keys, commonPrefixes };
  }

  async pushOps(
    deviceId: string,
    ops: SyncPushOp[],
    options?: { preferredVaultId?: string; knownLastBatchKey?: string }
  ): Promise<S3PushBatchResult> {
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

    const devPrefix = `${this.endpoint.vaultPrefix}/ops/${sanitizedDeviceId}/`;
    let remoteMaxTs = this.remoteMaxBatchTsByDevice.get(sanitizedDeviceId);
    if (remoteMaxTs === undefined) {
      const listed = await this.listAllKeysUnderPrefix({ prefix: devPrefix });
      let maxFound = 0;
      for (const fullKey of listed.keys) {
        const fname = fullKey.slice(devPrefix.length);
        if (fname.endsWith('.json')) {
          const ts = parseBatchKeyParts(fname)?.timestampMs ?? 0;
          if (ts > maxFound) maxFound = ts;
        }
      }
      remoteMaxTs = maxFound;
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
      remoteMaxTs + 1
    );
    this.lastIssuedBatchTs = timestampMs;
    this.remoteMaxBatchTsByDevice.set(sanitizedDeviceId, timestampMs);

    const batchId = randomIdHex(8);
    const batchKey = formatWebDavBatchFilename(timestampMs, batchId);
    const outboundOps = await encryptVaultOutboundOps(ops, this.keys);
    const payload: WebDavBatchFile = {
      format: 'cure-webdav-batch-v1',
      vaultId: manifest.vaultId,
      deviceId,
      batchId,
      createdAt: timestampMs,
      ops: outboundOps
    };

    const putRes = await this.sendS3({
      method: 'PUT',
      objectKey: `${devPrefix}${batchKey}`,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload)
    });
    if (putRes.status < 200 || putRes.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `上传 S3 增量批次失败（HTTP ${putRes.status}）`,
        putRes.status
      );
    }

    return { vaultId: manifest.vaultId, sanitizedDeviceId, batchKey, acceptedCount: ops.length };
  }

  private async fetchRawCheckpointWithEtag(): Promise<{
    parsed: { checkpoint: VaultCheckpointFile; plaintextOps: SyncPushOp[] };
    etag: string | null;
  } | null> {
    const res = await this.sendS3({
      method: 'GET',
      objectKey: `${this.endpoint.vaultPrefix}/${VAULT_CHECKPOINT_REL_PATH}`,
      headers: { Accept: 'application/json' }
    });
    if (res.status === 404) return null;
    if (res.status < 200 || res.status >= 300) {
      throw new WebDavSyncError('WEBDAV_HTTP_ERROR', `读取 S3 检查点失败（HTTP ${res.status}）`, res.status);
    }
    const rawEtag = res.headers['etag']?.trim() ?? '';
    const strongEtag = rawEtag && !/^W\//i.test(rawEtag) ? rawEtag : null;
    const parsed = await parseAndDecryptCheckpoint(res.body, this.keys, 'S3 对象存储');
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
    const objectKey = `${this.endpoint.vaultPrefix}/${VAULT_CHECKPOINT_REL_PATH}`;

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
      const bodyBytes = new TextEncoder().encode(json);
      const bodySha256 = await computeSha256Hex(bodyBytes);
      const baseHeaders: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
        'x-amz-meta-sha256': bodySha256
      };
      let putRes = await this.sendS3({
        method: 'PUT',
        objectKey,
        headers: existing?.etag ? { ...baseHeaders, 'If-Match': existing.etag } : baseHeaders,
        body: bodyBytes
      });
      if ((putRes.status === 400 || putRes.status === 501) && existing?.etag) {
        putRes = await this.sendS3({ method: 'PUT', objectKey, headers: baseHeaders, body: bodyBytes });
      }
      if (putRes.status === 412 && attempt === 0) continue;
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new WebDavSyncError('WEBDAV_HTTP_ERROR', `写入 S3 检查点失败（HTTP ${putRes.status}）`, putRes.status);
      }
      return checkpoint;
    }
    throw new WebDavSyncError('WEBDAV_HTTP_ERROR', '写入 S3 检查点失败（并发冲突重试耗尽）', 412);
  }

  async pullOps(
    cursorInput: string | WebDavDeviceCursorMap | null | undefined,
    options?: {
      maxBatches?: number;
      baseSeq?: number;
      skipBatchKeys?: BatchSkipSetInput;
      ignoreCheckpoint?: boolean;
    }
  ): Promise<S3PullBatchesResult> {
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

    const opsRootPrefix = `${this.endpoint.vaultPrefix}/ops/`;
    const rootListing = await this.listAllKeysUnderPrefix({
      prefix: opsRootPrefix,
      delimiter: '/'
    });

    const deviceIds = new Set<string>();
    for (const cp of rootListing.commonPrefixes) {
      if (cp.startsWith(opsRootPrefix)) {
        const dev = cp.slice(opsRootPrefix.length).replace(/\/+$/, '');
        if (dev && !dev.includes('/')) deviceIds.add(dev);
      }
    }
    for (const key of rootListing.keys) {
      if (key.startsWith(opsRootPrefix)) {
        const rest = key.slice(opsRootPrefix.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx > 0) deviceIds.add(rest.slice(0, slashIdx));
      }
    }

    interface PendingS3BatchRef {
      sanitizedDeviceId: string;
      batchKey: string;
      objectKey: string;
      timestampMs: number;
    }
    const unseenBatches: PendingS3BatchRef[] = [];
    const maxSkippedByDevice = new Map<string, string>();

    for (const devId of [...deviceIds].sort()) {
      const devPrefix = `${opsRootPrefix}${devId}/`;
      const lastSeen = prevCursor[devId];
      const startAfter =
        lastSeen && /^\d{13,}-/.test(lastSeen) ? `${devPrefix}${lastSeen}` : undefined;
      const devListing = await this.listAllKeysUnderPrefix({
        prefix: devPrefix,
        startAfter
      });

      const batchNames = devListing.keys
        .filter((k) => k.startsWith(devPrefix) && k.endsWith('.json'))
        .map((k) => k.slice(devPrefix.length))
        .filter((name) => !name.includes('/') && (!lastSeen || compareWebDavBatchKeys(name, lastSeen) > 0))
        .sort(compareWebDavBatchKeys);

      for (const batchKey of batchNames) {
        if (isBatchKeySkipped(devId, batchKey, options?.skipBatchKeys)) {
          const prevSkipped = maxSkippedByDevice.get(devId);
          if (!prevSkipped || compareWebDavBatchKeys(batchKey, prevSkipped) > 0) {
            maxSkippedByDevice.set(devId, batchKey);
          }
          continue;
        }
        unseenBatches.push({
          sanitizedDeviceId: devId,
          batchKey,
          objectKey: `${devPrefix}${batchKey}`,
          timestampMs: parseBatchKeyParts(batchKey)?.timestampMs ?? 0
        });
      }
    }

    unseenBatches.sort((a, b) => {
      if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
      const cmp = compareWebDavBatchKeys(a.batchKey, b.batchKey);
      return cmp !== 0 ? cmp : a.sanitizedDeviceId.localeCompare(b.sanitizedDeviceId);
    });

    const maxBatches = Math.max(1, options?.maxBatches ?? 50);
    const hasMore = unseenBatches.length > maxBatches;
    const slice = hasMore ? unseenBatches.slice(0, maxBatches) : unseenBatches;

    const downloaded: Array<{ ref: PendingS3BatchRef; file: WebDavBatchFile }> = new Array(slice.length);
    let nextIdx = 0;
    const worker = async (): Promise<void> => {
      while (nextIdx < slice.length) {
        const i = nextIdx++;
        const ref = slice[i]!;
        const getRes = await this.sendS3({
          method: 'GET',
          objectKey: ref.objectKey,
          headers: { Accept: 'application/json' }
        });
        if (getRes.status < 200 || getRes.status >= 300) {
          throw new WebDavSyncError(
            'WEBDAV_HTTP_ERROR',
            `下载 S3 增量批次 ${ref.batchKey} 失败（HTTP ${getRes.status}）`,
            getRes.status
          );
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(textDecoder.decode(getRes.body));
        } catch {
          throw new WebDavSyncError('INVALID_BATCH', `远端 S3 增量批次 ${ref.batchKey} JSON 已损坏`);
        }
        const validated = WebDavBatchFileSchema.safeParse(parsedJson);
        if (!validated.success) {
          throw new WebDavSyncError('INVALID_BATCH', `远端 S3 增量批次 ${ref.batchKey} 数据结构不合法`);
        }
        downloaded[i] = { ref, file: validated.data };
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(this.concurrency, slice.length) }, () => worker())
    );

    const rawCollected: Array<{ op: SyncPushOp; createdAt: number }> = [...checkpointCollected];
    for (const item of downloaded) {
      const prev = nextCursor[item.ref.sanitizedDeviceId];
      if (!prev || compareWebDavBatchKeys(item.ref.batchKey, prev) > 0) {
        nextCursor[item.ref.sanitizedDeviceId] = item.ref.batchKey;
      }
      const decOps = await decryptVaultInboundOps(item.file.ops, this.keys, 'S3 对象存储');
      for (const op of decOps) rawCollected.push({ op, createdAt: item.file.createdAt });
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
      const res = await this.sendS3({
        method: 'HEAD',
        objectKey: `${this.endpoint.vaultPrefix}/blobs/${candidateName}`
      });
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
    const objectKey = `${this.endpoint.vaultPrefix}/blobs/${primaryName}`;
    const head = await this.sendS3({ method: 'HEAD', objectKey });
    if (head.status >= 200 && head.status < 300) return;

    const uploadBytes = await packCasBlobForUpload(expectedSha, plainBytes, this.keys);
    const bodySha256 = await computeSha256Hex(uploadBytes);
    const putRes = await this.sendS3({
      method: 'PUT',
      objectKey,
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-amz-meta-sha256': bodySha256
      },
      body: uploadBytes
    });
    if (putRes.status < 200 || putRes.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `上传 S3 附件 ${expectedSha.slice(0, 12)} 失败（HTTP ${putRes.status}）`,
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
    let getRes: S3HttpResponse | null = null;
    for (const candidateName of [primaryName, ...fallbackNames]) {
      getRes = await this.sendS3({
        method: 'GET',
        objectKey: `${this.endpoint.vaultPrefix}/blobs/${candidateName}`
      });
      if (getRes.status !== 404) break;
    }
    if (!getRes || getRes.status === 404) return null;
    if (getRes.status < 200 || getRes.status >= 300) {
      throw new WebDavSyncError(
        'WEBDAV_HTTP_ERROR',
        `下载 S3 附件 ${expectedSha.slice(0, 12)} 失败（HTTP ${getRes.status}）`,
        getRes.status
      );
    }
    return unpackAndVerifyCasBlobDownload(expectedSha, getRes.body, this.keys, 'S3');
  }
}

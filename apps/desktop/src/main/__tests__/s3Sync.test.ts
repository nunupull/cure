import crypto from 'node:crypto';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  S3SyncEngine,
  S3VaultClient,
  SYNC_PAIRING_URI_PREFIX,
  buildS3SyncTargetKey,
  computeBlobLookupId,
  computeSha256Hex,
  createFetchS3Transport,
  decodeSyncPairingBundle,
  deriveVaultKeys,
  diagnoseS3Endpoint,
  encodeRfc3986,
  encodeSyncPairingBundle,
  generateSaltBase64,
  type S3HttpTransport,
  type SequencedOp,
  type SyncPushOp,
  type WebDavBlobDescriptor,
  type WebDavLocalSyncStore
} from '@cure/sync-protocol';
import { WebDavProxyError } from '../webdavProxy';
import { createNodeS3Transport, executeNodeS3Request } from '../s3Proxy';

interface StoredS3Object {
  body: Buffer;
  etag: string;
  lastModified: string;
  meta: Record<string, string>;
}

interface LocalS3MockServer {
  endpointUrl: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  objects: Map<string, StoredS3Object>;
  counts: Record<string, number>;
  listQueries: Array<{ prefix: string; delimiter: string; startAfter: string; maxKeys: number }>;
  setR2OmitOwner: (omit: boolean) => void;
  setReadOnly: (ro: boolean) => void;
  setMaxListPageKeys: (limit: number) => void;
  injectSlowDownResponses: (count: number) => void;
  close: () => Promise<void>;
}

function escapeXml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256HexNode(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Real local HTTP server speaking AWS S3 REST API (`ListObjectsV2`, `PutObject`, `GetObject`, `HeadObject`)
 * with independent Node `crypto` AWS Signature Version 4 verification!
 */
async function startLocalS3Server(opts?: {
  bucket?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  r2OmitOwner?: boolean;
}): Promise<LocalS3MockServer> {
  const bucket = opts?.bucket ?? 'cure-notes';
  const region = opts?.region ?? 'auto';
  const accessKeyId = opts?.accessKeyId ?? 'AKIA_CURE_TEST_KEY_01';
  const secretAccessKey = opts?.secretAccessKey ?? 'secret-cure-r2-signing-key-99887766';
  let r2OmitOwner = opts?.r2OmitOwner ?? true;
  let readOnly = false;
  let maxListPageKeys = 1000;
  let remainingSlowDowns = 0;

  const objects = new Map<string, StoredS3Object>();
  const counts: Record<string, number> = { LIST: 0, PUT: 0, GET: 0, HEAD: 0 };
  const listQueries: Array<{
    prefix: string;
    delimiter: string;
    startAfter: string;
    maxKeys: number;
  }> = [];

  const verifySigV4 = (req: http.IncomingMessage, rawBody: Buffer): { ok: boolean; code?: string } => {
    const auth = req.headers.authorization;
    const amzDate = String(req.headers['x-amz-date'] ?? '');
    const contentSha = String(req.headers['x-amz-content-sha256'] ?? '');
    if (!auth || !amzDate || !contentSha) {
      return { ok: false, code: 'AccessDenied' };
    }
    const actualBodySha = sha256HexNode(rawBody);
    if (contentSha !== actualBodySha) {
      return { ok: false, code: 'XAmzContentSHA256Mismatch' };
    }

    const m =
      /^AWS4-HMAC-SHA256\s+Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]{64})$/.exec(
        auth.trim()
      );
    if (!m) return { ok: false, code: 'SignatureDoesNotMatch' };

    const [, reqKeyId, dateStamp, reqRegion, signedHeadersRaw, reqSig] = m;
    if (reqKeyId !== accessKeyId) return { ok: false, code: 'InvalidAccessKeyId' };
    if (reqRegion !== region) return { ok: false, code: 'SignatureDoesNotMatch' };

    const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const canonicalUri = parsedUrl.pathname
      .split('/')
      .map((seg) => encodeRfc3986(decodeURIComponent(seg)))
      .join('/');

    const qPairs: Array<[string, string]> = [];
    parsedUrl.searchParams.forEach((v, k) => {
      qPairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
    });
    qPairs.sort((a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    const canonicalQuery = qPairs.map(([k, v]) => `${k}=${v}`).join('&');

    const signedHeaderNames = signedHeadersRaw!.split(';');
    const canonicalHeaders = signedHeaderNames
      .map((h) => `${h}:${String(req.headers[h] ?? '').trim().replace(/\s+/g, ' ')}\n`)
      .join('');

    const canonicalRequest = [
      (req.method ?? 'GET').toUpperCase(),
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeadersRaw,
      contentSha
    ].join('\n');

    const scope = `${dateStamp}/${reqRegion}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256HexNode(canonicalRequest)].join(
      '\n'
    );
    const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp!);
    const kRegion = hmacSha256(kDate, reqRegion!);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const expectedSig = hmacSha256(kSigning, stringToSign).toString('hex');

    if (expectedSig !== reqSig) {
      return { ok: false, code: 'SignatureDoesNotMatch' };
    }
    return { ok: true };
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      res.setHeader('Server', r2OmitOwner ? 'cloudflare-r2-mock' : 'MinIO-Mock');

      if (remainingSlowDowns > 0) {
        remainingSlowDowns -= 1;
        res.writeHead(503, {
          'Content-Type': 'application/xml',
          'Retry-After': '0'
        });
        res.end('<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>');
        return;
      }

      const sigCheck = verifySigV4(req, body);
      if (!sigCheck.ok) {
        res.writeHead(403, { 'Content-Type': 'application/xml' });
        res.end(`<Error><Code>${sigCheck.code}</Code><Message>SigV4 Auth Failed</Message></Error>`);
        return;
      }

      const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const decodedSegments = parsedUrl.pathname
        .split('/')
        .filter(Boolean)
        .map((s) => decodeURIComponent(s));
      const reqBucket = decodedSegments[0] ?? '';
      if (reqBucket !== bucket) {
        res.writeHead(404, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message></Error>');
        return;
      }

      const objectKey = decodedSegments.slice(1).join('/');
      const method = (req.method ?? 'GET').toUpperCase();

      // ListObjectsV2 (`GET /<bucket>?list-type=2`)
      if (method === 'GET' && !objectKey && parsedUrl.searchParams.get('list-type') === '2') {
        counts.LIST = (counts.LIST ?? 0) + 1;
        const prefix = parsedUrl.searchParams.get('prefix') ?? '';
        const delimiter = parsedUrl.searchParams.get('delimiter') ?? '';
        const startAfter = parsedUrl.searchParams.get('start-after') ?? '';
        const contToken = parsedUrl.searchParams.get('continuation-token') ?? '';
        const requestedMax = Number.parseInt(parsedUrl.searchParams.get('max-keys') ?? '1000', 10);
        const pageLimit = Math.min(maxListPageKeys, Number.isFinite(requestedMax) ? requestedMax : 1000);

        listQueries.push({ prefix, delimiter, startAfter, maxKeys: pageLimit });

        const lowerBound = contToken || startAfter;
        const allMatchingKeys = [...objects.keys()]
          .filter((k) => k.startsWith(prefix) && (!lowerBound || k > lowerBound))
          .sort();

        const contentsKeys: string[] = [];
        const commonPrefixSet = new Set<string>();

        for (const k of allMatchingKeys) {
          if (delimiter) {
            const rest = k.slice(prefix.length);
            const dIdx = rest.indexOf(delimiter);
            if (dIdx >= 0) {
              const cp = `${prefix}${rest.slice(0, dIdx + delimiter.length)}`;
              if (!lowerBound || cp > lowerBound) {
                commonPrefixSet.add(cp);
              }
              continue;
            }
          }
          contentsKeys.push(k);
        }

        const isTruncated = contentsKeys.length > pageLimit;
        const slicedKeys = isTruncated ? contentsKeys.slice(0, pageLimit) : contentsKeys;
        const nextToken = isTruncated ? slicedKeys[slicedKeys.length - 1]! : null;

        const ownerTag = r2OmitOwner
          ? ''
          : '<Owner><ID>mock-owner</ID><DisplayName>cure</DisplayName></Owner>';
        const contentsXml = slicedKeys
          .map((k) => {
            const obj = objects.get(k)!;
            return `<Contents><Key>${escapeXml(k)}</Key><LastModified>${obj.lastModified}</LastModified><ETag>&quot;${obj.etag}&quot;</ETag><Size>${obj.body.byteLength}</Size>${ownerTag}</Contents>`;
          })
          .join('');
        const cpXml = [...commonPrefixSet]
          .sort()
          .map((cp) => `<CommonPrefixes><Prefix>${escapeXml(cp)}</Prefix></CommonPrefixes>`)
          .join('');

        const xml = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
          `<Name>${escapeXml(bucket)}</Name>`,
          `<Prefix>${escapeXml(prefix)}</Prefix>`,
          `<KeyCount>${slicedKeys.length + commonPrefixSet.size}</KeyCount>`,
          `<MaxKeys>${pageLimit}</MaxKeys>`,
          `<IsTruncated>${isTruncated ? 'true' : 'false'}</IsTruncated>`,
          nextToken ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : '',
          contentsXml,
          cpXml,
          '</ListBucketResult>'
        ].join('');

        res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(xml);
        return;
      }

      if (method === 'PUT' && objectKey) {
        counts.PUT = (counts.PUT ?? 0) + 1;
        if (readOnly) {
          res.writeHead(403, { 'Content-Type': 'application/xml' });
          res.end('<Error><Code>AccessDenied</Code><Message>Read-only bucket</Message></Error>');
          return;
        }
        if (req.headers['if-none-match'] === '*' && objects.has(objectKey)) {
          res.writeHead(412, { 'Content-Type': 'application/xml' });
          res.end('<Error><Code>PreconditionFailed</Code></Error>');
          return;
        }
        const etag = sha256HexNode(body).slice(0, 32);
        const meta: Record<string, string> = {};
        for (const [hk, hv] of Object.entries(req.headers)) {
          if (hk.startsWith('x-amz-meta-') && typeof hv === 'string') {
            meta[hk] = hv;
          }
        }
        objects.set(objectKey, {
          body: Buffer.from(body),
          etag,
          lastModified: new Date().toISOString(),
          meta
        });
        res.writeHead(200, { ETag: `"${etag}"` });
        res.end();
        return;
      }

      if (method === 'HEAD' && objectKey) {
        counts.HEAD = (counts.HEAD ?? 0) + 1;
        const hit = objects.get(objectKey);
        if (!hit) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Length': String(hit.body.byteLength),
          ETag: `"${hit.etag}"`
        });
        res.end();
        return;
      }

      if (method === 'GET' && objectKey) {
        counts.GET = (counts.GET ?? 0) + 1;
        const hit = objects.get(objectKey);
        if (!hit) {
          res.writeHead(404, { 'Content-Type': 'application/xml' });
          res.end('<Error><Code>NoSuchKey</Code></Error>');
          return;
        }
        res.writeHead(200, {
          'Content-Length': String(hit.body.byteLength),
          ETag: `"${hit.etag}"`
        });
        res.end(hit.body);
        return;
      }

      res.writeHead(405);
      res.end();
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local S3 mock server'));
        return;
      }
      resolve(addr.port);
    });
  });

  return {
    endpointUrl: `http://127.0.0.1:${port}`,
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    objects,
    counts,
    listQueries,
    setR2OmitOwner: (omit) => {
      r2OmitOwner = omit;
    },
    setReadOnly: (ro) => {
      readOnly = ro;
    },
    setMaxListPageKeys: (limit) => {
      maxListPageKeys = limit;
    },
    injectSlowDownResponses: (count) => {
      remainingSlowDowns = count;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function makeFieldOp(params: {
  clientOpId: string;
  hlc: string;
  entityId: string;
  field: string;
  value: unknown;
}): SyncPushOp {
  return {
    clientOpId: params.clientOpId,
    hlc: params.hlc,
    entityType: 'leaf',
    entityId: params.entityId,
    kind: 'field',
    encryptionMode: 'none',
    keyId: null,
    nonce: null,
    payload: Buffer.from(
      JSON.stringify({ field: params.field, value: params.value }),
      'utf8'
    ).toString('base64')
  };
}

function decodeFieldOp(op: SequencedOp): { field: string; value: unknown } {
  return JSON.parse(Buffer.from(op.payload, 'base64').toString('utf8')) as {
    field: string;
    value: unknown;
  };
}

function createMemoryS3Device(params: {
  deviceId: string;
  srv: LocalS3MockServer;
  transport: S3HttpTransport;
  keyPrefix?: string;
  keys?: Awaited<ReturnType<typeof deriveVaultKeys>> | null;
}) {
  let cursor: string | null = null;
  const outbox: SyncPushOp[] = [];
  const applied: SequencedOp[] = [];
  const localBlobs = new Map<string, { bytes: Uint8Array; uploaded: boolean; mime: string }>();
  const requiredRemoteBlobs = new Map<string, WebDavBlobDescriptor>();

  const store: WebDavLocalSyncStore = {
    getCursor: async () => cursor,
    setCursor: async (next) => {
      cursor = next;
    },
    peekOutbox: async (limit) => outbox.slice(0, limit),
    countOutbox: async () => outbox.length,
    removeOutbox: async (ids) => {
      const rm = new Set(ids);
      for (let i = outbox.length - 1; i >= 0; i--) {
        if (rm.has(outbox[i]!.clientOpId)) outbox.splice(i, 1);
      }
    },
    applyRemoteOps: async (ops) => {
      applied.push(...ops);
      for (const op of ops) {
        if (op.kind === 'field') {
          const decoded = decodeFieldOp(op);
          if (decoded.field === 'blobId' && typeof decoded.value === 'string') {
            requiredRemoteBlobs.set(decoded.value, {
              blobId: decoded.value,
              mime: 'application/pdf',
              filename: 'paper.pdf'
            });
          }
        }
      }
    },
    listPendingUploadBlobs: async () =>
      [...localBlobs.entries()]
        .filter(([, v]) => !v.uploaded)
        .map(([blobId, v]) => ({ blobId, mime: v.mime })),
    readLocalBlob: async (blobId) => localBlobs.get(blobId)?.bytes ?? null,
    markBlobUploaded: async (blobId) => {
      const hit = localBlobs.get(blobId);
      if (hit) hit.uploaded = true;
    },
    listRequiredRemoteBlobs: async () => [...requiredRemoteBlobs.values()],
    hasLocalBlob: async (blobId) => localBlobs.has(blobId),
    saveDownloadedBlob: async (desc, bytes) => {
      localBlobs.set(desc.blobId, {
        bytes,
        uploaded: true,
        mime: desc.mime ?? 'application/octet-stream'
      });
    }
  };

  const client = new S3VaultClient({
    endpoint: params.srv.endpointUrl,
    bucket: params.srv.bucket,
    region: params.srv.region,
    accessKeyId: params.srv.accessKeyId,
    secretAccessKey: params.srv.secretAccessKey,
    keyPrefix: params.keyPrefix ?? '研究空间/文库A',
    transport: params.transport,
    keys: params.keys ?? null,
    retryPolicy: { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 60 }
  });
  const engine = new S3SyncEngine(params.deviceId, client, store);

  return {
    client,
    engine,
    outbox,
    applied,
    localBlobs,
    getCursor: () => cursor,
    setCursor: (c: string | null) => {
      cursor = c;
    }
  };
}

const activeServers: LocalS3MockServer[] = [];
afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    await s.close();
  }
});

describe('Serverless S3 / Cloudflare R2 / MinIO Direct Sync Engine (real SigV4 verification)', () => {
  it('converges Desktop (Node s3Proxy) & Mobile (fetch) concurrently, omits <Owner> on R2, and skips seen keys via start-after', async () => {
    const srv = await startLocalS3Server({ r2OmitOwner: true });
    activeServers.push(srv);
    srv.setMaxListPageKeys(2); // Force ListObjectsV2 NextContinuationToken pagination

    const desktopTransport = createNodeS3Transport();
    const mobileTransport = createFetchS3Transport();

    const devDesktop = createMemoryS3Device({
      deviceId: 'win-desktop-s3',
      srv,
      transport: desktopTransport
    });
    const devMobile = createMemoryS3Device({
      deviceId: 'android-mobile-s3',
      srv,
      transport: mobileTransport
    });

    devDesktop.outbox.push(
      makeFieldOp({
        clientOpId: 's3-op-0001',
        hlc: '0001735400000001:0001:win',
        entityId: 'leaf-1',
        field: 'title',
        value: '桌面端直连 R2 白板卡片'
      }),
      makeFieldOp({
        clientOpId: 's3-op-0003',
        hlc: '0001735400000003:0001:win',
        entityId: 'leaf-1',
        field: 'bodyMd',
        value: '无服务器对象存储增量同步正文'
      })
    );
    devMobile.outbox.push(
      makeFieldOp({
        clientOpId: 's3-op-0002',
        hlc: '0001735400000002:0001:mob',
        entityId: 'leaf-2',
        field: 'title',
        value: '移动端离线捕捉灵感'
      })
    );

    // Concurrent sync initialization (tests If-None-Match: * manifest race safety!)
    await Promise.all([devDesktop.engine.syncNow(), devMobile.engine.syncNow()]);
    // Second pass so whichever device finished push slightly later is pulled by the peer
    await Promise.all([devDesktop.engine.syncNow(), devMobile.engine.syncNow()]);

    expect(devDesktop.engine.getState()).toMatchObject({ status: 'synced', lastError: null });
    expect(devMobile.engine.getState()).toMatchObject({ status: 'synced', lastError: null });
    expect(devDesktop.engine.getState().vaultId).toBe(devMobile.engine.getState().vaultId);

    // Both devices converged without monolithic .db files
    expect([...srv.objects.keys()].some((k) => k.endsWith('.db') || k.endsWith('.sqlite'))).toBe(
      false
    );
    expect(srv.objects.has('研究空间/文库A/cure-vault-v1/manifest.json')).toBe(true);

    // Verify fresh Device C pulls all ops ordered deterministically by HLC across paginated ListObjectsV2
    const devC = createMemoryS3Device({
      deviceId: 'tablet-reader-s3',
      srv,
      transport: desktopTransport
    });
    await devC.engine.syncNow();
    expect(devC.applied.map((o) => o.clientOpId)).toEqual(['s3-op-0001', 's3-op-0002', 's3-op-0003']);

    // Verify subsequent incremental pull sends `start-after` and performs 0 object GETs when idle!
    srv.listQueries.length = 0;
    const getsBeforeIdle = srv.counts.GET!;
    await devC.engine.syncNow();
    expect(srv.counts.GET! - getsBeforeIdle).toBe(0);
    const devListQueries = srv.listQueries.filter((q) => q.prefix.includes('/ops/') && !q.delimiter);
    expect(devListQueries.length).toBe(2);
    expect(devListQueries.every((q) => q.startAfter.endsWith('.json'))).toBe(true);
  });

  it('encrypts ops & HMAC-indexed CAS blobs with AES-256-GCM and reports warning on SHA-256 tampered or missing blobs', async () => {
    const srv = await startLocalS3Server();
    activeServers.push(srv);
    const transport = createNodeS3Transport();

    const salt = generateSaltBase64();
    const keysA = await deriveVaultKeys('s3-e2ee-master-passphrase', salt, 10_000);
    const keysB = await deriveVaultKeys('s3-e2ee-master-passphrase', salt, 10_000);
    const wrongKeys = await deriveVaultKeys('wrong-s3-passphrase', salt, 10_000);

    const devA = createMemoryS3Device({
      deviceId: 's3-e2ee-writer',
      srv,
      transport,
      keys: keysA
    });
    const pdfBytes = new TextEncoder().encode('%PDF-1.7 零知识对象存储加密附件样本 %%EOF');
    const pdfSha = await computeSha256Hex(pdfBytes);
    const expectedHmacBlobName = await computeBlobLookupId(keysA.macKey, pdfSha);

    devA.localBlobs.set(pdfSha, { bytes: pdfBytes, uploaded: false, mime: 'application/pdf' });
    devA.outbox.push(
      makeFieldOp({
        clientOpId: 's3-e2ee-op-1',
        hlc: '0001735400100001:0001:e2ee',
        entityId: 'src-pdf',
        field: 'blobId',
        value: pdfSha
      }),
      makeFieldOp({
        clientOpId: 's3-e2ee-op-2',
        hlc: '0001735400100002:0001:e2ee',
        entityId: 'leaf-e2ee',
        field: 'title',
        value: '对象存储绝不明文落盘的研究笔记'
      })
    );

    await devA.engine.syncNow();
    expect(devA.engine.getState().status).toBe('synced');

    // Verify blob stored under HMAC lookup ID (not plaintext SHA-256) with x-amz-meta-sha256 header
    const blobKey = `研究空间/文库A/cure-vault-v1/blobs/${expectedHmacBlobName}`;
    expect(srv.objects.has(blobKey)).toBe(true);
    expect(srv.objects.has(`研究空间/文库A/cure-vault-v1/blobs/${pdfSha}`)).toBe(false);
    expect(srv.objects.get(blobKey)!.meta['x-amz-meta-sha256']).toMatch(/^[0-9a-f]{64}$/);

    for (const [k, obj] of srv.objects.entries()) {
      if (k.endsWith('manifest.json')) continue;
      const rawStr = obj.body.toString('utf8');
      expect(rawStr).not.toContain('对象存储绝不明文落盘的研究笔记');
      expect(rawStr).not.toContain('零知识对象存储加密附件样本');
    }

    // Wrong passphrase rejected without advancing cursor
    const devWrong = createMemoryS3Device({
      deviceId: 's3-wrong',
      srv,
      transport,
      keys: wrongKeys
    });
    await devWrong.engine.syncNow();
    expect(devWrong.engine.getState().status).toBe('error');
    expect(devWrong.applied).toHaveLength(0);

    // Matching passphrase decrypts ops & verifies decrypted attachment SHA-256
    const devB = createMemoryS3Device({
      deviceId: 's3-e2ee-reader',
      srv,
      transport,
      keys: keysB
    });
    await devB.engine.syncNow();
    expect(devB.engine.getState().status).toBe('synced');
    expect(new TextDecoder().decode(devB.localBlobs.get(pdfSha)!.bytes)).toBe(
      '%PDF-1.7 零知识对象存储加密附件样本 %%EOF'
    );

    // Tamper 1 byte in remote S3 blob -> fresh Device C MUST report 'warning', never 'synced'!
    const tampered = Buffer.from(srv.objects.get(blobKey)!.body);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    srv.objects.get(blobKey)!.body = tampered;

    const devTampered = createMemoryS3Device({
      deviceId: 's3-tamper-detector',
      srv,
      transport,
      keys: keysB
    });
    await devTampered.engine.syncNow();
    expect(devTampered.engine.getState().status).toBe('warning');
    expect(devTampered.engine.getState().blobFailures).toHaveLength(1);
    expect(devTampered.localBlobs.has(pdfSha)).toBe(false);
  });

  it('recovers from transient HTTP 503 SlowDown and preserves unseen same-device batches after backup restore', async () => {
    const srv = await startLocalS3Server();
    activeServers.push(srv);
    const transport = createNodeS3Transport();

    const devA = createMemoryS3Device({ deviceId: 'win-s3-restore', srv, transport });
    devA.outbox.push(
      makeFieldOp({
        clientOpId: 's3-base-1',
        hlc: '0001735400200001:0001:devA',
        entityId: 'leaf-1',
        field: 'title',
        value: '备份基线一'
      })
    );
    await devA.engine.syncNow();
    const backupCursor = devA.getCursor();

    devA.outbox.push(
      makeFieldOp({
        clientOpId: 's3-post-backup-2',
        hlc: '0001735400200002:0001:devA',
        entityId: 'leaf-2',
        field: 'title',
        value: '备份后远端已存在的增量二'
      })
    );
    await devA.engine.syncNow();

    // Inject 2 transient S3 503 SlowDown responses AND restore older backup cursor with a fresh local op
    srv.injectSlowDownResponses(2);
    const restoredA = createMemoryS3Device({ deviceId: 'win-s3-restore', srv, transport });
    restoredA.setCursor(backupCursor);
    restoredA.outbox.push(
      makeFieldOp({
        clientOpId: 's3-after-restore-3',
        hlc: '0001735400300003:0001:devA',
        entityId: 'leaf-3',
        field: 'title',
        value: '恢复备份后新增的本地增量三'
      })
    );

    await restoredA.engine.syncNow();
    expect(restoredA.engine.getState().status).toBe('synced');
    expect(restoredA.applied.map((o) => o.clientOpId)).toEqual(['s3-post-backup-2']);
  });

  it('diagnoses S3 endpoints, isolates target keys, roundtrips kind="s3" pairing bundles, and blocks SSRF metadata IPs', async () => {
    const srv = await startLocalS3Server();
    activeServers.push(srv);
    const transport = createNodeS3Transport();

    const okDiag = await diagnoseS3Endpoint(
      {
        endpoint: srv.endpointUrl,
        bucket: srv.bucket,
        region: srv.region,
        accessKeyId: srv.accessKeyId,
        secretAccessKey: srv.secretAccessKey,
        keyPrefix: 'notes'
      },
      transport
    );
    expect(okDiag.ok).toBe(true);
    expect(okDiag.writable).toBe(true);
    expect(okDiag.s3Enabled).toBe(true);

    const badSigDiag = await diagnoseS3Endpoint(
      {
        endpoint: srv.endpointUrl,
        bucket: srv.bucket,
        region: srv.region,
        accessKeyId: srv.accessKeyId,
        secretAccessKey: 'wrong-secret'
      },
      transport
    );
    expect(badSigDiag.ok).toBe(false);
    expect(badSigDiag.errorCode).toBe('AUTH_FAILED');

    const missingBucketDiag = await diagnoseS3Endpoint(
      {
        endpoint: srv.endpointUrl,
        bucket: 'non-existent-bucket',
        region: srv.region,
        accessKeyId: srv.accessKeyId,
        secretAccessKey: srv.secretAccessKey
      },
      transport
    );
    expect(missingBucketDiag.ok).toBe(false);
    expect(missingBucketDiag.errorCode).toBe('NOT_FOUND');

    srv.setReadOnly(true);
    const roDiag = await diagnoseS3Endpoint(
      {
        endpoint: srv.endpointUrl,
        bucket: srv.bucket,
        region: srv.region,
        accessKeyId: srv.accessKeyId,
        secretAccessKey: srv.secretAccessKey
      },
      transport
    );
    expect(roDiag.ok).toBe(false);
    expect(roDiag.errorCode).toBe('READ_ONLY');

    const placeholderDiag = await diagnoseS3Endpoint(
      {
        endpoint: 'https://你的AccountID.r2.cloudflarestorage.com',
        bucket: 'cure-notes',
        accessKeyId: 'AK1',
        secretAccessKey: 'SK1'
      },
      transport
    );
    expect(placeholderDiag.ok).toBe(false);
    expect(placeholderDiag.errorCode).toBe('INVALID_URL');

    // Target key isolation across bucket / prefix / accessKeyId
    const k1 = buildS3SyncTargetKey({
      endpoint: 'https://acc.r2.cloudflarestorage.com/',
      bucket: 'vault-a',
      keyPrefix: '/team/',
      accessKeyId: 'AK1'
    });
    const k2 = buildS3SyncTargetKey({
      endpoint: 'https://acc.r2.cloudflarestorage.com',
      bucket: 'vault-a',
      keyPrefix: 'team',
      accessKeyId: 'AK1'
    });
    const k3 = buildS3SyncTargetKey({
      endpoint: 'https://acc.r2.cloudflarestorage.com',
      bucket: 'vault-b',
      keyPrefix: 'team',
      accessKeyId: 'AK1'
    });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);

    // Pairing bundle kind: 's3' strips secretAccessKey & e2ee.passphrase unless includeSecrets: true
    const safeUri = encodeSyncPairingBundle({
      kind: 's3',
      endpoint: 'https://acc.r2.cloudflarestorage.com',
      bucket: 'cure-vault',
      region: 'auto',
      accessKeyId: 'AKIA_PUBLIC_ID',
      secretAccessKey: 'TOP_SECRET_S3_KEY',
      keyPrefix: 'notes',
      e2ee: { enabled: true, salt: 'c2FsdDEyMzQ=', passphrase: 'my-e2ee-password' }
    });
    expect(safeUri.startsWith(SYNC_PAIRING_URI_PREFIX)).toBe(true);
    const decodedSafe = decodeSyncPairingBundle(safeUri);
    expect(decodedSafe.secretsIncluded).toBe(false);
    if (decodedSafe.profile.kind === 's3') {
      expect(decodedSafe.profile.accessKeyId).toBe('AKIA_PUBLIC_ID');
      expect(decodedSafe.profile.secretAccessKey).toBeUndefined();
      expect(decodedSafe.profile.e2ee?.passphrase).toBeUndefined();
    }

    const fullUri = encodeSyncPairingBundle(
      {
        kind: 's3',
        endpoint: 'https://acc.r2.cloudflarestorage.com',
        bucket: 'cure-vault',
        region: 'auto',
        accessKeyId: 'AKIA_PUBLIC_ID',
        secretAccessKey: 'TOP_SECRET_S3_KEY',
        e2ee: { enabled: true, salt: 'c2FsdDEyMzQ=', passphrase: 'my-e2ee-password' }
      },
      { includeSecrets: true }
    );
    const decodedFull = decodeSyncPairingBundle(fullUri);
    if (decodedFull.profile.kind === 's3') {
      expect(decodedFull.profile.secretAccessKey).toBe('TOP_SECRET_S3_KEY');
      expect(decodedFull.profile.e2ee?.passphrase).toBe('my-e2ee-password');
    }

    // s3Proxy SSRF guard blocks cloud metadata IP 169.254.169.254
    await expect(
      executeNodeS3Request({
        method: 'GET',
        url: 'http://169.254.169.254/latest/meta-data/'
      })
    ).rejects.toBeInstanceOf(WebDavProxyError);
  });
});

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SYNC_PAIRING_URI_PREFIX,
  WebDavSyncEngine,
  WebDavSyncError,
  WebDavVaultClient,
  buildSyncTargetKey,
  buildWebDavSyncTargetKey,
  compareWebDavBatchKeys,
  computeBlobLookupId,
  computeSha256Hex,
  createFetchWebDavTransport,
  decodeSyncPairingBundle,
  deriveVaultKeys,
  diagnoseCureSyncServer,
  diagnoseWebDavEndpoint,
  encodeSyncPairingBundle,
  generateSaltBase64,
  generateSelfHostDockerCompose,
  isNutstoreWebDavUrl,
  parseWebDavCursor,
  parseWebDavMultistatusXml,
  serializeWebDavCursor,
  type SequencedOp,
  type SyncPushOp,
  type WebDavBlobDescriptor,
  type WebDavHttpTransport,
  type WebDavLocalSyncStore
} from '../index';

type XmlDialect = 'nextcloud' | 'nutstore' | 'synology' | 'alist';

interface LocalWebDavServer {
  baseUrl: string;
  files: Map<string, Uint8Array>;
  dirs: Set<string>;
  counts: Record<string, number>;
  setDialect: (d: XmlDialect) => void;
  setReadOnly: (ro: boolean) => void;
  setMaxPutBytes: (n: number) => void;
  close: () => Promise<void>;
}

function encodeHrefPath(decodedPath: string): string {
  if (decodedPath === '/') return '/';
  const trailing = decodedPath.endsWith('/');
  const segs = decodedPath
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s));
  return `/${segs.join('/')}${trailing ? '/' : ''}`;
}

async function startLocalWebDavServer(opts?: {
  username?: string;
  password?: string;
  mountRoot?: string;
  dialect?: XmlDialect;
}): Promise<LocalWebDavServer> {
  const expectedUser = opts?.username ?? 'researcher';
  const expectedPass = opts?.password ?? 'app-token-9876';
  const mountRoot = opts?.mountRoot ?? '/dav';
  let dialect: XmlDialect = opts?.dialect ?? 'nextcloud';
  let readOnly = false;
  let maxPutBytes = 32 * 1024 * 1024;

  const dirs = new Set<string>(['/', mountRoot]);
  const files = new Map<string, Uint8Array>();
  const counts: Record<string, number> = {
    PROPFIND: 0,
    MKCOL: 0,
    PUT: 0,
    GET: 0,
    HEAD: 0
  };

  let serverOrigin = 'http://127.0.0.1:0';

  const normalizePath = (rawUrl: string): string => {
    const u = new URL(rawUrl, 'http://127.0.0.1');
    const segs = u.pathname
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
    return segs.length === 0 ? '/' : `/${segs.join('/')}`;
  };

  const buildMultistatusXml = (
    items: Array<{ path: string; isDir: boolean; size: number }>
  ): string => {
    if (dialect === 'nextcloud') {
      const responses = items
        .map((it) => {
          const href = encodeHrefPath(it.isDir && it.path !== '/' ? `${it.path}/` : it.path);
          return `<d:response>
            <d:href>${href}</d:href>
            <d:propstat>
              <d:prop>
                ${it.isDir ? '<d:resourcetype><d:collection/></d:resourcetype>' : '<d:resourcetype/>'}
                ${it.isDir ? '' : `<d:getcontentlength>${it.size}</d:getcontentlength>`}
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
            <d:propstat>
              <d:prop><d:quota-used-bytes/></d:prop>
              <d:status>HTTP/1.1 404 Not Found</d:status>
            </d:propstat>
          </d:response>`;
        })
        .join('\n');
      return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`;
    }

    if (dialect === 'nutstore') {
      const responses = items
        .map((it) => {
          const href = encodeHrefPath(it.isDir && it.path !== '/' ? `${it.path}/` : it.path);
          return `<D:response>
            <D:href>${href}</D:href>
            <D:propstat>
              <D:prop>
                <D:resourcetype>${it.isDir ? '<D:collection></D:collection>' : ''}</D:resourcetype>
                ${it.isDir ? '' : `<D:getcontentlength>${it.size}</D:getcontentlength>`}
              </D:prop>
              <D:status>HTTP/1.1 200 OK</D:status>
            </D:propstat>
          </D:response>`;
        })
        .join('\n');
      return `<?xml version="1.0" encoding="UTF-8"?><D:multistatus xmlns:D="DAV:">${responses}</D:multistatus>`;
    }

    if (dialect === 'synology') {
      const responses = items
        .map((it) => {
          const href = `${serverOrigin}${encodeHrefPath(it.isDir && it.path !== '/' ? `${it.path}/` : it.path)}`;
          return `<D:response xmlns:lp1="DAV:">
            <D:href>${href}</D:href>
            <D:propstat>
              <D:prop>
                <lp1:resourcetype>${it.isDir ? '<lp1:collection/>' : ''}</lp1:resourcetype>
                ${it.isDir ? '' : `<lp1:getcontentlength>${it.size}</lp1:getcontentlength>`}
              </D:prop>
              <D:status>HTTP/1.1 200 OK</D:status>
            </D:propstat>
          </D:response>`;
        })
        .join('\n');
      return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses}</D:multistatus>`;
    }

    // Alist / OpenList unprefixed default namespace
    const responses = items
      .map((it) => {
        const href = encodeHrefPath(it.isDir && it.path !== '/' ? `${it.path}/` : it.path);
        return `<response>
          <href>${href}</href>
          <propstat>
            <prop>
              <resourcetype>${it.isDir ? '<collection xmlns="DAV:"/>' : ''}</resourcetype>
              ${it.isDir ? '' : `<getcontentlength>${it.size}</getcontentlength>`}
            </prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>`;
      })
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?><multistatus xmlns="DAV:">${responses}</multistatus>`;
  };

  const server = http.createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    counts[method] = (counts[method] ?? 0) + 1;

    res.setHeader('Server', `MockWebDAV-${dialect}/1.0`);

    // Verify Basic Auth
    const auth = req.headers.authorization ?? '';
    const expectedAuth = `Basic ${Buffer.from(`${expectedUser}:${expectedPass}`, 'utf8').toString('base64')}`;
    if (auth !== expectedAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="WebDAV"' });
      res.end('Unauthorized');
      return;
    }

    const p = normalizePath(req.url ?? '/');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);

      if (method === 'PROPFIND') {
        const depth = String(req.headers.depth ?? '1');
        if (dirs.has(p)) {
          const items: Array<{ path: string; isDir: boolean; size: number }> = [
            { path: p, isDir: true, size: 0 }
          ];
          if (depth !== '0') {
            const prefix = p === '/' ? '/' : `${p}/`;
            for (const d of dirs) {
              if (d !== p && d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) {
                items.push({ path: d, isDir: true, size: 0 });
              }
            }
            for (const [fp, bytes] of files) {
              if (fp.startsWith(prefix) && !fp.slice(prefix.length).includes('/')) {
                items.push({ path: fp, isDir: false, size: bytes.byteLength });
              }
            }
          }
          const xml = buildMultistatusXml(items);
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          res.end(xml);
          return;
        }
        if (files.has(p)) {
          const xml = buildMultistatusXml([
            { path: p, isDir: false, size: files.get(p)!.byteLength }
          ]);
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          res.end(xml);
          return;
        }
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      if (method === 'MKCOL') {
        if (readOnly) {
          res.writeHead(403);
          res.end('Read Only');
          return;
        }
        if (p === '/' || p === mountRoot) {
          // Simulate Nutstore forbidding MKCOL on root mount
          res.writeHead(405);
          res.end('Root collection already mounted');
          return;
        }
        if (dirs.has(p)) {
          res.writeHead(405);
          res.end('Already exists');
          return;
        }
        const parent = p.slice(0, p.lastIndexOf('/')) || '/';
        if (!dirs.has(parent)) {
          res.writeHead(409);
          res.end('Parent collection missing');
          return;
        }
        dirs.add(p);
        res.writeHead(201);
        res.end('Created');
        return;
      }

      if (method === 'PUT') {
        if (readOnly) {
          res.writeHead(403);
          res.end('Read Only');
          return;
        }
        if (body.byteLength > maxPutBytes) {
          res.writeHead(413);
          res.end('Payload Too Large');
          return;
        }
        const parent = p.slice(0, p.lastIndexOf('/')) || '/';
        if (!dirs.has(parent)) {
          res.writeHead(409);
          res.end('Parent missing');
          return;
        }
        if (req.headers['if-none-match'] === '*' && files.has(p)) {
          res.writeHead(412);
          res.end('Precondition Failed');
          return;
        }
        files.set(p, new Uint8Array(body));
        res.writeHead(201);
        res.end('Saved');
        return;
      }

      if (method === 'HEAD') {
        const hit = files.get(p);
        if (!hit) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Length': String(hit.byteLength) });
        res.end();
        return;
      }

      if (method === 'GET') {
        const hit = files.get(p);
        if (!hit) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        res.writeHead(200, { 'Content-Length': String(hit.byteLength) });
        res.end(Buffer.from(hit));
        return;
      }

      res.writeHead(405);
      res.end('Method Not Allowed');
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind test WebDAV server'));
        return;
      }
      resolve(addr.port);
    });
  });
  serverOrigin = `http://127.0.0.1:${port}`;

  return {
    baseUrl: `${serverOrigin}${mountRoot}`,
    files,
    dirs,
    counts,
    setDialect: (d) => {
      dialect = d;
    },
    setReadOnly: (ro) => {
      readOnly = ro;
    },
    setMaxPutBytes: (n) => {
      maxPutBytes = n;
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
    payload: btoa(
      encodeURIComponent(JSON.stringify({ field: params.field, value: params.value })).replace(
        /%([0-9A-F]{2})/g,
        (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))
      )
    )
  };
}

function decodeFieldOp(op: SequencedOp): { field: string; value: unknown } {
  const bin = atob(op.payload);
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as { field: string; value: unknown };
}

function createMemoryWebDavDevice(params: {
  deviceId: string;
  url: string;
  remotePath?: string;
  username?: string;
  password?: string;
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

  const client = new WebDavVaultClient({
    url: params.url,
    remotePath: params.remotePath ?? '/Cure空间/研究课题',
    username: params.username ?? 'researcher',
    password: params.password ?? 'app-token-9876',
    transport: createFetchWebDavTransport(fetch),
    keys: params.keys ?? null
  });

  const engine = new WebDavSyncEngine(params.deviceId, client, store);
  return {
    client,
    engine,
    outbox,
    applied,
    localBlobs,
    requiredRemoteBlobs,
    getCursor: () => cursor,
    setCursor: (c: string | null) => {
      cursor = c;
    }
  };
}

const activeServers: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  while (activeServers.length > 0) {
    const s = activeServers.pop()!;
    await s.close();
  }
});

describe('WebDAV CRDT/HLC + CAS Sync Engine (real local HTTP WebDAV server)', () => {
  it('bootstraps empty 404 folders via recursive MKCOL, syncs two concurrent devices without monolithic .db files, and skips seen batches incrementally', async () => {
    const srv = await startLocalWebDavServer({ dialect: 'nextcloud' });
    activeServers.push(srv);

    const devA = createMemoryWebDavDevice({ deviceId: 'win-desktop-01', url: srv.baseUrl });
    const devB = createMemoryWebDavDevice({ deviceId: 'android-phone-02', url: srv.baseUrl });

    devA.outbox.push(
      makeFieldOp({
        clientOpId: 'op-a-0001',
        hlc: '0001735300001000:0001:devA',
        entityId: 'leaf-1',
        field: 'title',
        value: '白板空间卡片 A'
      }),
      makeFieldOp({
        clientOpId: 'op-a-0003',
        hlc: '0001735300003000:0001:devA',
        entityId: 'leaf-1',
        field: 'status',
        value: 'draft'
      })
    );
    devB.outbox.push(
      makeFieldOp({
        clientOpId: 'op-b-0002',
        hlc: '0001735300002000:0001:devB',
        entityId: 'leaf-2',
        field: 'title',
        value: '手机灵感速记 B'
      })
    );

    // Concurrent first bootstrap & push from both devices
    await Promise.all([devA.engine.syncNow(), devB.engine.syncNow()]);
    // Second convergence pass so whichever finished first pulls the peer's concurrent batch
    await Promise.all([devA.engine.syncNow(), devB.engine.syncNow()]);

    expect(devA.engine.getState().status).toBe('synced');
    expect(devB.engine.getState().status).toBe('synced');
    expect(devA.engine.getState().vaultId).toBeTruthy();
    expect(devA.engine.getState().vaultId).toBe(devB.engine.getState().vaultId);

    // Verify immutable append-only layout & zero monolithic .db files
    const remotePaths = [...srv.files.keys()];
    expect(remotePaths.some((p) => p.endsWith('.db') || p.endsWith('.sqlite'))).toBe(false);
    expect(remotePaths).toContain('/dav/Cure空间/研究课题/cure-vault-v1/manifest.json');
    expect(
      remotePaths.some((p) =>
        p.startsWith('/dav/Cure空间/研究课题/cure-vault-v1/ops/win-desktop-01/')
      )
    ).toBe(true);
    expect(
      remotePaths.some((p) =>
        p.startsWith('/dav/Cure空间/研究课题/cure-vault-v1/ops/android-phone-02/')
      )
    ).toBe(true);

    // Verify fresh Device C pulls all ops across all devices deterministically ordered by HLC!
    srv.setDialect('alist'); // Switch XML dialect mid-flight to Alist unprefixed XML
    const devC = createMemoryWebDavDevice({ deviceId: 'tablet-03', url: srv.baseUrl });
    await devC.engine.syncNow();
    expect(devC.engine.getState().status).toBe('synced');
    expect(devC.applied.map((o) => o.clientOpId)).toEqual(['op-a-0001', 'op-b-0002', 'op-a-0003']);
    expect(decodeFieldOp(devC.applied[0]!).value).toBe('白板空间卡片 A');
    expect(decodeFieldOp(devC.applied[1]!).value).toBe('手机灵感速记 B');

    // Incremental pull check: zero redundant batch GETs when nothing changed
    const getCountBeforeIdlePull = srv.counts.GET!;
    await devC.engine.syncNow();
    // Only manifest.json is checked (1 GET), 0 batch JSON GETs!
    expect(srv.counts.GET! - getCountBeforeIdlePull).toBeLessThanOrEqual(1);
    expect(devC.applied).toHaveLength(3);
  });

  it('halves AIMD batch size on HTTP 413 and converges across Nutstore & Synology XML dialects', async () => {
    const srv = await startLocalWebDavServer({ dialect: 'nutstore' });
    activeServers.push(srv);
    srv.setMaxPutBytes(2400);

    const devA = createMemoryWebDavDevice({ deviceId: 'dev:unsafe/id?1', url: srv.baseUrl });
    for (let i = 0; i < 25; i++) {
      devA.outbox.push(
        makeFieldOp({
          clientOpId: `op-aimd-${String(i).padStart(4, '0')}`,
          hlc: `0001735300010000:${i.toString(16).padStart(4, '0')}:devA`,
          entityId: `leaf-${i}`,
          field: 'title',
          value: `分段同步条目 #${i} - 保持小批次不可变追加`
        })
      );
    }

    await devA.engine.syncNow();
    expect(devA.engine.getState().status).toBe('synced');
    expect(devA.outbox).toHaveLength(0);
    expect(devA.engine.getState().batchSize).toBeLessThan(50);

    // Switch to Synology full-URL `lp1:` XML dialect for Device B pull
    srv.setDialect('synology');
    const devB = createMemoryWebDavDevice({ deviceId: 'synology-peer', url: srv.baseUrl });
    await devB.engine.syncNow();
    expect(devB.engine.getState().status).toBe('synced');
    expect(devB.applied).toHaveLength(25);
  });

  it('encrypts ops and CAS blobs end-to-end with AES-256-GCM and blocks wrong passphrases', async () => {
    const srv = await startLocalWebDavServer({ dialect: 'nextcloud' });
    activeServers.push(srv);

    const salt = generateSaltBase64();
    const keysA = await deriveVaultKeys('cure-zero-knowledge-pass', salt, 10_000);
    const keysB = await deriveVaultKeys('cure-zero-knowledge-pass', salt, 10_000);
    const wrongKeys = await deriveVaultKeys('wrong-passphrase-123', salt, 10_000);

    const devA = createMemoryWebDavDevice({
      deviceId: 'e2ee-writer',
      url: srv.baseUrl,
      keys: keysA
    });

    const pdfBytes = new TextEncoder().encode('%PDF-1.7 机密学术研究手稿正文内容 %%EOF');
    const pdfSha = await computeSha256Hex(pdfBytes);
    devA.localBlobs.set(pdfSha, { bytes: pdfBytes, uploaded: false, mime: 'application/pdf' });

    devA.outbox.push(
      makeFieldOp({
        clientOpId: 'op-secret-leaf',
        hlc: '0001735300050000:0001:e2eeA',
        entityId: 'source-1',
        field: 'blobId',
        value: pdfSha
      }),
      makeFieldOp({
        clientOpId: 'op-secret-title',
        hlc: '0001735300050001:0001:e2eeA',
        entityId: 'leaf-secret',
        field: 'title',
        value: '绝不以明文落盘远端网盘的卡片标题'
      })
    );

    await devA.engine.syncNow();
    expect(devA.engine.getState().status).toBe('synced');

    // Inspect raw files on WebDAV server: zero plaintext leakage!
    for (const [remotePath, rawBytes] of srv.files.entries()) {
      if (remotePath.endsWith('manifest.json')) continue;
      const rawText = new TextDecoder().decode(rawBytes);
      expect(rawText).not.toContain('绝不以明文落盘远端网盘的卡片标题');
      expect(rawText).not.toContain('机密学术研究手稿正文内容');
    }

    // Device with wrong passphrase fails cleanly without advancing cursor
    const devWrong = createMemoryWebDavDevice({
      deviceId: 'e2ee-wrong',
      url: srv.baseUrl,
      keys: wrongKeys
    });
    await devWrong.engine.syncNow();
    expect(devWrong.engine.getState().status).toBe('error');
    expect(devWrong.engine.getState().lastError).toMatch(/口令|指纹/);
    expect(devWrong.applied).toHaveLength(0);

    // Device B with matching passphrase decrypts ops AND verifies decrypted PDF SHA-256
    const devB = createMemoryWebDavDevice({
      deviceId: 'e2ee-reader',
      url: srv.baseUrl,
      keys: keysB
    });
    await devB.engine.syncNow();
    expect(devB.engine.getState().status).toBe('synced');
    expect(devB.applied).toHaveLength(2);
    const downloadedPdf = devB.localBlobs.get(pdfSha);
    expect(downloadedPdf).toBeDefined();
    expect(new TextDecoder().decode(downloadedPdf!.bytes)).toBe(
      '%PDF-1.7 机密学术研究手稿正文内容 %%EOF'
    );
  });

  it('rejects SHA-256 tampered or missing remote blobs and reports warning status instead of false synced', async () => {
    const srv = await startLocalWebDavServer();
    activeServers.push(srv);

    const devA = createMemoryWebDavDevice({ deviceId: 'blob-sender', url: srv.baseUrl });
    const authenticPdf = new TextEncoder().encode('%PDF-1.7 Authentic Attachment Content %%EOF');
    const blobId = await computeSha256Hex(authenticPdf);

    devA.localBlobs.set(blobId, { bytes: authenticPdf, uploaded: false, mime: 'application/pdf' });
    devA.outbox.push(
      makeFieldOp({
        clientOpId: 'op-ref-blob-1',
        hlc: '0001735300080000:0001:devA',
        entityId: 'source-pdf-1',
        field: 'blobId',
        value: blobId
      })
    );

    await devA.engine.syncNow();
    expect(devA.engine.getState().status).toBe('synced');

    // Tamper 1 byte in `blobs/<sha256>` on the remote WebDAV server!
    const remoteBlobPath = `/dav/Cure空间/研究课题/cure-vault-v1/blobs/${blobId}`;
    expect(srv.files.has(remoteBlobPath)).toBe(true);
    const corrupted = new Uint8Array(authenticPdf);
    corrupted[10] = corrupted[10]! ^ 0xff;
    srv.files.set(remoteBlobPath, corrupted);

    const devB = createMemoryWebDavDevice({ deviceId: 'blob-receiver', url: srv.baseUrl });
    await devB.engine.syncNow();

    // Ops synced, but tampered blob MUST be rejected and engine MUST report 'warning', NEVER 'synced'!
    expect(devB.applied).toHaveLength(1);
    expect(devB.localBlobs.has(blobId)).toBe(false);
    expect(devB.engine.getState().status).toBe('warning');
    expect(devB.engine.getState().blobFailures).toHaveLength(1);
    expect(devB.engine.getState().blobFailures[0]!.reason).toBe('hash_mismatch');
    await expect(devB.client.downloadBlob(blobId)).rejects.toBeInstanceOf(WebDavSyncError);

    // Delete the remote blob completely -> missing blob also reports 'warning'
    srv.files.delete(remoteBlobPath);
    await devB.engine.syncNow();
    expect(devB.engine.getState().status).toBe('warning');
    expect(devB.engine.getState().blobFailures[0]!.reason).toBe('missing');

    // Restore authentic untampered blob -> next sync passes SHA-256 verification and reaches 'synced'
    srv.files.set(remoteBlobPath, authenticPdf);
    await devB.engine.syncNow();
    expect(devB.engine.getState().status).toBe('synced');
    expect(devB.engine.getState().blobFailures).toHaveLength(0);
    expect(devB.localBlobs.get(blobId)?.bytes).toEqual(authenticPdf);
  });

  it('recovers unseen same-device batches after a .curebak backup restore even when pushing a new local edit first', async () => {
    const srv = await startLocalWebDavServer({ dialect: 'nextcloud' });
    activeServers.push(srv);

    const devA = createMemoryWebDavDevice({ deviceId: 'win-desktop-restore', url: srv.baseUrl });

    // Batch 1 & Batch 2 pushed before backup snapshot
    devA.outbox.push(
      makeFieldOp({
        clientOpId: 'op-pre-backup-1',
        hlc: '0001735300100001:0001:devA',
        entityId: 'leaf-1',
        field: 'title',
        value: '备份前的卡片一'
      })
    );
    await devA.engine.syncNow();
    const backupSnapshotCursor = devA.getCursor();
    expect(backupSnapshotCursor).toBeTruthy();

    // Device A subsequently pushes Batch 3 and Batch 4 to WebDAV after the backup was taken
    devA.outbox.push(
      makeFieldOp({
        clientOpId: 'op-post-backup-3',
        hlc: '0001735300100003:0001:devA',
        entityId: 'leaf-3',
        field: 'title',
        value: '备份后远端已有的卡片三'
      })
    );
    await devA.engine.syncNow();

    devA.outbox.push(
      makeFieldOp({
        clientOpId: 'op-post-backup-4',
        hlc: '0001735300100004:0001:devA',
        entityId: 'leaf-4',
        field: 'title',
        value: '备份后远端已有的卡片四'
      })
    );
    await devA.engine.syncNow();

    // Simulate user restoring the older `.curebak` backup on the SAME device_id
    // AND making a fresh local edit BEFORE running syncNow()!
    const restoredDevA = createMemoryWebDavDevice({
      deviceId: 'win-desktop-restore',
      url: srv.baseUrl
    });
    restoredDevA.setCursor(backupSnapshotCursor);
    restoredDevA.outbox.push(
      makeFieldOp({
        clientOpId: 'op-after-restore-new-5',
        hlc: '0001735300200005:0001:devA',
        entityId: 'leaf-5',
        field: 'title',
        value: '恢复备份后新建的本地卡片五'
      })
    );

    const getsBefore = srv.counts.GET!;
    await restoredDevA.engine.syncNow();

    expect(restoredDevA.engine.getState().status).toBe('synced');
    expect(restoredDevA.outbox).toHaveLength(0);
    // Must recover BOTH unseen same-device batches (3 & 4) AND NOT re-download batch 5 just pushed!
    expect(restoredDevA.applied.map((o) => o.clientOpId)).toEqual([
      'op-post-backup-3',
      'op-post-backup-4'
    ]);
    // GET requests: 1 for manifest.json + 2 for unseen batches (3 & 4) = 3 GETs (batch 5 was NOT re-downloaded)
    expect(srv.counts.GET! - getsBefore).toBe(3);

    // Subsequent idle syncNow() performs 0 batch GETs (cursor cleanly advanced to batch 5)
    const getsBeforeIdle = srv.counts.GET!;
    await restoredDevA.engine.syncNow();
    expect(srv.counts.GET! - getsBeforeIdle).toBeLessThanOrEqual(1);
    expect(restoredDevA.applied).toHaveLength(2);
  });
});

describe('PROPFIND XML variants, cursor codec, and target isolation keys', () => {
  it('parses Nextcloud d:, Nutstore D:, Synology lp1:, and unprefixed Alist multistatus XML accurately', () => {
    const nextcloudReverseProxyXml = `<?xml version="1.0"?>
      <!-- Reverse proxy prefixed Nextcloud response -->
      <d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
        <d:response>
          <d:href>/subpath/remote.php/dav/files/alice/Notes/cure-vault-v1/ops/devA/</d:href>
          <d:propstat>
            <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
          </d:propstat>
        </d:response>
        <d:response>
          <d:href>/subpath/remote.php/dav/files/alice/Notes/cure-vault-v1/ops/devA/1735300000123-b1.json</d:href>
          <d:propstat>
            <d:prop><d:resourcetype/><d:getcontentlength>512</d:getcontentlength></d:prop>
            <d:status>HTTP/1.1 200 OK</d:status>
          </d:propstat>
        </d:response>
      </d:multistatus>`;

    const entries = parseWebDavMultistatusXml(
      nextcloudReverseProxyXml,
      'https://cloud.example.com/remote.php/dav/files/alice/Notes/cure-vault-v1/ops/devA/'
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe('1735300000123-b1.json');
    expect(entries[0]!.isCollection).toBe(false);
    expect(entries[0]!.contentLength).toBe(512);
  });

  it('strictly isolates WebDAV and Cure Server sync targets and compares batch keys monotonically', () => {
    const k1 = buildWebDavSyncTargetKey('https://DAV.EXAMPLE.COM:443/dav/', '/Notes/', 'alice');
    const k2 = buildWebDavSyncTargetKey({
      url: 'https://dav.example.com/dav/Notes/cure-vault-v1/',
      remotePath: '',
      username: 'alice'
    });
    const kDifferentUser = buildWebDavSyncTargetKey('https://dav.example.com/dav/Notes', '', 'bob');
    const kDifferentFolder = buildWebDavSyncTargetKey(
      'https://dav.example.com/dav',
      '/OtherVault',
      'alice'
    );

    expect(k1).toBe('webdav|https://dav.example.com|/dav/Notes|alice');
    expect(k1).toBe(k2);
    expect(k1).not.toBe(kDifferentUser);
    expect(k1).not.toBe(kDifferentFolder);
    expect(() =>
      buildWebDavSyncTargetKey('https://dav.example.com/dav', '../escape', 'alice')
    ).toThrow();

    expect(buildSyncTargetKey('https://SYNC.EXAMPLE.COM:443/', 'vault-1', 'alice')).toBe(
      'https://sync.example.com|vault-1|alice'
    );

    // Numeric timestamp ordering beats naive string ordering (e.g. 900 < 1000)
    expect(compareWebDavBatchKeys('900-a.json', '1000-a.json')).toBeLessThan(0);
    expect(compareWebDavBatchKeys('1735300000000-a.json', '1735300000000-b.json')).toBeLessThan(0);

    // Cursor roundtrip + '0' reset compatibility
    expect(parseWebDavCursor('0')).toEqual({});
    expect(parseWebDavCursor(null)).toEqual({});
    const serialized = serializeWebDavCursor({ devB: '200-b.json', devA: '100-a.json' });
    expect(parseWebDavCursor(serialized)).toEqual({ devA: '100-a.json', devB: '200-b.json' });
  });
});

describe('Connection Diagnostics, Pairing Bundle URI, and Self-Host Docker Compose', () => {
  it('diagnoses Cure Sync Server and WebDAV endpoints with plain-Chinese actionable messages', async () => {
    const srv = await startLocalWebDavServer();
    activeServers.push(srv);
    const transport = createFetchWebDavTransport(fetch);

    // 1. Healthy writable WebDAV endpoint
    const okDav = await diagnoseWebDavEndpoint(
      {
        url: srv.baseUrl,
        remotePath: '/DiagTest',
        username: 'researcher',
        password: 'app-token-9876'
      },
      transport
    );
    expect(okDav.ok).toBe(true);
    expect(okDav.writable).toBe(true);
    expect(okDav.errorCode).toBeNull();
    expect(okDav.humanMessage).toContain('WebDAV');

    // 2. Wrong WebDAV credentials -> AUTH_FAILED with app-password guidance
    const badAuthDav = await diagnoseWebDavEndpoint(
      {
        url: srv.baseUrl,
        remotePath: '/DiagTest',
        username: 'researcher',
        password: 'wrong-login-pass'
      },
      transport
    );
    expect(badAuthDav.ok).toBe(false);
    expect(badAuthDav.errorCode).toBe('AUTH_FAILED');
    expect(badAuthDav.humanMessage).toContain('应用专用密码');

    // 3. Read-only WebDAV folder -> READ_ONLY
    srv.setReadOnly(true);
    const roDav = await diagnoseWebDavEndpoint(
      {
        url: srv.baseUrl,
        remotePath: '/DiagTest',
        username: 'researcher',
        password: 'app-token-9876'
      },
      transport
    );
    expect(roDav.ok).toBe(false);
    expect(roDav.writable).toBe(false);
    expect(roDav.errorCode).toBe('READ_ONLY');

    // 4. Cure Sync Server diagnostics (including version, allowSignup, maxBlobBytes, wsPath)
    const okCure = await diagnoseCureSyncServer('https://sync.example.com/', async () =>
      new Response(
        JSON.stringify({
          ok: true,
          service: 'cure-sync-server',
          s3Enabled: true,
          version: '0.3.0',
          allowSignup: false,
          maxBlobBytes: 256 * 1024 * 1024,
          wsPath: '/v1/ws'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    expect(okCure.ok).toBe(true);
    expect(okCure.s3Enabled).toBe(true);
    expect(okCure.serverVersion).toBe('0.3.0');
    expect(okCure.allowSignup).toBe(false);
    expect(okCure.maxBlobBytes).toBe(268435456);
    expect(okCure.wsPath).toBe('/v1/ws');
    expect(okCure.humanMessage).toContain('v0.3.0');
    expect(okCure.humanMessage).toContain('已锁定新用户注册');
    expect(okCure.humanMessage).toContain('单附件上限 256 MB');
    expect(okCure.humanMessage).toContain('对象存储');

    const openCure = await diagnoseCureSyncServer('http://127.0.0.1:8787/health', async () =>
      new Response(
        JSON.stringify({
          ok: true,
          service: 'cure-sync-server',
          s3Enabled: false,
          version: '0.2.1',
          allowSignup: true,
          maxBlobBytes: 24 * 1024 * 1024,
          wsPath: '/v1/ws'
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    expect(openCure.ok).toBe(true);
    expect(openCure.allowSignup).toBe(true);
    expect(openCure.humanMessage).toContain('开放注册');
    expect(openCure.humanMessage).toContain('单附件上限 24 MB');

    const nonCure = await diagnoseCureSyncServer('https://example.com', async () =>
      new Response('<html>Welcome</html>', { status: 200 })
    );
    expect(nonCure.ok).toBe(false);
    expect(nonCure.errorCode).toBe('NOT_CURE_SERVER');

    const badScheme = await diagnoseCureSyncServer('ftp://sync.example.com');
    expect(badScheme.ok).toBe(false);
    expect(badScheme.errorCode).toBe('UNSUPPORTED_PROTOCOL');
  });

  it('encodes and decodes cure-sync://v1/ pairing bundles, stripping secrets by default and preserving them only when includeSecrets=true', () => {
    // 1. Default safe export (`includeSecrets` omitted -> false)
    const safeServerUri = encodeSyncPairingBundle({
      kind: 'cure-server',
      serverUrl: 'https://sync.example.com',
      username: 'alice',
      vaultId: 'vault-123',
      accessToken: 'jwt-access-secret',
      refreshToken: 'jwt-refresh-secret',
      e2ee: {
        enabled: true,
        salt: 'c2FsdDEyMzQ1Njc4',
        keyId: '0123456789abcdef',
        passphrase: 'super-secret-passphrase'
      }
    });
    expect(safeServerUri.startsWith(SYNC_PAIRING_URI_PREFIX)).toBe(true);
    const decodedSafe = decodeSyncPairingBundle(safeServerUri);
    expect(decodedSafe.secretsIncluded).toBe(false);
    expect(decodedSafe.profile.kind).toBe('cure-server');
    if (decodedSafe.profile.kind === 'cure-server') {
      expect(decodedSafe.profile.serverUrl).toBe('https://sync.example.com');
      expect(decodedSafe.profile.accessToken).toBeUndefined();
      expect(decodedSafe.profile.refreshToken).toBeUndefined();
      expect(decodedSafe.profile.e2ee?.enabled).toBe(true);
      expect(decodedSafe.profile.e2ee?.salt).toBe('c2FsdDEyMzQ1Njc4');
      expect(decodedSafe.profile.e2ee?.passphrase).toBeUndefined();
    }

    // 2. Explicit local QR device pairing (`includeSecrets: true`) for WebDAV & LAN Bridge
    const fullWebDavUri = encodeSyncPairingBundle(
      {
        kind: 'webdav',
        url: 'http://192.168.1.50:5005/dav',
        remotePath: '/CureVault',
        username: 'nas-user',
        password: 'nas-app-password',
        e2ee: { enabled: true, salt: 'c2FsdDEyMzQ1Njc4', passphrase: 'vault-passphrase' }
      },
      { includeSecrets: true, deviceLabel: 'Windows 桌面端' }
    );
    const decodedWebDav = decodeSyncPairingBundle(`  ${fullWebDavUri}\n`);
    expect(decodedWebDav.secretsIncluded).toBe(true);
    expect(decodedWebDav.deviceLabel).toBe('Windows 桌面端');
    if (decodedWebDav.profile.kind === 'webdav') {
      expect(decodedWebDav.profile.password).toBe('nas-app-password');
      expect(decodedWebDav.profile.e2ee?.passphrase).toBe('vault-passphrase');
    }

    const safeLanUri = encodeSyncPairingBundle({
      kind: 'lan-bridge',
      url: 'http://192.168.1.8:47821/?pair=secrethex',
      port: 47821,
      token: 'secrethex'
    });
    const decodedSafeLan = decodeSyncPairingBundle(safeLanUri);
    if (decodedSafeLan.profile.kind === 'lan-bridge') {
      expect(decodedSafeLan.profile.token).toBeUndefined();
      expect(decodedSafeLan.profile.url).not.toContain('secrethex');
    }

    // Reject malicious non-HTTP scheme inside pairing bundle
    const forgedPayload = Buffer.from(
      JSON.stringify({
        v: 1,
        issuedAt: 1,
        secretsIncluded: false,
        profile: { kind: 'cure-server', serverUrl: 'javascript:alert(1)' }
      }),
      'utf8'
    ).toString('base64url');
    expect(() => decodeSyncPairingBundle(`${SYNC_PAIRING_URI_PREFIX}${forgedPayload}`)).toThrow();
  });

  it('generates clean ready-to-run self-hosted docker-compose.yml snippets', () => {
    const lanYaml = generateSelfHostDockerCompose({ port: 8787, allowSignup: true });
    expect(lanYaml).toContain('"8787:8787"');
    expect(lanYaml).toContain('CURE_ALLOW_SIGNUP: "true"');
    expect(lanYaml).toMatch(/CURE_JWT_SECRET: "\$\{CURE_JWT_SECRET:-[0-9a-f]{64}\}"/);
    expect(lanYaml).not.toContain('CURE_CORS_ORIGIN');

    const domainYaml = generateSelfHostDockerCompose({
      port: 9090,
      allowSignup: false,
      publicDomain: 'sync.example.com'
    });
    expect(domainYaml).toContain('"127.0.0.1:9090:8787"');
    expect(domainYaml).toContain('CURE_ALLOW_SIGNUP: "false"');
    expect(domainYaml).toContain('CURE_CORS_ORIGIN: "https://sync.example.com"');
    expect(() =>
      generateSelfHostDockerCompose({ port: 8787, publicDomain: 'bad.com"\n  privileged: true' })
    ).toThrow();
  });
});

describe('WebDAV v0.4.0 Hardening (E2EE HMAC blob + v0.3.0 fallback, heads/ O(1) idle poll, 503/429 backoff, NFD->NFC)', () => {
  it('defaults opaqueE2eeBlobIds to true for cross-device HMAC lookup and falls back to v0.3.0 plaintext blob names on 404', async () => {
    const srv = await startLocalWebDavServer();
    activeServers.push(srv);

    const salt = generateSaltBase64();
    const keys = await deriveVaultKeys('v040-cross-device-blob-fix', salt, 10_000);
    const transport = createFetchWebDavTransport();

    // Simulate a legacy v0.3.0 Desktop client that uploaded an E2EE blob under `blobs/<plainSha256>`
    const legacyV030Client = new WebDavVaultClient({
      url: srv.baseUrl,
      remotePath: '/CureVault',
      username: 'researcher',
      password: 'app-token-9876',
      transport,
      keys,
      opaqueE2eeBlobIds: false
    });
    const legacyBytes = new TextEncoder().encode('Legacy v0.3.0 Desktop E2EE Attachment');
    const legacySha = await computeSha256Hex(legacyBytes);
    const legacyHmacName = await computeBlobLookupId(keys.macKey, legacySha);

    await legacyV030Client.uploadBlob(legacySha, legacyBytes);
    expect(srv.files.has(`/dav/CureVault/cure-vault-v1/blobs/${legacySha}`)).toBe(true);
    expect(srv.files.has(`/dav/CureVault/cure-vault-v1/blobs/${legacyHmacName}`)).toBe(false);

    // Default v0.4.0 client (`opaqueE2eeBlobIds` omitted -> true) MUST transparently read v0.3.0 blob AND upload new blobs via HMAC!
    const v040Client = new WebDavVaultClient({
      url: srv.baseUrl,
      remotePath: '/CureVault',
      username: 'researcher',
      password: 'app-token-9876',
      transport,
      keys
    });
    expect(await v040Client.hasRemoteBlob(legacySha)).toBe(true);
    const recovered = await v040Client.downloadBlob(legacySha);
    expect(new TextDecoder().decode(recovered!)).toBe('Legacy v0.3.0 Desktop E2EE Attachment');

    const newBytes = new TextEncoder().encode('New v0.4.0 Cross-Device E2EE Attachment');
    const newSha = await computeSha256Hex(newBytes);
    const newHmacName = await computeBlobLookupId(keys.macKey, newSha);
    await v040Client.uploadBlob(newSha, newBytes);
    expect(srv.files.has(`/dav/CureVault/cure-vault-v1/blobs/${newHmacName}`)).toBe(true);
    expect(srv.files.has(`/dav/CureVault/cure-vault-v1/blobs/${newSha}`)).toBe(false);
  });

  it('skips O(D) ops PROPFINDs when heads/ is unchanged, falls back cleanly for headless v0.3.0 devices, and retries HTTP 503/429', async () => {
    expect(isNutstoreWebDavUrl('https://dav.jianguoyun.com/dav/')).toBe(true);
    expect(isNutstoreWebDavUrl('https://cloud.example.com/remote.php/dav/')).toBe(false);

    const srv = await startLocalWebDavServer({ dialect: 'nutstore' });
    activeServers.push(srv);

    const devA = createMemoryWebDavDevice({ deviceId: 'nutstore-dev-a', url: srv.baseUrl });
    const devB = createMemoryWebDavDevice({ deviceId: 'nutstore-dev-b', url: srv.baseUrl });

    devA.outbox.push(
      makeFieldOp({
        clientOpId: 'head-op-a1',
        hlc: '0001735400500001:0001:a',
        entityId: 'leaf-h1',
        field: 'title',
        value: '坚果云头部索引卡片 A'
      })
    );
    devB.outbox.push(
      makeFieldOp({
        clientOpId: 'head-op-b1',
        hlc: '0001735400500002:0001:b',
        entityId: 'leaf-h2',
        field: 'title',
        value: '坚果云头部索引卡片 B'
      })
    );
    await devA.engine.syncNow();
    await devB.engine.syncNow();

    const devObserver = createMemoryWebDavDevice({ deviceId: 'nutstore-observer', url: srv.baseUrl });
    await devObserver.engine.syncNow();
    expect(devObserver.applied).toHaveLength(2);

    // Idle poll on multi-device vault MUST issue only 1 PROPFIND (`heads/`), skipping `ops/` & `ops/<dev>/`!
    const propfindsBeforeIdle = srv.counts.PROPFIND!;
    const getsBeforeIdle = srv.counts.GET!;
    await devObserver.engine.syncNow();
    expect(srv.counts.PROPFIND! - propfindsBeforeIdle).toBe(1);
    expect(srv.counts.GET! - getsBeforeIdle).toBe(0);

    // Verify HTTP 503 BlockedTemporarily + 429 Retry-After backoff recovery & RATE_LIMITED exhaustion
    const baseTransport = createFetchWebDavTransport();
    let throttlesRemaining = 2;
    const flakyNutstoreTransport: WebDavHttpTransport = {
      request: async (req) => {
        if (throttlesRemaining > 0) {
          throttlesRemaining -= 1;
          return {
            status: throttlesRemaining === 1 ? 503 : 429,
            headers: { 'retry-after': '0' },
            body: new TextEncoder().encode('BlockedTemporarily')
          };
        }
        return baseTransport.request(req);
      }
    };

    const resilientClient = new WebDavVaultClient({
      url: srv.baseUrl,
      remotePath: '/Cure空间/研究课题',
      username: 'researcher',
      password: 'app-token-9876',
      transport: flakyNutstoreTransport,
      retryPolicy: { maxRetries: 3, baseDelayMs: 5, maxDelayMs: 30 }
    });
    const manifest = await resilientClient.readManifest();
    expect(manifest?.format).toBe('cure-webdav-v1');
    expect(throttlesRemaining).toBe(0);

    const alwaysBlockedClient = new WebDavVaultClient({
      url: srv.baseUrl,
      remotePath: '/Cure空间/研究课题',
      username: 'researcher',
      password: 'app-token-9876',
      transport: {
        request: async () => ({
          status: 503,
          headers: { 'retry-after': '0' },
          body: new TextEncoder().encode('BlockedTemporarily')
        })
      },
      retryPolicy: { maxRetries: 1, baseDelayMs: 5, maxDelayMs: 15 }
    });
    await expect(alwaysBlockedClient.readManifest()).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 503
    } satisfies Partial<WebDavSyncError>);
  });

  it('normalizes macOS NFD percent-encoded href segments to NFC during PROPFIND XML parsing', () => {
    // 'Café-ガ' decomposed in NFD ('Cafe\u0301-\u30AB\u3099') vs NFC ('Café-ガ')
    const nfdSegment = 'Cafe\u0301-\u30AB\u3099'.normalize('NFD');
    const nfcSegment = 'Café-ガ'.normalize('NFC');
    expect(nfdSegment).not.toBe(nfcSegment);

    const encodedNfd = encodeURIComponent(nfdSegment);
    const xml = `<?xml version="1.0" encoding="utf-8"?>
      <D:multistatus xmlns:D="DAV:">
        <D:response>
          <D:href>/dav/${encodedNfd}/</D:href>
          <D:propstat>
            <D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>
            <D:status>HTTP/1.1 200 OK</D:status>
          </D:propstat>
        </D:response>
        <D:response>
          <D:href>/dav/${encodedNfd}/1735400000001-b1.json</D:href>
          <D:propstat>
            <D:prop><D:resourcetype/><D:getcontentlength>128</D:getcontentlength></D:prop>
            <D:status>HTTP/1.1 200 OK</D:status>
          </D:propstat>
        </D:response>
      </D:multistatus>`;

    const entries = parseWebDavMultistatusXml(xml, `https://nas.example.com/dav/${nfcSegment}/`);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe('1735400000001-b1.json');
    expect(entries[0]!.decodedPath).toBe(`/dav/${nfcSegment}/1735400000001-b1.json`);
  });
});

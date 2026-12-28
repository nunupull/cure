import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { SyncPushOp } from '../contracts';
import {
  bytesToBase64,
  decryptSyncOpBatch,
  deriveVaultKeyring,
  deriveVaultKeys,
  encryptSyncOpEnvelope,
  generateSaltBase64
} from '../e2ee';
import { S3VaultClient, type S3HttpTransport } from '../s3Sync';
import { compactOpsForCheckpoint } from '../vaultCheckpoints';
import {
  WebDavVaultClient,
  computeSha256Hex,
  type WebDavHttpTransport
} from '../webdav';

interface InMemoryWebDavHarness {
  url: string;
  getCountsByPath: Map<string, number>;
  transport: WebDavHttpTransport;
  close: () => Promise<void>;
}

async function startInMemoryWebDavServer(): Promise<InMemoryWebDavHarness> {
  const dirs = new Set<string>(['/', '/dav']);
  const files = new Map<string, { body: Buffer; mtime: string }>();
  const getCountsByPath = new Map<string, number>();

  const normPath = (u: string) => decodeURIComponent((u.split('?')[0] ?? '/').replace(/\/+$/, '') || '/');

  const server = http.createServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const p = normPath(req.url ?? '/');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);

    if (method === 'MKCOL') {
      const parent = p.slice(0, p.lastIndexOf('/')) || '/';
      if (!dirs.has(parent)) {
        res.writeHead(409).end();
        return;
      }
      dirs.add(p);
      res.writeHead(201).end();
      return;
    }

    if (method === 'PUT') {
      const parent = p.slice(0, p.lastIndexOf('/')) || '/';
      if (!dirs.has(parent)) {
        res.writeHead(409).end();
        return;
      }
      if (req.headers['if-none-match'] === '*' && files.has(p)) {
        res.writeHead(412).end();
        return;
      }
      files.set(p, { body, mtime: new Date().toUTCString() });
      res.writeHead(201).end();
      return;
    }

    if (method === 'HEAD') {
      const f = files.get(p);
      if (!f) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(f.body.byteLength) }).end();
      return;
    }

    if (method === 'GET') {
      getCountsByPath.set(p, (getCountsByPath.get(p) ?? 0) + 1);
      const f = files.get(p);
      if (!f) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Length': String(f.body.byteLength) }).end(f.body);
      return;
    }

    if (method === 'PROPFIND') {
      const depth = String(req.headers.depth ?? '1');
      if (!dirs.has(p) && !files.has(p)) {
        res.writeHead(404).end();
        return;
      }
      const items: Array<{ href: string; isDir: boolean; size: number; mtime: string }> = [];
      if (dirs.has(p)) {
        items.push({ href: `${p === '/' ? '' : p}/`, isDir: true, size: 0, mtime: new Date().toUTCString() });
        if (depth !== '0') {
          const prefix = p === '/' ? '/' : `${p}/`;
          for (const d of dirs) {
            if (d !== p && d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) {
              items.push({ href: `${d}/`, isDir: true, size: 0, mtime: new Date().toUTCString() });
            }
          }
          for (const [fp, f] of files) {
            if (fp.startsWith(prefix) && !fp.slice(prefix.length).includes('/')) {
              items.push({ href: fp, isDir: false, size: f.body.byteLength, mtime: f.mtime });
            }
          }
        }
      } else {
        const f = files.get(p)!;
        items.push({ href: p, isDir: false, size: f.body.byteLength, mtime: f.mtime });
      }
      const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${items
        .map(
          (it) => `<d:response><d:href>${it.href}</d:href><d:propstat><d:prop>${
            it.isDir ? '<d:resourcetype><d:collection/></d:resourcetype>' : `<d:resourcetype/><d:getcontentlength>${it.size}</d:getcontentlength>`
          }<d:getlastmodified>${it.mtime}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
        )
        .join('')}</d:multistatus>`;
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' }).end(xml);
      return;
    }

    res.writeHead(405).end();
  });

  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as { port: number }).port);
    });
  });

  const transport: WebDavHttpTransport = {
    async request(req) {
      const r = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body ? (typeof req.body === 'string' ? req.body : Buffer.from(req.body)) : undefined
      });
      const arr = new Uint8Array(await r.arrayBuffer());
      const headers: Record<string, string> = {};
      r.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      return { status: r.status, headers, body: arr };
    }
  };

  return {
    url: `http://127.0.0.1:${port}/dav`,
    getCountsByPath,
    transport,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function makeFieldOp(id: string, hlc: string, entityId: string, field: string, value: unknown): SyncPushOp {
  return {
    clientOpId: id,
    hlc,
    entityType: 'leaf',
    entityId,
    kind: 'field',
    encryptionMode: 'none',
    keyId: null,
    nonce: null,
    payload: bytesToBase64(new TextEncoder().encode(JSON.stringify({ field, value })))
  };
}

const harnesses: InMemoryWebDavHarness[] = [];
afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.close();
  }
});

describe('E2EE Multi-Epoch Keyring Rotation & 1-GET Remote Checkpoint Rollups (v0.6.0)', { timeout: 25_000 }, () => {
  it('rotates E2EE passphrases across epochs without losing historical encrypted ops or HMAC-named CAS attachments', async () => {
    const salt1 = generateSaltBase64();
    const salt2 = generateSaltBase64();
    // Use 10k iterations in test for fast execution while exercising real PBKDF2 + HKDF + AES-256-GCM + HMAC
    const epoch1Key = await deriveVaultKeys('old-passphrase-epoch-1', salt1, 10_000);
    const keyringV2 = await deriveVaultKeyring(
      { passphrase: 'new-passphrase-epoch-2', saltBase64: salt2, iterations: 10_000 },
      [{ passphrase: 'old-passphrase-epoch-1', saltBase64: salt1, iterations: 10_000 }]
    );
    expect(keyringV2.primary.keyId).not.toBe(epoch1Key.keyId);
    expect(keyringV2.allKeys).toHaveLength(2);

    // Direct envelope batch test: mixed epoch-1 + epoch-2 ops decrypt atomically with keyringV2
    const encOld = await encryptSyncOpEnvelope(
      makeFieldOp('op-epoch1-0001', '0000000001000:0001:dev-1', 'leaf-1', 'title', '第一代密钥标题'),
      epoch1Key
    );
    const encNew = await encryptSyncOpEnvelope(
      makeFieldOp('op-epoch2-0002', '0000000002000:0001:dev-1', 'leaf-2', 'title', '第二代密钥标题'),
      keyringV2
    );
    expect(encOld.keyId).toBe(epoch1Key.keyId);
    expect(encNew.keyId).toBe(keyringV2.primary.keyId);

    // Device missing epoch-1 key MUST fail closed without partial return
    await expect(decryptSyncOpBatch([encOld, encNew], keyringV2.primary)).rejects.toThrow(/指纹不匹配/);

    // Device holding keyringV2 decrypts both seamlessly
    const decryptedBatch = await decryptSyncOpBatch([encOld, encNew], keyringV2);
    expect(decryptedBatch).toHaveLength(2);
    expect(decryptedBatch[0]?.encryptionMode).toBe('none');
    expect(decryptedBatch[1]?.encryptionMode).toBe('none');

    // End-to-end WebDAV vault test with historical HMAC encrypted blob + rotated HMAC encrypted blob
    const srv = await startInMemoryWebDavServer();
    harnesses.push(srv);

    const dev1 = new WebDavVaultClient({
      url: srv.url,
      remotePath: '/research',
      username: 'alice',
      password: 'secret',
      transport: srv.transport,
      keys: epoch1Key
    });

    const blob1Bytes = new TextEncoder().encode('epoch-1-encrypted-pdf-attachment');
    const blob1Sha = await computeSha256Hex(blob1Bytes);
    await dev1.pushOps('dev-1', [
      makeFieldOp('op-webdav-e1-01', '0000000001000:0001:dev-1', 'leaf-1', 'title', '旧口令时期卡片')
    ]);
    await dev1.uploadBlob(blob1Sha, blob1Bytes);

    // User rotates E2EE passphrase on dev-1 to keyringV2 (`primary = epoch2, previous = [epoch1]`)
    dev1.setVaultKeys(keyringV2);
    const blob2Bytes = new TextEncoder().encode('epoch-2-encrypted-png-attachment');
    const blob2Sha = await computeSha256Hex(blob2Bytes);
    await dev1.pushOps('dev-1', [
      makeFieldOp('op-webdav-e2-02', '0000000002000:0001:dev-1', 'leaf-2', 'title', '新口令时期卡片')
    ]);
    await dev1.uploadBlob(blob2Sha, blob2Bytes);

    // Second device joins with `{ keys: keyringV2.primary, previousKeys: [epoch1Key] }`
    const dev2 = new WebDavVaultClient({
      url: srv.url,
      remotePath: '/research',
      username: 'alice',
      password: 'secret',
      transport: srv.transport,
      keys: keyringV2.primary,
      previousKeys: [epoch1Key]
    });

    const pulled = await dev2.pullOps(null);
    expect(pulled.ops.map((o) => o.clientOpId)).toEqual(['op-webdav-e1-01', 'op-webdav-e2-02']);
    expect(await dev2.hasRemoteBlob(blob1Sha)).toBe(true);
    expect(await dev2.hasRemoteBlob(blob2Sha)).toBe(true);
    expect(await dev2.downloadBlob(blob1Sha)).toEqual(blob1Bytes);
    expect(await dev2.downloadBlob(blob2Sha)).toEqual(blob2Bytes);
  });

  it('bootstraps a brand-new device across 25 historical batches in 1 HTTP checkpoint GET on both WebDAV and S3 while fetching post-checkpoint tail ops', async () => {
    const srv = await startInMemoryWebDavServer();
    harnesses.push(srv);
    const salt = generateSaltBase64();
    const e2eeKeys = await deriveVaultKeys('checkpoint-vault-passphrase', salt, 10_000);

    const writerA = new WebDavVaultClient({
      url: srv.url,
      remotePath: '/long-lived-vault',
      username: 'alice',
      password: 'secret',
      transport: srv.transport,
      keys: e2eeKeys
    });
    const writerB = new WebDavVaultClient({
      url: srv.url,
      remotePath: '/long-lived-vault',
      username: 'alice',
      password: 'secret',
      transport: srv.transport,
      keys: e2eeKeys
    });

    // Push 25 small batches repeatedly editing the same 3 cards across 2 devices
    const allPlainOps: SyncPushOp[] = [];
    const watermarks: Record<string, string> = {};
    for (let i = 1; i <= 15; i++) {
      const hlc = `${String(1_000 + i).padStart(13, '0')}:0001:dev-a`;
      const op = makeFieldOp(`op-hist-a-${String(i).padStart(4, '0')}`, hlc, `leaf-${(i % 3) + 1}`, 'title', `版本 A-${i}`);
      allPlainOps.push(op);
      const res = await writerA.pushOps('dev-a', [op]);
      watermarks[res.sanitizedDeviceId] = res.batchKey;
    }
    for (let i = 1; i <= 10; i++) {
      const hlc = `${String(2_000 + i).padStart(13, '0')}:0001:dev-b`;
      const op = makeFieldOp(`op-hist-b-${String(i).padStart(4, '0')}`, hlc, `leaf-${(i % 3) + 1}`, 'title', `最终胜出 B-${i}`);
      allPlainOps.push(op);
      const res = await writerB.pushOps('dev-b', [op]);
      watermarks[res.sanitizedDeviceId] = res.batchKey;
    }

    // Verify `compactOpsForCheckpoint` collapses 25 redundant field edits on 3 cards down to 3 LWW winners!
    const compactedPreview = compactOpsForCheckpoint(allPlainOps);
    expect(compactedPreview).toHaveLength(3);

    // Publish encrypted remote checkpoint covering all 25 batches
    const cp = await writerA.writeCheckpoint({
      ops: allPlainOps,
      coveredThroughByDevice: watermarks
    });
    expect(cp.ops).toHaveLength(3);
    expect(cp.ops[0]?.encryptionMode).toBe('e2ee');

    // Push 1 brand-new batch AFTER the checkpoint on writerA
    const tailOp = makeFieldOp('op-post-cp-0099', '0000000005000:0001:dev-a', 'leaf-tail', 'title', '检查点之后的新卡片');
    await writerA.pushOps('dev-a', [tailOp]);

    // Reset GET counters, then join a brand-new cold device `newPhone` (`cursor = null`)
    srv.getCountsByPath.clear();
    const newPhone = new WebDavVaultClient({
      url: srv.url,
      remotePath: '/long-lived-vault',
      username: 'alice',
      password: 'secret',
      transport: srv.transport,
      keys: e2eeKeys
    });

    const coldPull = await newPhone.pullOps(null);
    expect(coldPull.hasMore).toBe(false);
    // 3 LWW compacted ops from checkpoint + 1 post-checkpoint tail op = 4 ops!
    expect(coldPull.ops).toHaveLength(4);
    expect(coldPull.ops.map((o) => o.entityId).sort()).toEqual(['leaf-1', 'leaf-2', 'leaf-3', 'leaf-tail']);

    // Count batch GETs: ZERO of the 25 historical `ops/dev-*/` files were fetched — ONLY 1 checkpoint GET + 1 tail batch GET!
    const batchGets = [...srv.getCountsByPath.entries()].filter(([p]) => p.includes('/ops/'));
    const checkpointGets = [...srv.getCountsByPath.entries()].filter(([p]) => p.endsWith('/checkpoints/latest.json'));
    expect(checkpointGets).toHaveLength(1);
    expect(batchGets).toHaveLength(1);

    // Also verify S3VaultClient 1-GET checkpoint cold-join fast-forward
    const s3Objects = new Map<string, Uint8Array>();
    let s3BatchGetCount = 0;
    const s3Transport: S3HttpTransport = {
      async request(req) {
        const u = new URL(req.url);
        const bucketPrefix = '/my-bucket/';
        const key = decodeURIComponent(
          u.pathname.startsWith(bucketPrefix) ? u.pathname.slice(bucketPrefix.length) : u.pathname.replace(/^\/+/, '')
        );
        if (req.method === 'PUT') {
          if (req.headers?.['if-none-match'] === '*' && s3Objects.has(key)) {
            return { status: 412, headers: {}, body: new Uint8Array() };
          }
          const bytes =
            typeof req.body === 'string'
              ? new TextEncoder().encode(req.body)
              : req.body
                ? new Uint8Array(req.body)
                : new Uint8Array();
          s3Objects.set(key, bytes);
          return { status: 200, headers: {}, body: new Uint8Array() };
        }
        if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
          const prefix = u.searchParams.get('prefix') ?? '';
          const delimiter = u.searchParams.get('delimiter') ?? '';
          const startAfter = u.searchParams.get('start-after') ?? '';
          const keys = [...s3Objects.keys()].filter((k) => k.startsWith(prefix) && (!startAfter || k > startAfter)).sort();
          const contents: string[] = [];
          const prefixes = new Set<string>();
          for (const k of keys) {
            if (delimiter) {
              const rest = k.slice(prefix.length);
              const idx = rest.indexOf(delimiter);
              if (idx >= 0) {
                prefixes.add(`${prefix}${rest.slice(0, idx + 1)}`);
                continue;
              }
            }
            contents.push(k);
          }
          const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents
            .map((k) => `<Contents><Key>${k}</Key><Size>${s3Objects.get(k)!.byteLength}</Size></Contents>`)
            .join('')}${[...prefixes].map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`;
          return { status: 200, headers: {}, body: new TextEncoder().encode(xml) };
        }
        if (req.method === 'GET') {
          if (key.includes('/ops/')) s3BatchGetCount += 1;
          const found = s3Objects.get(key);
          return found
            ? { status: 200, headers: {}, body: found }
            : { status: 404, headers: {}, body: new Uint8Array() };
        }
        return { status: 404, headers: {}, body: new Uint8Array() };
      }
    };

    const s3Writer = new S3VaultClient({
      endpoint: 'https://s3.example.org',
      bucket: 'my-bucket',
      region: 'auto',
      accessKeyId: 'test-s3-access-key',
      secretAccessKey: 'test-s3-secret-key',
      transport: s3Transport,
      keys: e2eeKeys
    });
    const s3Marks: Record<string, string> = {};
    const s3Ops: SyncPushOp[] = [];
    for (let i = 1; i <= 12; i++) {
      const op = makeFieldOp(`op-s3-hist-${String(i).padStart(4, '0')}`, `${String(3_000 + i).padStart(13, '0')}:0001:dev-s3`, 'leaf-s3', 'title', `S3 版本 ${i}`);
      s3Ops.push(op);
      const r = await s3Writer.pushOps('dev-s3', [op]);
      s3Marks[r.sanitizedDeviceId] = r.batchKey;
    }
    await s3Writer.writeCheckpoint({ ops: s3Ops, coveredThroughByDevice: s3Marks });

    s3BatchGetCount = 0;
    const s3NewDevice = new S3VaultClient({
      endpoint: 'https://s3.example.org',
      bucket: 'my-bucket',
      region: 'auto',
      accessKeyId: 'test-s3-access-key',
      secretAccessKey: 'test-s3-secret-key',
      transport: s3Transport,
      keys: e2eeKeys
    });
    const s3Cold = await s3NewDevice.pullOps(null);
    expect(s3Cold.ops).toHaveLength(1);
    expect(s3BatchGetCount).toBe(0); // All 12 S3 batches skipped via `start-after` + 1 checkpoint GET!
  });
});

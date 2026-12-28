import { describe, expect, it } from 'vitest';
import {
  S3SyncEngine,
  S3VaultClient,
  SyncEngine,
  WebDavSyncEngine,
  WebDavVaultClient,
  deriveVaultKeyring,
  deriveVaultKeys,
  generateSaltBase64,
  type LocalSyncStore,
  type PullResponse,
  type PushResponse,
  type S3HttpRequest,
  type S3HttpResponse,
  type S3HttpTransport,
  type SequencedOp,
  type SyncPushOp,
  type SyncSequenceGapInfo,
  type SyncTransport,
  type WebDavHttpRequest,
  type WebDavHttpResponse,
  type WebDavHttpTransport,
  type WebDavLocalSyncStore
} from '../index';

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeFieldPayload(field: string, value: unknown): string {
  return Buffer.from(JSON.stringify({ field, value }), 'utf8').toString('base64');
}

function decodeField(b64: string): { field: string; value: unknown } {
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as { field: string; value: unknown };
}

class InMemoryWebDavServer {
  readonly files = new Map<string, { bytes: Uint8Array; etag: string; mtime: string }>();
  readonly dirs = new Set<string>(['/']);
  private etagSeq = 1;
  failPutHeadForDevice = new Set<string>();
  failFirstConditionalCheckpointPut = false;
  transientRateLimitRate = 0;
  rng: () => number = Math.random;

  private normPath(urlStr: string): string {
    const p = decodeURIComponent(new URL(urlStr).pathname).replace(/\/+$/, '');
    return p || '/';
  }

  readonly transport: WebDavHttpTransport = {
    request: async (req: WebDavHttpRequest): Promise<WebDavHttpResponse> => {
      if (this.transientRateLimitRate > 0 && this.rng() < this.transientRateLimitRate) {
        return {
          status: this.rng() < 0.5 ? 429 : 503,
          headers: { 'retry-after': '0' },
          body: new Uint8Array(0)
        };
      }
      const p = this.normPath(req.url);
      if (req.method === 'MKCOL') {
        const parent = p.slice(0, p.lastIndexOf('/')) || '/';
        if (!this.dirs.has(parent)) return { status: 409, headers: {}, body: new Uint8Array(0) };
        this.dirs.add(p);
        return { status: 201, headers: {}, body: new Uint8Array(0) };
      }
      if (req.method === 'PUT') {
        for (const blockedDev of this.failPutHeadForDevice) {
          if (p.endsWith(`/heads/${blockedDev}.json`)) {
            return { status: 500, headers: {}, body: enc.encode('injected_head_write_failure') };
          }
        }
        const existing = this.files.get(p);
        const ifNoneMatch = req.headers?.['If-None-Match'] ?? req.headers?.['if-none-match'];
        if (ifNoneMatch === '*' && existing) {
          return { status: 412, headers: {}, body: new Uint8Array(0) };
        }
        const ifMatch = req.headers?.['If-Match'] ?? req.headers?.['if-match'];
        if (p.endsWith('/checkpoints/latest.json') && this.failFirstConditionalCheckpointPut && ifMatch) {
          this.failFirstConditionalCheckpointPut = false;
          // Simulate a concurrent peer sneaking in an update right before our PUT!
          if (existing) {
            const mutated = JSON.parse(dec.decode(existing.bytes)) as {
              coveredThroughByDevice: Record<string, string>;
              ops: SyncPushOp[];
            };
            mutated.coveredThroughByDevice['concurrent-peer'] = '0001739999999999-ffffffffffffffff.json';
            mutated.ops.push({
              clientOpId: 'op-concurrent-peer-1',
              hlc: '0001739999999:0001:concurrent-peer',
              entityType: 'desk',
              entityId: 'desk-concurrent',
              kind: 'field',
              encryptionMode: 'none',
              keyId: null,
              nonce: null,
              payload: makeFieldPayload('title', '并发检查点保留白板')
            });
            this.files.set(p, {
              bytes: enc.encode(JSON.stringify(mutated)),
              etag: `"etag-${++this.etagSeq}"`,
              mtime: new Date().toUTCString()
            });
          }
          return { status: 412, headers: {}, body: new Uint8Array(0) };
        }
        if (ifMatch && (!existing || existing.etag !== ifMatch)) {
          return { status: 412, headers: {}, body: new Uint8Array(0) };
        }
        const parent = p.slice(0, p.lastIndexOf('/')) || '/';
        this.dirs.add(parent);
        const bytes =
          typeof req.body === 'string'
            ? enc.encode(req.body)
            : req.body instanceof Uint8Array
              ? new Uint8Array(req.body)
              : new Uint8Array(0);
        const etag = `"etag-${++this.etagSeq}"`;
        this.files.set(p, { bytes, etag, mtime: new Date().toUTCString() });
        return { status: 201, headers: { etag }, body: new Uint8Array(0) };
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const hit = this.files.get(p);
        if (!hit) return { status: 404, headers: {}, body: new Uint8Array(0) };
        return {
          status: 200,
          headers: { etag: hit.etag, 'content-length': String(hit.bytes.byteLength) },
          body: req.method === 'HEAD' ? new Uint8Array(0) : hit.bytes
        };
      }
      if (req.method === 'PROPFIND') {
        const depth = req.headers?.['Depth'] ?? req.headers?.['depth'] ?? '1';
        if (!this.dirs.has(p) && !this.files.has(p)) {
          return { status: 404, headers: {}, body: new Uint8Array(0) };
        }
        const responses: string[] = [];
        const addDir = (dp: string) => {
          const href = dp === '/' ? '/' : `${dp}/`;
          responses.push(
            `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
          );
        };
        const addFile = (fp: string, info: { bytes: Uint8Array; etag: string; mtime: string }) => {
          const escEtag = info.etag.replace(/"/g, '&quot;');
          responses.push(
            `<d:response><d:href>${fp}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${info.bytes.byteLength}</d:getcontentlength><d:getetag>${escEtag}</d:getetag><d:getlastmodified>${info.mtime}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
          );
        };
        if (this.dirs.has(p)) {
          addDir(p);
          if (depth !== '0') {
            const prefix = p === '/' ? '/' : `${p}/`;
            for (const sub of this.dirs) {
              if (sub !== p && sub.startsWith(prefix) && !sub.slice(prefix.length).includes('/')) {
                addDir(sub);
              }
            }
            for (const [fp, info] of this.files) {
              if (fp.startsWith(prefix) && !fp.slice(prefix.length).includes('/')) {
                addFile(fp, info);
              }
            }
          }
        } else {
          addFile(p, this.files.get(p)!);
        }
        const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join('')}</d:multistatus>`;
        return { status: 207, headers: { 'content-type': 'application/xml' }, body: enc.encode(xml) };
      }
      return { status: 405, headers: {}, body: new Uint8Array(0) };
    }
  };
}

class InMemoryS3Server {
  readonly objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  private etagSeq = 1;

  readonly transport: S3HttpTransport = {
    request: async (req: S3HttpRequest): Promise<S3HttpResponse> => {
      const u = new URL(req.url);
      const bucketPrefix = '/chaos-bucket';
      const rawKey = decodeURIComponent(
        u.pathname.startsWith(bucketPrefix) ? u.pathname.slice(bucketPrefix.length).replace(/^\/+/, '') : u.pathname.replace(/^\/+/, '')
      );
      if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
        const prefix = u.searchParams.get('prefix') ?? '';
        const delimiter = u.searchParams.get('delimiter') ?? '';
        const startAfter = u.searchParams.get('start-after') ?? '';
        const allKeys = [...this.objects.keys()]
          .filter((k) => k.startsWith(prefix) && (!startAfter || k > startAfter))
          .sort();
        const contents: string[] = [];
        const commonPrefixes = new Set<string>();
        for (const k of allKeys) {
          if (delimiter) {
            const rest = k.slice(prefix.length);
            const idx = rest.indexOf(delimiter);
            if (idx >= 0) {
              commonPrefixes.add(`${prefix}${rest.slice(0, idx + delimiter.length)}`);
              continue;
            }
          }
          const obj = this.objects.get(k)!;
          contents.push(`<Contents><Key>${k}</Key><Size>${obj.bytes.byteLength}</Size><ETag>${obj.etag}</ETag></Contents>`);
        }
        const cpXml = [...commonPrefixes].sort().map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('');
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents.join('')}${cpXml}</ListBucketResult>`;
        return { status: 200, headers: { 'content-type': 'application/xml' }, body: enc.encode(xml) };
      }
      if (req.method === 'PUT') {
        const existing = this.objects.get(rawKey);
        const ifNone = req.headers?.['If-None-Match'] ?? req.headers?.['if-none-match'];
        if (ifNone === '*' && existing) return { status: 412, headers: {}, body: new Uint8Array(0) };
        const ifMatch = req.headers?.['If-Match'] ?? req.headers?.['if-match'];
        if (ifMatch && (!existing || existing.etag !== ifMatch)) {
          return { status: 412, headers: {}, body: new Uint8Array(0) };
        }
        const bytes =
          typeof req.body === 'string'
            ? enc.encode(req.body)
            : req.body instanceof Uint8Array
              ? new Uint8Array(req.body)
              : new Uint8Array(0);
        const etag = `"s3-etag-${++this.etagSeq}"`;
        this.objects.set(rawKey, { bytes, etag });
        return { status: 200, headers: { etag }, body: new Uint8Array(0) };
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const hit = this.objects.get(rawKey);
        if (!hit) return { status: 404, headers: {}, body: new Uint8Array(0) };
        return {
          status: 200,
          headers: { etag: hit.etag, 'content-length': String(hit.bytes.byteLength) },
          body: req.method === 'HEAD' ? new Uint8Array(0) : hit.bytes
        };
      }
      return { status: 405, headers: {}, body: new Uint8Array(0) };
    }
  };
}

class SimLwwPeerStore implements WebDavLocalSyncStore {
  cursor: string | null = null;
  outbox: SyncPushOp[] = [];
  readonly fields = new Map<string, { value: unknown; hlc: string; opId: string }>();

  emitLocalField(
    opId: string,
    hlc: string,
    entityType: SyncPushOp['entityType'],
    entityId: string,
    field: string,
    value: unknown
  ): void {
    const key = `${entityType}:${entityId}:${field}`;
    const prev = this.fields.get(key);
    if (!prev || hlc > prev.hlc || (hlc === prev.hlc && opId > prev.opId)) {
      this.fields.set(key, { value, hlc, opId });
    }
    this.outbox.push({
      clientOpId: opId,
      hlc,
      entityType,
      entityId,
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: makeFieldPayload(field, value)
    });
  }

  async getCursor(): Promise<string | null> {
    return this.cursor;
  }
  async setCursor(c: string): Promise<void> {
    this.cursor = c;
  }
  async peekOutbox(limit: number): Promise<SyncPushOp[]> {
    return this.outbox.slice(0, limit);
  }
  async countOutbox(): Promise<number> {
    return this.outbox.length;
  }
  async removeOutbox(ids: string[]): Promise<void> {
    const set = new Set(ids);
    this.outbox = this.outbox.filter((o) => !set.has(o.clientOpId));
  }
  async applyRemoteOps(ops: SequencedOp[]): Promise<void> {
    for (const op of ops) {
      if (op.kind !== 'field') continue;
      const { field, value } = decodeField(op.payload);
      const key = `${op.entityType}:${op.entityId}:${field}`;
      const prev = this.fields.get(key);
      if (!prev || op.hlc > prev.hlc || (op.hlc === prev.hlc && op.clientOpId > prev.opId)) {
        this.fields.set(key, { value, hlc: op.hlc, opId: op.clientOpId });
      }
    }
  }
  async buildCheckpointSnapshotOps(): Promise<SyncPushOp[]> {
    const out: SyncPushOp[] = [];
    for (const [k, v] of this.fields) {
      const [entityType, entityId, field] = k.split(':') as [SyncPushOp['entityType'], string, string];
      out.push({
        clientOpId: v.opId,
        hlc: v.hlc,
        entityType,
        entityId,
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: makeFieldPayload(field, v.value)
      });
    }
    return out;
  }
  canonicalSnapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const k of [...this.fields.keys()].sort()) {
      out[k] = this.fields.get(k)!.value;
    }
    return out;
  }
}

describe('v0.9.0 Sync Protocol Hardening: Head-Hint Self-Healing, Checkpoint Merge, Sequence Gaps & Seeded Multi-Peer Chaos', { timeout: 45_000 }, () => {
  it('recovers from failed best-effort WebDAV PUT heads/<device>.json on the 8th poll even while noisy peers keep pushing', async () => {
    const dav = new InMemoryWebDavServer();
    const mkClient = () =>
      new WebDavVaultClient({
        url: 'https://nas.local/webdav',
        remotePath: '/CureSync',
        username: 'alice',
        password: 'pw',
        transport: dav.transport,
        retryPolicy: { maxRetries: 1, baseDelayMs: 5, maxDelayMs: 10 }
      });

    const clientA = mkClient();
    const clientB = mkClient();
    const clientC = mkClient();

    // 1) dev-B pushes Batch 1 cleanly -> `heads/dev-B.json` is written and cached by dev-A
    await clientB.pushOps('dev-B', [
      {
        clientOpId: 'op-b-initial-1',
        hlc: '0001730000100:0001:dev-B',
        entityType: 'leaf',
        entityId: 'leaf-b',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: makeFieldPayload('title', '版本一')
      }
    ]);
    let pullA = await clientA.pullOps(null);
    expect(pullA.ops).toHaveLength(1);
    let cursorA = pullA.serializedCursor;

    // 2) Inject failure ONLY on `PUT heads/dev-B.json`: dev-B pushes Batch 2 (`ops/dev-B/*.json` succeeds, head stays stale!)
    dav.failPutHeadForDevice.add('dev-B');
    await clientB.pushOps('dev-B', [
      {
        clientOpId: 'op-b-hidden-2',
        hlc: '0001730000200:0001:dev-B',
        entityType: 'leaf',
        entityId: 'leaf-b',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: makeFieldPayload('title', '版本二（头索引未更新）')
      }
    ]);

    // 3) Even while noisy dev-C pushes new batches every cycle, dev-A MUST force a full device dir scan by poll <= 9 and discover `op-b-hidden-2`!
    let discoveredHiddenOp = false;
    for (let cycle = 1; cycle <= 10; cycle++) {
      await clientC.pushOps('dev-C', [
        {
          clientOpId: `op-c-noisy-${String(cycle).padStart(3, '0')}`,
          hlc: `0001730001${String(cycle).padStart(3, '0')}:0001:dev-C`,
          entityType: 'desk',
          entityId: 'desk-c',
          kind: 'field',
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: makeFieldPayload('title', `高频推送 ${cycle}`)
        }
      ]);
      pullA = await clientA.pullOps(cursorA);
      cursorA = pullA.serializedCursor;
      if (pullA.ops.some((o) => o.clientOpId === 'op-b-hidden-2')) {
        discoveredHiddenOp = true;
        break;
      }
    }
    expect(discoveredHiddenOp).toBe(true);
  });

  it('merges concurrent WebDAV & S3 checkpoints with If-Match 412 retry without regressing device watermarks or dropping concurrent ops', async () => {
    const dav = new InMemoryWebDavServer();
    const client1 = new WebDavVaultClient({
      url: 'https://nas.local/webdav',
      remotePath: '/CkptRace',
      username: 'alice',
      password: 'pw',
      transport: dav.transport
    });
    const client2 = new WebDavVaultClient({
      url: 'https://nas.local/webdav',
      remotePath: '/CkptRace',
      username: 'alice',
      password: 'pw',
      transport: dav.transport
    });

    await client1.writeCheckpoint({
      coveredThroughByDevice: { 'dev-A': '0001730000500-aaaaaaaaaaaaaaaa.json', 'dev-B': '0001730000100-bbbbbbbbbbbbbbbb.json' },
      ops: [
        {
          clientOpId: 'op-only-in-cp1',
          hlc: '0001730000500:0001:dev-A',
          entityType: 'leaf',
          entityId: 'leaf-a-only',
          kind: 'field',
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: makeFieldPayload('title', '设备A独有卡片')
        }
      ]
    });

    // Inject a 412 ETag race during client2's conditional checkpoint PUT (which also adds `concurrent-peer`!)
    dav.failFirstConditionalCheckpointPut = true;
    const mergedCp = await client2.writeCheckpoint({
      coveredThroughByDevice: { 'dev-A': '0001730000200-1111111111111111.json', 'dev-B': '0001730000900-cccccccccccccccc.json' },
      ops: [
        {
          clientOpId: 'op-from-cp2',
          hlc: '0001730000900:0001:dev-B',
          entityType: 'leaf',
          entityId: 'leaf-b-only',
          kind: 'field',
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: makeFieldPayload('title', '设备B新增卡片')
        }
      ]
    });

    expect(mergedCp.coveredThroughByDevice['dev-A']).toBe('0001730000500-aaaaaaaaaaaaaaaa.json');
    expect(mergedCp.coveredThroughByDevice['dev-B']).toBe('0001730000900-cccccccccccccccc.json');
    expect(mergedCp.coveredThroughByDevice['concurrent-peer']).toBe('0001739999999999-ffffffffffffffff.json');

    // Brand-new client3 cold-bootstrapping from `checkpoints/latest.json` receives ALL 3 merged entities!
    const client3 = new WebDavVaultClient({
      url: 'https://nas.local/webdav',
      remotePath: '/CkptRace',
      username: 'alice',
      password: 'pw',
      transport: dav.transport
    });
    const coldPull = await client3.pullOps(null);
    expect(coldPull.usedCheckpoint).toBe(true);
    expect(coldPull.ops.map((o) => o.entityId).sort()).toEqual([
      'desk-concurrent',
      'leaf-a-only',
      'leaf-b-only'
    ]);

    // Verify S3VaultClient read-merge-write checkpoint parity as well
    const s3 = new InMemoryS3Server();
    const mkS3 = () =>
      new S3VaultClient({
        endpoint: 'http://127.0.0.1:9000',
        bucket: 'chaos-bucket',
        region: 'us-east-1',
        accessKeyId: 'AKIA_TEST',
        secretAccessKey: 'SECRET_TEST_KEY',
        transport: s3.transport
      });
    await mkS3().writeCheckpoint({
      coveredThroughByDevice: { 'dev-A': '0001730000800-aaaaaaaaaaaaaaaa.json' },
      ops: [
        {
          clientOpId: 'op-s3-cp-a',
          hlc: '0001730000800:0001:dev-A',
          entityType: 'leaf',
          entityId: 'leaf-s3-a',
          kind: 'field',
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: makeFieldPayload('title', 'S3快照A')
        }
      ]
    });
    const s3Merged = await mkS3().writeCheckpoint({
      coveredThroughByDevice: { 'dev-A': '0001730000300-0000000000000000.json', 'dev-B': '0001730000950-bbbbbbbbbbbbbbbb.json' },
      ops: [
        {
          clientOpId: 'op-s3-cp-b',
          hlc: '0001730000950:0001:dev-B',
          entityType: 'leaf',
          entityId: 'leaf-s3-b',
          kind: 'field',
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: makeFieldPayload('title', 'S3快照B')
        }
      ]
    });
    expect(s3Merged.coveredThroughByDevice['dev-A']).toBe('0001730000800-aaaaaaaaaaaaaaaa.json');
    expect(s3Merged.coveredThroughByDevice['dev-B']).toBe('0001730000950-bbbbbbbbbbbbbbbb.json');
    const s3Cold = await mkS3().pullOps(null);
    expect(s3Cold.ops.map((o) => o.entityId).sort()).toEqual(['leaf-s3-a', 'leaf-s3-b']);
  });

  it('detects minRetainedSeq history gaps and server seq rollbacks in SyncEngine without silent cursor skipping', async () => {
    let serverMinRetained = 50;
    let serverOps: SequencedOp[] = [
      {
        seq: 51,
        clientOpId: 'op-retained-51',
        hlc: '0001730000051:0001:srv',
        entityType: 'leaf',
        entityId: 'leaf-51',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: makeFieldPayload('title', '保留区间卡片'),
        serverTime: 1730000051
      }
    ];
    let localCursor = 12;
    const gapEvents: SyncSequenceGapInfo[] = [];
    const appliedSeqs: number[] = [];

    const transport: SyncTransport = {
      push: async (): Promise<PushResponse> => ({ acceptedCount: 0, duplicateCount: 0, latestSeq: 51, rejected: [] }),
      pull: async (_vid, sinceSeq): Promise<PullResponse> => {
        const matching = serverOps.filter((o) => o.seq > sinceSeq);
        const latestSeq = serverOps.reduce((mx, o) => Math.max(mx, o.seq), 0);
        return { ops: matching, latestSeq, hasMore: false, minRetainedSeq: serverMinRetained };
      }
    };
    const store: LocalSyncStore = {
      getLastPulledSeq: async () => localCursor,
      setLastPulledSeq: async (s) => { localCursor = s; },
      peekOutbox: async () => [],
      countOutbox: async () => 0,
      removeOutbox: async () => {},
      applyRemoteOps: async (ops) => { for (const o of ops) appliedSeqs.push(o.seq); },
      onSequenceGapDetected: async (info) => {
        gapEvents.push(info);
        return info.reason === 'server_rollback' ? 0 : info.minRetainedSeq;
      }
    };

    const engine = new SyncEngine('vault-1', 'dev-1', transport, store);

    // 1) `localCursor (12) < minRetainedSeq (50)` -> fires `history_pruned`, realigns to 50 -> pulls 51, reports `warning`
    await engine.syncNow();
    expect(gapEvents).toHaveLength(1);
    expect(gapEvents[0]).toMatchObject({ localCursor: 12, minRetainedSeq: 50, latestSeq: 51, reason: 'history_pruned' });
    expect(localCursor).toBe(51);
    expect(appliedSeqs).toEqual([51]);
    expect(engine.getState().status).toBe('warning');
    expect(engine.getState().lastError).toContain('最早保留 #50');

    // 2) Simulate server DB backup rollback (`latestSeq = 10 < localCursor = 51`) -> fires `server_rollback`, resets cursor to 0, re-pulls seq 10!
    serverMinRetained = 0;
    serverOps = [
      {
        seq: 10,
        clientOpId: 'op-post-rollback-10',
        hlc: '0001730000999:0001:srv',
        entityType: 'leaf',
        entityId: 'leaf-rb',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: makeFieldPayload('title', '回滚后新写入卡片'),
        serverTime: 1730000999
      }
    ];
    await engine.syncNow();
    expect(gapEvents).toHaveLength(2);
    expect(gapEvents[1]).toMatchObject({ localCursor: 51, latestSeq: 10, reason: 'server_rollback' });
    expect(localCursor).toBe(10);
    expect(appliedSeqs).toContain(10);
    expect(engine.getState().status).toBe('warning');
    expect(engine.getState().lastError).toContain('回退');
  });

  it('Worst-Tier Seeded Mulberry32 4-Peer WebDAV & S3 Partition + 429/503 + Keyring Rotation + Checkpoint Chaos converges 100%', async () => {
    const envSeed = process.env.CURE_CHAOS_SEED ? Number.parseInt(process.env.CURE_CHAOS_SEED, 10) : null;
    const seeds = envSeed && Number.isFinite(envSeed) ? [envSeed] : [101, 202, 303, 404, 505, 606, 707, 808];

    const salt1 = generateSaltBase64();
    const salt2 = generateSaltBase64();
    const epoch1 = await deriveVaultKeys('chaos-passphrase-epoch-1', salt1);
    const rotatedKeyring = await deriveVaultKeyring(
      { passphrase: 'chaos-passphrase-epoch-2', saltBase64: salt2 },
      [{ passphrase: 'chaos-passphrase-epoch-1', saltBase64: salt1 }]
    );

    for (const seed of seeds) {
      const rng = createMulberry32(seed);
      const useS3 = seed % 2 === 0;
      const dav = new InMemoryWebDavServer();
      dav.rng = rng;
      dav.transientRateLimitRate = 0.18;
      const s3 = new InMemoryS3Server();

      const peerIds = ['peer-1', 'peer-2', 'peer-3', 'peer-4'];
      const stores = peerIds.map(() => new SimLwwPeerStore());
      const clients = peerIds.map(() =>
        useS3
          ? new S3VaultClient({
              endpoint: 'http://127.0.0.1:9000',
              bucket: 'chaos-bucket',
              region: 'auto',
              accessKeyId: 'AKIA_CHAOS',
              secretAccessKey: 'SECRET_CHAOS',
              keyPrefix: `seed-${seed}`,
              transport: s3.transport,
              keys: epoch1,
              retryPolicy: { maxRetries: 6, baseDelayMs: 1, maxDelayMs: 4 }
            })
          : new WebDavVaultClient({
              url: 'https://nas.local/webdav',
              remotePath: `/ChaosSeed${seed}`,
              username: 'alice',
              password: 'pw',
              transport: dav.transport,
              keys: epoch1,
              retryPolicy: { maxRetries: 6, baseDelayMs: 1, maxDelayMs: 4 }
            })
      );
      const engines = peerIds.map((pid, idx) =>
        useS3
          ? new S3SyncEngine(pid, clients[idx] as S3VaultClient, stores[idx]!, `vault-${seed}`, {
              autoCheckpointBatchThreshold: 4
            })
          : new WebDavSyncEngine(pid, clients[idx] as WebDavVaultClient, stores[idx]!, `vault-${seed}`, {
              autoCheckpointBatchThreshold: 4
            })
      );

      const entities = ['leaf-1', 'leaf-2', 'leaf-3', 'leaf-4'];
      const fields = ['title', 'status', 'orderKey', 'deletedAtHlc'];

      for (let round = 1; round <= 8; round++) {
        // Mid-chaos E2EE passphrase rotation at round 5 across all peers!
        if (round === 5) {
          for (const c of clients) c.setVaultKeys(rotatedKeyring);
        }
        // Inject occasional dropped WebDAV head hint writes
        if (!useS3) {
          dav.failPutHeadForDevice.clear();
          if (rng() < 0.4) dav.failPutHeadForDevice.add(peerIds[Math.floor(rng() * peerIds.length)]!);
        }

        // Random local offline edits on random subset of partitioned peers
        for (let p = 0; p < peerIds.length; p++) {
          const editCount = 1 + Math.floor(rng() * 3);
          for (let e = 0; e < editCount; e++) {
            const ent = entities[Math.floor(rng() * entities.length)]!;
            const fld = fields[Math.floor(rng() * fields.length)]!;
            const wallMs = 1_735_000_000_000 + round * 1_000 + Math.floor(rng() * 500);
            const hlc = `${String(wallMs).padStart(13, '0')}:${String(e).padStart(4, '0')}:${peerIds[p]}`;
            const val =
              fld === 'deletedAtHlc'
                ? rng() < 0.25
                  ? hlc
                  : null
                : `s${seed}-r${round}-${peerIds[p]}-${Math.floor(rng() * 999)}`;
            stores[p]!.emitLocalField(`op-${seed}-${round}-${p}-${e}`, hlc, 'leaf', ent, fld, val);
          }
        }

        // Random partitioned subset syncs in shuffled order
        const order = [0, 1, 2, 3].sort(() => rng() - 0.5);
        for (const idx of order) {
          if (rng() < 0.65) {
            await engines[idx]!.syncNow();
          }
        }
      }

      // Heal partitions & fault injectors -> 2 clean convergence rounds + 5th cold-bootstrapping peer!
      dav.transientRateLimitRate = 0;
      dav.failPutHeadForDevice.clear();
      for (let pass = 0; pass < 2; pass++) {
        for (const eng of engines) {
          await eng.syncNow();
          expect(eng.getState().status).toBe('synced');
        }
      }
      // If WebDAV head failure happened earlier before heal, force 8 idle polls or cold peer verification
      for (let extra = 0; extra < 8 && !useS3; extra++) {
        for (const eng of engines) await eng.syncNow();
      }

      const coldStore = new SimLwwPeerStore();
      const coldEngine = useS3
        ? new S3SyncEngine(
            'peer-cold-5',
            new S3VaultClient({
              endpoint: 'http://127.0.0.1:9000',
              bucket: 'chaos-bucket',
              region: 'auto',
              accessKeyId: 'AKIA_CHAOS',
              secretAccessKey: 'SECRET_CHAOS',
              keyPrefix: `seed-${seed}`,
              transport: s3.transport,
              keys: rotatedKeyring
            }),
            coldStore,
            `vault-${seed}`
          )
        : new WebDavSyncEngine(
            'peer-cold-5',
            new WebDavVaultClient({
              url: 'https://nas.local/webdav',
              remotePath: `/ChaosSeed${seed}`,
              username: 'alice',
              password: 'pw',
              transport: dav.transport,
              keys: rotatedKeyring
            }),
            coldStore,
            `vault-${seed}`
          );
      await coldEngine.syncNow();
      expect(coldEngine.getState().status).toBe('synced');

      const canonical0 = stores[0]!.canonicalSnapshot();
      for (let p = 1; p < stores.length; p++) {
        expect(stores[p]!.canonicalSnapshot()).toEqual(canonical0);
      }
      expect(coldStore.canonicalSnapshot()).toEqual(canonical0);
    }
  });
});

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUTO_CHECKPOINT_BATCH_THRESHOLD,
  S3SyncEngine,
  S3VaultClient,
  VAULT_CHECKPOINT_REL_PATH,
  WebDavSyncEngine,
  WebDavVaultClient,
  bytesToBase64,
  createFetchWebDavTransport,
  decodeSyncPairingBundle,
  deriveVaultKeyring,
  deriveVaultKeys,
  encodeSyncPairingBundle,
  encodeVaultSnapshotToCheckpointOps,
  generateSaltBase64,
  generateSelfHostDockerCompose,
  type S3HttpRequest,
  type S3HttpResponse,
  type S3HttpTransport,
  type SequencedOp,
  type SyncPushOp,
  type WebDavLocalSyncStore
} from '../index';

function makeFieldOp(params: {
  clientOpId: string;
  hlc: string;
  entityType: SyncPushOp['entityType'];
  entityId: string;
  field: string;
  value: unknown;
}): SyncPushOp {
  return {
    clientOpId: params.clientOpId,
    hlc: params.hlc,
    entityType: params.entityType,
    entityId: params.entityId,
    kind: 'field',
    encryptionMode: 'none',
    keyId: null,
    nonce: null,
    payload: bytesToBase64(
      new TextEncoder().encode(JSON.stringify({ field: params.field, value: params.value }))
    )
  };
}

function createInMemorySyncStore(params?: {
  initialOutbox?: SyncPushOp[];
  buildSnapshot?: (applied: SequencedOp[]) => SyncPushOp[];
}): {
  store: WebDavLocalSyncStore;
  outbox: SyncPushOp[];
  applied: SequencedOp[];
  getCursorValue: () => string | null;
} {
  let cursor: string | null = null;
  const outbox: SyncPushOp[] = [...(params?.initialOutbox ?? [])];
  const applied: SequencedOp[] = [];
  const store: WebDavLocalSyncStore = {
    getCursor: async () => cursor,
    setCursor: async (c) => {
      cursor = c;
    },
    peekOutbox: async (limit) => outbox.slice(0, limit),
    countOutbox: async () => outbox.length,
    removeOutbox: async (ids) => {
      const drop = new Set(ids);
      for (let i = outbox.length - 1; i >= 0; i--) {
        if (drop.has(outbox[i]!.clientOpId)) outbox.splice(i, 1);
      }
    },
    applyRemoteOps: async (ops) => {
      applied.push(...ops);
    },
    ...(params?.buildSnapshot
      ? { buildCheckpointSnapshotOps: async () => params.buildSnapshot!(applied) }
      : {})
  };
  return { store, outbox, applied, getCursorValue: () => cursor };
}

function startInMemoryWebDavServer(options?: { failNextCheckpointPut?: { count: number } }) {
  const files = new Map<string, Buffer>();
  const dirs = new Set<string>(['/', '/dav', '/dav/CureSync']);
  const requests: Array<{ method: string; path: string }> = [];

  const norm = (p: string) => p.replace(/\/+$/, '') || '/';

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = decodeURIComponent(u.pathname);
    const clean = norm(p);
    requests.push({ method: req.method ?? 'GET', path: clean });

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'MKCOL') {
        const parent = norm(clean.slice(0, clean.lastIndexOf('/')));
        if (!dirs.has(parent)) {
          res.writeHead(409).end();
          return;
        }
        dirs.add(clean);
        res.writeHead(201).end();
        return;
      }
      if (req.method === 'PROPFIND') {
        if (!dirs.has(clean) && !files.has(clean)) {
          res.writeHead(404).end();
          return;
        }
        const depth = req.headers['depth'] ?? '1';
        const items: Array<{ href: string; isDir: boolean; size: number }> = [];
        if (dirs.has(clean)) {
          items.push({ href: `${clean === '/' ? '' : clean}/`, isDir: true, size: 0 });
          if (depth !== '0') {
            const prefix = clean === '/' ? '/' : `${clean}/`;
            for (const d of dirs) {
              if (d !== clean && d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) {
                items.push({ href: `${d}/`, isDir: true, size: 0 });
              }
            }
            for (const [f, buf] of files) {
              if (f.startsWith(prefix) && !f.slice(prefix.length).includes('/')) {
                items.push({ href: f, isDir: false, size: buf.byteLength });
              }
            }
          }
        } else {
          items.push({ href: clean, isDir: false, size: files.get(clean)!.byteLength });
        }
        const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${items
          .map(
            (it) =>
              `<d:response><d:href>${it.href}</d:href><d:propstat><d:prop>${
                it.isDir ? '<d:resourcetype><d:collection/></d:resourcetype>' : `<d:resourcetype/><d:getcontentlength>${it.size}</d:getcontentlength>`
              }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
          )
          .join('')}</d:multistatus>`;
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' }).end(xml);
        return;
      }
      if (req.method === 'PUT') {
        if (
          clean.endsWith(`/${VAULT_CHECKPOINT_REL_PATH}`) &&
          options?.failNextCheckpointPut &&
          options.failNextCheckpointPut.count > 0
        ) {
          options.failNextCheckpointPut.count -= 1;
          res.writeHead(500).end('transient checkpoint write error');
          return;
        }
        if (req.headers['if-none-match'] === '*' && files.has(clean)) {
          res.writeHead(412).end();
          return;
        }
        files.set(clean, body);
        res.writeHead(201).end();
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const found = files.get(clean);
        if (!found) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { 'Content-Length': String(found.byteLength) });
        res.end(req.method === 'HEAD' ? undefined : found);
        return;
      }
      res.writeHead(405).end();
    });
  });

  return new Promise<{
    url: string;
    files: Map<string, Buffer>;
    requests: Array<{ method: string; path: string }>;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/dav`,
        files,
        requests,
        close: () => new Promise<void>((r) => server.close(() => r()))
      });
    });
  });
}

function createInMemoryS3Transport() {
  const objects = new Map<string, Uint8Array>();
  const requests: Array<{ method: string; url: string }> = [];
  const transport: S3HttpTransport = {
    async request(req: S3HttpRequest): Promise<S3HttpResponse> {
      requests.push({ method: req.method, url: req.url });
      const u = new URL(req.url);
      const parts = u.pathname.replace(/^\/+/, '').split('/');
      const key = parts.slice(1).map(decodeURIComponent).join('/');

      if (req.method === 'GET' && u.searchParams.get('list-type') === '2') {
        const prefix = u.searchParams.get('prefix') ?? '';
        const delimiter = u.searchParams.get('delimiter') ?? '';
        const startAfter = u.searchParams.get('start-after') ?? '';
        const matchedKeys = [...objects.keys()].filter((k) => k.startsWith(prefix) && (!startAfter || k > startAfter)).sort();
        const contents: string[] = [];
        const prefixes = new Set<string>();
        for (const k of matchedKeys) {
          if (delimiter) {
            const rest = k.slice(prefix.length);
            const idx = rest.indexOf(delimiter);
            if (idx >= 0) {
              prefixes.add(prefix + rest.slice(0, idx + delimiter.length));
              continue;
            }
          }
          contents.push(k);
        }
        const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents
          .map((k) => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.byteLength}</Size></Contents>`)
          .join('')}${[...prefixes].map((p) => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`;
        return { status: 200, headers: { 'content-type': 'application/xml' }, body: new TextEncoder().encode(xml) };
      }

      if (req.method === 'PUT') {
        if (req.headers?.['if-none-match'] === '*' && objects.has(key)) {
          return { status: 412, headers: {}, body: new Uint8Array(0) };
        }
        const bytes =
          typeof req.body === 'string'
            ? new TextEncoder().encode(req.body)
            : req.body
              ? new Uint8Array(req.body)
              : new Uint8Array(0);
        objects.set(key, bytes);
        return { status: 200, headers: {}, body: new Uint8Array(0) };
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const found = objects.get(key);
        if (!found) return { status: 404, headers: {}, body: new Uint8Array(0) };
        return { status: 200, headers: {}, body: req.method === 'HEAD' ? new Uint8Array(0) : found };
      }
      return { status: 405, headers: {}, body: new Uint8Array(0) };
    }
  };
  return { transport, objects, requests };
}

describe('v0.7.0 Auto Remote Checkpoint Rollup, Pairing Multi-Epoch Keyring & Docker Proxy Hardening', { timeout: 20_000 }, () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('auto-publishes encrypted WebDAV checkpoints at >= 30 batches, survives transient checkpoint write failure, and bootstraps a new device in 1 GET', async () => {
    expect(AUTO_CHECKPOINT_BATCH_THRESHOLD).toBe(30);
    const failInject = { count: 1 };
    const dav = await startInMemoryWebDavServer({ failNextCheckpointPut: failInject });
    cleanups.push(dav.close);

    const salt1 = generateSaltBase64();
    const salt2 = generateSaltBase64();
    const epoch1 = await deriveVaultKeys('old-passphrase-epoch1', salt1, 10_000);
    const keyring2 = await deriveVaultKeyring(
      { passphrase: 'new-passphrase-epoch2', saltBase64: salt2, iterations: 10_000 },
      [{ passphrase: 'old-passphrase-epoch1', saltBase64: salt1, iterations: 10_000 }]
    );

    const liveState = new Map<string, string>();
    const clientA = new WebDavVaultClient({
      url: dav.url,
      remotePath: '/CureSync',
      username: 'researcher',
      password: 'app-password',
      transport: createFetchWebDavTransport(),
      keys: keyring2
    });

    const memA = createInMemorySyncStore({
      buildSnapshot: () =>
        encodeVaultSnapshotToCheckpointOps(
          {
            leaves: [...liveState.entries()].map(([id, title], idx) => ({
              id,
              title,
              contentMd: `# ${title}`,
              plainText: title,
              createdAt: 1_700_000_000_000 + idx,
              updatedAt: 1_700_000_000_000 + idx,
              deletedAtHlc: null
            }))
          },
          { deviceId: 'dev-a' }
        )
    });

    // Use default threshold (30 batches): push 1 batch per sync across 30 sync cycles!
    const engineA = new WebDavSyncEngine('dev-a', clientA, memA.store, 'vault-v070');

    for (let i = 1; i <= 30; i++) {
      const leafId = `leaf-${String(i).padStart(2, '0')}`;
      const title = `Card Title ${i}`;
      liveState.set(leafId, title);
      memA.outbox.push(
        makeFieldOp({
          clientOpId: `op-dev-a-${String(i).padStart(4, '0')}`,
          hlc: `${String(1_700_000_000_000 + i).padStart(13, '0')}:0001:dev-a`,
          entityType: 'leaf',
          entityId: leafId,
          field: 'title',
          value: title
        })
      );
      await engineA.syncNow();
      expect(engineA.getState().status).toBe('synced');
    }

    // Batch #30 hit the injected HTTP 500 on PUT checkpoints/latest.json:
    // sync MUST still be 'synced', and batchesSinceCheckpoint stays >= 30 so next sync retries!
    expect(failInject.count).toBe(0);
    expect(dav.files.has(`/dav/CureSync/cure-vault-v1/${VAULT_CHECKPOINT_REL_PATH}`)).toBe(false);
    expect(engineA.getBatchesSinceCheckpoint()).toBe(30);

    // Cycle #31 succeeds and writes checkpoints/latest.json, resetting counter to 0
    liveState.set('leaf-31', 'Card Title 31');
    memA.outbox.push(
      makeFieldOp({
        clientOpId: 'op-dev-a-0031',
        hlc: `${String(1_700_000_000_031).padStart(13, '0')}:0001:dev-a`,
        entityType: 'leaf',
        entityId: 'leaf-31',
        field: 'title',
        value: 'Card Title 31'
      })
    );
    await engineA.syncNow();
    expect(engineA.getState().status).toBe('synced');
    expect(engineA.getBatchesSinceCheckpoint()).toBe(0);
    expect(dav.files.has(`/dav/CureSync/cure-vault-v1/${VAULT_CHECKPOINT_REL_PATH}`)).toBe(true);

    // Brand-new Device B joins with keyring (primary + epoch1) and bootstraps in 1 GET of checkpoints/latest.json (0 GETs to ops/dev-a/*!)
    dav.requests.length = 0;
    const clientB = new WebDavVaultClient({
      url: dav.url,
      remotePath: '/CureSync',
      username: 'researcher',
      password: 'app-password',
      transport: createFetchWebDavTransport(),
      keys: { primary: keyring2.primary, previousKeys: [epoch1] }
    });
    const memB = createInMemorySyncStore();
    const engineB = new WebDavSyncEngine('dev-b', clientB, memB.store);
    await engineB.syncNow();

    expect(engineB.getState().status).toBe('synced');
    const opBatchGets = dav.requests.filter(
      (r) => r.method === 'GET' && r.path.includes('/cure-vault-v1/ops/')
    );
    expect(opBatchGets).toHaveLength(0);
    const titleOpsOnB = memB.applied.filter((o) => o.entityId === 'leaf-31' && o.kind === 'field');
    expect(titleOpsOnB.length).toBeGreaterThan(0);
  });

  it('auto-publishes S3 checkpoints and preserves causal entity updatedAt HLCs against concurrent unmerged peer edits', async () => {
    const s3 = createInMemoryS3Transport();
    const makeClient = () =>
      new S3VaultClient({
        endpoint: 'https://s3.example.com',
        bucket: 'cure-bucket',
        region: 'auto',
        accessKeyId: 'test-s3-key-id',
        secretAccessKey: 'test-s3-secret-key',
        keyPrefix: 'research',
        forcePathStyle: true,
        transport: s3.transport
      });

    // Device A has an old untouched card from T=1_000_000 and pushes 3 batches (threshold=3)
    const clientA = makeClient();
    const memA = createInMemorySyncStore({
      buildSnapshot: () =>
        encodeVaultSnapshotToCheckpointOps(
          {
            leaves: [
              {
                id: 'leaf-shared',
                title: 'Old Title From Last Week',
                updatedAt: 1_000_000,
                createdAt: 1_000_000,
                deletedAtHlc: null
              }
            ],
            yjsStates: { 'leaf-shared': JSON.stringify([bytesToBase64(new Uint8Array([1, 2, 3]))]) }
          },
          { deviceId: 'dev-a' }
        )
    });
    const engineA = new S3SyncEngine('dev-a', clientA, memA.store, 'vault-s3', {
      autoCheckpointBatchThreshold: 3
    });

    for (let i = 1; i <= 3; i++) {
      memA.outbox.push(
        makeFieldOp({
          clientOpId: `s3-a-op-${String(i).padStart(4, '0')}`,
          hlc: `${String(1_000_000 + i).padStart(13, '0')}:0001:dev-a`,
          entityType: 'leaf',
          entityId: 'leaf-shared',
          field: 'title',
          value: 'Old Title From Last Week'
        })
      );
      await engineA.syncNow();
    }
    expect(s3.objects.has(`research/cure-vault-v1/${VAULT_CHECKPOINT_REL_PATH}`)).toBe(true);

    // Meanwhile Device C (unseen by A's checkpoint) pushed a newer edit at T=2_000_000 (still in the past relative to Date.now()!)
    const clientC = makeClient();
    await clientC.pushOps('dev-c', [
      makeFieldOp({
        clientOpId: 's3-c-newer-edit',
        hlc: `${String(2_000_000).padStart(13, '0')}:0001:dev-c`,
        entityType: 'leaf',
        entityId: 'leaf-shared',
        field: 'title',
        value: 'Newer Concurrent Edit From Device C'
      })
    ]);

    // Brand-new Device D pulls: receives A's checkpoint + C's unseen batch; C's HLC MUST sort after A's causal updatedAt HLC!
    const clientD = makeClient();
    const pullD = await clientD.pullOps(null);
    expect(pullD.usedCheckpoint).toBe(true);
    const titleOps = pullD.ops.filter((o) => {
      if (o.entityId !== 'leaf-shared' || o.kind !== 'field') return false;
      const dec = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(o.payload), (c) => c.charCodeAt(0)))) as {
        field: string;
      };
      return dec.field === 'title';
    });
    expect(titleOps).toHaveLength(2);
    const lastWinner = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(atob(titleOps[titleOps.length - 1]!.payload), (c) => c.charCodeAt(0)))
    ) as { value: string };
    expect(lastWinner.value).toBe('Newer Concurrent Edit From Device C');

    // Verify spatial entities (Placement/Folio/Thread lacking updatedAt) inherit parent desk.updatedAt or explicit fieldClocks (never wallMs=1!)
    const spatialOps = encodeVaultSnapshotToCheckpointOps(
      {
        fieldClocks: {
          'placement:pl-1:x': '1766900005000:0009:dev-a'
        },
        desks: [{ id: 'desk-1', title: 'Main Board', updatedAt: 1_766_900_000_000 }],
        folios: [{ id: 'fol-1', deskId: 'desk-1', title: 'Group A', x: 40, y: 80 }],
        placements: [{ id: 'pl-1', deskId: 'desk-1', leafId: 'leaf-shared', x: 120, y: 240 }],
        threads: [{ id: 'th-1', deskId: 'desk-1', fromId: 'pl-1', toId: 'fol-1', label: 'supports' }]
      },
      { deviceId: 'dev-a' }
    );
    const plXOp = spatialOps.find((o) => o.entityType === 'placement' && o.clientOpId.endsWith(':x'));
    const plYOp = spatialOps.find((o) => o.entityType === 'placement' && o.clientOpId.endsWith(':y'));
    const folOp = spatialOps.find((o) => o.entityType === 'folio' && o.clientOpId.endsWith(':title'));
    const thOp = spatialOps.find((o) => o.entityType === 'thread' && o.clientOpId.endsWith(':label'));
    expect(plXOp?.hlc).toBe('1766900005000:0009:dev-a');
    expect(plYOp?.hlc).toBe('1766900000000:0000:dev-a');
    expect(folOp?.hlc).toBe('1766900000000:0000:dev-a');
    expect(thOp?.hlc).toBe('1766900000000:0000:dev-a');
  });

  it('round-trips previousEpochs in CureSyncE2eeBundleSchema (stripping passphrases when includeSecrets=false) and emits CURE_TRUST_PROXY in reverse-proxy docker-compose', () => {
    const profile = {
      kind: 's3' as const,
      endpoint: 'https://s3.example.com',
      bucket: 'vault-bkt',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'super-secret-s3-key',
      e2ee: {
        enabled: true,
        salt: 'salt-current-b64',
        keyId: 'keyid-current-02',
        passphrase: 'current-passphrase-secret',
        previousEpochs: [
          { salt: 'salt-old-1', keyId: 'keyid-old-01', passphrase: 'old-passphrase-secret-1' },
          { salt: 'salt-old-0', keyId: 'keyid-old-00', passphrase: 'old-passphrase-secret-0' }
        ]
      }
    };

    const safeUri = encodeSyncPairingBundle(profile);
    const decodedSafe = decodeSyncPairingBundle(safeUri);
    expect(decodedSafe.secretsIncluded).toBe(false);
    if (decodedSafe.profile.kind !== 's3') throw new Error('expected s3');
    expect(decodedSafe.profile.secretAccessKey).toBeUndefined();
    expect(decodedSafe.profile.e2ee?.passphrase).toBeUndefined();
    expect(decodedSafe.profile.e2ee?.previousEpochs).toEqual([
      { salt: 'salt-old-1', keyId: 'keyid-old-01' },
      { salt: 'salt-old-0', keyId: 'keyid-old-00' }
    ]);

    const secretUri = encodeSyncPairingBundle(profile, { includeSecrets: true });
    const decodedSecret = decodeSyncPairingBundle(secretUri);
    expect(decodedSecret.secretsIncluded).toBe(true);
    if (decodedSecret.profile.kind !== 's3') throw new Error('expected s3');
    expect(decodedSecret.profile.e2ee?.passphrase).toBe('current-passphrase-secret');
    expect(decodedSecret.profile.e2ee?.previousEpochs?.[0]?.passphrase).toBe('old-passphrase-secret-1');

    // Max 8 previousEpochs enforced
    expect(() =>
      encodeSyncPairingBundle({
        ...profile,
        e2ee: {
          ...profile.e2ee,
          previousEpochs: Array.from({ length: 9 }, (_, i) => ({
            salt: `s-${i}`,
            keyId: `k-${i}`
          }))
        }
      })
    ).toThrow();

    const proxiedYaml = generateSelfHostDockerCompose({
      port: 8787,
      allowSignup: false,
      publicDomain: 'https://sync.example.com'
    });
    expect(proxiedYaml).toContain('127.0.0.1:8787:8787');
    expect(proxiedYaml).toContain('CURE_CORS_ORIGIN: "https://sync.example.com"');
    expect(proxiedYaml).toContain('CURE_TRUST_PROXY: "loopback"');

    const lanYaml = generateSelfHostDockerCompose({ port: 8787, allowSignup: true });
    expect(lanYaml).not.toContain('CURE_TRUST_PROXY');
  });
});

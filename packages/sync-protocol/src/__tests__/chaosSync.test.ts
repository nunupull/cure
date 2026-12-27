/**
 * Adversarial 3-Device Chaos, Network Partition, Clock Skew, Target-Switch Cancellation,
 * and E2EE Cursor-Safety Test Suite for `@cure/sync-protocol` (`SyncEngine` & `WebDavSyncEngine`).
 */

import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { HlcClock } from '@cure/core';
import {
  SyncEngine,
  WebDavSyncEngine,
  WebDavVaultClient,
  buildSyncTargetKey,
  buildWebDavSyncTargetKey,
  createFetchWebDavTransport,
  decryptSyncOpBatch,
  deriveVaultKeys,
  encryptSyncOpEnvelope,
  generateSaltBase64,
  type DerivedVaultKeys,
  type LocalSyncStore,
  type SequencedOp,
  type SyncOpEnvelope,
  type SyncPushOp,
  type SyncTransport,
  type WebDavLocalSyncStore
} from '../index';

const openServers: http.Server[] = [];
afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

function encodeJsonBase64(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

function decodeFieldPayload(payloadB64: string): { field: string; value: unknown } {
  const bin = atob(payloadB64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as { field: string; value: unknown };
}

/**
 * Deterministic LWW state replica mirroring Cure's SQLite `field_clocks` + HLC convergence.
 */
class ReplicaReplicaState {
  readonly clock: HlcClock;
  readonly fields = new Map<string, { value: unknown; hlc: string }>();
  readonly seenOpIds = new Set<string>();

  constructor(
    readonly deviceId: string,
    nowFn: () => number
  ) {
    this.clock = new HlcClock(deviceId, null, nowFn);
  }

  mutateField(entityId: string, field: string, value: unknown): SyncOpEnvelope {
    const hlc = this.clock.tick();
    const clientOpId = `${this.deviceId}-${hlc}-${Math.random().toString(36).slice(2, 8)}`;
    const key = `leaf:${entityId}:${field}`;
    const prev = this.fields.get(key);
    if (!prev || hlc > prev.hlc) {
      this.fields.set(key, { value, hlc });
    }
    this.seenOpIds.add(clientOpId);
    return {
      clientOpId,
      hlc,
      entityType: 'leaf',
      entityId,
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: encodeJsonBase64({ field, value })
    };
  }

  applyPlainOps(ops: readonly SyncOpEnvelope[]): void {
    for (const op of ops) {
      this.clock.receive(op.hlc);
      this.seenOpIds.add(op.clientOpId);
      if (op.kind === 'field') {
        const { field, value } = decodeFieldPayload(op.payload);
        const key = `${op.entityType}:${op.entityId}:${field}`;
        const prev = this.fields.get(key);
        if (!prev || op.hlc > prev.hlc) {
          this.fields.set(key, { value, hlc: op.hlc });
        }
      }
    }
  }

  snapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of [...this.fields.keys()].sort()) {
      out[key] = this.fields.get(key)!.value;
    }
    return out;
  }
}

async function startChaosWebDavServer(opts?: { shuffleListings?: boolean }) {
  const dirs = new Set<string>(['/', '/dav']);
  const files = new Map<string, Buffer>();
  const faultQueueByDevice = new Map<string, Array<'502' | '504' | 'timeout'>>();

  const server = http.createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p =
      '/' +
      u.pathname
        .split('/')
        .filter(Boolean)
        .map((s) => decodeURIComponent(s))
        .join('/');

    const devHeader = String(req.headers['x-chaos-device'] ?? '');
    const queuedFaults = faultQueueByDevice.get(devHeader);
    if (queuedFaults && queuedFaults.length > 0) {
      const fault = queuedFaults.shift()!;
      if (fault === '502') {
        res.writeHead(502);
        res.end('Bad Gateway');
        return;
      }
      if (fault === '504') {
        res.writeHead(504);
        res.end('Gateway Timeout');
        return;
      }
      // 'timeout': destroy socket abruptly to simulate dropped TCP connection
      req.socket.destroy();
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (method === 'PROPFIND') {
        if (!dirs.has(p) && !files.has(p)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const items: Array<{ path: string; isDir: boolean; len: number }> = [];
        if (dirs.has(p)) {
          items.push({ path: p, isDir: true, len: 0 });
          if ((req.headers.depth ?? '1') !== '0') {
            const prefix = p === '/' ? '/' : `${p}/`;
            const children: Array<{ path: string; isDir: boolean; len: number }> = [];
            for (const d of dirs) {
              if (d !== p && d.startsWith(prefix) && !d.slice(prefix.length).includes('/')) {
                children.push({ path: d, isDir: true, len: 0 });
              }
            }
            for (const [fp, buf] of files) {
              if (fp.startsWith(prefix) && !fp.slice(prefix.length).includes('/')) {
                children.push({ path: fp, isDir: false, len: buf.byteLength });
              }
            }
            if (opts?.shuffleListings) {
              children.reverse();
            }
            items.push(...children);
          }
        } else {
          items.push({ path: p, isDir: false, len: files.get(p)!.byteLength });
        }
        const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${items
          .map(
            (it) => `<d:response>
              <d:href>${it.path}${it.isDir && it.path !== '/' ? '/' : ''}</d:href>
              <d:propstat>
                <d:prop>${it.isDir ? '<d:resourcetype><d:collection/></d:resourcetype>' : `<d:resourcetype/><d:getcontentlength>${it.len}</d:getcontentlength>`}</d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>`
          )
          .join('')}</d:multistatus>`;
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(xml);
        return;
      }
      if (method === 'MKCOL') {
        if (dirs.has(p)) {
          res.writeHead(405);
          res.end();
          return;
        }
        const parent = p.slice(0, p.lastIndexOf('/')) || '/';
        if (!dirs.has(parent)) {
          res.writeHead(409);
          res.end();
          return;
        }
        dirs.add(p);
        res.writeHead(201);
        res.end();
        return;
      }
      if (method === 'PUT') {
        const parent = p.slice(0, p.lastIndexOf('/')) || '/';
        if (!dirs.has(parent)) {
          res.writeHead(409);
          res.end();
          return;
        }
        if (req.headers['if-none-match'] === '*' && files.has(p)) {
          res.writeHead(412);
          res.end();
          return;
        }
        files.set(p, body);
        res.writeHead(201);
        res.end();
        return;
      }
      if (method === 'GET' || method === 'HEAD') {
        const hit = files.get(p);
        if (!hit) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Length': String(hit.byteLength) });
        res.end(method === 'HEAD' ? undefined : hit);
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });

  openServers.push(server);
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind chaos WebDAV port'));
        return;
      }
      resolve(addr.port);
    });
  });

  return {
    baseUrl: `http://127.0.0.1:${port}/dav`,
    files,
    injectFaults: (deviceId: string, faults: Array<'502' | '504' | 'timeout'>) => {
      faultQueueByDevice.set(deviceId, [...faults]);
    }
  };
}

describe('1. 3-Device Network Partition, 502/504/Timeout Faults, Out-of-Order Pages & ±300s Clock Skew', () => {
  it('converges 3 partitioned skewed devices deterministically on SyncEngine with small out-of-order pages and transient 502/504/timeout faults', async () => {
    const baseTime = 1_735_350_000_000;
    let tickStep = 0;
    const offsets: Record<string, number> = {
      'win-pc': +300_000, // +300s fast clock
      'android-phone': -300_000, // -300s slow clock
      laptop: 0
    };

    const serverLog: SequencedOp[] = [];
    const seenOnServer = new Set<string>();
    const partitioned = new Set<string>();
    const transientFaults = new Map<string, string[]>();

    const makeDevice = (deviceId: 'win-pc' | 'android-phone' | 'laptop') => {
      const replica = new ReplicaReplicaState(deviceId, () => baseTime + offsets[deviceId]! + ++tickStep * 5);
      const outbox: SyncOpEnvelope[] = [];
      let cursor = 0;
      let duplicatePullCount = 0;

      const transport: SyncTransport = {
        push: async (_vaultId, devId, ops) => {
          if (partitioned.has(devId)) throw new Error('ETIMEDOUT network partition');
          const q = transientFaults.get(devId);
          if (q && q.length > 0) throw new Error(q.shift()!);

          let acceptedCount = 0;
          let duplicateCount = 0;
          for (const op of ops) {
            if (seenOnServer.has(op.clientOpId)) {
              duplicateCount += 1;
              continue;
            }
            seenOnServer.add(op.clientOpId);
            serverLog.push({ ...op, seq: serverLog.length + 1, serverTime: Date.now() });
            acceptedCount += 1;
          }
          return { acceptedCount, duplicateCount, latestSeq: serverLog.length, rejected: [] };
        },
        pull: async (_vaultId, sinceSeq) => {
          if (partitioned.has(deviceId)) throw new Error('fetch failed: offline');
          const q = transientFaults.get(deviceId);
          if (q && q.length > 0) throw new Error(q.shift()!);

          // Deliberately use small page size (4 ops) AND shuffle op order inside the page window
          // while preserving page max-seq cursor boundary to exercise out-of-order HLC replay!
          const page = serverLog.filter((o) => o.seq > sinceSeq).slice(0, 4);
          const maxSeqInPage = page.length > 0 ? page[page.length - 1]!.seq : sinceSeq;
          const outOfOrderOps = [...page].reverse();
          // Ensure last item carries maxSeqInPage so SyncEngine advances seq cursor accurately
          if (outOfOrderOps.length > 1) {
            const idx = outOfOrderOps.findIndex((o) => o.seq === maxSeqInPage);
            if (idx !== -1 && idx !== outOfOrderOps.length - 1) {
              const [maxItem] = outOfOrderOps.splice(idx, 1);
              outOfOrderOps.push(maxItem!);
            }
          }
          return {
            ops: outOfOrderOps,
            latestSeq: serverLog.length,
            hasMore: maxSeqInPage < serverLog.length,
            minRetainedSeq: 0
          };
        }
      };

      const store: LocalSyncStore = {
        getLastPulledSeq: async () => cursor,
        setLastPulledSeq: async (s) => {
          cursor = s;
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
          for (const op of ops) {
            if (op.clientOpId.startsWith(`${deviceId}-`)) continue;
            if (replica.seenOpIds.has(op.clientOpId)) duplicatePullCount += 1;
          }
          replica.applyPlainOps(ops);
        }
      };

      const engine = new SyncEngine('vault-chaos-1', deviceId, transport, store);
      return {
        deviceId,
        replica,
        outbox,
        engine,
        write: (entityId: string, field: string, value: unknown) => {
          outbox.push(replica.mutateField(entityId, field, value));
        },
        getCursor: () => cursor,
        getDuplicatePullCount: () => duplicatePullCount
      };
    };

    const winPc = makeDevice('win-pc');
    const android = makeDevice('android-phone');
    const laptop = makeDevice('laptop');

    // Round 1: All 3 devices partitioned offline, editing overlapping & distinct cards concurrently
    partitioned.add('win-pc');
    partitioned.add('android-phone');
    partitioned.add('laptop');

    for (let i = 0; i < 6; i++) {
      winPc.write('shared-card', 'title', `Win标题-${i}`);
      winPc.write(`win-only-${i}`, 'status', 'draft');
      android.write('shared-card', 'title', `Android标题-${i}`);
      android.write('shared-card', 'tags', [`mobile-${i}`]);
      laptop.write('shared-card', 'status', i % 2 === 0 ? 'note' : 'done');
      laptop.write(`laptop-card-${i}`, 'title', `Laptop笔记-${i}`);
    }

    await Promise.all([winPc.engine.syncNow(), android.engine.syncNow(), laptop.engine.syncNow()]);
    expect(winPc.engine.getState().status).toBe('offline');
    expect(android.engine.getState().status).toBe('offline');
    expect(laptop.engine.getState().status).toBe('offline');

    // Round 2: Partial heal (win-pc & laptop come online with transient 502/504/timeout faults; android still offline)
    partitioned.delete('win-pc');
    partitioned.delete('laptop');
    transientFaults.set('win-pc', ['HTTP 502 Bad Gateway', 'HTTP 504 Gateway Timeout']);
    transientFaults.set('laptop', ['ETIMEDOUT socket hang up']);

    // Clock rollback on win-pc (-300s NTP correction) before writing Round 2 edits!
    offsets['win-pc'] = 0;
    winPc.write('shared-card', 'daybookDate', '2026-12-28');
    android.write('android-offline-card', 'title', '断网期间手机新增卡片');

    await winPc.engine.syncNow();
    await laptop.engine.syncNow();
    // Retry after transient faults clear
    await winPc.engine.syncNow();
    await laptop.engine.syncNow();
    await winPc.engine.syncNow();

    // Round 3: Full partition heal — android comes back online with transient 502 fault, then all 3 converge
    partitioned.delete('android-phone');
    transientFaults.set('android-phone', ['HTTP 502 Bad Gateway']);
    await android.engine.syncNow();
    await android.engine.syncNow();
    await Promise.all([winPc.engine.syncNow(), laptop.engine.syncNow()]);
    await Promise.all([winPc.engine.syncNow(), android.engine.syncNow(), laptop.engine.syncNow()]);

    for (const dev of [winPc, android, laptop]) {
      expect(dev.engine.getState().status).toBe('synced');
      expect(dev.outbox).toHaveLength(0);
      expect(dev.getDuplicatePullCount()).toBe(0);
      expect(dev.getCursor()).toBe(serverLog.length);
    }

    // 100% deterministic HLC state & op-set convergence across all 3 skewed devices!
    expect(android.replica.snapshot()).toEqual(winPc.replica.snapshot());
    expect(laptop.replica.snapshot()).toEqual(winPc.replica.snapshot());
    expect([...android.replica.seenOpIds].sort()).toEqual([...winPc.replica.seenOpIds].sort());
    expect([...laptop.replica.seenOpIds].sort()).toEqual([...winPc.replica.seenOpIds].sort());
  });

  it('converges 3 partitioned skewed devices on WebDavSyncEngine across 502/504/timeout faults, reversed PROPFIND XML order, and cold-restart -300s clock rollback', async () => {
    const srv = await startChaosWebDavServer({ shuffleListings: true });
    const baseTime = 1_735_400_000_000;
    let step = 0;
    const offsets: Record<string, number> = {
      'win-pc': +300_000,
      'android-phone': -300_000,
      laptop: 0
    };
    const offlineDevices = new Set<string>();

    const makeWebDavDevice = (deviceId: 'win-pc' | 'android-phone' | 'laptop') => {
      const nowFn = () => baseTime + offsets[deviceId]! + ++step * 10;
      const replica = new ReplicaReplicaState(deviceId, nowFn);
      const outbox: SyncPushOp[] = [];
      let cursor: string | null = null;

      const baseTransport = createFetchWebDavTransport(fetch);
      const chaosTransport = {
        request: async (req: Parameters<typeof baseTransport.request>[0]) => {
          if (offlineDevices.has(deviceId)) {
            throw new Error('ENOTFOUND network partition');
          }
          return baseTransport.request({
            ...req,
            headers: { ...(req.headers ?? {}), 'x-chaos-device': deviceId }
          });
        }
      };

      const makeEngineInstance = () => {
        const client = new WebDavVaultClient({
          url: srv.baseUrl,
          remotePath: '/ChaosVault',
          username: 'u',
          password: 'p',
          transport: chaosTransport,
          nowFn
        });
        const store: WebDavLocalSyncStore = {
          getCursor: async () => cursor,
          setCursor: async (c) => {
            cursor = c;
          },
          peekOutbox: async (limit) => outbox.slice(0, Math.min(limit, 3)),
          countOutbox: async () => outbox.length,
          removeOutbox: async (ids) => {
            const rm = new Set(ids);
            for (let i = outbox.length - 1; i >= 0; i--) {
              if (rm.has(outbox[i]!.clientOpId)) outbox.splice(i, 1);
            }
          },
          applyRemoteOps: async (ops) => {
            replica.applyPlainOps(ops);
          }
        };
        return new WebDavSyncEngine(deviceId, client, store);
      };

      let engine = makeEngineInstance();
      return {
        deviceId,
        replica,
        outbox,
        getEngine: () => engine,
        simulateColdRestart: () => {
          engine = makeEngineInstance();
        },
        write: (entityId: string, field: string, value: unknown) => {
          outbox.push(replica.mutateField(entityId, field, value));
        }
      };
    };

    const winPc = makeWebDavDevice('win-pc');
    const android = makeWebDavDevice('android-phone');
    const laptop = makeWebDavDevice('laptop');

    // Step A: win-pc (+300s clock) pushes initial batch; laptop pulls it
    winPc.write('card-1', 'title', 'WinPC +300s 初始版本');
    winPc.write('card-shared', 'status', 'inbox');
    await winPc.getEngine().syncNow();
    await laptop.getEngine().syncNow();
    expect(laptop.replica.snapshot()['leaf:card-1:title']).toBe('WinPC +300s 初始版本');

    // Step B: Partition android offline; rollback win-pc wall clock by -600s AND cold-restart win-pc!
    // Verify win-pc's new batch timestamp STILL monotonically exceeds its earlier +300s remote batch so laptop never misses it!
    offlineDevices.add('android-phone');
    offsets['win-pc'] = -300_000;
    winPc.simulateColdRestart();

    winPc.write('card-1', 'title', 'WinPC 时钟回拨冷重启后更新');
    android.write('card-shared', 'status', 'done');
    android.write('card-android', 'title', 'Android -300s 离线编辑');
    laptop.write('card-shared', 'tags', ['converged']);

    // Inject transient 502 / 504 / socket-timeout faults during sync!
    srv.injectFaults('win-pc', ['502', 'timeout']);
    srv.injectFaults('laptop', ['504']);

    await winPc.getEngine().syncNow();
    await winPc.getEngine().syncNow();
    await laptop.getEngine().syncNow();
    await laptop.getEngine().syncNow();

    // Step C: Heal android partition with transient 502 fault, then converge all 3 devices
    offlineDevices.delete('android-phone');
    srv.injectFaults('android-phone', ['502']);
    await android.getEngine().syncNow();
    await android.getEngine().syncNow();

    await Promise.all([
      winPc.getEngine().syncNow(),
      android.getEngine().syncNow(),
      laptop.getEngine().syncNow()
    ]);
    await Promise.all([
      winPc.getEngine().syncNow(),
      android.getEngine().syncNow(),
      laptop.getEngine().syncNow()
    ]);

    for (const dev of [winPc, android, laptop]) {
      expect(dev.getEngine().getState().status).toBe('synced');
      expect(dev.outbox).toHaveLength(0);
    }

    expect(laptop.replica.snapshot()['leaf:card-1:title']).toBe('WinPC 时钟回拨冷重启后更新');
    expect(android.replica.snapshot()).toEqual(winPc.replica.snapshot());
    expect(laptop.replica.snapshot()).toEqual(winPc.replica.snapshot());
    expect([...android.replica.seenOpIds].sort()).toEqual([...winPc.replica.seenOpIds].sort());
    expect([...laptop.replica.seenOpIds].sort()).toEqual([...winPc.replica.seenOpIds].sort());
  });
});

describe('2. Account / Target Switch Isolation Under In-Flight Failure & cancel() Race', () => {
  it('aborts in-flight SyncEngine push & pull immediately on cancel() without leaking outbox or cursor into a newly switched target', async () => {
    const keyA = buildSyncTargetKey('https://sync-a.example.com', 'vault-a', 'alice');
    const keyB = buildSyncTargetKey('https://sync-b.example.com', 'vault-b', 'bob');
    expect(keyA).not.toBe(keyB);

    let activeTarget = keyA;
    const dbByTarget = new Map<
      string,
      { cursor: number; outbox: SyncOpEnvelope[]; applied: SequencedOp[] }
    >([
      [
        keyA,
        {
          cursor: 42,
          outbox: [
            {
              clientOpId: 'op-alice-private-1',
              hlc: '0001735300001000:0001:devA',
              entityType: 'leaf',
              entityId: 'secret-a',
              kind: 'field',
              encryptionMode: 'none',
              keyId: null,
              nonce: null,
              payload: encodeJsonBase64({ field: 'title', value: 'Alice 私密卡片' })
            }
          ],
          applied: []
        }
      ],
      [keyB, { cursor: 0, outbox: [], applied: [] }]
    ]);

    let engineA!: SyncEngine;
    let resolveInFlightPush!: (v: {
      acceptedCount: number;
      duplicateCount: number;
      latestSeq: number;
      rejected: [];
    }) => void;
    const storeForSession = (boundTarget: string): LocalSyncStore => ({
      getLastPulledSeq: async () => dbByTarget.get(boundTarget)!.cursor,
      setLastPulledSeq: async (seq) => {
        if (activeTarget !== boundTarget) {
          throw new Error('Cross-target cursor write leak!');
        }
        dbByTarget.get(boundTarget)!.cursor = seq;
      },
      peekOutbox: async (limit) => dbByTarget.get(boundTarget)!.outbox.slice(0, limit),
      countOutbox: async () => dbByTarget.get(boundTarget)!.outbox.length,
      removeOutbox: async (ids) => {
        if (activeTarget !== boundTarget) {
          throw new Error('Cross-target outbox mutation leak!');
        }
        const arr = dbByTarget.get(boundTarget)!.outbox;
        for (let i = arr.length - 1; i >= 0; i--) {
          if (ids.includes(arr[i]!.clientOpId)) arr.splice(i, 1);
        }
      },
      applyRemoteOps: async (ops) => {
        if (activeTarget !== boundTarget) {
          throw new Error('Cross-target applyRemoteOps leak!');
        }
        dbByTarget.get(boundTarget)!.applied.push(...ops);
      }
    });

    const pushStarted = new Promise<void>((onStart) => {
      const transportA: SyncTransport = {
        push: () =>
          new Promise((resolve) => {
            resolveInFlightPush = resolve;
            onStart();
          }),
        pull: async () => ({ ops: [], latestSeq: 99, hasMore: false, minRetainedSeq: 0 })
      };
      engineA = new SyncEngine('vault-a', 'win-pc', transportA, storeForSession(keyA));
    });

    const syncPromiseA = engineA.syncNow();
    await pushStarted;
    expect(engineA.getState().status).toBe('syncing');

    // User switches account from Alice (Server A) -> Bob (Server B) while Alice's push is still in flight!
    engineA.cancel();
    activeTarget = keyB;
    expect(engineA.getState().status).toBe('idle');

    // Stale network response from Server A finally resolves AFTER account switch
    resolveInFlightPush({ acceptedCount: 1, duplicateCount: 0, latestSeq: 43, rejected: [] });
    await syncPromiseA;

    // Engine A MUST remain strictly 'idle' and NEVER touch Target B's cursor or outbox!
    expect(engineA.getState().status).toBe('idle');
    expect(dbByTarget.get(keyB)!.cursor).toBe(0);
    expect(dbByTarget.get(keyB)!.applied).toHaveLength(0);

    // Also test mid-pull cancel() when switching back from Target B -> Target A
    let resolveInFlightPull!: (v: {
      ops: SequencedOp[];
      latestSeq: number;
      hasMore: boolean;
      minRetainedSeq: number;
    }) => void;
    let engineB!: SyncEngine;
    const pullStarted = new Promise<void>((onPullStart) => {
      const transportB: SyncTransport = {
        push: async () => ({ acceptedCount: 0, duplicateCount: 0, latestSeq: 5, rejected: [] }),
        pull: () =>
          new Promise((resolve) => {
            resolveInFlightPull = resolve;
            onPullStart();
          })
      };
      engineB = new SyncEngine('vault-b', 'win-pc', transportB, storeForSession(keyB));
    });
    const syncPromiseB = engineB.syncNow();
    await pullStarted;
    engineB.cancel();
    activeTarget = keyA;
    resolveInFlightPull({
      ops: [
        {
          seq: 5,
          serverTime: 5000,
          clientOpId: 'op-bob-5',
          hlc: '0001735300005000:0001:devB',
          entityType: 'leaf',
          entityId: 'bob-card',
          kind: 'field',
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: encodeJsonBase64({ field: 'title', value: 'Bob 卡片' })
        }
      ],
      latestSeq: 5,
      hasMore: false,
      minRetainedSeq: 0
    });
    await syncPromiseB;
    expect(engineB.getState().status).toBe('idle');
    expect(dbByTarget.get(keyA)!.applied).toHaveLength(0);
  });

  it('aborts in-flight WebDavSyncEngine pull on cancel() without advancing cursor or overwriting idle state', async () => {
    const srv = await startChaosWebDavServer();
    const targetA = buildWebDavSyncTargetKey(srv.baseUrl, '/AccountA', 'alice');
    const targetB = buildWebDavSyncTargetKey(srv.baseUrl, '/AccountB', 'bob');
    expect(targetA).not.toBe(targetB);

    // Seed an op in AccountA
    const seedClient = new WebDavVaultClient({
      url: srv.baseUrl,
      remotePath: '/AccountA',
      username: 'alice',
      password: 'p',
      transport: createFetchWebDavTransport(fetch)
    });
    await seedClient.pushOps('peer-dev', [
      {
        clientOpId: 'op-webdav-alice-1',
        hlc: '0001735300001000:0001:peer',
        entityType: 'leaf',
        entityId: 'l1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeJsonBase64({ field: 'title', value: 'Alice WebDAV 数据' })
      }
    ]);

    let releaseBatchGet!: () => void;
    let interceptArmed = true;
    const baseTransport = createFetchWebDavTransport(fetch);
    const gatedTransport = {
      request: async (req: Parameters<typeof baseTransport.request>[0]) => {
        if (interceptArmed && req.method === 'GET' && req.url.includes('/ops/')) {
          await new Promise<void>((resolve) => {
            releaseBatchGet = resolve;
          });
        }
        return baseTransport.request(req);
      }
    };

    let activeWebDavTarget = targetA;
    let cursorWritesAfterSwitch = 0;
    let appliedAfterSwitch = 0;

    const clientA = new WebDavVaultClient({
      url: srv.baseUrl,
      remotePath: '/AccountA',
      username: 'alice',
      password: 'p',
      transport: gatedTransport
    });
    const engineA = new WebDavSyncEngine('win-pc', clientA, {
      getCursor: async () => null,
      setCursor: async () => {
        if (activeWebDavTarget !== targetA) cursorWritesAfterSwitch += 1;
      },
      peekOutbox: async () => [],
      countOutbox: async () => 0,
      removeOutbox: async () => {},
      applyRemoteOps: async () => {
        if (activeWebDavTarget !== targetA) appliedAfterSwitch += 1;
      }
    });

    const inFlight = engineA.syncNow();
    // Wait until GET /ops/... is paused mid-flight
    while (!releaseBatchGet) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // Switch target to Account B and cancel Engine A!
    activeWebDavTarget = targetB;
    engineA.cancel();
    expect(engineA.getState().status).toBe('idle');

    interceptArmed = false;
    releaseBatchGet();
    await inFlight;

    expect(engineA.getState().status).toBe('idle');
    expect(cursorWritesAfterSwitch).toBe(0);
    expect(appliedAfterSwitch).toBe(0);
  });
});

describe('3. E2EE Wrong-Passphrase & Missing-Key Cursor Safety', () => {
  it('halts SyncEngine pull without advancing lastPulledSeq when E2EE key is missing or wrong, then recovers 100% once valid key is provided', async () => {
    const salt = generateSaltBase64();
    const validKeys = await deriveVaultKeys('correct-research-passphrase', salt, 10_000);
    const wrongKeys = await deriveVaultKeys('incorrect-passphrase', salt, 10_000);

    const plainOp: SequencedOp = {
      seq: 1,
      serverTime: 1000,
      clientOpId: 'op-plain-1',
      hlc: '0001735300001000:0001:devA',
      entityType: 'leaf',
      entityId: 'card-plain',
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: encodeJsonBase64({ field: 'title', value: '明文历史卡片' })
    };
    const rawSecretOp: SyncOpEnvelope = {
      clientOpId: 'op-e2ee-2',
      hlc: '0001735300002000:0001:devA',
      entityType: 'leaf',
      entityId: 'card-secret',
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: encodeJsonBase64({ field: 'title', value: '加密核心研究手稿' })
    };
    const encryptedSecretOp: SequencedOp = {
      ...(await encryptSyncOpEnvelope(rawSecretOp, validKeys)),
      seq: 2,
      serverTime: 2000
    };

    const serverOps = [plainOp, encryptedSecretOp];
    // Deliver 1 op per page so page 1 (seq=1 plaintext) commits, while page 2 (seq=2 encrypted) tests cursor safety!
    const transport: SyncTransport = {
      push: async () => ({ acceptedCount: 0, duplicateCount: 0, latestSeq: 2, rejected: [] }),
      pull: async (_vaultId, sinceSeq) => {
        const next = serverOps.filter((o) => o.seq > sinceSeq).slice(0, 1);
        const last = next.length > 0 ? next[0]!.seq : sinceSeq;
        return { ops: next, latestSeq: serverOps.length, hasMore: last < serverOps.length, minRetainedSeq: 0 };
      }
    };

    let activeKeys: DerivedVaultKeys | null = null;
    let cursor = 0;
    const applied: SequencedOp[] = [];

    const engine = new SyncEngine('vault-e2ee', 'laptop', transport, {
      getLastPulledSeq: async () => cursor,
      setLastPulledSeq: async (s) => {
        cursor = s;
      },
      peekOutbox: async () => [],
      countOutbox: async () => 0,
      removeOutbox: async () => {},
      applyRemoteOps: async (ops) => {
        const decrypted = await decryptSyncOpBatch(ops, activeKeys);
        applied.push(...decrypted);
      }
    });

    // 1. Missing key: applies seq 1, halts at seq 2 without advancing cursor past 1!
    await engine.syncNow();
    expect(engine.getState().status).toBe('error');
    expect(cursor).toBe(1);
    expect(applied.map((o) => o.clientOpId)).toEqual(['op-plain-1']);

    // 2. Wrong key: still halts at seq 2, cursor MUST stay at 1!
    activeKeys = wrongKeys;
    await engine.syncNow();
    expect(engine.getState().status).toBe('error');
    expect(cursor).toBe(1);
    expect(applied.map((o) => o.clientOpId)).toEqual(['op-plain-1']);

    // 3. Correct key entered: resumes from cursor 1, decrypts seq 2, reaches 'synced' at cursor 2!
    activeKeys = validKeys;
    await engine.syncNow();
    expect(engine.getState().status).toBe('synced');
    expect(cursor).toBe(2);
    expect(applied.map((o) => o.clientOpId)).toEqual(['op-plain-1', 'op-e2ee-2']);
    expect(decodeFieldPayload(applied[1]!.payload).value).toBe('加密核心研究手稿');
  });

  it('halts WebDavSyncEngine pull without advancing cursor past undecrypted batches, then recovers 100% when valid key is supplied', async () => {
    const srv = await startChaosWebDavServer();
    const salt = generateSaltBase64();
    const validKeys = await deriveVaultKeys('webdav-e2ee-secret', salt, 10_000);
    const wrongKeys = await deriveVaultKeys('webdav-wrong-secret', salt, 10_000);

    // Writer pushes encrypted batch
    const writerClient = new WebDavVaultClient({
      url: srv.baseUrl,
      remotePath: '/E2eeSafety',
      username: 'u',
      password: 'p',
      transport: createFetchWebDavTransport(fetch),
      keys: validKeys
    });
    await writerClient.pushOps('writer-pc', [
      {
        clientOpId: 'op-dav-e2ee-1',
        hlc: '0001735300010000:0001:writer',
        entityType: 'leaf',
        entityId: 'leaf-dav-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeJsonBase64({ field: 'title', value: 'WebDAV 零知识加密卡片' })
      }
    ]);

    let persistentCursor: string | null = null;
    const applied: SequencedOp[] = [];
    const readerClient = new WebDavVaultClient({
      url: srv.baseUrl,
      remotePath: '/E2eeSafety',
      username: 'u',
      password: 'p',
      transport: createFetchWebDavTransport(fetch),
      keys: null
    });
    const readerEngine = new WebDavSyncEngine('reader-phone', readerClient, {
      getCursor: async () => persistentCursor,
      setCursor: async (c) => {
        persistentCursor = c;
      },
      peekOutbox: async () => [],
      countOutbox: async () => 0,
      removeOutbox: async () => {},
      applyRemoteOps: async (ops) => {
        applied.push(...ops);
      }
    });

    // 1. Missing key -> error, persistentCursor MUST remain null
    await readerEngine.syncNow();
    expect(readerEngine.getState().status).toBe('error');
    expect(persistentCursor).toBeNull();
    expect(applied).toHaveLength(0);

    // 2. Wrong passphrase -> error, persistentCursor MUST still remain null
    readerClient.setVaultKeys(wrongKeys);
    await readerEngine.syncNow();
    expect(readerEngine.getState().status).toBe('error');
    expect(persistentCursor).toBeNull();
    expect(applied).toHaveLength(0);

    // 3. Valid passphrase -> decrypts 100% of ops, reaches 'synced', advances cursor!
    readerClient.setVaultKeys(validKeys);
    await readerEngine.syncNow();
    expect(readerEngine.getState().status).toBe('synced');
    expect(persistentCursor).toContain('writer-pc');
    expect(applied).toHaveLength(1);
    expect(decodeFieldPayload(applied[0]!.payload).value).toBe('WebDAV 零知识加密卡片');
  });
});

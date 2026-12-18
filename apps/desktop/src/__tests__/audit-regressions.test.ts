import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildSyncTargetKey, type SequencedOp } from '@cure/sync-protocol';
import { createSyncServer } from '../../../sync-server/src/server.ts';
import { VaultService } from '../main/vaultService';
import type { CureDesktopApi } from '../shared/ipc';
import { setDesktopApiForTesting } from '../renderer/src/store/api';
import { SyncController } from '../renderer/src/store/syncClient';
import { makeFieldOps, useVaultStore } from '../renderer/src/store/vaultStore';

interface RecordedRequest {
  method: string;
  url: string;
  bodyText: string;
}

function createInjectFetch(
  serversByOrigin: Record<string, FastifyInstance>,
  log?: RecordedRequest[]
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (init?.signal?.aborted) {
      throw new Error('Request aborted');
    }
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const origin = `${parsed.protocol}//${parsed.host}`.toLowerCase();
    const server = serversByOrigin[origin];
    if (!server) {
      throw new Error(`ECONNREFUSED: unknown test origin ${origin}`);
    }

    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k] = v;
      });
    }

    let payload: Buffer | string | undefined;
    let bodyText = '';
    if (init?.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string') {
        payload = init.body;
        bodyText = init.body;
      } else if (init.body instanceof Uint8Array) {
        payload = Buffer.from(init.body);
        bodyText = `<binary:${payload.byteLength}>`;
      } else if (init.body instanceof ArrayBuffer) {
        payload = Buffer.from(init.body);
        bodyText = `<binary:${payload.byteLength}>`;
      }
    }

    log?.push({
      method,
      url: `${parsed.pathname}${parsed.search}`,
      bodyText
    });

    const injected = await server.inject({
      method: method as 'GET' | 'POST' | 'PUT' | 'HEAD' | 'DELETE',
      url: `${parsed.pathname}${parsed.search}`,
      headers,
      payload
    });

    if (init?.signal?.aborted) {
      throw new Error('Request aborted');
    }

    const resHeaders = new Headers();
    for (const [k, v] of Object.entries(injected.headers)) {
      if (typeof v === 'string') resHeaders.set(k, v);
      else if (Array.isArray(v)) resHeaders.set(k, v.join(', '));
    }

    const rawPayload = injected.rawPayload;
    const bodyBytes =
      method === 'HEAD' || injected.statusCode === 204
        ? null
        : new Uint8Array(rawPayload);

    return new Response(bodyBytes, {
      status: injected.statusCode,
      headers: resHeaders
    });
  }) as typeof fetch;
}

function createDesktopApiFromVault(vault: VaultService): CureDesktopApi {
  let savedSession: string | null = null;
  return {
    getZoomFactorSync: () => 1,
    setZoomPercent: async (p) => p,
    getZoomPercent: async () => 100,
    setNativeTheme: async () => {},
    loadVault: () => vault.loadVaultSnapshot(),
    getVaultPath: async () => vault.getActiveDbPath(),
    commitMutations: (params) => vault.commitMutations(params),
    saveYjsUpdate: (params) => vault.saveYjsUpdate(params),
    updateVaultMeta: (patch) => vault.updateVaultMeta(patch),
    searchLeaves: (query, limit) => vault.searchLeaves(query, limit),
    exportFile: async () => ({ saved: false }),
    exportPdf: async () => ({ saved: false }),
    pickAndImportPdf: async () => null,
    saveBlobBytes: ({ filename, mime, base64 }) =>
      vault.storeBlobBuffer(filename, mime, Buffer.from(base64, 'base64')),
    resolveBlobUrl: async (blobId, mime) =>
      vault.hasLocalBlob(blobId)
        ? `cure-blob://vault/${encodeURIComponent(blobId)}?type=${encodeURIComponent(mime)}`
        : null,
    clipWebUrl: async () => {
      throw new Error('not used in test');
    },
    clipWebHtml: async () => {
      throw new Error('not used in test');
    },
    countOutbox: (targetKey) => vault.countOutbox(targetKey),
    peekOutbox: (limit, targetKey) => vault.peekOutbox(limit, targetKey),
    removeOutbox: (ids, targetKey) => vault.removeOutbox(ids, targetKey),
    applyRemoteOps: (ops) => vault.applyRemoteOps(ops),
    switchSyncTarget: (params) => vault.switchSyncTarget(params),
    getSyncCursor: (targetKey) => vault.getSyncCursor(targetKey),
    setSyncCursor: (params) => vault.setSyncCursor(params),
    repairPlacements: () => vault.repairPlacements(),
    listPendingBlobUploads: () => vault.listPendingBlobUploads(),
    listMissingBlobDownloads: () => vault.listMissingBlobDownloads(),
    uploadBlobToServer: (params) => vault.uploadBlobToServer(params),
    downloadBlobFromServer: (params) => vault.downloadBlobFromServer(params),
    saveSyncSession: async (raw) => {
      savedSession = raw;
    },
    loadSyncSession: async () => savedSession,
    saveAiConfig: async () => {},
    loadAiConfig: async () => ({
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:7b',
      apiKey: '',
      maxSteps: 8,
      maxTotalTokens: 32000,
      maxWriteOps: 12
    }),
    runAiPrompt: async () => {
      throw new Error('not used');
    },
    getLocalBridgeInfo: async () => ({ running: false }),
    captureScreenshot: async () => ({ available: false }),
    onVaultExternalChange: () => () => {}
  };
}

function encodeFieldPayload(field: string, value: unknown): string {
  return Buffer.from(JSON.stringify({ field, value }), 'utf8').toString('base64');
}

describe('Cure audit regressions (#1, #2, #4, #5)', () => {
  const tmpDirs: string[] = [];
  const openVaults: VaultService[] = [];
  const openServers: FastifyInstance[] = [];

  const makeTmpDir = (prefix: string): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(d);
    return d;
  };

  afterEach(async () => {
    vi.useRealTimers();
    setDesktopApiForTesting(null);
    for (const v of openVaults.splice(0)) {
      await v.close().catch(() => {});
    }
    for (const s of openServers.splice(0)) {
      await s.close().catch(() => {});
    }
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('Finding #1: isolates per-target SQLite vault, outbox, and sync cursor across Server A (seq 100 + 1 pending edit) -> Server B (seq 1..5) -> Server A', async () => {
    const serverA = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: makeTmpDir('cure-srv-a-'),
      jwtSecret: 'server-a-jwt-secret-at-least-32-chars',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 8 * 1024 * 1024
    });
    openServers.push(serverA);

    const serverB = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: makeTmpDir('cure-srv-b-'),
      jwtSecret: 'server-b-jwt-secret-at-least-32-chars',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 8 * 1024 * 1024
    });
    openServers.push(serverB);

    // Seed Server A with user alice and 100 historical ops (seq 1..100)
    const regA = await serverA.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { username: 'alice', password: 'password1234', deviceId: 'seed-a', deviceName: 'SeederA' }
    });
    expect(regA.statusCode).toBe(200);
    const { accessToken: tokenA, defaultVaultId: vaultIdA, user: userA } = regA.json();

    const opsA = Array.from({ length: 100 }, (_, i) => ({
      clientOpId: `srv-a-op-${String(i + 1).padStart(4, '0')}`,
      hlc: `0000000001000:${(i + 1).toString(16).padStart(4, '0')}:seed-a`,
      entityType: 'leaf' as const,
      entityId: `leaf-a-${i + 1}`,
      kind: 'field' as const,
      encryptionMode: 'none' as const,
      keyId: null,
      nonce: null,
      payload: encodeFieldPayload('title', `A 历史卡片 #${i + 1}`)
    }));
    const pushSeedA = await serverA.inject({
      method: 'POST',
      url: `/v1/vaults/${vaultIdA}/push`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { deviceId: 'seed-a', ops: opsA }
    });
    expect(pushSeedA.json().latestSeq).toBe(100);

    // Seed Server B with user bob and 5 historical ops (seq 1..5)
    const regB = await serverB.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { username: 'bob', password: 'password1234', deviceId: 'seed-b', deviceName: 'SeederB' }
    });
    expect(regB.statusCode).toBe(200);
    const { accessToken: tokenB, defaultVaultId: vaultIdB, user: userB } = regB.json();

    const opsB = Array.from({ length: 5 }, (_, i) => ({
      clientOpId: `srv-b-op-${String(i + 1).padStart(4, '0')}`,
      hlc: `0000000001500:${(i + 1).toString(16).padStart(4, '0')}:seed-b`,
      entityType: 'leaf' as const,
      entityId: `leaf-b-${i + 1}`,
      kind: 'field' as const,
      encryptionMode: 'none' as const,
      keyId: null,
      nonce: null,
      payload: encodeFieldPayload('title', `B 历史卡片 #${i + 1}`)
    }));
    const pushSeedB = await serverB.inject({
      method: 'POST',
      url: `/v1/vaults/${vaultIdB}/push`,
      headers: { authorization: `Bearer ${tokenB}` },
      payload: { deviceId: 'seed-b', ops: opsB }
    });
    expect(pushSeedB.json().latestSeq).toBe(5);

    // Boot a single desktop installation with one local vault directory
    const serverBLog: RecordedRequest[] = [];
    const fetchAAndB = createInjectFetch(
      {
        'http://server-a.local': serverA,
        'http://server-b.local': serverB
      },
      serverBLog
    );

    const vault = new VaultService({
      vaultDir: makeTmpDir('cure-client-vault-'),
      fetchImpl: fetchAAndB
    });
    openVaults.push(vault);
    await vault.open({ seedWelcome: false });

    const api = createDesktopApiFromVault(vault);
    setDesktopApiForTesting(api);

    const controller = new SyncController({
      api,
      fetchImpl: fetchAAndB,
      enableWebSocket: false
    });

    // 1. Login to Server A and sync up to seq 100
    await controller.authenticate({
      mode: 'login',
      serverUrl: 'http://server-a.local',
      username: 'alice',
      password: 'password1234'
    });

    const targetKeyA = buildSyncTargetKey({
      serverUrl: 'http://server-a.local',
      vaultId: vaultIdA,
      userId: userA.id
    });
    expect(await vault.getSyncCursor(targetKeyA)).toBe(100);
    expect(useVaultStore.getState().leaves.size).toBe(100);

    // 2. Make 1 unsynced local edit while bound to A, then sign out before auto-sync fires
    useVaultStore.getState().createStandaloneLeaf({ title: 'A 未同步的私密编辑' });
    await vi.waitFor(async () => {
      expect(await vault.countOutbox(targetKeyA)).toBeGreaterThan(0);
    });
    const pendingOpsOnA = await vault.countOutbox(targetKeyA);
    expect(pendingOpsOnA).toBeGreaterThan(0);

    // Defense-in-depth SQL check even before DB switch: targetKeyB sees 0 outbox ops and cursor 0 on A's DB
    const targetKeyB = buildSyncTargetKey({
      serverUrl: 'http://server-b.local',
      vaultId: vaultIdB,
      userId: userB.id
    });
    expect(await vault.peekOutbox(50, targetKeyB)).toHaveLength(0);
    expect(await vault.getSyncCursor(targetKeyB)).toBe(0);

    await controller.signOut();

    // 3. Clear request log and sign into Server B (default migrateLocalData = false)
    serverBLog.length = 0;
    await controller.authenticate({
      mode: 'login',
      serverUrl: 'http://server-b.local',
      username: 'bob',
      password: 'password1234'
    });

    const bRequests = serverBLog.filter((r) => r.url.includes(`/v1/vaults/${vaultIdB}/`));
    const bPushes = bRequests.filter((r) => r.method === 'POST' && r.url.endsWith('/push'));
    const bPulls = bRequests.filter((r) => r.method === 'GET' && r.url.includes('/pull'));

    // Server B MUST receive 0 edits from A and MUST pull starting from sinceSeq=0!
    expect(bPushes).toHaveLength(0);
    expect(bPulls.length).toBeGreaterThanOrEqual(1);
    expect(bPulls[0]!.url).toContain('sinceSeq=0');

    expect(vault.getActiveDbFile()).toMatch(/^cure-vault-[a-f0-9]{16}\.db$/);
    expect(await vault.getSyncCursor(targetKeyB)).toBe(5);
    expect(useVaultStore.getState().leaves.size).toBe(5);
    expect([...useVaultStore.getState().leaves.values()].map((l) => l.title).sort()).toEqual([
      'B 历史卡片 #1',
      'B 历史卡片 #2',
      'B 历史卡片 #3',
      'B 历史卡片 #4',
      'B 历史卡片 #5'
    ]);

    // Verify Server B's database still has only its original 5 records (0 leaked A ops)
    const verifyPullB = await serverB.inject({
      method: 'GET',
      url: `/v1/vaults/${vaultIdB}/pull?sinceSeq=0`,
      headers: { authorization: `Bearer ${tokenB}` }
    });
    expect(verifyPullB.json().latestSeq).toBe(5);

    // 4. Sign out of Server B and switch back to Server A -> A's cursor 100 and pending edit are intact and push cleanly!
    await controller.signOut();

    // Check A's DB state immediately on switch before pushing
    const switchedBack = await vault.switchSyncTarget({
      targetKey: targetKeyA,
      serverUrl: 'http://server-a.local',
      vaultId: vaultIdA
    });
    expect(switchedBack.dbFile).toBe('cure.db');
    expect(switchedBack.lastPulledSeq).toBe(100);
    expect(switchedBack.outboxCount).toBe(pendingOpsOnA);

    await controller.authenticate({
      mode: 'login',
      serverUrl: 'http://server-a.local',
      username: 'alice',
      password: 'password1234'
    });
    expect(await vault.countOutbox(targetKeyA)).toBe(0);
    expect(useVaultStore.getState().leaves.size).toBe(101);

    const verifyPullA = await serverA.inject({
      method: 'GET',
      url: `/v1/vaults/${vaultIdA}/pull?sinceSeq=100`,
      headers: { authorization: `Bearer ${tokenA}` }
    });
    expect(verifyPullA.json().latestSeq).toBeGreaterThan(100);

    // 5. Verify monotonic session generation cancels an in-flight sync immediately on signOut()
    let releaseSlowPush!: () => void;
    const slowPushGate = new Promise<void>((resolve) => {
      releaseSlowPush = resolve;
    });
    const slowFetch: typeof fetch = (async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if ((init?.method ?? 'GET').toUpperCase() === 'POST' && urlStr.endsWith('/push')) {
        await slowPushGate;
      }
      return fetchAAndB(input, init);
    }) as typeof fetch;

    const raceController = new SyncController({
      api,
      fetchImpl: slowFetch,
      enableWebSocket: false
    });
    await raceController.authenticate({
      mode: 'login',
      serverUrl: 'http://server-a.local',
      username: 'alice',
      password: 'password1234'
    });
    const genBefore = raceController.getGeneration();
    useVaultStore.getState().createStandaloneLeaf({ title: '并发登出前未完成推送' });
    await vi.waitFor(async () => {
      expect(await vault.countOutbox(targetKeyA)).toBeGreaterThan(0);
    });
    const countBeforeRace = await vault.countOutbox(targetKeyA);
    const inFlightSync = raceController.syncNow();
    // Sign out while push is blocked in flight
    await raceController.signOut();
    expect(raceController.getGeneration()).toBeGreaterThan(genBefore);
    releaseSlowPush();
    await inFlightSync;
    // Aborted sync run must NOT acknowledge/remove A's outbox items after logout
    expect(await vault.countOutbox(targetKeyA)).toBe(countBeforeRace);
  });

  it('Finding #2: preserves split placement fields across 400-op page boundary + DB close/reopen, and repairs legacy orphaned clocks', async () => {
    const vaultDir = makeTmpDir('cure-page-boundary-');
    let vault = new VaultService({ vaultDir });
    await vault.open({ seedWelcome: false });

    // Build 403 sequenced ops where op #400 is placement.deskId and ops #401-#403 are placement.leafId, x, y
    const allOps: SequencedOp[] = [];
    allOps.push({
      seq: 1,
      serverTime: 1000,
      clientOpId: 'op-desk-init',
      hlc: '0000000001000:0001:dev1',
      entityType: 'desk',
      entityId: 'desk-main',
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: encodeFieldPayload('title', '跨页测试案台')
    });
    allOps.push({
      seq: 2,
      serverTime: 1000,
      clientOpId: 'op-leaf-init',
      hlc: '0000000001000:0002:dev1',
      entityType: 'leaf',
      entityId: 'leaf-400',
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: encodeFieldPayload('title', '第 400 页边界卡片')
    });
    for (let seq = 3; seq <= 399; seq++) {
      allOps.push({
        seq,
        serverTime: 1000 + seq,
        clientOpId: `op-filler-${String(seq).padStart(4, '0')}`,
        hlc: `0000000001100:${seq.toString(16).padStart(4, '0')}:dev1`,
        entityType: 'leaf',
        entityId: `leaf-filler-${seq}`,
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('title', `填充卡片 ${seq}`)
      });
    }

    // Op #400 (last op of 400-op Batch 1): ONLY deskId of placement `place-400`
    allOps.push({
      seq: 400,
      serverTime: 2000,
      clientOpId: 'op-place-400-desk',
      hlc: '0000000002000:0001:dev1',
      entityType: 'placement',
      entityId: 'place-400',
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: encodeFieldPayload('deskId', 'desk-main')
    });

    // Ops #401-#403 (Batch 2): leafId, x = 412, y = 268
    allOps.push({
      seq: 401,
      serverTime: 2001,
      clientOpId: 'op-place-401-leaf',
      hlc: '0000000002000:0002:dev1',
      entityType: 'placement',
      entityId: 'place-400',
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: encodeFieldPayload('leafId', 'leaf-400')
    });
    allOps.push({
      seq: 402,
      serverTime: 2002,
      clientOpId: 'op-place-402-x',
      hlc: '0000000002000:0003:dev1',
      entityType: 'placement',
      entityId: 'place-400',
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: encodeFieldPayload('x', 412)
    });
    allOps.push({
      seq: 403,
      serverTime: 2003,
      clientOpId: 'op-place-403-y',
      hlc: '0000000002000:0004:dev1',
      entityType: 'placement',
      entityId: 'place-400',
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: encodeFieldPayload('y', 268)
    });

    const batch1 = allOps.slice(0, 400);
    const batch2 = allOps.slice(400);
    expect(batch1).toHaveLength(400);
    expect(batch1[399]!.seq).toBe(400);
    expect(batch2[0]!.seq).toBe(401);

    // Apply Batch 1, then CLOSE and REOPEN SQLite DB before Batch 2!
    await vault.applyRemoteOps(batch1);
    const midSnap = await vault.loadVaultSnapshot();
    expect(midSnap.placements).toHaveLength(0);
    await vault.close();

    vault = new VaultService({ vaultDir });
    openVaults.push(vault);
    await vault.open({ seedWelcome: false });

    // Apply Batch 2 after restart -> placement MUST materialize with exact x = 412 and y = 268!
    await vault.applyRemoteOps(batch2);
    const finalSnap = await vault.loadVaultSnapshot();
    expect(finalSnap.placements).toHaveLength(1);
    expect(finalSnap.placements[0]).toMatchObject({
      id: 'place-400',
      deskId: 'desk-main',
      leafId: 'leaf-400',
      x: 412,
      y: 268
    });

    // Verify sender `makeFieldOps` deterministic identifier ordering & seed fields
    const senderOps = makeFieldOps('placement', 'place-sender', {
      id: 'place-sender',
      zIndex: 12,
      x: 180,
      y: 95,
      leafId: 'leaf-1',
      deskId: 'desk-1'
    });
    expect(senderOps.map((o) => o.field)).toEqual(['deskId', 'leafId', 'x', 'y', 'zIndex']);
    expect(senderOps[0]!.seed).toEqual({ deskId: 'desk-1', leafId: 'leaf-1' });

    // Verify legacy repair helper heals orphaned field_clocks left by pre-fix clients
    const legacyDir = makeTmpDir('cure-legacy-repair-');
    const legacyVault = new VaultService({ vaultDir: legacyDir });
    openVaults.push(legacyVault);
    await legacyVault.open({ seedWelcome: false });
    await legacyVault.switchSyncTarget({
      targetKey: 'http://legacy.local|v1',
      serverUrl: 'http://legacy.local',
      vaultId: 'v1'
    });
    await legacyVault.setSyncCursor({
      targetKey: 'http://legacy.local|v1',
      serverUrl: 'http://legacy.local',
      vaultId: 'v1',
      seq: 403
    });

    // Simulate pre-fix bug state: 0 rows in placements, 3 rows in field_clocks
    const { DatabaseSync } = await import('node:sqlite');
    await legacyVault.close();
    const rawDb = new DatabaseSync(path.join(legacyDir, 'cure.db'));
    rawDb
      .prepare('INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)')
      .run('placement', 'place-400', 'deskId', '0000000002000:0001:dev1');
    rawDb
      .prepare('INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)')
      .run('placement', 'place-400', 'leafId', '0000000002000:0002:dev1');
    rawDb
      .prepare('INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)')
      .run('placement', 'place-400', 'x', '0000000002000:0003:dev1');
    rawDb.close();

    // Reopening runs `repairPlacements()` automatically, clearing orphan clocks & resetting cursor to 0
    await legacyVault.open({ seedWelcome: false });
    expect(await legacyVault.getSyncCursor('http://legacy.local|v1')).toBe(0);
    await legacyVault.applyRemoteOps(allOps);
    const repairedSnap = await legacyVault.loadVaultSnapshot();
    expect(repairedSnap.placements).toHaveLength(1);
    expect(repairedSnap.placements[0]!.x).toBe(412);
  });

  it('Finding #4: standalone renameDesk refreshes pending count and triggers 2s auto-sync without any card body edit', async () => {
    const server = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: makeTmpDir('cure-srv-rename-'),
      jwtSecret: 'rename-desk-secret-at-least-32-chars',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 4 * 1024 * 1024
    });
    openServers.push(server);

    const fetchMock = createInjectFetch({ 'http://rename-sync.local': server });

    // Device A setup
    const vaultA = new VaultService({
      vaultDir: makeTmpDir('cure-dev-a-'),
      fetchImpl: fetchMock
    });
    openVaults.push(vaultA);
    await vaultA.open({ seedWelcome: true });
    const apiA = createDesktopApiFromVault(vaultA);
    setDesktopApiForTesting(apiA);
    await useVaultStore.getState().bootstrap();

    const controllerA = new SyncController({
      api: apiA,
      fetchImpl: fetchMock,
      autoSyncDelayMs: 2000,
      enableWebSocket: false
    });
    // Bridge vaultStore enqueue notification to this test controller instance as well
    const { onOutboxEnqueued } = await import('../renderer/src/store/vaultStore');
    const unsubEnqueue = onOutboxEnqueued(() => controllerA.scheduleAutoSync());

    try {
      await controllerA.authenticate({
        mode: 'register',
        serverUrl: 'http://rename-sync.local',
        username: 'author',
        password: 'password1234',
        migrateLocalData: true
      });
      // Push initial welcome seed so queue starts completely idle (0 pending ops)
      await controllerA.syncNow();
      expect(useVaultStore.getState().outboxCount).toBe(0);

      // Device B connects to the same account and pulls initial state
      const vaultB = new VaultService({
        vaultDir: makeTmpDir('cure-dev-b-'),
        fetchImpl: fetchMock
      });
      openVaults.push(vaultB);
      await vaultB.open({ seedWelcome: false });
      const apiB = createDesktopApiFromVault(vaultB);
      const controllerB = new SyncController({
        api: apiB,
        fetchImpl: fetchMock,
        enableWebSocket: false,
        onSyncBootstrap: async () => {}
      });
      await controllerB.authenticate({
        mode: 'login',
        serverUrl: 'http://rename-sync.local',
        username: 'author',
        password: 'password1234'
      });

      const deskId = [...useVaultStore.getState().desks.keys()][0]!;
      vi.useFakeTimers();

      // Perform ONLY a standalone desk rename on Device A (no card edit, no manual syncNow)
      useVaultStore.getState().renameDesk(deskId, '重命名后的研究案台');

      // Allow `commitMutations` + `countOutbox` promise chain to settle
      await vi.advanceTimersByTimeAsync(20);
      expect(useVaultStore.getState().outboxCount).toBe(1);

      // At 1.5s (< 2s debounce), auto-sync has not fired yet
      await vi.advanceTimersByTimeAsync(1500);
      expect(useVaultStore.getState().outboxCount).toBe(1);

      // Advance past the 2.0s debounce threshold -> auto-sync fires and pushes to server!
      await vi.advanceTimersByTimeAsync(600);
      vi.useRealTimers();

      await vi.waitFor(async () => {
        expect(useVaultStore.getState().outboxCount).toBe(0);
        expect(controllerA.getState().status).toBe('synced');
      });

      // Device B pulls without any other edit on A and receives the new desk title!
      await controllerB.syncNow();
      const snapB = await vaultB.loadVaultSnapshot();
      const renamedOnB = snapB.desks.find((d) => d.id === deskId);
      expect(renamedOnB?.title).toBe('重命名后的研究案台');
    } finally {
      unsubEnqueue();
    }
  });

  it('Finding #5: uploads, downloads, and SHA-256-verifies PDF attachments across two clients, surfacing warning state on mismatch/failure', async () => {
    const server = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: makeTmpDir('cure-srv-blobs-'),
      jwtSecret: 'attachment-sync-secret-at-least-32-chars',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 8 * 1024 * 1024
    });
    openServers.push(server);

    let corruptDownloads = false;
    const baseFetch = createInjectFetch({ 'http://blob-sync.local': server });
    const interceptingFetch: typeof fetch = (async (input, init) => {
      const res = await baseFetch(input, init);
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (corruptDownloads && (init?.method ?? 'GET').toUpperCase() === 'GET' && urlStr.includes('/blobs/')) {
        return new Response(new Uint8Array(Buffer.from('corrupted-pdf-bytes')), {
          status: 200,
          headers: res.headers
        });
      }
      return res;
    }) as typeof fetch;

    // Client A imports a PDF attachment and creates a Source referencing its SHA-256 blobId
    const vaultA = new VaultService({
      vaultDir: makeTmpDir('cure-att-a-'),
      fetchImpl: interceptingFetch
    });
    openVaults.push(vaultA);
    await vaultA.open({ seedWelcome: false });
    const apiA = createDesktopApiFromVault(vaultA);
    setDesktopApiForTesting(apiA);
    await useVaultStore.getState().bootstrap();

    const controllerA = new SyncController({
      api: apiA,
      fetchImpl: interceptingFetch,
      enableWebSocket: false
    });
    await controllerA.authenticate({
      mode: 'register',
      serverUrl: 'http://blob-sync.local',
      username: 'reader',
      password: 'password1234'
    });

    const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
    const expectedSha256 = crypto.createHash('sha256').update(pdfBytes).digest('hex');
    const blobMeta = await vaultA.storeBlobBuffer('paper.pdf', 'application/pdf', pdfBytes);
    expect(blobMeta.blobId).toBe(expectedSha256);

    const src = useVaultStore.getState().createSource({
      kind: 'pdf',
      title: '空间卡片与线性文稿论文',
      blobId: blobMeta.blobId,
      pageCount: 12
    });
    await vi.waitFor(async () => {
      expect(await vaultA.countOutbox()).toBeGreaterThan(0);
    });

    await controllerA.syncNow();
    expect(controllerA.getState().status).toBe('synced');
    expect(controllerA.getState().attachments.phase).toBe('synced');
    expect(controllerA.getState().attachments.completed).toBe(1);
    const snapAAfterUpload = await vaultA.loadVaultSnapshot();
    expect(snapAAfterUpload.blobs.find((b) => b.blobId === expectedSha256)?.isUploaded).toBe(true);

    // Client B connects on a fresh device; first simulate corrupted bytes to verify SHA-256 rejection & warning state
    const vaultB = new VaultService({
      vaultDir: makeTmpDir('cure-att-b-'),
      fetchImpl: interceptingFetch
    });
    openVaults.push(vaultB);
    await vaultB.open({ seedWelcome: false });
    const apiB = createDesktopApiFromVault(vaultB);
    const controllerB = new SyncController({
      api: apiB,
      fetchImpl: interceptingFetch,
      enableWebSocket: false,
      onSyncBootstrap: async () => {}
    });

    corruptDownloads = true;
    await controllerB.authenticate({
      mode: 'login',
      serverUrl: 'http://blob-sync.local',
      username: 'reader',
      password: 'password1234'
    });

    // Source metadata arrived, but corrupted attachment MUST be rejected and status MUST be 'warning' (not 'synced'!)
    expect(controllerB.getState().status).toBe('warning');
    expect(controllerB.getState().attachments.failed).toBe(1);
    expect(controllerB.getState().lastError).toContain('SHA-256');
    expect(vaultB.hasLocalBlob(expectedSha256)).toBe(false);
    expect(await apiB.resolveBlobUrl(expectedSha256, 'application/pdf')).toBeNull();

    // Restore untampered download and retry sync on Client B -> attachment verifies and transitions to 'synced'!
    corruptDownloads = false;
    await controllerB.syncNow();
    expect(controllerB.getState().status).toBe('synced');
    expect(controllerB.getState().attachments.failed).toBe(0);
    expect(controllerB.getState().attachments.pendingDownloads).toBe(0);
    expect(vaultB.hasLocalBlob(expectedSha256)).toBe(true);

    // Verify offline readability & exact byte-for-byte content on Client B
    const resolvedUrl = await apiB.resolveBlobUrl(expectedSha256, 'application/pdf');
    expect(resolvedUrl).toContain(`cure-blob://vault/${expectedSha256}`);
    const downloadedBytes = fs.readFileSync(path.join(vaultB.getBlobsDir(), expectedSha256));
    expect(downloadedBytes.equals(pdfBytes)).toBe(true);
    const snapB = await vaultB.loadVaultSnapshot();
    expect(snapB.sources.find((s) => s.id === src.id)?.blobId).toBe(expectedSha256);
    expect(snapB.blobs.find((b) => b.blobId === expectedSha256)).toMatchObject({
      blobId: expectedSha256,
      isUploaded: true,
      localPresent: true
    });
  });
});

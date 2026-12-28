import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createSyncServer } from '../../../../sync-server/src/server.ts';
import {
  MobileCloudSyncClient,
  buildBase64YjsUpdateFromMarkdown,
  createEmptyCachedVault,
  materializeSyncOps
} from '../cloudSyncEngine';
import {
  buildCaptureCardMutation,
  buildCreateDeskMutation,
  buildDailyJournalLeafMutation,
  buildUpdateLeafMutation
} from '../mobileMutations';

function createInjectFetch(server: FastifyInstance): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase() as
      | 'GET'
      | 'POST'
      | 'PUT'
      | 'HEAD'
      | 'DELETE';
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headers[k] = v;
      });
    }
    let payload: Buffer | string | undefined;
    if (typeof init?.body === 'string') payload = init.body;
    else if (init?.body instanceof Uint8Array) payload = Buffer.from(init.body);
    else if (init?.body instanceof ArrayBuffer) payload = Buffer.from(init.body);

    const injected = await server.inject({
      method,
      url: `${parsed.pathname}${parsed.search}`,
      headers,
      payload
    });
    const resHeaders = new Headers();
    for (const [k, v] of Object.entries(injected.headers)) {
      if (typeof v === 'string') resHeaders.set(k, v);
      else if (Array.isArray(v)) resHeaders.set(k, v.join(', '));
    }
    const bodyBytes =
      method === 'HEAD' || injected.statusCode === 204
        ? null
        : new Uint8Array(injected.rawPayload);
    return new Response(bodyBytes, { status: injected.statusCode, headers: resHeaders });
  }) as typeof fetch;
}

describe('Mobile Cloud Sync end-to-end against real @cure/sync-server', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('hosts mobile PWA at /, syncs Desk + Yjs CRDT + blobs Desktop <-> Mobile, and refreshes expired tokens', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-mobile-sync-'));
    const mobileDist = path.join(tmpDir, 'mobile-dist');
    fs.mkdirSync(mobileDist, { recursive: true });
    fs.writeFileSync(path.join(mobileDist, 'index.html'), '<!doctype html><title>Cure Mobile</title>');

    const server = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir: path.join(tmpDir, 'server-data'),
      jwtSecret: crypto.randomBytes(32).toString('hex'),
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 16 * 1024 * 1024,
      mobileDistDir: mobileDist
    });
    cleanups.push(async () => {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 1. Verify sync-server directly hosts the mobile PWA HTML on `/` while keeping `/v1/*` JSON 404
    const rootRes = await server.inject({ method: 'GET', url: '/' });
    expect(rootRes.statusCode).toBe(200);
    expect(rootRes.body).toContain('Cure Mobile');
    const api404 = await server.inject({ method: 'GET', url: '/v1/nonexistent' });
    expect(api404.statusCode).toBe(404);

    const fetchImpl = createInjectFetch(server);
    const origin = 'http://sync.test';

    // 2. Desktop registers & pushes a Desk + Card (with Yjs highlight & task list) + Blob
    const desktopClient = new MobileCloudSyncClient('desktop-a', fetchImpl);
    const desktopSession = await desktopClient.authenticate({
      mode: 'register',
      serverUrl: origin,
      username: 'researcher',
      password: 'correct-horse-battery',
      deviceId: 'desktop-a',
      deviceName: 'Cure Desktop'
    });

    const deskMut = buildCreateDeskMutation(desktopClient, '研究白板');
    const initialMd = '## 论点卡片\n\n- [ ] 待查证 ==关键数据==\n- [x] 已归档';
    const cardMut = buildCaptureCardMutation(
      desktopClient,
      { folios: [], placements: [], leaves: [] },
      { deskId: deskMut.desk.id, contentMd: initialMd }
    );
    await desktopClient.pushOps(desktopSession, [...deskMut.ops, ...cardMut.ops]);

    const blobBytes = new Uint8Array(Buffer.from('fake-png-bytes-cure-mobile-test'));
    const uploaded = await desktopClient.uploadBlob(desktopSession, blobBytes, 'image/png');

    // 3. Mobile logs in, pulls incrementally, and materializes exact Desk + Yjs reconciled Markdown
    const mobileClient = new MobileCloudSyncClient('mobile-b', fetchImpl);
    let mobileSession = await mobileClient.authenticate({
      mode: 'login',
      serverUrl: origin,
      username: 'researcher',
      password: 'correct-horse-battery',
      deviceId: 'mobile-b',
      deviceName: 'Cure Mobile'
    });

    const pulled1 = await mobileClient.pullAllIncremental(
      mobileSession,
      createEmptyCachedVault(mobileSession.syncTargetKey)
    );
    expect(pulled1.vault.desks).toHaveLength(1);
    expect(pulled1.vault.desks[0]!.title).toBe('研究白板');
    expect(pulled1.vault.leaves).toHaveLength(1);
    expect(pulled1.vault.leaves[0]!.contentMd).toContain('==关键数据==');
    expect(pulled1.vault.leaves[0]!.contentMd).toContain('- [ ] 待查证');

    // 4. Verify blob streaming via `?token=` query param works directly for mobile <img>/<audio>/<video>
    const blobRes = await fetchImpl(
      `${origin}/v1/vaults/${mobileSession.vaultId}/blobs/${uploaded.blobId}?token=${encodeURIComponent(
        mobileSession.accessToken
      )}`
    );
    expect(blobRes.status).toBe(200);
    expect(Buffer.from(await blobRes.arrayBuffer()).toString()).toBe('fake-png-bytes-cure-mobile-test');

    // 5. Simulate offline mobile edits: check off task + create daily journal + capture aside card
    const targetLeaf = pulled1.vault.leaves[0]!;
    const targetPlace = pulled1.vault.placements[0]!;
    const editedMd = '## 论点卡片\n\n- [x] 待查证 ==关键数据==\n- [x] 已归档\n\n手机地铁上补充的结论。';
    const editMut = buildUpdateLeafMutation(
      mobileClient,
      targetLeaf,
      pulled1.vault.yjsByLeaf?.[targetLeaf.id] ?? [],
      editedMd
    );
    const journalMut = buildDailyJournalLeafMutation(mobileClient, '2026-12-23', '## 2026-12-23 日记\n\n通勤灵感记录');
    const asideMut = buildCaptureCardMutation(mobileClient, pulled1.vault, {
      deskId: deskMut.desk.id,
      contentMd: '> 一条来自手机端的旁注引文',
      attachToPlacementId: targetPlace.id
    });

    // Also prove expired accessToken auto-refreshes cleanly during push!
    const staleSession = { ...mobileSession, accessToken: 'expired.invalid.token' };
    let refreshedToken = '';
    const pushRes = await mobileClient.pushOps(
      staleSession,
      [...editMut.ops, ...journalMut.ops, ...asideMut.ops],
      (next) => {
        mobileSession = next;
        refreshedToken = next.accessToken;
      }
    );
    expect(refreshedToken).toBeTruthy();
    expect(refreshedToken).not.toBe('expired.invalid.token');
    expect(pushRes.pushedCount).toBeGreaterThan(5);

    // 6. Desktop pulls back mobile's edits and verifies 100% convergence (Yjs + Journal + Aside Thread)
    const desktopPulled = await desktopClient.pullAllIncremental(
      desktopSession,
      createEmptyCachedVault(desktopSession.syncTargetKey)
    );
    const syncedMain = desktopPulled.vault.leaves.find((l) => l.id === targetLeaf.id);
    const syncedJournal = desktopPulled.vault.leaves.find((l) => l.daybookDate === '2026-12-23');
    expect(syncedMain?.contentMd).toContain('手机地铁上补充的结论');
    expect(syncedMain?.contentMd).toContain('- [x] 待查证 ==关键数据==');
    expect(syncedJournal?.contentMd).toContain('通勤灵感记录');
    expect(desktopPulled.vault.threads.some((t) => t.toId === targetPlace.id && t.kind === 'reference')).toBe(true);
  }, 20_000);

  it('stages cross-page placement fields until required deskId & leafId both arrive', () => {
    const client = new MobileCloudSyncClient('mobile-stage');
    const ops1 = client.makeFieldOps('placement', 'place-split', { deskId: 'desk-1', x: 240 });
    const ops2 = client.makeFieldOps('placement', 'place-split', { leafId: 'leaf-1', y: 180 });

    const page1 = materializeSyncOps(
      createEmptyCachedVault('k'),
      ops1.map((op, i) => ({ ...op, seq: i + 1, serverTime: 1000 }))
    );
    expect(page1.placements).toHaveLength(0);
    expect(page1.stagedFields?.['placement:place-split']?.deskId).toBe('desk-1');

    const page2 = materializeSyncOps(
      page1,
      ops2.map((op, i) => ({ ...op, seq: ops1.length + i + 1, serverTime: 1001 }))
    );
    expect(page2.placements).toHaveLength(1);
    expect(page2.placements[0]!.deskId).toBe('desk-1');
    expect(page2.placements[0]!.leafId).toBe('leaf-1');
    expect(page2.placements[0]!.x).toBe(240);
    expect(page2.placements[0]!.y).toBe(180);

    // Also verify Yjs update round-trip helper handles empty baseline cleanly
    const b64 = buildBase64YjsUpdateFromMarkdown([], '## 测试\n\n正文');
    expect(b64.length).toBeGreaterThan(8);
  });
});

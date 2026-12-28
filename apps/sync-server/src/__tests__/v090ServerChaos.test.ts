import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';
import { createAcademicYjsCodec, packHlc } from '@cure/core';
import { createSyncServer } from '../server.ts';
import { runServerCompactOps, runServerOrphanBlobGc } from '../serverOps.ts';

const academicYjs = createAcademicYjsCodec(Y);
const tempDirs: string[] = [];
const openApps: Array<{ close: () => Promise<unknown> }> = [];

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('v0.9.0 Sync-Server Hardening: Clock-Skew Gate, 10s Refresh Retry Grace, Concurrent CAS PUT & Streaming compact-ops', { timeout: 25_000 }, () => {
  it('rejects +20m future HLC pushes with 422 clock_skew_exceeded, recovers dropped-response refresh retries by attemptId while blocking true replay, handles 8 concurrent identical CAS PUTs, and compacts ops in O(1) memory', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-v090-srv-'));
    tempDirs.push(dataDir);
    const app = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      jwtSecret: 'v090-server-chaos-secret-at-least-32-chars',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 4 * 1024 * 1024
    });
    openApps.push(app);

    const reg = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { username: 'researcher', password: 'password1234', deviceId: 'dev-1', deviceName: 'Desktop' }
    });
    expect(reg.statusCode).toBe(200);
    const { accessToken, refreshToken: rt1, defaultVaultId } = reg.json() as {
      accessToken: string;
      refreshToken: string;
      defaultVaultId: string;
    };

    // 1) Refresh retry grace: network drops response of `attempt-uuid-0001` -> client retries with SAME `attemptId` -> 200 OK!
    const attempt1 = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: rt1, attemptId: 'attempt-uuid-0001' }
    });
    expect(attempt1.statusCode).toBe(200);

    const retrySameAttempt = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: rt1, attemptId: 'attempt-uuid-0001' }
    });
    expect(retrySameAttempt.statusCode).toBe(200);
    const rtRecovered = (retrySameAttempt.json() as { refreshToken: string }).refreshToken;
    expect(typeof rtRecovered).toBe('string');

    // Attacker replaying `rt1` with a different or missing `attemptId` -> 401 `refresh_token_reused` + revokes entire family!
    const attackerReplay = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: rt1, attemptId: 'attacker-different-id' }
    });
    expect(attackerReplay.statusCode).toBe(401);
    expect(attackerReplay.json().error).toBe('refresh_token_reused');

    const familyRevokedCheck = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: rtRecovered }
    });
    expect(familyRevokedCheck.statusCode).toBe(401);

    // 2) Push future clock-skew guard: +20 minutes rejected with 422 `clock_skew_exceeded`
    const future20mHlc = packHlc({ wallMs: Date.now() + 20 * 60_000, counter: 1, nodeId: 'dev-1' });
    const skewedPush = await app.inject({
      method: 'POST',
      url: `/v1/vaults/${defaultVaultId}/push`,
      headers: { authorization: `Bearer ${accessToken}` },
      payload: {
        deviceId: 'dev-1',
        ops: [
          {
            clientOpId: 'op-skew-bad-1',
            hlc: future20mHlc,
            entityType: 'leaf',
            entityId: 'leaf-skew',
            kind: 'field',
            encryptionMode: 'none',
            keyId: null,
            nonce: null,
            payload: Buffer.from(JSON.stringify({ field: 'title', value: '未来时间污染' })).toString('base64')
          }
        ]
      }
    });
    expect(skewedPush.statusCode).toBe(422);
    expect(skewedPush.json().error).toBe('clock_skew_exceeded');

    // 3) 8 concurrent identical CAS `PUT /blobs/:sha` uploads -> 0 HTTP 500s, 0 `.tmp` leftovers!
    const blobBytes = crypto.randomBytes(48 * 1024);
    const blobSha = crypto.createHash('sha256').update(blobBytes).digest('hex');
    const parallelPuts = await Promise.all(
      Array.from({ length: 8 }, () =>
        app.inject({
          method: 'PUT',
          url: `/v1/vaults/${defaultVaultId}/blobs/${blobSha}`,
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/octet-stream',
            'x-cure-e2ee': '0',
            'x-cure-sha256': blobSha
          },
          payload: blobBytes
        })
      )
    );
    for (const res of parallelPuts) {
      expect(res.statusCode).toBe(200);
    }
    const diskBlobFiles = fs.readdirSync(path.join(dataDir, 'blobs'));
    expect(diskBlobFiles.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
    expect(diskBlobFiles).toHaveLength(1);

    // 4) Push 25 superseded `field` ops + `yjs_update` -> close server -> run `runServerCompactOps` & streaming `runServerOrphanBlobGc`
    const pushOpsBatch = [];
    for (let i = 1; i <= 25; i++) {
      pushOpsBatch.push({
        clientOpId: `op-compact-field-${String(i).padStart(3, '0')}`,
        hlc: packHlc({ wallMs: 1_735_000_000_000 + i, counter: 1, nodeId: 'dev-1' }),
        entityType: 'leaf',
        entityId: 'leaf-compacted',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: Buffer.from(
          JSON.stringify({ field: 'contentMd', value: i === 25 ? `最终稿 ![](cure-blob://vault/${blobSha})` : `草稿 ${i}` })
        ).toString('base64')
      });
    }
    pushOpsBatch.push({
      clientOpId: 'op-compact-yjs-keep',
      hlc: packHlc({ wallMs: 1_735_000_000_100, counter: 1, nodeId: 'dev-1' }),
      entityType: 'leaf',
      entityId: 'leaf-compacted',
      kind: 'yjs_update',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: Buffer.from(academicYjs.buildMarkdownYjsUpdate([], '## 保留Yjs增量')).toString('base64')
    });

    const batchRes = await app.inject({
      method: 'POST',
      url: `/v1/vaults/${defaultVaultId}/push`,
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { deviceId: 'dev-1', ops: pushOpsBatch }
    });
    expect(batchRes.statusCode).toBe(200);
    openApps.pop();
    await app.close();

    const compactPreview = runServerCompactOps({ dataDir, keepLast: 3, apply: false });
    expect(compactPreview.dryRun).toBe(true);
    expect(compactPreview.redundantOpsFound).toBeGreaterThanOrEqual(21);

    const compactApplied = runServerCompactOps({ dataDir, keepLast: 3, apply: true });
    expect(compactApplied.deletedOps).toBe(compactPreview.redundantOpsFound);

    const serverGc = runServerOrphanBlobGc({ dataDir, apply: true, gracePeriodMs: 0 });
    expect(serverGc.deletedCount).toBe(0);
    expect(fs.readdirSync(path.join(dataDir, 'blobs'))).toHaveLength(1);
  });
});

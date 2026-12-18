import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSyncServer } from '../server.ts';

describe('@cure/sync-server end-to-end HTTP', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('registers, locks signup, rotates refresh tokens, pushes/pulls idempotently, and serves 206 blobs', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-sync-test-'));
    tmpDirs.push(dataDir);
    const app = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      jwtSecret: 'test-secret-at-least-32-characters-long',
      allowSignup: false, // First user still allowed; second user rejected
      corsOrigin: true,
      maxBlobBytes: 1024 * 1024
    });

    try {
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
      expect(health.json().ok).toBe(true);

      // Register first owner
      const reg = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { username: 'alice', password: 'password1234', deviceId: 'dev-1', deviceName: 'Win11' }
      });
      expect(reg.statusCode).toBe(200);
      const { accessToken, refreshToken, defaultVaultId } = reg.json();

      // Second signup blocked when allowSignup=false
      const reg2 = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { username: 'bob', password: 'password1234', deviceId: 'dev-2', deviceName: 'Mac' }
      });
      expect(reg2.statusCode).toBe(403);

      // Refresh rotation + replay detection
      const ref1 = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        payload: { refreshToken }
      });
      expect(ref1.statusCode).toBe(200);
      const replay = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        payload: { refreshToken }
      });
      expect(replay.statusCode).toBe(401);
      expect(replay.json().error).toBe('refresh_token_reused');

      // Login as second device
      const login = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { username: 'alice', password: 'password1234', deviceId: 'dev-2', deviceName: 'Laptop' }
      });
      expect(login.statusCode).toBe(200);
      const dev2Token = login.json().accessToken;

      // Push plaintext ops from dev-1 + duplicate retry
      const op = {
        clientOpId: 'op-12345678',
        hlc: '0000000001000:0001:dev-1',
        entityType: 'leaf',
        entityId: 'leaf-a',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: Buffer.from(JSON.stringify({ field: 'title', value: '你好 Cure' })).toString('base64')
      };
      const p1 = await app.inject({
        method: 'POST',
        url: `/v1/vaults/${defaultVaultId}/push`,
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { deviceId: 'dev-1', ops: [op] }
      });
      expect(p1.statusCode).toBe(200);
      expect(p1.json()).toMatchObject({ acceptedCount: 1, duplicateCount: 0, latestSeq: 1 });

      const pDup = await app.inject({
        method: 'POST',
        url: `/v1/vaults/${defaultVaultId}/push`,
        headers: { authorization: `Bearer ${accessToken}` },
        payload: { deviceId: 'dev-1', ops: [op] }
      });
      expect(pDup.json()).toMatchObject({ acceptedCount: 0, duplicateCount: 1, latestSeq: 1 });

      // Pull from dev-2
      const pull = await app.inject({
        method: 'GET',
        url: `/v1/vaults/${defaultVaultId}/pull?sinceSeq=0`,
        headers: { authorization: `Bearer ${dev2Token}` }
      });
      expect(pull.statusCode).toBe(200);
      expect(pull.json().ops).toHaveLength(1);
      expect(pull.json().ops[0].seq).toBe(1);

      // Blob upload + HEAD + 206 Range download
      const blobId = 'a'.repeat(64);
      const put = await app.inject({
        method: 'PUT',
        url: `/v1/vaults/${defaultVaultId}/blobs/${blobId}`,
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/octet-stream',
          'x-cure-mime': 'text/plain'
        },
        payload: Buffer.from('0123456789abcdef')
      });
      expect(put.statusCode).toBe(200);
      const head = await app.inject({
        method: 'HEAD',
        url: `/v1/vaults/${defaultVaultId}/blobs/${blobId}`,
        headers: { authorization: `Bearer ${dev2Token}` }
      });
      expect(head.statusCode).toBe(200);
      const partial = await app.inject({
        method: 'GET',
        url: `/v1/vaults/${defaultVaultId}/blobs/${blobId}`,
        headers: { authorization: `Bearer ${dev2Token}`, range: 'bytes=4-9' }
      });
      expect(partial.statusCode).toBe(206);
      expect(partial.body).toBe('456789');
    } finally {
      await app.close();
    }
  });
});

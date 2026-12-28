import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { VaultStreamClient, diagnoseCureSyncServer, type VaultStreamSeqEvent } from '@cure/sync-protocol';
import { parseS3ConfigFromEnv, presignS3Url, type S3Config } from '../s3.ts';
import { createSyncServer, redactSensitiveUrl } from '../server.ts';
import { runServerHotBackup, runServerOrphanBlobGc } from '../serverOps.ts';

describe('@cure/sync-server end-to-end HTTP', { timeout: 25_000 }, () => {
  const tmpDirs: string[] = [];
  const openApps = new Set<{ close: () => Promise<unknown> }>();

  afterEach(async () => {
    for (const app of Array.from(openApps)) {
      openApps.delete(app);
      await app.close().catch(() => {});
    }
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    openApps.add(app);

    try {
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
      const healthBody = health.json();
      expect(healthBody.ok).toBe(true);
      expect(healthBody.s3Enabled).toBe(false);
      expect(typeof healthBody.version).toBe('string');
      expect(healthBody.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(healthBody.allowSignup).toBe(false);
      expect(healthBody.maxBlobBytes).toBe(1024 * 1024);
      expect(healthBody.wsPath).toBe('/v1/ws');

      // Verify diagnoseCureSyncServer end-to-end against real /health response
      const diag = await diagnoseCureSyncServer('http://127.0.0.1:8787', async (input) => {
        const u = new URL(String(input));
        const res = await app.inject({ method: 'GET', url: u.pathname });
        return new Response(res.body, {
          status: res.statusCode,
          headers: { 'Content-Type': 'application/json' }
        });
      });
      expect(diag.ok).toBe(true);
      expect(diag.serverVersion).toBe(healthBody.version);
      expect(diag.allowSignup).toBe(false);
      expect(diag.maxBlobBytes).toBe(1024 * 1024);
      expect(diag.wsPath).toBe('/v1/ws');
      expect(diag.humanMessage).toContain('已锁定新用户注册');
      expect(diag.humanMessage).toContain('单附件上限 1 MB');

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
      const dev2Refresh = login.json().refreshToken;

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

      // Device listing & revocation
      const devs = await app.inject({
        method: 'GET',
        url: '/v1/devices',
        headers: { authorization: `Bearer ${accessToken}` }
      });
      expect(devs.statusCode).toBe(200);
      expect(devs.json().devices).toHaveLength(2);

      const revoke = await app.inject({
        method: 'DELETE',
        url: '/v1/devices/dev-2',
        headers: { authorization: `Bearer ${accessToken}` }
      });
      expect(revoke.statusCode).toBe(200);

      // Revoked device's access token & refresh token are both rejected
      const dev2Pull = await app.inject({
        method: 'GET',
        url: `/v1/vaults/${defaultVaultId}/pull?sinceSeq=0`,
        headers: { authorization: `Bearer ${dev2Token}` }
      });
      expect(dev2Pull.statusCode).toBe(401);

      const dev2Ref = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        payload: { refreshToken: dev2Refresh }
      });
      expect(dev2Ref.statusCode).toBe(401);

      // Login a third device and revoke its family via POST /v1/auth/logout
      const login3 = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        payload: { username: 'alice', password: 'password1234', deviceId: 'dev-3', deviceName: 'Tablet' }
      });
      expect(login3.statusCode).toBe(200);
      const dev3Refresh = login3.json().refreshToken;
      const logout = await app.inject({
        method: 'POST',
        url: '/v1/auth/logout',
        payload: { refreshToken: dev3Refresh }
      });
      expect(logout.statusCode).toBe(200);
      const dev3RefAfter = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        payload: { refreshToken: dev3Refresh }
      });
      expect(dev3RefAfter.statusCode).toBe(401);
    } finally {
      openApps.delete(app);
      await app.close();
    }
  });

  it('parses S3 env config and presigns deterministic SigV4 URLs', () => {
    expect(parseS3ConfigFromEnv({})).toBeNull();
    expect(
      parseS3ConfigFromEnv({
        CURE_S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
        CURE_S3_BUCKET: 'my-bucket',
        CURE_S3_ACCESS_KEY_ID: 'test-access-key',
        CURE_S3_SECRET_ACCESS_KEY: '   '
      })
    ).toBeNull();

    const parsedDefaults = parseS3ConfigFromEnv({
      CURE_S3_ENDPOINT: ' https://acct.r2.cloudflarestorage.com ',
      CURE_S3_BUCKET: 'my-bucket',
      CURE_S3_ACCESS_KEY_ID: 'test-access-key',
      CURE_S3_SECRET_ACCESS_KEY: 'test-secret-key'
    });
    expect(parsedDefaults).toEqual({
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      bucket: 'my-bucket',
      region: 'auto',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
      forcePathStyle: true,
      keyPrefix: 'cure-blobs/'
    });

    const parsedCustom = parseS3ConfigFromEnv({
      CURE_S3_ENDPOINT: 'https://s3.us-east-1.amazonaws.com',
      CURE_S3_BUCKET: 'My-Bucket',
      CURE_S3_REGION: 'us-east-1',
      CURE_S3_ACCESS_KEY_ID: 'test-access-key',
      CURE_S3_SECRET_ACCESS_KEY: 'test-secret-key',
      CURE_S3_FORCE_PATH_STYLE: 'false',
      CURE_S3_KEY_PREFIX: '///cold/blobs/'
    });
    expect(parsedCustom).toMatchObject({
      region: 'us-east-1',
      forcePathStyle: false,
      keyPrefix: 'cold/blobs/'
    });

    const fixedNow = new Date('2026-06-15T12:30:45.000Z');
    const pathCfg: S3Config = parsedDefaults!;
    const signed1 = presignS3Url(pathCfg, {
      method: 'GET',
      key: 'cure-blobs/vault-1234/abcd',
      now: fixedNow
    });
    const signed2 = presignS3Url(pathCfg, {
      method: 'GET',
      key: 'cure-blobs/vault-1234/abcd',
      now: fixedNow
    });
    expect(signed1).toBe(signed2);

    const parsedUrl = new URL(signed1);
    expect(parsedUrl.origin).toBe('https://acct.r2.cloudflarestorage.com');
    expect(parsedUrl.pathname).toBe('/my-bucket/cure-blobs/vault-1234/abcd');
    expect(parsedUrl.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(parsedUrl.searchParams.get('X-Amz-Credential')).toBe(
      'test-access-key/20260615/auto/s3/aws4_request'
    );
    expect(parsedUrl.searchParams.get('X-Amz-Date')).toBe('20260615T123045Z');
    expect(parsedUrl.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(parsedUrl.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    const sig = parsedUrl.searchParams.get('X-Amz-Signature') ?? '';
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(sig).toBe('418860591918968a2d98f553fadfb2a929813ba51aba4a2d6674c0e129d90bf4');

    // Query keys prior to X-Amz-Signature are sorted and slashes encoded as %2F
    const rawQuery = signed1.slice(signed1.indexOf('?') + 1);
    const paramNames = rawQuery.split('&').map((pair) => pair.split('=')[0]);
    expect(paramNames).toEqual([
      'X-Amz-Algorithm',
      'X-Amz-Credential',
      'X-Amz-Date',
      'X-Amz-Expires',
      'X-Amz-SignedHeaders',
      'X-Amz-Signature'
    ]);
    expect(rawQuery).toContain('X-Amz-Credential=test-access-key%2F20260615%2Fauto%2Fs3%2Faws4_request');

    // Expires clamping (10..3600)
    const minExp = new URL(presignS3Url(pathCfg, { method: 'GET', key: 'k', expiresSec: 2, now: fixedNow }));
    const maxExp = new URL(presignS3Url(pathCfg, { method: 'GET', key: 'k', expiresSec: 99999, now: fixedNow }));
    expect(minExp.searchParams.get('X-Amz-Expires')).toBe('10');
    expect(maxExp.searchParams.get('X-Amz-Expires')).toBe('3600');

    // Virtual-hosted-style + endpoint trailing slash + lowercase bucket host
    const vhostCfg: S3Config = {
      ...parsedCustom!,
      endpoint: 'https://s3.us-east-1.amazonaws.com/'
    };
    const vhostSigned = presignS3Url(vhostCfg, {
      method: 'PUT',
      key: '/cold/blobs/vault-1234/abcd',
      now: fixedNow
    });
    const vhostUrl = new URL(vhostSigned);
    expect(vhostUrl.origin).toBe('https://my-bucket.s3.us-east-1.amazonaws.com');
    expect(vhostUrl.pathname).toBe('/cold/blobs/vault-1234/abcd');
    expect(vhostUrl.searchParams.get('X-Amz-Credential')).toBe(
      'test-access-key/20260615/us-east-1/s3/aws4_request'
    );
    expect(vhostUrl.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(vhostUrl.searchParams.get('X-Amz-Signature')).not.toBe(sig);

    // Non-default port preserved in path-style URL and RFC 3986 path encoding preserves '/'
    const minioCfg: S3Config = {
      ...pathCfg,
      endpoint: 'http://127.0.0.1:9000'
    };
    const specialSigned = presignS3Url(minioCfg, {
      method: 'HEAD',
      key: "dir/a b!c'd(e)f*g~h_i-j.k/file.bin",
      now: fixedNow
    });
    expect(specialSigned.startsWith('http://127.0.0.1:9000/my-bucket/dir/a%20b%21c%27d%28e%29f%2Ag~h_i-j.k/file.bin?')).toBe(
      true
    );
    expect(new URL(specialSigned).searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('redirects blob HEAD/PUT/GET to presigned S3 URLs while enforcing auth and blobId validation', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-sync-s3-test-'));
    tmpDirs.push(dataDir);
    const s3: S3Config = {
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      bucket: 'cure-cold-bucket',
      region: 'auto',
      accessKeyId: 'test-access-key',
      secretAccessKey: 'test-secret-key',
      forcePathStyle: true,
      keyPrefix: 'cure-blobs/'
    };
    const app = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      jwtSecret: 'test-secret-at-least-32-characters-long',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 1024 * 1024,
      s3
    });
    openApps.add(app);

    try {
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
      expect(health.json().s3Enabled).toBe(true);

      const reg = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { username: 'alice', password: 'password1234', deviceId: 'dev-1', deviceName: 'Win11' }
      });
      expect(reg.statusCode).toBe(200);
      const { accessToken, defaultVaultId } = reg.json() as { accessToken: string; defaultVaultId: string };

      const blobId = 'b'.repeat(64);
      const blobUrl = `/v1/vaults/${defaultVaultId}/blobs/${blobId}`;
      const invalidBlobUrl = `/v1/vaults/${defaultVaultId}/blobs/not-valid-hex`;

      // Unauthenticated requests are still rejected with 401
      for (const method of ['HEAD', 'PUT', 'GET'] as const) {
        const unauth = await app.inject({
          method,
          url: blobUrl,
          headers: method === 'PUT' ? { 'content-type': 'application/octet-stream' } : undefined,
          payload: method === 'PUT' ? Buffer.from('abc') : undefined
        });
        expect(unauth.statusCode).toBe(401);
      }

      // Invalid blobId is rejected with 400
      for (const method of ['HEAD', 'PUT', 'GET'] as const) {
        const invalid = await app.inject({
          method,
          url: invalidBlobUrl,
          headers: {
            authorization: `Bearer ${accessToken}`,
            ...(method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {})
          },
          payload: method === 'PUT' ? Buffer.from('abc') : undefined
        });
        expect(invalid.statusCode).toBe(400);
      }

      // Valid requests return 307 with distinct signed Location URLs and no-store caching
      const signatures = new Set<string>();
      for (const method of ['HEAD', 'PUT', 'GET'] as const) {
        const res = await app.inject({
          method,
          url: blobUrl,
          headers: {
            authorization: `Bearer ${accessToken}`,
            ...(method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {})
          },
          payload: method === 'PUT' ? Buffer.from('offloaded-blob-payload') : undefined
        });
        expect(res.statusCode).toBe(307);
        expect(res.headers['cache-control']).toBe('no-store');
        const location = String(res.headers.location ?? '');
        const parsed = new URL(location);
        expect(parsed.origin).toBe('https://acct.r2.cloudflarestorage.com');
        expect(parsed.pathname).toBe(`/cure-cold-bucket/cure-blobs/${defaultVaultId}/${blobId}`);
        expect(parsed.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
        expect(parsed.searchParams.get('X-Amz-Credential')).toMatch(
          /^test-access-key\/\d{8}\/auto\/s3\/aws4_request$/
        );
        expect(parsed.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
        const sig = parsed.searchParams.get('X-Amz-Signature') ?? '';
        expect(sig).toMatch(/^[0-9a-f]{64}$/);
        signatures.add(sig);
      }
      expect(signatures.size).toBe(3);

      // Nothing written to local blobs directory when S3 offloading is active
      expect(fs.readdirSync(path.join(dataDir, 'blobs'))).toEqual([]);
    } finally {
      openApps.delete(app);
      await app.close();
    }
  });

  it('isolates deviceId across different users and rejects empty Range bytes=- with 416', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-sync-multiuser-'));
    tmpDirs.push(dataDir);
    const app = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      jwtSecret: 'test-secret-key-at-least-32-chars-long-multiuser',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 1024 * 1024,
      s3: null
    });
    openApps.add(app);
    try {
      const regA = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { username: 'userA', password: 'password1234', deviceId: 'shared-pc', deviceName: 'PC' }
      });
      expect(regA.statusCode).toBe(200);
      const { accessToken: tokenA, defaultVaultId: vaultA } = regA.json();

      // User B registers using the exact same client deviceId — must NOT overwrite User A's device!
      const regB = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { username: 'userB', password: 'password1234', deviceId: 'shared-pc', deviceName: 'PC' }
      });
      expect(regB.statusCode).toBe(200);

      // User A's token remains valid and unaffected
      const pullA = await app.inject({
        method: 'GET',
        url: `/v1/vaults/${vaultA}/pull?sinceSeq=0`,
        headers: { authorization: `Bearer ${tokenA}` }
      });
      expect(pullA.statusCode).toBe(200);

      // Upload a blob and verify Range: bytes=- returns 416 instead of 206
      const blobId = 'b'.repeat(64);
      const putRes = await app.inject({
        method: 'PUT',
        url: `/v1/vaults/${vaultA}/blobs/${blobId}`,
        headers: {
          authorization: `Bearer ${tokenA}`,
          'content-type': 'application/octet-stream'
        },
        payload: Buffer.from('0123456789')
      });
      expect(putRes.statusCode).toBe(200);

      const badRange = await app.inject({
        method: 'GET',
        url: `/v1/vaults/${vaultA}/blobs/${blobId}`,
        headers: { authorization: `Bearer ${tokenA}`, range: 'bytes=-' }
      });
      expect(badRange.statusCode).toBe(416);
    } finally {
      openApps.delete(app);
      await app.close();
    }
  });

  it('verifies blob SHA-256 integrity on upload and accepts >16 MiB blobs within maxBlobBytes', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-sync-blob-integrity-'));
    tmpDirs.push(dataDir);
    const app = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      jwtSecret: 'test-secret-key-at-least-32-chars-long-blob-check',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 24 * 1024 * 1024,
      s3: null
    });
    openApps.add(app);
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { username: 'blobuser', password: 'password1234', deviceId: 'dev-blob', deviceName: 'PC' }
      });
      expect(reg.statusCode).toBe(200);
      const { accessToken, defaultVaultId } = reg.json();

      // 1. Corrupted payload rejected with 400 blob_hash_mismatch
      const goodBytes = Buffer.from('verified-pdf-bytes');
      const goodHash = crypto.createHash('sha256').update(goodBytes).digest('hex');
      const badPut = await app.inject({
        method: 'PUT',
        url: `/v1/vaults/${defaultVaultId}/blobs/${goodHash}`,
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/octet-stream',
          'x-cure-e2ee': '0',
          'x-cure-sha256': goodHash
        },
        payload: Buffer.from('corrupted-bytes')
      });
      expect(badPut.statusCode).toBe(400);
      expect(badPut.json().error).toBe('blob_hash_mismatch');

      // 2. Large >16 MiB blob accepted when route bodyLimit uses maxBlobBytes
      const bigPayload = Buffer.alloc(17 * 1024 * 1024, 0x42);
      const bigHash = crypto.createHash('sha256').update(bigPayload).digest('hex');
      const bigPut = await app.inject({
        method: 'PUT',
        url: `/v1/vaults/${defaultVaultId}/blobs/${bigHash}`,
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/octet-stream',
          'x-cure-e2ee': '0',
          'x-cure-sha256': bigHash
        },
        payload: bigPayload
      });
      expect(bigPut.statusCode).toBe(200);
      expect(bigPut.json().sha256).toBe(bigHash);
    } finally {
      openApps.delete(app);
      await app.close();
    }
  });

  it('streams sub-second live WebSocket /v1/ws seq wakeups and auto-recovers 4001 expired JWTs via VaultStreamClient', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-sync-ws-live-'));
    tmpDirs.push(dataDir);
    const app = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      jwtSecret: 'test-secret-key-at-least-32-chars-long-ws-stream',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 1024 * 1024
    });
    openApps.add(app);
    const listenUrl = await app.listen({ port: 0, host: '127.0.0.1' });

    const waitFor = async (pred: () => boolean, timeoutMs = 4_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for WebSocket condition');
        await new Promise<void>((r) => setTimeout(r, 20));
      }
    };

    let client: VaultStreamClient | null = null;
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { username: 'wsuser', password: 'password1234', deviceId: 'dev-ws-1', deviceName: 'Desktop' }
      });
      expect(reg.statusCode).toBe(200);
      const { accessToken: validToken, refreshToken, defaultVaultId } = reg.json() as {
        accessToken: string;
        refreshToken: string;
        defaultVaultId: string;
      };

      // Start client with an invalid/expired token first -> server closes with 4001 -> onAuthRefresh swaps token via /v1/auth/refresh
      let activeToken = 'stale.expired.jwt';
      let refreshTriggered = 0;
      const events: VaultStreamSeqEvent[] = [];

      client = new VaultStreamClient({
        serverUrl: listenUrl,
        vaultId: defaultVaultId,
        getAccessToken: () => activeToken,
        onSeqWakeup: (ev) => events.push(ev),
        onAuthRefresh: async () => {
          refreshTriggered += 1;
          const r = await app.inject({
            method: 'POST',
            url: '/v1/auth/refresh',
            payload: { refreshToken }
          });
          expect(r.statusCode).toBe(200);
          activeToken = (r.json() as { accessToken: string }).accessToken;
          return activeToken;
        },
        heartbeatIntervalMs: 1_000,
        baseBackoffMs: 100
      });

      client.start();
      await waitFor(() => client!.isConnected() && events.length >= 1);
      expect(refreshTriggered).toBe(1);
      expect(events[0]).toEqual({ vaultId: defaultVaultId, latestSeq: 0 });

      // Push a real sync op from another device/session -> connected WebSocket client receives instant latestSeq=1 wakeup!
      const pushRes = await app.inject({
        method: 'POST',
        url: `/v1/vaults/${defaultVaultId}/push`,
        headers: { authorization: `Bearer ${validToken}` },
        payload: {
          deviceId: 'dev-ws-1',
          ops: [
            {
              clientOpId: 'ws-live-op-0001',
              hlc: '0000000001000:0001:dev-ws-1',
              entityType: 'leaf',
              entityId: 'leaf-ws-1',
              kind: 'field',
              encryptionMode: 'none',
              keyId: null,
              nonce: null,
              payload: Buffer.from(JSON.stringify({ field: 'title', value: '实时唤醒卡片' })).toString('base64')
            }
          ]
        }
      });
      expect(pushRes.statusCode).toBe(200);

      await waitFor(() => events.some((e) => e.latestSeq === 1));
      expect(events[events.length - 1]).toEqual({ vaultId: defaultVaultId, latestSeq: 1 });
    } finally {
      client?.stop();
      openApps.delete(app);
      await app.close();
    }
  });

  it('redacts ?token= from Pino logs, enforces route-level login brute-force rate limits behind X-Forwarded-For, and rotates passwords via POST /v1/auth/password (v0.6.0)', async () => {
    expect(redactSensitiveUrl('/v1/ws?vaultId=v1&token=eyJhbGciOiJIUzI1NiJ9.secret&foo=1')).toBe(
      '/v1/ws?vaultId=v1&token=[REDACTED]&foo=1'
    );

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-sync-v060-sec-'));
    tmpDirs.push(dataDir);
    const logLines: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(Buffer.from(chunk).toString('utf8'));
        cb();
      }
    });

    const app = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      jwtSecret: 'test-secret-key-at-least-32-chars-long-v060-sec',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 1024 * 1024,
      trustProxy: true,
      authRateLimitMax: 3,
      logger: { stream: logStream }
    });
    openApps.add(app);

    try {
      // 1) Register user + login a second device
      const reg = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        headers: { 'x-forwarded-for': '198.51.100.10' },
        payload: { username: 'secuser', password: 'old-password-1234', deviceId: 'dev-sec-1', deviceName: 'PC' }
      });
      expect(reg.statusCode).toBe(200);
      const { accessToken, defaultVaultId } = reg.json() as {
        accessToken: string;
        defaultVaultId: string;
      };

      const dev2Login = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        headers: { 'x-forwarded-for': '198.51.100.11' },
        payload: { username: 'secuser', password: 'old-password-1234', deviceId: 'dev-sec-2', deviceName: 'Phone' }
      });
      expect(dev2Login.statusCode).toBe(200);
      const dev2Refresh = (dev2Login.json() as { refreshToken: string }).refreshToken;

      // 2) Query-authenticated blob request MUST NOT leak raw accessToken into Pino logs!
      const blobId = 'a'.repeat(64);
      const blobGet = await app.inject({
        method: 'GET',
        url: `/v1/vaults/${defaultVaultId}/blobs/${blobId}?token=${encodeURIComponent(accessToken)}`
      });
      expect(blobGet.statusCode).toBe(404);
      const fullLogOutput = logLines.join('');
      expect(fullLogOutput).toContain('token=[REDACTED]');
      expect(fullLogOutput).not.toContain(accessToken);

      // 3) Password rotation: wrong currentPassword -> 401; valid currentPassword -> rotates hash & revokes other sessions
      const wrongPw = await app.inject({
        method: 'POST',
        url: '/v1/auth/password',
        headers: { authorization: `Bearer ${accessToken}`, 'x-forwarded-for': '198.51.100.10' },
        payload: { currentPassword: 'wrong-password-999', newPassword: 'new-password-5678' }
      });
      expect(wrongPw.statusCode).toBe(401);
      expect(wrongPw.json().error).toBe('invalid_current_password');

      const rotated = await app.inject({
        method: 'POST',
        url: '/v1/auth/password',
        headers: { authorization: `Bearer ${accessToken}`, 'x-forwarded-for': '198.51.100.10' },
        payload: { currentPassword: 'old-password-1234', newPassword: 'new-password-5678' }
      });
      expect(rotated.statusCode).toBe(200);
      const rotatedJson = rotated.json() as { ok: boolean; accessToken: string; refreshToken: string };
      expect(rotatedJson.ok).toBe(true);
      expect(rotatedJson.accessToken.length).toBeGreaterThan(20);

      // dev-2's old refresh token is now revoked!
      const dev2RefreshAfter = await app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        payload: { refreshToken: dev2Refresh }
      });
      expect(dev2RefreshAfter.statusCode).toBe(401);

      // Old password fails login, new password succeeds from a fresh proxy IP
      const oldLogin = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        headers: { 'x-forwarded-for': '198.51.100.25' },
        payload: { username: 'secuser', password: 'old-password-1234', deviceId: 'dev-sec-2', deviceName: 'Phone' }
      });
      expect(oldLogin.statusCode).toBe(401);

      const newLogin = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        headers: { 'x-forwarded-for': '198.51.100.26' },
        payload: { username: 'secuser', password: 'new-password-5678', deviceId: 'dev-sec-2', deviceName: 'Phone' }
      });
      expect(newLogin.statusCode).toBe(200);

      // 4) Brute-force login attacks from attacker IP `203.0.113.99` hit 429 after `authRateLimitMax` (3) attempts,
      // while legitimate IP `198.51.100.77` remains unaffected (`trustProxy: true` verified)!
      for (let i = 0; i < 3; i++) {
        const attempt = await app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          headers: { 'x-forwarded-for': '203.0.113.99' },
          payload: { username: 'secuser', password: `guess-password-${i}`, deviceId: 'attacker', deviceName: 'Bot' }
        });
        expect(attempt.statusCode).toBe(401);
      }
      const throttled = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        headers: { 'x-forwarded-for': '203.0.113.99' },
        payload: { username: 'secuser', password: 'new-password-5678', deviceId: 'attacker', deviceName: 'Bot' }
      });
      expect(throttled.statusCode).toBe(429);

      const legitOtherIp = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        headers: { 'x-forwarded-for': '198.51.100.77' },
        payload: { username: 'secuser', password: 'new-password-5678', deviceId: 'dev-sec-3', deviceName: 'Tablet' }
      });
      expect(legitOtherIp.statusCode).toBe(200);
    } finally {
      openApps.delete(app);
      await app.close();
    }
  });

  it('serves authenticated GET /v1/vaults/:vaultId/stats, exports hot VACUUM INTO backups, and safely GCs orphan plaintext/temp blobs while protecting E2EE blobs (v0.7.0)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-sync-ops-'));
    tmpDirs.push(dataDir);
    const app = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      jwtSecret: 'test-secret-at-least-32-characters-long',
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 1024 * 1024,
      logger: false
    });
    openApps.add(app);

    let plainVaultId = '';
    let e2eeVaultId = '';
    let livePlainBlobId = '';
    let orphanPlainBlobId = '';
    let e2eeOpaqueBlobId = '';

    try {
      // User 1: Plaintext vault with 1 referenced blob + 1 unreferenced orphan blob
      const reg1 = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { username: 'plainops', password: 'password-1234', deviceId: 'dev-p1', deviceName: 'PC' }
      });
      expect(reg1.statusCode).toBe(200);
      const u1 = reg1.json() as { accessToken: string; defaultVaultId: string };
      plainVaultId = u1.defaultVaultId;

      const liveBytes = Buffer.from('live-referenced-pdf-bytes');
      livePlainBlobId = crypto.createHash('sha256').update(liveBytes).digest('hex');
      const orphanBytes = Buffer.from('unreferenced-orphan-pdf-bytes');
      orphanPlainBlobId = crypto.createHash('sha256').update(orphanBytes).digest('hex');

      for (const [bid, buf] of [
        [livePlainBlobId, liveBytes],
        [orphanPlainBlobId, orphanBytes]
      ] as const) {
        const putRes = await app.inject({
          method: 'PUT',
          url: `/v1/vaults/${plainVaultId}/blobs/${bid}`,
          headers: {
            authorization: `Bearer ${u1.accessToken}`,
            'content-type': 'application/octet-stream',
            'x-cure-e2ee': '0',
            'x-cure-sha256': bid
          },
          payload: buf
        });
        expect(putRes.statusCode).toBe(200);
      }

      const pushPlain = await app.inject({
        method: 'POST',
        url: `/v1/vaults/${plainVaultId}/push`,
        headers: { authorization: `Bearer ${u1.accessToken}` },
        payload: {
          deviceId: 'dev-p1',
          ops: [
            {
              clientOpId: 'op-ref-blob-1',
              hlc: '0000000001000:0001:dev-p1',
              entityType: 'source',
              entityId: 'src-1',
              kind: 'field',
              encryptionMode: 'none',
              keyId: null,
              nonce: null,
              payload: Buffer.from(JSON.stringify({ field: 'blobId', value: livePlainBlobId }), 'utf8').toString('base64')
            }
          ]
        }
      });
      expect(pushPlain.statusCode).toBe(200);

      // User 2: E2EE vault whose opaque HMAC blobId never appears in encrypted op payload — MUST BE PROTECTED!
      const reg2 = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { username: 'e2eeops', password: 'password-1234', deviceId: 'dev-e1', deviceName: 'Mac' }
      });
      const u2 = reg2.json() as { accessToken: string; defaultVaultId: string };
      e2eeVaultId = u2.defaultVaultId;
      e2eeOpaqueBlobId = 'e'.repeat(64);
      const e2eeBlobBytes = Buffer.from('encrypted-ciphertext-attachment');
      const e2eeBlobSha = crypto.createHash('sha256').update(e2eeBlobBytes).digest('hex');

      const putE2ee = await app.inject({
        method: 'PUT',
        url: `/v1/vaults/${e2eeVaultId}/blobs/${e2eeOpaqueBlobId}`,
        headers: {
          authorization: `Bearer ${u2.accessToken}`,
          'content-type': 'application/octet-stream',
          'x-cure-e2ee': '1',
          'x-cure-sha256': e2eeBlobSha
        },
        payload: e2eeBlobBytes
      });
      expect(putE2ee.statusCode).toBe(200);

      await app.inject({
        method: 'POST',
        url: `/v1/vaults/${e2eeVaultId}/push`,
        headers: { authorization: `Bearer ${u2.accessToken}` },
        payload: {
          deviceId: 'dev-e1',
          ops: [
            {
              clientOpId: 'op-e2ee-opaque-1',
              hlc: '0000000002000:0001:dev-e1',
              entityType: 'leaf',
              entityId: 'leaf-e1',
              kind: 'field',
              encryptionMode: 'e2ee',
              keyId: '1122334455667788',
              nonce: Buffer.alloc(12, 7).toString('base64'),
              payload: Buffer.from('opaque-aes-gcm-ciphertext').toString('base64')
            }
          ]
        }
      });

      // Verify GET /v1/vaults/:vaultId/stats auth, ownership isolation, and exact metrics
      const unauthStats = await app.inject({ method: 'GET', url: `/v1/vaults/${plainVaultId}/stats` });
      expect(unauthStats.statusCode).toBe(401);

      const crossOwnerStats = await app.inject({
        method: 'GET',
        url: `/v1/vaults/${e2eeVaultId}/stats`,
        headers: { authorization: `Bearer ${u1.accessToken}` }
      });
      expect(crossOwnerStats.statusCode).toBe(404);

      const stats1 = await app.inject({
        method: 'GET',
        url: `/v1/vaults/${plainVaultId}/stats`,
        headers: { authorization: `Bearer ${u1.accessToken}` }
      });
      expect(stats1.statusCode).toBe(200);
      expect(stats1.json()).toEqual({
        vaultId: plainVaultId,
        opCount: 1,
        latestSeq: 1,
        minRetainedSeq: 0,
        blobCount: 2,
        totalBlobBytes: liveBytes.byteLength + orphanBytes.byteLength
      });
    } finally {
      openApps.delete(app);
      await app.close();
    }

    // Add a leftover crashed `.tmp` upload file in blobsDir
    const staleTmp = path.join(dataDir, 'blobs', `${plainVaultId}_deadbeef.tmp`);
    fs.writeFileSync(staleTmp, 'partial-upload');

    // Hot backup (`VACUUM INTO` + quick_check)
    const backupOutPath = path.join(dataDir, 'backups', 'sync-hot-backup.db');
    const hotBackup = runServerHotBackup({ dataDir, outDbPath: backupOutPath });
    expect(hotBackup.ok).toBe(true);
    expect(hotBackup.users).toBe(2);
    expect(hotBackup.vaults).toBe(2);
    expect(hotBackup.ops).toBe(2);
    expect(hotBackup.blobs).toBe(3);
    expect(() => runServerHotBackup({ dataDir, outDbPath: path.join(dataDir, 'sync.db') })).toThrow();

    // Server orphan blob GC: dry-run -> apply (gracePeriodMs: 0, future nowMs)
    const futureNow = Date.now() + 10_000;
    const preview = runServerOrphanBlobGc({ dataDir, apply: false, gracePeriodMs: 0, nowMs: futureNow });
    expect(preview.dryRun).toBe(true);
    expect(preview.protectedE2eeBlobs).toBe(1);
    expect(preview.orphanCount).toBe(2); // 1 unreferenced plaintext blob + 1 stale .tmp file!
    expect(preview.deletedCount).toBe(0);

    const applied = runServerOrphanBlobGc({ dataDir, apply: true, gracePeriodMs: 0, nowMs: futureNow });
    expect(applied.dryRun).toBe(false);
    expect(applied.protectedE2eeBlobs).toBe(1);
    expect(applied.deletedCount).toBe(2);
    expect(fs.existsSync(staleTmp)).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'blobs', `${plainVaultId}_${orphanPlainBlobId}`))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'blobs', `${plainVaultId}_${livePlainBlobId}`))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'blobs', `${e2eeVaultId}_${e2eeOpaqueBlobId}`))).toBe(true);
  });
});

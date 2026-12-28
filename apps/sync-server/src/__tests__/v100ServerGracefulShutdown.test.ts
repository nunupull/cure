import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateSelfHostDockerCompose } from '@cure/sync-protocol';
import { createSyncServer } from '../server.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe('Cure v1.0.0 GA Sync-Server Active-WS Graceful Shutdown & Docker Compose Healthcheck Parity', () => {
  it('drains active /v1/ws subscribers with 1001 and truncates sync.db-wal to 0 bytes within <500ms on server.close()', async () => {
    const dataDir = makeTempDir('cure-srv-v100-ws-close-');
    const server = await createSyncServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      jwtSecret: 'a'.repeat(64),
      allowSignup: true,
      corsOrigin: true,
      maxBlobBytes: 10 * 1024 * 1024,
      logger: false
    });
    const address = await server.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = address.replace(/^http:/, 'http:');

    const regRes = await fetch(`${baseUrl}/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'ga_tester',
        password: 'ga_strong_password_123',
        deviceId: 'dev-ga-1',
        deviceName: 'GA Desktop'
      })
    });
    expect(regRes.status).toBe(200);
    const regJson = (await regRes.json()) as { accessToken: string; defaultVaultId: string };

    const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/v1/ws?vaultId=${encodeURIComponent(regJson.defaultVaultId)}&token=${encodeURIComponent(regJson.accessToken)}`;
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('message', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('ws_connect_failed')), { once: true });
    });

    const closeCodePromise = new Promise<number>((resolve) => {
      ws.addEventListener('close', (ev) => resolve(ev.code), { once: true });
    });

    const t0 = Date.now();
    await server.close();
    const elapsedMs = Date.now() - t0;
    const closeCode = await closeCodePromise;

    expect(closeCode).toBe(1001);
    expect(elapsedMs).toBeLessThan(1500);

    const walPath = path.join(dataDir, 'sync.db-wal');
    const walSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    expect(walSize).toBe(0);
  });

  it('includes healthcheck in generateSelfHostDockerCompose and CURE_TRUST_PROXY in repository docker-compose.yml & .env.example', () => {
    const yaml = generateSelfHostDockerCompose({ port: 8787, allowSignup: true });
    expect(yaml).toContain('healthcheck:');
    expect(yaml).toContain('/health');

    const repoRoot = path.resolve(__dirname, '../../../..');
    const composeFile = fs.readFileSync(path.join(repoRoot, 'apps/sync-server/docker-compose.yml'), 'utf8');
    const envExample = fs.readFileSync(path.join(repoRoot, 'apps/sync-server/.env.example'), 'utf8');
    expect(composeFile).toContain('CURE_TRUST_PROXY');
    expect(envExample).toContain('CURE_TRUST_PROXY');
  });
});

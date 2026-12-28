import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseS3ConfigFromEnv } from './s3.ts';
import { createSyncServer } from './server.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mobileDistDir =
  [
    process.env.CURE_MOBILE_DIST_DIR,
    path.resolve(__dirname, '../mobile-dist'),
    path.resolve(__dirname, '../../mobile/dist')
  ].find((d): d is string => Boolean(d && fs.existsSync(path.join(d, 'index.html')))) ?? null;

const port = Number.parseInt(process.env.PORT ?? '8787', 10);
const host = process.env.HOST ?? '0.0.0.0';
const dataDir = path.resolve(process.env.CURE_DATA_DIR ?? './data');
const jwtSecret = process.env.CURE_JWT_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.CURE_JWT_SECRET) {
  console.warn(
    '[cure-sync-server] WARNING: CURE_JWT_SECRET is not set; using an ephemeral random secret (sessions reset on restart).'
  );
}
const allowSignup = process.env.CURE_ALLOW_SIGNUP !== 'false';
const corsOrigin = process.env.CURE_CORS_ORIGIN ? process.env.CURE_CORS_ORIGIN : true;
const maxBlobBytes = Number.parseInt(process.env.CURE_MAX_BLOB_BYTES ?? String(256 * 1024 * 1024), 10);
const rawTrustProxy = (process.env.CURE_TRUST_PROXY ?? '').trim();
const trustProxy: boolean | string =
  rawTrustProxy === '1' || rawTrustProxy.toLowerCase() === 'true'
    ? true
    : rawTrustProxy === '' || rawTrustProxy === '0' || rawTrustProxy.toLowerCase() === 'false'
      ? false
      : rawTrustProxy;
const s3 = parseS3ConfigFromEnv(process.env);

const server = await createSyncServer({
  port,
  host,
  dataDir,
  jwtSecret,
  allowSignup,
  corsOrigin,
  maxBlobBytes,
  trustProxy,
  s3,
  mobileDistDir
});

await server.listen({ port, host });

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void server.close().finally(() => process.exit(0));
  });
}

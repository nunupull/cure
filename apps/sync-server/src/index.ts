import crypto from 'node:crypto';
import path from 'node:path';
import { createSyncServer } from './server.ts';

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

const server = await createSyncServer({
  port,
  host,
  dataDir,
  jwtSecret,
  allowSignup,
  corsOrigin,
  maxBlobBytes
});

await server.listen({ port, host });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void server.close().finally(() => process.exit(0));
  });
}

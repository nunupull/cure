import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import {
  AuthChangePasswordRequestSchema,
  AuthLoginRequestSchema,
  PushRequestSchema
} from '@cure/sync-protocol';
import { hashPassword, openServerDb, safeBlobPath, sha256Hex, verifyPassword } from './db.ts';
import { presignS3Url, type S3Config } from './s3.ts';
import {
  SERVER_MAX_FUTURE_HLC_DRIFT_MS,
  commitVerifiedServerBlobFile,
  getVaultServerStats,
  rotateRefreshTokenAtomically,
  validatePushBatchClockSkew
} from './serverOps.ts';

export function redactSensitiveUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  return rawUrl.replace(/([?&]token=)[^&\s#]+/gi, '$1[REDACTED]');
}

interface WsLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface ServerConfig {
  port: number;
  host: string;
  dataDir: string;
  jwtSecret: string;
  allowSignup: boolean;
  corsOrigin: string | boolean;
  maxBlobBytes: number;
  version?: string;
  s3?: S3Config | null;
  mobileDistDir?: string | null;
  trustProxy?: boolean | string | string[];
  authRateLimitMax?: number;
  logger?: boolean | { stream?: NodeJS.WritableStream };
}

function readSyncServerPackageVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof raw.version === 'string' && raw.version.trim()) {
      return raw.version.trim();
    }
  } catch {
    // fallback when running outside package layout
  }
  return '0.3.0';
}
const DEFAULT_SERVER_VERSION = readSyncServerPackageVersion();

const MOBILE_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon'
};

interface JwtClaims {
  sub: string;
  username: string;
  did: string;
}

const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const STALE_TOKEN_RETENTION_MS = 24 * 60 * 60 * 1000;

export async function createSyncServer(cfg: ServerConfig) {
  const { db, blobsDir, transaction, checkpointAndClose } = openServerDb(cfg.dataDir);
  const secretKey = new TextEncoder().encode(cfg.jwtSecret);
  const pinoSerializers = {
    req(request: FastifyRequest) {
      return {
        method: request.method,
        url: redactSensitiveUrl(request.url ?? ''),
        host: request.headers.host,
        remoteAddress: request.ip,
        remotePort: request.socket?.remotePort
      };
    }
  };
  const loggerOpt =
    cfg.logger === false
      ? false
      : typeof cfg.logger === 'object' && cfg.logger?.stream
        ? { stream: cfg.logger.stream, serializers: pinoSerializers }
        : { serializers: pinoSerializers };

  const app = Fastify({
    logger: loggerOpt,
    trustProxy: cfg.trustProxy ?? false,
    bodyLimit: 16 * 1024 * 1024 // 16 MiB per push batch
  });

  app.addHook('onClose', async () => { checkpointAndClose(); });

  // Live WS wakeup subscribers per vaultId (declared before @fastify/websocket so preClose sends 1001 first)
  interface SubscriberEntry {
    socket: WsLike;
    userId: string;
    deviceId: string;
  }
  const subscribers = new Map<string, Set<SubscriberEntry>>();
  app.addHook('preClose', async () => {
    for (const set of subscribers.values()) {
      for (const entry of set) { try { entry.socket.close(1001, 'server_shutting_down'); } catch {} }
      set.clear();
    }
    subscribers.clear();
  });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    origin: cfg.corsOrigin,
    methods: ['GET', 'POST', 'PUT', 'HEAD', 'DELETE', 'OPTIONS'],
    exposedHeaders: ['Content-Range', 'Content-Length']
  });
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  await app.register(websocket);

  const authRouteRateLimit = {
    config: { rateLimit: { max: Math.max(1, cfg.authRateLimitMax ?? 8), timeWindow: '1 minute' } }
  };

  const pruneStaleRefreshTokens = (now = Date.now()): void => {
    const cutoff = now - STALE_TOKEN_RETENTION_MS;
    db.prepare(
      `DELETE FROM refresh_tokens WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?) OR (consumed_at IS NOT NULL AND consumed_at <= ?)`
    ).run(now, cutoff, cutoff);
  };
  pruneStaleRefreshTokens();

  // Raw binary body parser for CAS blob uploads
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => {
    done(null, payload);
  });

  const broadcastSeq = (vaultId: string, latestSeq: number): void => {
    const set = subscribers.get(vaultId);
    if (!set || set.size === 0) return;
    const msg = JSON.stringify({ type: 'seq', vaultId, latestSeq });
    for (const entry of set) {
      if (entry.socket.readyState === 1) entry.socket.send(msg);
    }
  };
  const closeDeviceSockets = (userId: string, deviceId: string): void => {
    for (const [vaultId, set] of subscribers) {
      for (const entry of [...set]) {
        if (entry.userId === userId && entry.deviceId === deviceId) {
          set.delete(entry);
          try {
            entry.socket.close(4001, 'device_revoked');
          } catch {
            // ignore already closed socket
          }
        }
      }
      if (set.size === 0) subscribers.delete(vaultId);
    }
  };

  async function issueTokens(userId: string, username: string, deviceId: string, familyId?: string) {
    const accessToken = await new SignJWT({ username, did: deviceId })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TTL_SEC}s`)
      .sign(secretKey);

    const refreshToken = crypto.randomBytes(40).toString('base64url');
    const now = Date.now();
    db.prepare(
      `INSERT INTO refresh_tokens(token_hash, family_id, user_id, device_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      sha256Hex(refreshToken),
      familyId ?? crypto.randomUUID(),
      userId,
      deviceId,
      now + REFRESH_TTL_MS,
      now
    );

    return { accessToken, refreshToken, expiresInSec: ACCESS_TTL_SEC };
  }

  async function requireAuth(req: FastifyRequest, allowQueryToken = false): Promise<JwtClaims | null> {
    const header = req.headers.authorization;
    const q = (req.query as { token?: string } | undefined)?.token;
    const token = header?.startsWith('Bearer ')
      ? header.slice(7).trim()
      : allowQueryToken && typeof q === 'string'
        ? q.trim()
        : '';
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, secretKey);
      if (typeof payload.sub !== 'string' || typeof payload.username !== 'string' || typeof payload.did !== 'string') {
        return null;
      }
      const dev = db
        .prepare('SELECT revoked_at FROM devices WHERE id = ? AND user_id = ?')
        .get(payload.did, payload.sub) as { revoked_at: number | null } | undefined;
      if (!dev || dev.revoked_at !== null) return null;
      return { sub: payload.sub, username: payload.username, did: payload.did };
    } catch {
      return null;
    }
  }

  function ensureVaultAccess(userId: string, vaultId: string): { id: string; min_retained_seq: number } | null {
    const row = db
      .prepare('SELECT id, min_retained_seq FROM vaults WHERE id = ? AND owner_user_id = ?')
      .get(vaultId, userId) as { id: string; min_retained_seq: number } | undefined;
    return row ?? null;
  }

  const serverVersion = cfg.version?.trim() || DEFAULT_SERVER_VERSION;

  app.get('/health', async () => ({
    ok: true,
    service: 'cure-sync-server',
    version: serverVersion,
    s3Enabled: Boolean(cfg.s3),
    allowSignup: Boolean(cfg.allowSignup),
    maxBlobBytes: cfg.maxBlobBytes,
    wsPath: '/v1/ws',
    time: Date.now()
  }));

  app.post('/v1/auth/register', authRouteRateLimit, async (req, reply) => {
    const userCount = (db.prepare('SELECT COUNT(*) AS cnt FROM users').get() as { cnt: number }).cnt;
    if (!cfg.allowSignup && userCount > 0) {
      return reply.code(403).send({ error: 'signup_disabled' });
    }
    const parsed = AuthLoginRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });

    const { username, password, deviceId, deviceName } = parsed.data;
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    if (existing) return reply.code(409).send({ error: 'username_taken' });

    const userId = crypto.randomUUID();
    const vaultId = crypto.randomUUID();
    const { salt, hash } = hashPassword(password);
    const now = Date.now();

    transaction(() => {
      db.prepare(
        'INSERT INTO users(id, username, password_salt, password_hash, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(userId, username, salt, hash, now);
      db.prepare(
        `INSERT INTO vaults(id, owner_user_id, encryption_mode, min_retained_seq, created_at)
         VALUES (?, ?, 'none', 0, ?)`
      ).run(vaultId, userId, now);
      db.prepare(
        `INSERT INTO devices(id, user_id, name, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(user_id, id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at, revoked_at = NULL`
      ).run(deviceId, userId, deviceName, now);
    });

    const tokens = await issueTokens(userId, username, deviceId);
    return { ...tokens, user: { id: userId, username }, defaultVaultId: vaultId };
  });

  app.post('/v1/auth/login', authRouteRateLimit, async (req, reply) => {
    pruneStaleRefreshTokens();
    const parsed = AuthLoginRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const { username, password, deviceId, deviceName } = parsed.data;
    const user = db
      .prepare('SELECT id, username, password_salt, password_hash FROM users WHERE username = ?')
      .get(username) as
      | { id: string; username: string; password_salt: string; password_hash: string }
      | undefined;
    if (!user || !verifyPassword(password, user.password_salt, user.password_hash)) {
      return reply.code(401).send({ error: 'invalid_credentials' });
    }
    const now = Date.now();
    db.prepare(
      `INSERT INTO devices(id, user_id, name, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT(user_id, id) DO UPDATE SET name = excluded.name, last_seen_at = excluded.last_seen_at, revoked_at = NULL`
    ).run(deviceId, user.id, deviceName, now);

    const vault = db
      .prepare('SELECT id FROM vaults WHERE owner_user_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(user.id) as { id: string };
    const tokens = await issueTokens(user.id, user.username, deviceId);
    return { ...tokens, user: { id: user.id, username: user.username }, defaultVaultId: vault.id };
  });

  app.post('/v1/auth/refresh', async (req, reply) => {
    pruneStaleRefreshTokens();
    const parsed = z
      .object({
        refreshToken: z.string().min(16),
        attemptId: z.string().min(8).max(128).optional()
      })
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });

    const headerAttempt =
      typeof req.headers['x-cure-refresh-attempt'] === 'string'
        ? req.headers['x-cure-refresh-attempt'].trim()
        : undefined;
    const nextRefreshToken = crypto.randomBytes(40).toString('base64url');
    const outcome = rotateRefreshTokenAtomically(db, transaction, {
      refreshTokenHash: sha256Hex(parsed.data.refreshToken),
      nextRefreshTokenHash: sha256Hex(nextRefreshToken),
      attemptId: parsed.data.attemptId ?? headerAttempt
    });
    if (!outcome.ok) {
      return reply.code(401).send({ error: outcome.error });
    }
    const accessToken = await new SignJWT({ username: outcome.user.username, did: outcome.deviceId })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(outcome.user.id)
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TTL_SEC}s`)
      .sign(secretKey);
    return {
      accessToken,
      refreshToken: nextRefreshToken,
      expiresInSec: ACCESS_TTL_SEC,
      user: outcome.user,
      defaultVaultId: outcome.defaultVaultId
    };
  });

  app.post('/v1/auth/logout', async (req, reply) => {
    const parsed = z.object({ refreshToken: z.string().min(16) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const hash = sha256Hex(parsed.data.refreshToken);
    const row = db
      .prepare('SELECT family_id FROM refresh_tokens WHERE token_hash = ?')
      .get(hash) as { family_id: string } | undefined;
    if (row) {
      db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').run(
        Date.now(),
        row.family_id
      );
    }
    return { ok: true };
  });

  app.post('/v1/auth/password', authRouteRateLimit, async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = AuthChangePasswordRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });

    const { currentPassword, newPassword } = parsed.data;
    const user = db
      .prepare('SELECT id, username, password_salt, password_hash FROM users WHERE id = ?')
      .get(auth.sub) as
      | { id: string; username: string; password_salt: string; password_hash: string }
      | undefined;
    if (!user || !verifyPassword(currentPassword, user.password_salt, user.password_hash)) {
      return reply.code(401).send({ error: 'invalid_current_password' });
    }

    const { salt, hash } = hashPassword(newPassword);
    const now = Date.now();
    transaction(() => {
      db.prepare('UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?').run(salt, hash, user.id);
      db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(
        now,
        user.id
      );
    });

    for (const [vaultId, set] of subscribers) {
      for (const entry of [...set]) {
        if (entry.userId === user.id && entry.deviceId !== auth.did) {
          set.delete(entry);
          try {
            entry.socket.close(4001, 'password_changed');
          } catch {
            // ignore closed socket
          }
        }
      }
      if (set.size === 0) subscribers.delete(vaultId);
    }

    const vault = db
      .prepare('SELECT id FROM vaults WHERE owner_user_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(user.id) as { id: string };
    const tokens = await issueTokens(user.id, user.username, auth.did);
    return { ok: true, ...tokens, user: { id: user.id, username: user.username }, defaultVaultId: vault.id };
  });

  app.get('/v1/devices', async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const rows = db
      .prepare('SELECT id, name, last_seen_at, revoked_at FROM devices WHERE user_id = ? ORDER BY last_seen_at DESC')
      .all(auth.sub);
    return { devices: rows };
  });

  app.delete('/v1/devices/:deviceId', async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const { deviceId } = req.params as { deviceId: string };
    const existing = db
      .prepare('SELECT id FROM devices WHERE id = ? AND user_id = ?')
      .get(deviceId, auth.sub);
    if (!existing) return reply.code(404).send({ error: 'device_not_found' });
    const now = Date.now();
    transaction(() => {
      db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND user_id = ?').run(now, deviceId, auth.sub);
      db.prepare(
        'UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND device_id = ? AND revoked_at IS NULL'
      ).run(now, auth.sub, deviceId);
    });
    closeDeviceSockets(auth.sub, deviceId);
    return { ok: true, deviceId };
  });

  app.post('/v1/vaults/:vaultId/push', async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const { vaultId } = req.params as { vaultId: string };
    const vault = ensureVaultAccess(auth.sub, vaultId);
    if (!vault) return reply.code(404).send({ error: 'vault_not_found' });

    const parsed = PushRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_payload' });

    const now = Date.now();
    const skewCheck = validatePushBatchClockSkew(parsed.data.ops, now, SERVER_MAX_FUTURE_HLC_DRIFT_MS);
    if (!skewCheck.ok) {
      return reply.code(422).send({
        error: 'clock_skew_exceeded',
        message: '设备系统时间超前服务器超过 5 分钟，请校准系统时钟后重试',
        serverTime: now,
        maxAllowedDriftMs: SERVER_MAX_FUTURE_HLC_DRIFT_MS,
        clientOpId: skewCheck.clientOpId,
        opHlc: skewCheck.opHlc
      });
    }
    let acceptedCount = 0;
    let duplicateCount = 0;

    const insertOp = db.prepare(
      `INSERT OR IGNORE INTO ops(vault_id, client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, key_id, nonce, payload, server_time)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    transaction(() => {
      for (const op of parsed.data.ops) {
        const res = insertOp.run(
          vaultId,
          op.clientOpId,
          op.hlc,
          op.entityType,
          op.entityId,
          op.kind,
          op.encryptionMode,
          op.keyId,
          op.nonce,
          op.payload,
          now
        );
        if (Number(res.changes) > 0) acceptedCount += 1;
        else duplicateCount += 1;
      }
      db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ? AND user_id = ?').run(
        now,
        parsed.data.deviceId,
        auth.sub
      );
    });

    const latestSeq =
      (db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM ops WHERE vault_id = ?').get(vaultId) as { s: number }).s;

    if (acceptedCount > 0) {
      broadcastSeq(vaultId, latestSeq);
    }

    return { acceptedCount, duplicateCount, latestSeq, rejected: [] };
  });

  app.get('/v1/vaults/:vaultId/pull', async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const { vaultId } = req.params as { vaultId: string };
    const vault = ensureVaultAccess(auth.sub, vaultId);
    if (!vault) return reply.code(404).send({ error: 'vault_not_found' });

    const q = req.query as { sinceSeq?: string; limit?: string };
    const sinceSeq = Math.max(0, Number.parseInt(q.sinceSeq ?? '0', 10) || 0);
    const limit = Math.max(1, Math.min(1000, Number.parseInt(q.limit ?? '400', 10) || 400));

    const rows = db
      .prepare(
        `SELECT seq, client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, key_id, nonce, payload, server_time
           FROM ops
          WHERE vault_id = ? AND seq > ?
          ORDER BY seq ASC
          LIMIT ?`
      )
      .all(vaultId, sinceSeq, limit + 1) as Array<Record<string, unknown>>;

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const latestSeq =
      (db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM ops WHERE vault_id = ?').get(vaultId) as { s: number }).s;

    return {
      ops: slice.map((r) => ({
        seq: Number(r.seq),
        clientOpId: String(r.client_op_id),
        hlc: String(r.hlc),
        entityType: String(r.entity_type),
        entityId: String(r.entity_id),
        kind: String(r.kind),
        encryptionMode: String(r.encryption_mode),
        keyId: r.key_id ? String(r.key_id) : null,
        nonce: r.nonce ? String(r.nonce) : null,
        payload: String(r.payload),
        serverTime: Number(r.server_time)
      })),
      latestSeq,
      hasMore,
      minRetainedSeq: vault.min_retained_seq
    };
  });

  app.get('/v1/vaults/:vaultId/stats', async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const { vaultId } = req.params as { vaultId: string };
    const vault = ensureVaultAccess(auth.sub, vaultId);
    if (!vault) return reply.code(404).send({ error: 'vault_not_found' });
    return getVaultServerStats(db, vaultId, vault.min_retained_seq);
  });

  // Content-addressed blob endpoints (HEAD / PUT / GET with RFC 7233 206 Range)
  app.head('/v1/vaults/:vaultId/blobs/:blobId', async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send();
    const { vaultId, blobId } = req.params as { vaultId: string; blobId: string };
    if (!ensureVaultAccess(auth.sub, vaultId)) return reply.code(404).send();
    const filePath = safeBlobPath(blobsDir, vaultId, blobId);
    if (cfg.s3) {
      if (!filePath) return reply.code(400).send();
      const location = presignS3Url(cfg.s3, { method: 'HEAD', key: `${cfg.s3.keyPrefix}${vaultId}/${blobId}` });
      return reply.code(307).header('Location', location).header('Cache-Control', 'no-store').send();
    }
    if (!filePath || !fs.existsSync(filePath)) return reply.code(404).send();
    const stat = fs.statSync(filePath);
    return reply.header('Content-Length', String(stat.size)).header('Accept-Ranges', 'bytes').code(200).send();
  });

  app.put(
    '/v1/vaults/:vaultId/blobs/:blobId',
    { bodyLimit: cfg.maxBlobBytes },
    async (req, reply) => {
      const auth = await requireAuth(req);
      if (!auth) return reply.code(401).send({ error: 'unauthorized' });
      const { vaultId, blobId } = req.params as { vaultId: string; blobId: string };
      if (!ensureVaultAccess(auth.sub, vaultId)) return reply.code(404).send({ error: 'vault_not_found' });
      const filePath = safeBlobPath(blobsDir, vaultId, blobId);
      if (!filePath) return reply.code(400).send({ error: 'invalid_blob_id' });
      if (cfg.s3) {
        const location = presignS3Url(cfg.s3, { method: 'PUT', key: `${cfg.s3.keyPrefix}${vaultId}/${blobId}` });
        return reply.code(307).header('Location', location).header('Cache-Control', 'no-store').send();
      }

      const explicitSha = typeof req.headers['x-cure-sha256'] === 'string'
        ? req.headers['x-cure-sha256'].trim().toLowerCase()
        : '';
      const explicitPlaintextCas = req.headers['x-cure-e2ee'] === '0';
      const expectedHash = /^[0-9a-f]{64}$/.test(explicitSha)
        ? explicitSha
        : explicitPlaintextCas && /^[0-9a-f]{64}$/i.test(blobId)
          ? blobId.toLowerCase()
          : null;

      const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
      const bodyStream = req.body as NodeJS.ReadableStream;
      const hasher = crypto.createHash('sha256');
      let written = 0;
      try {
        const ws = fs.createWriteStream(tmp, { flags: 'wx' });
        bodyStream.on('data', (chunk: Buffer) => {
          written += chunk.length;
          hasher.update(chunk);
          if (written > cfg.maxBlobBytes) ws.destroy(new Error('blob_too_large'));
        });
        await pipeline(bodyStream, ws);
        const digestHex = hasher.digest('hex');
        if (expectedHash && digestHex !== expectedHash) {
          if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
          return reply.code(400).send({ error: 'blob_hash_mismatch' });
        }
        await commitVerifiedServerBlobFile(tmp, filePath, written, digestHex);

        const mime = String(req.headers['x-cure-mime'] ?? 'application/octet-stream').slice(0, 128);
        db.prepare(
          'INSERT OR REPLACE INTO blobs(vault_id, blob_id, size, mime, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(vaultId, blobId, written, mime, Date.now());
        return { ok: true, blobId, size: written, sha256: digestHex };
      } catch (err) {
        if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
        const msg = err instanceof Error ? err.message : 'upload_failed';
        return reply.code(msg === 'blob_too_large' ? 413 : 500).send({ error: msg });
      }
    }
  );

  app.get('/v1/vaults/:vaultId/blobs/:blobId', async (req, reply) => {
    const auth = await requireAuth(req, true);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const { vaultId, blobId } = req.params as { vaultId: string; blobId: string };
    if (!ensureVaultAccess(auth.sub, vaultId)) return reply.code(404).send({ error: 'vault_not_found' });
    const filePath = safeBlobPath(blobsDir, vaultId, blobId);
    if (cfg.s3) {
      if (!filePath) return reply.code(400).send({ error: 'invalid_blob_id' });
      const location = presignS3Url(cfg.s3, { method: 'GET', key: `${cfg.s3.keyPrefix}${vaultId}/${blobId}` });
      return reply.code(307).header('Location', location).header('Cache-Control', 'no-store').send();
    }
    if (!filePath || !fs.existsSync(filePath)) return reply.code(404).send({ error: 'not_found' });

    const stat = fs.statSync(filePath);
    const total = stat.size;
    reply.header('Accept-Ranges', 'bytes').header('X-Content-Type-Options', 'nosniff');
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
      if (!m || (!m[1] && !m[2])) {
        return reply.code(416).header('Content-Range', `bytes */${total}`).send();
      }
      let start = m[1] ? Number.parseInt(m[1], 10) : 0;
      let end = m[2] ? Number.parseInt(m[2], 10) : total - 1;
      if (!m[1] && m[2]) {
        start = Math.max(0, total - Number.parseInt(m[2], 10));
        end = total - 1;
      }
      if (start > end || start >= total) {
        return reply.code(416).header('Content-Range', `bytes */${total}`).send();
      }
      end = Math.min(end, total - 1);
      return reply
        .code(206)
        .header('Content-Range', `bytes ${start}-${end}/${total}`)
        .header('Content-Length', String(end - start + 1))
        .type('application/octet-stream')
        .send(fs.createReadStream(filePath, { start, end }));
    }
    return reply
      .header('Content-Length', String(total))
      .type('application/octet-stream')
      .send(fs.createReadStream(filePath));
  });

  const attachVaultStreamSocket = async (
    socket: WsLike & { on(event: string, listener: (...args: unknown[]) => void): void },
    req: FastifyRequest,
    vaultId: string
  ): Promise<void> => {
    const q = req.query as { token?: string };
    const header = req.headers.authorization;
    const rawToken = header?.startsWith('Bearer ') ? header.slice(7).trim() : q.token;
    if (!rawToken || !vaultId) {
      socket.close(4001, 'unauthorized');
      return;
    }
    let userId: string;
    let deviceId: string;
    try {
      const { payload } = await jwtVerify(rawToken, secretKey);
      if (typeof payload.sub !== 'string' || typeof payload.did !== 'string') throw new Error('bad claims');
      userId = payload.sub;
      deviceId = payload.did;
    } catch {
      socket.close(4001, 'unauthorized');
      return;
    }
    const dev = db
      .prepare('SELECT revoked_at FROM devices WHERE id = ? AND user_id = ?')
      .get(deviceId, userId) as { revoked_at: number | null } | undefined;
    if (!dev || dev.revoked_at !== null) {
      socket.close(4001, 'device_revoked');
      return;
    }
    if (!ensureVaultAccess(userId, vaultId)) {
      socket.close(4004, 'vault_not_found');
      return;
    }
    let set = subscribers.get(vaultId);
    if (!set) {
      set = new Set();
      subscribers.set(vaultId, set);
    }
    const subEntry: SubscriberEntry = { socket, userId, deviceId };
    set.add(subEntry);
    const latestSeq =
      (db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM ops WHERE vault_id = ?').get(vaultId) as { s: number }).s;
    socket.send(JSON.stringify({ type: 'seq', vaultId, latestSeq }));

    socket.on('message', (data: unknown) => {
      try {
        const parsed = JSON.parse(String(data)) as { type?: string };
        if (parsed.type === 'ping') socket.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      } catch {
        // ignore malformed frames
      }
    });
    socket.on('close', () => {
      set?.delete(subEntry);
      if (set?.size === 0) subscribers.delete(vaultId);
    });
  };

  // Lightweight WebSocket wakeup stream (both `/v1/vaults/:vaultId/stream` and `/v1/ws?vaultId=...`)
  app.get('/v1/vaults/:vaultId/stream', { websocket: true }, async (socket, req) => {
    const { vaultId } = req.params as { vaultId: string };
    await attachVaultStreamSocket(socket, req, vaultId);
  });

  app.get('/v1/ws', { websocket: true }, async (socket, req) => {
    const q = req.query as { vaultId?: string };
    await attachVaultStreamSocket(socket, req, q.vaultId?.trim() ?? '');
  });

  const resolvedMobileDir = cfg.mobileDistDir ? path.resolve(cfg.mobileDistDir) : null;
  if (resolvedMobileDir && fs.existsSync(path.join(resolvedMobileDir, 'index.html'))) {
    const sendMobileStatic = (rawUrl: string, reply: import('fastify').FastifyReply) => {
      const cleanPath = decodeURIComponent(rawUrl.split('?')[0] ?? '/').replace(/^\/+/, '');
      let absPath = path.resolve(resolvedMobileDir, cleanPath || 'index.html');
      const rel = path.relative(resolvedMobileDir, absPath);
      if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) {
        absPath = path.join(resolvedMobileDir, 'index.html');
      }
      const ext = path.extname(absPath).toLowerCase();
      const base = path.basename(absPath);
      const cache =
        ext === '.html' || base === 'sw.js' || ext === '.webmanifest'
          ? 'no-cache'
          : 'public, max-age=31536000, immutable';
      return reply
        .header('Cache-Control', cache)
        .type(MOBILE_MIME[ext] ?? 'application/octet-stream')
        .send(fs.createReadStream(absPath));
    };

    app.get('/', async (req, reply) => sendMobileStatic(req.url, reply));
    app.setNotFoundHandler(async (req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/v1/') && !req.url.startsWith('/health')) {
        return sendMobileStatic(req.url, reply);
      }
      return reply.code(404).send({ error: 'not_found' });
    });
  }

  app.addHook('onClose', async () => {
    db.close();
  });

  return app;
}

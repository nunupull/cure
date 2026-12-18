import crypto from 'node:crypto';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import Fastify, { type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { AuthLoginRequestSchema, PushRequestSchema } from '@cure/sync-protocol';
import { hashPassword, openServerDb, safeBlobPath, sha256Hex, verifyPassword } from './db.ts';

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
}

interface JwtClaims {
  sub: string;
  username: string;
  did: string;
}

const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function createSyncServer(cfg: ServerConfig) {
  const { db, blobsDir, transaction } = openServerDb(cfg.dataDir);
  const secretKey = new TextEncoder().encode(cfg.jwtSecret);
  const app = Fastify({
    logger: true,
    bodyLimit: 16 * 1024 * 1024 // 16 MiB per push batch
  });

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    origin: cfg.corsOrigin,
    methods: ['GET', 'POST', 'PUT', 'HEAD', 'DELETE', 'OPTIONS']
  });
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  await app.register(websocket);

  // Raw binary body parser for CAS blob uploads
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => {
    done(null, payload);
  });

  // Live WS wakeup subscribers per vaultId
  const subscribers = new Map<string, Set<WsLike>>();
  const broadcastSeq = (vaultId: string, latestSeq: number): void => {
    const set = subscribers.get(vaultId);
    if (!set || set.size === 0) return;
    const msg = JSON.stringify({ type: 'seq', vaultId, latestSeq });
    for (const ws of set) {
      if (ws.readyState === 1) ws.send(msg);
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

  async function requireAuth(req: FastifyRequest): Promise<JwtClaims | null> {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return null;
    const token = header.slice(7).trim();
    if (!token) return null;
    try {
      const { payload } = await jwtVerify(token, secretKey);
      if (typeof payload.sub !== 'string' || typeof payload.username !== 'string' || typeof payload.did !== 'string') {
        return null;
      }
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

  app.get('/health', async () => ({ ok: true, service: 'cure-sync-server', time: Date.now() }));

  app.post('/v1/auth/register', async (req, reply) => {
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
        'INSERT OR REPLACE INTO devices(id, user_id, name, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, NULL)'
      ).run(deviceId, userId, deviceName, now);
    });

    const tokens = await issueTokens(userId, username, deviceId);
    return { ...tokens, user: { id: userId, username }, defaultVaultId: vaultId };
  });

  app.post('/v1/auth/login', async (req, reply) => {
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
      'INSERT OR REPLACE INTO devices(id, user_id, name, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, NULL)'
    ).run(deviceId, user.id, deviceName, now);

    const vault = db
      .prepare('SELECT id FROM vaults WHERE owner_user_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(user.id) as { id: string };
    const tokens = await issueTokens(user.id, user.username, deviceId);
    return { ...tokens, user: { id: user.id, username: user.username }, defaultVaultId: vault.id };
  });

  app.post('/v1/auth/refresh', async (req, reply) => {
    const parsed = z.object({ refreshToken: z.string().min(16) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
    const hash = sha256Hex(parsed.data.refreshToken);
    const row = db
      .prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?')
      .get(hash) as
      | {
          token_hash: string;
          family_id: string;
          user_id: string;
          device_id: string;
          expires_at: number;
          consumed_at: number | null;
          revoked_at: number | null;
        }
      | undefined;
    const now = Date.now();
    if (!row || row.revoked_at !== null || row.expires_at <= now) {
      return reply.code(401).send({ error: 'invalid_refresh_token' });
    }
    // Replay detection: revoke entire token family if a rotated token is reused
    if (row.consumed_at !== null) {
      db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ?').run(now, row.family_id);
      return reply.code(401).send({ error: 'refresh_token_reused' });
    }
    db.prepare('UPDATE refresh_tokens SET consumed_at = ? WHERE token_hash = ?').run(now, hash);
    const user = db.prepare('SELECT id, username FROM users WHERE id = ?').get(row.user_id) as
      | { id: string; username: string }
      | undefined;
    if (!user) return reply.code(401).send({ error: 'user_missing' });
    const vault = db
      .prepare('SELECT id FROM vaults WHERE owner_user_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(user.id) as { id: string };
    const tokens = await issueTokens(user.id, user.username, row.device_id, row.family_id);
    return { ...tokens, user, defaultVaultId: vault.id };
  });

  app.get('/v1/devices', async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const rows = db
      .prepare('SELECT id, name, last_seen_at, revoked_at FROM devices WHERE user_id = ? ORDER BY last_seen_at DESC')
      .all(auth.sub);
    return { devices: rows };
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

  // Content-addressed blob endpoints (HEAD / PUT / GET with RFC 7233 206 Range)
  app.head('/v1/vaults/:vaultId/blobs/:blobId', async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send();
    const { vaultId, blobId } = req.params as { vaultId: string; blobId: string };
    if (!ensureVaultAccess(auth.sub, vaultId)) return reply.code(404).send();
    const filePath = safeBlobPath(blobsDir, vaultId, blobId);
    if (!filePath || !fs.existsSync(filePath)) return reply.code(404).send();
    const stat = fs.statSync(filePath);
    return reply.header('Content-Length', String(stat.size)).header('Accept-Ranges', 'bytes').code(200).send();
  });

  app.put('/v1/vaults/:vaultId/blobs/:blobId', async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const { vaultId, blobId } = req.params as { vaultId: string; blobId: string };
    if (!ensureVaultAccess(auth.sub, vaultId)) return reply.code(404).send({ error: 'vault_not_found' });
    const filePath = safeBlobPath(blobsDir, vaultId, blobId);
    if (!filePath) return reply.code(400).send({ error: 'invalid_blob_id' });

    const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
    const bodyStream = req.body as NodeJS.ReadableStream;
    const expectedSha256 =
      typeof req.headers['x-cure-sha256'] === 'string'
        ? req.headers['x-cure-sha256'].trim().toLowerCase()
        : null;
    const hash = crypto.createHash('sha256');
    let written = 0;
    try {
      const ws = fs.createWriteStream(tmp, { flags: 'wx' });
      bodyStream.on('data', (chunk: Buffer) => {
        written += chunk.length;
        hash.update(chunk);
        if (written > cfg.maxBlobBytes) ws.destroy(new Error('blob_too_large'));
      });
      await pipeline(bodyStream, ws);
      if (expectedSha256 && hash.digest('hex') !== expectedSha256) {
        fs.rmSync(tmp, { force: true });
        return reply.code(400).send({ error: 'sha256_mismatch' });
      }
      fs.renameSync(tmp, filePath);
    } catch (err) {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
      const msg = err instanceof Error ? err.message : 'upload_failed';
      return reply.code(msg === 'blob_too_large' ? 413 : 500).send({ error: msg });
    }

    const mime = String(req.headers['x-cure-mime'] ?? 'application/octet-stream').slice(0, 128);
    db.prepare(
      'INSERT OR REPLACE INTO blobs(vault_id, blob_id, size, mime, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(vaultId, blobId, written, mime, Date.now());
    return { ok: true, blobId, size: written };
  });

  app.get('/v1/vaults/:vaultId/blobs/:blobId', async (req, reply) => {
    const auth = await requireAuth(req);
    if (!auth) return reply.code(401).send({ error: 'unauthorized' });
    const { vaultId, blobId } = req.params as { vaultId: string; blobId: string };
    if (!ensureVaultAccess(auth.sub, vaultId)) return reply.code(404).send({ error: 'vault_not_found' });
    const filePath = safeBlobPath(blobsDir, vaultId, blobId);
    if (!filePath || !fs.existsSync(filePath)) return reply.code(404).send({ error: 'not_found' });

    const stat = fs.statSync(filePath);
    const total = stat.size;
    reply.header('Accept-Ranges', 'bytes').header('X-Content-Type-Options', 'nosniff');
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
      if (!m) return reply.code(416).header('Content-Range', `bytes */${total}`).send();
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

  // Lightweight WebSocket wakeup stream (token passed via query or Authorization header)
  app.get('/v1/vaults/:vaultId/stream', { websocket: true }, async (socket, req) => {
    const { vaultId } = req.params as { vaultId: string };
    const q = req.query as { token?: string };
    const header = req.headers.authorization;
    const rawToken = header?.startsWith('Bearer ') ? header.slice(7).trim() : q.token;
    if (!rawToken) {
      socket.close(4001, 'unauthorized');
      return;
    }
    let userId: string;
    try {
      const { payload } = await jwtVerify(rawToken, secretKey);
      if (typeof payload.sub !== 'string') throw new Error('bad sub');
      userId = payload.sub;
    } catch {
      socket.close(4001, 'unauthorized');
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
    set.add(socket);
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
      set?.delete(socket);
      if (set?.size === 0) subscribers.delete(vaultId);
    });
  });

  app.addHook('onClose', async () => {
    db.close();
  });

  return app;
}

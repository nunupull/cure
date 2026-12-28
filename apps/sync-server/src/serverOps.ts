/**
 * Production self-host operations for `@cure/sync-server`:
 * - `getVaultServerStats`: authenticated vault storage & sequence diagnostics (`GET /v1/vaults/:vaultId/stats`)
 * - `runServerHotBackup`: online SQLite WAL snapshot (`VACUUM INTO`) with `PRAGMA quick_check` verification
 * - `runServerOrphanBlobGc`: zero-knowledge-safe server CAS attachment & temp-file garbage collector
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openServerDb } from './db.ts';

export const SERVER_MAX_FUTURE_HLC_DRIFT_MS = 5 * 60_000;
export const REFRESH_ROTATION_GRACE_MS = 10_000;
const REFRESH_TTL_MS_INTERNAL = 30 * 24 * 60 * 60 * 1000;
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export function validatePushBatchClockSkew(
  ops: ReadonlyArray<{ clientOpId: string; hlc: string }>,
  nowMs = Date.now(),
  maxFutureDriftMs = SERVER_MAX_FUTURE_HLC_DRIFT_MS
): { ok: true } | { ok: false; clientOpId: string; opHlc: string; driftMs: number } {
  for (const op of ops) {
    const colonIdx = op.hlc.indexOf(':');
    if (colonIdx <= 0) continue;
    const wallMs = Number.parseInt(op.hlc.slice(0, colonIdx), 10);
    if (Number.isFinite(wallMs) && wallMs > nowMs + maxFutureDriftMs) {
      return { ok: false, clientOpId: op.clientOpId, opHlc: op.hlc, driftMs: wallMs - nowMs };
    }
  }
  return { ok: true };
}

function hashFileSyncSha256(filePath: string): { size: number; sha256: string } | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      let pos = 0;
      while (pos < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.byteLength, st.size - pos), pos);
        if (n <= 0) break;
        hash.update(buf.subarray(0, n));
        pos += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    return { size: st.size, sha256: hash.digest('hex') };
  } catch {
    return null;
  }
}

export async function commitVerifiedServerBlobFile(
  tmpPath: string,
  finalPath: string,
  expectedSize: number,
  expectedDigestHex: string
): Promise<void> {
  const alreadyMatches = (): boolean => {
    if (!fs.existsSync(finalPath)) return false;
    const info = hashFileSyncSha256(finalPath);
    return Boolean(info && info.size === expectedSize && info.sha256 === expectedDigestHex);
  };

  if (alreadyMatches()) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    return;
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      fs.renameSync(tmpPath, finalPath);
      return;
    } catch (err) {
      lastErr = err;
      if (alreadyMatches()) {
        try { fs.rmSync(tmpPath, { force: true }); } catch {}
        return;
      }
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? '';
      if (!TRANSIENT_RENAME_CODES.has(code) || attempt === 5) break;
      await new Promise<void>((r) => setTimeout(r, Math.min(160, 15 * 2 ** attempt)));
    }
  }
  throw lastErr;
}

export type RefreshRotationOutcome =
  | {
      ok: true;
      user: { id: string; username: string };
      defaultVaultId: string;
      deviceId: string;
      familyId: string;
      graceRecovered: boolean;
    }
  | { ok: false; error: 'invalid_refresh_token' | 'refresh_token_reused' | 'device_revoked' | 'user_missing' };

export function rotateRefreshTokenAtomically(
  db: DatabaseSync,
  transaction: <T>(fn: () => T) => T,
  params: {
    refreshTokenHash: string;
    nextRefreshTokenHash: string;
    attemptId?: string | null;
    nowMs?: number;
    graceMs?: number;
  }
): RefreshRotationOutcome {
  const now = params.nowMs ?? Date.now();
  const graceMs = Math.max(0, params.graceMs ?? REFRESH_ROTATION_GRACE_MS);
  const cleanAttempt = typeof params.attemptId === 'string' ? params.attemptId.trim().slice(0, 128) : '';

  return transaction((): RefreshRotationOutcome => {
    const row = db
      .prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?')
      .get(params.refreshTokenHash) as
      | {
          token_hash: string;
          family_id: string;
          user_id: string;
          device_id: string;
          expires_at: number;
          consumed_at: number | null;
          consumed_attempt_id: string | null;
          revoked_at: number | null;
        }
      | undefined;

    if (!row || row.revoked_at !== null || row.expires_at <= now) {
      return { ok: false, error: 'invalid_refresh_token' };
    }

    const dev = db
      .prepare('SELECT revoked_at FROM devices WHERE id = ? AND user_id = ?')
      .get(row.device_id, row.user_id) as { revoked_at: number | null } | undefined;
    if (!dev || dev.revoked_at !== null) {
      db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ?').run(now, row.family_id);
      return { ok: false, error: 'device_revoked' };
    }

    const user = db.prepare('SELECT id, username FROM users WHERE id = ?').get(row.user_id) as
      | { id: string; username: string }
      | undefined;
    if (!user) return { ok: false, error: 'user_missing' };

    const vault = db
      .prepare('SELECT id FROM vaults WHERE owner_user_id = ? ORDER BY created_at ASC LIMIT 1')
      .get(user.id) as { id: string } | undefined;
    if (!vault) return { ok: false, error: 'user_missing' };

    if (row.consumed_at !== null) {
      const withinGrace =
        cleanAttempt.length >= 8 &&
        row.consumed_attempt_id === cleanAttempt &&
        now - row.consumed_at <= graceMs;
      if (withinGrace) {
        const descendants = db
          .prepare(
            `SELECT token_hash, consumed_at, revoked_at
               FROM refresh_tokens
              WHERE family_id = ? AND device_id = ? AND created_at >= ? AND token_hash != ?
              ORDER BY created_at DESC`
          )
          .all(row.family_id, row.device_id, row.consumed_at, row.token_hash) as Array<{
          token_hash: string;
          consumed_at: number | null;
          revoked_at: number | null;
        }>;
        const anyUsedOrRevoked = descendants.some((d) => d.consumed_at !== null || d.revoked_at !== null);
        const unackedChild = descendants[0];
        if (!anyUsedOrRevoked && unackedChild) {
          db.prepare(
            'UPDATE refresh_tokens SET consumed_at = ?, consumed_attempt_id = ? WHERE token_hash = ?'
          ).run(now, cleanAttempt, unackedChild.token_hash);
          db.prepare('UPDATE refresh_tokens SET consumed_at = ? WHERE token_hash = ?').run(now, row.token_hash);
          db.prepare(
            `INSERT INTO refresh_tokens(token_hash, family_id, user_id, device_id, expires_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          ).run(params.nextRefreshTokenHash, row.family_id, user.id, row.device_id, now + REFRESH_TTL_MS_INTERNAL, now);
          return {
            ok: true,
            user,
            defaultVaultId: vault.id,
            deviceId: row.device_id,
            familyId: row.family_id,
            graceRecovered: true
          };
        }
      }
      db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ?').run(now, row.family_id);
      return { ok: false, error: 'refresh_token_reused' };
    }

    db.prepare(
      'UPDATE refresh_tokens SET consumed_at = ?, consumed_attempt_id = ? WHERE token_hash = ?'
    ).run(now, cleanAttempt || null, params.refreshTokenHash);
    db.prepare(
      `INSERT INTO refresh_tokens(token_hash, family_id, user_id, device_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(params.nextRefreshTokenHash, row.family_id, user.id, row.device_id, now + REFRESH_TTL_MS_INTERNAL, now);

    return {
      ok: true,
      user,
      defaultVaultId: vault.id,
      deviceId: row.device_id,
      familyId: row.family_id,
      graceRecovered: false
    };
  });
}

export interface VaultServerStats {
  vaultId: string;
  opCount: number;
  latestSeq: number;
  minRetainedSeq: number;
  blobCount: number;
  totalBlobBytes: number;
}

export function getVaultServerStats(
  db: DatabaseSync,
  vaultId: string,
  minRetainedSeq: number
): VaultServerStats {
  const opRow = db
    .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(seq), 0) AS max_seq FROM ops WHERE vault_id = ?')
    .get(vaultId) as { cnt?: number; max_seq?: number } | undefined;
  const blobRow = db
    .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS total_bytes FROM blobs WHERE vault_id = ?')
    .get(vaultId) as { cnt?: number; total_bytes?: number } | undefined;
  return {
    vaultId,
    opCount: Number(opRow?.cnt ?? 0),
    latestSeq: Number(opRow?.max_seq ?? 0),
    minRetainedSeq: Number(minRetainedSeq ?? 0),
    blobCount: Number(blobRow?.cnt ?? 0),
    totalBlobBytes: Number(blobRow?.total_bytes ?? 0)
  };
}

export interface ServerHotBackupResult {
  ok: true;
  outPath: string;
  bytes: number;
  users: number;
  vaults: number;
  ops: number;
  blobs: number;
}

export function runServerHotBackup(params: {
  dataDir: string;
  outDbPath: string;
}): ServerHotBackupResult {
  const dataDir = path.resolve(params.dataDir);
  const outPath = path.resolve(params.outDbPath);
  const dbPath = path.join(dataDir, 'sync.db');
  if (path.resolve(dbPath).toLowerCase() === outPath.toLowerCase()) {
    throw new Error('备份目标路径不能覆盖正在运行的 sync.db');
  }
  const serverDb = openServerDb(dataDir);
  try {
    serverDb.backupTo(outPath);
  } finally {
    serverDb.checkpointAndClose();
  }

  const checkDb = new DatabaseSync(outPath, { readOnly: true });
  try {
    const qc = checkDb.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    if (qc?.quick_check !== 'ok') {
      throw new Error(`导出的同步服务端数据库自检失败：${String(qc?.quick_check ?? 'corrupted')}`);
    }
    const count = (tbl: string) =>
      Number(((checkDb.prepare(`SELECT COUNT(*) AS c FROM ${tbl}`).get() as { c?: number }) ?? {}).c ?? 0);
    return {
      ok: true,
      outPath,
      bytes: fs.statSync(outPath).size,
      users: count('users'),
      vaults: count('vaults'),
      ops: count('ops'),
      blobs: count('blobs')
    };
  } finally {
    checkDb.close();
  }
}

export interface ServerBlobGcResult {
  ok: true;
  dryRun: boolean;
  scannedDiskFiles: number;
  scannedDbBlobs: number;
  protectedE2eeBlobs: number;
  orphanCount: number;
  reclaimableBytes: number;
  deletedCount: number;
  reclaimedBytes: number;
}

const HEX64_RE = /[0-9a-f]{64}/gi;

export function runServerOrphanBlobGc(params: {
  dataDir: string;
  apply?: boolean;
  gracePeriodMs?: number;
  nowMs?: number;
}): ServerBlobGcResult {
  const dataDir = path.resolve(params.dataDir);
  const dryRun = !params.apply;
  const nowMs = params.nowMs ?? Date.now();
  const cutoffMs = nowMs - Math.max(0, Math.floor(params.gracePeriodMs ?? 3_600_000));
  const { db, blobsDir, transaction, checkpointAndClose } = openServerDb(dataDir);

  try {
    const liveVaults = new Map<string, string>();
    for (const v of db.prepare('SELECT id, encryption_mode FROM vaults').all() as Array<{ id: string; encryption_mode: string }>) {
      liveVaults.set(v.id, v.encryption_mode);
    }
    const e2eeVaultIds = new Set<string>();
    for (const [vid, mode] of liveVaults) {
      if (mode === 'e2ee') e2eeVaultIds.add(vid);
    }
    for (const row of db.prepare("SELECT DISTINCT vault_id FROM ops WHERE encryption_mode = 'e2ee'").all() as Array<{ vault_id: string }>) {
      e2eeVaultIds.add(row.vault_id);
    }

    const blobRows = db
      .prepare('SELECT vault_id, blob_id, size, created_at FROM blobs')
      .all() as Array<{ vault_id: string; blob_id: string; size: number; created_at: number }>;
    const registeredDiskNames = new Set<string>();
    for (const r of blobRows) registeredDiskNames.add(`${r.vault_id}_${r.blob_id}`);

    const referencedByPlainVault = new Map<string, Set<string>>();
    const iterOpsStmt = db.prepare('SELECT payload FROM ops WHERE vault_id = ?');
    for (const vid of liveVaults.keys()) {
      if (e2eeVaultIds.has(vid)) continue;
      const refs = new Set<string>();
      for (const op of iterOpsStmt.iterate(vid) as Iterable<{ payload: unknown }>) {
        let decoded = '';
        try { decoded = Buffer.from(String(op.payload ?? ''), 'base64').toString('utf8'); } catch {}
        for (const m of decoded.matchAll(HEX64_RE)) refs.add(m[0].toLowerCase());
      }
      referencedByPlainVault.set(vid, refs);
    }

    const orphanDbKeys: Array<{ vaultId: string; blobId: string; diskPath: string; bytes: number }> = [];
    let protectedE2eeBlobs = 0;

    for (const r of blobRows) {
      if (e2eeVaultIds.has(r.vault_id)) {
        protectedE2eeBlobs += 1;
        continue;
      }
      if (r.created_at > cutoffMs) continue;
      const refs = referencedByPlainVault.get(r.vault_id);
      if (!refs || !refs.has(r.blob_id.toLowerCase())) {
        const diskPath = path.join(blobsDir, `${r.vault_id}_${r.blob_id}`);
        const bytes = fs.existsSync(diskPath) ? fs.statSync(diskPath).size : Number(r.size ?? 0);
        orphanDbKeys.push({ vaultId: r.vault_id, blobId: r.blob_id, diskPath, bytes });
      }
    }

    const orphanDiskPaths = new Map<string, number>();
    let scannedDiskFiles = 0;
    if (fs.existsSync(blobsDir)) {
      for (const ent of fs.readdirSync(blobsDir, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        scannedDiskFiles += 1;
        const full = path.join(blobsDir, ent.name);
        const st = fs.statSync(full);
        if (st.mtimeMs > cutoffMs) continue;
        if (ent.name.endsWith('.tmp') || !registeredDiskNames.has(ent.name)) {
          orphanDiskPaths.set(full, st.size);
        }
      }
    }
    for (const item of orphanDbKeys) {
      if (!orphanDiskPaths.has(item.diskPath)) orphanDiskPaths.set(item.diskPath, item.bytes);
    }

    const orphanCount = orphanDiskPaths.size;
    let reclaimableBytes = 0;
    for (const b of orphanDiskPaths.values()) reclaimableBytes += b;

    let deletedCount = 0;
    let reclaimedBytes = 0;
    if (!dryRun && (orphanDbKeys.length > 0 || orphanDiskPaths.size > 0)) {
      transaction(() => {
        const delStmt = db.prepare('DELETE FROM blobs WHERE vault_id = ? AND blob_id = ?');
        for (const k of orphanDbKeys) delStmt.run(k.vaultId, k.blobId);
      });
      for (const [fullPath, size] of orphanDiskPaths) {
        try {
          if (fs.existsSync(fullPath)) fs.rmSync(fullPath, { force: true });
          deletedCount += 1;
          reclaimedBytes += size;
        } catch {}
      }
    }

    return {
      ok: true,
      dryRun,
      scannedDiskFiles,
      scannedDbBlobs: blobRows.length,
      protectedE2eeBlobs,
      orphanCount,
      reclaimableBytes,
      deletedCount,
      reclaimedBytes
    };
  } finally {
    checkpointAndClose();
  }
}

export interface ServerCompactOpsResult {
  ok: true;
  dryRun: boolean;
  scannedOps: number;
  protectedE2eeVaults: number;
  redundantOpsFound: number;
  deletedOps: number;
  updatedMinRetainedSeqByVault: Record<string, number>;
}

export function runServerCompactOps(params: {
  dataDir: string;
  keepLast?: number;
  pruneBeforeSeq?: number;
  apply?: boolean;
}): ServerCompactOpsResult {
  const dataDir = path.resolve(params.dataDir);
  const dryRun = !params.apply;
  const keepLast = Math.max(0, Math.floor(params.keepLast ?? 1000));
  const explicitPruneSeq =
    typeof params.pruneBeforeSeq === 'number' && Number.isFinite(params.pruneBeforeSeq) && params.pruneBeforeSeq > 0
      ? Math.floor(params.pruneBeforeSeq)
      : 0;

  const { db, transaction, checkpointAndClose } = openServerDb(dataDir);
  try {
    const vaults = db
      .prepare('SELECT id, encryption_mode, min_retained_seq FROM vaults')
      .all() as Array<{ id: string; encryption_mode: string; min_retained_seq: number }>;
    const e2eeVaultIds = new Set<string>();
    for (const v of vaults) {
      if (v.encryption_mode === 'e2ee') e2eeVaultIds.add(v.id);
    }
    for (const r of db.prepare("SELECT DISTINCT vault_id FROM ops WHERE encryption_mode = 'e2ee'").all() as Array<{ vault_id: string }>) {
      e2eeVaultIds.add(r.vault_id);
    }

    let scannedOps = 0;
    let protectedE2eeVaults = 0;
    const seqsToDelete: number[] = [];
    const updatedMinRetainedSeqByVault: Record<string, number> = {};

    const iterVaultOps = db.prepare(
      'SELECT seq, client_op_id, hlc, entity_type, entity_id, kind, payload FROM ops WHERE vault_id = ? ORDER BY seq ASC'
    );

    for (const v of vaults) {
      if (explicitPruneSeq > 0) {
        const pruneRows = db
          .prepare('SELECT seq FROM ops WHERE vault_id = ? AND seq <= ?')
          .all(v.id, explicitPruneSeq) as Array<{ seq: number }>;
        scannedOps += pruneRows.length;
        for (const r of pruneRows) seqsToDelete.push(Number(r.seq));
        const nextMin = Math.max(Number(v.min_retained_seq ?? 0), explicitPruneSeq);
        if (nextMin > Number(v.min_retained_seq ?? 0)) {
          updatedMinRetainedSeqByVault[v.id] = nextMin;
        }
        continue;
      }

      if (e2eeVaultIds.has(v.id)) {
        protectedE2eeVaults += 1;
        continue;
      }

      const maxRow = db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq, COUNT(*) AS cnt FROM ops WHERE vault_id = ?')
        .get(v.id) as { max_seq?: number; cnt?: number } | undefined;
      const totalForVault = Number(maxRow?.cnt ?? 0);
      if (totalForVault <= keepLast) {
        scannedOps += totalForVault;
        continue;
      }

      let cutoffSeq = Number(maxRow?.max_seq ?? 0);
      if (keepLast > 0) {
        const boundary = db
          .prepare('SELECT seq FROM ops WHERE vault_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?')
          .get(v.id, keepLast) as { seq?: number } | undefined;
        cutoffSeq = Number(boundary?.seq ?? 0);
      }
      if (cutoffSeq <= 0) continue;

      const winnerByFieldKey = new Map<string, { seq: number; hlc: string; clientOpId: string }>();
      for (const raw of iterVaultOps.iterate(v.id) as Iterable<Record<string, unknown>>) {
        const seq = Number(raw.seq);
        scannedOps += 1;
        if (seq > cutoffSeq || String(raw.kind) !== 'field') continue;
        let fieldName = '';
        try {
          const parsed = JSON.parse(Buffer.from(String(raw.payload ?? ''), 'base64').toString('utf8')) as {
            field?: unknown;
          };
          if (typeof parsed.field === 'string') fieldName = parsed.field;
        } catch {}
        if (!fieldName) continue;
        const key = `${String(raw.entity_type)}\0${String(raw.entity_id)}\0${fieldName}`;
        const hlc = String(raw.hlc ?? '');
        const clientOpId = String(raw.client_op_id ?? '');
        const prev = winnerByFieldKey.get(key);
        if (!prev) {
          winnerByFieldKey.set(key, { seq, hlc, clientOpId });
        } else if (hlc > prev.hlc || (hlc === prev.hlc && clientOpId >= prev.clientOpId)) {
          seqsToDelete.push(prev.seq);
          winnerByFieldKey.set(key, { seq, hlc, clientOpId });
        } else {
          seqsToDelete.push(seq);
        }
      }
    }

    let deletedOps = 0;
    if (!dryRun && (seqsToDelete.length > 0 || Object.keys(updatedMinRetainedSeqByVault).length > 0)) {
      transaction(() => {
        const delStmt = db.prepare('DELETE FROM ops WHERE seq = ?');
        for (const seq of seqsToDelete) {
          const info = delStmt.run(seq);
          deletedOps += Number(info.changes);
        }
        const updVault = db.prepare('UPDATE vaults SET min_retained_seq = ? WHERE id = ?');
        for (const [vid, nextMin] of Object.entries(updatedMinRetainedSeqByVault)) {
          updVault.run(nextMin, vid);
        }
      });
    }

    return {
      ok: true,
      dryRun,
      scannedOps,
      protectedE2eeVaults,
      redundantOpsFound: seqsToDelete.length,
      deletedOps,
      updatedMinRetainedSeqByVault
    };
  } finally {
    checkpointAndClose();
  }
}

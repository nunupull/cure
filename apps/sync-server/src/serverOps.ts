/**
 * Production self-host operations for `@cure/sync-server`:
 * - `getVaultServerStats`: authenticated vault storage & sequence diagnostics (`GET /v1/vaults/:vaultId/stats`)
 * - `runServerHotBackup`: online SQLite WAL snapshot (`VACUUM INTO`) with `PRAGMA quick_check` verification
 * - `runServerOrphanBlobGc`: zero-knowledge-safe server CAS attachment & temp-file garbage collector
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openServerDb } from './db.ts';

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
    for (const vid of liveVaults.keys()) {
      if (e2eeVaultIds.has(vid)) continue;
      const refs = new Set<string>();
      const ops = db
        .prepare('SELECT payload FROM ops WHERE vault_id = ?')
        .all(vid) as Array<{ payload: string }>;
      for (const op of ops) {
        let decoded = '';
        try { decoded = Buffer.from(op.payload, 'base64').toString('utf8'); } catch {}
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

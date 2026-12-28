/**
 * Safe, history-aware & outbox-aware Content-Addressed Storage (CAS) Orphan Blob Garbage Collector.
 *
 * Safety invariants:
 * 1. Defaults to `dryRun: true` — never deletes a single byte unless `dryRun === false` is explicitly passed.
 * 2. Collects every 64-hex SHA-256 reference across live `sources` (`blob_id`, `content_md`, `content_html`),
 *    live `leaves` (`widget_data_json`, `content_md`), live `annotations` (`quote`, `note`),
 *    all pending `sync_outbox` & `staged_remote_fields` payloads, AND every `<vaultDir>/history/*.jsonl`
 *    card revision history file (streamed in 64 KiB chunks with 128-byte boundary overlap).
 * 3. Ignores transient `.tmp*` staging files so concurrent imports or downloads are never disturbed.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

const HEX64_GLOBAL_RE = /[a-f0-9]{64}/gi;
const STRICT_BLOB_ID_RE = /^[a-f0-9]{64}$/i;
const STREAM_CHUNK_BYTES = 64 * 1024;
const BOUNDARY_OVERLAP_CHARS = 128;
export const DEFAULT_CLIENT_BLOB_GC_GRACE_MS = 15 * 60_000;

export interface OrphanGcDbStatement {
  sql: string;
  params?: unknown[];
}

export interface OrphanGcDbExecutor {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> | T[];
  execute(statements: OrphanGcDbStatement[]): Promise<void> | void;
}

export interface OrphanBlobEntry {
  blobId: string;
  filename: string;
  mime: string;
  bytes: number;
  inBlobsTable: boolean;
  onDisk: boolean;
}

export interface OrphanBlobGcOptions {
  db: OrphanGcDbExecutor;
  blobsDir: string;
  historyDir?: string;
  dryRun?: boolean;
  gracePeriodMs?: number;
  nowMs?: number;
}

export interface OrphanBlobGcResult {
  dryRun: boolean;
  pendingOutboxCount: number;
  scannedBlobFiles: number;
  referencedBlobCount: number;
  orphanCount: number;
  reclaimableBytes: number;
  deletedCount: number;
  reclaimedBytes: number;
  orphans: OrphanBlobEntry[];
}

function toSqlParams(params?: unknown[]): SQLInputValue[] {
  if (!params || params.length === 0) return [];
  return params.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v instanceof Uint8Array ? v : JSON.stringify(v);
  });
}

export function createDirectSqliteGcExecutor(db: DatabaseSync): OrphanGcDbExecutor {
  return {
    query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
      return db
        .prepare(sql)
        .all(...toSqlParams(params))
        .map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];
    },
    execute(statements: OrphanGcDbStatement[]): void {
      if (statements.length === 0) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const st of statements) db.prepare(st.sql).run(...toSqlParams(st.params));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  };
}

function collectHex64FromText(raw: unknown, out: Set<string>): void {
  if (typeof raw !== 'string' || raw.length < 64) return;
  for (const m of raw.matchAll(HEX64_GLOBAL_RE)) out.add(m[0].toLowerCase());
}

async function collectHex64FromHistoryDir(historyDir: string, out: Set<string>): Promise<void> {
  if (!fs.existsSync(historyDir)) return;
  let stat: fs.Stats;
  try { stat = fs.statSync(historyDir); } catch { return; }
  if (!stat.isDirectory()) return;
  const entries = fs
    .readdirSync(historyDir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.endsWith('.jsonl'));
  for (const ent of entries) {
    let carry = '';
    try {
      for await (const chunk of fs.createReadStream(path.join(historyDir, ent.name), { highWaterMark: STREAM_CHUNK_BYTES })) {
        const text = carry + (chunk as Buffer).toString('utf8');
        collectHex64FromText(text, out);
        carry = text.length > BOUNDARY_OVERLAP_CHARS ? text.slice(-BOUNDARY_OVERLAP_CHARS) : text;
      }
    } catch {}
  }
}

export async function runOrphanBlobGc(options: OrphanBlobGcOptions): Promise<OrphanBlobGcResult> {
  const dryRun = options.dryRun !== false;
  const nowMs = options.nowMs ?? Date.now();
  const graceMs = Math.max(0, Math.floor(options.gracePeriodMs ?? DEFAULT_CLIENT_BLOB_GC_GRACE_MS));
  const graceCutoffMs = nowMs - graceMs;
  const blobsDir = path.resolve(options.blobsDir);
  const historyDir = options.historyDir
    ? path.resolve(options.historyDir)
    : path.join(path.dirname(blobsDir), 'history');

  const referenced = new Set<string>();
  const tombstonedRefs = new Set<string>();
  const safeQuery = async <T>(sql: string): Promise<T[]> => {
    try { return await options.db.query<T>(sql); } catch { return []; }
  };

  const [
    sourceRows,
    leafRows,
    annRows,
    outboxRows,
    stagedRows,
    blobTableRows,
    yjsUpdateRows,
    yjsSnapshotRows,
    deletedSourceRows,
    deletedLeafRows,
    deletedAnnRows
  ] = await Promise.all([
    options.db.query<{ blob_id: string | null; content_md: string | null; content_html: string | null }>(
      'SELECT blob_id, content_md, content_html FROM sources WHERE deleted_at_hlc IS NULL'
    ),
    options.db.query<{ content_md: string | null; widget_data_json: string | null }>(
      'SELECT content_md, widget_data_json FROM leaves WHERE deleted_at_hlc IS NULL'
    ),
    options.db.query<{ quote: string | null; note: string | null }>(
      'SELECT quote, note FROM annotations WHERE deleted_at_hlc IS NULL'
    ),
    options.db.query<{ entity_id: string; payload: Uint8Array | string }>(
      'SELECT entity_id, payload FROM sync_outbox'
    ),
    options.db.query<{ entity_id: string; value_json: string }>(
      'SELECT entity_id, value_json FROM staged_remote_fields'
    ),
    options.db.query<{ blob_id: string; filename: string; mime: string; size: number; created_at?: number }>(
      'SELECT blob_id, filename, mime, size, created_at FROM blobs'
    ),
    safeQuery<{ update_blob: Uint8Array | null }>('SELECT update_blob FROM yjs_updates'),
    safeQuery<{ snapshot_blob: Uint8Array | null }>('SELECT snapshot_blob FROM yjs_snapshots'),
    safeQuery<{ blob_id: string | null; content_md: string | null; content_html: string | null }>(
      'SELECT blob_id, content_md, content_html FROM sources WHERE deleted_at_hlc IS NOT NULL'
    ),
    safeQuery<{ content_md: string | null; widget_data_json: string | null }>(
      'SELECT content_md, widget_data_json FROM leaves WHERE deleted_at_hlc IS NOT NULL'
    ),
    safeQuery<{ quote: string | null; note: string | null }>(
      'SELECT quote, note FROM annotations WHERE deleted_at_hlc IS NOT NULL'
    )
  ]);

  for (const r of sourceRows) {
    if (r.blob_id && STRICT_BLOB_ID_RE.test(r.blob_id.trim())) referenced.add(r.blob_id.trim().toLowerCase());
    collectHex64FromText(r.content_md, referenced);
    collectHex64FromText(r.content_html, referenced);
  }
  for (const r of leafRows) {
    collectHex64FromText(r.content_md, referenced);
    collectHex64FromText(r.widget_data_json, referenced);
  }
  for (const r of annRows) {
    collectHex64FromText(r.quote, referenced);
    collectHex64FromText(r.note, referenced);
  }
  for (const r of outboxRows) {
    collectHex64FromText(r.entity_id, referenced);
    const decoded =
      r.payload instanceof Uint8Array
        ? Buffer.from(r.payload).toString('utf8')
        : typeof r.payload === 'string'
          ? r.payload
          : '';
    collectHex64FromText(decoded, referenced);
  }
  for (const r of stagedRows) {
    collectHex64FromText(r.entity_id, referenced);
    collectHex64FromText(r.value_json, referenced);
  }
  for (const r of yjsUpdateRows) {
    if (r.update_blob && r.update_blob.byteLength >= 64) {
      collectHex64FromText(Buffer.from(r.update_blob).toString('utf8'), referenced);
    }
  }
  for (const r of yjsSnapshotRows) {
    if (r.snapshot_blob && r.snapshot_blob.byteLength >= 64) {
      collectHex64FromText(Buffer.from(r.snapshot_blob).toString('utf8'), referenced);
    }
  }
  for (const r of deletedSourceRows) {
    if (r.blob_id && STRICT_BLOB_ID_RE.test(r.blob_id.trim())) tombstonedRefs.add(r.blob_id.trim().toLowerCase());
    collectHex64FromText(r.content_md, tombstonedRefs);
    collectHex64FromText(r.content_html, tombstonedRefs);
  }
  for (const r of deletedLeafRows) {
    collectHex64FromText(r.content_md, tombstonedRefs);
    collectHex64FromText(r.widget_data_json, tombstonedRefs);
  }
  for (const r of deletedAnnRows) {
    collectHex64FromText(r.quote, tombstonedRefs);
    collectHex64FromText(r.note, tombstonedRefs);
  }

  await collectHex64FromHistoryDir(historyDir, referenced);

  const metaById = new Map<string, { filename: string; mime: string; size: number; createdAt: number }>();
  for (const b of blobTableRows) {
    const id = String(b.blob_id ?? '').trim().toLowerCase();
    if (STRICT_BLOB_ID_RE.test(id)) {
      metaById.set(id, {
        filename: String(b.filename || id),
        mime: String(b.mime || 'application/octet-stream'),
        size: Number(b.size ?? 0),
        createdAt: Number(b.created_at ?? 0)
      });
    }
  }

  const diskSizes = new Map<string, number>();
  const diskMtimes = new Map<string, number>();
  if (fs.existsSync(blobsDir) && fs.statSync(blobsDir).isDirectory()) {
    for (const ent of fs.readdirSync(blobsDir, { withFileTypes: true })) {
      if (!ent.isFile() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      if (!STRICT_BLOB_ID_RE.test(ent.name)) continue;
      const id = ent.name.toLowerCase();
      try {
        const st = fs.statSync(path.join(blobsDir, ent.name));
        diskSizes.set(id, st.size);
        diskMtimes.set(id, st.mtimeMs);
      } catch {
        // ignore races
      }
    }
  }

  const candidateIds = new Set<string>([...diskSizes.keys(), ...metaById.keys()]);
  const orphans: OrphanBlobEntry[] = [];
  for (const id of [...candidateIds].sort()) {
    if (referenced.has(id)) continue;
    const onDisk = diskSizes.has(id);
    const inBlobsTable = metaById.has(id);
    const meta = metaById.get(id);
    // Protect two-phase newly ingested CAS blobs (registered in `blobs`, not yet committed to a parent entity,
    // and never attached to an already-deleted entity) within the grace window.
    if (inBlobsTable && !tombstonedRefs.has(id) && graceMs > 0) {
      const birthMs = Math.max(meta?.createdAt ?? 0, diskMtimes.get(id) ?? 0);
      if (birthMs > graceCutoffMs) continue;
    }
    const bytes = diskSizes.get(id) ?? 0;
    orphans.push({
      blobId: id,
      filename: meta?.filename ?? id,
      mime: meta?.mime ?? 'application/octet-stream',
      bytes,
      inBlobsTable,
      onDisk
    });
  }

  const reclaimableBytes = orphans.reduce((sum, o) => sum + o.bytes, 0);
  let deletedCount = 0;
  let reclaimedBytes = 0;

  if (!dryRun && orphans.length > 0) {
    const delStmts: OrphanGcDbStatement[] = [];
    for (const orphan of orphans) {
      if (orphan.onDisk) {
        const target = path.join(blobsDir, orphan.blobId);
        try {
          fs.rmSync(target, { force: true });
          reclaimedBytes += orphan.bytes;
        } catch {
          continue;
        }
      }
      if (orphan.inBlobsTable) {
        delStmts.push({ sql: 'DELETE FROM blobs WHERE lower(blob_id) = ?', params: [orphan.blobId] });
      }
      deletedCount += 1;
    }
    if (delStmts.length > 0) {
      await options.db.execute(delStmts);
    }
  }

  return {
    dryRun,
    pendingOutboxCount: outboxRows.length,
    scannedBlobFiles: diskSizes.size,
    referencedBlobCount: referenced.size,
    orphanCount: orphans.length,
    reclaimableBytes,
    deletedCount,
    reclaimedBytes,
    orphans
  };
}

export function scanOrphanVaultBlobs(
  options: Omit<OrphanBlobGcOptions, 'dryRun'>
): Promise<OrphanBlobGcResult> {
  return runOrphanBlobGc({ ...options, dryRun: true });
}

export function deleteOrphanBlobs(
  options: Omit<OrphanBlobGcOptions, 'dryRun'>
): Promise<OrphanBlobGcResult> {
  return runOrphanBlobGc({ ...options, dryRun: false });
}

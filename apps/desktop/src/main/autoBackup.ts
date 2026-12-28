/**
 * Rolling daily local `.curebak` auto-backup engine (`auto-YYYY-MM-DD.curebak`):
 * - Computes a fast HLC + Yjs + CAS blob watermark so idle days with zero vault changes skip disk I/O.
 * - Uses `exportVaultBackupFile` (`VACUUM INTO` + SHA-256 manifest) into `<backupsDir>/auto-YYYY-MM-DD.curebak`.
 * - Prunes older `auto-YYYY-MM-DD.curebak` files beyond `keepLast` (default 7), never touching manual user backups.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_AUTO_BACKUP_KEEP_LAST } from './config';
import type { SqlitePool } from './db/pool';
import { exportVaultBackupFile } from './vaultBackup';

export { DEFAULT_AUTO_BACKUP_KEEP_LAST } from './config';

const AUTO_BACKUP_FILE_RE = /^auto-(\d{4}-\d{2}-\d{2})\.curebak$/;
const STATE_FILE_NAME = 'auto-backup-state.json';

export type AutoBackupDbSource = Pick<SqlitePool, 'backupTo'> & {
  queryOnWriter?: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
  query?: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
};

export interface AutoBackupState {
  lastDateStamp: string;
  lastWatermark: string;
  lastBackupAt: number;
  lastFileName: string;
  lastArchiveBytes: number;
}

export interface AutoBackupEntry {
  fileName: string;
  filePath: string;
  dateStamp: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface AutoBackupRunResult {
  status: 'created' | 'skipped_unchanged' | 'skipped_already_today' | 'disabled';
  archivePath: string | null;
  archiveBytes: number;
  watermark: string;
  prunedFiles: string[];
  backupsCount: number;
}

export function getDefaultAutoBackupsDir(userDataPath: string): string {
  return path.join(path.resolve(userDataPath), 'backups');
}

export function formatAutoBackupDateStamp(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function listAutoBackups(backupsDir: string): AutoBackupEntry[] {
  const resolved = path.resolve(backupsDir);
  if (!fs.existsSync(resolved)) return [];
  const entries: AutoBackupEntry[] = [];
  for (const ent of fs.readdirSync(resolved, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    const m = AUTO_BACKUP_FILE_RE.exec(ent.name);
    if (!m) continue;
    const full = path.join(resolved, ent.name);
    try {
      const st = fs.statSync(full);
      entries.push({ fileName: ent.name, filePath: full, dateStamp: m[1]!, sizeBytes: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  entries.sort((a, b) => b.fileName.localeCompare(a.fileName));
  return entries;
}

export function readAutoBackupState(backupsDir: string): AutoBackupState | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(path.resolve(backupsDir), STATE_FILE_NAME), 'utf8')) as Partial<AutoBackupState>;
    if (typeof raw.lastDateStamp !== 'string' || typeof raw.lastWatermark !== 'string') return null;
    return {
      lastDateStamp: raw.lastDateStamp,
      lastWatermark: raw.lastWatermark,
      lastBackupAt: Number(raw.lastBackupAt ?? 0),
      lastFileName: String(raw.lastFileName ?? ''),
      lastArchiveBytes: Number(raw.lastArchiveBytes ?? 0)
    };
  } catch {
    return null;
  }
}

function writeAutoBackupState(backupsDir: string, state: AutoBackupState): void {
  fs.mkdirSync(backupsDir, { recursive: true });
  const target = path.join(backupsDir, STATE_FILE_NAME);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, target);
}

export async function computeVaultAutoBackupWatermark(db: AutoBackupDbSource): Promise<string> {
  const queryFn = db.queryOnWriter?.bind(db) ?? db.query?.bind(db);
  if (!queryFn) return `manual-${Date.now()}`;
  const safeScalar = async (sql: string): Promise<string> => {
    try { return JSON.stringify((await queryFn<Record<string, unknown>>(sql))[0] ?? {}); } catch { return '{}'; }
  };
  const parts = await Promise.all([
    safeScalar('SELECT COUNT(*) AS c, COALESCE(MAX(hlc), "") AS m FROM field_clocks'),
    safeScalar('SELECT COUNT(*) AS c, COALESCE(MAX(id), 0) AS m FROM yjs_updates'),
    safeScalar('SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m FROM yjs_snapshots'),
    safeScalar('SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m FROM leaves'),
    safeScalar('SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m FROM desks'),
    safeScalar('SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m FROM sources'),
    safeScalar('SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m FROM annotations'),
    safeScalar('SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m FROM source_page_ocr'),
    safeScalar('SELECT COUNT(*) AS c, COALESCE(MAX(created_at), 0) AS m FROM blobs WHERE local_present = 1')
  ]);
  return crypto.createHash('sha256').update(parts.join('|'), 'utf8').digest('hex').slice(0, 32);
}

export function pruneAutoBackups(backupsDir: string, keepLast: number = DEFAULT_AUTO_BACKUP_KEEP_LAST): string[] {
  const limit = Math.max(1, Math.floor(keepLast));
  const all = listAutoBackups(backupsDir);
  const pruned: string[] = [];
  for (let i = limit; i < all.length; i++) {
    try { fs.rmSync(all[i]!.filePath, { force: true }); pruned.push(all[i]!.fileName); } catch {}
  }
  return pruned;
}

export async function runAutoBackupIfDue(params: {
  db: AutoBackupDbSource;
  blobsDir: string;
  historyDir?: string;
  backupsDir: string;
  appVersion: string;
  enabled?: boolean;
  keepLast?: number;
  nowMs?: number;
  force?: boolean;
  passphrase?: string;
}): Promise<AutoBackupRunResult> {
  const backupsDir = path.resolve(params.backupsDir);
  const keepLast = Math.max(1, Math.min(60, Math.floor(params.keepLast ?? DEFAULT_AUTO_BACKUP_KEEP_LAST)));
  if (params.enabled === false && !params.force) {
    return { status: 'disabled', archivePath: null, archiveBytes: 0, watermark: '', prunedFiles: [], backupsCount: listAutoBackups(backupsDir).length };
  }
  const nowMs = params.nowMs ?? Date.now();
  const dateStamp = formatAutoBackupDateStamp(nowMs);
  const fileName = `auto-${dateStamp}.curebak`;
  const targetPath = path.join(backupsDir, fileName);
  const watermark = await computeVaultAutoBackupWatermark(params.db);
  const prevState = readAutoBackupState(backupsDir);

  if (!params.force) {
    if (fs.existsSync(targetPath)) {
      const prunedFiles = pruneAutoBackups(backupsDir, keepLast);
      return { status: 'skipped_already_today', archivePath: targetPath, archiveBytes: fs.statSync(targetPath).size, watermark, prunedFiles, backupsCount: listAutoBackups(backupsDir).length };
    }
    const existingList = listAutoBackups(backupsDir);
    if (prevState && prevState.lastWatermark === watermark && existingList.length > 0) {
      const prunedFiles = pruneAutoBackups(backupsDir, keepLast);
      return { status: 'skipped_unchanged', archivePath: existingList[0]?.filePath ?? null, archiveBytes: existingList[0]?.sizeBytes ?? 0, watermark, prunedFiles, backupsCount: listAutoBackups(backupsDir).length };
    }
  }

  fs.mkdirSync(backupsDir, { recursive: true });
  const exported = await exportVaultBackupFile({
    db: params.db, blobsDir: params.blobsDir, historyDir: params.historyDir,
    destPath: targetPath, appVersion: params.appVersion, passphrase: params.passphrase
  });
  writeAutoBackupState(backupsDir, {
    lastDateStamp: dateStamp, lastWatermark: watermark, lastBackupAt: nowMs,
    lastFileName: fileName, lastArchiveBytes: exported.archiveBytes
  });
  const prunedFiles = pruneAutoBackups(backupsDir, keepLast);
  return { status: 'created', archivePath: targetPath, archiveBytes: exported.archiveBytes, watermark, prunedFiles, backupsCount: listAutoBackups(backupsDir).length };
}

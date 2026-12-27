/**
 * Content-addressed / append-only local card revision & conflict snapshot engine.
 *
 * Design invariants:
 * 1. Zero SQLite schema changes: lives exclusively in `<vaultDir>/history/<leafId>.jsonl`,
 *    avoiding any Schema v5 table/migration conflict.
 * 2. Consecutive hash deduplication: computes SHA-256 over normalized `(title, contentMd)` and
 *    skips redundant writes when a card is saved repeatedly without net changes.
 * 3. Bounded & crash-safe: retains up to 50 revisions per card via temp-file + fsync + Windows
 *    retryable atomic rename, and parses line-by-line with corrupt-line resilience.
 * 4. Myers O(ND) line diff & 1-click non-destructive restore: computes exact line-level additions
 *    and removals and backs up live card state (`restore-backup`) before rolling back.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSafeChild } from './config';
import { renameWithRetry } from './vaultBackup';

export const DEFAULT_MAX_LEAF_REVISIONS = 50;
export type LeafRevisionSource = 'edit' | 'sync-conflict' | 'restore-backup';

const VALID_SOURCES: ReadonlySet<string> = new Set<LeafRevisionSource>(['edit', 'sync-conflict', 'restore-backup']);

export interface LeafRevisionRecord {
  revId: string;
  leafId: string;
  contentHash: string;
  createdAt: number;
  source: LeafRevisionSource;
  title: string;
  contentMd: string;
  deviceId: string;
}

export interface RecordLeafRevisionParams {
  vaultDir: string;
  leafId: string;
  title: string;
  contentMd: string;
  source?: LeafRevisionSource;
  deviceId?: string;
  createdAt?: number;
  maxRevisions?: number;
}

export interface RecordLeafRevisionResult {
  recorded: boolean;
  revision: LeafRevisionRecord;
  revisionsCount: number;
}

export type RevisionDiffOp = 'equal' | 'add' | 'remove';

export interface RevisionDiffLine {
  type: RevisionDiffOp;
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

const writeQueues = new Map<string, Promise<unknown>>();

function enqueueFileWrite<T>(fileKey: string, task: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(fileKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  writeQueues.set(
    fileKey,
    next.finally(() => {
      if (writeQueues.get(fileKey) === next) writeQueues.delete(fileKey);
    })
  );
  return next;
}

function normalizeNewlines(md: string): string {
  return md.replace(/\r\n?/g, '\n');
}

export function computeLeafRevisionHash(title: string, contentMd: string): string {
  return crypto.createHash('sha256').update(JSON.stringify([title.trim(), normalizeNewlines(contentMd)]), 'utf8').digest('hex');
}

export function resolveLeafHistoryPath(vaultDir: string, leafId: string): string {
  if (typeof vaultDir !== 'string' || !vaultDir.trim()) throw new Error('无效的文库目录路径');
  if (typeof leafId !== 'string') throw new Error('无效的卡片标识');
  const trimmed = leafId.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    throw new Error(`非法的卡片标识：${leafId}`);
  }
  const encodedStem = /^[A-Za-z0-9._-]{1,120}$/.test(trimmed)
    ? trimmed
    : trimmed.slice(0, 120).replace(/[^A-Za-z0-9._-]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

  const historyDir = path.join(path.resolve(vaultDir), 'history');
  const filePath = resolveSafeChild(historyDir, `${encodedStem}.jsonl`);
  if (!filePath) throw new Error(`无法安全解析卡片历史文件路径：${leafId}`);
  return filePath;
}

function parseRevisionLine(rawLine: string, fallbackLeafId: string): LeafRevisionRecord | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.revId !== 'string' || !obj.revId.trim()) return null;
  if (typeof obj.contentMd !== 'string') return null;
  if (typeof obj.createdAt !== 'number' || !Number.isFinite(obj.createdAt)) return null;

  const source: LeafRevisionSource =
    typeof obj.source === 'string' && VALID_SOURCES.has(obj.source) ? (obj.source as LeafRevisionSource) : 'edit';
  const title = typeof obj.title === 'string' ? obj.title : '';
  const contentMd = normalizeNewlines(obj.contentMd);
  const contentHash =
    typeof obj.contentHash === 'string' && /^[0-9a-f]{64}$/i.test(obj.contentHash)
      ? obj.contentHash.toLowerCase()
      : computeLeafRevisionHash(title, contentMd);

  return {
    revId: obj.revId.trim(),
    leafId: typeof obj.leafId === 'string' && obj.leafId.trim() ? obj.leafId.trim() : fallbackLeafId,
    contentHash,
    createdAt: Math.floor(obj.createdAt),
    source,
    title,
    contentMd,
    deviceId: typeof obj.deviceId === 'string' && obj.deviceId.trim() ? obj.deviceId.trim() : 'local'
  };
}

function readChronologicalRevisionsSync(filePath: string, leafId: string): { revisions: LeafRevisionRecord[]; hadCorruptLines: boolean } {
  if (!fs.existsSync(filePath)) return { revisions: [], hadCorruptLines: false };
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { revisions: [], hadCorruptLines: false };
  }
  const revisions: LeafRevisionRecord[] = [];
  let hadCorruptLines = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rec = parseRevisionLine(line, leafId);
    if (rec) revisions.push(rec);
    else hadCorruptLines = true;
  }
  return { revisions, hadCorruptLines };
}

async function writeRevisionsAtomic(filePath: string, revisions: readonly LeafRevisionRecord[]): Promise<void> {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const payload = revisions.length > 0 ? `${revisions.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeSync(fd, Buffer.from(payload, 'utf8'));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    await renameWithRetry(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function recordLeafRevision(params: RecordLeafRevisionParams): Promise<RecordLeafRevisionResult> {
  const filePath = resolveLeafHistoryPath(params.vaultDir, params.leafId);
  const fileKey = process.platform === 'win32' ? filePath.toLowerCase() : filePath;

  return enqueueFileWrite(fileKey, async () => {
    const source: LeafRevisionSource = params.source && VALID_SOURCES.has(params.source) ? params.source : 'edit';
    const maxRevisions = Math.max(1, Math.min(500, Math.floor(params.maxRevisions ?? DEFAULT_MAX_LEAF_REVISIONS)));
    const title = String(params.title ?? '');
    const contentMd = normalizeNewlines(String(params.contentMd ?? ''));
    const deviceId = String(params.deviceId ?? '').trim() || 'local';
    const createdAt = typeof params.createdAt === 'number' && Number.isFinite(params.createdAt) ? Math.floor(params.createdAt) : Date.now();
    const contentHash = computeLeafRevisionHash(title, contentMd);

    const { revisions, hadCorruptLines } = readChronologicalRevisionsSync(filePath, params.leafId.trim());
    const last = revisions[revisions.length - 1];

    if (last && last.contentHash === contentHash) {
      if (source === 'sync-conflict' && last.source !== 'sync-conflict') {
        const promoted: LeafRevisionRecord = { ...last, source: 'sync-conflict' };
        const updated = [...revisions.slice(0, -1), promoted].slice(-maxRevisions);
        await writeRevisionsAtomic(filePath, updated);
        return { recorded: false, revision: promoted, revisionsCount: updated.length };
      }
      if (hadCorruptLines) {
        const cleaned = revisions.slice(-maxRevisions);
        await writeRevisionsAtomic(filePath, cleaned);
        return { recorded: false, revision: cleaned[cleaned.length - 1] ?? last, revisionsCount: cleaned.length };
      }
      return { recorded: false, revision: last, revisionsCount: revisions.length };
    }

    const usedIds = new Set(revisions.map((r) => r.revId));
    let revId = `rev-${contentHash.slice(0, 12)}-${createdAt.toString(36)}`;
    if (usedIds.has(revId)) revId = `${revId}-${crypto.randomUUID().slice(0, 6)}`;

    const nextRecord: LeafRevisionRecord = {
      revId,
      leafId: params.leafId.trim(),
      contentHash,
      createdAt,
      source,
      title,
      contentMd,
      deviceId
    };
    const pruned = [...revisions, nextRecord].slice(-maxRevisions);
    await writeRevisionsAtomic(filePath, pruned);
    return { recorded: true, revision: nextRecord, revisionsCount: pruned.length };
  });
}

export async function listLeafRevisions(
  vaultDir: string,
  leafId: string,
  options?: { order?: 'desc' | 'asc'; limit?: number }
): Promise<LeafRevisionRecord[]> {
  const filePath = resolveLeafHistoryPath(vaultDir, leafId);
  const { revisions } = readChronologicalRevisionsSync(filePath, leafId.trim());
  const ordered = options?.order === 'asc' ? revisions : [...revisions].reverse();
  if (typeof options?.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0) {
    return ordered.slice(0, Math.floor(options.limit));
  }
  return ordered;
}

export async function prepareLeafRevisionRestore(params: {
  vaultDir: string;
  leafId: string;
  targetRevId: string;
  currentTitle: string;
  currentContentMd: string;
  deviceId?: string;
  now?: number;
}): Promise<{ target: LeafRevisionRecord; backup: LeafRevisionRecord; backupRecorded: boolean }> {
  const existing = await listLeafRevisions(params.vaultDir, params.leafId, { order: 'desc' });
  const target = existing.find((r) => r.revId === params.targetRevId);
  if (!target) throw new Error(`未找到目标历史版本：${params.targetRevId}`);

  const backupRes = await recordLeafRevision({
    vaultDir: params.vaultDir,
    leafId: params.leafId,
    title: params.currentTitle,
    contentMd: params.currentContentMd,
    source: 'restore-backup',
    deviceId: params.deviceId,
    createdAt: params.now
  });
  return { target, backup: backupRes.revision, backupRecorded: backupRes.recorded };
}

export function diffRevisionLines(oldMd: string, newMd: string): RevisionDiffLine[] {
  const normOld = normalizeNewlines(oldMd);
  const normNew = normalizeNewlines(newMd);
  if (normOld === '' && normNew === '') return [];

  const oldLines = normOld === '' ? [] : normOld.split('\n');
  const newLines = normNew === '' ? [] : normNew.split('\n');

  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) prefixLen += 1;

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefixLen && newEnd > prefixLen && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const middleOps = computeMyersOps(oldLines.slice(prefixLen, oldEnd), newLines.slice(prefixLen, newEnd));
  const result: RevisionDiffLine[] = [];
  let oldNum = 1;
  let newNum = 1;

  for (let i = 0; i < prefixLen; i++) {
    result.push({ type: 'equal', text: oldLines[i]!, oldLineNumber: oldNum++, newLineNumber: newNum++ });
  }
  for (const op of middleOps) {
    if (op.type === 'equal') result.push({ type: 'equal', text: op.text, oldLineNumber: oldNum++, newLineNumber: newNum++ });
    else if (op.type === 'remove') result.push({ type: 'remove', text: op.text, oldLineNumber: oldNum++, newLineNumber: null });
    else result.push({ type: 'add', text: op.text, oldLineNumber: null, newLineNumber: newNum++ });
  }
  for (let i = oldEnd; i < oldLines.length; i++) {
    result.push({ type: 'equal', text: oldLines[i]!, oldLineNumber: oldNum++, newLineNumber: newNum++ });
  }
  return result;
}

function computeMyersOps(a: readonly string[], b: readonly string[]): Array<{ type: RevisionDiffOp; text: string }> {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((text) => ({ type: 'add', text }));
  if (m === 0) return a.map((text) => ({ type: 'remove', text }));

  const maxD = n + m;
  if (maxD > 4000) {
    return [...a.map((text) => ({ type: 'remove' as const, text })), ...b.map((text) => ({ type: 'add' as const, text }))];
  }

  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = maxD;

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD < maxD) break;
  }

  const reversed: Array<{ type: RevisionDiffOp; text: string }> = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const vPrev = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && vPrev[offset + k - 1]! < vPrev[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = vPrev[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      reversed.push({ type: 'equal', text: a[x]! });
    }
    if (x === prevX) {
      y -= 1;
      reversed.push({ type: 'add', text: b[y]! });
    } else {
      x -= 1;
      reversed.push({ type: 'remove', text: a[x]! });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    reversed.push({ type: 'equal', text: a[x]! });
  }
  return reversed.reverse();
}

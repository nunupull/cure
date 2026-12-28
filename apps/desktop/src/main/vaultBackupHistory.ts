/**
 * Card revision history (`<vaultDir>/history/*.jsonl`) manifest validation, enumeration,
 * and case-insensitive bijection checks for `.curebak` vault backup & atomic restore.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface CureBackupHistoryEntry {
  fileName: string;
  size: number;
  sha256: string;
}

const HISTORY_CHUNK_BYTES = 64 * 1024;
const SAFE_HISTORY_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._%-]{0,199}\.jsonl$/;
const WINDOWS_RESERVED_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function isValidHistoryArchiveFileName(fileName: string): boolean {
  if (typeof fileName !== 'string') return false;
  if (!SAFE_HISTORY_FILENAME_RE.test(fileName)) return false;
  if (fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) return false;
  if (WINDOWS_RESERVED_STEM_RE.test(fileName)) return false;
  return true;
}

export async function hashHistoryFileSha256(
  filePath: string
): Promise<{ sha256: string; size: number }> {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: HISTORY_CHUNK_BYTES })) {
    const buf = chunk as Buffer;
    hash.update(buf);
    size += buf.byteLength;
  }
  return { sha256: hash.digest('hex'), size };
}

/**
 * Collects all valid `*.jsonl` card revision history files from `historyDir`
 * (ignoring transient `.tmp-*` atomic-write staging files).
 */
export async function collectVaultHistoryBackupEntries(
  historyDir: string
): Promise<CureBackupHistoryEntry[]> {
  if (!fs.existsSync(historyDir) || !fs.statSync(historyDir).isDirectory()) {
    return [];
  }
  const dirEntries = fs
    .readdirSync(historyDir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.endsWith('.jsonl'))
    .sort((a, b) => a.name.localeCompare(b.name));

  const out: CureBackupHistoryEntry[] = [];
  const seenLower = new Set<string>();

  for (const ent of dirEntries) {
    if (!isValidHistoryArchiveFileName(ent.name)) continue;
    const lower = ent.name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`卡片历史目录存在大小写冲突文件：${ent.name}`);
    }
    seenLower.add(lower);
    const fullPath = path.join(historyDir, ent.name);
    const { sha256, size } = await hashHistoryFileSha256(fullPath);
    out.push({ fileName: ent.name, size, sha256 });
  }
  return out;
}

/**
 * Validates optional `manifest.histories` array (backward-compatible with `v0.2.1`–`v0.4.0`
 * `.curebak` archives where `histories` is `undefined`), enforcing strict filename safety
 * and case-insensitive uniqueness to block NTFS/APFS duplicate-entry bijection bypasses.
 */
export function validateManifestHistoryEntries(rawHistories: unknown): CureBackupHistoryEntry[] {
  if (rawHistories === undefined) return [];
  if (!Array.isArray(rawHistories)) {
    throw new Error('备份清单 histories 字段格式无效');
  }
  const validated: CureBackupHistoryEntry[] = [];
  const seenLower = new Set<string>();

  for (const item of rawHistories) {
    if (!item || typeof item !== 'object') {
      throw new Error('备份清单包含无效的卡片历史记录条目');
    }
    const h = item as Partial<CureBackupHistoryEntry>;
    if (typeof h.fileName !== 'string' || !isValidHistoryArchiveFileName(h.fileName)) {
      throw new Error(`备份清单包含非法卡片历史文件名：${String(h.fileName ?? 'unknown')}`);
    }
    if (
      typeof h.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(h.sha256) ||
      typeof h.size !== 'number' ||
      !Number.isInteger(h.size) ||
      h.size < 0
    ) {
      throw new Error(`备份清单卡片历史摘要无效：${h.fileName}`);
    }
    const lower = h.fileName.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`备份清单包含重复或大小写冲突的卡片历史记录：${h.fileName}`);
    }
    seenLower.add(lower);
    validated.push({ fileName: h.fileName, size: h.size, sha256: h.sha256 });
  }
  return validated;
}

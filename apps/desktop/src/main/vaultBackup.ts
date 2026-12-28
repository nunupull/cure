/**
 * Single-file offline vault backup (`.curebak`) & integrity-verified atomic restore (`CURE-007` / `v0.5.0`).
 *
 * Design invariants:
 * 1. Consistent WAL snapshot: uses SQLite `VACUUM INTO` via `SqlitePool.backupTo`.
 * 2. Streaming O(1) memory: hashes & packs/unpacks `vault/cure.db`, `vault/blobs/*`, and
 *    `vault/history/*.jsonl` (50-revision card history & sync-conflict snapshots) in 64 KiB chunks.
 * 3. Cryptographic manifest verification before touching live data: verifies ZIP framing,
 *    bijection + case-insensitive uniqueness, every SHA-256 digest, `PRAGMA user_version`
 *    downgrade guard, and `PRAGMA quick_check` in an isolated staging directory.
 * 4. Atomic swap with `.pre-restore` rollback across `cure.db`, `blobs/`, and `history/`
 *    (remaining 100% backward-compatible with `v0.2.1`–`v0.4.0` `.curebak` archives).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  Unzip,
  UnzipInflate,
  UnzipPassThrough,
  Zip,
  ZipDeflate,
  ZipPassThrough,
  type AsyncZipOptions
} from 'fflate';
import type { VaultBackupCounts } from '../shared/ipc';
import { DB_MIGRATIONS } from './db/migrations';
import type { SqlitePool } from './db/pool';
import {
  collectVaultHistoryBackupEntries,
  isValidHistoryArchiveFileName,
  validateManifestHistoryEntries,
  type CureBackupHistoryEntry
} from './vaultBackupHistory';
import {
  BACKUP_CRYPTO_CHUNK_BYTES,
  DEFAULT_BACKUP_PBKDF2_ITERATIONS,
  ENCRYPTED_BACKUP_MAGIC,
  EncryptedBackupError,
  decryptCurebak2ToFile,
  encryptFileToCurebak2,
  isEncryptedVaultBackupFile,
  type BackupCryptoErrorCode
} from './vaultBackupCrypto';

export type { CureBackupHistoryEntry } from './vaultBackupHistory';
export {
  DEFAULT_BACKUP_PBKDF2_ITERATIONS,
  ENCRYPTED_BACKUP_MAGIC,
  EncryptedBackupError,
  isEncryptedVaultBackupFile,
  type BackupCryptoErrorCode
};
export const CURE_BACKUP_FORMAT = 'cure-vault-backup' as const;
export const CURE_BACKUP_FORMAT_VERSION = 1 as const;

const CHUNK_BYTES = 64 * 1024;
const MAX_BACKUP_ENTRIES = 20_000;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_ENTRY_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_EXTRACT_BYTES = 4 * 1024 * 1024 * 1024;
const TRANSIENT_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

function isSameOrInsideDir(parentDir: string, candidatePath: string): boolean {
  const normParent =
    process.platform === 'win32' ? path.resolve(parentDir).toLowerCase() : path.resolve(parentDir);
  const normCandidate =
    process.platform === 'win32' ? path.resolve(candidatePath).toLowerCase() : path.resolve(candidatePath);
  const rel = path.relative(normParent, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function renameWithRetry(
  src: string,
  dest: string,
  opts?: { attempts?: number; baseDelayMs?: number; renameImpl?: (from: string, to: string) => void }
): Promise<void> {
  const attempts = Math.max(1, opts?.attempts ?? 6);
  const baseDelayMs = Math.max(5, opts?.baseDelayMs ?? 25);
  const renameFn = opts?.renameImpl ?? fs.renameSync;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      renameFn(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? '';
      if (!TRANSIENT_FS_CODES.has(code) || i === attempts - 1) throw err;
      await new Promise<void>((r) => setTimeout(r, Math.min(200, baseDelayMs * 2 ** i)));
    }
  }
  throw lastErr;
}

const PRECOMPRESSED_EXT_RE =
  /\.(pdf|png|jpe?g|webp|gif|avif|mp4|webm|mov|mkv|mp3|m4a|aac|ogg|opus|flac|docx|pptx|xlsx|epub|zip|gz|tgz|bz2|xz|7z|rar|woff2?)$/i;
const PRECOMPRESSED_MIME_RE =
  /^(image\/(?!svg)|video\/|audio\/(?!x-wav)|application\/(pdf|zip|gzip|epub\+zip|vnd\.openxmlformats))/i;

export interface CureBackupBlobEntry {
  blobId: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
}

export interface CureBackupManifest {
  format: typeof CURE_BACKUP_FORMAT;
  formatVersion: typeof CURE_BACKUP_FORMAT_VERSION;
  appVersion: string;
  createdAt: number;
  schemaVersion: number;
  database: { entryPath: 'vault/cure.db'; size: number; sha256: string };
  counts: VaultBackupCounts;
  blobs: CureBackupBlobEntry[];
  histories?: CureBackupHistoryEntry[];
}

function shouldStoreUncompressed(filename: string, mime: string): boolean {
  return PRECOMPRESSED_EXT_RE.test(filename) || PRECOMPRESSED_MIME_RE.test(mime);
}

async function hashFileSha256(filePath: string): Promise<{ sha256: string; size: number }> {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: CHUNK_BYTES })) {
    const buf = chunk as Buffer;
    hash.update(buf);
    size += buf.byteLength;
  }
  return { sha256: hash.digest('hex'), size };
}

async function streamFileIntoZipEntry(
  filePath: string,
  entry: ZipPassThrough | ZipDeflate,
  expectedSha256: string,
  expectedSize: number,
  label: string
): Promise<void> {
  const hash = crypto.createHash('sha256');
  let total = 0;
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: CHUNK_BYTES })) {
    const buf = chunk as Buffer;
    hash.update(buf);
    total += buf.byteLength;
    entry.push(buf, false);
  }
  entry.push(new Uint8Array(0), true);
  if (total !== expectedSize || hash.digest('hex') !== expectedSha256) {
    throw new Error(`打包过程中文件发生变更或摘要不匹配：${label}`);
  }
}

function verifyZipFramingOnDisk(archivePath: string): number {
  if (!fs.existsSync(archivePath)) throw new Error('备份归档文件不存在');
  const stat = fs.statSync(archivePath);
  if (!stat.isFile() || stat.size < 22) {
    throw new Error('无效的备份文件：文件为空或不是标准归档格式');
  }
  const fd = fs.openSync(archivePath, 'r');
  try {
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    if (head[0] !== 0x50 || head[1] !== 0x4b || head[2] !== 0x03 || head[3] !== 0x04) {
      throw new Error('无效的备份文件：未检测到 ZIP 文件头签名');
    }
    const tailLen = Math.min(stat.size, 65_558);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
    let foundEocd = false;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        foundEocd = true;
        break;
      }
    }
    if (!foundEocd) throw new Error('备份文件不完整或已截断：缺少归档目录结尾签名');
    return stat.size;
  } finally {
    fs.closeSync(fd);
  }
}

function countTableRows(db: DatabaseSync, table: string, where = ''): number {
  const exists = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | undefined;
  if (!exists?.name) return 0;
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt FROM ${table}${where ? ` WHERE ${where}` : ''}`)
    .get() as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export async function exportVaultBackupFile(params: {
  db: Pick<SqlitePool, 'backupTo'>;
  blobsDir: string;
  historyDir?: string;
  destPath: string;
  appVersion: string;
  passphrase?: string;
  pbkdf2Iterations?: number;
}): Promise<{ archiveBytes: number; manifest: CureBackupManifest; encrypted: boolean }> {
  const { db, blobsDir, appVersion } = params;
  const rawPassphrase = params.passphrase ?? '';
  const shouldEncrypt = rawPassphrase.length > 0;
  if (shouldEncrypt && rawPassphrase.length < 8) {
    throw new EncryptedBackupError('PASSPHRASE_TOO_SHORT', '备份加密口令至少需要 8 个字符');
  }
  const historyDir = params.historyDir
    ? path.resolve(params.historyDir)
    : path.join(path.dirname(path.resolve(blobsDir)), 'history');
  const destPath = path.resolve(params.destPath);
  if (isSameOrInsideDir(blobsDir, destPath) || isSameOrInsideDir(historyDir, destPath)) {
    throw new Error('备份归档不能保存在应用内部附件或历史目录中');
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-export-stage-'));
  const stagedDbPath = path.join(stageDir, 'cure.db');
  const tmpArchivePath = `${destPath}.tmp-${crypto.randomUUID().slice(0, 8)}`;

  try {
    await db.backupTo(stagedDbPath);

    let schemaVersion = 0;
    let counts: VaultBackupCounts;
    const manifestBlobs: CureBackupBlobEntry[] = [];
    let missingRemoteBlobs = 0;

    const stagedDb = new DatabaseSync(stagedDbPath);
    try {
      stagedDb.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;');
      const qc = stagedDb.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
      if (qc?.quick_check !== 'ok') {
        throw new Error(`导出的数据库快照自检未通过：${String(qc?.quick_check ?? 'unknown')}`);
      }
      const verRow = stagedDb.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      schemaVersion = Number(verRow?.user_version ?? 0);

      stagedDb.exec(
        "DELETE FROM vault_meta WHERE key = 'device_id' OR key LIKE '%token%' OR key LIKE '%secret%'; UPDATE vault_meta SET value = '0' WHERE key = 'sync_enabled';"
      );

      const blobRows = stagedDb
        .prepare('SELECT blob_id, mime, size, filename, local_present FROM blobs ORDER BY blob_id ASC')
        .all() as Array<{ blob_id: string; mime: string; size: number; filename: string; local_present: number }>;

      for (const row of blobRows) {
        const blobId = String(row.blob_id ?? '').trim().toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(blobId)) {
          throw new Error(`检测到非法附件标识：${String(row.blob_id)}`);
        }
        const localFile = path.join(blobsDir, blobId);
        if (fs.existsSync(localFile) && fs.statSync(localFile).isFile()) {
          const { sha256, size } = await hashFileSha256(localFile);
          if (sha256 !== blobId) {
            throw new Error(`本地附件「${row.filename}」(${blobId.slice(0, 12)}) 内容摘要与标识不一致，已中止导出`);
          }
          stagedDb.prepare('UPDATE blobs SET local_present = 1, size = ? WHERE blob_id = ?').run(size, row.blob_id);
          manifestBlobs.push({
            blobId,
            filename: String(row.filename || blobId),
            mime: String(row.mime || 'application/octet-stream'),
            size,
            sha256
          });
        } else if (Number(row.local_present) === 1) {
          throw new Error(`本地附件文件缺失：「${row.filename}」(${blobId.slice(0, 12)})，无法生成完整备份`);
        } else {
          missingRemoteBlobs += 1;
        }
      }

      counts = {
        desks: countTableRows(stagedDb, 'desks', 'deleted_at_hlc IS NULL'),
        folios: countTableRows(stagedDb, 'folios', 'deleted_at_hlc IS NULL'),
        placements: countTableRows(stagedDb, 'placements', 'deleted_at_hlc IS NULL'),
        threads: countTableRows(stagedDb, 'threads', 'deleted_at_hlc IS NULL'),
        leaves: countTableRows(stagedDb, 'leaves', 'deleted_at_hlc IS NULL'),
        yjsUpdates: countTableRows(stagedDb, 'yjs_updates'),
        sources: countTableRows(stagedDb, 'sources', 'deleted_at_hlc IS NULL'),
        annotations: countTableRows(stagedDb, 'annotations', 'deleted_at_hlc IS NULL'),
        inkStrokes: countTableRows(stagedDb, 'ink_strokes', 'deleted_at_hlc IS NULL'),
        ocrPages: countTableRows(stagedDb, 'source_page_ocr'),
        blobs: manifestBlobs.length,
        missingRemoteBlobs
      };
    } finally {
      stagedDb.close();
    }

    const stagedHistoryDir = path.join(stageDir, 'history');
    fs.mkdirSync(stagedHistoryDir, { recursive: true });
    const rawHistoryEntries = await collectVaultHistoryBackupEntries(historyDir);
    const manifestHistories: CureBackupHistoryEntry[] = [];
    for (const h of rawHistoryEntries) {
      const srcHist = path.join(historyDir, h.fileName);
      const stagedHist = path.join(stagedHistoryDir, h.fileName);
      fs.copyFileSync(srcHist, stagedHist);
      const snapDigest = await hashFileSha256(stagedHist);
      manifestHistories.push({ fileName: h.fileName, size: snapDigest.size, sha256: snapDigest.sha256 });
    }

    const dbDigest = await hashFileSha256(stagedDbPath);
    const manifest: CureBackupManifest = {
      format: CURE_BACKUP_FORMAT,
      formatVersion: CURE_BACKUP_FORMAT_VERSION,
      appVersion,
      createdAt: Date.now(),
      schemaVersion,
      database: { entryPath: 'vault/cure.db', size: dbDigest.size, sha256: dbDigest.sha256 },
      counts,
      blobs: manifestBlobs,
      histories: manifestHistories
    };

    const zipOutPath = shouldEncrypt ? path.join(stageDir, 'plain.curebak.zip') : tmpArchivePath;
    const outFd = fs.openSync(zipOutPath, 'w');
    let zipError: Error | null = null;
    try {
      const zip = new Zip((err, chunk) => {
        if (err) { zipError = err; return; }
        fs.writeSync(outFd, chunk);
      });

      const manifestEntry = new ZipDeflate('manifest.json', { level: 6 } satisfies AsyncZipOptions);
      zip.add(manifestEntry);
      manifestEntry.push(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), true);
      if (zipError) throw zipError;

      const dbEntry = new ZipDeflate('vault/cure.db', { level: 6 } satisfies AsyncZipOptions);
      zip.add(dbEntry);
      await streamFileIntoZipEntry(stagedDbPath, dbEntry, dbDigest.sha256, dbDigest.size, 'vault/cure.db');
      if (zipError) throw zipError;

      for (const blob of manifestBlobs) {
        const entryName = `vault/blobs/${blob.blobId}`;
        const blobEntry = shouldStoreUncompressed(blob.filename, blob.mime)
          ? new ZipPassThrough(entryName)
          : new ZipDeflate(entryName, { level: 6 } satisfies AsyncZipOptions);
        zip.add(blobEntry);
        await streamFileIntoZipEntry(path.join(blobsDir, blob.blobId), blobEntry, blob.sha256, blob.size, blob.filename);
        if (zipError) throw zipError;
      }

      for (const hist of manifestHistories) {
        const entryName = `vault/history/${hist.fileName}`;
        const histEntry = new ZipDeflate(entryName, { level: 6 } satisfies AsyncZipOptions);
        zip.add(histEntry);
        await streamFileIntoZipEntry(path.join(stagedHistoryDir, hist.fileName), histEntry, hist.sha256, hist.size, entryName);
        if (zipError) throw zipError;
      }

      zip.end();
      if (zipError) throw zipError;
      fs.fsyncSync(outFd);
    } finally {
      fs.closeSync(outFd);
    }

    if (shouldEncrypt) {
      await encryptFileToCurebak2({
        srcZipPath: zipOutPath,
        destPath: tmpArchivePath,
        passphrase: rawPassphrase,
        iterations: params.pbkdf2Iterations
      });
    }

    await renameWithRetry(tmpArchivePath, destPath);
    return { archiveBytes: fs.statSync(destPath).size, manifest, encrypted: shouldEncrypt };
  } catch (err) {
    try { fs.rmSync(tmpArchivePath, { force: true }); } catch {}
    throw err;
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
  }
}

function validateSafeEntryPath(entryName: string): string {
  const norm = entryName.replace(/\\/g, '/').trim();
  if (
    !norm ||
    norm.startsWith('/') ||
    norm.includes('\0') ||
    /^[A-Za-z]:/.test(norm) ||
    norm.split('/').some((seg) => seg === '..' || seg === '.')
  ) {
    throw new Error(`备份归档包含不安全路径条目：${entryName}`);
  }
  if (norm === 'manifest.json' || norm === 'vault/cure.db' || /^vault\/blobs\/[a-f0-9]{64}$/.test(norm)) {
    return norm;
  }
  if (norm.startsWith('vault/history/')) {
    const histName = norm.slice('vault/history/'.length);
    if (isValidHistoryArchiveFileName(histName)) return norm;
    throw new Error(`备份归档包含非法卡片历史路径条目：${entryName}`);
  }
  throw new Error(`备份归档包含未知条目：${entryName}`);
}

function parseAndValidateManifest(rawJson: string): CureBackupManifest {
  let parsed: unknown;
  try { parsed = JSON.parse(rawJson); } catch {
    throw new Error('备份清单 manifest.json 损坏，无法解析');
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('备份清单格式无效');
  const m = parsed as Partial<CureBackupManifest>;
  if (m.format !== CURE_BACKUP_FORMAT || m.formatVersion !== CURE_BACKUP_FORMAT_VERSION) {
    throw new Error(`不支持的备份归档格式或版本（${String(m.format ?? 'unknown')} v${String(m.formatVersion ?? '?')}）`);
  }
  if (
    !m.database ||
    m.database.entryPath !== 'vault/cure.db' ||
    typeof m.database.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(m.database.sha256) ||
    typeof m.database.size !== 'number' ||
    m.database.size < 0
  ) {
    throw new Error('备份清单缺少合法的数据库 SHA-256 摘要信息');
  }
  if (!Array.isArray(m.blobs) || !m.counts || typeof m.counts !== 'object') {
    throw new Error('备份清单缺少附件或实体统计清单');
  }
  const seenBlobIds = new Set<string>();
  for (const b of m.blobs) {
    if (!b || typeof b.blobId !== 'string' || !/^[a-f0-9]{64}$/.test(b.blobId) || b.sha256 !== b.blobId || typeof b.size !== 'number' || b.size < 0) {
      throw new Error(`备份清单包含无效附件摘要记录：${String(b?.blobId ?? 'unknown')}`);
    }
    if (seenBlobIds.has(b.blobId)) {
      throw new Error(`备份清单包含重复附件记录：${b.blobId.slice(0, 12)}`);
    }
    seenBlobIds.add(b.blobId);
  }
  const validatedHistories = validateManifestHistoryEntries(m.histories);
  return { ...(m as CureBackupManifest), ...(m.histories !== undefined ? { histories: validatedHistories } : {}) };
}

function verifyCurebak2HeaderIntegrity(archivePath: string): void {
  const st = fs.statSync(archivePath);
  if (!st.isFile() || st.size < 69) {
    throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份归档不完整或文件头已损坏');
  }
  const fd = fs.openSync(archivePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(41);
    const got = fs.readSync(fd, buf, 0, 41, 0);
    if (got !== 41) {
      throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份文件头读取失败');
    }
    if (buf[9] !== 0 || buf[10] !== 0 || buf[11] !== 0) {
      throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份文件头保留字段已损坏或被篡改');
    }
    const chunkMax = buf.readUInt32BE(16);
    const firstPlainLen = buf.readUInt32BE(36);
    const firstIsFinal = buf.readUInt8(40);
    if (
      chunkMax !== BACKUP_CRYPTO_CHUNK_BYTES ||
      (firstIsFinal === 0 && firstPlainLen !== chunkMax) ||
      (firstIsFinal === 1 && firstPlainLen > chunkMax)
    ) {
      throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份分块大小参数与首块长度不一致');
    }
  } finally {
    fs.closeSync(fd);
  }
}

export async function extractAndVerifyVaultBackup(
  archivePath: string,
  extractDir: string,
  options?: { passphrase?: string }
): Promise<CureBackupManifest> {
  if (isEncryptedVaultBackupFile(archivePath)) {
    verifyCurebak2HeaderIntegrity(archivePath);
    const decDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-dec-bak-'));
    const decZip = path.join(decDir, 'decrypted.curebak.zip');
    try {
      await decryptCurebak2ToFile({
        srcEncryptedPath: archivePath,
        destZipPath: decZip,
        passphrase: options?.passphrase
      });
      return await extractAndVerifyVaultBackup(decZip, extractDir);
    } finally {
      try { fs.rmSync(decDir, { recursive: true, force: true }); } catch {}
    }
  }
  verifyZipFramingOnDisk(archivePath);
  fs.mkdirSync(path.join(extractDir, 'vault', 'blobs'), { recursive: true });
  fs.mkdirSync(path.join(extractDir, 'vault', 'history'), { recursive: true });

  const recordedDigests = new Map<string, { sha256: string; size: number }>();
  const recordedLowerPaths = new Set<string>();
  const manifestChunks: Buffer[] = [];
  let entryCount = 0;
  let startedCount = 0;
  let finishedCount = 0;
  let totalExtractedBytes = 0;
  let activeFd: number | null = null;
  let streamError: Error | null = null;

  try {
    const unzip = new Unzip((file) => {
      if (streamError) return;
      entryCount += 1;
      if (entryCount > MAX_BACKUP_ENTRIES) {
        streamError = new Error('备份归档条目数量超出安全上限');
        return;
      }
      if (file.name.endsWith('/')) {
        const cleanDir = file.name.replace(/\\/g, '/').trim().replace(/\/+$/, '');
        if (cleanDir !== 'vault' && cleanDir !== 'vault/blobs' && cleanDir !== 'vault/history') {
          streamError = new Error(`备份归档包含不安全或未知目录条目：${file.name}`);
        }
        return;
      }
      let normName: string;
      try { normName = validateSafeEntryPath(file.name); } catch (e) {
        streamError = e instanceof Error ? e : new Error(String(e));
        return;
      }
      const lowerKey = normName.toLowerCase();
      if (recordedDigests.has(normName) || recordedLowerPaths.has(lowerKey)) {
        streamError = new Error(`备份归档包含重复或大小写冲突条目：${normName}`);
        return;
      }
      recordedLowerPaths.add(lowerKey);

      startedCount += 1;
      const isManifest = normName === 'manifest.json';
      const outPath = path.join(extractDir, ...normName.split('/'));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const fd = isManifest ? null : fs.openSync(outPath, 'w');
      activeFd = fd;
      const hash = crypto.createHash('sha256');
      let entryBytes = 0;

      file.ondata = (err, dat, final) => {
        if (streamError) return;
        if (err) {
          streamError = new Error(`解压条目 ${normName} 失败：${err.message}`);
          if (fd !== null) { try { fs.closeSync(fd); } catch {} activeFd = null; }
          return;
        }
        entryBytes += dat.byteLength;
        totalExtractedBytes += dat.byteLength;
        const maxEntry = isManifest ? MAX_MANIFEST_BYTES : MAX_SINGLE_ENTRY_BYTES;
        if (entryBytes > maxEntry || totalExtractedBytes > MAX_TOTAL_EXTRACT_BYTES) {
          streamError = new Error(`备份条目体积超出安全上限：${normName}`);
          if (fd !== null) { try { fs.closeSync(fd); } catch {} activeFd = null; }
          return;
        }
        hash.update(dat);
        if (isManifest) manifestChunks.push(Buffer.from(dat));
        else if (fd !== null && dat.byteLength > 0) fs.writeSync(fd, dat);
        if (final) {
          if (fd !== null) { fs.closeSync(fd); activeFd = null; }
          recordedDigests.set(normName, { sha256: hash.digest('hex'), size: entryBytes });
          finishedCount += 1;
        }
      };
      try { file.start(); } catch (e) {
        if (fd !== null) { try { fs.closeSync(fd); } catch {} activeFd = null; }
        streamError = new Error(`不支持的归档压缩算法或损坏条目 (${normName})：${e instanceof Error ? e.message : String(e)}`);
      }
    });
    unzip.register(UnzipPassThrough);
    unzip.register(UnzipInflate);

    for await (const chunk of fs.createReadStream(archivePath, { highWaterMark: CHUNK_BYTES })) {
      unzip.push(chunk as Uint8Array, false);
      if (streamError) throw streamError;
    }
    unzip.push(new Uint8Array(0), true);
    if (streamError) throw streamError;
  } finally {
    if (activeFd !== null) { try { fs.closeSync(activeFd); } catch {} }
  }

  if (startedCount === 0 || startedCount !== finishedCount) {
    throw new Error('备份归档结构不完整，存在未正常结束的条目');
  }
  if (!recordedDigests.has('manifest.json')) throw new Error('备份归档缺少 manifest.json 清单');

  const manifest = parseAndValidateManifest(Buffer.concat(manifestChunks).toString('utf8'));
  const dbRecord = recordedDigests.get('vault/cure.db');
  if (!dbRecord) throw new Error('备份归档缺少 vault/cure.db 数据库文件');
  if (dbRecord.size !== manifest.database.size || dbRecord.sha256 !== manifest.database.sha256) {
    throw new Error('数据库文件 SHA-256 摘要校验未通过，备份归档可能已损坏或被篡改');
  }

  const declaredEntries = new Set<string>(['manifest.json', 'vault/cure.db']);
  for (const blob of manifest.blobs) {
    const entryKey = `vault/blobs/${blob.blobId}`;
    declaredEntries.add(entryKey);
    const rec = recordedDigests.get(entryKey);
    if (!rec) throw new Error(`备份归档缺少清单声明的附件：${blob.filename} (${blob.blobId.slice(0, 12)})`);
    if (rec.size !== blob.size || rec.sha256 !== blob.sha256) {
      throw new Error(`附件「${blob.filename}」(${blob.blobId.slice(0, 12)}) SHA-256 摘要校验失败`);
    }
  }
  for (const hist of manifest.histories ?? []) {
    const entryKey = `vault/history/${hist.fileName}`;
    declaredEntries.add(entryKey);
    const rec = recordedDigests.get(entryKey);
    if (!rec) throw new Error(`备份归档缺少清单声明的卡片历史记录：${hist.fileName}`);
    if (rec.size !== hist.size || rec.sha256 !== hist.sha256) {
      throw new Error(`卡片历史记录「${hist.fileName}」SHA-256 摘要校验失败`);
    }
  }
  for (const [entryKey, rec] of recordedDigests) {
    if (!declaredEntries.has(entryKey)) {
      throw new Error(`备份归档包含清单未声明的条目：${entryKey}`);
    }
    if (entryKey.startsWith('vault/blobs/')) {
      const expectedBlobId = entryKey.slice('vault/blobs/'.length);
      if (rec.sha256 !== expectedBlobId) {
        throw new Error(`附件条目内容与标识不一致：${expectedBlobId.slice(0, 12)}`);
      }
    }
  }

  const maxSupportedSchema = DB_MIGRATIONS.reduce((mx, m) => Math.max(mx, m.version), 0);
  const checkDb = new DatabaseSync(path.join(extractDir, 'vault', 'cure.db'), { readOnly: true });
  try {
    const verRow = checkDb.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const backupSchemaVer = Number(verRow?.user_version ?? 0);
    if (backupSchemaVer > maxSupportedSchema) {
      throw new Error(`备份数据库版本 (v${backupSchemaVer}) 高于当前客户端支持版本 (v${maxSupportedSchema})，请先升级 Cure 客户端后再恢复`);
    }
    const qc = checkDb.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    if (qc?.quick_check !== 'ok') {
      throw new Error(`备份数据库完整性自检未通过：${String(qc?.quick_check ?? 'corrupted')}`);
    }
  } finally {
    checkDb.close();
  }

  return manifest;
}

export async function inspectVaultBackupFile(
  archivePath: string,
  options?: { passphrase?: string }
): Promise<CureBackupManifest> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-verify-bak-'));
  try {
    return await extractAndVerifyVaultBackup(archivePath, tempDir, options);
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

export async function restoreVaultBackupFile(params: {
  archivePath: string;
  vaultDir: string;
  targetDbFileName?: string;
  stopLiveServices: () => Promise<void>;
  reopenLiveServices: () => Promise<void>;
  passphrase?: string;
  preverifiedStagingDir?: string;
  preverifiedManifest?: CureBackupManifest;
  renameImpl?: (from: string, to: string) => void;
}): Promise<CureBackupManifest> {
  const vaultDir = path.resolve(params.vaultDir);
  const resolvedArchive = path.resolve(params.archivePath);
  if (isSameOrInsideDir(vaultDir, resolvedArchive)) {
    throw new Error('请先将备份归档移出当前应用内部文库目录后再执行恢复');
  }
  fs.mkdirSync(vaultDir, { recursive: true });

  const stagingDir =
    params.preverifiedStagingDir ??
    path.join(vaultDir, `.restore-staging-${crypto.randomUUID().slice(0, 8)}`);
  const backupHoldDir = path.join(vaultDir, `.pre-restore-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`);

  let manifest: CureBackupManifest;
  try {
    manifest =
      params.preverifiedManifest && params.preverifiedStagingDir
        ? params.preverifiedManifest
        : await extractAndVerifyVaultBackup(params.archivePath, stagingDir, {
            passphrase: params.passphrase
          });
  } catch (err) {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    throw err;
  }

  await params.stopLiveServices();

  fs.mkdirSync(backupHoldDir, { recursive: true });
  const dbFileName = params.targetDbFileName?.trim() || 'cure.db';
  if (dbFileName.includes('/') || dbFileName.includes('\\') || dbFileName === '.' || dbFileName === '..') {
    throw new Error(`非法的目标数据库文件名：${dbFileName}`);
  }
  const liveDbFiles = [dbFileName, `${dbFileName}-wal`, `${dbFileName}-shm`];
  const liveBlobsDir = path.join(vaultDir, 'blobs');
  const liveHistoryDir = path.join(vaultDir, 'history');
  const stagedHistoryDir = path.join(stagingDir, 'vault', 'history');

  const doRename = (from: string, to: string) => renameWithRetry(from, to, { renameImpl: params.renameImpl });

  const rollbackToHold = async (): Promise<void> => {
    for (const f of liveDbFiles) {
      try { fs.rmSync(path.join(vaultDir, f), { force: true }); } catch {}
      const held = path.join(backupHoldDir, f);
      if (fs.existsSync(held)) await doRename(held, path.join(vaultDir, f));
    }
    try { fs.rmSync(liveBlobsDir, { recursive: true, force: true }); } catch {}
    const heldBlobs = path.join(backupHoldDir, 'blobs');
    if (fs.existsSync(heldBlobs)) await doRename(heldBlobs, liveBlobsDir);

    try { fs.rmSync(liveHistoryDir, { recursive: true, force: true }); } catch {}
    const heldHistory = path.join(backupHoldDir, 'history');
    if (fs.existsSync(heldHistory)) await doRename(heldHistory, liveHistoryDir);
  };

  try {
    for (const f of liveDbFiles) {
      const src = path.join(vaultDir, f);
      if (fs.existsSync(src)) await doRename(src, path.join(backupHoldDir, f));
    }
    if (fs.existsSync(liveBlobsDir)) await doRename(liveBlobsDir, path.join(backupHoldDir, 'blobs'));
    if (fs.existsSync(liveHistoryDir)) await doRename(liveHistoryDir, path.join(backupHoldDir, 'history'));

    await doRename(path.join(stagingDir, 'vault', 'cure.db'), path.join(vaultDir, dbFileName));
    await doRename(path.join(stagingDir, 'vault', 'blobs'), liveBlobsDir);
    if (fs.existsSync(stagedHistoryDir)) {
      await doRename(stagedHistoryDir, liveHistoryDir);
    }
  } catch (swapErr) {
    await rollbackToHold();
    try { await params.reopenLiveServices(); } catch {}
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.rmSync(backupHoldDir, { recursive: true, force: true });
    } catch {}
    throw swapErr;
  }

  try {
    await params.reopenLiveServices();
  } catch (reopenErr) {
    try { await params.stopLiveServices(); } catch {}
    await rollbackToHold();
    await params.reopenLiveServices();
    throw reopenErr;
  } finally {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.rmSync(backupHoldDir, { recursive: true, force: true });
    } catch {}
  }

  return manifest;
}

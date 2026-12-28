/**
 * Streaming chunked AES-256-GCM encryption & decryption for `.curebak` vault archives (`CUREBAK2`).
 * - KDF: `PBKDF2-HMAC-SHA256` (210,000 iterations default, 16-byte random salt) -> 256-bit AES-GCM key.
 * - O(1) memory: processes multi-GiB archives in fixed 64 KiB chunks without whole-file buffering.
 * - Anti-truncation & anti-reordering: binds `("CUREBAK2" || chunkIndex_u64 || isFinal_u8 || plainLen_u32)`
 *   into AES-256-GCM AAD on every chunk and requires an authenticated `isFinal === 1` terminal chunk at EOF.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';

const pbkdf2Async = promisify(crypto.pbkdf2);

export const ENCRYPTED_BACKUP_MAGIC = 'CUREBAK2' as const;
export const DEFAULT_BACKUP_PBKDF2_ITERATIONS = 210_000 as const;
export const BACKUP_CRYPTO_CHUNK_BYTES = 64 * 1024;

const MAGIC_BUF = Buffer.from(ENCRYPTED_BACKUP_MAGIC, 'ascii');
const HEADER_BYTES = 36; // 8B magic + 1B alg(1) + 3B reserved + 4B iter + 4B chunkMax + 16B salt
const CHUNK_META_BYTES = 17; // 4B plainLen + 1B isFinal + 12B nonce
const GCM_TAG_BYTES = 16;
const MIN_PBKDF2_ITERS = 10_000;
const MAX_PBKDF2_ITERS = 5_000_000;
const MIN_CHUNK_BYTES = 4096;
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

export type BackupCryptoErrorCode =
  | 'PASSPHRASE_REQUIRED'
  | 'PASSPHRASE_TOO_SHORT'
  | 'DECRYPT_FAILED'
  | 'CORRUPT_ENCRYPTED_ARCHIVE';

export class EncryptedBackupError extends Error {
  readonly code: BackupCryptoErrorCode;
  constructor(code: BackupCryptoErrorCode, message: string) {
    super(message);
    this.name = 'EncryptedBackupError';
    this.code = code;
  }
}

function buildChunkAad(chunkIndex: bigint, isFinal: number, plainLen: number): Buffer {
  const aad = Buffer.allocUnsafe(21);
  MAGIC_BUF.copy(aad, 0);
  aad.writeBigUInt64BE(chunkIndex, 8);
  aad.writeUInt8(isFinal, 16);
  aad.writeUInt32BE(plainLen, 17);
  return aad;
}

function readExact(fd: number, buf: Buffer, length: number, position: number): number {
  let offset = 0;
  while (offset < length) {
    const n = fs.readSync(fd, buf, offset, length - offset, position + offset);
    if (n === 0) break;
    offset += n;
  }
  return offset;
}

export function isEncryptedVaultBackupFile(archivePath: string): boolean {
  if (!fs.existsSync(archivePath)) return false;
  let fd: number | null = null;
  try {
    const st = fs.statSync(archivePath);
    if (!st.isFile() || st.size < MAGIC_BUF.length) return false;
    fd = fs.openSync(archivePath, 'r');
    const head = Buffer.allocUnsafe(MAGIC_BUF.length);
    return readExact(fd, head, MAGIC_BUF.length, 0) === MAGIC_BUF.length && head.equals(MAGIC_BUF);
  } catch {
    return false;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

export async function encryptFileToCurebak2(params: {
  srcZipPath: string;
  destPath: string;
  passphrase: string;
  iterations?: number;
  chunkBytes?: number;
}): Promise<number> {
  if (!params.passphrase || params.passphrase.length < 8) {
    throw new EncryptedBackupError('PASSPHRASE_TOO_SHORT', '备份加密口令至少需要 8 个字符');
  }
  const iterations = Math.floor(params.iterations ?? DEFAULT_BACKUP_PBKDF2_ITERATIONS);
  if (iterations < MIN_PBKDF2_ITERS || iterations > MAX_PBKDF2_ITERS) {
    throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密迭代次数超出允许范围');
  }
  const chunkMax = Math.floor(params.chunkBytes ?? BACKUP_CRYPTO_CHUNK_BYTES);
  const salt = crypto.randomBytes(16);
  const key = await pbkdf2Async(Buffer.from(params.passphrase, 'utf8'), salt, iterations, 32, 'sha256');
  const totalPlainBytes = fs.statSync(params.srcZipPath).size;
  const inFd = fs.openSync(params.srcZipPath, 'r');
  const outFd = fs.openSync(params.destPath, 'w');

  try {
    const header = Buffer.alloc(HEADER_BYTES);
    MAGIC_BUF.copy(header, 0);
    header.writeUInt8(1, 8);
    header.writeUInt32BE(iterations, 12);
    header.writeUInt32BE(chunkMax, 16);
    salt.copy(header, 20);
    fs.writeSync(outFd, header);

    const readBuf = Buffer.allocUnsafe(chunkMax);
    const metaBuf = Buffer.allocUnsafe(CHUNK_META_BYTES);
    let pos = 0;
    let chunkIndex = 0n;

    while (true) {
      const toRead = Math.min(chunkMax, Math.max(0, totalPlainBytes - pos));
      const got = toRead > 0 ? readExact(inFd, readBuf, toRead, pos) : 0;
      pos += got;
      const isFinal = pos >= totalPlainBytes ? 1 : 0;
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(buildChunkAad(chunkIndex, isFinal, got));
      const ct = got > 0 ? Buffer.concat([cipher.update(readBuf.subarray(0, got)), cipher.final()]) : cipher.final();

      metaBuf.writeUInt32BE(got, 0);
      metaBuf.writeUInt8(isFinal, 4);
      nonce.copy(metaBuf, 5);
      fs.writeSync(outFd, metaBuf);
      if (ct.byteLength > 0) fs.writeSync(outFd, ct);
      fs.writeSync(outFd, cipher.getAuthTag());

      chunkIndex += 1n;
      if (isFinal === 1) break;
    }
    fs.fsyncSync(outFd);
  } finally {
    try { fs.closeSync(inFd); } catch {}
    try { fs.closeSync(outFd); } catch {}
  }
  return fs.statSync(params.destPath).size;
}

export async function decryptCurebak2ToFile(params: {
  srcEncryptedPath: string;
  destZipPath: string;
  passphrase?: string;
}): Promise<void> {
  if (!params.passphrase) {
    throw new EncryptedBackupError('PASSPHRASE_REQUIRED', '该备份归档已开启口令加密，请输入备份口令后再恢复');
  }
  const st = fs.statSync(params.srcEncryptedPath);
  if (!st.isFile() || st.size < HEADER_BYTES + CHUNK_META_BYTES + GCM_TAG_BYTES) {
    throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份归档不完整或文件头已损坏');
  }
  const inFd = fs.openSync(params.srcEncryptedPath, 'r');
  let outFd: number | null = null;
  try {
    const header = Buffer.allocUnsafe(HEADER_BYTES);
    if (readExact(inFd, header, HEADER_BYTES, 0) !== HEADER_BYTES || !header.subarray(0, 8).equals(MAGIC_BUF)) {
      throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '未识别的加密备份文件头');
    }
    const alg = header.readUInt8(8);
    const iterations = header.readUInt32BE(12);
    const chunkMax = header.readUInt32BE(16);
    if (alg !== 1 || iterations < MIN_PBKDF2_ITERS || iterations > MAX_PBKDF2_ITERS || chunkMax < MIN_CHUNK_BYTES || chunkMax > MAX_CHUNK_BYTES) {
      throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份参数不受支持或已损坏');
    }
    const key = await pbkdf2Async(Buffer.from(params.passphrase, 'utf8'), Buffer.from(header.subarray(20, 36)), iterations, 32, 'sha256');
    outFd = fs.openSync(params.destZipPath, 'w');
    const metaBuf = Buffer.allocUnsafe(CHUNK_META_BYTES);
    const ctBuf = Buffer.allocUnsafe(chunkMax);
    const tagBuf = Buffer.allocUnsafe(GCM_TAG_BYTES);
    let pos = HEADER_BYTES;
    let chunkIndex = 0n;
    let sawFinal = false;

    while (pos < st.size) {
      if (readExact(inFd, metaBuf, CHUNK_META_BYTES, pos) !== CHUNK_META_BYTES) {
        throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份分块头部已截断');
      }
      pos += CHUNK_META_BYTES;
      const plainLen = metaBuf.readUInt32BE(0);
      const isFinal = metaBuf.readUInt8(4);
      if (plainLen > chunkMax || (isFinal !== 0 && isFinal !== 1)) {
        throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份分块长度或结束标记非法');
      }
      if (plainLen > 0 && readExact(inFd, ctBuf, plainLen, pos) !== plainLen) {
        throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份密文数据已截断');
      }
      pos += plainLen;
      if (readExact(inFd, tagBuf, GCM_TAG_BYTES, pos) !== GCM_TAG_BYTES) {
        throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份认证标签已截断');
      }
      pos += GCM_TAG_BYTES;
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, metaBuf.subarray(5, 17));
        decipher.setAAD(buildChunkAad(chunkIndex, isFinal, plainLen));
        decipher.setAuthTag(tagBuf);
        const plain = plainLen > 0 ? Buffer.concat([decipher.update(ctBuf.subarray(0, plainLen)), decipher.final()]) : decipher.final();
        if (plain.byteLength > 0) fs.writeSync(outFd, plain);
      } catch {
        throw new EncryptedBackupError('DECRYPT_FAILED', '备份口令不正确，或加密备份文件已被篡改');
      }
      chunkIndex += 1n;
      if (isFinal === 1) { sawFinal = true; break; }
    }
    if (!sawFinal || pos !== st.size) {
      throw new EncryptedBackupError('CORRUPT_ENCRYPTED_ARCHIVE', '加密备份归档缺少完整结尾认证块或包含多余尾部字节');
    }
    fs.fsyncSync(outFd);
  } catch (err) {
    if (outFd !== null) { try { fs.closeSync(outFd); outFd = null; } catch {} }
    try { fs.rmSync(params.destZipPath, { force: true }); } catch {}
    throw err;
  } finally {
    try { fs.closeSync(inFd); } catch {}
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} }
  }
}

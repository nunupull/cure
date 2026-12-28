/**
 * Shared E2EE op/blob cryptographic wrappers (supporting multi-epoch keyrings), SHA-256 CAS
 * verification, skip-set matching, and deterministic HLC op deduplication/sequencing.
 */

import type { SequencedOp, SyncPushOp } from './contracts';
import {
  base64ToBytes,
  bytesToBase64,
  computeBlobLookupId,
  decryptPayload,
  encryptPayload,
  normalizeVaultKeyring,
  type VaultKeyringInput
} from './e2ee';
import { WebDavSyncError, computeSha256Hex } from './webdavTypes';

export type BatchSkipSetInput =
  | ReadonlySet<string>
  | Record<string, ReadonlySet<string> | readonly string[]>
  | undefined;

export function isBatchKeySkipped(
  devId: string,
  batchKey: string,
  skipBatchKeys: BatchSkipSetInput
): boolean {
  if (!skipBatchKeys) return false;
  if ('has' in skipBatchKeys && typeof skipBatchKeys.has === 'function') {
    return skipBatchKeys.has(batchKey) || skipBatchKeys.has(`${devId}/${batchKey}`);
  }
  const rec = skipBatchKeys as Record<string, ReadonlySet<string> | readonly string[] | undefined>;
  const entry = rec[devId];
  if (!entry) return false;
  return Array.isArray(entry)
    ? entry.includes(batchKey)
    : (entry as ReadonlySet<string>).has(batchKey);
}

export function extractMaxHlcWallMs(ops: readonly SyncPushOp[]): number {
  let maxWallMs = 0;
  for (const op of ops) {
    const colonIdx = op.hlc.indexOf(':');
    if (colonIdx > 0) {
      const parsedWall = Number.parseInt(op.hlc.slice(0, colonIdx), 10);
      if (Number.isFinite(parsedWall) && parsedWall > maxWallMs) {
        maxWallMs = parsedWall;
      }
    }
  }
  return maxWallMs;
}

export async function encryptVaultOutboundOps(
  ops: SyncPushOp[],
  keysInput: VaultKeyringInput
): Promise<SyncPushOp[]> {
  const keyring = normalizeVaultKeyring(keysInput);
  if (!keyring) return ops;
  const primary = keyring.primary;
  return Promise.all(
    ops.map(async (op) => {
      if (op.encryptionMode === 'e2ee') return op;
      const enc = await encryptPayload(primary.encKey, base64ToBytes(op.payload));
      return {
        ...op,
        encryptionMode: 'e2ee' as const,
        keyId: primary.keyId,
        nonce: enc.nonce,
        payload: enc.ciphertext
      };
    })
  );
}

export async function decryptVaultInboundOps(
  ops: SyncPushOp[],
  keysInput: VaultKeyringInput,
  providerLabel: string
): Promise<SyncPushOp[]> {
  const keyring = normalizeVaultKeyring(keysInput);
  const out: SyncPushOp[] = [];
  for (const op of ops) {
    if (op.encryptionMode === 'e2ee') {
      if (!keyring || !op.nonce) {
        throw new WebDavSyncError(
          'E2EE_REQUIRED',
          `远端 ${providerLabel} 包含端到端加密记录，请在同步设置中开启加密并输入对应口令`
        );
      }
      if (op.keyId) {
        const matched = keyring.byKeyId.get(op.keyId);
        if (!matched) {
          throw new WebDavSyncError(
            'E2EE_KEY_MISMATCH',
            `加密口令或盐值不匹配（远端指纹 ${op.keyId}，当前本机指纹 ${keyring.primary.keyId}）`
          );
        }
        try {
          const plain = await decryptPayload(matched.encKey, op.nonce, op.payload);
          out.push({
            ...op,
            encryptionMode: 'none',
            keyId: null,
            nonce: null,
            payload: bytesToBase64(plain)
          });
        } catch {
          throw new WebDavSyncError('E2EE_DECRYPT_FAILED', '端到端加密口令不正确或远端密文已被篡改');
        }
      } else {
        let decrypted: Uint8Array | null = null;
        for (const candidate of keyring.allKeys) {
          try {
            decrypted = await decryptPayload(candidate.encKey, op.nonce, op.payload);
            break;
          } catch {
            // try older key in keyring
          }
        }
        if (!decrypted) {
          throw new WebDavSyncError('E2EE_DECRYPT_FAILED', '端到端加密口令不正确或远端密文已被篡改');
        }
        out.push({
          ...op,
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: bytesToBase64(decrypted)
        });
      }
    } else {
      out.push(op);
    }
  }
  return out;
}

export function dedupeAndSequenceInboundOps(
  rawCollected: ReadonlyArray<{ op: SyncPushOp; createdAt: number }>,
  baseSeq = 0
): SequencedOp[] {
  const byClientOpId = new Map<string, { op: SyncPushOp; createdAt: number }>();
  for (const entry of rawCollected) {
    if (!byClientOpId.has(entry.op.clientOpId)) {
      byClientOpId.set(entry.op.clientOpId, entry);
    }
  }
  const sorted = [...byClientOpId.values()].sort((a, b) => {
    if (a.op.hlc !== b.op.hlc) return a.op.hlc < b.op.hlc ? -1 : 1;
    return a.op.clientOpId < b.op.clientOpId ? -1 : a.op.clientOpId > b.op.clientOpId ? 1 : 0;
  });
  return sorted.map((entry, idx) => ({
    ...entry.op,
    seq: baseSeq + idx + 1,
    serverTime: entry.createdAt
  }));
}

export async function resolveCasBlobLookupNames(
  plainBlobId: string,
  keysInput: VaultKeyringInput,
  opaqueE2eeBlobIds: boolean
): Promise<{
  expectedSha: string;
  primaryName: string;
  fallbackNames: string[];
  legacyPlainFallback: string | null;
}> {
  const expectedSha = plainBlobId.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
    throw new WebDavSyncError('BLOB_HASH_MISMATCH', `无效的附件 SHA-256 标识：${plainBlobId}`);
  }
  const keyring = normalizeVaultKeyring(keysInput);
  if (keyring && opaqueE2eeBlobIds) {
    const hmacNames = await Promise.all(
      keyring.allKeys.map((k) => computeBlobLookupId(k.macKey, expectedSha))
    );
    const primaryName = hmacNames[0]!;
    const fallbackNames = [...hmacNames.slice(1), expectedSha];
    return { expectedSha, primaryName, fallbackNames, legacyPlainFallback: expectedSha };
  }
  return { expectedSha, primaryName: expectedSha, fallbackNames: [], legacyPlainFallback: null };
}

export async function packCasBlobForUpload(
  expectedSha: string,
  plainBytes: Uint8Array,
  keysInput: VaultKeyringInput
): Promise<Uint8Array> {
  const localSha = await computeSha256Hex(plainBytes);
  if (localSha !== expectedSha) {
    throw new WebDavSyncError(
      'BLOB_HASH_MISMATCH',
      `本地附件摘要不匹配（期望 ${expectedSha}，实际 ${localSha}）`
    );
  }
  const keyring = normalizeVaultKeyring(keysInput);
  if (!keyring) return plainBytes;

  const enc = await encryptPayload(keyring.primary.encKey, plainBytes);
  const nonceBytes = base64ToBytes(enc.nonce);
  const ctBytes = base64ToBytes(enc.ciphertext);
  const uploadBytes = new Uint8Array(nonceBytes.byteLength + ctBytes.byteLength);
  uploadBytes.set(nonceBytes, 0);
  uploadBytes.set(ctBytes, nonceBytes.byteLength);
  return uploadBytes;
}

export async function unpackAndVerifyCasBlobDownload(
  expectedSha: string,
  rawBody: Uint8Array,
  keysInput: VaultKeyringInput,
  providerLabel: string
): Promise<Uint8Array> {
  const keyring = normalizeVaultKeyring(keysInput);
  let plainBytes = rawBody;
  if (keyring) {
    if (rawBody.byteLength <= 12) {
      throw new WebDavSyncError(
        'E2EE_DECRYPT_FAILED',
        `远端 ${providerLabel} 加密附件 ${expectedSha.slice(0, 12)} 长度异常或已损坏`
      );
    }
    const nonceB64 = bytesToBase64(rawBody.subarray(0, 12));
    const ctB64 = bytesToBase64(rawBody.subarray(12));
    let decrypted: Uint8Array | null = null;
    for (const candidate of keyring.allKeys) {
      try {
        decrypted = await decryptPayload(candidate.encKey, nonceB64, ctB64);
        break;
      } catch {
        // try older key in keyring
      }
    }
    if (!decrypted) {
      throw new WebDavSyncError(
        'E2EE_DECRYPT_FAILED',
        `${providerLabel} 加密附件 ${expectedSha.slice(0, 12)} 解密校验失败（口令不匹配或文件已被篡改）`
      );
    }
    plainBytes = decrypted;
  }

  const actualSha = await computeSha256Hex(plainBytes);
  if (actualSha !== expectedSha) {
    throw new WebDavSyncError(
      'BLOB_HASH_MISMATCH',
      `远端 ${providerLabel} 附件 ${expectedSha.slice(0, 12)} SHA-256 摘要校验失败（期望 ${expectedSha}，实际 ${actualSha}）`
    );
  }
  return plainBytes;
}

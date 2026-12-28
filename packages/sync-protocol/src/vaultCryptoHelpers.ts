/**
 * Shared E2EE op/blob cryptographic wrappers, SHA-256 CAS verification, skip-set matching,
 * and deterministic HLC op deduplication/sequencing used by both `WebDavVaultClient` and `S3VaultClient`.
 */

import type { SequencedOp, SyncPushOp } from './contracts';
import {
  base64ToBytes,
  bytesToBase64,
  computeBlobLookupId,
  decryptPayload,
  encryptPayload,
  type DerivedVaultKeys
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
  keys: DerivedVaultKeys | null
): Promise<SyncPushOp[]> {
  if (!keys) return ops;
  return Promise.all(
    ops.map(async (op) => {
      if (op.encryptionMode === 'e2ee') return op;
      const enc = await encryptPayload(keys.encKey, base64ToBytes(op.payload));
      return {
        ...op,
        encryptionMode: 'e2ee' as const,
        keyId: keys.keyId,
        nonce: enc.nonce,
        payload: enc.ciphertext
      };
    })
  );
}

export async function decryptVaultInboundOps(
  ops: SyncPushOp[],
  keys: DerivedVaultKeys | null,
  providerLabel: string
): Promise<SyncPushOp[]> {
  const out: SyncPushOp[] = [];
  for (const op of ops) {
    if (op.encryptionMode === 'e2ee') {
      if (!keys || !op.nonce) {
        throw new WebDavSyncError(
          'E2EE_REQUIRED',
          `远端 ${providerLabel} 包含端到端加密记录，请在同步设置中开启加密并输入对应口令`
        );
      }
      if (op.keyId && op.keyId !== keys.keyId) {
        throw new WebDavSyncError(
          'E2EE_KEY_MISMATCH',
          `加密口令或盐值不匹配（远端指纹 ${op.keyId}，当前本机指纹 ${keys.keyId}）`
        );
      }
      try {
        const plain = await decryptPayload(keys.encKey, op.nonce, op.payload);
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
  keys: DerivedVaultKeys | null,
  opaqueE2eeBlobIds: boolean
): Promise<{ expectedSha: string; primaryName: string; legacyPlainFallback: string | null }> {
  const expectedSha = plainBlobId.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
    throw new WebDavSyncError('BLOB_HASH_MISMATCH', `无效的附件 SHA-256 标识：${plainBlobId}`);
  }
  if (keys && opaqueE2eeBlobIds) {
    const primaryName = await computeBlobLookupId(keys.macKey, expectedSha);
    return { expectedSha, primaryName, legacyPlainFallback: expectedSha };
  }
  return { expectedSha, primaryName: expectedSha, legacyPlainFallback: null };
}

export async function packCasBlobForUpload(
  expectedSha: string,
  plainBytes: Uint8Array,
  keys: DerivedVaultKeys | null
): Promise<Uint8Array> {
  const localSha = await computeSha256Hex(plainBytes);
  if (localSha !== expectedSha) {
    throw new WebDavSyncError(
      'BLOB_HASH_MISMATCH',
      `本地附件摘要不匹配（期望 ${expectedSha}，实际 ${localSha}）`
    );
  }
  if (!keys) return plainBytes;

  const enc = await encryptPayload(keys.encKey, plainBytes);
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
  keys: DerivedVaultKeys | null,
  providerLabel: string
): Promise<Uint8Array> {
  let plainBytes = rawBody;
  if (keys) {
    if (plainBytes.byteLength <= 12) {
      throw new WebDavSyncError(
        'E2EE_DECRYPT_FAILED',
        `远端 ${providerLabel} 加密附件 ${expectedSha.slice(0, 12)} 长度异常或已损坏`
      );
    }
    try {
      plainBytes = await decryptPayload(
        keys.encKey,
        bytesToBase64(plainBytes.subarray(0, 12)),
        bytesToBase64(plainBytes.subarray(12))
      );
    } catch {
      throw new WebDavSyncError(
        'E2EE_DECRYPT_FAILED',
        `${providerLabel} 加密附件 ${expectedSha.slice(0, 12)} 解密校验失败（口令不匹配或文件已被篡改）`
      );
    }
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

/**
 * Non-destructive remote Checkpoint Rollup (`cure-vault-v1/checkpoints/latest.json`)
 * for WebDAV & S3 vaults:
 * - Compacts 10,000+ historical op batches into a single LWW-winning + Yjs-preserved checkpoint
 *   (encrypted under the vault's active E2EE key when E2EE is enabled).
 * - Allows a brand-new device joining a 1-year-old vault to bootstrap in 1 HTTP `GET`
 *   (fast-forwarding `coveredThroughByDevice` cursors) while active devices continue
 *   streaming incremental `ops/<deviceId>/*.json` batches without coordination locks.
 */

import { z } from 'zod';
import { SyncOpEnvelopeSchema, type SyncPushOp } from './contracts';
import { base64ToBytes, type VaultKeyringInput } from './e2ee';
import { decryptVaultInboundOps, encryptVaultOutboundOps } from './vaultCryptoHelpers';
import { WebDavSyncError } from './webdavTypes';
import { compareWebDavBatchKeys, type WebDavDeviceCursorMap } from './webdavXml';

export const VAULT_CHECKPOINT_REL_PATH = 'checkpoints/latest.json' as const;

export const VaultCheckpointFileSchema = z.object({
  format: z.literal('cure-checkpoint-v1'),
  vaultId: z.string().min(4).max(128),
  createdAt: z.number().int().nonnegative(),
  coveredThroughByDevice: z.record(z.string(), z.string()),
  ops: z.array(SyncOpEnvelopeSchema)
});
export type VaultCheckpointFile = z.infer<typeof VaultCheckpointFileSchema>;

export interface CompactCheckpointOptions {
  mergeYjsPayloads?: (leafId: string, base64Updates: string[]) => string | null;
}

const textDecoder = new TextDecoder();

/**
 * Deterministically compacts plaintext `SyncPushOp` records into a minimal equivalent op set:
 * - `field` ops: retains ONLY the single highest `(hlc, clientOpId)` LWW winner per `(entityType, entityId, field)`.
 * - `yjs_update` / `yjs_snapshot` ops: deduplicates by `clientOpId` in HLC order, and optionally collapses
 *   all updates per `entityId` into a single `yjs_snapshot` op when `mergeYjsPayloads` is supplied.
 */
export function compactOpsForCheckpoint(
  ops: readonly SyncPushOp[],
  options?: CompactCheckpointOptions
): SyncPushOp[] {
  const seenOpIds = new Set<string>();
  const winningFieldByKey = new Map<string, SyncPushOp>();
  const yjsByLeaf = new Map<string, SyncPushOp[]>();
  const passthrough: SyncPushOp[] = [];

  for (const op of ops) {
    if (seenOpIds.has(op.clientOpId)) continue;
    seenOpIds.add(op.clientOpId);

    if (op.encryptionMode === 'e2ee') {
      throw new Error('compactOpsForCheckpoint requires decrypted plaintext ops before re-encrypting');
    }

    if (op.kind === 'field') {
      let fieldName = '';
      try {
        const parsed = JSON.parse(textDecoder.decode(base64ToBytes(op.payload))) as { field?: unknown };
        if (typeof parsed.field === 'string') fieldName = parsed.field;
      } catch {
        // malformed field payload; keep verbatim
      }
      if (!fieldName) {
        passthrough.push(op);
        continue;
      }
      const key = `${op.entityType}\0${op.entityId}\0${fieldName}`;
      const prev = winningFieldByKey.get(key);
      if (
        !prev ||
        op.hlc > prev.hlc ||
        (op.hlc === prev.hlc && op.clientOpId > prev.clientOpId)
      ) {
        winningFieldByKey.set(key, op);
      }
      continue;
    }

    if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') {
      let list = yjsByLeaf.get(op.entityId);
      if (!list) {
        list = [];
        yjsByLeaf.set(op.entityId, list);
      }
      list.push(op);
      continue;
    }

    passthrough.push(op);
  }

  const compactedYjs: SyncPushOp[] = [];
  for (const [leafId, list] of yjsByLeaf) {
    list.sort((a, b) => (a.hlc !== b.hlc ? (a.hlc < b.hlc ? -1 : 1) : a.clientOpId.localeCompare(b.clientOpId)));
    if (options?.mergeYjsPayloads && list.length > 1) {
      const mergedB64 = options.mergeYjsPayloads(
        leafId,
        list.map((o) => o.payload)
      );
      if (mergedB64) {
        const last = list[list.length - 1]!;
        compactedYjs.push({
          clientOpId: last.clientOpId,
          hlc: last.hlc,
          entityType: 'leaf',
          entityId: leafId,
          kind: 'yjs_snapshot',
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: mergedB64
        });
        continue;
      }
    }
    compactedYjs.push(...list);
  }

  const combined = [...winningFieldByKey.values(), ...compactedYjs, ...passthrough];
  combined.sort((a, b) =>
    a.hlc !== b.hlc ? (a.hlc < b.hlc ? -1 : 1) : a.clientOpId.localeCompare(b.clientOpId)
  );
  return combined;
}

export function mergeCheckpointWatermarks(
  a: WebDavDeviceCursorMap,
  b: WebDavDeviceCursorMap
): WebDavDeviceCursorMap {
  const out: WebDavDeviceCursorMap = { ...a };
  for (const [dev, batchKey] of Object.entries(b)) {
    if (!batchKey) continue;
    const prev = out[dev];
    if (!prev || compareWebDavBatchKeys(batchKey, prev) > 0) {
      out[dev] = batchKey;
    }
  }
  return out;
}

export async function serializeEncryptedCheckpoint(params: {
  vaultId: string;
  coveredThroughByDevice: WebDavDeviceCursorMap;
  plaintextOps: readonly SyncPushOp[];
  keys: VaultKeyringInput;
  nowMs?: number;
  compactOptions?: CompactCheckpointOptions;
}): Promise<{ checkpoint: VaultCheckpointFile; json: string }> {
  const compacted = compactOpsForCheckpoint(params.plaintextOps, params.compactOptions);
  const storedOps = await encryptVaultOutboundOps(compacted, params.keys);
  const checkpoint: VaultCheckpointFile = {
    format: 'cure-checkpoint-v1',
    vaultId: params.vaultId,
    createdAt: params.nowMs ?? Date.now(),
    coveredThroughByDevice: { ...params.coveredThroughByDevice },
    ops: storedOps
  };
  return { checkpoint, json: JSON.stringify(checkpoint) };
}

export async function parseAndDecryptCheckpoint(
  rawBytes: Uint8Array,
  keys: VaultKeyringInput,
  providerLabel: string
): Promise<{ checkpoint: VaultCheckpointFile; plaintextOps: SyncPushOp[] }> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(textDecoder.decode(rawBytes));
  } catch {
    throw new WebDavSyncError('INVALID_BATCH', `远端 ${providerLabel} 检查点快照 JSON 已损坏`);
  }
  const validated = VaultCheckpointFileSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new WebDavSyncError('INVALID_BATCH', `远端 ${providerLabel} 检查点快照结构不受支持`);
  }
  const plaintextOps = await decryptVaultInboundOps(validated.data.ops, keys, providerLabel);
  return { checkpoint: validated.data, plaintextOps };
}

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
import { base64ToBytes, bytesToBase64, type VaultKeyringInput } from './e2ee';
import { decryptVaultInboundOps, encryptVaultOutboundOps } from './vaultCryptoHelpers';
import { WebDavSyncError } from './webdavTypes';
import { compareWebDavBatchKeys, sanitizeWebDavDeviceId, type WebDavDeviceCursorMap } from './webdavXml';

export const VAULT_CHECKPOINT_REL_PATH = 'checkpoints/latest.json' as const;
export const AUTO_CHECKPOINT_BATCH_THRESHOLD = 30 as const;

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

export async function mergeAndSerializeCheckpoint(params: {
  vaultId: string;
  coveredThroughByDevice: WebDavDeviceCursorMap;
  plaintextOps: readonly SyncPushOp[];
  existingCheckpoint?: { checkpoint: VaultCheckpointFile; plaintextOps: SyncPushOp[] } | null;
  keys: VaultKeyringInput;
  nowMs?: number;
  compactOptions?: CompactCheckpointOptions;
}): Promise<{ checkpoint: VaultCheckpointFile; json: string }> {
  const prev = params.existingCheckpoint;
  return serializeEncryptedCheckpoint({
    vaultId: params.vaultId,
    coveredThroughByDevice: prev
      ? mergeCheckpointWatermarks(prev.checkpoint.coveredThroughByDevice, params.coveredThroughByDevice)
      : params.coveredThroughByDevice,
    plaintextOps: prev ? [...prev.plaintextOps, ...params.plaintextOps] : params.plaintextOps,
    keys: params.keys,
    nowMs: params.nowMs,
    compactOptions: params.compactOptions
  });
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

export interface VaultSnapshotCheckpointInput {
  meta?: { deviceId?: string };
  fieldClocks?: Readonly<Record<string, string>>;
  leaves?: ReadonlyArray<Record<string, unknown>>;
  desks?: ReadonlyArray<Record<string, unknown>>;
  folios?: ReadonlyArray<Record<string, unknown>>;
  placements?: ReadonlyArray<Record<string, unknown>>;
  threads?: ReadonlyArray<Record<string, unknown>>;
  sources?: ReadonlyArray<Record<string, unknown>>;
  annotations?: ReadonlyArray<Record<string, unknown>>;
  inkStrokes?: ReadonlyArray<Record<string, unknown>>;
  yjsStates?: Readonly<Record<string, string | readonly string[]>>;
}

const textEncoder = new TextEncoder();

function makeDeterministicCheckpointOpId(prefix: string, entityId: string, suffix: string): string {
  const raw = `cp:${prefix}:${entityId}:${suffix}`;
  if (raw.length >= 8 && raw.length <= 120) return raw;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `cp:${prefix}:${entityId.slice(0, 48)}:${suffix.slice(0, 24)}:${h1.toString(16)}${h2.toString(16)}`;
}

function resolveEntityCheckpointHlc(
  rec: Record<string, unknown>,
  devId: string,
  deskWallMsById: ReadonlyMap<string, number>,
  maxSnapshotWallMs: number
): string {
  if (typeof rec.deletedAtHlc === 'string' && rec.deletedAtHlc.includes(':')) {
    return rec.deletedAtHlc;
  }
  const deskFallback =
    typeof rec.deskId === 'string' ? deskWallMsById.get(rec.deskId) : undefined;
  const rawMs = Number(
    rec.updatedAt ?? rec.createdAt ?? deskFallback ?? (maxSnapshotWallMs > 0 ? maxSnapshotWallMs : 1)
  );
  const wallMs = Number.isFinite(rawMs) && rawMs > 0 ? Math.floor(rawMs) : 1;
  return `${String(wallMs).padStart(13, '0')}:0000:${devId}`;
}

export function encodeVaultSnapshotToCheckpointOps(
  snapshot: VaultSnapshotCheckpointInput,
  options?: { deviceId?: string }
): SyncPushOp[] {
  const devId = sanitizeWebDavDeviceId(options?.deviceId ?? snapshot.meta?.deviceId ?? 'checkpoint');
  const ops: SyncPushOp[] = [];
  const leafHlcById = new Map<string, string>();
  const deskWallMsById = new Map<string, number>();
  let maxSnapshotWallMs = 0;

  const trackMaxMs = (items?: ReadonlyArray<Record<string, unknown>>, indexDesks = false) => {
    if (!items) return;
    for (const rec of items) {
      const ms = Number(rec.updatedAt ?? rec.createdAt ?? 0);
      if (Number.isFinite(ms) && ms > 0) {
        const cleanMs = Math.floor(ms);
        if (cleanMs > maxSnapshotWallMs) maxSnapshotWallMs = cleanMs;
        if (indexDesks && typeof rec.id === 'string' && rec.id.trim()) {
          deskWallMsById.set(rec.id.trim(), cleanMs);
        }
      }
    }
  };
  trackMaxMs(snapshot.desks, true);
  trackMaxMs(snapshot.leaves);
  trackMaxMs(snapshot.sources);
  trackMaxMs(snapshot.annotations);
  trackMaxMs(snapshot.inkStrokes);

  const collections: ReadonlyArray<[SyncPushOp['entityType'], ReadonlyArray<Record<string, unknown>> | undefined]> = [
    ['desk', snapshot.desks],
    ['folio', snapshot.folios],
    ['leaf', snapshot.leaves],
    ['placement', snapshot.placements],
    ['thread', snapshot.threads],
    ['source', snapshot.sources],
    ['annotation', snapshot.annotations],
    ['ink_stroke', snapshot.inkStrokes]
  ];

  for (const [entityType, items] of collections) {
    if (!items) continue;
    for (const rec of items) {
      const entityId = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!entityId) continue;
      const entityHlc = resolveEntityCheckpointHlc(rec, devId, deskWallMsById, maxSnapshotWallMs);
      if (entityType === 'leaf') leafHlcById.set(entityId, entityHlc);
      for (const [field, value] of Object.entries(rec)) {
        if (field === 'id' || value === undefined) continue;
        const explicitClock =
          snapshot.fieldClocks?.[`${entityType}:${entityId}:${field}`] ??
          snapshot.fieldClocks?.[`${entityType}\0${entityId}\0${field}`];
        const hlc =
          typeof explicitClock === 'string' && explicitClock.includes(':')
            ? explicitClock
            : entityHlc;
        ops.push({
          clientOpId: makeDeterministicCheckpointOpId(entityType, entityId, field),
          hlc,
          entityType,
          entityId,
          kind: 'field',
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: bytesToBase64(textEncoder.encode(JSON.stringify({ field, value })))
        });
      }
    }
  }

  if (snapshot.yjsStates) {
    for (const [leafId, rawState] of Object.entries(snapshot.yjsStates)) {
      if (!leafId || !rawState) continue;
      let chunks: string[] = [];
      if (Array.isArray(rawState)) {
        chunks = rawState.filter((x): x is string => typeof x === 'string' && x.length > 0);
      } else if (typeof rawState === 'string') {
        const trimmed = rawState.trim();
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (Array.isArray(parsed)) {
              chunks = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
            }
          } catch {
            // ignore malformed JSON state list
          }
        } else if (trimmed.length > 0) {
          chunks = [trimmed];
        }
      }
      const hlc = leafHlcById.get(leafId) ?? `${String(1).padStart(13, '0')}:0000:${devId}`;
      const kind: SyncPushOp['kind'] = chunks.length === 1 ? 'yjs_snapshot' : 'yjs_update';
      for (let i = 0; i < chunks.length; i++) {
        ops.push({
          clientOpId: makeDeterministicCheckpointOpId('yjs', leafId, String(i)),
          hlc,
          entityType: 'leaf',
          entityId: leafId,
          kind,
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: chunks[i]!
        });
      }
    }
  }

  return ops;
}

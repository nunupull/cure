import { z } from 'zod';
import { EncryptionModeSchema, EntityTypeSchema } from '@cure/core';

export const SyncOpKindSchema = z.enum(['field', 'yjs_update', 'yjs_snapshot']);
export type SyncOpKind = z.infer<typeof SyncOpKindSchema>;

/**
 * Sync envelope.
 * - Plaintext default (`encryptionMode: 'none'`): `payload` is base64-encoded UTF-8 JSON (for `field`)
 *   or raw Yjs binary update (for `yjs_update` / `yjs_snapshot`), `keyId` and `nonce` are null.
 * - Optional E2EE (`encryptionMode: 'e2ee'`): `payload` is base64 AES-256-GCM ciphertext.
 */
export const SyncOpEnvelopeSchema = z.object({
  clientOpId: z.string().min(8).max(128),
  hlc: z.string().min(10).max(128),
  entityType: EntityTypeSchema,
  entityId: z.string().min(1).max(128),
  kind: SyncOpKindSchema,
  encryptionMode: EncryptionModeSchema.default('none'),
  keyId: z.string().nullable().default(null),
  nonce: z.string().nullable().default(null),
  payload: z.string() // base64
});
export type SyncOpEnvelope = z.infer<typeof SyncOpEnvelopeSchema>;
export const SyncPushOpSchema = SyncOpEnvelopeSchema;
export type SyncPushOp = SyncOpEnvelope;

/**
 * Normalize a Cure Sync Server URL and bind `(normalizedServerUrl, vaultId, userIdentity)`
 * into a deterministic target isolation key compatible with existing `vault_meta.sync_target_key`.
 */
export function normalizeCureServerUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('同步服务器地址不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('同步服务器地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('同步服务器地址必须以 http:// 或 https:// 开头');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function buildSyncTargetKey(serverUrl: string, vaultId: string, userIdentity: string): string {
  const base = normalizeCureServerUrl(serverUrl);
  const cleanVaultId = vaultId.trim();
  const cleanUser = userIdentity.trim();
  if (!cleanVaultId) throw new Error('文库标识 vaultId 不能为空');
  if (!cleanUser) throw new Error('用户标识不能为空');
  return `${base}|${cleanVaultId}|${cleanUser}`;
}

export const FieldDeltaPayloadSchema = z.object({
  field: z.string().min(1).max(64),
  value: z.unknown()
});
export type FieldDeltaPayload = z.infer<typeof FieldDeltaPayloadSchema>;

export const PushRequestSchema = z.object({
  deviceId: z.string().min(1).max(128),
  ops: z.array(SyncOpEnvelopeSchema).max(500)
});
export type PushRequest = z.infer<typeof PushRequestSchema>;

export const PushResponseSchema = z.object({
  acceptedCount: z.number().int().nonnegative(),
  duplicateCount: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative(),
  rejected: z.array(
    z.object({
      clientOpId: z.string(),
      reason: z.string(),
      retryable: z.boolean()
    })
  )
});
export type PushResponse = z.infer<typeof PushResponseSchema>;

export const SequencedOpSchema = SyncOpEnvelopeSchema.extend({
  seq: z.number().int().positive(),
  serverTime: z.number().int()
});
export type SequencedOp = z.infer<typeof SequencedOpSchema>;

export const PullResponseSchema = z.object({
  ops: z.array(SequencedOpSchema),
  latestSeq: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  minRetainedSeq: z.number().int().nonnegative()
});
export type PullResponse = z.infer<typeof PullResponseSchema>;

export const StreamMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('seq'), vaultId: z.string(), latestSeq: z.number().int().nonnegative() }),
  z.object({ type: z.literal('pong'), ts: z.number().int() })
]);
export type StreamMessage = z.infer<typeof StreamMessageSchema>;

export const AuthLoginRequestSchema = z.object({
  username: z.string().min(2).max(64),
  password: z.string().min(8).max(256),
  deviceName: z.string().min(1).max(100),
  deviceId: z.string().min(4).max(128)
});

export const AuthTokensResponseSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresInSec: z.number().int().positive(),
  user: z.object({ id: z.string(), username: z.string() }),
  defaultVaultId: z.string()
});

export const AuthChangePasswordRequestSchema = z.object({
  currentPassword: z.string().min(8).max(256),
  newPassword: z.string().min(8).max(256)
});
export type AuthChangePasswordRequest = z.infer<typeof AuthChangePasswordRequestSchema>;

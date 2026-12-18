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

export const FieldDeltaPayloadSchema = z.object({
  field: z.string().min(1).max(64),
  value: z.unknown(),
  seed: z.record(z.string(), z.unknown()).optional()
});
export type FieldDeltaPayload = z.infer<typeof FieldDeltaPayloadSchema>;

export function normalizeServerOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${cleanPath}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

export function buildSyncTargetKey(params: {
  serverUrl: string;
  vaultId: string;
  userId?: string | null;
}): string {
  const origin = normalizeServerOrigin(params.serverUrl);
  const vaultPart = params.vaultId.trim();
  const userPart = params.userId?.trim() ?? '';
  return userPart ? `${origin}|${vaultPart}|${userPart}` : `${origin}|${vaultPart}`;
}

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

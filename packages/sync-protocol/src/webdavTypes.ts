/**
 * Shared types, Zod schemas, WebCrypto SHA-256 helper, Basic Auth encoder,
 * and standard `fetch`-backed `WebDavHttpTransport` for Cure WebDAV sync.
 */

import { z } from 'zod';
import { SyncOpEnvelopeSchema, type SequencedOp, type SyncPushOp } from './contracts';
import { bytesToBase64 } from './e2ee';

export type WebDavMethod = 'GET' | 'PUT' | 'HEAD' | 'MKCOL' | 'PROPFIND';

export interface WebDavHttpRequest {
  method: WebDavMethod;
  url: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
  timeoutMs?: number;
}

export interface WebDavHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface WebDavHttpTransport {
  request(req: WebDavHttpRequest): Promise<WebDavHttpResponse>;
}

export interface WebDavConnectionConfig {
  url: string;
  remotePath?: string | null;
  username: string;
  password: string;
  timeoutMs?: number;
}

export const WebDavVaultManifestSchema = z.object({
  format: z.literal('cure-webdav-v1'),
  vaultId: z.string().min(1).max(128),
  createdAt: z.number().int().nonnegative()
});
export type WebDavVaultManifest = z.infer<typeof WebDavVaultManifestSchema>;

export const WebDavBatchFileSchema = z.object({
  format: z.literal('cure-webdav-batch-v1').default('cure-webdav-batch-v1'),
  vaultId: z.string().min(1).max(128),
  deviceId: z.string().min(1).max(128),
  batchId: z.string().min(1).max(128),
  createdAt: z.number().int().nonnegative(),
  ops: z.array(SyncOpEnvelopeSchema)
});
export type WebDavBatchFile = z.infer<typeof WebDavBatchFileSchema>;

export type WebDavErrorCode =
  | 'AUTH_FAILED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'RATE_LIMITED'
  | 'INVALID_MANIFEST'
  | 'INVALID_BATCH'
  | 'E2EE_REQUIRED'
  | 'E2EE_KEY_MISMATCH'
  | 'E2EE_DECRYPT_FAILED'
  | 'BLOB_HASH_MISMATCH'
  | 'PAYLOAD_TOO_LARGE'
  | 'WEBDAV_HTTP_ERROR'
  | 'NETWORK_ERROR';

export class WebDavSyncError extends Error {
  readonly code: WebDavErrorCode;
  readonly status?: number;

  constructor(code: WebDavErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'WebDavSyncError';
    this.code = code;
    this.status = status;
  }
}

export interface WebDavBlobDescriptor {
  blobId: string; // 64-char hex SHA-256 of plaintext bytes
  mime?: string;
  filename?: string;
}

export interface WebDavBlobFailure {
  blobId: string;
  direction: 'upload' | 'download';
  reason: 'missing' | 'hash_mismatch' | 'decrypt_failed' | 'http_error' | 'local_missing';
  message: string;
}

export interface WebDavLocalSyncStore {
  getCursor(): Promise<string | null>;
  setCursor(cursor: string): Promise<void>;
  peekOutbox(limit: number): Promise<SyncPushOp[]>;
  countOutbox(): Promise<number>;
  removeOutbox(clientOpIds: string[]): Promise<void>;
  applyRemoteOps(ops: SequencedOp[]): Promise<void>;
  buildCheckpointSnapshotOps?: () => Promise<SyncPushOp[]>;
  listPendingUploadBlobs?: () => Promise<WebDavBlobDescriptor[]>;
  readLocalBlob?: (blobId: string) => Promise<Uint8Array | null>;
  markBlobUploaded?: (blobId: string) => Promise<void>;
  listRequiredRemoteBlobs?: () => Promise<WebDavBlobDescriptor[]>;
  hasLocalBlob?: (blobId: string) => Promise<boolean>;
  saveDownloadedBlob?: (blob: WebDavBlobDescriptor, bytes: Uint8Array) => Promise<void>;
}

const textEncoder = new TextEncoder();

export function buildBasicAuthHeader(username: string, password: string): string {
  const raw = textEncoder.encode(`${username}:${password}`);
  return `Basic ${bytesToBase64(raw)}`;
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const owned = new Uint8Array(bytes.byteLength);
  owned.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', owned);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export function createFetchWebDavTransport(
  fetchFn: typeof fetch = globalThis.fetch
): WebDavHttpTransport {
  return {
    async request(req: WebDavHttpRequest): Promise<WebDavHttpResponse> {
      const ctrl = new AbortController();
      const timeoutMs = req.timeoutMs ?? 30_000;
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        let bodyInit: BodyInit | undefined;
        if (typeof req.body === 'string') {
          bodyInit = req.body;
        } else if (req.body instanceof Uint8Array) {
          const copy = new Uint8Array(req.body.byteLength);
          copy.set(req.body);
          bodyInit = copy;
        }
        const res = await fetchFn(req.url, {
          method: req.method,
          headers: req.headers,
          body: bodyInit,
          signal: ctrl.signal
        });
        const headers: Record<string, string> = {};
        res.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        const buf =
          req.method === 'HEAD' ? new Uint8Array(0) : new Uint8Array(await res.arrayBuffer());
        return { status: res.status, headers, body: buf };
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

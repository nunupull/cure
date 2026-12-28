/**
 * Live `@cure/sync-protocol` S3-Compatible Direct Sync adapter for Cure Mobile.
 * Binds `S3VaultClient` & `diagnoseS3Endpoint` (AWS SigV4 + ListObjectsV2 `start-after` + CAS blobs + E2EE)
 * to `mobileWebDavTransport` (OkHttp3 native Android bridge / web fetch).
 */

import {
  S3VaultClient,
  diagnoseS3Endpoint,
  type S3HttpRequest,
  type S3HttpResponse,
  type S3HttpTransport,
  type SyncEndpointDiagnostic
} from '@cure/sync-protocol';
import { deriveMobileSessionKeyring } from './mobileKeyring';
import {
  collectVaultReferencedBlobs,
  createEmptyCachedVault,
  materializeSyncOps
} from './syncMaterializer';
import {
  offlineVaultCache,
  type CachedVaultRecord,
  type S3SyncSession
} from './offlineVaultCache';
import {
  registerMobileS3SyncRunner,
  type MobileS3SyncRunner
} from '../store/mobileTransport';
import { mobileWebDavTransport, type WebDavHttpTransport } from '../utils/mobileHttp';

export function adaptToS3HttpTransport(
  transport: WebDavHttpTransport = mobileWebDavTransport
): S3HttpTransport {
  return {
    async request(req: S3HttpRequest): Promise<S3HttpResponse> {
      const res = await transport.request({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: req.body,
        timeoutMs: req.timeoutMs
      });
      return {
        status: res.status,
        headers: res.headers,
        body: res.body
      };
    }
  };
}

export const mobileS3Transport: S3HttpTransport = adaptToS3HttpTransport(mobileWebDavTransport);

export async function diagnoseMobileS3Endpoint(
  config: {
    endpoint: string;
    region?: string;
    bucket: string;
    prefix?: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle?: boolean;
  },
  transport: WebDavHttpTransport = mobileWebDavTransport
): Promise<SyncEndpointDiagnostic> {
  return diagnoseS3Endpoint(
    {
      endpoint: config.endpoint,
      region: config.region,
      bucket: config.bucket,
      keyPrefix: config.prefix,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      forcePathStyle: config.forcePathStyle
    },
    adaptToS3HttpTransport(transport)
  );
}

async function createConfiguredS3Client(
  session: S3SyncSession,
  transport: WebDavHttpTransport
): Promise<S3VaultClient> {
  const keyring = await deriveMobileSessionKeyring(session.e2ee);
  return new S3VaultClient({
    endpoint: session.endpoint,
    region: session.region || 'auto',
    bucket: session.bucket,
    keyPrefix: session.prefix,
    accessKeyId: session.accessKeyId,
    secretAccessKey: session.secretAccessKey,
    forcePathStyle: session.forcePathStyle,
    transport: adaptToS3HttpTransport(transport),
    keys: keyring,
    opaqueE2eeBlobIds: Boolean(keyring)
  });
}

export const mobileProtocolS3Runner: MobileS3SyncRunner = {
  async sync({ session, outbox, currentVault, transport }) {
    const client = await createConfiguredS3Client(session, transport);

    const pushedBatchKeys = new Set<string>();
    let sanitizedDevId = '';
    if (outbox.length > 0) {
      for (let i = 0; i < outbox.length; i += 100) {
        const pushRes = await client.pushOps(session.deviceId, outbox.slice(i, i + 100));
        sanitizedDevId = pushRes.sanitizedDeviceId;
        if (pushRes.batchKey) pushedBatchKeys.add(pushRes.batchKey);
      }
    }

    let working: CachedVaultRecord =
      currentVault.syncTargetKey === session.syncTargetKey
        ? currentVault
        : createEmptyCachedVault(session.syncTargetKey);

    if (outbox.length > 0) {
      const baseSeq = working.lastPulledSeq ?? 0;
      const now = Date.now();
      working = materializeSyncOps(
        working,
        outbox.map((op, idx) => ({ ...op, seq: baseSeq + idx + 1, serverTime: now })),
        { isLocalOutbox: true }
      );
    }

    let cursor = working.s3Cursor ?? session.cursor ?? '';
    let hasMore = true;
    while (hasMore) {
      const pullRes = await client.pullOps(cursor, {
        maxBatches: 50,
        baseSeq: working.lastPulledSeq ?? 0,
        ...(sanitizedDevId && pushedBatchKeys.size > 0
          ? { skipBatchKeys: { [sanitizedDevId]: pushedBatchKeys } }
          : {})
      });
      if (pullRes.ops.length > 0) {
        working = materializeSyncOps(working, pullRes.ops);
      }
      cursor = pullRes.serializedCursor;
      working = { ...working, s3Cursor: cursor };
      hasMore = pullRes.hasMore && pullRes.fetchedBatches > 0;
    }

    let failedBlobs = 0;
    const referenced = collectVaultReferencedBlobs(working);
    for (const [blobId, info] of referenced) {
      if (!/^[0-9a-f]{64}$/i.test(blobId)) continue;
      try {
        const localMeta = await offlineVaultCache.getBlobMeta(blobId);
        if (localMeta) {
          if (!(localMeta.uploadedTargets ?? []).includes(session.syncTargetKey)) {
            const localRec = await offlineVaultCache.getBlob(blobId);
            if (localRec) {
              await client.uploadBlob(blobId, localRec.bytes);
              await offlineVaultCache.markBlobUploaded(blobId, session.syncTargetKey);
            }
          }
        } else {
          const remoteBytes = await client.downloadBlob(blobId);
          if (remoteBytes) {
            await offlineVaultCache.saveBlob({
              blobId,
              bytes: remoteBytes,
              mime: info.mime,
              filename: info.filename,
              uploadedTargetKey: session.syncTargetKey
            });
          } else {
            failedBlobs += 1;
          }
        }
      } catch {
        failedBlobs += 1;
      }
    }

    return {
      vault: working,
      nextCursor: cursor,
      failedBlobs
    };
  },

  async downloadBlob({ session, blobId, transport }) {
    const client = await createConfiguredS3Client(session, transport);
    const bytes = await client.downloadBlob(blobId);
    if (!bytes) {
      throw new Error('远端 S3 存储桶未找到该附件');
    }
    return { bytes, mime: 'application/octet-stream' };
  }
};

export function installMobileProtocolS3Runner(): void {
  registerMobileS3SyncRunner(mobileProtocolS3Runner);
}

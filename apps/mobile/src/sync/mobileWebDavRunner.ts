/**
 * Live `@cure/sync-protocol` WebDAV engine adapter for Cure Mobile.
 * Binds `WebDavVaultClient` (append-only CRDT/HLC ops + CAS blobs + optional E2EE)
 * to `mobileWebDavTransport` (OkHttp3 native Android bridge / web fetch).
 */

import {
  WebDavVaultClient,
  type WebDavHttpTransport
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
  type WebDavSyncSession
} from './offlineVaultCache';
import {
  registerMobileWebDavSyncRunner,
  type MobileWebDavSyncRunner
} from '../store/mobileTransport';

async function createConfiguredWebDavClient(
  session: WebDavSyncSession,
  transport: WebDavHttpTransport
): Promise<WebDavVaultClient> {
  const keyring = await deriveMobileSessionKeyring(session.e2ee);
  return new WebDavVaultClient({
    url: session.serverUrl,
    remotePath: session.remotePath,
    username: session.username,
    password: session.password,
    transport: transport as unknown as WebDavHttpTransport,
    keys: keyring,
    opaqueE2eeBlobIds: Boolean(keyring)
  });
}

export const mobileProtocolWebDavRunner: MobileWebDavSyncRunner = {
  async sync({ session, outbox, currentVault, transport }) {
    const client = await createConfiguredWebDavClient(
      session,
      transport as unknown as WebDavHttpTransport
    );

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

    let cursor = working.webdavCursor ?? session.cursor ?? '';
    let hasMore = true;
    while (hasMore) {
      const pullRes = await client.pullOps(cursor, {
        maxBatches: 40,
        baseSeq: working.lastPulledSeq ?? 0,
        ...(sanitizedDevId && pushedBatchKeys.size > 0
          ? { skipBatchKeys: { [sanitizedDevId]: pushedBatchKeys } }
          : {})
      });
      if (pullRes.ops.length > 0) {
        working = materializeSyncOps(working, pullRes.ops);
      }
      cursor = pullRes.serializedCursor;
      working = { ...working, webdavCursor: cursor };
      hasMore = pullRes.hasMore && pullRes.fetchedBatches > 0;
    }

    // Upload local cached blobs not yet pushed to this WebDAV target & download missing referenced blobs
    // Fast-path checks lightweight `STORE_BLOB_META` first (`0` PDF `Uint8Array` reads when already synced!)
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
    const client = await createConfiguredWebDavClient(
      session,
      transport as unknown as WebDavHttpTransport
    );
    const bytes = await client.downloadBlob(blobId);
    if (!bytes) {
      throw new Error('远端 WebDAV 未找到该附件');
    }
    return { bytes, mime: 'application/octet-stream' };
  }
};

export function installMobileProtocolWebDavRunner(): void {
  registerMobileWebDavSyncRunner(mobileProtocolWebDavRunner);
}

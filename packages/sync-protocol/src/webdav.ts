/**
 * Conflict-free, chunked CRDT/HLC + CAS WebDAV Sync Engine (`WebDavSyncEngine`)
 * and unified barrel re-exports for `webdavXml`, `webdavTypes`, and `webdavClient`.
 */

import type { SyncState } from './engine';
import {
  AUTO_CHECKPOINT_BATCH_THRESHOLD,
  mergeCheckpointWatermarks
} from './vaultCheckpoints';
import type { WebDavVaultClient } from './webdavClient';
import {
  WebDavSyncError,
  type WebDavBlobFailure,
  type WebDavLocalSyncStore
} from './webdavTypes';
import {
  parseWebDavCursor,
  sanitizeWebDavDeviceId,
  serializeWebDavCursor
} from './webdavXml';

export * from './webdavXml';
export * from './webdavTypes';
export * from './webdavClient';

export interface WebDavSyncState extends SyncState {
  vaultId: string | null;
  blobFailures: WebDavBlobFailure[];
}

export interface WebDavSyncEngineOptions {
  autoCheckpointBatchThreshold?: number;
}

export class WebDavSyncEngine {
  private readonly defaultBatchSize = 50;
  private readonly checkpointThreshold: number;
  private batchSize = 50;
  private consecutiveSuccess = 0;
  private batchesSinceCheckpoint = 0;
  private running = false;
  private rerunRequested = false;
  private cancelled = false;
  private state: WebDavSyncState = {
    status: 'idle',
    pendingCount: 0,
    lastSyncedAt: null,
    lastError: null,
    batchSize: 50,
    vaultId: null,
    blobFailures: []
  };
  private readonly listeners = new Set<(s: WebDavSyncState) => void>();

  constructor(
    private readonly deviceId: string,
    private readonly client: WebDavVaultClient,
    private readonly store: WebDavLocalSyncStore,
    private readonly preferredVaultId?: string,
    options?: WebDavSyncEngineOptions
  ) {
    this.checkpointThreshold = Math.max(
      1,
      Math.floor(options?.autoCheckpointBatchThreshold ?? AUTO_CHECKPOINT_BATCH_THRESHOLD)
    );
  }

  getBatchesSinceCheckpoint(): number {
    return this.batchesSinceCheckpoint;
  }

  subscribe(listener: (s: WebDavSyncState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  getState(): WebDavSyncState {
    return this.state;
  }

  cancel(): void {
    this.cancelled = true;
    this.rerunRequested = false;
    this.state = { ...this.state, status: 'idle', lastError: null, batchSize: this.batchSize };
    for (const fn of this.listeners) fn(this.state);
  }

  reportWarning(message: string, blobFailures?: WebDavBlobFailure[]): void {
    if (this.cancelled) return;
    this.setState({
      status: 'warning',
      lastError: message,
      ...(blobFailures ? { blobFailures } : {})
    });
  }

  private setState(patch: Partial<WebDavSyncState>): void {
    if (this.cancelled) return;
    this.state = { ...this.state, ...patch, batchSize: this.batchSize };
    for (const fn of this.listeners) fn(this.state);
  }

  async syncBlobs(): Promise<WebDavBlobFailure[]> {
    const failures: WebDavBlobFailure[] = [];

    if (
      this.store.listPendingUploadBlobs &&
      this.store.readLocalBlob &&
      this.store.markBlobUploaded
    ) {
      const pending = await this.store.listPendingUploadBlobs();
      for (const desc of pending) {
        if (this.cancelled) return failures;
        const bytes = await this.store.readLocalBlob(desc.blobId);
        if (!bytes) {
          failures.push({
            blobId: desc.blobId,
            direction: 'upload',
            reason: 'local_missing',
            message: `本地待上传附件 ${desc.blobId.slice(0, 12)} 文件缺失`
          });
          continue;
        }
        try {
          await this.client.uploadBlob(desc.blobId, bytes);
          if (this.cancelled) return failures;
          await this.store.markBlobUploaded(desc.blobId);
        } catch (err) {
          const reason =
            err instanceof WebDavSyncError && err.code === 'BLOB_HASH_MISMATCH'
              ? 'hash_mismatch'
              : 'http_error';
          failures.push({
            blobId: desc.blobId,
            direction: 'upload',
            reason,
            message: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }

    if (
      this.store.listRequiredRemoteBlobs &&
      this.store.hasLocalBlob &&
      this.store.saveDownloadedBlob
    ) {
      const required = await this.store.listRequiredRemoteBlobs();
      for (const desc of required) {
        if (this.cancelled) return failures;
        if (await this.store.hasLocalBlob(desc.blobId)) continue;
        try {
          const downloaded = await this.client.downloadBlob(desc.blobId);
          if (this.cancelled) return failures;
          if (!downloaded) {
            failures.push({
              blobId: desc.blobId,
              direction: 'download',
              reason: 'missing',
              message: `远端缺失附件 ${desc.blobId.slice(0, 12)}`
            });
            continue;
          }
          await this.store.saveDownloadedBlob(desc, downloaded);
        } catch (err) {
          const reason =
            err instanceof WebDavSyncError && err.code === 'BLOB_HASH_MISMATCH'
              ? 'hash_mismatch'
              : err instanceof WebDavSyncError && err.code === 'E2EE_DECRYPT_FAILED'
                ? 'decrypt_failed'
                : 'http_error';
          failures.push({
            blobId: desc.blobId,
            direction: 'download',
            reason,
            message: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }

    return failures;
  }

  async syncNow(): Promise<void> {
    if (this.cancelled) return;
    if (this.running) {
      this.rerunRequested = true;
      return;
    }
    this.running = true;
    this.setState({ status: 'syncing', lastError: null, blobFailures: [] });

    try {
      const rawInitialCursor = await this.store.getCursor();
      if (this.cancelled) return;
      let currentSerializedCursor = serializeWebDavCursor(parseWebDavCursor(rawInitialCursor));
      let cursorMap = parseWebDavCursor(currentSerializedCursor);
      const mySanitizedId = sanitizeWebDavDeviceId(this.deviceId);
      let activeVaultId = this.state.vaultId;
      let latestKnownOwnBatchKey = cursorMap[mySanitizedId];
      const pushedBatchKeys = new Set<string>();

      // 1. Push local outbox in AIMD-sized immutable batches without jumping pull cursor ahead
      while (!this.cancelled) {
        const batch = await this.store.peekOutbox(this.batchSize);
        if (this.cancelled || batch.length === 0) break;
        try {
          const pushRes = await this.client.pushOps(this.deviceId, batch, {
            preferredVaultId: this.preferredVaultId,
            knownLastBatchKey: latestKnownOwnBatchKey
          });
          if (this.cancelled) return;
          activeVaultId = pushRes.vaultId;
          await this.store.removeOutbox(batch.map((op) => op.clientOpId));
          if (this.cancelled) return;
          if (pushRes.batchKey) {
            latestKnownOwnBatchKey = pushRes.batchKey;
            pushedBatchKeys.add(pushRes.batchKey);
            this.batchesSinceCheckpoint += 1;
          }
          this.consecutiveSuccess += 1;
          if (this.consecutiveSuccess >= 20 && this.batchSize < this.defaultBatchSize) {
            this.batchSize = Math.min(this.defaultBatchSize, this.batchSize * 2);
            this.consecutiveSuccess = 0;
          }
          const remainingNow = await this.store.countOutbox();
          if (this.cancelled) return;
          this.setState({ pendingCount: remainingNow, vaultId: activeVaultId });
        } catch (err) {
          if (this.cancelled) return;
          this.consecutiveSuccess = 0;
          const isAuthOrConfigErr =
            err instanceof WebDavSyncError &&
            (err.code === 'AUTH_FAILED' ||
              err.code === 'FORBIDDEN' ||
              err.code === 'INVALID_MANIFEST');
          if (!isAuthOrConfigErr && this.batchSize > 1) {
            this.batchSize = Math.max(1, Math.floor(this.batchSize / 2));
            continue;
          }
          throw err;
        }
      }

      if (this.cancelled) return;

      // 2. Pull incremental batches across all remote devices (skipping batches just uploaded
      //    in Step 1 while still recovering any older unseen batches after a backup restore)
      let seqOffset = 0;
      const skipMap =
        pushedBatchKeys.size > 0 ? { [mySanitizedId]: pushedBatchKeys } : undefined;
      while (!this.cancelled) {
        const pullRes = await this.client.pullOps(cursorMap, {
          maxBatches: 50,
          baseSeq: seqOffset,
          skipBatchKeys: skipMap
        });
        if (this.cancelled) return;
        if (pullRes.vaultId) activeVaultId = pullRes.vaultId;
        if (pullRes.ops.length > 0) {
          await this.store.applyRemoteOps(pullRes.ops);
          if (this.cancelled) return;
          seqOffset += pullRes.ops.length;
        }
        const deltaPulled = Math.max(
          0,
          pullRes.fetchedBatches - (pullRes.usedCheckpoint ? 1 : 0)
        );
        this.batchesSinceCheckpoint += deltaPulled;
        cursorMap = pullRes.nextCursor;
        if (pullRes.serializedCursor !== currentSerializedCursor) {
          currentSerializedCursor = pullRes.serializedCursor;
          await this.store.setCursor(currentSerializedCursor);
        }
        if (!pullRes.hasMore) break;
      }

      if (this.cancelled) return;

      if (
        this.store.buildCheckpointSnapshotOps &&
        this.batchesSinceCheckpoint >= this.checkpointThreshold
      ) {
        try {
          if ((await this.store.countOutbox()) === 0 && !this.cancelled) {
            const snapshotOps = await this.store.buildCheckpointSnapshotOps();
            if (!this.cancelled && (await this.store.countOutbox()) === 0) {
              const covered = mergeCheckpointWatermarks(
                cursorMap,
                latestKnownOwnBatchKey ? { [mySanitizedId]: latestKnownOwnBatchKey } : {}
              );
              if (Object.keys(covered).length > 0) {
                await this.client.writeCheckpoint({
                  ops: snapshotOps,
                  coveredThroughByDevice: covered,
                  preferredVaultId: activeVaultId ?? this.preferredVaultId
                });
                this.batchesSinceCheckpoint = 0;
              }
            }
          }
        } catch {
          // Best-effort remote checkpoint rollup: never fail a clean sync cycle on transient write error
        }
      }

      if (this.cancelled) return;

      // 3. Upload & verify-download CAS attachments; report 'warning' if ANY blob fails
      const blobFailures = await this.syncBlobs();
      if (this.cancelled) return;

      const remaining = await this.store.countOutbox();
      if (this.cancelled) return;
      if (blobFailures.length > 0) {
        const summary = blobFailures[0]!.message;
        this.setState({
          status: 'warning',
          pendingCount: remaining,
          lastSyncedAt: Date.now(),
          vaultId: activeVaultId,
          blobFailures,
          lastError: `文稿数据已同步，但有 ${blobFailures.length} 个附件校验或传输未通过（${summary}）`
        });
        return;
      }

      this.setState({
        status: 'synced',
        pendingCount: remaining,
        lastSyncedAt: Date.now(),
        lastError: null,
        vaultId: activeVaultId,
        blobFailures: []
      });
    } catch (err) {
      if (this.cancelled) return;
      const msg = err instanceof Error ? err.message : String(err);
      const isOffline =
        (err instanceof WebDavSyncError && err.code === 'NETWORK_ERROR') ||
        /fetch failed|network|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|502|503|504|abort/i.test(msg);
      const pending = await this.store.countOutbox().catch(() => this.state.pendingCount);
      if (this.cancelled) return;
      this.setState({
        status: isOffline ? 'offline' : 'error',
        lastError: msg,
        pendingCount: pending
      });
    } finally {
      this.running = false;
      if (this.rerunRequested && !this.cancelled) {
        this.rerunRequested = false;
        void this.syncNow();
      }
    }
  }
}

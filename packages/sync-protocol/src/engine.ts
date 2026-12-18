/**
 * AIMD adaptive batch sync state machine with monotonic cancellation
 * and attachment upload/download + SHA-256 verification state tracking.
 * Pluggable transport & local store so it runs identically in Electron, Web, and unit tests.
 */

import type { PullResponse, PushResponse, SequencedOp, SyncOpEnvelope } from './contracts';

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'warning' | 'offline' | 'error';

export interface AttachmentRef {
  blobId: string;
  mime: string;
  filename: string;
  size: number;
}

export interface AttachmentSyncState {
  phase: 'idle' | 'uploading' | 'downloading' | 'synced' | 'warning';
  total: number;
  completed: number;
  failed: number;
  pendingUploads: number;
  pendingDownloads: number;
  lastError: string | null;
}

export function createInitialAttachmentSyncState(): AttachmentSyncState {
  return {
    phase: 'idle',
    total: 0,
    completed: 0,
    failed: 0,
    pendingUploads: 0,
    pendingDownloads: 0,
    lastError: null
  };
}

export interface SyncState {
  status: SyncStatus;
  pendingCount: number;
  lastSyncedAt: number | null;
  lastError: string | null;
  batchSize: number;
  attachments: AttachmentSyncState;
}

export interface SyncTransport {
  push(vaultId: string, deviceId: string, ops: SyncOpEnvelope[], signal?: AbortSignal): Promise<PushResponse>;
  pull(vaultId: string, sinceSeq: number, limit: number, signal?: AbortSignal): Promise<PullResponse>;
  uploadAttachment?(vaultId: string, attachment: AttachmentRef, signal?: AbortSignal): Promise<void>;
  downloadAttachment?(vaultId: string, attachment: AttachmentRef, signal?: AbortSignal): Promise<void>;
}

export interface LocalSyncStore {
  getLastPulledSeq(): Promise<number>;
  setLastPulledSeq(seq: number): Promise<void>;
  peekOutbox(limit: number): Promise<SyncOpEnvelope[]>;
  countOutbox(): Promise<number>;
  removeOutbox(clientOpIds: string[]): Promise<void>;
  applyRemoteOps(ops: SequencedOp[]): Promise<void>;
  listPendingUploads?(): Promise<AttachmentRef[]>;
  listMissingDownloads?(): Promise<AttachmentRef[]>;
}

export class SyncEngine {
  private readonly defaultBatchSize = 50;
  private batchSize = 50;
  private consecutiveSuccess = 0;
  private running = false;
  private rerunRequested = false;
  private cancelled = false;
  private activeAbort: AbortController | null = null;
  private state: SyncState = {
    status: 'idle',
    pendingCount: 0,
    lastSyncedAt: null,
    lastError: null,
    batchSize: 50,
    attachments: createInitialAttachmentSyncState()
  };
  private listeners = new Set<(s: SyncState) => void>();

  constructor(
    private readonly vaultId: string,
    private readonly deviceId: string,
    private readonly transport: SyncTransport,
    private readonly store: LocalSyncStore
  ) {}

  subscribe(listener: (s: SyncState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  getState(): SyncState {
    return this.state;
  }

  isCancelled(): boolean {
    return this.cancelled;
  }

  cancel(): void {
    this.cancelled = true;
    this.rerunRequested = false;
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  private setState(patch: Partial<SyncState>): void {
    if (this.cancelled) return;
    this.state = { ...this.state, ...patch, batchSize: this.batchSize };
    for (const l of this.listeners) l(this.state);
  }

  async syncNow(): Promise<void> {
    if (this.cancelled) return;
    if (this.running) {
      this.rerunRequested = true;
      return;
    }
    this.running = true;
    const abort = new AbortController();
    this.activeAbort = abort;
    const { signal } = abort;
    const aborted = (): boolean => this.cancelled || signal.aborted;

    this.setState({ status: 'syncing', lastError: null });

    let totalAttachments = 0;
    let completedAttachments = 0;
    let failedAttachments = 0;
    const attachmentErrors: string[] = [];

    try {
      // 1a. Upload local attachments referenced by sources before pushing ops so waking peers can immediately fetch them
      if (this.store.listPendingUploads && this.transport.uploadAttachment) {
        const uploads = await this.store.listPendingUploads();
        if (aborted()) return;
        if (uploads.length > 0) {
          totalAttachments += uploads.length;
          let remainingUp = uploads.length;
          this.setState({
            attachments: {
              phase: 'uploading',
              total: totalAttachments,
              completed: completedAttachments,
              failed: failedAttachments,
              pendingUploads: remainingUp,
              pendingDownloads: 0,
              lastError: null
            }
          });
          for (const att of uploads) {
            if (aborted()) return;
            try {
              await this.transport.uploadAttachment(this.vaultId, att, signal);
              if (aborted()) return;
              completedAttachments += 1;
              remainingUp = Math.max(0, remainingUp - 1);
            } catch (err) {
              if (aborted()) return;
              failedAttachments += 1;
              attachmentErrors.push(err instanceof Error ? err.message : String(err));
            }
            this.setState({
              attachments: {
                phase: 'uploading',
                total: totalAttachments,
                completed: completedAttachments,
                failed: failedAttachments,
                pendingUploads: remainingUp,
                pendingDownloads: 0,
                lastError: attachmentErrors[0] ?? null
              }
            });
          }
        }
      }

      // 1b. Push pending local outbox with AIMD batch sizing
      while (true) {
        if (aborted()) return;
        const batch = await this.store.peekOutbox(this.batchSize);
        if (aborted() || batch.length === 0) break;
        try {
          const res = await this.transport.push(this.vaultId, this.deviceId, batch, signal);
          if (aborted()) return;
          const retryableIds = new Set(
            res.rejected.filter((r) => r.retryable).map((r) => r.clientOpId)
          );
          const doneIds = batch
            .map((op) => op.clientOpId)
            .filter((id) => !retryableIds.has(id));
          if (doneIds.length > 0) {
            await this.store.removeOutbox(doneIds);
          }
          if (aborted()) return;
          this.consecutiveSuccess += 1;
          if (this.consecutiveSuccess >= 20 && this.batchSize < this.defaultBatchSize) {
            this.batchSize = Math.min(this.defaultBatchSize, this.batchSize * 2);
            this.consecutiveSuccess = 0;
          }
          const remaining = await this.store.countOutbox();
          if (aborted()) return;
          this.setState({ pendingCount: remaining });
          if (retryableIds.size === batch.length) break;
        } catch (err) {
          if (aborted()) return;
          this.consecutiveSuccess = 0;
          if (this.batchSize > 1) {
            this.batchSize = Math.max(1, Math.floor(this.batchSize / 2));
            continue;
          }
          throw err;
        }
      }

      // 2a. Pull incremental remote deltas until caught up
      let cursor = await this.store.getLastPulledSeq();
      while (true) {
        if (aborted()) return;
        const res = await this.transport.pull(this.vaultId, cursor, 400, signal);
        if (aborted()) return;
        if (res.ops.length > 0) {
          await this.store.applyRemoteOps(res.ops);
          if (aborted()) return;
          cursor = res.ops[res.ops.length - 1]!.seq;
          await this.store.setLastPulledSeq(cursor);
        } else if (res.latestSeq > cursor) {
          cursor = res.latestSeq;
          await this.store.setLastPulledSeq(cursor);
        }
        if (!res.hasMore) break;
      }

      // 2b. Download & SHA-256-verify any missing local attachments referenced by pulled sources
      if (this.store.listMissingDownloads && this.transport.downloadAttachment) {
        const downloads = await this.store.listMissingDownloads();
        if (aborted()) return;
        if (downloads.length > 0) {
          totalAttachments += downloads.length;
          let remainingDown = downloads.length;
          this.setState({
            attachments: {
              phase: 'downloading',
              total: totalAttachments,
              completed: completedAttachments,
              failed: failedAttachments,
              pendingUploads: this.state.attachments.pendingUploads,
              pendingDownloads: remainingDown,
              lastError: attachmentErrors[0] ?? null
            }
          });
          for (const att of downloads) {
            if (aborted()) return;
            try {
              await this.transport.downloadAttachment(this.vaultId, att, signal);
              if (aborted()) return;
              completedAttachments += 1;
              remainingDown = Math.max(0, remainingDown - 1);
            } catch (err) {
              if (aborted()) return;
              failedAttachments += 1;
              attachmentErrors.push(err instanceof Error ? err.message : String(err));
            }
            this.setState({
              attachments: {
                phase: 'downloading',
                total: totalAttachments,
                completed: completedAttachments,
                failed: failedAttachments,
                pendingUploads: this.state.attachments.pendingUploads,
                pendingDownloads: remainingDown,
                lastError: attachmentErrors[0] ?? null
              }
            });
          }
        }
      }

      if (aborted()) return;
      const finalPendingUploads = this.store.listPendingUploads
        ? (await this.store.listPendingUploads()).length
        : 0;
      const finalPendingDownloads = this.store.listMissingDownloads
        ? (await this.store.listMissingDownloads()).length
        : 0;
      const remainingOutbox = await this.store.countOutbox();
      if (aborted()) return;

      const hasAttachmentWarning =
        failedAttachments > 0 || finalPendingUploads > 0 || finalPendingDownloads > 0;
      if (hasAttachmentWarning) {
        const warnMsg =
          attachmentErrors[0] ??
          `仍有 ${finalPendingUploads + finalPendingDownloads} 个附件待同步`;
        this.setState({
          status: 'warning',
          pendingCount: remainingOutbox,
          lastSyncedAt: Date.now(),
          lastError: warnMsg,
          attachments: {
            phase: 'warning',
            total: totalAttachments,
            completed: completedAttachments,
            failed: failedAttachments,
            pendingUploads: finalPendingUploads,
            pendingDownloads: finalPendingDownloads,
            lastError: warnMsg
          }
        });
      } else {
        this.setState({
          status: 'synced',
          pendingCount: remainingOutbox,
          lastSyncedAt: Date.now(),
          lastError: null,
          attachments: {
            phase: totalAttachments > 0 ? 'synced' : 'idle',
            total: totalAttachments,
            completed: completedAttachments,
            failed: 0,
            pendingUploads: 0,
            pendingDownloads: 0,
            lastError: null
          }
        });
      }
    } catch (err) {
      if (aborted()) return;
      const msg = err instanceof Error ? err.message : String(err);
      const isOffline = /fetch failed|network|ECONNREFUSED|ENOTFOUND|abort/i.test(msg);
      this.setState({
        status: isOffline ? 'offline' : 'error',
        lastError: msg,
        pendingCount: await this.store.countOutbox().catch(() => this.state.pendingCount)
      });
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
      this.running = false;
      if (!this.cancelled && this.rerunRequested) {
        this.rerunRequested = false;
        void this.syncNow();
      }
    }
  }
}

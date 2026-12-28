/**
 * AIMD adaptive batch sync state machine.
 * Pluggable transport & local store so it runs identically in Electron, Web, and unit tests.
 */

import type { PullResponse, PushResponse, SequencedOp, SyncOpEnvelope } from './contracts';

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'warning' | 'offline' | 'error';

export interface SyncState {
  status: SyncStatus;
  pendingCount: number;
  lastSyncedAt: number | null;
  lastError: string | null;
  batchSize: number;
}

export interface SyncTransport {
  push(vaultId: string, deviceId: string, ops: SyncOpEnvelope[]): Promise<PushResponse>;
  pull(vaultId: string, sinceSeq: number, limit: number): Promise<PullResponse>;
}

export interface SyncSequenceGapInfo {
  localCursor: number;
  minRetainedSeq: number;
  latestSeq: number;
  reason: 'history_pruned' | 'server_rollback';
}

export interface LocalSyncStore {
  getLastPulledSeq(): Promise<number>;
  setLastPulledSeq(seq: number): Promise<void>;
  peekOutbox(limit: number): Promise<SyncOpEnvelope[]>;
  countOutbox(): Promise<number>;
  removeOutbox(clientOpIds: string[]): Promise<void>;
  applyRemoteOps(ops: SequencedOp[]): Promise<void>;
  onSequenceGapDetected?(info: SyncSequenceGapInfo): Promise<number | void>;
}

export class SyncEngine {
  private readonly defaultBatchSize = 50;
  private batchSize = 50;
  private consecutiveSuccess = 0;
  private running = false;
  private rerunRequested = false;
  private cancelled = false;
  private state: SyncState = {
    status: 'idle',
    pendingCount: 0,
    lastSyncedAt: null,
    lastError: null,
    batchSize: 50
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

  cancel(): void {
    this.cancelled = true;
    this.rerunRequested = false;
    this.state = { ...this.state, status: 'idle', lastError: null, batchSize: this.batchSize };
    for (const l of this.listeners) l(this.state);
  }

  reportWarning(message: string): void {
    if (this.cancelled) return;
    this.setState({ status: 'warning', lastError: message });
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
    this.setState({ status: 'syncing', lastError: null });

    try {
      // 1. Push pending local outbox with AIMD batch sizing
      while (!this.cancelled) {
        const batch = await this.store.peekOutbox(this.batchSize);
        if (this.cancelled || batch.length === 0) break;
        try {
          const res = await this.transport.push(this.vaultId, this.deviceId, batch);
          if (this.cancelled) return;
          const retryableIds = new Set(
            res.rejected.filter((r) => r.retryable).map((r) => r.clientOpId)
          );
          const doneIds = batch
            .map((op) => op.clientOpId)
            .filter((id) => !retryableIds.has(id));
          if (doneIds.length > 0) {
            await this.store.removeOutbox(doneIds);
            if (this.cancelled) return;
          }
          this.consecutiveSuccess += 1;
          if (this.consecutiveSuccess >= 20 && this.batchSize < this.defaultBatchSize) {
            this.batchSize = Math.min(this.defaultBatchSize, this.batchSize * 2);
            this.consecutiveSuccess = 0;
          }
          const remaining = await this.store.countOutbox();
          if (this.cancelled) return;
          this.setState({ pendingCount: remaining });
          if (retryableIds.size === batch.length) break;
        } catch (err) {
          if (this.cancelled) return;
          this.consecutiveSuccess = 0;
          if (this.batchSize > 1) {
            this.batchSize = Math.max(1, Math.floor(this.batchSize / 2));
            continue;
          }
          throw err;
        }
      }

      if (this.cancelled) return;

      // 2. Pull incremental remote deltas until caught up (with sequence gap & rollback guard)
      let cursor = await this.store.getLastPulledSeq();
      if (this.cancelled) return;
      let gapWarning: string | null = null;
      let handledSequenceGap = false;

      while (!this.cancelled) {
        const res = await this.transport.pull(this.vaultId, cursor, 400);
        if (this.cancelled) return;

        if (!handledSequenceGap) {
          const isPrunedGap = cursor > 0 && res.minRetainedSeq > cursor;
          const isRollbackGap = cursor > res.latestSeq;
          if (isPrunedGap || isRollbackGap) {
            handledSequenceGap = true;
            const prevCursor = cursor;
            const reason = isRollbackGap ? 'server_rollback' : 'history_pruned';
            const customNext = await this.store.onSequenceGapDetected?.({
              localCursor: prevCursor,
              minRetainedSeq: res.minRetainedSeq,
              latestSeq: res.latestSeq,
              reason
            });
            if (this.cancelled) return;
            cursor =
              typeof customNext === 'number' && Number.isFinite(customNext) && customNext >= 0
                ? Math.floor(customNext)
                : isRollbackGap
                  ? 0
                  : res.minRetainedSeq;
            await this.store.setLastPulledSeq(cursor);
            if (this.cancelled) return;
            gapWarning = isRollbackGap
              ? `检测到同步服务端历史序号发生回退（本机 #${prevCursor} > 服务端 #${res.latestSeq}），已自动重置游标重新拉取`
              : `远端已清理早期历史记录（本机 #${prevCursor} < 最早保留 #${res.minRetainedSeq}），已对齐至保留起点`;
            if (isRollbackGap || cursor !== prevCursor) {
              continue;
            }
          }
        }

        if (res.ops.length > 0) {
          await this.store.applyRemoteOps(res.ops);
          if (this.cancelled) return;
          cursor = res.ops[res.ops.length - 1]!.seq;
          await this.store.setLastPulledSeq(cursor);
          if (this.cancelled) return;
        } else if (res.latestSeq > cursor) {
          cursor = res.latestSeq;
          await this.store.setLastPulledSeq(cursor);
          if (this.cancelled) return;
        }
        if (!res.hasMore) break;
      }

      if (this.cancelled) return;
      const finalPending = await this.store.countOutbox();
      if (this.cancelled) return;

      if (gapWarning) {
        this.setState({
          status: 'warning',
          pendingCount: finalPending,
          lastSyncedAt: Date.now(),
          lastError: gapWarning
        });
        return;
      }

      this.setState({
        status: 'synced',
        pendingCount: finalPending,
        lastSyncedAt: Date.now(),
        lastError: null
      });
    } catch (err) {
      if (this.cancelled) return;
      const msg = err instanceof Error ? err.message : String(err);
      const isOffline = /fetch failed|network|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|502|503|504|abort/i.test(
        msg
      );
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

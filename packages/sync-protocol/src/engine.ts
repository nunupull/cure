/**
 * AIMD adaptive batch sync state machine.
 * Pluggable transport & local store so it runs identically in Electron, Web, and unit tests.
 */

import type { PullResponse, PushResponse, SequencedOp, SyncOpEnvelope } from './contracts';

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'offline' | 'error';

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

export interface LocalSyncStore {
  getLastPulledSeq(): Promise<number>;
  setLastPulledSeq(seq: number): Promise<void>;
  peekOutbox(limit: number): Promise<SyncOpEnvelope[]>;
  countOutbox(): Promise<number>;
  removeOutbox(clientOpIds: string[]): Promise<void>;
  applyRemoteOps(ops: SequencedOp[]): Promise<void>;
}

export class SyncEngine {
  private readonly defaultBatchSize = 50;
  private batchSize = 50;
  private consecutiveSuccess = 0;
  private running = false;
  private rerunRequested = false;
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

  private setState(patch: Partial<SyncState>): void {
    this.state = { ...this.state, ...patch, batchSize: this.batchSize };
    for (const l of this.listeners) l(this.state);
  }

  async syncNow(): Promise<void> {
    if (this.running) {
      this.rerunRequested = true;
      return;
    }
    this.running = true;
    this.setState({ status: 'syncing', lastError: null });

    try {
      // 1. Push pending local outbox with AIMD batch sizing
      while (true) {
        const batch = await this.store.peekOutbox(this.batchSize);
        if (batch.length === 0) break;
        try {
          const res = await this.transport.push(this.vaultId, this.deviceId, batch);
          const retryableIds = new Set(
            res.rejected.filter((r) => r.retryable).map((r) => r.clientOpId)
          );
          const doneIds = batch
            .map((op) => op.clientOpId)
            .filter((id) => !retryableIds.has(id));
          if (doneIds.length > 0) {
            await this.store.removeOutbox(doneIds);
          }
          this.consecutiveSuccess += 1;
          if (this.consecutiveSuccess >= 20 && this.batchSize < this.defaultBatchSize) {
            this.batchSize = Math.min(this.defaultBatchSize, this.batchSize * 2);
            this.consecutiveSuccess = 0;
          }
          const remaining = await this.store.countOutbox();
          this.setState({ pendingCount: remaining });
          if (retryableIds.size === batch.length) break;
        } catch (err) {
          this.consecutiveSuccess = 0;
          if (this.batchSize > 1) {
            this.batchSize = Math.max(1, Math.floor(this.batchSize / 2));
            continue;
          }
          throw err;
        }
      }

      // 2. Pull incremental remote deltas until caught up
      let cursor = await this.store.getLastPulledSeq();
      while (true) {
        const res = await this.transport.pull(this.vaultId, cursor, 400);
        if (res.ops.length > 0) {
          await this.store.applyRemoteOps(res.ops);
          cursor = res.ops[res.ops.length - 1]!.seq;
          await this.store.setLastPulledSeq(cursor);
        } else if (res.latestSeq > cursor) {
          cursor = res.latestSeq;
          await this.store.setLastPulledSeq(cursor);
        }
        if (!res.hasMore) break;
      }

      this.setState({
        status: 'synced',
        pendingCount: await this.store.countOutbox(),
        lastSyncedAt: Date.now(),
        lastError: null
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isOffline = /fetch failed|network|ECONNREFUSED|ENOTFOUND|abort/i.test(msg);
      this.setState({
        status: isOffline ? 'offline' : 'error',
        lastError: msg,
        pendingCount: await this.store.countOutbox().catch(() => this.state.pendingCount)
      });
    } finally {
      this.running = false;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        void this.syncNow();
      }
    }
  }
}

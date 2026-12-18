import { describe, expect, it } from 'vitest';
import { SyncEngine, type LocalSyncStore, type SequencedOp, type SyncOpEnvelope, type SyncTransport } from '../index';

function createMemoryHarness() {
  const serverOps: SequencedOp[] = [];
  const seen = new Set<string>();
  let failUntilBatchSize = 1000;

  const transport: SyncTransport = {
    push: async (_vaultId, _deviceId, ops) => {
      if (ops.length > failUntilBatchSize) {
        throw new Error('HTTP 413 payload too large');
      }
      let accepted = 0;
      let dup = 0;
      for (const op of ops) {
        if (seen.has(op.clientOpId)) {
          dup += 1;
          continue;
        }
        seen.add(op.clientOpId);
        serverOps.push({ ...op, seq: serverOps.length + 1, serverTime: Date.now() });
        accepted += 1;
      }
      return { acceptedCount: accepted, duplicateCount: dup, latestSeq: serverOps.length, rejected: [] };
    },
    pull: async (_vaultId, sinceSeq, limit) => {
      const slice = serverOps.filter((o) => o.seq > sinceSeq).slice(0, limit);
      const latestSeq = serverOps.length;
      const last = slice.length > 0 ? slice[slice.length - 1]!.seq : sinceSeq;
      return { ops: slice, latestSeq, hasMore: last < latestSeq, minRetainedSeq: 0 };
    }
  };

  const makeClient = (deviceId: string) => {
    let cursor = 0;
    const outbox: SyncOpEnvelope[] = [];
    const applied: SequencedOp[] = [];
    const store: LocalSyncStore = {
      getLastPulledSeq: async () => cursor,
      setLastPulledSeq: async (s) => {
        cursor = s;
      },
      peekOutbox: async (limit) => outbox.slice(0, limit),
      countOutbox: async () => outbox.length,
      removeOutbox: async (ids) => {
        const set = new Set(ids);
        for (let i = outbox.length - 1; i >= 0; i--) {
          if (set.has(outbox[i]!.clientOpId)) outbox.splice(i, 1);
        }
      },
      applyRemoteOps: async (ops) => {
        applied.push(...ops);
      }
    };
    const engine = new SyncEngine('vault-1', deviceId, transport, store);
    return { engine, outbox, applied, getCursor: () => cursor };
  };

  return {
    setMaxBatch: (n: number) => {
      failUntilBatchSize = n;
    },
    makeClient,
    serverOps
  };
}

describe('SyncEngine (AIMD + multi-device convergence)', () => {
  it('halves batch size on 413 until it fits, then converges both devices', async () => {
    const h = createMemoryHarness();
    h.setMaxBatch(6);
    const devA = h.makeClient('devA');
    const devB = h.makeClient('devB');

    for (let i = 0; i < 15; i++) {
      devA.outbox.push({
        clientOpId: `op-a-${String(i).padStart(4, '0')}`,
        hlc: `0000000001000:${i.toString(16).padStart(4, '0')}:devA`,
        entityType: 'placement',
        entityId: 'p1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: btoa(JSON.stringify({ field: 'x', value: i * 10 }))
      });
    }

    await devA.engine.syncNow();
    expect(devA.engine.getState().status).toBe('synced');
    expect(devA.outbox).toHaveLength(0);
    expect(devA.engine.getState().batchSize).toBeLessThanOrEqual(6);
    expect(h.serverOps).toHaveLength(15);

    await devB.engine.syncNow();
    expect(devB.applied).toHaveLength(15);
    expect(devB.getCursor()).toBe(15);
  });
});

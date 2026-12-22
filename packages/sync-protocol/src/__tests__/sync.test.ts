import { describe, expect, it } from 'vitest';
import {
  SyncEngine,
  computeBlobHmacId,
  computeBlobLookupId,
  decryptPayload,
  deriveVaultKeys,
  encryptPayload,
  generateSaltBase64,
  type LocalSyncStore,
  type SequencedOp,
  type SyncOpEnvelope,
  type SyncTransport
} from '../index';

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

  it('supports warning state reporting and cancel() to stop in-flight sync', async () => {
    const h = createMemoryHarness();
    const dev = h.makeClient('dev-warn');
    await dev.engine.syncNow();
    expect(dev.engine.getState().status).toBe('synced');

    dev.engine.reportWarning('1 个附件未完成上传');
    expect(dev.engine.getState().status).toBe('warning');
    expect(dev.engine.getState().lastError).toContain('附件');

    dev.engine.cancel();
    expect(dev.engine.getState().status).toBe('idle');
    dev.outbox.push({
      clientOpId: 'op-after-cancel',
      hlc: '0000000002000:0001:dev-warn',
      entityType: 'leaf',
      entityId: 'l1',
      kind: 'field',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: btoa(JSON.stringify({ field: 'title', value: 'blocked' }))
    });
    await dev.engine.syncNow();
    expect(dev.outbox).toHaveLength(1);
  });
});

describe('Optional E2EE WebCrypto helpers', () => {
  it('round-trips AES-256-GCM payloads, rejects wrong key and tampering, and derives stable blob HMACs', async () => {
    const salt = generateSaltBase64();
    const keys = await deriveVaultKeys('correct horse battery staple', salt, 10_000);
    const sameKeys = await deriveVaultKeys('correct horse battery staple', salt, 10_000);
    const wrongKeys = await deriveVaultKeys('wrong passphrase', salt, 10_000);

    expect(keys.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(sameKeys.keyId).toBe(keys.keyId);

    const plaintext = new TextEncoder().encode('宣纸与松烟 · Cure E2EE');
    const enc = await encryptPayload(keys.encKey, plaintext);
    expect(enc.ciphertext).not.toBe('');

    const dec = await decryptPayload(sameKeys.encKey, enc.nonce, enc.ciphertext);
    expect(new TextDecoder().decode(dec)).toBe('宣纸与松烟 · Cure E2EE');

    // Wrong passphrase fails authentication tag
    await expect(decryptPayload(wrongKeys.encKey, enc.nonce, enc.ciphertext)).rejects.toThrow();

    // Tampered ciphertext fails authentication tag
    const tampered =
      enc.ciphertext.slice(0, -2) + (enc.ciphertext.endsWith('AA') ? 'BB' : 'AA');
    await expect(decryptPayload(keys.encKey, enc.nonce, tampered)).rejects.toThrow();

    // Deterministic HMAC IDs differing from wrong key
    const hmac1 = await computeBlobHmacId(keys.macKey, plaintext);
    const hmac2 = await computeBlobHmacId(sameKeys.macKey, plaintext);
    const hmacWrong = await computeBlobHmacId(wrongKeys.macKey, plaintext);
    expect(hmac1).toMatch(/^[0-9a-f]{64}$/);
    expect(hmac1).toBe(hmac2);
    expect(hmac1).not.toBe(hmacWrong);

    const lookup = await computeBlobLookupId(keys.macKey, 'a'.repeat(64));
    expect(lookup).toMatch(/^[0-9a-f]{64}$/);
    expect(lookup).not.toBe('a'.repeat(64));
  });
});

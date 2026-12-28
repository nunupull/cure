import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as Y from 'yjs';
import type { IpcMain, IpcMainInvokeEvent, SafeStorage } from 'electron';
import type { EntityType, HlcClock } from '@cure/core';
import type { SyncPushOp } from '@cure/sync-protocol';
import { loadAiConfigFile, runAiAgent, saveAiConfigFile, testAiConnection } from '../aiRunner';
import type { SqlitePool } from '../db/pool';
import { loadVaultSnapshot } from '../vaultRepository';
import type { LocalEmbeddingIndexer } from '../embeddings';
import {
  resolveLocalCliMcpEntryPath,
  type createMainOperationAdapter,
  type LocalBridgeHandle
} from '../localBridge';
import { applyRemoteWithHistoryGuard } from '../manuscriptHistoryIpc';
import type { MobileBridgeHandle } from '../mobileBridge';
import {
  applyRemoteOpsInDb,
  bindSyncTargetInDb,
  countSyncOutbox,
  peekSyncOutbox,
  removeSyncOutbox,
  type IncomingRemoteOp
} from '../syncRepository';
import {
  extractAffectedSourceIdsFromRemoteOps,
  syncSourceAndAnnotationFtsInDb
} from './searchOcrIpc';
import { executeNodeWebDavRequest } from '../webdavProxy';
import type {
  AiConfigPayload,
  AiConnectionTestResult,
  S3IpcRequest,
  S3IpcResponse,
  WebDavIpcRequest,
  WebDavIpcResponse
} from '../../shared/ipc';

export type NodeS3Executor = (
  req: {
    method: 'GET' | 'PUT' | 'HEAD';
    url: string;
    headers?: Record<string, string>;
    body?: Uint8Array | null;
    timeoutMs?: number;
  },
  opts?: { blockedLoopbackPorts?: number[] }
) => Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;

export interface RegisterSyncAiBridgeIpcDeps {
  ipcMain: Pick<IpcMain, 'handle'>;
  safeStorage: Pick<SafeStorage, 'isEncryptionAvailable' | 'encryptString' | 'decryptString'>;
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  getPool: () => SqlitePool;
  ensureMainHlcClock: (db: SqlitePool) => Promise<HlcClock>;
  userDataPath: string;
  vaultDir: string;
  embeddingIndexer: LocalEmbeddingIndexer;
  mainOperationAdapter: ReturnType<typeof createMainOperationAdapter>;
  getLocalBridge: () => LocalBridgeHandle | null;
  getMobileBridge: () => MobileBridgeHandle | null;
  getBlockedLoopbackPorts: () => number[];
  onRemoteApplied: () => void;
  executeS3Request?: NodeS3Executor;
}

async function readTargetBoundCursor(
  db: SqlitePool,
  metaKey: 'webdav_cursor' | 's3_cursor',
  targetKey: string
): Promise<string | null> {
  const rows = await db.query<{ value: string }>('SELECT value FROM vault_meta WHERE key = ?', [metaKey]);
  if (!rows[0]?.value) return null;
  try {
    const parsed = JSON.parse(rows[0].value) as { targetKey?: string; cursor?: string | null };
    return parsed.targetKey === String(targetKey || '').trim() ? (parsed.cursor ?? null) : null;
  } catch {
    return null;
  }
}

async function writeTargetBoundCursor(
  db: SqlitePool,
  metaKey: 'webdav_cursor' | 's3_cursor',
  targetKey: string,
  cursor: string | null
): Promise<void> {
  if (!cursor) {
    await db.run('DELETE FROM vault_meta WHERE key = ?', [metaKey]);
    return;
  }
  const payload = JSON.stringify({ targetKey: String(targetKey || '').trim(), cursor });
  await db.run('INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)', [metaKey, payload]);
}

export async function buildCheckpointSnapshotOpsFromDb(db: SqlitePool): Promise<SyncPushOp[]> {
  const [snap, clockRows] = await Promise.all([
    loadVaultSnapshot(db),
    db.queryOnWriter<{ entity_type: string; entity_id: string; field: string; hlc: string }>(
      'SELECT entity_type, entity_id, field, hlc FROM field_clocks'
    )
  ]);
  const fieldHlc = new Map<string, string>();
  const minEntityHlc = new Map<string, string>();
  const maxEntityHlc = new Map<string, string>();
  for (const r of clockRows) {
    const eKey = `${r.entity_type}\0${r.entity_id}`;
    fieldHlc.set(`${eKey}\0${r.field}`, r.hlc);
    const curMin = minEntityHlc.get(eKey);
    if (!curMin || r.hlc < curMin) minEntityHlc.set(eKey, r.hlc);
    const curMax = maxEntityHlc.get(eKey);
    if (!curMax || r.hlc > curMax) maxEntityHlc.set(eKey, r.hlc);
  }
  const seedFallbackHlc = `0000000000001:0000:${snap.meta.deviceId || 'seed'}`;
  const ops: SyncPushOp[] = [];
  const emit = (entityType: EntityType, list: Array<{ id: string } & Record<string, unknown>>): void => {
    for (const item of list) {
      const eKey = `${entityType}\0${item.id}`;
      const minHlc = minEntityHlc.get(eKey);
      if (!minHlc && !(entityType === 'leaf' && snap.yjsStates[item.id])) continue;
      const baseHlc = minHlc ?? seedFallbackHlc;
      for (const [field, value] of Object.entries(item)) {
        if (field === 'id' || value === undefined) continue;
        const hlc = fieldHlc.get(`${eKey}\0${field}`) ?? baseHlc;
        const opHash = crypto.createHash('sha256').update(`${eKey}\0${field}\0${hlc}`).digest('hex').slice(0, 32);
        ops.push({
          clientOpId: `ckpt:${opHash}`, hlc, entityType, entityId: item.id,
          kind: 'field', encryptionMode: 'none', keyId: null, nonce: null,
          payload: Buffer.from(JSON.stringify({ field, value }), 'utf8').toString('base64')
        });
      }
    }
  };
  emit('desk', snap.desks as unknown as Array<{ id: string } & Record<string, unknown>>);
  emit('folio', snap.folios as unknown as Array<{ id: string } & Record<string, unknown>>);
  emit('leaf', snap.leaves as unknown as Array<{ id: string } & Record<string, unknown>>);
  emit('placement', snap.placements as unknown as Array<{ id: string } & Record<string, unknown>>);
  emit('thread', snap.threads as unknown as Array<{ id: string } & Record<string, unknown>>);
  emit('source', snap.sources as unknown as Array<{ id: string } & Record<string, unknown>>);
  emit('annotation', snap.annotations as unknown as Array<{ id: string } & Record<string, unknown>>);
  emit('ink_stroke', (snap.inkStrokes ?? []) as unknown as Array<{ id: string } & Record<string, unknown>>);

  for (const [leafId, rawJson] of Object.entries(snap.yjsStates)) {
    try {
      const chunks = (JSON.parse(rawJson) as string[])
        .filter(Boolean)
        .map((b64) => new Uint8Array(Buffer.from(b64, 'base64')));
      if (chunks.length === 0) continue;
      const merged = chunks.length === 1 ? chunks[0]! : Y.mergeUpdates(chunks);
      const hlc = maxEntityHlc.get(`leaf\0${leafId}`) ?? seedFallbackHlc;
      const opHash = crypto.createHash('sha256').update(`yjs\0${leafId}\0${hlc}`).update(merged).digest('hex').slice(0, 32);
      ops.push({
        clientOpId: `ckpt-yjs:${opHash}`, hlc, entityType: 'leaf', entityId: leafId,
        kind: 'yjs_snapshot', encryptionMode: 'none', keyId: null, nonce: null,
        payload: Buffer.from(merged).toString('base64')
      });
    } catch {}
  }
  return ops;
}

export function registerSyncAiBridgeIpc(deps: RegisterSyncAiBridgeIpcDeps): void {
  const {
    ipcMain, safeStorage, isTrustedSender, getPool, ensureMainHlcClock,
    userDataPath, vaultDir, embeddingIndexer, mainOperationAdapter,
    getLocalBridge, getMobileBridge, getBlockedLoopbackPorts, onRemoteApplied
  } = deps;
  const activeAiRuns = new Map<string, AbortController>();

  ipcMain.handle('cure:sync:outbox-count', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return countSyncOutbox(getPool());
  });

  ipcMain.handle('cure:sync:outbox-peek', async (event, limit = 50) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return peekSyncOutbox(getPool(), limit);
  });

  ipcMain.handle('cure:sync:outbox-remove', async (event, clientOpIds: string[]) => {
    if (!isTrustedSender(event)) return;
    await removeSyncOutbox(getPool(), clientOpIds);
  });

  ipcMain.handle('cure:sync:checkpoint-ops', async (event): Promise<SyncPushOp[]> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return buildCheckpointSnapshotOpsFromDb(getPool());
  });

  ipcMain.handle('cure:sync:bind-target', async (event, targetKey: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return bindSyncTargetInDb(getPool(), targetKey);
  });

  ipcMain.handle('cure:sync:apply-remote', async (event, ops: IncomingRemoteOp[]) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const db = getPool();
    const mainClock = await ensureMainHlcClock(db);
    const res = await applyRemoteWithHistoryGuard(db, vaultDir, ops, () =>
      applyRemoteOpsInDb(db, mainClock, ops)
    );
    if (res.applied > 0) {
      const srcIds = await extractAffectedSourceIdsFromRemoteOps(db, ops);
      if (srcIds.size > 0) await syncSourceAndAnnotationFtsInDb(db, srcIds);
      onRemoteApplied();
    }
    return res;
  });

  const sessionFile = path.join(userDataPath, 'cure-sync-session.bin');
  ipcMain.handle('cure:sync:session-save', (event, raw: string | null) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    if (raw === null) {
      if (fs.existsSync(sessionFile)) fs.rmSync(sessionFile, { force: true });
      return;
    }
    const payload = safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(raw)
      : Buffer.from(raw, 'utf8');
    fs.writeFileSync(sessionFile, payload, { mode: 0o600 });
  });

  ipcMain.handle('cure:sync:session-load', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    if (!fs.existsSync(sessionFile)) return null;
    try {
      const buf = fs.readFileSync(sessionFile);
      return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8');
    } catch {
      return null;
    }
  });

  ipcMain.handle('cure:sync:webdav-request', async (event, req: WebDavIpcRequest): Promise<WebDavIpcResponse> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const body =
      req.body instanceof Uint8Array
        ? req.body
        : req.bodyBase64
          ? new Uint8Array(Buffer.from(req.bodyBase64, 'base64'))
          : null;
    const res = await executeNodeWebDavRequest(
      { method: req.method, url: req.url, headers: req.headers, body, timeoutMs: req.timeoutMs },
      { blockedLoopbackPorts: getBlockedLoopbackPorts() }
    );
    if (req.binaryResponse) {
      return { status: res.status, headers: res.headers, body: res.body, bodyBase64: '' };
    }
    return {
      status: res.status, headers: res.headers, body: res.body,
      bodyBase64: Buffer.from(res.body).toString('base64')
    };
  });

  ipcMain.handle('cure:sync:webdav-cursor-get', async (event, targetKey: string): Promise<string | null> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return readTargetBoundCursor(getPool(), 'webdav_cursor', targetKey);
  });

  ipcMain.handle(
    'cure:sync:webdav-cursor-set',
    async (event, params: { targetKey: string; cursor: string | null }): Promise<void> => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      await writeTargetBoundCursor(getPool(), 'webdav_cursor', params.targetKey, params.cursor);
    }
  );

  ipcMain.handle('cure:sync:s3-request', async (event, req: S3IpcRequest): Promise<S3IpcResponse> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const body =
      req.body instanceof Uint8Array
        ? req.body
        : req.bodyBase64
          ? new Uint8Array(Buffer.from(req.bodyBase64, 'base64'))
          : null;
    const executor: NodeS3Executor =
      deps.executeS3Request ??
      ((s3Req, opts) =>
        executeNodeWebDavRequest(
          { method: s3Req.method, url: s3Req.url, headers: s3Req.headers, body: s3Req.body, timeoutMs: s3Req.timeoutMs },
          opts
        ));
    const res = await executor(
      { method: req.method, url: req.url, headers: req.headers, body, timeoutMs: req.timeoutMs },
      { blockedLoopbackPorts: getBlockedLoopbackPorts() }
    );
    return { status: res.status, headers: res.headers, body: res.body };
  });

  ipcMain.handle('cure:sync:s3-cursor-get', async (event, targetKey: string): Promise<string | null> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return readTargetBoundCursor(getPool(), 's3_cursor', targetKey);
  });

  ipcMain.handle(
    'cure:sync:s3-cursor-set',
    async (event, params: { targetKey: string; cursor: string | null }): Promise<void> => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      await writeTargetBoundCursor(getPool(), 's3_cursor', params.targetKey, params.cursor);
    }
  );

  ipcMain.handle('cure:ai:config-save', (event, cfg: AiConfigPayload) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const prev = loadAiConfigFile(userDataPath);
    const merged: AiConfigPayload = {
      ...cfg,
      embeddingModel: cfg.embeddingModel === undefined ? prev.embeddingModel : cfg.embeddingModel
    };
    saveAiConfigFile(userDataPath, merged);
    if (String(merged.embeddingModel ?? '').trim()) embeddingIndexer.scheduleBackgroundIndex(500);
    else embeddingIndexer.dispose();
  });

  ipcMain.handle('cure:ai:config-load', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return loadAiConfigFile(userDataPath);
  });

  ipcMain.handle('cure:ai:test', async (event, cfg: AiConfigPayload): Promise<AiConnectionTestResult> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return testAiConnection(cfg);
  });

  ipcMain.handle('cure:ai:cancel', (event, requestId: string): { canceled: boolean } => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const ctrl = activeAiRuns.get(String(requestId || ''));
    if (!ctrl) return { canceled: false };
    ctrl.abort();
    activeAiRuns.delete(String(requestId || ''));
    return { canceled: true };
  });

  ipcMain.handle(
    'cure:ai:run',
    async (
      event,
      params: {
        requestId?: string;
        prompt: string;
        activeDeskId: string | null;
        history?: Array<{ role: 'user' | 'assistant'; content: string }>;
      }
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const reqId = String(params.requestId || '').trim() || `ai-${crypto.randomUUID()}`;
      const ctrl = new AbortController();
      activeAiRuns.set(reqId, ctrl);
      try {
        return await runAiAgent({
          config: loadAiConfigFile(userDataPath),
          adapter: mainOperationAdapter,
          prompt: params.prompt,
          activeDeskId: params.activeDeskId,
          history: params.history,
          requestId: reqId,
          signal: ctrl.signal,
          onStreamEvent: (streamEv) => {
            try {
              if (!event.sender.isDestroyed()) event.sender.send('cure:ai:stream', streamEv);
            } catch {}
          }
        });
      } finally {
        activeAiRuns.delete(reqId);
      }
    }
  );

  ipcMain.handle('cure:bridge:info', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const lb = getLocalBridge();
    const cliMcpPath = resolveLocalCliMcpEntryPath();
    return lb
      ? { running: true, port: lb.port, tokenFile: lb.tokenFile, cliMcpPath }
      : { running: false, cliMcpPath };
  });

  ipcMain.handle('cure:mobile-bridge:info', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const mb = getMobileBridge();
    return mb ? mb.getInfo() : { running: false, connectedClients: 0, mobileDistReady: false };
  });

  ipcMain.handle('cure:mobile-bridge:rotate', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const mb = getMobileBridge();
    if (!mb) return { running: false, connectedClients: 0, mobileDistReady: false };
    const next = await mb.rotateToken();
    try {
      fs.writeFileSync(
        path.join(userDataPath, 'cure-mobile-bridge.json'),
        JSON.stringify({ url: next.url, urls: next.urls, port: next.port, updatedAt: Date.now() }, null, 2),
        { mode: 0o600 }
      );
    } catch {}
    return next;
  });

  ipcMain.handle('cure:bridge:screenshot', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return mainOperationAdapter.captureScreenshot();
  });
}

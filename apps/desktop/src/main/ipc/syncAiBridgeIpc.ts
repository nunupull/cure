import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as Y from 'yjs';
import type { IpcMain, IpcMainInvokeEvent, SafeStorage } from 'electron';
import type { EntityType, HlcClock } from '@cure/core';
import { EntityTypeSchema } from '@cure/core';
import type { SyncPushOp } from '@cure/sync-protocol';
import { loadAiConfigFile, runAiAgent, saveAiConfigFile, testAiConnection } from '../aiRunner';
import type { SqlitePool } from '../db/pool';
import {
  groupYjsRows,
  mapLeafRow,
  normalizeSourceKind,
  safeParseJsonRow
} from '../vaultRepository';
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

const ATOMIC_CHECKPOINT_UNION_SQL = `
  SELECT 'meta' AS tag, 0 AS ord, key AS c1, value AS c2, '' AS c3, '' AS j, NULL AS b FROM vault_meta
  UNION ALL SELECT 'clock', 0, entity_type, entity_id, field, hlc, NULL FROM field_clocks
  UNION ALL SELECT 'staged', 0, entity_type, entity_id, field, json_object('hlc', hlc, 'v', value_json), NULL FROM staged_remote_fields
  UNION ALL SELECT 'desk', 0, id, '', '', json_object('id', id, 'title', title, 'flowMode', flow_mode, 'parentDeskId', parent_desk_id, 'viewport_json', viewport_json, 'createdAt', created_at, 'updatedAt', updated_at, 'deletedAtHlc', deleted_at_hlc), NULL FROM desks
  UNION ALL SELECT 'folio', 0, id, '', '', json_object('id', id, 'deskId', desk_id, 'parentFolioId', parent_folio_id, 'title', title, 'tint', tint, 'x', x, 'y', y, 'width', width, 'height', height, 'isCollapsed', is_collapsed, 'orderKey', order_key, 'zIndex', z_index, 'deletedAtHlc', deleted_at_hlc), NULL FROM folios
  UNION ALL SELECT 'leaf', 0, id, '', '', json_object('id', id, 'title', title, 'plain_text', plain_text, 'content_md', content_md, 'tags_json', tags_json, 'status', status, 'source_id', source_id, 'source_page', source_page, 'source_annotation_id', source_annotation_id, 'daybook_date', daybook_date, 'created_by', created_by, 'kind', kind, 'widget_code', widget_code, 'widget_data_json', widget_data_json, 'created_at', created_at, 'updated_at', updated_at, 'deleted_at_hlc', deleted_at_hlc), NULL FROM leaves
  UNION ALL SELECT 'placement', 0, id, '', '', json_object('id', id, 'deskId', desk_id, 'leafId', leaf_id, 'folioId', folio_id, 'x', x, 'y', y, 'width', width, 'height', height, 'isAutoHeight', is_auto_height, 'isFolded', is_folded, 'tint', tint, 'flowRole', flow_role, 'orderKey', order_key, 'bridgeNote', bridge_note, 'headingShift', heading_shift, 'zIndex', z_index, 'deletedAtHlc', deleted_at_hlc), NULL FROM placements
  UNION ALL SELECT 'thread', 0, id, '', '', json_object('id', id, 'deskId', desk_id, 'kind', kind, 'fromType', from_type, 'fromId', from_id, 'fromSide', from_side, 'toType', to_type, 'toId', to_id, 'toSide', to_side, 'routeStyle', route_style, 'label', label, 'tint', tint, 'control_points_json', control_points_json, 'deletedAtHlc', deleted_at_hlc), NULL FROM threads
  UNION ALL SELECT 'source', 0, id, '', '', json_object('id', id, 'kind', kind, 'title', title, 'url', url, 'blobId', blob_id, 'contentMd', content_md, 'contentHtml', content_html, 'excerpt', excerpt, 'pageCount', page_count, 'author', author, 'siteName', site_name, 'createdAt', created_at, 'updatedAt', updated_at, 'deletedAtHlc', deleted_at_hlc), NULL FROM sources
  UNION ALL SELECT 'annotation', 0, id, '', '', json_object('id', id, 'sourceId', source_id, 'kind', kind, 'page', page, 'rotation', rotation, 'rects_json', rects_json, 'quote', quote, 'note', note, 'color', color, 'anchorPrefix', anchor_prefix, 'anchorSuffix', anchor_suffix, 'sortKey', sort_key, 'leafId', leaf_id, 'createdAt', created_at, 'updatedAt', updated_at, 'deletedAtHlc', deleted_at_hlc), NULL FROM annotations
  UNION ALL SELECT 'ink_stroke', 0, id, '', '', json_object('id', id, 'deskId', desk_id, 'points_json', points_json, 'color', color, 'size', size, 'opacity', opacity, 'createdAt', created_at, 'deletedAtHlc', deleted_at_hlc), NULL FROM ink_strokes
  UNION ALL SELECT 'yjs_snap', 0, leaf_id, '', '', '', snapshot_blob FROM yjs_snapshots
  UNION ALL SELECT 'yjs_upd', id, leaf_id, '', '', '', update_blob FROM yjs_updates
  ORDER BY tag ASC, ord ASC
`;

export async function buildCheckpointSnapshotOpsFromDb(db: SqlitePool): Promise<SyncPushOp[]> {
  // Single writer-queued statement executes inside one SQLite MVCC read cursor (zero torn cross-table reads)
  const rows = await db.queryOnWriter<{
    tag: string; ord: number; c1: string; c2: string; c3: string; j: string; b: Uint8Array | null;
  }>(ATOMIC_CHECKPOINT_UNION_SQL);

  let deviceId = 'seed';
  const fieldHlc = new Map<string, string>();
  const minEntityHlc = new Map<string, string>();
  const maxEntityHlc = new Map<string, string>();
  const stagedOps: SyncPushOp[] = [];
  const buckets: Record<EntityType, Array<{ id: string } & Record<string, unknown>>> = {
    desk: [], folio: [], leaf: [], placement: [], thread: [], source: [], annotation: [], ink_stroke: []
  };
  const yjsSnaps: Array<{ leaf_id: string; snapshot_blob: Uint8Array }> = [];
  const yjsUpds: Array<{ leaf_id: string; update_blob: Uint8Array }> = [];

  for (const r of rows) {
    if (r.tag === 'meta') {
      if (r.c1 === 'device_id' && r.c2) deviceId = r.c2;
      continue;
    }
    if (r.tag === 'clock') {
      const eKey = `${r.c1}\0${r.c2}`;
      fieldHlc.set(`${eKey}\0${r.c3}`, r.j);
      const curMin = minEntityHlc.get(eKey);
      if (!curMin || r.j < curMin) minEntityHlc.set(eKey, r.j);
      const curMax = maxEntityHlc.get(eKey);
      if (!curMax || r.j > curMax) maxEntityHlc.set(eKey, r.j);
      continue;
    }
    if (r.tag === 'staged') {
      const parsedType = EntityTypeSchema.safeParse(r.c1);
      if (!parsedType.success || !r.c2 || !r.c3) continue;
      try {
        const meta = JSON.parse(r.j) as { hlc: string; v: string };
        const value = JSON.parse(meta.v) as unknown;
        const opHash = crypto.createHash('sha256').update(`staged\0${r.c1}\0${r.c2}\0${r.c3}\0${meta.hlc}`).digest('hex').slice(0, 32);
        stagedOps.push({
          clientOpId: `ckpt-stg:${opHash}`, hlc: meta.hlc, entityType: parsedType.data, entityId: r.c2,
          kind: 'field', encryptionMode: 'none', keyId: null, nonce: null,
          payload: Buffer.from(JSON.stringify({ field: r.c3, value }), 'utf8').toString('base64')
        });
      } catch {}
      continue;
    }
    if (r.tag === 'yjs_snap' && r.b) { yjsSnaps.push({ leaf_id: r.c1, snapshot_blob: r.b }); continue; }
    if (r.tag === 'yjs_upd' && r.b) { yjsUpds.push({ leaf_id: r.c1, update_blob: r.b }); continue; }

    const raw = safeParseJsonRow<Record<string, unknown>>(r.j, {});
    if (!raw.id) continue;
    if (r.tag === 'leaf') {
      buckets.leaf.push(mapLeafRow(raw) as unknown as { id: string } & Record<string, unknown>);
    } else if (r.tag === 'desk') {
      buckets.desk.push({
        id: String(raw.id), title: String(raw.title), flowMode: raw.flowMode === 'curated' ? 'curated' : 'spatial',
        parentDeskId: raw.parentDeskId ? String(raw.parentDeskId) : null,
        viewport: safeParseJsonRow(raw.viewport_json, { x: 80, y: 60, zoom: 0.9 }),
        createdAt: Number(raw.createdAt), updatedAt: Number(raw.updatedAt),
        deletedAtHlc: raw.deletedAtHlc ? String(raw.deletedAtHlc) : null
      });
    } else if (r.tag === 'folio') {
      buckets.folio.push({
        ...raw, id: String(raw.id), parentFolioId: raw.parentFolioId ? String(raw.parentFolioId) : null,
        isCollapsed: Number(raw.isCollapsed) === 1, deletedAtHlc: raw.deletedAtHlc ? String(raw.deletedAtHlc) : null
      });
    } else if (r.tag === 'placement') {
      buckets.placement.push({
        ...raw, id: String(raw.id), folioId: raw.folioId ? String(raw.folioId) : null,
        isAutoHeight: Number(raw.isAutoHeight) === 1, isFolded: Number(raw.isFolded) === 1,
        deletedAtHlc: raw.deletedAtHlc ? String(raw.deletedAtHlc) : null
      });
    } else if (r.tag === 'thread') {
      const { control_points_json, ...rest } = raw;
      buckets.thread.push({
        ...rest, id: String(raw.id), controlPoints: safeParseJsonRow(control_points_json, []),
        deletedAtHlc: raw.deletedAtHlc ? String(raw.deletedAtHlc) : null
      });
    } else if (r.tag === 'source') {
      buckets.source.push({
        ...raw, id: String(raw.id), kind: normalizeSourceKind(raw.kind),
        url: raw.url ? String(raw.url) : null, blobId: raw.blobId ? String(raw.blobId) : null,
        deletedAtHlc: raw.deletedAtHlc ? String(raw.deletedAtHlc) : null
      });
    } else if (r.tag === 'annotation') {
      const { rects_json, ...rest } = raw;
      buckets.annotation.push({
        ...rest, id: String(raw.id), rects: safeParseJsonRow(rects_json, []),
        leafId: raw.leafId ? String(raw.leafId) : null, deletedAtHlc: raw.deletedAtHlc ? String(raw.deletedAtHlc) : null
      });
    } else if (r.tag === 'ink_stroke') {
      const { points_json, ...rest } = raw;
      buckets.ink_stroke.push({
        ...rest, id: String(raw.id), points: safeParseJsonRow(points_json, []),
        deletedAtHlc: raw.deletedAtHlc ? String(raw.deletedAtHlc) : null
      });
    }
  }

  const yjsStates = groupYjsRows(yjsUpds, yjsSnaps);
  const seedFallbackHlc = `0000000000001:0000:${deviceId || 'seed'}`;
  const ops: SyncPushOp[] = [...stagedOps];

  for (const entityType of ['desk', 'folio', 'leaf', 'placement', 'thread', 'source', 'annotation', 'ink_stroke'] as const) {
    for (const item of buckets[entityType]) {
      const eKey = `${entityType}\0${item.id}`;
      const minHlc = minEntityHlc.get(eKey);
      if (!minHlc && !(entityType === 'leaf' && yjsStates[item.id])) continue;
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
  }

  for (const [leafId, rawJson] of Object.entries(yjsStates)) {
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

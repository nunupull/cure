/**
 * First-class Cure Self-Hosted Cloud Sync Client for Mobile:
 * - Speaks the exact `@cure/sync-server` HTTP + WebSocket protocol
 * - Reconciles HLC field-level LWW clocks, staged cross-page entity fields, and Yjs CRDT updates
 * - Works over 4G/5G/Wi-Fi anywhere even when the user's PC is powered off
 * - Supports automatic single-flight JWT refresh and offline outbox queuing
 */

import {
  HlcClock,
  extractTitleFromMarkdown,
  markdownToPlainText,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type Thread
} from '@cure/core';
import {
  base64ToBytes,
  bytesToBase64,
  type PullResponse,
  type PushResponse,
  type SequencedOp,
  type SyncOpEnvelope
} from '@cure/sync-protocol';
import type { MobileBlob, MobileSource } from '../store/mobileStore';
import type { CachedVaultRecord, CloudSyncSession } from './offlineVaultCache';
import {
  buildBase64YjsUpdateFromMarkdown,
  reconcileBase64YjsToMarkdown
} from './mobileYjsCodec';
import { safeRandomUUID, safeSha256Hex } from '../utils/ids';

export { buildBase64YjsUpdateFromMarkdown, reconcileBase64YjsToMarkdown };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export function normalizeServerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function buildMobileSyncTargetKey(serverUrl: string, vaultId: string, userId: string): string {
  let origin = normalizeServerUrl(serverUrl).toLowerCase();
  try {
    origin = new URL(origin).origin.toLowerCase();
  } catch {
    // keep normalized url
  }
  return `${origin}|${vaultId}|${userId}`;
}

export function encodeFieldPayload(field: string, value: unknown): string {
  return bytesToBase64(utf8Encoder.encode(JSON.stringify({ field, value })));
}

export function decodeFieldPayload(b64: string): { field: string; value: unknown } | null {
  try {
    const parsed = JSON.parse(utf8Decoder.decode(base64ToBytes(b64))) as {
      field?: unknown;
      value?: unknown;
    };
    if (typeof parsed.field !== 'string' || !parsed.field) return null;
    return { field: parsed.field, value: parsed.value };
  } catch {
    return null;
  }
}

/* ── Deterministic HLC + Staged Cross-Page Sync Op Materializer ───────────── */

export function createEmptyCachedVault(syncTargetKey: string | null = null): CachedVaultRecord {
  return {
    desks: [],
    folios: [],
    placements: [],
    threads: [],
    leaves: [],
    sources: [],
    blobs: [],
    fieldClocks: {},
    stagedFields: {},
    yjsByLeaf: {},
    lastPulledSeq: 0,
    syncTargetKey,
    updatedAt: Date.now()
  };
}

function toRecordMap<T extends { id: string }>(arr: T[]): Map<string, T> {
  return new Map(arr.map((x) => [x.id, { ...x }]));
}

export function materializeSyncOps(
  base: CachedVaultRecord,
  ops: ReadonlyArray<SequencedOp>
): CachedVaultRecord {
  const desks = toRecordMap(base.desks);
  const folios = toRecordMap(base.folios);
  const placements = toRecordMap(base.placements);
  const threads = toRecordMap(base.threads);
  const leaves = toRecordMap(base.leaves);
  const sources = toRecordMap(base.sources);
  const blobs = toRecordMap(base.blobs);

  const fieldClocks: Record<string, string> = { ...(base.fieldClocks ?? {}) };
  const staged: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(base.stagedFields ?? {})) {
    staged[k] = { ...v };
  }
  const yjsByLeaf: Record<string, string[]> = {};
  for (const [lid, list] of Object.entries(base.yjsByLeaf ?? {})) {
    yjsByLeaf[lid] = [...list];
  }
  const touchedYjsLeaves = new Set<string>();

  let maxSeq = base.lastPulledSeq ?? 0;

  for (const op of ops) {
    if (op.seq > maxSeq) maxSeq = op.seq;
    if (op.encryptionMode !== 'none') continue;

    if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') {
      const list = yjsByLeaf[op.entityId] ?? [];
      if (!list.includes(op.payload)) {
        list.push(op.payload);
        yjsByLeaf[op.entityId] = list;
        touchedYjsLeaves.add(op.entityId);
      }
      continue;
    }

    const decoded = decodeFieldPayload(op.payload);
    if (!decoded) continue;
    const { field, value } = decoded;
    const clockKey = `${op.entityType}:${op.entityId}:${field}`;
    const prevHlc = fieldClocks[clockKey];
    if (prevHlc && prevHlc >= op.hlc) continue;
    fieldClocks[clockKey] = op.hlc;

    const stageKey = `${op.entityType}:${op.entityId}`;
    const bag = (staged[stageKey] ??= {});
    bag[field] = value;

    const now = op.serverTime || Date.now();

    if (op.entityType === 'desk') {
      const cur = desks.get(op.entityId) ?? {
        id: op.entityId,
        title: '未命名白板',
        flowMode: 'spatial',
        parentDeskId: null,
        viewport: { x: 40, y: 20, zoom: 0.88 },
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      };
      Object.assign(cur, bag);
      desks.set(op.entityId, cur);
      delete staged[stageKey];
    } else if (op.entityType === 'leaf') {
      const cur = leaves.get(op.entityId) ?? {
        id: op.entityId,
        title: '未命名卡片',
        plainText: '',
        contentMd: '',
        tags: [],
        status: 'note',
        sourceId: null,
        sourcePage: null,
        sourceAnnotationId: null,
        daybookDate: null,
        createdBy: 'user',
        kind: 'note',
        widgetCode: '',
        widgetData: {},
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      };
      Object.assign(cur, bag);
      if (typeof cur.contentMd === 'string' && !cur.plainText) {
        cur.plainText = markdownToPlainText(cur.contentMd);
      }
      leaves.set(op.entityId, cur);
      delete staged[stageKey];
    } else if (op.entityType === 'folio') {
      const existing = folios.get(op.entityId);
      if (existing) {
        Object.assign(existing, bag);
        delete staged[stageKey];
      } else if (typeof bag.deskId === 'string' && bag.deskId) {
        const next: Folio = {
          id: op.entityId,
          deskId: String(bag.deskId),
          parentFolioId: (bag.parentFolioId as string | null) ?? null,
          title: String(bag.title ?? '新分组'),
          tint: (bag.tint as Folio['tint']) ?? 'default',
          x: Number(bag.x ?? 80),
          y: Number(bag.y ?? 80),
          width: Number(bag.width ?? 760),
          height: Number(bag.height ?? 380),
          isCollapsed: Boolean(bag.isCollapsed),
          orderKey: String(bag.orderKey ?? 'a0'),
          zIndex: Number(bag.zIndex ?? 1),
          deletedAtHlc: (bag.deletedAtHlc as string | null) ?? null
        };
        folios.set(op.entityId, next);
        delete staged[stageKey];
      }
    } else if (op.entityType === 'placement') {
      const existing = placements.get(op.entityId);
      if (existing) {
        Object.assign(existing, bag);
        delete staged[stageKey];
      } else if (typeof bag.deskId === 'string' && typeof bag.leafId === 'string') {
        const next: Placement = {
          id: op.entityId,
          deskId: String(bag.deskId),
          leafId: String(bag.leafId),
          folioId: (bag.folioId as string | null) ?? null,
          x: Number(bag.x ?? 100),
          y: Number(bag.y ?? 100),
          width: Number(bag.width ?? 340),
          height: Number(bag.height ?? 220),
          isAutoHeight: bag.isAutoHeight === undefined ? true : Boolean(bag.isAutoHeight),
          isFolded: Boolean(bag.isFolded),
          tint: (bag.tint as Placement['tint']) ?? 'default',
          flowRole: (bag.flowRole as Placement['flowRole']) ?? 'body',
          orderKey: String(bag.orderKey ?? 'a0'),
          bridgeNote: String(bag.bridgeNote ?? ''),
          headingShift: Number(bag.headingShift ?? 0),
          zIndex: Number(bag.zIndex ?? 10),
          deletedAtHlc: (bag.deletedAtHlc as string | null) ?? null
        };
        placements.set(op.entityId, next);
        delete staged[stageKey];
      }
    } else if (op.entityType === 'thread') {
      const existing = threads.get(op.entityId);
      if (existing) {
        Object.assign(existing, bag);
        delete staged[stageKey];
      } else if (
        typeof bag.deskId === 'string' &&
        typeof bag.fromId === 'string' &&
        typeof bag.toId === 'string'
      ) {
        const next: Thread = {
          id: op.entityId,
          deskId: String(bag.deskId),
          kind: bag.kind === 'spine' ? 'spine' : 'reference',
          fromType: bag.fromType === 'folio' ? 'folio' : 'placement',
          fromId: String(bag.fromId),
          fromSide: (bag.fromSide as Thread['fromSide']) ?? 'right',
          toType: bag.toType === 'folio' ? 'folio' : 'placement',
          toId: String(bag.toId),
          toSide: (bag.toSide as Thread['toSide']) ?? 'left',
          routeStyle: (bag.routeStyle as Thread['routeStyle']) ?? 'curve',
          label: String(bag.label ?? ''),
          tint: (bag.tint as Thread['tint']) ?? 'default',
          controlPoints: Array.isArray(bag.controlPoints) ? bag.controlPoints : [],
          deletedAtHlc: (bag.deletedAtHlc as string | null) ?? null
        };
        threads.set(op.entityId, next);
        delete staged[stageKey];
      }
    } else if (op.entityType === 'source') {
      const cur = sources.get(op.entityId) ?? {
        id: op.entityId,
        kind: 'pdf',
        title: '未命名文献',
        url: null,
        blobId: null,
        excerpt: '',
        pageCount: 0,
        author: '',
        siteName: ''
      };
      Object.assign(cur, bag);
      sources.set(op.entityId, cur);
      delete staged[stageKey];
    }
  }

  // Reconcile any newly updated Yjs CRDT docs back into leaf Markdown so mobile sees real-time desktop edits
  for (const leafId of touchedYjsLeaves) {
    const leaf = leaves.get(leafId);
    const list = yjsByLeaf[leafId];
    if (!leaf || !list?.length) continue;
    const reconciled = reconcileBase64YjsToMarkdown(list);
    if (reconciled) {
      leaf.contentMd = reconciled;
      leaf.plainText = markdownToPlainText(reconciled);
      leaf.title = extractTitleFromMarkdown(reconciled, leaf.title);
    }
  }

  return {
    desks: [...desks.values()].filter((d) => !d.deletedAtHlc),
    folios: [...folios.values()].filter((f) => !f.deletedAtHlc),
    placements: [...placements.values()].filter((p) => !p.deletedAtHlc),
    threads: [...threads.values()].filter((t) => !t.deletedAtHlc),
    leaves: [...leaves.values()].filter((l) => !l.deletedAtHlc),
    sources: [...sources.values()],
    blobs: [...blobs.values()],
    fieldClocks,
    stagedFields: staged,
    yjsByLeaf,
    lastPulledSeq: maxSeq,
    syncTargetKey: base.syncTargetKey ?? null,
    updatedAt: Date.now()
  };
}

/* ── Mobile Cloud Sync HTTP + WebSocket Transport ─────────────────────────── */

export class MobileCloudSyncClient {
  private clock: HlcClock;
  private refreshPromise: Promise<CloudSyncSession | null> | null = null;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private fetchImpl: typeof fetch;

  constructor(deviceId?: string, fetchImpl?: typeof fetch) {
    this.clock = new HlcClock(deviceId ?? `mob-${safeRandomUUID().slice(0, 8)}`);
    this.fetchImpl = fetchImpl ?? ((...args) => fetch(...args));
  }

  tickHlc(): string {
    return this.clock.tick();
  }

  makeFieldOps(
    entityType: SyncOpEnvelope['entityType'],
    entityId: string,
    fields: Record<string, unknown>
  ): SyncOpEnvelope[] {
    const out: SyncOpEnvelope[] = [];
    for (const [field, value] of Object.entries(fields)) {
      out.push({
        clientOpId: safeRandomUUID(),
        hlc: this.clock.tick(),
        entityType,
        entityId,
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload(field, value)
      });
    }
    return out;
  }

  makeYjsOp(leafId: string, b64Delta: string): SyncOpEnvelope {
    return {
      clientOpId: safeRandomUUID(),
      hlc: this.clock.tick(),
      entityType: 'leaf',
      entityId: leafId,
      kind: 'yjs_update',
      encryptionMode: 'none',
      keyId: null,
      nonce: null,
      payload: b64Delta
    };
  }

  async testConnection(rawUrl: string): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const base = normalizeServerUrl(rawUrl);
    if (!/^https?:\/\//i.test(base)) {
      return { ok: false, latencyMs: 0, error: '地址需以 http:// 或 https:// 开头' };
    }
    const start = Date.now();
    try {
      const res = await this.fetchImpl(`${base}/health`, { method: 'GET' });
      const latencyMs = Math.max(1, Date.now() - start);
      if (!res.ok) return { ok: false, latencyMs, error: `HTTP ${res.status}` };
      return { ok: true, latencyMs };
    } catch {
      return { ok: false, latencyMs: Date.now() - start, error: '无法连接到服务器' };
    }
  }

  async authenticate(params: {
    mode: 'login' | 'register';
    serverUrl: string;
    username: string;
    password: string;
    deviceId: string;
    deviceName?: string;
  }): Promise<CloudSyncSession> {
    const base = normalizeServerUrl(params.serverUrl);
    const endpoint = params.mode === 'register' ? '/v1/auth/register' : '/v1/auth/login';
    const res = await this.fetchImpl(`${base}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: params.username.trim(),
        password: params.password,
        deviceId: params.deviceId,
        deviceName: params.deviceName ?? 'Cure Mobile'
      })
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      accessToken: string;
      refreshToken: string;
      user: { id: string; username: string };
      defaultVaultId: string;
    };
    const syncTargetKey = buildMobileSyncTargetKey(base, data.defaultVaultId, data.user.id);
    return {
      serverUrl: base,
      username: data.user.username,
      userId: data.user.id,
      vaultId: data.defaultVaultId,
      deviceId: params.deviceId,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      syncTargetKey
    };
  }

  async refreshSession(session: CloudSyncSession): Promise<CloudSyncSession | null> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = (async () => {
      try {
        const res = await this.fetchImpl(`${session.serverUrl}/v1/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: session.refreshToken })
        });
        if (!res.ok) return null;
        const data = (await res.json()) as {
          accessToken: string;
          refreshToken: string;
          user: { id: string; username: string };
          defaultVaultId: string;
        };
        return {
          ...session,
          accessToken: data.accessToken,
          refreshToken: data.refreshToken,
          userId: data.user.id,
          username: data.user.username,
          vaultId: data.defaultVaultId
        };
      } catch {
        return null;
      } finally {
        this.refreshPromise = null;
      }
    })();
    return this.refreshPromise;
  }

  private async authedFetch(
    session: CloudSyncSession,
    path: string,
    init: RequestInit,
    onSessionUpdated?: (next: CloudSyncSession) => void
  ): Promise<{ res: Response; session: CloudSyncSession }> {
    const attempt = (tok: string) =>
      this.fetchImpl(`${session.serverUrl}${path}`, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${tok}`
        }
      });

    let res = await attempt(session.accessToken);
    if (res.status === 401) {
      const refreshed = await this.refreshSession(session);
      if (refreshed) {
        onSessionUpdated?.(refreshed);
        res = await attempt(refreshed.accessToken);
        return { res, session: refreshed };
      }
    }
    return { res, session };
  }

  async pushOps(
    session: CloudSyncSession,
    ops: SyncOpEnvelope[],
    onSessionUpdated?: (next: CloudSyncSession) => void
  ): Promise<{ pushedCount: number; latestSeq: number; session: CloudSyncSession }> {
    let activeSession = session;
    let latestSeq = 0;
    let pushedCount = 0;
    for (let i = 0; i < ops.length; i += 100) {
      const batch = ops.slice(i, i + 100);
      const { res, session: next } = await this.authedFetch(
        activeSession,
        `/v1/vaults/${encodeURIComponent(activeSession.vaultId)}/push`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: activeSession.deviceId, ops: batch })
        },
        onSessionUpdated
      );
      activeSession = next;
      if (!res.ok) {
        throw new Error(`push_failed_${res.status}`);
      }
      const data = (await res.json()) as PushResponse;
      pushedCount += batch.length;
      latestSeq = Math.max(latestSeq, data.latestSeq);
    }
    return { pushedCount, latestSeq, session: activeSession };
  }

  async pullAllIncremental(
    session: CloudSyncSession,
    currentVault: CachedVaultRecord,
    onSessionUpdated?: (next: CloudSyncSession) => void
  ): Promise<{ vault: CachedVaultRecord; pulledOps: number; session: CloudSyncSession }> {
    let activeSession = session;
    let working =
      currentVault.syncTargetKey === session.syncTargetKey
        ? currentVault
        : createEmptyCachedVault(session.syncTargetKey);

    let cursor = working.lastPulledSeq ?? 0;
    let totalPulled = 0;
    let hasMore = true;

    while (hasMore) {
      const { res, session: next } = await this.authedFetch(
        activeSession,
        `/v1/vaults/${encodeURIComponent(activeSession.vaultId)}/pull?afterSeq=${cursor}&limit=400`,
        { method: 'GET' },
        onSessionUpdated
      );
      activeSession = next;
      if (!res.ok) {
        throw new Error(`pull_failed_${res.status}`);
      }
      const data = (await res.json()) as PullResponse;
      if (data.ops.length > 0) {
        for (const op of data.ops) {
          try {
            this.clock.receive(op.hlc);
          } catch {
            // tolerate legacy HLC format
          }
        }
        working = materializeSyncOps(working, data.ops);
        cursor = working.lastPulledSeq ?? cursor;
        totalPulled += data.ops.length;
      } else {
        cursor = Math.max(cursor, data.latestSeq);
        working = { ...working, lastPulledSeq: cursor };
      }
      hasMore = data.hasMore && data.ops.length > 0;
    }

    return { vault: working, pulledOps: totalPulled, session: activeSession };
  }

  async uploadBlob(
    session: CloudSyncSession,
    bytes: Uint8Array,
    mime: string,
    onSessionUpdated?: (next: CloudSyncSession) => void
  ): Promise<{ blobId: string; session: CloudSyncSession }> {
    const blobId = await safeSha256Hex(bytes);

    const head = await this.authedFetch(
      session,
      `/v1/vaults/${encodeURIComponent(session.vaultId)}/blobs/${encodeURIComponent(blobId)}`,
      { method: 'HEAD' },
      onSessionUpdated
    );
    let active = head.session;
    if (head.res.ok) return { blobId, session: active };

    const put = await this.authedFetch(
      active,
      `/v1/vaults/${encodeURIComponent(active.vaultId)}/blobs/${encodeURIComponent(blobId)}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Cure-Mime': mime || 'application/octet-stream'
        },
        body: bytes as BodyInit,
        redirect: 'manual'
      },
      onSessionUpdated
    );
    active = put.session;
    if (put.res.status === 307 || put.res.status === 302) {
      const loc = put.res.headers.get('location');
      if (!loc) throw new Error('missing_s3_redirect');
      const s3Res = await this.fetchImpl(loc, {
        method: 'PUT',
        headers: { 'Content-Type': mime || 'application/octet-stream' },
        body: bytes as BodyInit
      });
      if (!s3Res.ok) throw new Error(`s3_upload_failed_${s3Res.status}`);
      return { blobId, session: active };
    }
    if (!put.res.ok) throw new Error(`blob_upload_failed_${put.res.status}`);
    return { blobId, session: active };
  }

  connectStream(session: CloudSyncSession, onWakeup: () => void): void {
    this.disconnectStream();
    if (typeof WebSocket === 'undefined') return;
    const wsUrl = `${session.serverUrl.replace(/^http/i, 'ws')}/v1/vaults/${encodeURIComponent(
      session.vaultId
    )}/stream?token=${encodeURIComponent(session.accessToken)}`;
    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { type?: string };
          if (msg.type === 'seq') onWakeup();
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        if (this.ws === ws) {
          this.ws = null;
          this.reconnectTimer = setTimeout(() => {
            this.connectStream(session, onWakeup);
          }, 5000);
        }
      };
    } catch {
      // retry via periodic sync / online event
    }
  }

  disconnectStream(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      try {
        prev.close();
      } catch {
        // ignore
      }
    }
  }
}

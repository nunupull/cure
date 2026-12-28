/**
 * Deterministic HLC field-level LWW + staged cross-page entity materializer,
 * pre-overwrite `'sync-conflict'` revision detector, and referenced CAS blob collector
 * (including PDF `annotation` `pdf_area` figure crops & inline `cure-blob://` images).
 */

import {
  classifyFile,
  extractTitleFromMarkdown,
  markdownToPlainText,
  type Annotation,
  type Folio,
  type Leaf,
  type Placement,
  type Thread
} from '@cure/core';
import {
  base64ToBytes,
  bytesToBase64,
  type SequencedOp
} from '@cure/sync-protocol';
import { normalizeMobileSource } from '../store/mobileTransport';
import { offlineVaultCache, type CachedVaultRecord } from './offlineVaultCache';
import {
  buildBase64YjsUpdateFromMarkdown,
  compactBase64YjsUpdatesIfNeeded,
  reconcileBase64YjsToMarkdown
} from './mobileYjsCodec';

export { buildBase64YjsUpdateFromMarkdown, reconcileBase64YjsToMarkdown };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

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

export function createEmptyCachedVault(syncTargetKey: string | null = null): CachedVaultRecord {
  return {
    desks: [],
    folios: [],
    placements: [],
    threads: [],
    leaves: [],
    sources: [],
    annotations: [],
    blobs: [],
    fieldClocks: {},
    tombstones: {},
    stagedFields: {},
    yjsByLeaf: {},
    lastPulledSeq: 0,
    syncTargetKey,
    updatedAt: Date.now()
  };
}

function toRecordMap<T extends { id: string }>(arr: T[] | undefined): Map<string, T> {
  return new Map((arr ?? []).map((x) => [x.id, { ...x }]));
}

export interface MaterializeSyncOpsOptions {
  isLocalOutbox?: boolean;
}

export function materializeSyncOps(
  base: CachedVaultRecord,
  ops: ReadonlyArray<SequencedOp>,
  options?: MaterializeSyncOpsOptions
): CachedVaultRecord {
  for (const op of ops) {
    if (op.encryptionMode !== 'none') {
      throw new Error('需要端到端加密口令解密：请先在同步设置中开启加密并填入一致的口令与盐值');
    }
  }

  const priorLeaves = new Map<string, Leaf>(base.leaves.map((l) => [l.id, l]));
  const touchedRemoteLeaves = new Set<string>();

  const desks = toRecordMap(base.desks);
  const folios = toRecordMap(base.folios);
  const placements = toRecordMap(base.placements);
  const threads = toRecordMap(base.threads);
  const leaves = toRecordMap(base.leaves);
  const sources = new Map(
    (base.sources ?? []).map((s) => [s.id, normalizeMobileSource(s)])
  );
  const annotations = toRecordMap(base.annotations);
  const blobs = toRecordMap(base.blobs);

  const fieldClocks: Record<string, string> = { ...(base.fieldClocks ?? {}) };
  const tombstones: Record<string, string> = { ...(base.tombstones ?? {}) };
  for (const [ck, hlc] of Object.entries(fieldClocks)) {
    if (ck.endsWith(':deletedAtHlc')) {
      const entityKey = ck.slice(0, -':deletedAtHlc'.length);
      if (!tombstones[entityKey]) {
        // Hydrate tombstone watermark if entity is absent from live arrays
        const [etype, eid] = entityKey.split(':', 2);
        const isLive =
          (etype === 'leaf' && leaves.has(eid!)) ||
          (etype === 'desk' && desks.has(eid!)) ||
          (etype === 'folio' && folios.has(eid!)) ||
          (etype === 'placement' && placements.has(eid!)) ||
          (etype === 'thread' && threads.has(eid!)) ||
          (etype === 'source' && sources.has(eid!)) ||
          (etype === 'annotation' && annotations.has(eid!));
        if (!isLive && hlc) tombstones[entityKey] = hlc;
      }
    }
  }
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

    if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') {
      if (tombstones[`leaf:${op.entityId}`]) {
        continue;
      }
      const list = yjsByLeaf[op.entityId] ?? [];
      if (!list.includes(op.payload)) {
        list.push(op.payload);
        yjsByLeaf[op.entityId] = list;
        touchedYjsLeaves.add(op.entityId);
        touchedRemoteLeaves.add(op.entityId);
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
    if (field === 'deletedAtHlc') {
      if (typeof value === 'string' && value) {
        tombstones[stageKey] = value;
        delete staged[stageKey];
        if (op.entityType === 'leaf') {
          leaves.delete(op.entityId);
          delete yjsByLeaf[op.entityId];
          touchedYjsLeaves.delete(op.entityId);
        } else if (op.entityType === 'desk') desks.delete(op.entityId);
        else if (op.entityType === 'folio') folios.delete(op.entityId);
        else if (op.entityType === 'placement') placements.delete(op.entityId);
        else if (op.entityType === 'thread') threads.delete(op.entityId);
        else if (op.entityType === 'source') sources.delete(op.entityId);
        else if (op.entityType === 'annotation') annotations.delete(op.entityId);
        continue;
      }
      if (value === null) {
        delete tombstones[stageKey];
      }
    } else if (tombstones[stageKey]) {
      // Entity was already tombstoned: never resurrect a zombie entity from late pre-deletion field ops
      continue;
    }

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
      touchedRemoteLeaves.add(op.entityId);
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
      const prev = sources.get(op.entityId);
      const merged = normalizeMobileSource({
        ...(prev ?? { id: op.entityId, createdAt: now, updatedAt: now }),
        ...bag,
        id: op.entityId
      });
      sources.set(op.entityId, merged);
      delete staged[stageKey];
    } else if (op.entityType === 'annotation') {
      const existing = annotations.get(op.entityId);
      if (existing) {
        Object.assign(existing, bag);
        delete staged[stageKey];
      } else if (typeof bag.sourceId === 'string' && bag.sourceId) {
        const rawRot = Number(bag.rotation ?? 0);
        const rotation: 0 | 90 | 180 | 270 =
          rawRot === 90 || rawRot === 180 || rawRot === 270 ? rawRot : 0;
        const kind: Annotation['kind'] =
          bag.kind === 'pdf_area' || bag.kind === 'web_text' ? bag.kind : 'pdf_text';
        const next: Annotation = {
          id: op.entityId,
          sourceId: String(bag.sourceId),
          kind,
          page: Math.max(0, Math.floor(Number(bag.page ?? 1) || 1)),
          rotation,
          rects: Array.isArray(bag.rects) ? (bag.rects as Annotation['rects']) : [],
          quote: String(bag.quote ?? ''),
          note: String(bag.note ?? ''),
          color: (bag.color as Annotation['color']) ?? 'amber',
          anchorPrefix: String(bag.anchorPrefix ?? ''),
          anchorSuffix: String(bag.anchorSuffix ?? ''),
          sortKey: String(bag.sortKey ?? `${String(bag.page ?? 1).padStart(6, '0')}:00000:00000`),
          leafId: typeof bag.leafId === 'string' ? bag.leafId : null,
          createdAt: Number(bag.createdAt ?? now),
          updatedAt: Number(bag.updatedAt ?? now),
          deletedAtHlc: (bag.deletedAtHlc as string | null) ?? null
        };
        annotations.set(op.entityId, next);
        delete staged[stageKey];
      }
    } else {
      // Clear non-mobile entity types (e.g. `ink_stroke`) immediately so `stagedFields` never leaks
      delete staged[stageKey];
    }
  }

  for (const leafId of touchedYjsLeaves) {
    if (tombstones[`leaf:${leafId}`]) {
      delete yjsByLeaf[leafId];
      leaves.delete(leafId);
      continue;
    }
    const list = yjsByLeaf[leafId];
    if (!list?.length) continue;
    const compactedList = compactBase64YjsUpdatesIfNeeded(list);
    yjsByLeaf[leafId] = compactedList;
    const reconciled = reconcileBase64YjsToMarkdown(compactedList);
    if (!reconciled) continue;
    const now = Date.now();
    const leaf = leaves.get(leafId) ?? {
      id: leafId,
      title: extractTitleFromMarkdown(reconciled, '未命名卡片'),
      plainText: markdownToPlainText(reconciled),
      contentMd: reconciled,
      tags: [],
      status: 'note' as const,
      sourceId: null,
      sourcePage: null,
      sourceAnnotationId: null,
      daybookDate: null,
      createdBy: 'user' as const,
      kind: 'note' as const,
      widgetCode: '',
      widgetData: {},
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    leaf.contentMd = reconciled;
    leaf.plainText = markdownToPlainText(reconciled);
    leaf.title = extractTitleFromMarkdown(reconciled, leaf.title);
    leaves.set(leafId, leaf);
  }

  // Record non-destructive `'sync-conflict'` snapshots before inbound remote ops overwrite local prose
  if (!options?.isLocalOutbox) {
    for (const leafId of touchedRemoteLeaves) {
      const prior = priorLeaves.get(leafId);
      const after = leaves.get(leafId);
      if (!prior || !after || !prior.contentMd.trim()) continue;
      const priorNorm = prior.contentMd.replace(/\r\n?/g, '\n');
      const afterNorm = after.contentMd.replace(/\r\n?/g, '\n');
      if (priorNorm !== afterNorm) {
        void offlineVaultCache
          .recordRevision({
            leafId: prior.id,
            title: prior.title,
            contentMd: priorNorm,
            source: 'sync-conflict',
            deviceId: 'local-pre-sync'
          })
          .catch(() => {});
      }
    }
  }

  return {
    desks: [...desks.values()].filter((d) => !d.deletedAtHlc),
    folios: [...folios.values()].filter((f) => !f.deletedAtHlc),
    placements: [...placements.values()].filter((p) => !p.deletedAtHlc),
    threads: [...threads.values()].filter((t) => !t.deletedAtHlc),
    leaves: [...leaves.values()].filter((l) => !l.deletedAtHlc),
    sources: [...sources.values()].filter(
      (s) => !(s as { deletedAtHlc?: string | null }).deletedAtHlc
    ),
    annotations: [...annotations.values()]
      .filter((a) => !a.deletedAtHlc)
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.createdAt - b.createdAt),
    blobs: [...blobs.values()],
    fieldClocks,
    tombstones,
    stagedFields: staged,
    yjsByLeaf,
    lastPulledSeq: maxSeq,
    webdavCursor: base.webdavCursor,
    s3Cursor: base.s3Cursor,
    syncTargetKey: base.syncTargetKey ?? null,
    updatedAt: Date.now()
  };
}

const INLINE_CURE_BLOB_RE = /cure-blob:\/\/vault\/([a-f0-9]{64})/gi;

function scanTextForInlineBlobs(
  text: string | undefined,
  needed: Map<string, { filename: string; mime: string }>
): void {
  if (!text || !text.includes('cure-blob://vault/')) return;
  INLINE_CURE_BLOB_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_CURE_BLOB_RE.exec(text)) !== null) {
    const inlineId = m[1]!.toLowerCase();
    if (!needed.has(inlineId)) {
      needed.set(inlineId, {
        filename: `${inlineId.slice(0, 12)}.png`,
        mime: 'image/png'
      });
    }
  }
}

export function collectVaultReferencedBlobs(
  vault: Pick<CachedVaultRecord, 'sources' | 'leaves' | 'blobs'> &
    Partial<Pick<CachedVaultRecord, 'annotations'>>
): Map<string, { filename: string; mime: string }> {
  const needed = new Map<string, { filename: string; mime: string }>();
  for (const src of vault.sources) {
    if (!src.blobId) continue;
    const bid = src.blobId.toLowerCase();
    if (!needed.has(bid)) {
      const fallbackName =
        src.kind === 'pdf' ? `${src.title || 'document'}.pdf` : src.title || 'document';
      const info = classifyFile(fallbackName);
      needed.set(bid, {
        filename: fallbackName,
        mime: src.kind === 'pdf' ? 'application/pdf' : info.mime
      });
    }
  }
  for (const leaf of vault.leaves) {
    if (leaf.deletedAtHlc) continue;
    scanTextForInlineBlobs(leaf.contentMd, needed);
    if (leaf.kind !== 'asset') continue;
    const bid =
      typeof leaf.widgetData?.blobId === 'string' ? leaf.widgetData.blobId.toLowerCase() : null;
    if (!bid || needed.has(bid)) continue;
    const fname =
      typeof leaf.widgetData?.filename === 'string'
        ? leaf.widgetData.filename
        : leaf.title || 'attachment';
    const mime =
      typeof leaf.widgetData?.mime === 'string'
        ? leaf.widgetData.mime
        : classifyFile(fname).mime;
    needed.set(bid, { filename: fname, mime });
  }
  for (const ann of vault.annotations ?? []) {
    if (ann.deletedAtHlc) continue;
    scanTextForInlineBlobs(ann.quote, needed);
    scanTextForInlineBlobs(ann.note, needed);
  }
  for (const b of vault.blobs) {
    const bid = b.id.toLowerCase();
    if (!needed.has(bid)) {
      needed.set(bid, {
        filename: b.filename || 'attachment',
        mime: b.mime || 'application/octet-stream'
      });
    }
  }
  return needed;
}

/**
 * Single normalized Zustand v5 vault store with:
 * - O(1) incremental secondary indexes (no full-table Reselect recomputation)
 * - Per-desk incremental `rbush` SpatialIndex
 * - Transactional `UndoStack` for spatial & structural mutations
 * - HLC-stamped field-level outbox emission on every persisted mutation (sync-ready)
 */

import { create } from 'zustand';
import {
  CURE_CONSTANTS,
  HlcClock,
  SpatialIndex,
  UndoStack,
  WIDGET_TEMPLATES,
  computeAnnotationSortKey,
  extractTitleFromMarkdown,
  generateKeyBetween,
  markdownToPlainText,
  normalizeTag,
  projectDeskToManuscript,
  rectContains,
  snapshotSpatialOrderKeys,
  unionRects,
  type Annotation,
  type AnnotationKind,
  type Desk,
  type EncryptionMode,
  type EntityType,
  type FlowMode,
  type FlowRole,
  type Folio,
  type HighlightColor,
  type InkPoint,
  type InkStroke,
  type Leaf,
  type LeafActor,
  type LeafKind,
  type LeafStatus,
  type LeafTint,
  type NormalizedRect,
  type Placement,
  type Rect,
  type SeedData,
  type Source,
  type SourceKind,
  type Thread,
  type ThreadKind,
  type VaultMeta,
  type Viewport
} from '@cure/core';
import type { FieldMutation, UpsertEntityPayload } from '../../../shared/ipc';
import { desktopApi } from './api';
import { ydocHub } from './ydocHub';
import { cameraStore } from './dragStore';
import { useUiStore } from './uiStore';

export const undoStack = new UndoStack(CURE_CONSTANTS.UNDO_LIMIT);

let clock = new HlcClock('local');
const spatialByDesk = new Map<string, SpatialIndex>();
const loadedDeskIds = new Set<string>();
const loadingDeskPromises = new Map<string, Promise<void>>();
const ephemeralDeskIds = new Set<string>();
const compactingLeafIds = new Set<string>();
let allLeavesLoaded = false;
let allLeavesPromise: Promise<void> | null = null;

function getSpatialIndex(deskId: string): SpatialIndex {
  let idx = spatialByDesk.get(deskId);
  if (!idx) {
    idx = new SpatialIndex();
    spatialByDesk.set(deskId, idx);
  }
  return idx;
}

export function getDeskSpatialIndex(deskId: string): SpatialIndex {
  return getSpatialIndex(deskId);
}

export function effectivePlacementHeight(p: Placement): number {
  if (p.isFolded) return CURE_CONSTANTS.LEAF_FOLDED_HEIGHT;
  return p.height > 0 ? p.height : 180;
}

export function effectiveFolioHeight(f: Folio): number {
  return f.isCollapsed ? CURE_CONSTANTS.FOLIO_HEADER_HEIGHT : f.height;
}

function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function makeFieldOps(
  entityType: EntityType,
  entityId: string,
  fields: Record<string, unknown>
): FieldMutation[] {
  const ops: FieldMutation[] = [];
  for (const [field, value] of Object.entries(fields)) {
    ops.push({
      clientOpId: crypto.randomUUID(),
      hlc: clock.tick(),
      entityType,
      entityId,
      field,
      value
    });
  }
  return ops;
}

function isEphemeralEntity(e: UpsertEntityPayload): boolean {
  if (ephemeralDeskIds.size === 0) return false;
  if (e.desk && ephemeralDeskIds.has(e.desk.id)) return true;
  if (e.folio && ephemeralDeskIds.has(e.folio.deskId)) return true;
  if (e.placement && ephemeralDeskIds.has(e.placement.deskId)) return true;
  if (e.thread && ephemeralDeskIds.has(e.thread.deskId)) return true;
  if (e.inkStroke && ephemeralDeskIds.has(e.inkStroke.deskId)) return true;
  if (e.leaf && e.leaf.id.startsWith('bench-leaf-')) return true;
  return false;
}

function persist(entities: UpsertEntityPayload[], fieldOps: FieldMutation[] = []): void {
  const safeEntities = ephemeralDeskIds.size > 0 ? entities.filter((e) => !isEphemeralEntity(e)) : entities;
  const safeOps =
    ephemeralDeskIds.size > 0
      ? fieldOps.filter((op) => !op.entityId.startsWith('bench-') && !ephemeralDeskIds.has(op.entityId))
      : fieldOps;
  if (safeEntities.length === 0 && safeOps.length === 0) return;
  void desktopApi.commitMutations({ entities: safeEntities, fieldOps: safeOps }).catch((err) => {
    console.error('[cure] persist failed:', err);
  });
}

function addToIndexSet(map: Map<string, Set<string>>, key: string, value: string): void {
  const prev = map.get(key);
  if (prev) {
    if (prev.has(value)) return;
    const next = new Set(prev);
    next.add(value);
    map.set(key, next);
  } else {
    map.set(key, new Set([value]));
  }
}

function removeFromIndexSet(map: Map<string, Set<string>>, key: string, value: string): void {
  const prev = map.get(key);
  if (!prev || !prev.has(value)) return;
  const next = new Set(prev);
  next.delete(value);
  if (next.size === 0) map.delete(key);
  else map.set(key, next);
}

export interface VaultState {
  ready: boolean;
  allLeavesLoaded: boolean;
  meta: VaultMeta | null;
  vaultPath: string;
  outboxCount: number;
  leaves: Map<string, Leaf>;
  desks: Map<string, Desk>;
  folios: Map<string, Folio>;
  placements: Map<string, Placement>;
  threads: Map<string, Thread>;
  sources: Map<string, Source>;
  annotations: Map<string, Annotation>;
  inkStrokes: Map<string, InkStroke>;

  // Incremental secondary indexes
  placementIdsByDesk: Map<string, Set<string>>;
  folioIdsByDesk: Map<string, Set<string>>;
  threadIdsByDesk: Map<string, Set<string>>;
  placementIdsByLeaf: Map<string, Set<string>>;
  annotationIdsBySource: Map<string, Set<string>>;
  inkStrokeIdsByDesk: Map<string, Set<string>>;

  // Actions
  bootstrap: () => Promise<void>;
  ensureDeskLoaded: (deskId: string) => Promise<void>;
  ensureAllLeavesLoaded: () => Promise<void>;
  jumpToLeafLocation: (leafId: string) => Promise<boolean>;
  createBenchmarkDesk: (count?: number) => { desk: Desk; buildMs: number };
  discardEphemeralDesk: (deskId: string) => void;
  refreshOutboxCount: () => Promise<void>;
  createDesk: (title?: string) => Desk;
  importDeskBundle: (bundle: SeedData) => Desk;
  renameDesk: (deskId: string, title: string) => void;
  setDeskFlowMode: (deskId: string, mode: FlowMode, resnapSpatial?: boolean) => void;
  saveDeskViewport: (deskId: string, viewport: Viewport) => void;
  deleteDesk: (deskId: string) => void;

  createLeafOnDesk: (
    deskId: string,
    opts?: {
      x?: number;
      y?: number;
      width?: number;
      title?: string;
      plainText?: string;
      initialMd?: string;
      tint?: LeafTint;
      flowRole?: FlowRole;
      folioId?: string | null;
      orderKey?: string;
      focus?: boolean;
      tags?: string[];
      status?: LeafStatus;
      sourceId?: string | null;
      sourcePage?: number | null;
      sourceAnnotationId?: string | null;
      daybookDate?: string | null;
      createdBy?: LeafActor;
      kind?: LeafKind;
      widgetCode?: string;
      widgetData?: Record<string, unknown>;
    }
  ) => { leaf: Leaf; placement: Placement };

  createInteractiveLeaf: (deskId: string, opts?: { x?: number; y?: number; templateId?: string; title?: string; code?: string; data?: Record<string, unknown>; createdBy?: LeafActor }) => { leaf: Leaf; placement: Placement };
  updateWidgetLeaf: (leafId: string, patch: { widgetCode?: string; widgetData?: Record<string, unknown> }) => void;
  updateAssetLeaf: (
    leafId: string,
    patch: {
      title?: string;
      plainText?: string;
      contentMd?: string;
      widgetData?: Record<string, unknown>;
      sourceId?: string | null;
    }
  ) => void;
  addInkStroke: (deskId: string, params: { points: InkPoint[]; color: string; size: number; opacity?: number }) => InkStroke;
  removeInkStroke: (id: string) => void;
  clearDeskInk: (deskId: string) => void;

  createStandaloneLeaf: (opts?: {
    id?: string;
    initialMd?: string;
    title?: string;
    tags?: string[];
    status?: LeafStatus;
    daybookDate?: string | null;
    sourceId?: string | null;
    sourcePage?: number | null;
    sourceAnnotationId?: string | null;
    createdBy?: LeafActor;
    kind?: LeafKind;
    widgetCode?: string;
    widgetData?: Record<string, unknown>;
  }) => Leaf;
  updateLeafMeta: (
    leafId: string,
    patch: Partial<Pick<Leaf, 'tags' | 'status' | 'title' | 'contentMd' | 'plainText'>>
  ) => void;
  getOrCreateDaybookLeaf: (isoDate: string) => Leaf;

  placeExistingLeafOnDesk: (deskId: string, leafId: string, x: number, y: number) => Placement | null;
  updateLeafContentCache: (
    leafId: string,
    contentMd: string,
    plainText: string,
    title: string,
    yjsUpdateBase64?: string
  ) => void;
  deleteLeafCompletely: (leafId: string) => void;

  updatePlacement: (id: string, patch: Partial<Placement>, opts?: { recordUndo?: boolean; label?: string }) => void;
  batchMoveObjects: (params: {
    placements: Array<{ id: string; x: number; y: number; folioId?: string | null }>;
    folios: Array<{ id: string; x: number; y: number }>;
    label?: string;
  }) => void;
  updatePlacementMeasuredHeight: (id: string, height: number) => void;
  removePlacements: (ids: string[], opts?: { recordUndo?: boolean }) => void;
  reorderPlacementInManuscript: (deskId: string, placementId: string, targetIndex: number) => void;
  splitPlacementAfter: (placementId: string, beforeMd: string, afterMd: string) => Placement | null;
  bringToFront: (placementIds: string[], folioIds?: string[]) => void;
  sendToBack: (placementIds: string[], folioIds?: string[]) => void;

  createFolio: (deskId: string, rect: Rect, title?: string, tint?: LeafTint) => Folio;
  wrapPlacementsInFolio: (deskId: string, placementIds: string[], title?: string) => Folio | null;
  updateFolio: (id: string, patch: Partial<Folio>, opts?: { recordUndo?: boolean; label?: string }) => void;
  fitFolioToChildren: (folioId: string) => void;
  removeFolios: (ids: string[]) => void;

  createThread: (params: {
    deskId: string;
    kind: ThreadKind;
    fromType: 'placement' | 'folio';
    fromId: string;
    toType: 'placement' | 'folio';
    toId: string;
    label?: string;
  }) => Thread | null;
  updateThread: (id: string, patch: Partial<Thread>) => void;
  removeThread: (id: string) => void;

  updateSyncSettings: (patch: {
    serverUrl?: string | null;
    syncEnabled?: boolean;
    encryptionMode?: EncryptionMode;
  }) => Promise<void>;

  createSource: (params: {
    kind: SourceKind;
    title: string;
    url?: string | null;
    blobId?: string | null;
    contentMd?: string;
    contentHtml?: string;
    excerpt?: string;
    pageCount?: number;
    author?: string;
    siteName?: string;
  }) => Source;
  updateSource: (id: string, patch: Partial<Pick<Source, 'title' | 'pageCount' | 'author' | 'siteName'>>) => void;
  deleteSource: (id: string) => void;
  createAnnotation: (params: {
    sourceId: string;
    kind: AnnotationKind;
    page: number;
    rotation?: 0 | 90 | 180 | 270;
    rects?: NormalizedRect[];
    quote: string;
    note?: string;
    color?: HighlightColor;
    anchorPrefix?: string;
    anchorSuffix?: string;
  }) => Annotation;
  updateAnnotation: (id: string, patch: Partial<Pick<Annotation, 'note' | 'color' | 'leafId'>>) => void;
  deleteAnnotation: (id: string) => void;
  sendAnnotationToDesk: (
    annotationId: string,
    deskId: string,
    flowRole?: FlowRole
  ) => { leaf: Leaf; placement: Placement } | null;
}

let viewportTimer: number | null = null;

export const useVaultStore = create<VaultState>((set, get) => ({
  ready: false,
  allLeavesLoaded: false,
  meta: null,
  vaultPath: '',
  outboxCount: 0,
  leaves: new Map(),
  desks: new Map(),
  folios: new Map(),
  placements: new Map(),
  threads: new Map(),
  sources: new Map(),
  annotations: new Map(),
  inkStrokes: new Map(),
  placementIdsByDesk: new Map(),
  folioIdsByDesk: new Map(),
  threadIdsByDesk: new Map(),
  placementIdsByLeaf: new Map(),
  annotationIdsBySource: new Map(),
  inkStrokeIdsByDesk: new Map(),

  bootstrap: async () => {
    const uiState = useUiStore.getState();
    const preferredDeskId = uiState.activeDeskId;
    const wasReady = get().ready;
    const hadAllLeaves = allLeavesLoaded;
    const prevLoadedDesks = new Set(loadedDeskIds);
    const shouldPreloadAllLeaves =
      wasReady &&
      (hadAllLeaves ||
        uiState.page === 'daybook' ||
        uiState.page === 'library' ||
        uiState.page === 'ledger' ||
        Boolean(uiState.inspectorLeafId));

    const [core, vaultPath, outboxCount, preloadedLeaves] = await Promise.all([
      desktopApi.loadVaultCore(preferredDeskId),
      desktopApi.getVaultPath(),
      desktopApi.countOutbox(),
      shouldPreloadAllLeaves ? desktopApi.loadAllLeaves() : Promise.resolve(null)
    ]);

    clock = new HlcClock(core.meta.deviceId);
    spatialByDesk.clear();
    loadedDeskIds.clear();
    loadingDeskPromises.clear();
    ephemeralDeskIds.clear();
    allLeavesLoaded = Boolean(preloadedLeaves);
    allLeavesPromise = null;

    const desks = new Map<string, Desk>();
    for (const d of core.desks) if (d.deletedAtHlc === null) desks.set(d.id, d);

    const sources = new Map<string, Source>();
    for (const s of core.sources ?? []) {
      if (s.deletedAtHlc === null) sources.set(s.id, s);
    }

    const annotations = new Map<string, Annotation>();
    const annotationIdsBySource = new Map<string, Set<string>>();
    for (const a of core.annotations ?? []) {
      if (a.deletedAtHlc !== null || !sources.has(a.sourceId)) continue;
      annotations.set(a.id, a);
      addToIndexSet(annotationIdsBySource, a.sourceId, a.id);
    }

    const leaves = new Map<string, Leaf>();
    const folios = new Map<string, Folio>();
    const folioIdsByDesk = new Map<string, Set<string>>();
    const placements = new Map<string, Placement>();
    const placementIdsByDesk = new Map<string, Set<string>>();
    const placementIdsByLeaf = new Map<string, Set<string>>();
    const threads = new Map<string, Thread>();
    const threadIdsByDesk = new Map<string, Set<string>>();
    const inkStrokes = new Map<string, InkStroke>();
    const inkStrokeIdsByDesk = new Map<string, Set<string>>();

    const slice = core.initialDesk;
    if (slice) {
      if (wasReady) {
        ydocHub.syncFromSnapshot(slice.yjsStates, slice.leaves);
      } else {
        ydocHub.hydrateFromSnapshot(slice.yjsStates, slice.leaves);
      }
      loadedDeskIds.add(slice.deskId);
      for (const l of slice.leaves) if (l.deletedAtHlc === null) leaves.set(l.id, l);
      const spatialBatch: Array<{ kind: 'folio' | 'placement'; id: string; rect: Rect }> = [];
      for (const f of slice.folios) {
        if (f.deletedAtHlc !== null) continue;
        folios.set(f.id, f);
        addToIndexSet(folioIdsByDesk, f.deskId, f.id);
        spatialBatch.push({
          kind: 'folio',
          id: f.id,
          rect: { x: f.x, y: f.y, width: f.width, height: effectiveFolioHeight(f) }
        });
      }
      for (const p of slice.placements) {
        if (p.deletedAtHlc !== null || !leaves.has(p.leafId)) continue;
        placements.set(p.id, p);
        addToIndexSet(placementIdsByDesk, p.deskId, p.id);
        addToIndexSet(placementIdsByLeaf, p.leafId, p.id);
        spatialBatch.push({
          kind: 'placement',
          id: p.id,
          rect: { x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) }
        });
      }
      getSpatialIndex(slice.deskId).loadMany(spatialBatch);
      for (const t of slice.threads) {
        if (t.deletedAtHlc !== null) continue;
        threads.set(t.id, t);
        addToIndexSet(threadIdsByDesk, t.deskId, t.id);
      }
      for (const k of slice.inkStrokes ?? []) {
        if (k.deletedAtHlc !== null) continue;
        inkStrokes.set(k.id, k);
        addToIndexSet(inkStrokeIdsByDesk, k.deskId, k.id);
      }
    } else if (!wasReady) {
      ydocHub.hydrateFromSnapshot({}, []);
    }

    if (preloadedLeaves) {
      ydocHub.syncFromSnapshot(preloadedLeaves.yjsStates, preloadedLeaves.leaves);
      for (const l of preloadedLeaves.leaves) {
        if (l.deletedAtHlc === null && !leaves.has(l.id)) leaves.set(l.id, l);
      }
    }

    set({
      ready: true,
      allLeavesLoaded,
      meta: core.meta,
      vaultPath,
      outboxCount,
      leaves,
      desks,
      folios,
      placements,
      threads,
      sources,
      annotations,
      inkStrokes,
      placementIdsByDesk,
      folioIdsByDesk,
      threadIdsByDesk,
      placementIdsByLeaf,
      annotationIdsBySource,
      inkStrokeIdsByDesk
    });

    if (wasReady) {
      for (const did of prevLoadedDesks) {
        if (did !== slice?.deskId && desks.has(did)) {
          void get().ensureDeskLoaded(did);
        }
      }
    }

    const curActiveDesk = useUiStore.getState().activeDeskId;
    if (!curActiveDesk || !desks.has(curActiveDesk)) {
      const firstDesk = [...desks.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
      if (firstDesk) {
        useUiStore.getState().openDesk(firstDesk.id);
        cameraStore.setState(firstDesk.viewport);
      } else {
        const created = get().createDesk('我的第一个白板');
        useUiStore.getState().openDesk(created.id);
      }
    }
  },

  ensureDeskLoaded: async (deskId) => {
    if (!deskId || loadedDeskIds.has(deskId) || ephemeralDeskIds.has(deskId)) return;
    const inflight = loadingDeskPromises.get(deskId);
    if (inflight) return inflight;
    const task = (async () => {
      const slice = await desktopApi.loadDeskEntities(deskId);
      ydocHub.mergeLeafStates(slice.yjsStates, slice.leaves);
      const spatialBatch: Array<{ kind: 'folio' | 'placement'; id: string; rect: Rect }> = [];
      set((cur) => {
        const leaves = new Map(cur.leaves);
        const folios = new Map(cur.folios);
        const folioIdsByDesk = new Map(cur.folioIdsByDesk);
        const placements = new Map(cur.placements);
        const placementIdsByDesk = new Map(cur.placementIdsByDesk);
        const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
        const threads = new Map(cur.threads);
        const threadIdsByDesk = new Map(cur.threadIdsByDesk);
        const inkStrokes = new Map(cur.inkStrokes);
        const inkStrokeIdsByDesk = new Map(cur.inkStrokeIdsByDesk);

        for (const l of slice.leaves) {
          if (l.deletedAtHlc === null && !leaves.has(l.id)) leaves.set(l.id, l);
        }
        for (const f of slice.folios) {
          if (f.deletedAtHlc !== null) continue;
          folios.set(f.id, f);
          addToIndexSet(folioIdsByDesk, f.deskId, f.id);
          spatialBatch.push({
            kind: 'folio',
            id: f.id,
            rect: { x: f.x, y: f.y, width: f.width, height: effectiveFolioHeight(f) }
          });
        }
        for (const p of slice.placements) {
          if (p.deletedAtHlc !== null || !leaves.has(p.leafId)) continue;
          placements.set(p.id, p);
          addToIndexSet(placementIdsByDesk, p.deskId, p.id);
          addToIndexSet(placementIdsByLeaf, p.leafId, p.id);
          spatialBatch.push({
            kind: 'placement',
            id: p.id,
            rect: { x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) }
          });
        }
        for (const t of slice.threads) {
          if (t.deletedAtHlc !== null) continue;
          threads.set(t.id, t);
          addToIndexSet(threadIdsByDesk, t.deskId, t.id);
        }
        for (const k of slice.inkStrokes ?? []) {
          if (k.deletedAtHlc !== null) continue;
          inkStrokes.set(k.id, k);
          addToIndexSet(inkStrokeIdsByDesk, k.deskId, k.id);
        }
        return {
          leaves,
          folios,
          folioIdsByDesk,
          placements,
          placementIdsByDesk,
          placementIdsByLeaf,
          threads,
          threadIdsByDesk,
          inkStrokes,
          inkStrokeIdsByDesk
        };
      });
      getSpatialIndex(deskId).loadMany(spatialBatch);
      loadedDeskIds.add(deskId);
    })().finally(() => {
      loadingDeskPromises.delete(deskId);
    });
    loadingDeskPromises.set(deskId, task);
    return task;
  },

  ensureAllLeavesLoaded: async () => {
    if (allLeavesLoaded) return;
    if (allLeavesPromise) return allLeavesPromise;
    allLeavesPromise = (async () => {
      const res = await desktopApi.loadAllLeaves();
      ydocHub.mergeLeafStates(res.yjsStates, res.leaves);
      set((cur) => {
        const leaves = new Map(cur.leaves);
        for (const l of res.leaves) {
          if (l.deletedAtHlc === null && !leaves.has(l.id)) leaves.set(l.id, l);
        }
        return { leaves, allLeavesLoaded: true };
      });
      allLeavesLoaded = true;
    })().finally(() => {
      allLeavesPromise = null;
    });
    return allLeavesPromise;
  },

  jumpToLeafLocation: async (leafId) => {
    const ui = useUiStore.getState();
    let pids = [...(get().placementIdsByLeaf.get(leafId) ?? [])];
    if (pids.length === 0) {
      const deskIds = await desktopApi.findLeafDesks(leafId);
      if (deskIds.length > 0) {
        const preferred =
          ui.activeDeskId && deskIds.includes(ui.activeDeskId) ? ui.activeDeskId : deskIds[0]!;
        await get().ensureDeskLoaded(preferred);
        pids = [...(get().placementIdsByLeaf.get(leafId) ?? [])];
      }
    }
    const inActive = pids.find((pid) => get().placements.get(pid)?.deskId === ui.activeDeskId);
    const targetPid = inActive ?? pids[0];
    if (targetPid) {
      const p = get().placements.get(targetPid)!;
      ui.openDesk(p.deskId);
      ui.selectSinglePlacement(p.id);
      ui.requestScrollToPlacement(p.id);
      return true;
    }
    await get().ensureAllLeavesLoaded();
    if (get().leaves.has(leafId)) {
      ui.setAssistantOpen(false);
      ui.setInspectorLeafId(leafId);
      return true;
    }
    return false;
  },

  createBenchmarkDesk: (count = 10000) => {
    const t0 = performance.now();
    const n = Math.max(100, Math.min(50000, Math.floor(count)));
    const tag = crypto.randomUUID().slice(0, 8);
    const deskId = `bench-desk-${tag}`;
    const now = Date.now();
    const cols = Math.ceil(Math.sqrt(n));
    const rows = Math.ceil(n / cols);
    const cardW = 300;
    const cardH = 160;
    const stepX = 350;
    const stepY = 210;
    const groupSpan = 10;
    const tints: LeafTint[] = ['default', 'ginkgo', 'camellia', 'bamboo', 'celadon', 'wisteria', 'walnut'];

    const gCols = Math.ceil(cols / groupSpan);
    const gRows = Math.ceil(rows / groupSpan);
    const newFolios: Folio[] = [];
    const folioIdAt = (gx: number, gy: number): string => `bench-folio-${tag}-${gy * gCols + gx}`;
    for (let gy = 0; gy < gRows; gy++) {
      for (let gx = 0; gx < gCols; gx++) {
        const gi = gy * gCols + gx;
        const cCount = Math.min(groupSpan, cols - gx * groupSpan);
        const rCount = Math.min(groupSpan, rows - gy * groupSpan);
        newFolios.push({
          id: folioIdAt(gx, gy),
          deskId,
          parentFolioId: null,
          title: `分组 ${gi + 1}`,
          tint: tints[(gi % (tints.length - 1)) + 1]!,
          x: gx * groupSpan * stepX - 28,
          y: gy * groupSpan * stepY - 56,
          width: cCount * stepX + 6,
          height: rCount * stepY + 34,
          isCollapsed: false,
          orderKey: `bf${String(gi).padStart(5, '0')}`,
          zIndex: 1,
          deletedAtHlc: null
        });
      }
    }

    const newLeaves: Leaf[] = new Array(n);
    const newPlacements: Placement[] = new Array(n);
    const newThreads: Thread[] = [];
    const spatialBatch: Array<{ kind: 'folio' | 'placement'; id: string; rect: Rect }> = new Array(
      newFolios.length + n
    );
    let si = 0;
    for (const f of newFolios) {
      spatialBatch[si++] = {
        kind: 'folio',
        id: f.id,
        rect: { x: f.x, y: f.y, width: f.width, height: f.height }
      };
    }

    const topics = ['模型', '引证', '反例', '观察', '注记', '方法', '脉络', '摘要'];
    for (let i = 0; i < n; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const isHub = i % 101 === 0;
      const title = isHub ? `核心枢纽 · ${topics[i % topics.length]} #${i + 1}` : `${topics[i % topics.length]} #${i + 1}`;
      const leafId = `bench-leaf-${tag}-${i}`;
      const placeId = `bench-place-${tag}-${i}`;
      const x = col * stepX;
      const y = row * stepY;
      newLeaves[i] = {
        id: leafId,
        title,
        plainText: `${title} 临时内存压测卡片，不会写入本地数据库。`,
        contentMd: `## ${title}\n\n临时内存压测卡片，关闭标签后自动释放，不会写入本地 SQLite。`,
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
      newPlacements[i] = {
        id: placeId,
        deskId,
        leafId,
        folioId: folioIdAt(Math.floor(col / groupSpan), Math.floor(row / groupSpan)),
        x,
        y,
        width: cardW,
        height: cardH,
        isAutoHeight: false,
        isFolded: false,
        tint: isHub ? 'camellia' : tints[i % tints.length]!,
        flowRole: 'body',
        orderKey: `bp${String(i).padStart(6, '0')}`,
        bridgeNote: '',
        headingShift: 0,
        zIndex: isHub ? 20 : 10,
        deletedAtHlc: null
      };
      spatialBatch[si++] = { kind: 'placement', id: placeId, rect: { x, y, width: cardW, height: cardH } };
      if (col > 0 && col % 2 === 1) {
        newThreads.push({
          id: `bench-thread-${tag}-s-${i}`,
          deskId,
          kind: 'spine',
          fromType: 'placement',
          fromId: `bench-place-${tag}-${i - 1}`,
          fromSide: 'right',
          toType: 'placement',
          toId: placeId,
          toSide: 'left',
          routeStyle: 'straight',
          label: '',
          tint: 'default',
          controlPoints: [],
          deletedAtHlc: null
        });
      }
      if (i > 0 && !isHub && i % 13 === 0) {
        const hubIdx = Math.floor(i / 101) * 101;
        newThreads.push({
          id: `bench-thread-${tag}-r-${i}`,
          deskId,
          kind: 'reference',
          fromType: 'placement',
          fromId: placeId,
          fromSide: 'auto',
          toType: 'placement',
          toId: `bench-place-${tag}-${hubIdx}`,
          toSide: 'auto',
          routeStyle: 'straight',
          label: '',
          tint: 'default',
          controlPoints: [],
          deletedAtHlc: null
        });
      }
    }

    const totalW = cols * stepX;
    const totalH = rows * stepY;
    const fitZoom = Math.max(
      CURE_CONSTANTS.MIN_ZOOM,
      Math.min(0.24, Math.min(1100 / totalW, 680 / totalH))
    );
    const desk: Desk = {
      id: deskId,
      title: `压测 · ${n.toLocaleString()} 卡`,
      flowMode: 'spatial',
      parentDeskId: null,
      viewport: {
        zoom: fitZoom,
        x: Math.round(620 - (totalW / 2) * fitZoom),
        y: Math.round(380 - (totalH / 2) * fitZoom)
      },
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };

    ephemeralDeskIds.add(deskId);
    loadedDeskIds.add(deskId);
    const spatial = getSpatialIndex(deskId);
    spatial.clear();
    spatial.loadMany(spatialBatch);

    set((cur) => {
      const desks = new Map(cur.desks);
      desks.set(deskId, desk);
      const leaves = new Map(cur.leaves);
      for (const l of newLeaves) leaves.set(l.id, l);
      const folios = new Map(cur.folios);
      const fSet = new Set<string>();
      for (const f of newFolios) {
        folios.set(f.id, f);
        fSet.add(f.id);
      }
      const folioIdsByDesk = new Map(cur.folioIdsByDesk);
      folioIdsByDesk.set(deskId, fSet);

      const placements = new Map(cur.placements);
      const pSet = new Set<string>();
      const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
      for (const p of newPlacements) {
        placements.set(p.id, p);
        pSet.add(p.id);
        placementIdsByLeaf.set(p.leafId, new Set([p.id]));
      }
      const placementIdsByDesk = new Map(cur.placementIdsByDesk);
      placementIdsByDesk.set(deskId, pSet);

      const threads = new Map(cur.threads);
      const tSet = new Set<string>();
      for (const t of newThreads) {
        threads.set(t.id, t);
        tSet.add(t.id);
      }
      const threadIdsByDesk = new Map(cur.threadIdsByDesk);
      threadIdsByDesk.set(deskId, tSet);

      return {
        desks,
        leaves,
        folios,
        folioIdsByDesk,
        placements,
        placementIdsByDesk,
        placementIdsByLeaf,
        threads,
        threadIdsByDesk
      };
    });

    useUiStore.getState().setViewMode('desk');
    useUiStore.getState().openDesk(deskId);
    cameraStore.setState(desk.viewport);
    const buildMs = Math.round(performance.now() - t0);
    return { desk, buildMs };
  },

  discardEphemeralDesk: (deskId) => {
    if (!ephemeralDeskIds.has(deskId)) return;
    ephemeralDeskIds.delete(deskId);
    loadedDeskIds.delete(deskId);
    spatialByDesk.get(deskId)?.clear();
    spatialByDesk.delete(deskId);
    set((cur) => {
      const desks = new Map(cur.desks);
      desks.delete(deskId);
      const leaves = new Map(cur.leaves);
      const placements = new Map(cur.placements);
      const placementIdsByDesk = new Map(cur.placementIdsByDesk);
      const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
      for (const pid of placementIdsByDesk.get(deskId) ?? []) {
        const p = placements.get(pid);
        if (p) {
          leaves.delete(p.leafId);
          placementIdsByLeaf.delete(p.leafId);
          ydocHub.destroyLeaf(p.leafId);
        }
        placements.delete(pid);
      }
      placementIdsByDesk.delete(deskId);

      const folios = new Map(cur.folios);
      const folioIdsByDesk = new Map(cur.folioIdsByDesk);
      for (const fid of folioIdsByDesk.get(deskId) ?? []) folios.delete(fid);
      folioIdsByDesk.delete(deskId);

      const threads = new Map(cur.threads);
      const threadIdsByDesk = new Map(cur.threadIdsByDesk);
      for (const tid of threadIdsByDesk.get(deskId) ?? []) threads.delete(tid);
      threadIdsByDesk.delete(deskId);

      return {
        desks,
        leaves,
        placements,
        placementIdsByDesk,
        placementIdsByLeaf,
        folios,
        folioIdsByDesk,
        threads,
        threadIdsByDesk
      };
    });
  },

  refreshOutboxCount: async () => {
    const outboxCount = await desktopApi.countOutbox();
    set({ outboxCount });
  },

  createDesk: (title = '未命名白板') => {
    const now = Date.now();
    const desk: Desk = {
      id: makeId('desk'),
      title,
      flowMode: 'spatial',
      parentDeskId: null,
      viewport: { x: 80, y: 60, zoom: CURE_CONSTANTS.DEFAULT_ZOOM },
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    set((s) => {
      const desks = new Map(s.desks);
      desks.set(desk.id, desk);
      return { desks };
    });
    loadedDeskIds.add(desk.id);
    persist([{ desk }], makeFieldOps('desk', desk.id, desk as unknown as Record<string, unknown>));
    return desk;
  },

  importDeskBundle: (bundle) => {
    const { desk, folios, leaves, placements, threads } = bundle;
    const entities: UpsertEntityPayload[] = [];
    const fieldOps: FieldMutation[] = [];

    for (const leaf of leaves) {
      entities.push({ leaf });
      fieldOps.push(...makeFieldOps('leaf', leaf.id, leaf as unknown as Record<string, unknown>));
    }
    entities.push({ desk });
    fieldOps.push(...makeFieldOps('desk', desk.id, desk as unknown as Record<string, unknown>));
    for (const folio of folios) {
      entities.push({ folio });
      fieldOps.push(...makeFieldOps('folio', folio.id, folio as unknown as Record<string, unknown>));
    }
    for (const placement of placements) {
      entities.push({ placement });
      fieldOps.push(...makeFieldOps('placement', placement.id, placement as unknown as Record<string, unknown>));
    }
    for (const thread of threads) {
      entities.push({ thread });
      fieldOps.push(...makeFieldOps('thread', thread.id, thread as unknown as Record<string, unknown>));
    }

    set((cur) => {
      const nextLeaves = new Map(cur.leaves);
      const nextDesks = new Map(cur.desks);
      const nextFolios = new Map(cur.folios);
      const nextPlacements = new Map(cur.placements);
      const nextThreads = new Map(cur.threads);
      const folioIdsByDesk = new Map(cur.folioIdsByDesk);
      const placementIdsByDesk = new Map(cur.placementIdsByDesk);
      const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
      const threadIdsByDesk = new Map(cur.threadIdsByDesk);
      const spatial = getSpatialIndex(desk.id);

      for (const l of leaves) nextLeaves.set(l.id, l);
      nextDesks.set(desk.id, desk);
      for (const f of folios) {
        nextFolios.set(f.id, f);
        addToIndexSet(folioIdsByDesk, f.deskId, f.id);
        spatial.upsert('folio', f.id, {
          x: f.x,
          y: f.y,
          width: f.width,
          height: effectiveFolioHeight(f)
        });
      }
      for (const p of placements) {
        nextPlacements.set(p.id, p);
        addToIndexSet(placementIdsByDesk, p.deskId, p.id);
        addToIndexSet(placementIdsByLeaf, p.leafId, p.id);
        spatial.upsert('placement', p.id, {
          x: p.x,
          y: p.y,
          width: p.width,
          height: effectivePlacementHeight(p)
        });
      }
      for (const t of threads) {
        nextThreads.set(t.id, t);
        addToIndexSet(threadIdsByDesk, t.deskId, t.id);
      }

      return {
        leaves: nextLeaves,
        desks: nextDesks,
        folios: nextFolios,
        placements: nextPlacements,
        threads: nextThreads,
        folioIdsByDesk,
        placementIdsByDesk,
        placementIdsByLeaf,
        threadIdsByDesk
      };
    });

    loadedDeskIds.add(desk.id);
    persist(entities, fieldOps);
    useUiStore.getState().openDesk(desk.id);
    cameraStore.setState(desk.viewport);
    return desk;
  },

  renameDesk: (deskId, title) => {
    const prev = get().desks.get(deskId);
    if (!prev || prev.title === title) return;
    const next: Desk = { ...prev, title, updatedAt: Date.now() };
    set((s) => {
      const desks = new Map(s.desks);
      desks.set(deskId, next);
      return { desks };
    });
    persist([{ desk: next }], makeFieldOps('desk', deskId, { title }));
  },

  setDeskFlowMode: (deskId, mode, resnapSpatial = false) => {
    const s = get();
    const prev = s.desks.get(deskId);
    if (!prev) return;
    const updatedEntities: UpsertEntityPayload[] = [];
    const fieldOps: FieldMutation[] = [];

    const nextDesk: Desk = { ...prev, flowMode: mode, updatedAt: Date.now() };
    updatedEntities.push({ desk: nextDesk });
    fieldOps.push(...makeFieldOps('desk', deskId, { flowMode: mode }));

    const nextPlacements = new Map(s.placements);
    if (resnapSpatial || (prev.flowMode === 'spatial' && mode === 'curated')) {
      const deskPlacements = [...(s.placementIdsByDesk.get(deskId) ?? [])]
        .map((id) => s.placements.get(id))
        .filter((x): x is Placement => Boolean(x));
      const deskFolios = [...(s.folioIdsByDesk.get(deskId) ?? [])]
        .map((id) => s.folios.get(id))
        .filter((x): x is Folio => Boolean(x));
      const deskThreads = [...(s.threadIdsByDesk.get(deskId) ?? [])]
        .map((id) => s.threads.get(id))
        .filter((x): x is Thread => Boolean(x));
      const spatialProj = projectDeskToManuscript({
        desk: { ...prev, flowMode: 'spatial' },
        placements: deskPlacements,
        folios: deskFolios,
        threads: deskThreads,
        leavesById: s.leaves
      });
      const snapped = snapshotSpatialOrderKeys(spatialProj);
      for (const { placementId, orderKey } of snapped) {
        const p = nextPlacements.get(placementId);
        if (!p || p.orderKey === orderKey) continue;
        const np = { ...p, orderKey };
        nextPlacements.set(placementId, np);
        updatedEntities.push({ placement: np });
        fieldOps.push(...makeFieldOps('placement', placementId, { orderKey }));
      }
    }

    set((cur) => {
      const desks = new Map(cur.desks);
      desks.set(deskId, nextDesk);
      return { desks, placements: nextPlacements };
    });
    persist(updatedEntities, fieldOps);
  },

  saveDeskViewport: (deskId, viewport) => {
    const prev = get().desks.get(deskId);
    if (!prev) return;
    // Direct non-notifying cache update in map + debounced SQLite persist
    prev.viewport = viewport;
    if (viewportTimer !== null) window.clearTimeout(viewportTimer);
    viewportTimer = window.setTimeout(() => {
      viewportTimer = null;
      const latest = get().desks.get(deskId);
      if (!latest || latest.deletedAtHlc !== null) return;
      persist([{ desk: { ...latest, viewport } }]);
    }, 600);
  },

  deleteDesk: (deskId) => {
    const s = get();
    const prev = s.desks.get(deskId);
    if (!prev || s.desks.size <= 1) return;
    const hlc = clock.tick();
    const deleted: Desk = { ...prev, deletedAtHlc: hlc };
    set((cur) => {
      const desks = new Map(cur.desks);
      desks.delete(deskId);
      return { desks };
    });
    persist([{ desk: deleted }], makeFieldOps('desk', deskId, { deletedAtHlc: hlc }));
    const ui = useUiStore.getState();
    if (ui.activeDeskId === deskId) {
      const remaining = [...get().desks.values()][0];
      if (remaining) ui.openDesk(remaining.id);
    }
    ui.closeTab(deskId, true);
  },

  createLeafOnDesk: (deskId, opts = {}) => {
    const s = get();
    const now = Date.now();
    const md = opts.initialMd ?? '';
    const leaf: Leaf = {
      id: makeId('leaf'),
      title: opts.title?.trim() || extractTitleFromMarkdown(md, '未命名卡片'),
      plainText: opts.plainText !== undefined ? opts.plainText : markdownToPlainText(md),
      contentMd: md,
      tags: (opts.tags ?? []).map(normalizeTag).filter(Boolean),
      status: opts.status ?? 'note',
      sourceId: opts.sourceId ?? null,
      sourcePage: opts.sourcePage ?? null,
      sourceAnnotationId: opts.sourceAnnotationId ?? null,
      daybookDate: opts.daybookDate ?? null,
      createdBy: opts.createdBy ?? 'user',
      kind: opts.kind ?? 'note',
      widgetCode: opts.widgetCode ?? '',
      widgetData: opts.widgetData ?? {},
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };

    const existing = [...(s.placementIdsByDesk.get(deskId) ?? [])]
      .map((id) => s.placements.get(id))
      .filter((x): x is Placement => Boolean(x));
    const maxZ = existing.reduce((m, p) => Math.max(m, p.zIndex), 10);
    const maxOrder = existing.reduce<string | null>(
      (m, p) => (m === null || p.orderKey > m ? p.orderKey : m),
      null
    );

    const cam = cameraStore.getState();
    const defaultX = Math.round((window.innerWidth / 2 - cam.x) / cam.zoom - CURE_CONSTANTS.LEAF_DEFAULT_WIDTH / 2);
    const defaultY = Math.round((window.innerHeight / 2 - cam.y) / cam.zoom - 90);
    const width = opts.width ?? CURE_CONSTANTS.LEAF_DEFAULT_WIDTH;
    const x = Math.round(opts.x ?? defaultX);
    const y = Math.round(opts.y ?? defaultY);

    // Auto-detect containing folio when not explicitly provided
    let folioId = opts.folioId ?? null;
    if (opts.folioId === undefined) {
      const pRect: Rect = { x, y, width, height: 140 };
      const deskFolios = [...(s.folioIdsByDesk.get(deskId) ?? [])]
        .map((id) => s.folios.get(id))
        .filter((f): f is Folio => f !== undefined && !f.isCollapsed);
      const hits = deskFolios
        .filter((f) => rectContains({ x: f.x, y: f.y, width: f.width, height: f.height }, pRect))
        .sort((a, b) => a.width * a.height - b.width * b.height);
      folioId = hits[0]?.id ?? null;
    }

    const placement: Placement = {
      id: makeId('place'),
      deskId,
      leafId: leaf.id,
      folioId,
      x,
      y,
      width,
      height: -1,
      isAutoHeight: true,
      isFolded: false,
      tint: opts.tint ?? 'default',
      flowRole: opts.flowRole ?? 'body',
      orderKey: opts.orderKey ?? generateKeyBetween(maxOrder, null),
      bridgeNote: '',
      headingShift: 0,
      zIndex: maxZ + 1,
      deletedAtHlc: null
    };

    const insert = (): void => {
      set((cur) => {
        const leaves = new Map(cur.leaves);
        const placements = new Map(cur.placements);
        const placementIdsByDesk = new Map(cur.placementIdsByDesk);
        const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
        leaves.set(leaf.id, leaf);
        placements.set(placement.id, placement);
        addToIndexSet(placementIdsByDesk, deskId, placement.id);
        addToIndexSet(placementIdsByLeaf, leaf.id, placement.id);
        getSpatialIndex(deskId).upsert('placement', placement.id, {
          x: placement.x,
          y: placement.y,
          width: placement.width,
          height: effectivePlacementHeight(placement)
        });
        return { leaves, placements, placementIdsByDesk, placementIdsByLeaf };
      });
      persist(
        [{ leaf }, { placement }],
        [
          ...makeFieldOps('leaf', leaf.id, leaf as unknown as Record<string, unknown>),
          ...makeFieldOps('placement', placement.id, placement as unknown as Record<string, unknown>)
        ]
      );
    };

    insert();
    undoStack.push(
      {
        undo: () => get().removePlacements([placement.id]),
        redo: insert
      },
      '新建卡片'
    );

    if (opts.focus !== false) {
      const ui = useUiStore.getState();
      ui.selectSinglePlacement(placement.id);
      ui.setFocusingPlacement(placement.id);
    }
    return { leaf, placement };
  },

  createStandaloneLeaf: (opts = {}) => {
    const now = Date.now();
    const md = opts.initialMd ?? (opts.title ? `## ${opts.title}\n\n` : '');
    const leaf: Leaf = {
      id: opts.id ?? makeId('leaf'),
      title: opts.title?.trim() || extractTitleFromMarkdown(md, '未命名卡片'),
      plainText: markdownToPlainText(md),
      contentMd: md,
      tags: [...new Set((opts.tags ?? []).map(normalizeTag).filter(Boolean))],
      status: opts.status ?? 'note',
      sourceId: opts.sourceId ?? null,
      sourcePage: opts.sourcePage ?? null,
      sourceAnnotationId: opts.sourceAnnotationId ?? null,
      daybookDate: opts.daybookDate ?? null,
      createdBy: opts.createdBy ?? 'user',
      kind: opts.kind ?? 'note',
      widgetCode: opts.widgetCode ?? '',
      widgetData: opts.widgetData ?? {},
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    set((cur) => {
      const leaves = new Map(cur.leaves);
      leaves.set(leaf.id, leaf);
      return { leaves };
    });
    persist([{ leaf }], makeFieldOps('leaf', leaf.id, leaf as unknown as Record<string, unknown>));
    return leaf;
  },

  updateLeafMeta: (leafId, patch) => {
    const prev = get().leaves.get(leafId);
    if (!prev) return;
    const cleanPatch: Record<string, unknown> = { updatedAt: Date.now() };
    const next: Leaf = { ...prev, updatedAt: Date.now() };
    if (patch.tags !== undefined) {
      const dedup = [...new Set(patch.tags.map(normalizeTag).filter(Boolean))];
      next.tags = dedup;
      cleanPatch.tags = dedup;
    }
    if (patch.status !== undefined) {
      next.status = patch.status;
      cleanPatch.status = patch.status;
    }
    if (patch.title !== undefined) {
      const t = patch.title.trim() || '未命名卡片';
      next.title = t;
      cleanPatch.title = t;
    }
    if (patch.contentMd !== undefined) {
      next.contentMd = patch.contentMd;
      cleanPatch.contentMd = patch.contentMd;
    }
    if (patch.plainText !== undefined) {
      next.plainText = patch.plainText;
      cleanPatch.plainText = patch.plainText;
    }
    set((cur) => {
      const leaves = new Map(cur.leaves);
      leaves.set(leafId, next);
      return { leaves };
    });
    persist([{ leaf: next }], makeFieldOps('leaf', leafId, cleanPatch));
  },

  getOrCreateDaybookLeaf: (isoDate) => {
    for (const l of get().leaves.values()) {
      if (l.daybookDate === isoDate && l.deletedAtHlc === null) return l;
    }
    // Deterministic ID per calendar day so offline devices CRDT-merge instead of colliding on UNIQUE(daybook_date)
    return get().createStandaloneLeaf({
      id: `daybook-${isoDate}`,
      title: `日记 · ${isoDate}`,
      initialMd: '',
      status: 'note',
      tags: ['日记'],
      daybookDate: isoDate
    });
  },

  placeExistingLeafOnDesk: (deskId, leafId, x, y) => {
    const s = get();
    if (!s.leaves.has(leafId)) return null;
    const existing = [...(s.placementIdsByDesk.get(deskId) ?? [])]
      .map((id) => s.placements.get(id))
      .filter((x): x is Placement => Boolean(x));
    const maxZ = existing.reduce((m, p) => Math.max(m, p.zIndex), 10);
    const maxOrder = existing.reduce<string | null>(
      (m, p) => (m === null || p.orderKey > m ? p.orderKey : m),
      null
    );
    const placement: Placement = {
      id: makeId('place'),
      deskId,
      leafId,
      folioId: null,
      x: Math.round(x),
      y: Math.round(y),
      width: CURE_CONSTANTS.LEAF_DEFAULT_WIDTH,
      height: -1,
      isAutoHeight: true,
      isFolded: false,
      tint: 'default',
      flowRole: 'body',
      orderKey: generateKeyBetween(maxOrder, null),
      bridgeNote: '',
      headingShift: 0,
      zIndex: maxZ + 1,
      deletedAtHlc: null
    };
    const insert = (): void => {
      set((cur) => {
        const placements = new Map(cur.placements);
        const placementIdsByDesk = new Map(cur.placementIdsByDesk);
        const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
        placements.set(placement.id, placement);
        addToIndexSet(placementIdsByDesk, deskId, placement.id);
        addToIndexSet(placementIdsByLeaf, leafId, placement.id);
        getSpatialIndex(deskId).upsert('placement', placement.id, {
          x: placement.x,
          y: placement.y,
          width: placement.width,
          height: effectivePlacementHeight(placement)
        });
        return { placements, placementIdsByDesk, placementIdsByLeaf };
      });
      persist(
        [{ placement }],
        makeFieldOps('placement', placement.id, placement as unknown as Record<string, unknown>)
      );
    };
    insert();
    undoStack.push({ undo: () => get().removePlacements([placement.id]), redo: insert }, '放入卡片');
    return placement;
  },

  updateLeafContentCache: (leafId, contentMd, plainText, title, yjsUpdateBase64) => {
    const prev = get().leaves.get(leafId);
    if (!prev) return;
    const updatedAt = Date.now();
    const next: Leaf = { ...prev, contentMd, plainText, title, updatedAt };
    set((cur) => {
      const leaves = new Map(cur.leaves);
      leaves.set(leafId, next);
      return { leaves };
    });
    if (yjsUpdateBase64 && !leafId.startsWith('bench-leaf-')) {
      void desktopApi
        .saveYjsUpdate({
          leafId,
          clientOpId: crypto.randomUUID(),
          hlc: clock.tick(),
          updateBase64: yjsUpdateBase64,
          title,
          plainText,
          contentMd,
          updatedAt
        })
        .then((stats) => {
          set((cur) => ({ outboxCount: cur.outboxCount + 1 }));
          if (stats && stats.rowCount >= 24 && stats.maxRowId > 0 && !compactingLeafIds.has(leafId)) {
            compactingLeafIds.add(leafId);
            const runCompact = (): void => {
              const merged = ydocHub.encodeLoadedStateIfPresent(leafId);
              if (!merged) {
                compactingLeafIds.delete(leafId);
                return;
              }
              void desktopApi
                .compactYjsUpdates({ leafId, mergedBase64: merged, maxRowId: stats.maxRowId })
                .catch((err) => console.warn('[cure] yjs compact failed:', err))
                .finally(() => compactingLeafIds.delete(leafId));
            };
            if (typeof window.requestIdleCallback === 'function') {
              window.requestIdleCallback(runCompact, { timeout: 3000 });
            } else {
              window.setTimeout(runCompact, 1200);
            }
          }
        })
        .catch((err) => console.error('[cure] saveYjsUpdate failed:', err));
    }
  },

  deleteLeafCompletely: (leafId) => {
    const s = get();
    const leaf = s.leaves.get(leafId);
    if (!leaf) return;
    const hlc = clock.tick();
    const placeIds = [...(s.placementIdsByLeaf.get(leafId) ?? [])];
    if (placeIds.length > 0) get().removePlacements(placeIds, { recordUndo: false });
    const deleted: Leaf = { ...leaf, deletedAtHlc: hlc };
    set((cur) => {
      const leaves = new Map(cur.leaves);
      leaves.delete(leafId);
      return { leaves };
    });
    ydocHub.destroyLeaf(leafId);
    persist([{ leaf: deleted }], makeFieldOps('leaf', leafId, { deletedAtHlc: hlc }));
  },

  updatePlacement: (id, patch, opts) => {
    const prev = get().placements.get(id);
    if (!prev) return;
    const next: Placement = { ...prev, ...patch };
    const apply = (val: Placement, fields: Record<string, unknown>): void => {
      set((cur) => {
        const placements = new Map(cur.placements);
        placements.set(id, val);
        getSpatialIndex(val.deskId).upsert('placement', id, {
          x: val.x,
          y: val.y,
          width: val.width,
          height: effectivePlacementHeight(val)
        });
        return { placements };
      });
      persist([{ placement: val }], makeFieldOps('placement', id, fields));
    };
    apply(next, patch as Record<string, unknown>);
    if (opts?.recordUndo) {
      const revert: Record<string, unknown> = {};
      for (const k of Object.keys(patch) as Array<keyof Placement>) {
        revert[k] = prev[k];
      }
      undoStack.push(
        { undo: () => apply(prev, revert), redo: () => apply(next, patch as Record<string, unknown>) },
        opts.label ?? '修改卡片'
      );
    }
  },

  batchMoveObjects: ({ placements: pMoves, folios: fMoves, label = '移动对象' }) => {
    if (pMoves.length === 0 && fMoves.length === 0) return;
    const s = get();
    const beforeP = pMoves
      .map((m) => s.placements.get(m.id))
      .filter((x): x is Placement => Boolean(x));
    const beforeF = fMoves
      .map((m) => s.folios.get(m.id))
      .filter((x): x is Folio => Boolean(x));

    const applySnapshot = (
      pList: Array<{ id: string; x: number; y: number; folioId?: string | null }>,
      fList: Array<{ id: string; x: number; y: number }>
    ): void => {
      const entities: UpsertEntityPayload[] = [];
      const ops: FieldMutation[] = [];
      set((cur) => {
        const placements = new Map(cur.placements);
        const folios = new Map(cur.folios);
        for (const m of pList) {
          const old = placements.get(m.id);
          if (!old) continue;
          const next: Placement = {
            ...old,
            x: Math.round(m.x),
            y: Math.round(m.y),
            folioId: m.folioId !== undefined ? m.folioId : old.folioId
          };
          placements.set(m.id, next);
          getSpatialIndex(next.deskId).upsert('placement', next.id, {
            x: next.x,
            y: next.y,
            width: next.width,
            height: effectivePlacementHeight(next)
          });
          entities.push({ placement: next });
          ops.push(
            ...makeFieldOps('placement', next.id, {
              x: next.x,
              y: next.y,
              ...(m.folioId !== undefined ? { folioId: next.folioId } : {})
            })
          );
        }
        for (const m of fList) {
          const old = folios.get(m.id);
          if (!old) continue;
          const next: Folio = { ...old, x: Math.round(m.x), y: Math.round(m.y) };
          folios.set(m.id, next);
          getSpatialIndex(next.deskId).upsert('folio', next.id, {
            x: next.x,
            y: next.y,
            width: next.width,
            height: effectiveFolioHeight(next)
          });
          entities.push({ folio: next });
          ops.push(...makeFieldOps('folio', next.id, { x: next.x, y: next.y }));
        }
        return { placements, folios };
      });
      persist(entities, ops);
    };

    applySnapshot(pMoves, fMoves);
    undoStack.push(
      {
        undo: () =>
          applySnapshot(
            beforeP.map((p) => ({ id: p.id, x: p.x, y: p.y, folioId: p.folioId })),
            beforeF.map((f) => ({ id: f.id, x: f.x, y: f.y }))
          ),
        redo: () => applySnapshot(pMoves, fMoves)
      },
      label
    );
  },

  updatePlacementMeasuredHeight: (id, rawHeight) => {
    const prev = get().placements.get(id);
    if (!prev || prev.isFolded || !prev.isAutoHeight) return;
    const clamped = Math.max(
      CURE_CONSTANTS.LEAF_MIN_HEIGHT,
      Math.min(CURE_CONSTANTS.LEAF_AUTO_MAX_HEIGHT, Math.ceil(rawHeight))
    );
    if (Math.abs(prev.height - clamped) < 3) return;
    const next: Placement = { ...prev, height: clamped };
    set((cur) => {
      const placements = new Map(cur.placements);
      placements.set(id, next);
      getSpatialIndex(next.deskId).upsert('placement', id, {
        x: next.x,
        y: next.y,
        width: next.width,
        height: clamped
      });
      return { placements };
    });
    persist([{ placement: next }]);
  },

  removePlacements: (ids, opts) => {
    if (ids.length === 0) return;
    const s = get();
    const removed = ids
      .map((id) => s.placements.get(id))
      .filter((x): x is Placement => Boolean(x));
    if (removed.length === 0) return;
    const idSet = new Set(removed.map((r) => r.id));

    // Also detach connected threads
    const removedThreads: Thread[] = [];
    for (const t of s.threads.values()) {
      if (
        (t.fromType === 'placement' && idSet.has(t.fromId)) ||
        (t.toType === 'placement' && idSet.has(t.toId))
      ) {
        removedThreads.push(t);
      }
    }

    const doRemove = (): void => {
      const hlc = clock.tick();
      const entities: UpsertEntityPayload[] = [];
      const ops: FieldMutation[] = [];
      set((cur) => {
        const placements = new Map(cur.placements);
        const placementIdsByDesk = new Map(cur.placementIdsByDesk);
        const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
        const threads = new Map(cur.threads);
        const threadIdsByDesk = new Map(cur.threadIdsByDesk);
        for (const p of removed) {
          placements.delete(p.id);
          removeFromIndexSet(placementIdsByDesk, p.deskId, p.id);
          removeFromIndexSet(placementIdsByLeaf, p.leafId, p.id);
          getSpatialIndex(p.deskId).remove('placement', p.id);
          entities.push({ placement: { ...p, deletedAtHlc: hlc } });
          ops.push(...makeFieldOps('placement', p.id, { deletedAtHlc: hlc }));
        }
        for (const t of removedThreads) {
          threads.delete(t.id);
          removeFromIndexSet(threadIdsByDesk, t.deskId, t.id);
          entities.push({ thread: { ...t, deletedAtHlc: hlc } });
          ops.push(...makeFieldOps('thread', t.id, { deletedAtHlc: hlc }));
        }
        return { placements, placementIdsByDesk, placementIdsByLeaf, threads, threadIdsByDesk };
      });
      persist(entities, ops);
    };

    const doRestore = (): void => {
      const entities: UpsertEntityPayload[] = [];
      const ops: FieldMutation[] = [];
      set((cur) => {
        const placements = new Map(cur.placements);
        const placementIdsByDesk = new Map(cur.placementIdsByDesk);
        const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
        const threads = new Map(cur.threads);
        const threadIdsByDesk = new Map(cur.threadIdsByDesk);
        for (const p of removed) {
          const restored = { ...p, deletedAtHlc: null };
          placements.set(p.id, restored);
          addToIndexSet(placementIdsByDesk, p.deskId, p.id);
          addToIndexSet(placementIdsByLeaf, p.leafId, p.id);
          getSpatialIndex(p.deskId).upsert('placement', p.id, {
            x: p.x,
            y: p.y,
            width: p.width,
            height: effectivePlacementHeight(p)
          });
          entities.push({ placement: restored });
          ops.push(...makeFieldOps('placement', p.id, { deletedAtHlc: null }));
        }
        for (const t of removedThreads) {
          const restored = { ...t, deletedAtHlc: null };
          threads.set(t.id, restored);
          addToIndexSet(threadIdsByDesk, t.deskId, t.id);
          entities.push({ thread: restored });
          ops.push(...makeFieldOps('thread', t.id, { deletedAtHlc: null }));
        }
        return { placements, placementIdsByDesk, placementIdsByLeaf, threads, threadIdsByDesk };
      });
      persist(entities, ops);
    };

    doRemove();
    if (opts?.recordUndo !== false) {
      undoStack.push({ undo: doRestore, redo: doRemove }, '从白板移除');
    }
  },

  reorderPlacementInManuscript: (deskId, placementId, targetIndex) => {
    const s = get();
    const desk = s.desks.get(deskId);
    if (!desk) return;
    // Automatically snapshot spatial keys into curated mode on first manual drag
    if (desk.flowMode !== 'curated') {
      get().setDeskFlowMode(deskId, 'curated', true);
    }
    const fresh = get();
    const body = [...(fresh.placementIdsByDesk.get(deskId) ?? [])]
      .map((id) => fresh.placements.get(id))
      .filter((p): p is Placement => p !== undefined && p.flowRole === 'body')
      .sort((a, b) => (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0));

    const fromIdx = body.findIndex((p) => p.id === placementId);
    if (fromIdx === -1 || fromIdx === targetIndex) return;
    const without = body.filter((p) => p.id !== placementId);
    const clampedIdx = Math.max(0, Math.min(without.length, targetIndex));
    const beforeKey = clampedIdx > 0 ? without[clampedIdx - 1]!.orderKey : null;
    const afterKey = clampedIdx < without.length ? without[clampedIdx]!.orderKey : null;
    const newKey = generateKeyBetween(beforeKey, afterKey);
    const neighborFolio =
      without[Math.min(clampedIdx, without.length - 1)]?.folioId ?? null;
    get().updatePlacement(
      placementId,
      { orderKey: newKey, folioId: neighborFolio },
      { recordUndo: true, label: '调整笔记顺序' }
    );
  },

  splitPlacementAfter: (placementId, beforeMd, afterMd) => {
    const s = get();
    const p = s.placements.get(placementId);
    if (!p) return null;
    const desk = s.desks.get(p.deskId);
    if (!desk) return null;

    if (desk.flowMode !== 'curated') {
      get().setDeskFlowMode(desk.id, 'curated', true);
    }
    const fresh = get();
    const curP = fresh.placements.get(placementId)!;
    const body = [...(fresh.placementIdsByDesk.get(desk.id) ?? [])]
      .map((id) => fresh.placements.get(id))
      .filter((x): x is Placement => x !== undefined && x.flowRole === 'body')
      .sort((a, b) => (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0));
    const idx = body.findIndex((x) => x.id === placementId);
    const nextKey = idx >= 0 && idx + 1 < body.length ? body[idx + 1]!.orderKey : null;
    const insertedKey = generateKeyBetween(curP.orderKey, nextKey);

    // Update current leaf content
    get().updateLeafContentCache(
      curP.leafId,
      beforeMd,
      markdownToPlainText(beforeMd),
      extractTitleFromMarkdown(beforeMd),
      ydocHub.encodeLoadedStateIfPresent(curP.leafId) ?? undefined
    );

    const { placement } = get().createLeafOnDesk(desk.id, {
      x: curP.x,
      y: curP.y + effectivePlacementHeight(curP) + 28,
      width: curP.width,
      initialMd: afterMd,
      tint: curP.tint,
      flowRole: curP.flowRole,
      folioId: curP.folioId,
      orderKey: insertedKey,
      focus: false
    });
    return placement;
  },

  bringToFront: (placementIds, folioIds = []) => {
    const s = get();
    const entities: UpsertEntityPayload[] = [];
    const ops: FieldMutation[] = [];
    let maxP = 10;
    for (const p of s.placements.values()) if (p.zIndex > maxP) maxP = p.zIndex;
    let maxF = 0;
    for (const f of s.folios.values()) if (f.zIndex > maxF) maxF = f.zIndex;
    set((cur) => {
      const placements = new Map(cur.placements);
      const folios = new Map(cur.folios);
      for (const id of placementIds) {
        const p = placements.get(id);
        if (!p) continue;
        const np = { ...p, zIndex: ++maxP };
        placements.set(id, np);
        entities.push({ placement: np });
        ops.push(...makeFieldOps('placement', id, { zIndex: np.zIndex }));
      }
      for (const id of folioIds) {
        const f = folios.get(id);
        if (!f) continue;
        const nf = { ...f, zIndex: ++maxF };
        folios.set(id, nf);
        entities.push({ folio: nf });
        ops.push(...makeFieldOps('folio', id, { zIndex: nf.zIndex }));
      }
      return { placements, folios };
    });
    persist(entities, ops);
  },

  sendToBack: (placementIds, folioIds = []) => {
    const s = get();
    const entities: UpsertEntityPayload[] = [];
    const ops: FieldMutation[] = [];
    let minP = 10;
    for (const p of s.placements.values()) if (p.zIndex < minP) minP = p.zIndex;
    let minF = 0;
    for (const f of s.folios.values()) if (f.zIndex < minF) minF = f.zIndex;
    set((cur) => {
      const placements = new Map(cur.placements);
      const folios = new Map(cur.folios);
      for (const id of placementIds) {
        const p = placements.get(id);
        if (!p) continue;
        const np = { ...p, zIndex: --minP };
        placements.set(id, np);
        entities.push({ placement: np });
        ops.push(...makeFieldOps('placement', id, { zIndex: np.zIndex }));
      }
      for (const id of folioIds) {
        const f = folios.get(id);
        if (!f) continue;
        const nf = { ...f, zIndex: --minF };
        folios.set(id, nf);
        entities.push({ folio: nf });
        ops.push(...makeFieldOps('folio', id, { zIndex: nf.zIndex }));
      }
      return { placements, folios };
    });
    persist(entities, ops);
  },

  createFolio: (deskId, rect, title = '新分组', tint = 'default') => {
    const s = get();
    const existing = [...(s.folioIdsByDesk.get(deskId) ?? [])]
      .map((id) => s.folios.get(id))
      .filter((x): x is Folio => Boolean(x));
    const maxZ = existing.reduce((m, f) => Math.max(m, f.zIndex), 0);
    const maxOrder = existing.reduce<string | null>(
      (m, f) => (m === null || f.orderKey > m ? f.orderKey : m),
      null
    );
    const folio: Folio = {
      id: makeId('folio'),
      deskId,
      parentFolioId: null,
      title,
      tint,
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(240, Math.round(rect.width)),
      height: Math.max(160, Math.round(rect.height)),
      isCollapsed: false,
      orderKey: generateKeyBetween(maxOrder, null),
      zIndex: maxZ + 1,
      deletedAtHlc: null
    };
    const insert = (): void => {
      set((cur) => {
        const folios = new Map(cur.folios);
        const folioIdsByDesk = new Map(cur.folioIdsByDesk);
        folios.set(folio.id, folio);
        addToIndexSet(folioIdsByDesk, deskId, folio.id);
        getSpatialIndex(deskId).upsert('folio', folio.id, {
          x: folio.x,
          y: folio.y,
          width: folio.width,
          height: effectiveFolioHeight(folio)
        });
        return { folios, folioIdsByDesk };
      });
      persist([{ folio }], makeFieldOps('folio', folio.id, folio as unknown as Record<string, unknown>));
    };
    insert();
    undoStack.push({ undo: () => get().removeFolios([folio.id]), redo: insert }, '新建分组');
    return folio;
  },

  wrapPlacementsInFolio: (deskId, placementIds, title = '新分组') => {
    const s = get();
    const list = placementIds
      .map((id) => s.placements.get(id))
      .filter((x): x is Placement => x !== undefined && x.deskId === deskId);
    if (list.length === 0) return null;
    const bounds = unionRects(
      list.map((p) => ({ x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) }))
    )!;
    const pad = CURE_CONSTANTS.FOLIO_FIT_PADDING;
    const folio = get().createFolio(
      deskId,
      {
        x: bounds.x - pad,
        y: bounds.y - pad - CURE_CONSTANTS.FOLIO_HEADER_HEIGHT,
        width: bounds.width + pad * 2,
        height: bounds.height + pad * 2 + CURE_CONSTANTS.FOLIO_HEADER_HEIGHT
      },
      title
    );
    const entities: UpsertEntityPayload[] = [];
    const ops: FieldMutation[] = [];
    set((cur) => {
      const placements = new Map(cur.placements);
      for (const p of list) {
        const np = { ...p, folioId: folio.id };
        placements.set(p.id, np);
        entities.push({ placement: np });
        ops.push(...makeFieldOps('placement', p.id, { folioId: folio.id }));
      }
      return { placements };
    });
    persist(entities, ops);
    return folio;
  },

  updateFolio: (id, patch, opts) => {
    const prev = get().folios.get(id);
    if (!prev) return;
    const next: Folio = { ...prev, ...patch };
    const apply = (val: Folio, fields: Record<string, unknown>): void => {
      set((cur) => {
        const folios = new Map(cur.folios);
        folios.set(id, val);
        getSpatialIndex(val.deskId).upsert('folio', id, {
          x: val.x,
          y: val.y,
          width: val.width,
          height: effectiveFolioHeight(val)
        });
        return { folios };
      });
      persist([{ folio: val }], makeFieldOps('folio', id, fields));
    };
    apply(next, patch as Record<string, unknown>);
    if (opts?.recordUndo) {
      const revert: Record<string, unknown> = {};
      for (const k of Object.keys(patch) as Array<keyof Folio>) revert[k] = prev[k];
      undoStack.push(
        { undo: () => apply(prev, revert), redo: () => apply(next, patch as Record<string, unknown>) },
        opts.label ?? '修改分组'
      );
    }
  },

  fitFolioToChildren: (folioId) => {
    const s = get();
    const folio = s.folios.get(folioId);
    if (!folio) return;
    const children = [...(s.placementIdsByDesk.get(folio.deskId) ?? [])]
      .map((id) => s.placements.get(id))
      .filter((p): p is Placement => p !== undefined && p.folioId === folioId);
    if (children.length === 0) return;
    const bounds = unionRects(
      children.map((p) => ({ x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) }))
    )!;
    const pad = CURE_CONSTANTS.FOLIO_FIT_PADDING;
    get().updateFolio(
      folioId,
      {
        x: Math.round(bounds.x - pad),
        y: Math.round(bounds.y - pad - CURE_CONSTANTS.FOLIO_HEADER_HEIGHT),
        width: Math.round(bounds.width + pad * 2),
        height: Math.round(bounds.height + pad * 2 + CURE_CONSTANTS.FOLIO_HEADER_HEIGHT),
        isCollapsed: false
      },
      { recordUndo: true, label: '分组贴合内容' }
    );
  },

  removeFolios: (ids) => {
    const s = get();
    const removed = ids.map((id) => s.folios.get(id)).filter((x): x is Folio => Boolean(x));
    if (removed.length === 0) return;
    const idSet = new Set(removed.map((f) => f.id));
    const hlc = clock.tick();
    const entities: UpsertEntityPayload[] = [];
    const ops: FieldMutation[] = [];
    set((cur) => {
      const folios = new Map(cur.folios);
      const folioIdsByDesk = new Map(cur.folioIdsByDesk);
      const placements = new Map(cur.placements);
      for (const f of removed) {
        folios.delete(f.id);
        removeFromIndexSet(folioIdsByDesk, f.deskId, f.id);
        getSpatialIndex(f.deskId).remove('folio', f.id);
        entities.push({ folio: { ...f, deletedAtHlc: hlc } });
        ops.push(...makeFieldOps('folio', f.id, { deletedAtHlc: hlc }));
      }
      for (const p of placements.values()) {
        if (p.folioId && idSet.has(p.folioId)) {
          const np = { ...p, folioId: null };
          placements.set(p.id, np);
          entities.push({ placement: np });
          ops.push(...makeFieldOps('placement', p.id, { folioId: null }));
        }
      }
      return { folios, folioIdsByDesk, placements };
    });
    persist(entities, ops);
  },

  createThread: (params) => {
    if (params.fromId === params.toId && params.fromType === params.toType) return null;
    const s = get();
    for (const t of s.threads.values()) {
      if (
        t.deskId === params.deskId &&
        t.fromId === params.fromId &&
        t.toId === params.toId &&
        t.kind === params.kind
      ) {
        return t;
      }
    }
    const thread: Thread = {
      id: makeId('thread'),
      deskId: params.deskId,
      kind: params.kind,
      fromType: params.fromType,
      fromId: params.fromId,
      fromSide: 'auto',
      toType: params.toType,
      toId: params.toId,
      toSide: 'auto',
      routeStyle: 'curve',
      label: params.label ?? '',
      tint: 'default',
      controlPoints: [],
      deletedAtHlc: null
    };
    const insert = (): void => {
      set((cur) => {
        const threads = new Map(cur.threads);
        const threadIdsByDesk = new Map(cur.threadIdsByDesk);
        threads.set(thread.id, thread);
        addToIndexSet(threadIdsByDesk, thread.deskId, thread.id);
        return { threads, threadIdsByDesk };
      });
      persist(
        [{ thread }],
        makeFieldOps('thread', thread.id, thread as unknown as Record<string, unknown>)
      );
    };
    insert();
    undoStack.push({ undo: () => get().removeThread(thread.id), redo: insert }, '创建连线');
    return thread;
  },

  updateThread: (id, patch) => {
    const prev = get().threads.get(id);
    if (!prev) return;
    const next: Thread = { ...prev, ...patch };
    set((cur) => {
      const threads = new Map(cur.threads);
      threads.set(id, next);
      return { threads };
    });
    persist([{ thread: next }], makeFieldOps('thread', id, patch as Record<string, unknown>));
  },

  removeThread: (id) => {
    const prev = get().threads.get(id);
    if (!prev) return;
    const hlc = clock.tick();
    set((cur) => {
      const threads = new Map(cur.threads);
      const threadIdsByDesk = new Map(cur.threadIdsByDesk);
      threads.delete(id);
      removeFromIndexSet(threadIdsByDesk, prev.deskId, id);
      return { threads, threadIdsByDesk };
    });
    persist([{ thread: { ...prev, deletedAtHlc: hlc } }], makeFieldOps('thread', id, { deletedAtHlc: hlc }));
  },

  updateSyncSettings: async (patch) => {
    await desktopApi.updateVaultMeta(patch);
    set((cur) => ({
      meta: cur.meta ? { ...cur.meta, ...patch } : cur.meta
    }));
  },

  createSource: (params) => {
    const now = Date.now();
    const source: Source = {
      id: makeId('src'),
      kind: params.kind,
      title: params.title.trim() || '未命名资料',
      url: params.url ?? null,
      blobId: params.blobId ?? null,
      contentMd: params.contentMd ?? '',
      contentHtml: params.contentHtml ?? '',
      excerpt: params.excerpt ?? '',
      pageCount: params.pageCount ?? 0,
      author: params.author ?? '',
      siteName: params.siteName ?? '',
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    set((cur) => {
      const sources = new Map(cur.sources);
      sources.set(source.id, source);
      return { sources };
    });
    persist([{ source }], makeFieldOps('source', source.id, source as unknown as Record<string, unknown>));
    return source;
  },

  updateSource: (id, patch) => {
    const prev = get().sources.get(id);
    if (!prev) return;
    const updatedAt = Date.now();
    const next: Source = { ...prev, ...patch, updatedAt };
    set((cur) => {
      const sources = new Map(cur.sources);
      sources.set(id, next);
      return { sources };
    });
    persist([{ source: next }], makeFieldOps('source', id, { ...patch, updatedAt }));
  },

  deleteSource: (id) => {
    const prev = get().sources.get(id);
    if (!prev) return;
    const hlc = clock.tick();
    const childAnnIds = [...(get().annotationIdsBySource.get(id) ?? [])];
    const entities: UpsertEntityPayload[] = [{ source: { ...prev, deletedAtHlc: hlc } }];
    const fieldOps: FieldMutation[] = makeFieldOps('source', id, { deletedAtHlc: hlc });
    set((cur) => {
      const sources = new Map(cur.sources);
      const annotations = new Map(cur.annotations);
      const annotationIdsBySource = new Map(cur.annotationIdsBySource);
      sources.delete(id);
      for (const aid of childAnnIds) {
        const a = annotations.get(aid);
        if (a) {
          entities.push({ annotation: { ...a, deletedAtHlc: hlc } });
          fieldOps.push(...makeFieldOps('annotation', aid, { deletedAtHlc: hlc }));
        }
        annotations.delete(aid);
      }
      annotationIdsBySource.delete(id);
      return { sources, annotations, annotationIdsBySource };
    });
    persist(entities, fieldOps);
  },

  createAnnotation: (params) => {
    const now = Date.now();
    const rects: NormalizedRect[] = params.rects ?? [];
    const existingCount = get().annotationIdsBySource.get(params.sourceId)?.size ?? 0;
    const ann: Annotation = {
      id: makeId('ann'),
      sourceId: params.sourceId,
      kind: params.kind,
      page: params.page,
      rotation: params.rotation ?? 0,
      rects,
      quote: params.quote.trim(),
      note: (params.note ?? '').trim(),
      color: params.color ?? 'amber',
      anchorPrefix: params.anchorPrefix ?? '',
      anchorSuffix: params.anchorSuffix ?? '',
      sortKey: computeAnnotationSortKey(params.page, rects, existingCount * 10),
      leafId: null,
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    set((cur) => {
      const annotations = new Map(cur.annotations);
      const annotationIdsBySource = new Map(cur.annotationIdsBySource);
      annotations.set(ann.id, ann);
      addToIndexSet(annotationIdsBySource, ann.sourceId, ann.id);
      return { annotations, annotationIdsBySource };
    });
    persist([{ annotation: ann }], makeFieldOps('annotation', ann.id, ann as unknown as Record<string, unknown>));
    return ann;
  },

  updateAnnotation: (id, patch) => {
    const prev = get().annotations.get(id);
    if (!prev) return;
    const updatedAt = Date.now();
    const next: Annotation = { ...prev, ...patch, updatedAt };
    set((cur) => {
      const annotations = new Map(cur.annotations);
      annotations.set(id, next);
      return { annotations };
    });
    persist([{ annotation: next }], makeFieldOps('annotation', id, { ...patch, updatedAt }));
  },

  deleteAnnotation: (id) => {
    const prev = get().annotations.get(id);
    if (!prev) return;
    const hlc = clock.tick();
    set((cur) => {
      const annotations = new Map(cur.annotations);
      const annotationIdsBySource = new Map(cur.annotationIdsBySource);
      annotations.delete(id);
      removeFromIndexSet(annotationIdsBySource, prev.sourceId, id);
      return { annotations, annotationIdsBySource };
    });
    persist([{ annotation: { ...prev, deletedAtHlc: hlc } }], makeFieldOps('annotation', id, { deletedAtHlc: hlc }));
  },

  sendAnnotationToDesk: (annotationId, deskId, flowRole = 'aside') => {
    const s = get();
    const ann = s.annotations.get(annotationId);
    if (!ann) return null;
    const src = s.sources.get(ann.sourceId);
    if (!src) return null;

    // Offset smoothly below/right of existing cards on the desk
    const deskPlacements = [...(s.placementIdsByDesk.get(deskId) ?? [])]
      .map((pid) => s.placements.get(pid))
      .filter((p): p is Placement => Boolean(p));
    const maxY = deskPlacements.reduce((m, p) => Math.max(m, p.y + effectivePlacementHeight(p)), 100);
    const x = 100;
    const y = deskPlacements.length === 0 ? 120 : Math.min(maxY + 40, 1200);

    if (ann.leafId && s.leaves.has(ann.leafId)) {
      const existing = s.placeExistingLeafOnDesk(deskId, ann.leafId, x, y);
      const leaf = s.leaves.get(ann.leafId)!;
      if (existing) {
        s.updatePlacement(existing.id, { flowRole, tint: 'ginkgo' });
        return { leaf, placement: existing };
      }
      return null;
    }

    const cite =
      src.kind === 'pdf' && ann.page > 0 ? `> ——《${src.title}》第 ${ann.page} 页` : `> ——《${src.title}》`;
    const quoteBody = ann.quote
      ? ann.quote
          .split(/\r?\n/)
          .map((l) => `> ${l}`)
          .join('\n')
      : `> [第 ${ann.page} 页区域摘录]`;
    const notePart = ann.note ? `\n\n${ann.note}` : '';
    const initialMd = `${quoteBody}\n${cite}${notePart}`;

    const tintByColor: Record<HighlightColor, LeafTint> = {
      amber: 'ginkgo',
      rose: 'camellia',
      moss: 'bamboo',
      lake: 'celadon',
      plum: 'wisteria'
    };
    const created = s.createLeafOnDesk(deskId, {
      x,
      y,
      initialMd,
      flowRole,
      tint: tintByColor[ann.color] ?? 'ginkgo',
      tags: ['摘录', src.kind === 'pdf' ? 'PDF' : src.kind === 'web' ? '网页' : '文档'],
      status: 'note',
      sourceId: src.id,
      sourcePage: src.kind === 'pdf' && ann.page > 0 ? ann.page : null,
      sourceAnnotationId: ann.id,
      focus: false
    });
    s.updateAnnotation(ann.id, { leafId: created.leaf.id });
    return created;
  },

  createInteractiveLeaf: (deskId, opts = {}) => {
    const tpl = WIDGET_TEMPLATES.find((t) => t.id === opts.templateId) ?? WIDGET_TEMPLATES[0]!;
    const title = opts.title?.trim() || tpl.title;
    const code = opts.code ?? tpl.code;
    const data = opts.data ?? { ...tpl.data };
    return get().createLeafOnDesk(deskId, {
      x: opts.x,
      y: opts.y,
      width: 320,
      initialMd: `## ${title}\n\n（交互卡片）`,
      tags: ['交互卡片'],
      status: 'note',
      createdBy: opts.createdBy ?? 'user',
      kind: 'widget',
      widgetCode: code,
      widgetData: data,
      focus: false
    });
  },

  updateWidgetLeaf: (leafId, patch) => {
    const prev = get().leaves.get(leafId);
    if (!prev) return;
    const updatedAt = Date.now();
    const next: Leaf = { ...prev, ...patch, updatedAt };
    set((cur) => {
      const leaves = new Map(cur.leaves);
      leaves.set(leafId, next);
      return { leaves };
    });
    persist([{ leaf: next }], makeFieldOps('leaf', leafId, { ...patch, updatedAt }));
  },

  updateAssetLeaf: (leafId, patch) => {
    const prev = get().leaves.get(leafId);
    if (!prev) return;
    const updatedAt = Date.now();
    const nextWidgetData = patch.widgetData
      ? { ...prev.widgetData, ...patch.widgetData }
      : prev.widgetData;
    const next: Leaf = {
      ...prev,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.plainText !== undefined ? { plainText: patch.plainText } : {}),
      ...(patch.contentMd !== undefined ? { contentMd: patch.contentMd } : {}),
      ...(patch.sourceId !== undefined ? { sourceId: patch.sourceId } : {}),
      widgetData: nextWidgetData,
      updatedAt
    };
    set((cur) => {
      const leaves = new Map(cur.leaves);
      leaves.set(leafId, next);
      return { leaves };
    });
    persist(
      [{ leaf: next }],
      makeFieldOps('leaf', leafId, {
        ...(patch.title !== undefined ? { title: next.title } : {}),
        ...(patch.plainText !== undefined ? { plainText: next.plainText } : {}),
        ...(patch.contentMd !== undefined ? { contentMd: next.contentMd } : {}),
        ...(patch.sourceId !== undefined ? { sourceId: next.sourceId } : {}),
        ...(patch.widgetData ? { widgetData: nextWidgetData } : {}),
        updatedAt
      })
    );
  },

  addInkStroke: (deskId, params) => {
    const stroke: InkStroke = {
      id: makeId('ink'),
      deskId,
      points: params.points,
      color: params.color,
      size: params.size,
      opacity: params.opacity ?? 0.92,
      createdAt: Date.now(),
      deletedAtHlc: null
    };
    const insert = (): void => {
      set((cur) => {
        const inkStrokes = new Map(cur.inkStrokes);
        const inkStrokeIdsByDesk = new Map(cur.inkStrokeIdsByDesk);
        inkStrokes.set(stroke.id, stroke);
        addToIndexSet(inkStrokeIdsByDesk, deskId, stroke.id);
        return { inkStrokes, inkStrokeIdsByDesk };
      });
      persist([{ inkStroke: stroke }], makeFieldOps('ink_stroke', stroke.id, stroke as unknown as Record<string, unknown>));
    };
    insert();
    undoStack.push({ undo: () => get().removeInkStroke(stroke.id), redo: insert }, '手绘笔迹');
    return stroke;
  },

  removeInkStroke: (id) => {
    const prev = get().inkStrokes.get(id);
    if (!prev) return;
    const hlc = clock.tick();
    set((cur) => {
      const inkStrokes = new Map(cur.inkStrokes);
      const inkStrokeIdsByDesk = new Map(cur.inkStrokeIdsByDesk);
      inkStrokes.delete(id);
      removeFromIndexSet(inkStrokeIdsByDesk, prev.deskId, id);
      return { inkStrokes, inkStrokeIdsByDesk };
    });
    persist([{ inkStroke: { ...prev, deletedAtHlc: hlc } }], makeFieldOps('ink_stroke', id, { deletedAtHlc: hlc }));
  },

  clearDeskInk: (deskId) => {
    const ids = [...(get().inkStrokeIdsByDesk.get(deskId) ?? [])];
    for (const id of ids) get().removeInkStroke(id);
  }
}));

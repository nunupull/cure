/**
 * Single normalized Zustand v5 vault store with:
 * - O(1) incremental secondary indexes (no full-table Reselect recomputation)
 * - Per-desk incremental `rbush` SpatialIndex
 * - Transactional `UndoStack` for spatial & structural mutations
 * - HLC-stamped field-level outbox emission on every persisted mutation (sync-ready)
 *
 * Domain actions are sliced cleanly under `./vault/` (`<= 550L` each).
 */

import { create } from 'zustand';
import type {
  Annotation,
  AnnotationKind,
  Desk,
  EncryptionMode,
  FlowMode,
  FlowRole,
  Folio,
  HighlightColor,
  InkPoint,
  InkStroke,
  Leaf,
  LeafActor,
  LeafKind,
  LeafStatus,
  LeafTint,
  NormalizedRect,
  Placement,
  Rect,
  SeedData,
  Source,
  SourceKind,
  Thread,
  ThreadKind,
  VaultMeta,
  Viewport
} from '@cure/core';
import { createDeskActions } from './vault/deskActions';
import { createFolioThreadInkActions } from './vault/folioThreadInkActions';
import { createImportExportActions } from './vault/importExportActions';
import { createLeafActions } from './vault/leafActions';
import { createReadingSourceActions } from './vault/readingSourceActions';
import {
  effectiveFolioHeight,
  effectivePlacementHeight,
  getDeskSpatialIndex,
  undoStack
} from './vault/vaultRuntime';

export { effectiveFolioHeight, effectivePlacementHeight, getDeskSpatialIndex, undoStack };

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

  // Bootstrap, navigation, bundle import & sync meta
  bootstrap: (opts?: { fullReset?: boolean }) => Promise<void>;
  ensureDeskLoaded: (deskId: string) => Promise<void>;
  ensureAllLeavesLoaded: () => Promise<void>;
  jumpToLeafLocation: (leafId: string) => Promise<boolean>;
  jumpToWikiLink: (
    rawTarget: string,
    opts?: { currentLeafId?: string | null; createIfMissing?: boolean }
  ) => Promise<boolean>;
  createBenchmarkDesk: (count?: number) => { desk: Desk; buildMs: number };
  discardEphemeralDesk: (deskId: string) => void;
  refreshOutboxCount: () => Promise<void>;
  importDeskBundle: (bundle: SeedData) => Desk;
  updateSyncSettings: (patch: {
    serverUrl?: string | null;
    syncEnabled?: boolean;
    encryptionMode?: EncryptionMode;
  }) => Promise<void>;

  // Desk & Placement actions
  createDesk: (title?: string) => Desk;
  renameDesk: (deskId: string, title: string) => void;
  setDeskFlowMode: (deskId: string, mode: FlowMode, resnapSpatial?: boolean) => void;
  saveDeskViewport: (deskId: string, viewport: Viewport) => void;
  deleteDesk: (deskId: string) => void;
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
  duplicatePlacementsOnDesk: (params: {
    targetDeskId: string;
    placementIds: string[];
    mode: 'clone' | 'reference';
    anchorWorld?: { x: number; y: number } | null;
    offset?: { dx: number; dy: number };
  }) => Promise<Placement[]>;

  // Leaf, Widget & Asset actions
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
  createInteractiveLeaf: (
    deskId: string,
    opts?: {
      x?: number;
      y?: number;
      templateId?: string;
      title?: string;
      code?: string;
      data?: Record<string, unknown>;
      createdBy?: LeafActor;
    }
  ) => { leaf: Leaf; placement: Placement };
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
  deleteLeafCompletely: (leafId: string) => (() => void) | null;

  // Folio, Thread, Mindmap & Ink actions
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
  updateThread: (
    id: string,
    patch: Partial<Thread>,
    opts?: { recordUndo?: boolean; label?: string }
  ) => void;
  removeThread: (id: string) => void;
  applyMindmapReparent: (
    deskId: string,
    dragNodeId: string,
    targetNodeId: string
  ) => { ok: boolean; reason?: string };
  addInkStroke: (
    deskId: string,
    params: { points: InkPoint[]; color: string; size: number; opacity?: number }
  ) => InkStroke;
  removeInkStroke: (id: string) => void;
  clearDeskInk: (deskId: string) => void;

  // Literature Sources & Annotations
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
    flowRole?: FlowRole,
    opts?: { imageBlobId?: string }
  ) => { leaf: Leaf; placement: Placement } | null;
}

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
  ...createImportExportActions(set, get),
  ...createDeskActions(set, get),
  ...createLeafActions(set, get),
  ...createFolioThreadInkActions(set, get),
  ...createReadingSourceActions(set, get)
}));

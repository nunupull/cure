/**
 * Shared runtime state, incremental index helpers, HLC field-op builders,
 * and SQLite persistence bridge for modular `vaultStore` slices.
 */

import {
  CURE_CONSTANTS,
  HlcClock,
  SpatialIndex,
  UndoStack,
  type EntityType,
  type Folio,
  type Placement,
  type Rect
} from '@cure/core';
import type { StoreApi } from 'zustand';
import type { DeskBundleSlice, FieldMutation, UpsertEntityPayload } from '../../../../shared/ipc';
import { desktopApi } from '../api';
import type { VaultState } from '../vaultStore';

export type VaultSet = StoreApi<VaultState>['setState'];
export type VaultGet = StoreApi<VaultState>['getState'];

export const undoStack = new UndoStack(CURE_CONSTANTS.UNDO_LIMIT);

export const vaultRuntime = {
  clock: new HlcClock('local'),
  spatialByDesk: new Map<string, SpatialIndex>(),
  loadedDeskIds: new Set<string>(),
  loadingDeskPromises: new Map<string, Promise<void>>(),
  ephemeralDeskIds: new Set<string>(),
  compactingLeafIds: new Set<string>(),
  allLeavesLoaded: false,
  allLeavesPromise: null as Promise<void> | null,
  bootstrapGen: 0,
  pendingFullReset: false,
  viewportTimer: null as number | null
};

export function getDeskSpatialIndex(deskId: string): SpatialIndex {
  let idx = vaultRuntime.spatialByDesk.get(deskId);
  if (!idx) {
    idx = new SpatialIndex();
    vaultRuntime.spatialByDesk.set(deskId, idx);
  }
  return idx;
}

export function effectivePlacementHeight(p: Placement): number {
  if (p.isFolded) return CURE_CONSTANTS.LEAF_FOLDED_HEIGHT;
  return p.height > 0 ? p.height : 180;
}

export function effectiveFolioHeight(f: Folio): number {
  return f.isCollapsed ? CURE_CONSTANTS.FOLIO_HEADER_HEIGHT : f.height;
}

export function makeId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function makeFieldOps(
  entityType: EntityType,
  entityId: string,
  fields: Record<string, unknown>
): FieldMutation[] {
  const ops: FieldMutation[] = [];
  for (const [field, value] of Object.entries(fields)) {
    ops.push({
      clientOpId: crypto.randomUUID(),
      hlc: vaultRuntime.clock.tick(),
      entityType,
      entityId,
      field,
      value
    });
  }
  return ops;
}

function isEphemeralEntity(e: UpsertEntityPayload): boolean {
  const eph = vaultRuntime.ephemeralDeskIds;
  if (eph.size === 0) return false;
  if (e.desk && eph.has(e.desk.id)) return true;
  if (e.folio && eph.has(e.folio.deskId)) return true;
  if (e.placement && eph.has(e.placement.deskId)) return true;
  if (e.thread && eph.has(e.thread.deskId)) return true;
  if (e.inkStroke && eph.has(e.inkStroke.deskId)) return true;
  if (e.leaf && e.leaf.id.startsWith('bench-leaf-')) return true;
  return false;
}

export function persist(entities: UpsertEntityPayload[], fieldOps: FieldMutation[] = []): void {
  const eph = vaultRuntime.ephemeralDeskIds;
  const safeEntities = eph.size > 0 ? entities.filter((e) => !isEphemeralEntity(e)) : entities;
  const safeOps =
    eph.size > 0
      ? fieldOps.filter((op) => !op.entityId.startsWith('bench-') && !eph.has(op.entityId))
      : fieldOps;
  if (safeEntities.length === 0 && safeOps.length === 0) return;
  void desktopApi.commitMutations({ entities: safeEntities, fieldOps: safeOps }).catch((err) => {
    console.error('[cure] persist failed:', err);
  });
}

export function addToIndexSet(map: Map<string, Set<string>>, key: string, value: string): void {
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

export function removeFromIndexSet(map: Map<string, Set<string>>, key: string, value: string): void {
  const prev = map.get(key);
  if (!prev || !prev.has(value)) return;
  const next = new Set(prev);
  next.delete(value);
  if (next.size === 0) map.delete(key);
  else map.set(key, next);
}

export type DeskSliceMaps = Pick<
  VaultState,
  | 'leaves'
  | 'folios'
  | 'folioIdsByDesk'
  | 'placements'
  | 'placementIdsByDesk'
  | 'placementIdsByLeaf'
  | 'threads'
  | 'threadIdsByDesk'
  | 'inkStrokes'
  | 'inkStrokeIdsByDesk'
>;

export function populateMapsFromDeskSlice(
  slice: DeskBundleSlice,
  target: DeskSliceMaps,
  overwriteLeaves: boolean
): Array<{ kind: 'folio' | 'placement'; id: string; rect: Rect }> {
  const spatialBatch: Array<{ kind: 'folio' | 'placement'; id: string; rect: Rect }> = [];
  for (const l of slice.leaves) {
    if (l.deletedAtHlc === null && (overwriteLeaves || !target.leaves.has(l.id))) {
      target.leaves.set(l.id, l);
    }
  }
  for (const f of slice.folios) {
    if (f.deletedAtHlc !== null) continue;
    target.folios.set(f.id, f);
    addToIndexSet(target.folioIdsByDesk, f.deskId, f.id);
    spatialBatch.push({
      kind: 'folio',
      id: f.id,
      rect: { x: f.x, y: f.y, width: f.width, height: effectiveFolioHeight(f) }
    });
  }
  for (const p of slice.placements) {
    if (p.deletedAtHlc !== null || !target.leaves.has(p.leafId)) continue;
    target.placements.set(p.id, p);
    addToIndexSet(target.placementIdsByDesk, p.deskId, p.id);
    addToIndexSet(target.placementIdsByLeaf, p.leafId, p.id);
    spatialBatch.push({
      kind: 'placement',
      id: p.id,
      rect: { x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) }
    });
  }
  for (const t of slice.threads) {
    if (t.deletedAtHlc !== null) continue;
    target.threads.set(t.id, t);
    addToIndexSet(target.threadIdsByDesk, t.deskId, t.id);
  }
  for (const k of slice.inkStrokes ?? []) {
    if (k.deletedAtHlc !== null) continue;
    target.inkStrokes.set(k.id, k);
    addToIndexSet(target.inkStrokeIdsByDesk, k.deskId, k.id);
  }
  return spatialBatch;
}

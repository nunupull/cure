/**
 * Desk CRUD (`createDesk`, `renameDesk`, `setDeskFlowMode`, `saveDeskViewport`, `deleteDesk`)
 * and core Placement spatial mutations (`updatePlacement`, `batchMoveObjects`, `removePlacements`).
 */

import {
  CURE_CONSTANTS,
  buildSubDeskPortalMarkdown,
  buildSubDeskPortalPlainText,
  extractSubDeskTargetId,
  parseLeafAssetData,
  projectDeskToManuscript,
  snapshotSpatialOrderKeys,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type Rect,
  type Thread
} from '@cure/core';
import type { FieldMutation, UpsertEntityPayload } from '../../../../shared/ipc';
import { useUiStore } from '../uiStore';
import type { VaultState } from '../vaultStore';
import { createPlacementCloneOrderActions } from './placementCloneOrderActions';
import {
  addToIndexSet,
  effectiveFolioHeight,
  effectivePlacementHeight,
  flushPendingMeasuredHeights,
  getDeskSpatialIndex,
  makeFieldOps,
  makeId,
  persist,
  removeFromIndexSet,
  undoStack,
  vaultRuntime,
  type VaultGet,
  type VaultSet
} from './vaultRuntime';

export function createDeskActions(
  set: VaultSet,
  get: VaultGet
): Pick<
  VaultState,
  | 'createDesk'
  | 'renameDesk'
  | 'setDeskFlowMode'
  | 'saveDeskViewport'
  | 'deleteDesk'
  | 'updatePlacement'
  | 'batchMoveObjects'
  | 'updatePlacementMeasuredHeight'
  | 'removePlacements'
  | 'reorderPlacementInManuscript'
  | 'splitPlacementAfter'
  | 'bringToFront'
  | 'sendToBack'
  | 'duplicatePlacementsOnDesk'
> {
  return {
    ...createPlacementCloneOrderActions(set, get),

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
      vaultRuntime.loadedDeskIds.add(desk.id);
      persist([{ desk }], makeFieldOps('desk', desk.id, desk as unknown as Record<string, unknown>));
      return desk;
    },

    renameDesk: (deskId, title) => {
      const prev = get().desks.get(deskId);
      if (!prev || prev.title === title) return;
      const now = Date.now();
      const next: Desk = { ...prev, title, updatedAt: now };
      const entities: UpsertEntityPayload[] = [{ desk: next }];
      const fieldOps: FieldMutation[] = [...makeFieldOps('desk', deskId, { title, updatedAt: now })];

      const syncedPortalLeaves: Leaf[] = [];
      for (const l of get().leaves.values()) {
        if (l.deletedAtHlc !== null || extractSubDeskTargetId(l) !== deskId) continue;
        if (l.title === title) continue;
        const caption = parseLeafAssetData(l.widgetData)?.caption ?? '';
        const nextMd = buildSubDeskPortalMarkdown(title, caption);
        const nextPlain = buildSubDeskPortalPlainText(title, caption);
        const updatedLeaf: Leaf = {
          ...l,
          title,
          contentMd: nextMd,
          plainText: nextPlain,
          updatedAt: now
        };
        syncedPortalLeaves.push(updatedLeaf);
        entities.push({ leaf: updatedLeaf });
        fieldOps.push(
          ...makeFieldOps('leaf', updatedLeaf.id, {
            title,
            contentMd: nextMd,
            plainText: nextPlain,
            updatedAt: now
          })
        );
      }

      set((s) => {
        const desks = new Map(s.desks);
        desks.set(deskId, next);
        if (syncedPortalLeaves.length === 0) return { desks };
        const leaves = new Map(s.leaves);
        for (const pl of syncedPortalLeaves) leaves.set(pl.id, pl);
        return { desks, leaves };
      });
      persist(entities, fieldOps);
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
        for (const { placementId, orderKey } of snapshotSpatialOrderKeys(spatialProj)) {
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
      prev.viewport = viewport;
      if (vaultRuntime.viewportTimer !== null) window.clearTimeout(vaultRuntime.viewportTimer);
      vaultRuntime.viewportTimer = window.setTimeout(() => {
        vaultRuntime.viewportTimer = null;
        const latest = get().desks.get(deskId);
        if (!latest || latest.deletedAtHlc !== null) return;
        persist([{ desk: { ...latest, viewport } }]);
      }, 600);
    },

    deleteDesk: (deskId) => {
      const s = get();
      const prev = s.desks.get(deskId);
      if (!prev || s.desks.size <= 1) return;

      const doDelete = (): void => {
        const curStore = get();
        const target = curStore.desks.get(deskId);
        if (!target || curStore.desks.size <= 1) return;
        const hlc = vaultRuntime.clock.tick();
        const deleted: Desk = { ...target, deletedAtHlc: hlc };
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
      };

      const doRestore = (): void => {
        const restored: Desk = { ...prev, deletedAtHlc: null, updatedAt: Date.now() };
        set((cur) => {
          const desks = new Map(cur.desks);
          desks.set(deskId, restored);
          return { desks };
        });
        persist(
          [{ desk: restored }],
          makeFieldOps('desk', deskId, { deletedAtHlc: null, updatedAt: restored.updatedAt })
        );
        useUiStore.getState().openDesk(deskId);
      };

      doDelete();
      undoStack.push({ undo: doRestore, redo: doDelete }, `删除白板「${prev.title}」`);
    },

    updatePlacement: (id, patch, opts) => {
      const prev = get().placements.get(id);
      if (!prev) return;
      const next: Placement = { ...prev, ...patch };
      const apply = (val: Placement, fields: Record<string, unknown>): void => {
        set((cur) => {
          const placements = new Map(cur.placements);
          placements.set(id, val);
          getDeskSpatialIndex(val.deskId).upsert('placement', id, {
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
        for (const k of Object.keys(patch) as Array<keyof Placement>) revert[k] = prev[k];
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
          const spatialByDeskBatch = new Map<
            string,
            Array<{ kind: 'placement' | 'folio'; id: string; rect: Rect }>
          >();
          const pushSpatial = (deskId: string, kind: 'placement' | 'folio', id: string, rect: Rect) => {
            const list = spatialByDeskBatch.get(deskId);
            if (list) list.push({ kind, id, rect });
            else spatialByDeskBatch.set(deskId, [{ kind, id, rect }]);
          };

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
            pushSpatial(next.deskId, 'placement', next.id, {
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
            pushSpatial(next.deskId, 'folio', next.id, {
              x: next.x,
              y: next.y,
              width: next.width,
              height: effectiveFolioHeight(next)
            });
            entities.push({ folio: next });
            ops.push(...makeFieldOps('folio', next.id, { x: next.x, y: next.y }));
          }
          for (const [deskId, batch] of spatialByDeskBatch) {
            getDeskSpatialIndex(deskId).upsertMany(batch);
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
      if (Math.abs(prev.height - clamped) < 3 && !vaultRuntime.pendingMeasuredHeights.has(id)) {
        return;
      }
      vaultRuntime.pendingMeasuredHeights.set(id, rawHeight);
      if (typeof requestAnimationFrame === 'function') {
        if (vaultRuntime.measuredHeightsRafId === null) {
          vaultRuntime.measuredHeightsRafId = requestAnimationFrame(() => {
            flushPendingMeasuredHeights(set, get);
          });
        }
      } else {
        flushPendingMeasuredHeights(set, get);
      }
    },

    removePlacements: (ids, opts) => {
      if (ids.length === 0) return;
      const s = get();
      const removed = ids
        .map((id) => s.placements.get(id))
        .filter((x): x is Placement => Boolean(x));
      if (removed.length === 0) return;
      const idSet = new Set(removed.map((r) => r.id));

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
        const hlc = vaultRuntime.clock.tick();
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
            getDeskSpatialIndex(p.deskId).remove('placement', p.id);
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
            getDeskSpatialIndex(p.deskId).upsert('placement', p.id, {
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
    }
  };
}

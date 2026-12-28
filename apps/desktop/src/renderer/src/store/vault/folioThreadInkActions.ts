/**
 * Folio section groups, Spine/Reference Threads, Freehand Ink strokes,
 * and transactional bidirectional Mindmap drag-reparenting.
 */

import {
  CURE_CONSTANTS,
  generateKeyBetween,
  reparentMindmapNode,
  unionRects,
  type Folio,
  type InkStroke,
  type Placement,
  type Rect,
  type Thread
} from '@cure/core';
import type { FieldMutation, UpsertEntityPayload } from '../../../../shared/ipc';
import type { VaultState } from '../vaultStore';
import {
  addToIndexSet,
  effectiveFolioHeight,
  effectivePlacementHeight,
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

export function createFolioThreadInkActions(
  set: VaultSet,
  get: VaultGet
): Pick<
  VaultState,
  | 'createFolio'
  | 'wrapPlacementsInFolio'
  | 'updateFolio'
  | 'fitFolioToChildren'
  | 'removeFolios'
  | 'createThread'
  | 'updateThread'
  | 'removeThread'
  | 'applyMindmapReparent'
  | 'addInkStroke'
  | 'removeInkStroke'
  | 'clearDeskInk'
> {
  return {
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
          getDeskSpatialIndex(deskId).upsert('folio', folio.id, {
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
      const prevFolioByPlacement = new Map<string, string | null>(
        list.map((p) => [p.id, p.folioId])
      );
      const bounds = unionRects(
        list.map((p) => ({ x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) }))
      )!;
      const pad = CURE_CONSTANTS.FOLIO_FIT_PADDING;

      return undoStack.record('组合为新分组', (add) => {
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

        const applyMemberFolios = (resolveFolioId: (pid: string) => string | null): void => {
          const entities: UpsertEntityPayload[] = [];
          const ops: FieldMutation[] = [];
          set((cur) => {
            const placements = new Map(cur.placements);
            for (const p of list) {
              const curP = placements.get(p.id);
              if (!curP) continue;
              const nextFolioId = resolveFolioId(p.id);
              const np = { ...curP, folioId: nextFolioId };
              placements.set(p.id, np);
              entities.push({ placement: np });
              ops.push(...makeFieldOps('placement', p.id, { folioId: nextFolioId }));
            }
            return { placements };
          });
          if (entities.length > 0) persist(entities, ops);
        };

        applyMemberFolios(() => folio.id);
        add({
          undo: () => applyMemberFolios((pid) => prevFolioByPlacement.get(pid) ?? null),
          redo: () => applyMemberFolios(() => folio.id)
        });
        return folio;
      });
    },

    updateFolio: (id, patch, opts) => {
      const prev = get().folios.get(id);
      if (!prev) return;
      const next: Folio = { ...prev, ...patch };
      const apply = (val: Folio, fields: Record<string, unknown>): void => {
        set((cur) => {
          const folios = new Map(cur.folios);
          folios.set(id, val);
          getDeskSpatialIndex(val.deskId).upsert('folio', id, {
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
      const detachedPlacements = [...s.placements.values()].filter(
        (p) => p.folioId !== null && idSet.has(p.folioId)
      );

      const doRemove = (): void => {
        const hlc = vaultRuntime.clock.tick();
        const entities: UpsertEntityPayload[] = [];
        const ops: FieldMutation[] = [];
        set((cur) => {
          const folios = new Map(cur.folios);
          const folioIdsByDesk = new Map(cur.folioIdsByDesk);
          const placements = new Map(cur.placements);
          for (const f of removed) {
            folios.delete(f.id);
            removeFromIndexSet(folioIdsByDesk, f.deskId, f.id);
            getDeskSpatialIndex(f.deskId).remove('folio', f.id);
            entities.push({ folio: { ...f, deletedAtHlc: hlc } });
            ops.push(...makeFieldOps('folio', f.id, { deletedAtHlc: hlc }));
          }
          for (const dp of detachedPlacements) {
            const p = placements.get(dp.id);
            if (p && p.folioId && idSet.has(p.folioId)) {
              const np = { ...p, folioId: null };
              placements.set(p.id, np);
              entities.push({ placement: np });
              ops.push(...makeFieldOps('placement', p.id, { folioId: null }));
            }
          }
          return { folios, folioIdsByDesk, placements };
        });
        persist(entities, ops);
      };

      const doRestore = (): void => {
        const entities: UpsertEntityPayload[] = [];
        const ops: FieldMutation[] = [];
        set((cur) => {
          const folios = new Map(cur.folios);
          const folioIdsByDesk = new Map(cur.folioIdsByDesk);
          const placements = new Map(cur.placements);
          for (const f of removed) {
            const restored = { ...f, deletedAtHlc: null };
            folios.set(f.id, restored);
            addToIndexSet(folioIdsByDesk, f.deskId, f.id);
            getDeskSpatialIndex(f.deskId).upsert('folio', f.id, {
              x: f.x,
              y: f.y,
              width: f.width,
              height: effectiveFolioHeight(f)
            });
            entities.push({ folio: restored });
            ops.push(...makeFieldOps('folio', f.id, { deletedAtHlc: null }));
          }
          for (const dp of detachedPlacements) {
            const curP = placements.get(dp.id);
            if (curP) {
              const np = { ...curP, folioId: dp.folioId };
              placements.set(dp.id, np);
              entities.push({ placement: np });
              ops.push(...makeFieldOps('placement', dp.id, { folioId: dp.folioId }));
            }
          }
          return { folios, folioIdsByDesk, placements };
        });
        persist(entities, ops);
      };

      doRemove();
      undoStack.push({ undo: doRestore, redo: doRemove }, '移除分组');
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

    updateThread: (id, patch, opts) => {
      const prev = get().threads.get(id);
      if (!prev) return;
      const next: Thread = { ...prev, ...patch };
      const apply = (val: Thread, fields: Record<string, unknown>): void => {
        set((cur) => {
          const threads = new Map(cur.threads);
          threads.set(id, val);
          return { threads };
        });
        persist([{ thread: val }], makeFieldOps('thread', id, fields));
      };
      apply(next, patch as Record<string, unknown>);
      const shouldRecordUndo =
        opts?.recordUndo ??
        (patch.kind !== undefined || patch.routeStyle !== undefined || patch.label !== undefined);
      if (shouldRecordUndo) {
        const revert: Record<string, unknown> = {};
        for (const k of Object.keys(patch) as Array<keyof Thread>) revert[k] = prev[k];
        undoStack.push(
          {
            undo: () => apply(prev, revert),
            redo: () => apply(next, patch as Record<string, unknown>)
          },
          opts?.label ?? '修改连线'
        );
      }
    },

    removeThread: (id) => {
      const prev = get().threads.get(id);
      if (!prev) return;
      const doRemove = (): void => {
        const hlc = vaultRuntime.clock.tick();
        set((cur) => {
          const threads = new Map(cur.threads);
          const threadIdsByDesk = new Map(cur.threadIdsByDesk);
          threads.delete(id);
          removeFromIndexSet(threadIdsByDesk, prev.deskId, id);
          return { threads, threadIdsByDesk };
        });
        persist(
          [{ thread: { ...prev, deletedAtHlc: hlc } }],
          makeFieldOps('thread', id, { deletedAtHlc: hlc })
        );
      };
      const doRestore = (): void => {
        const restored: Thread = { ...prev, deletedAtHlc: null };
        set((cur) => {
          const threads = new Map(cur.threads);
          const threadIdsByDesk = new Map(cur.threadIdsByDesk);
          threads.set(id, restored);
          addToIndexSet(threadIdsByDesk, prev.deskId, id);
          return { threads, threadIdsByDesk };
        });
        persist([{ thread: restored }], makeFieldOps('thread', id, { deletedAtHlc: null }));
      };
      doRemove();
      undoStack.push({ undo: doRestore, redo: doRemove }, '删除连线');
    },

    applyMindmapReparent: (deskId, dragNodeId, targetNodeId) => {
      const s = get();
      const deskFolios = [...(s.folioIdsByDesk.get(deskId) ?? [])]
        .map((id) => s.folios.get(id))
        .filter((f): f is Folio => Boolean(f));
      const deskPlacements = [...(s.placementIdsByDesk.get(deskId) ?? [])]
        .map((id) => s.placements.get(id))
        .filter((p): p is Placement => Boolean(p));
      const deskThreads = [...(s.threadIdsByDesk.get(deskId) ?? [])]
        .map((id) => s.threads.get(id))
        .filter((t): t is Thread => Boolean(t));

      const plan = reparentMindmapNode({
        deskId,
        dragNodeId,
        targetNodeId,
        folios: deskFolios,
        placements: deskPlacements,
        threads: deskThreads
      });
      if (!plan.ok) {
        return { ok: false, reason: plan.reason };
      }

      const beforeFolio = plan.folioPatch ? s.folios.get(plan.folioPatch.id) ?? null : null;
      const beforePlacements = plan.placementPatches
        .map((pp) => s.placements.get(pp.id))
        .filter((p): p is Placement => Boolean(p));
      const removedThreads = plan.removeThreadIds
        .map((tid) => s.threads.get(tid))
        .filter((t): t is Thread => Boolean(t));
      const newSpineThread: Thread | null = plan.createSpine
        ? {
            id: makeId('thread'),
            deskId,
            kind: 'spine',
            fromType: 'placement',
            fromId: plan.createSpine.fromId,
            fromSide: 'auto',
            toType: 'placement',
            toId: plan.createSpine.toId,
            toSide: 'auto',
            routeStyle: 'curve',
            label: '',
            tint: 'default',
            controlPoints: [],
            deletedAtHlc: null
          }
        : null;

      const doApply = (): void => {
        const hlc = vaultRuntime.clock.tick();
        const entities: UpsertEntityPayload[] = [];
        const ops: FieldMutation[] = [];
        set((cur) => {
          const folios = new Map(cur.folios);
          const placements = new Map(cur.placements);
          const threads = new Map(cur.threads);
          const threadIdsByDesk = new Map(cur.threadIdsByDesk);
          const spatialBatch: Array<{ kind: 'placement'; id: string; rect: Rect }> = [];

          if (plan.folioPatch && beforeFolio) {
            const nf: Folio = { ...beforeFolio, parentFolioId: plan.folioPatch.parentFolioId };
            folios.set(nf.id, nf);
            entities.push({ folio: nf });
            ops.push(...makeFieldOps('folio', nf.id, { parentFolioId: nf.parentFolioId }));
          }
          for (const pp of plan.placementPatches) {
            const oldP = placements.get(pp.id);
            if (!oldP) continue;
            const np: Placement = {
              ...oldP,
              folioId: pp.folioId,
              ...(pp.x !== undefined ? { x: pp.x } : {}),
              ...(pp.y !== undefined ? { y: pp.y } : {})
            };
            placements.set(np.id, np);
            spatialBatch.push({
              kind: 'placement',
              id: np.id,
              rect: { x: np.x, y: np.y, width: np.width, height: effectivePlacementHeight(np) }
            });
            entities.push({ placement: np });
            ops.push(
              ...makeFieldOps('placement', np.id, {
                folioId: np.folioId,
                ...(pp.x !== undefined ? { x: np.x } : {}),
                ...(pp.y !== undefined ? { y: np.y } : {})
              })
            );
          }
          for (const rt of removedThreads) {
            threads.delete(rt.id);
            removeFromIndexSet(threadIdsByDesk, deskId, rt.id);
            entities.push({ thread: { ...rt, deletedAtHlc: hlc } });
            ops.push(...makeFieldOps('thread', rt.id, { deletedAtHlc: hlc }));
          }
          if (newSpineThread) {
            threads.set(newSpineThread.id, newSpineThread);
            addToIndexSet(threadIdsByDesk, deskId, newSpineThread.id);
            entities.push({ thread: newSpineThread });
            ops.push(
              ...makeFieldOps(
                'thread',
                newSpineThread.id,
                newSpineThread as unknown as Record<string, unknown>
              )
            );
          }
          if (spatialBatch.length > 0) {
            getDeskSpatialIndex(deskId).upsertMany(spatialBatch);
          }
          return { folios, placements, threads, threadIdsByDesk };
        });
        persist(entities, ops);
      };

      const doUndo = (): void => {
        const hlc = vaultRuntime.clock.tick();
        const entities: UpsertEntityPayload[] = [];
        const ops: FieldMutation[] = [];
        set((cur) => {
          const folios = new Map(cur.folios);
          const placements = new Map(cur.placements);
          const threads = new Map(cur.threads);
          const threadIdsByDesk = new Map(cur.threadIdsByDesk);
          const spatialBatch: Array<{ kind: 'placement'; id: string; rect: Rect }> = [];

          if (beforeFolio) {
            folios.set(beforeFolio.id, beforeFolio);
            entities.push({ folio: beforeFolio });
            ops.push(...makeFieldOps('folio', beforeFolio.id, { parentFolioId: beforeFolio.parentFolioId }));
          }
          for (const bp of beforePlacements) {
            placements.set(bp.id, bp);
            spatialBatch.push({
              kind: 'placement',
              id: bp.id,
              rect: { x: bp.x, y: bp.y, width: bp.width, height: effectivePlacementHeight(bp) }
            });
            entities.push({ placement: bp });
            ops.push(...makeFieldOps('placement', bp.id, { folioId: bp.folioId, x: bp.x, y: bp.y }));
          }
          if (newSpineThread) {
            threads.delete(newSpineThread.id);
            removeFromIndexSet(threadIdsByDesk, deskId, newSpineThread.id);
            entities.push({ thread: { ...newSpineThread, deletedAtHlc: hlc } });
            ops.push(...makeFieldOps('thread', newSpineThread.id, { deletedAtHlc: hlc }));
          }
          for (const rt of removedThreads) {
            const restored = { ...rt, deletedAtHlc: null };
            threads.set(rt.id, restored);
            addToIndexSet(threadIdsByDesk, deskId, rt.id);
            entities.push({ thread: restored });
            ops.push(...makeFieldOps('thread', rt.id, { deletedAtHlc: null }));
          }
          if (spatialBatch.length > 0) {
            getDeskSpatialIndex(deskId).upsertMany(spatialBatch);
          }
          return { folios, placements, threads, threadIdsByDesk };
        });
        persist(entities, ops);
      };

      doApply();
      undoStack.push({ undo: doUndo, redo: doApply }, '调整脑图层级');
      return { ok: true };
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
        persist(
          [{ inkStroke: stroke }],
          makeFieldOps('ink_stroke', stroke.id, stroke as unknown as Record<string, unknown>)
        );
      };
      insert();
      undoStack.push({ undo: () => get().removeInkStroke(stroke.id), redo: insert }, '手绘笔迹');
      return stroke;
    },

    removeInkStroke: (id) => {
      const prev = get().inkStrokes.get(id);
      if (!prev) return;
      const doRemove = (): void => {
        const hlc = vaultRuntime.clock.tick();
        set((cur) => {
          const inkStrokes = new Map(cur.inkStrokes);
          const inkStrokeIdsByDesk = new Map(cur.inkStrokeIdsByDesk);
          inkStrokes.delete(id);
          removeFromIndexSet(inkStrokeIdsByDesk, prev.deskId, id);
          return { inkStrokes, inkStrokeIdsByDesk };
        });
        persist(
          [{ inkStroke: { ...prev, deletedAtHlc: hlc } }],
          makeFieldOps('ink_stroke', id, { deletedAtHlc: hlc })
        );
      };
      const doRestore = (): void => {
        const restored: InkStroke = { ...prev, deletedAtHlc: null };
        set((cur) => {
          const inkStrokes = new Map(cur.inkStrokes);
          const inkStrokeIdsByDesk = new Map(cur.inkStrokeIdsByDesk);
          inkStrokes.set(id, restored);
          addToIndexSet(inkStrokeIdsByDesk, prev.deskId, id);
          return { inkStrokes, inkStrokeIdsByDesk };
        });
        persist([{ inkStroke: restored }], makeFieldOps('ink_stroke', id, { deletedAtHlc: null }));
      };
      undoStack.record('擦除笔迹', (add) => {
        doRemove();
        add({ undo: doRestore, redo: doRemove });
      });
    },

    clearDeskInk: (deskId) => {
      const ids = [...(get().inkStrokeIdsByDesk.get(deskId) ?? [])];
      if (ids.length === 0) return;
      undoStack.record('清空手绘笔迹', () => {
        for (const id of ids) get().removeInkStroke(id);
      });
    }
  };
}

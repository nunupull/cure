/**
 * Atomic Leaf (card) CRUD, multi-board placement (`1 Leaf -> N Placements`),
 * Yjs CRDT content cache + idle log compaction, Daybook card resolution,
 * Interactive Widget cards, and Asset metadata updates.
 */

import {
  CURE_CONSTANTS,
  WIDGET_TEMPLATES,
  extractTitleFromMarkdown,
  generateKeyBetween,
  markdownToPlainText,
  normalizeTag,
  rectContains,
  type Folio,
  type Leaf,
  type Placement,
  type Rect
} from '@cure/core';
import type { FieldMutation, UpsertEntityPayload } from '../../../../shared/ipc';
import { desktopApi } from '../api';
import { cameraStore } from '../dragStore';
import { useUiStore } from '../uiStore';
import { ydocHub } from '../ydocHub';
import type { VaultState } from '../vaultStore';
import {
  addToIndexSet,
  effectivePlacementHeight,
  getDeskSpatialIndex,
  makeFieldOps,
  makeId,
  persist,
  undoStack,
  vaultRuntime,
  type VaultGet,
  type VaultSet
} from './vaultRuntime';

export function createLeafActions(
  set: VaultSet,
  get: VaultGet
): Pick<
  VaultState,
  | 'createLeafOnDesk'
  | 'createStandaloneLeaf'
  | 'updateLeafMeta'
  | 'getOrCreateDaybookLeaf'
  | 'placeExistingLeafOnDesk'
  | 'updateLeafContentCache'
  | 'deleteLeafCompletely'
  | 'createInteractiveLeaf'
  | 'updateWidgetLeaf'
  | 'updateAssetLeaf'
> {
  return {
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
      const winW = typeof window !== 'undefined' ? window.innerWidth : 1280;
      const winH = typeof window !== 'undefined' ? window.innerHeight : 800;
      const defaultX = Math.round((winW / 2 - cam.x) / cam.zoom - CURE_CONSTANTS.LEAF_DEFAULT_WIDTH / 2);
      const defaultY = Math.round((winH / 2 - cam.y) / cam.zoom - 90);
      const width = opts.width ?? CURE_CONSTANTS.LEAF_DEFAULT_WIDTH;
      const x = Math.round(opts.x ?? defaultX);
      const y = Math.round(opts.y ?? defaultY);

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
          getDeskSpatialIndex(deskId).upsert('placement', placement.id, {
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
      const rx = Math.round(x);
      const ry = Math.round(y);
      const pRect: Rect = { x: rx, y: ry, width: CURE_CONSTANTS.LEAF_DEFAULT_WIDTH, height: 140 };
      const deskFolios = [...(s.folioIdsByDesk.get(deskId) ?? [])]
        .map((id) => s.folios.get(id))
        .filter((f): f is Folio => f !== undefined && !f.isCollapsed);
      const enclosing = deskFolios
        .filter((f) => rectContains({ x: f.x, y: f.y, width: f.width, height: f.height }, pRect))
        .sort((a, b) => a.width * a.height - b.width * b.height)[0];

      const placement: Placement = {
        id: makeId('place'),
        deskId,
        leafId,
        folioId: enclosing?.id ?? null,
        x: rx,
        y: ry,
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
          getDeskSpatialIndex(deskId).upsert('placement', placement.id, {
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
            hlc: vaultRuntime.clock.tick(),
            updateBase64: yjsUpdateBase64,
            title,
            plainText,
            contentMd,
            updatedAt
          })
          .then((stats) => {
            set((cur) => ({ outboxCount: cur.outboxCount + 1 }));
            if (
              stats &&
              stats.rowCount >= 24 &&
              stats.maxRowId > 0 &&
              !vaultRuntime.compactingLeafIds.has(leafId)
            ) {
              vaultRuntime.compactingLeafIds.add(leafId);
              const runCompact = (): void => {
                const merged = ydocHub.encodeLoadedStateIfPresent(leafId);
                if (!merged) {
                  vaultRuntime.compactingLeafIds.delete(leafId);
                  return;
                }
                void desktopApi
                  .compactYjsUpdates({ leafId, mergedBase64: merged, maxRowId: stats.maxRowId })
                  .catch((err) => console.warn('[cure] yjs compact failed:', err))
                  .finally(() => vaultRuntime.compactingLeafIds.delete(leafId));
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
      if (!leaf) return null;
      const placeIds = [...(s.placementIdsByLeaf.get(leafId) ?? [])];
      const savedPlacements = placeIds
        .map((pid) => s.placements.get(pid))
        .filter((p): p is Placement => Boolean(p));
      const pSet = new Set(savedPlacements.map((p) => p.id));
      const savedThreads = [...s.threads.values()].filter(
        (t) =>
          (t.fromType === 'placement' && pSet.has(t.fromId)) ||
          (t.toType === 'placement' && pSet.has(t.toId))
      );

      const doDelete = (): void => {
        const hlc = vaultRuntime.clock.tick();
        if (placeIds.length > 0) get().removePlacements(placeIds, { recordUndo: false });
        const deleted: Leaf = { ...leaf, deletedAtHlc: hlc };
        set((cur) => {
          const leaves = new Map(cur.leaves);
          leaves.delete(leafId);
          return { leaves };
        });
        ydocHub.destroyLeaf(leafId);
        persist([{ leaf: deleted }], makeFieldOps('leaf', leafId, { deletedAtHlc: hlc }));
      };

      const doRestore = (): void => {
        const restoredLeaf: Leaf = { ...leaf, deletedAtHlc: null, updatedAt: Date.now() };
        const entities: UpsertEntityPayload[] = [{ leaf: restoredLeaf }];
        const ops: FieldMutation[] = makeFieldOps('leaf', leafId, {
          deletedAtHlc: null,
          updatedAt: restoredLeaf.updatedAt
        });
        set((cur) => {
          const leaves = new Map(cur.leaves);
          const placements = new Map(cur.placements);
          const placementIdsByDesk = new Map(cur.placementIdsByDesk);
          const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
          const threads = new Map(cur.threads);
          const threadIdsByDesk = new Map(cur.threadIdsByDesk);

          leaves.set(leafId, restoredLeaf);
          for (const p of savedPlacements) {
            const rp = { ...p, deletedAtHlc: null };
            placements.set(p.id, rp);
            addToIndexSet(placementIdsByDesk, p.deskId, p.id);
            addToIndexSet(placementIdsByLeaf, leafId, p.id);
            getDeskSpatialIndex(p.deskId).upsert('placement', p.id, {
              x: p.x,
              y: p.y,
              width: p.width,
              height: effectivePlacementHeight(p)
            });
            entities.push({ placement: rp });
            ops.push(...makeFieldOps('placement', p.id, { deletedAtHlc: null }));
          }
          for (const t of savedThreads) {
            const rt = { ...t, deletedAtHlc: null };
            threads.set(t.id, rt);
            addToIndexSet(threadIdsByDesk, t.deskId, t.id);
            entities.push({ thread: rt });
            ops.push(...makeFieldOps('thread', t.id, { deletedAtHlc: null }));
          }
          return {
            leaves,
            placements,
            placementIdsByDesk,
            placementIdsByLeaf,
            threads,
            threadIdsByDesk
          };
        });
        persist(entities, ops);
      };

      doDelete();
      undoStack.push({ undo: doRestore, redo: doDelete }, `彻底删除卡片「${leaf.title || '未命名卡片'}」`);
      return doRestore;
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
    }
  };
}

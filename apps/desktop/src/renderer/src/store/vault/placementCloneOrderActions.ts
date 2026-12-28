/**
 * Manuscript placement ordering/splitting, Z-order stacking, and transactional
 * multi-card duplication & synced reference cloning (`Ctrl+C/V/D`, `Ctrl+Shift+V`, `Alt+Drag`).
 */

import { toast } from 'sonner';
import {
  canEmbedSubDesk,
  extractSubDeskTargetId,
  extractTitleFromMarkdown,
  generateKeyBetween,
  markdownToPlainText,
  rectContains,
  unionRects,
  type Folio,
  type Leaf,
  type Placement,
  type Rect,
  type Thread
} from '@cure/core';
import type { FieldMutation, UpsertEntityPayload } from '../../../../shared/ipc';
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
  type VaultGet,
  type VaultSet
} from './vaultRuntime';

export function createPlacementCloneOrderActions(
  set: VaultSet,
  get: VaultGet
): Pick<
  VaultState,
  | 'reorderPlacementInManuscript'
  | 'splitPlacementAfter'
  | 'bringToFront'
  | 'sendToBack'
  | 'duplicatePlacementsOnDesk'
> {
  return {
    reorderPlacementInManuscript: (deskId, placementId, targetIndex) => {
      const s = get();
      const desk = s.desks.get(deskId);
      if (!desk) return;
      if (desk.flowMode !== 'curated') get().setDeskFlowMode(deskId, 'curated', true);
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
      const neighborFolio = without[Math.min(clampedIdx, without.length - 1)]?.folioId ?? null;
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

      if (desk.flowMode !== 'curated') get().setDeskFlowMode(desk.id, 'curated', true);
      const fresh = get();
      const curP = fresh.placements.get(placementId)!;
      const body = [...(fresh.placementIdsByDesk.get(desk.id) ?? [])]
        .map((id) => fresh.placements.get(id))
        .filter((x): x is Placement => x !== undefined && x.flowRole === 'body')
        .sort((a, b) => (a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0));
      const idx = body.findIndex((x) => x.id === placementId);
      const nextKey = idx >= 0 && idx + 1 < body.length ? body[idx + 1]!.orderKey : null;
      const insertedKey = generateKeyBetween(curP.orderKey, nextKey);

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

    duplicatePlacementsOnDesk: async ({ targetDeskId, placementIds, mode, anchorWorld, offset }) => {
      const s0 = get();
      if (!s0.desks.has(targetDeskId) || placementIds.length === 0) return [];
      const srcPlacements = placementIds
        .map((id) => s0.placements.get(id))
        .filter((p): p is Placement => p !== undefined && p.deletedAtHlc === null);
      if (srcPlacements.length === 0) return [];

      const hasPortal = srcPlacements.some(
        (p) => extractSubDeskTargetId(s0.leaves.get(p.leafId)) !== null
      );
      if (hasPortal) {
        await Promise.all(
          [...s0.desks.values()]
            .filter((d) => d.deletedAtHlc === null && !d.id.startsWith('bench-desk-'))
            .map((d) => get().ensureDeskLoaded(d.id))
        );
      }

      const s = get();
      const srcBounds = unionRects(
        srcPlacements.map((p) => ({
          x: p.x,
          y: p.y,
          width: p.width,
          height: effectivePlacementHeight(p)
        }))
      )!;
      const shiftX = offset
        ? Math.round(offset.dx)
        : anchorWorld
          ? Math.round(anchorWorld.x - (srcBounds.x + srcBounds.width / 2))
          : 28;
      const shiftY = offset
        ? Math.round(offset.dy)
        : anchorWorld
          ? Math.round(anchorWorld.y - (srcBounds.y + srcBounds.height / 2))
          : 28;

      const existingTarget = [...(s.placementIdsByDesk.get(targetDeskId) ?? [])]
        .map((id) => s.placements.get(id))
        .filter((p): p is Placement => Boolean(p));
      let maxZ = existingTarget.reduce((m, p) => Math.max(m, p.zIndex), 10);
      let cursorOrder = existingTarget.reduce<string | null>(
        (m, p) => (m === null || p.orderKey > m ? p.orderKey : m),
        null
      );
      const targetFolios = [...(s.folioIdsByDesk.get(targetDeskId) ?? [])]
        .map((id) => s.folios.get(id))
        .filter((f): f is Folio => f !== undefined && !f.isCollapsed)
        .sort((a, b) => a.width * a.height - b.width * b.height);

      const now = Date.now();
      const createdLeaves: Leaf[] = [];
      const createdPlacements: Placement[] = [];
      const oldToNewPlacementId = new Map<string, string>();
      let cycleBlocked = false;

      for (const srcP of srcPlacements) {
        const srcLeaf = s.leaves.get(srcP.leafId);
        if (!srcLeaf || srcLeaf.deletedAtHlc !== null) continue;
        const portalTargetId = extractSubDeskTargetId(srcLeaf);
        if (portalTargetId) {
          const check = canEmbedSubDesk({
            hostDeskId: targetDeskId,
            targetDeskId: portalTargetId,
            desks: s.desks.values(),
            placements: s.placements.values(),
            leavesById: s.leaves
          });
          if (!check.ok) {
            cycleBlocked = true;
            continue;
          }
        }

        let targetLeafId = srcLeaf.id;
        if (mode === 'clone' && !portalTargetId) {
          const clonedLeaf: Leaf = {
            ...srcLeaf,
            id: makeId('leaf'),
            tags: [...srcLeaf.tags],
            widgetData: JSON.parse(JSON.stringify(srcLeaf.widgetData ?? {})) as Record<string, unknown>,
            sourceAnnotationId: null,
            daybookDate: null,
            createdAt: now,
            updatedAt: now,
            deletedAtHlc: null
          };
          createdLeaves.push(clonedLeaf);
          targetLeafId = clonedLeaf.id;
        }

        const nx = Math.round(srcP.x + shiftX);
        const ny = Math.round(srcP.y + shiftY);
        const pRect: Rect = { x: nx, y: ny, width: srcP.width, height: effectivePlacementHeight(srcP) };
        const enclosing = targetFolios.find((f) =>
          rectContains({ x: f.x, y: f.y, width: f.width, height: f.height }, pRect)
        );
        cursorOrder = generateKeyBetween(cursorOrder, null);
        const newP: Placement = {
          ...srcP,
          id: makeId('place'),
          deskId: targetDeskId,
          leafId: targetLeafId,
          folioId: enclosing?.id ?? null,
          x: nx,
          y: ny,
          orderKey: cursorOrder,
          zIndex: ++maxZ,
          deletedAtHlc: null
        };
        createdPlacements.push(newP);
        oldToNewPlacementId.set(srcP.id, newP.id);
      }

      if (cycleBlocked) toast.error('已跳过会导致循环嵌套的子白板卡片');
      if (createdPlacements.length === 0) return [];

      const srcDeskIds = new Set(srcPlacements.map((p) => p.deskId));
      const createdThreads: Thread[] = [];
      for (const dId of srcDeskIds) {
        for (const tid of s.threadIdsByDesk.get(dId) ?? []) {
          const t = s.threads.get(tid);
          if (!t || t.deletedAtHlc !== null) continue;
          if (t.fromType !== 'placement' || t.toType !== 'placement') continue;
          const mappedFrom = oldToNewPlacementId.get(t.fromId);
          const mappedTo = oldToNewPlacementId.get(t.toId);
          if (!mappedFrom || !mappedTo) continue;
          createdThreads.push({
            ...t,
            id: makeId('thread'),
            deskId: targetDeskId,
            fromId: mappedFrom,
            toId: mappedTo,
            controlPoints: t.controlPoints.map((cp) => ({
              ...cp,
              x: Math.round(cp.x + shiftX),
              y: Math.round(cp.y + shiftY)
            })),
            deletedAtHlc: null
          });
        }
      }

      const doInsert = (): void => {
        const entities: UpsertEntityPayload[] = [];
        const ops: FieldMutation[] = [];
        set((cur) => {
          const leaves = new Map(cur.leaves);
          const placements = new Map(cur.placements);
          const placementIdsByDesk = new Map(cur.placementIdsByDesk);
          const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
          const threads = new Map(cur.threads);
          const threadIdsByDesk = new Map(cur.threadIdsByDesk);
          const spatialBatch: Array<{ kind: 'placement'; id: string; rect: Rect }> = [];

          for (const l of createdLeaves) {
            leaves.set(l.id, l);
            entities.push({ leaf: l });
            ops.push(...makeFieldOps('leaf', l.id, l as unknown as Record<string, unknown>));
          }
          for (const p of createdPlacements) {
            placements.set(p.id, p);
            addToIndexSet(placementIdsByDesk, targetDeskId, p.id);
            addToIndexSet(placementIdsByLeaf, p.leafId, p.id);
            spatialBatch.push({
              kind: 'placement',
              id: p.id,
              rect: { x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) }
            });
            entities.push({ placement: p });
            ops.push(...makeFieldOps('placement', p.id, p as unknown as Record<string, unknown>));
          }
          for (const t of createdThreads) {
            threads.set(t.id, t);
            addToIndexSet(threadIdsByDesk, targetDeskId, t.id);
            entities.push({ thread: t });
            ops.push(...makeFieldOps('thread', t.id, t as unknown as Record<string, unknown>));
          }
          getDeskSpatialIndex(targetDeskId).upsertMany(spatialBatch);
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

      const doRemove = (): void => {
        get().removePlacements(
          createdPlacements.map((p) => p.id),
          { recordUndo: false }
        );
      };

      doInsert();
      undoStack.push(
        { undo: doRemove, redo: doInsert },
        mode === 'reference' ? '放入同源引用卡片' : '复制卡片'
      );
      return createdPlacements;
    }
  };
}

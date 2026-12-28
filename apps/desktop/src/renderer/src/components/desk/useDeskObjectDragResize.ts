/**
 * Object-level drag & resize controllers for `DeskCanvas`:
 * - Multi-card snap-guided drag + Folio drop target detection
 * - `Alt+Drag` synced multi-placement reference ghost preview & spawn (`1 Leaf -> N Placements`)
 * - Unified Folio + member-card drag and Placement / Folio resize handles.
 */

import { useCallback, useState, type RefObject } from 'react';
import { toast } from 'sonner';
import {
  CURE_CONSTANTS,
  collapsedFolioWidth,
  computeSnap,
  unionRects,
  type Folio,
  type Placement,
  type Rect
} from '@cure/core';
import {
  beginDragSession,
  cameraStore,
  dragMetaStore,
  endDragSession,
  interactionClock,
  updateDragDelta
} from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import {
  effectiveFolioHeight,
  effectivePlacementHeight,
  getDeskSpatialIndex,
  useVaultStore
} from '../../store/vaultStore';

export interface AltCloneGhostRect {
  id: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UseDeskObjectDragResizeParams {
  deskId: string;
  containerRef: RefObject<HTMLDivElement | null>;
  screenToWorld: (clientX: number, clientY: number) => { x: number; y: number };
  scheduleHydration: () => void;
}

export function useDeskObjectDragResize({
  deskId,
  containerRef,
  screenToWorld,
  scheduleHydration
}: UseDeskObjectDragResizeParams) {
  const [altCloneGhosts, setAltCloneGhosts] = useState<AltCloneGhostRect[]>([]);

  const smartGuides = useUiStore((s) => s.smartGuides);
  const gridSnap = useUiStore((s) => s.gridSnap);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const selectSingleFolio = useUiStore((s) => s.selectSingleFolio);

  const batchMoveObjects = useVaultStore((s) => s.batchMoveObjects);
  const updatePlacement = useVaultStore((s) => s.updatePlacement);
  const updateFolio = useVaultStore((s) => s.updateFolio);

  const handleStartDragPlacement = useCallback(
    (e: React.PointerEvent, placementId: string) => {
      e.stopPropagation();
      const ui = useUiStore.getState();
      if (!ui.selectedPlacementIds.has(placementId)) {
        selectSinglePlacement(placementId, e.shiftKey);
      } else if (e.shiftKey) {
        selectSinglePlacement(placementId, true);
        return;
      }

      const isAltReferenceDrag = e.altKey && !e.shiftKey;
      const freshUi = useUiStore.getState();
      const movingPIds = [...freshUi.selectedPlacementIds];
      const movingFIds = isAltReferenceDrag ? [] : [...freshUi.selectedFolioIds];
      const store = useVaultStore.getState();
      const movingP = movingPIds
        .map((id) => store.placements.get(id))
        .filter((x): x is Placement => Boolean(x));
      const movingF = movingFIds
        .map((id) => store.folios.get(id))
        .filter((x): x is Folio => Boolean(x));
      const movingSet = new Set([...movingPIds, ...movingFIds]);

      const groupBounds = unionRects(
        movingP.map((p) => ({ x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) }))
      );
      const candidateFolios = [...(store.folioIdsByDesk.get(deskId) ?? [])]
        .map((fid) => store.folios.get(fid))
        .filter((f): f is Folio => Boolean(f && !f.isCollapsed && !movingSet.has(f.id)))
        .sort((a, b) => a.width * a.height - b.width * b.height);

      const startX = e.clientX;
      const startY = e.clientY;
      let started = false;
      let lastDx = 0;
      let lastDy = 0;

      const onMove = (ev: PointerEvent): void => {
        const cam = cameraStore.getState();
        const rawDx = (ev.clientX - startX) / cam.zoom;
        const rawDy = (ev.clientY - startY) / cam.zoom;
        if (!started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 3) return;
        if (!started) {
          started = true;
          ui.setFocusingPlacement(null);
          if (!isAltReferenceDrag) beginDragSession(movingSet);
        }
        interactionClock.mark();

        if (isAltReferenceDrag) {
          lastDx = rawDx;
          lastDy = rawDy;
          const leavesMap = useVaultStore.getState().leaves;
          setAltCloneGhosts(
            movingP.map((p) => ({
              id: p.id,
              title: leavesMap.get(p.leafId)?.title || '同源引用',
              x: Math.round(p.x + rawDx),
              y: Math.round(p.y + rawDy),
              width: p.width,
              height: effectivePlacementHeight(p)
            }))
          );
          return;
        }

        let dx = rawDx;
        let dy = rawDy;
        let nextGuides = dragMetaStore.getState().guides;

        if (groupBounds && (smartGuides || gridSnap) && !ev.altKey) {
          const movedBox: Rect = {
            x: groupBounds.x + rawDx,
            y: groupBounds.y + rawDy,
            width: groupBounds.width,
            height: groupBounds.height
          };
          const margin = CURE_CONSTANTS.SNAP_CANDIDATE_MARGIN_PX / cam.zoom;
          const nearby = getDeskSpatialIndex(deskId)
            .queryRect({
              x: movedBox.x - margin,
              y: movedBox.y - margin,
              width: movedBox.width + margin * 2,
              height: movedBox.height + margin * 2
            })
            .filter((it) => it.kind === 'placement' && !movingSet.has(it.id))
            .map((it) => ({
              x: it.minX,
              y: it.minY,
              width: it.maxX - it.minX,
              height: it.maxY - it.minY
            }));
          const snap = computeSnap(movedBox, nearby, cam.zoom, {
            enableSmartGuides: smartGuides,
            enableGridSnap: gridSnap
          });
          dx = snap.x - groupBounds.x;
          dy = snap.y - groupBounds.y;
          nextGuides = snap.guides;
        } else {
          nextGuides = [];
        }

        const ptrWorld = screenToWorld(ev.clientX, ev.clientY);
        const targetFolio = candidateFolios.find(
          (f) =>
            ptrWorld.x >= f.x &&
            ptrWorld.x <= f.x + f.width &&
            ptrWorld.y >= f.y &&
            ptrWorld.y <= f.y + f.height
        );
        if (dragMetaStore.getState().hoveredFolioId !== (targetFolio?.id ?? null)) {
          dragMetaStore.setState({ hoveredFolioId: targetFolio?.id ?? null });
        }

        lastDx = dx;
        lastDy = dy;
        updateDragDelta(dx, dy, nextGuides);
      };

      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
        if (!started) return;

        if (isAltReferenceDrag) {
          setAltCloneGhosts([]);
          if (Math.hypot(lastDx, lastDy) < 4) return;
          void useVaultStore
            .getState()
            .duplicatePlacementsOnDesk({
              targetDeskId: deskId,
              placementIds: movingPIds,
              mode: 'reference',
              offset: { dx: lastDx, dy: lastDy }
            })
            .then((created) => {
              if (created.length > 0) {
                useUiStore.getState().setSelection(
                  created.map((p) => p.id),
                  []
                );
                toast.success(`已创建 ${created.length} 张同源引用卡片（内容实时同步）`);
                scheduleHydration();
              }
            });
          return;
        }

        endDragSession();
        if (Math.abs(lastDx) < 0.5 && Math.abs(lastDy) < 0.5) return;

        batchMoveObjects({
          placements: movingP.map((p) => {
            const nx = Math.round(p.x + lastDx);
            const ny = Math.round(p.y + lastDy);
            const cx = nx + p.width / 2;
            const cy = ny + effectivePlacementHeight(p) / 2;
            const host = candidateFolios.find(
              (f) => cx >= f.x && cx <= f.x + f.width && cy >= f.y && cy <= f.y + f.height
            );
            return {
              id: p.id,
              x: nx,
              y: ny,
              folioId: host ? host.id : movingSet.has(p.folioId ?? '') ? p.folioId : null
            };
          }),
          folios: movingF.map((f) => ({
            id: f.id,
            x: Math.round(f.x + lastDx),
            y: Math.round(f.y + lastDy)
          })),
          label: movingP.length > 1 ? `移动 ${movingP.length} 张卡片` : '移动卡片'
        });
        scheduleHydration();
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    },
    [batchMoveObjects, deskId, gridSnap, scheduleHydration, screenToWorld, selectSinglePlacement, smartGuides]
  );

  const handleStartDragFolio = useCallback(
    (e: React.PointerEvent, folioId: string) => {
      e.stopPropagation();
      selectSingleFolio(folioId, e.shiftKey);
      const store = useVaultStore.getState();
      const folio = store.folios.get(folioId);
      if (!folio) return;
      const children = [...(store.placementIdsByDesk.get(deskId) ?? [])]
        .map((id) => store.placements.get(id))
        .filter((p): p is Placement => p !== undefined && p.folioId === folioId);
      const movingSet = new Set([folioId, ...children.map((c) => c.id)]);
      const folioW = collapsedFolioWidth(folio);
      const folioH = effectiveFolioHeight(folio);
      const startX = e.clientX;
      const startY = e.clientY;
      let started = false;
      let lastDx = 0;
      let lastDy = 0;

      const onMove = (ev: PointerEvent): void => {
        const cam = cameraStore.getState();
        if (!started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 3) return;
        if (!started) {
          started = true;
          beginDragSession(movingSet);
        }
        interactionClock.mark();
        const rawDx = (ev.clientX - startX) / cam.zoom;
        const rawDy = (ev.clientY - startY) / cam.zoom;
        let dx = rawDx;
        let dy = rawDy;
        let nextGuides: ReturnType<typeof computeSnap>['guides'] = [];

        if ((smartGuides || gridSnap) && !ev.altKey) {
          const movedBox: Rect = {
            x: folio.x + rawDx,
            y: folio.y + rawDy,
            width: folioW,
            height: folioH
          };
          const margin = CURE_CONSTANTS.SNAP_CANDIDATE_MARGIN_PX / cam.zoom;
          const nearby = getDeskSpatialIndex(deskId)
            .queryRect({
              x: movedBox.x - margin,
              y: movedBox.y - margin,
              width: movedBox.width + margin * 2,
              height: movedBox.height + margin * 2
            })
            .filter((it) => !movingSet.has(it.id))
            .map((it) => ({
              x: it.minX,
              y: it.minY,
              width: it.maxX - it.minX,
              height: it.maxY - it.minY
            }));
          const snap = computeSnap(movedBox, nearby, cam.zoom, {
            enableSmartGuides: smartGuides,
            enableGridSnap: gridSnap
          });
          dx = snap.x - folio.x;
          dy = snap.y - folio.y;
          nextGuides = snap.guides;
        }

        lastDx = dx;
        lastDy = dy;
        updateDragDelta(dx, dy, nextGuides);
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
        if (!started) return;
        endDragSession();
        if (Math.abs(lastDx) < 0.5 && Math.abs(lastDy) < 0.5) return;
        batchMoveObjects({
          folios: [{ id: folioId, x: Math.round(folio.x + lastDx), y: Math.round(folio.y + lastDy) }],
          placements: children.map((c) => ({
            id: c.id,
            x: Math.round(c.x + lastDx),
            y: Math.round(c.y + lastDy)
          })),
          label: '移动分组'
        });
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    },
    [batchMoveObjects, deskId, gridSnap, selectSingleFolio, smartGuides]
  );

  const handleStartResizePlacement = useCallback(
    (e: React.PointerEvent, placementId: string, dir: string) => {
      const orig = useVaultStore.getState().placements.get(placementId);
      if (!orig) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const origH = effectivePlacementHeight(orig);
      const cardEl = containerRef.current?.querySelector<HTMLElement>(
        `[data-placement-id="${placementId}"]`
      );
      let curX = orig.x;
      let curWidth = orig.width;
      let curHeight = origH;
      let curAutoHeight = orig.isAutoHeight;
      let changed = false;

      const onMove = (ev: PointerEvent): void => {
        const cam = cameraStore.getState();
        const dx = (ev.clientX - startX) / cam.zoom;
        const dy = (ev.clientY - startY) / cam.zoom;
        curX = orig.x;
        curWidth = orig.width;
        curHeight = origH;
        curAutoHeight = orig.isAutoHeight;

        if (dir.includes('e')) curWidth = Math.max(CURE_CONSTANTS.LEAF_MIN_WIDTH, Math.round(orig.width + dx));
        if (dir.includes('w')) {
          const nw = Math.max(CURE_CONSTANTS.LEAF_MIN_WIDTH, Math.round(orig.width - dx));
          curX = orig.x + (orig.width - nw);
          curWidth = nw;
        }
        if (dir.includes('s')) {
          curHeight = Math.max(CURE_CONSTANTS.LEAF_MIN_HEIGHT, Math.round(origH + dy));
          curAutoHeight = false;
        }
        changed =
          curX !== orig.x ||
          curWidth !== orig.width ||
          curHeight !== origH ||
          curAutoHeight !== orig.isAutoHeight;
        if (cardEl) {
          cardEl.style.transform = `translate(${curX}px, ${orig.y}px)`;
          cardEl.style.width = `${curWidth}px`;
          if (!curAutoHeight) {
            cardEl.style.height = `${curHeight}px`;
            cardEl.style.maxHeight = '';
          }
        }
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
        if (changed) {
          updatePlacement(
            placementId,
            { x: curX, width: curWidth, height: curHeight, isAutoHeight: curAutoHeight },
            { recordUndo: true, label: '调整卡片尺寸' }
          );
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    },
    [containerRef, updatePlacement]
  );

  const handleStartResizeFolio = useCallback(
    (e: React.PointerEvent, folioId: string) => {
      const orig = useVaultStore.getState().folios.get(folioId);
      if (!orig) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const folioEl = containerRef.current?.querySelector<HTMLElement>(`[data-folio-id="${folioId}"]`);
      let curW = orig.width;
      let curH = orig.height;
      let changed = false;

      const onMove = (ev: PointerEvent): void => {
        const cam = cameraStore.getState();
        curW = Math.max(240, Math.round(orig.width + (ev.clientX - startX) / cam.zoom));
        curH = Math.max(140, Math.round(orig.height + (ev.clientY - startY) / cam.zoom));
        changed = curW !== orig.width || curH !== orig.height;
        if (folioEl) {
          folioEl.style.width = `${curW}px`;
          folioEl.style.height = `${curH}px`;
        }
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
        if (changed) {
          updateFolio(folioId, { width: curW, height: curH }, { recordUndo: true, label: '调整分组尺寸' });
          const vs = useVaultStore.getState();
          const rebind: Array<{ id: string; x: number; y: number; folioId: string | null }> = [];
          for (const pid of vs.placementIdsByDesk.get(deskId) ?? []) {
            const p = vs.placements.get(pid);
            if (!p) continue;
            const cx = p.x + p.width / 2;
            const cy = p.y + effectivePlacementHeight(p) / 2;
            const inside =
              cx >= orig.x && cx <= orig.x + curW && cy >= orig.y && cy <= orig.y + curH;
            if (p.folioId === null && inside) {
              rebind.push({ id: p.id, x: p.x, y: p.y, folioId });
            } else if (p.folioId === folioId && !inside) {
              rebind.push({ id: p.id, x: p.x, y: p.y, folioId: null });
            }
          }
          if (rebind.length > 0) {
            batchMoveObjects({ placements: rebind, folios: [], label: '更新分组卡片归属' });
          }
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    },
    [batchMoveObjects, containerRef, deskId, updateFolio]
  );

  return {
    altCloneGhosts,
    handleStartDragPlacement,
    handleStartDragFolio,
    handleStartResizePlacement,
    handleStartResizeFolio
  };
}

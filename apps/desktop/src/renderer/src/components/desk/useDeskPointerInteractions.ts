/**
 * Canvas-surface pointer interactions for `DeskCanvas`:
 * - Blank-canvas pan, middle-button drag zoom, right-click context menu, `Shift+drag` marquee
 * - Tool creation (`leaf`, `widget`, `folio`, `ink`, `thread-spine` / `thread-ref`)
 * - Composes object drag/resize (`useDeskObjectDragResize`).
 */

import { useCallback, useRef, useState, type RefObject } from 'react';
import {
  CURE_CONSTANTS,
  collapsedFolioWidth,
  rectContains,
  rectsIntersect,
  type Folio,
  type InkPoint,
  type Rect
} from '@cure/core';
import {
  cameraStore,
  dragMetaStore,
  interactionClock,
  setCameraImmediate
} from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import {
  effectiveFolioHeight,
  effectivePlacementHeight,
  getDeskSpatialIndex,
  useVaultStore
} from '../../store/vaultStore';
import type { DeskContextMenuTarget } from './DeskContextMenu';
import { useDeskObjectDragResize } from './useDeskObjectDragResize';

export interface UseDeskPointerParams {
  deskId: string;
  containerRef: RefObject<HTMLDivElement | null>;
  collapsedFolioIds: ReadonlySet<string>;
  screenToWorld: (clientX: number, clientY: number) => { x: number; y: number };
  commitCamera: () => void;
  scheduleHydration: () => void;
}

export function useDeskPointerInteractions({
  deskId,
  containerRef,
  collapsedFolioIds,
  screenToWorld,
  commitCamera,
  scheduleHydration
}: UseDeskPointerParams) {
  const [marquee, setMarquee] = useState<Rect | null>(null);
  const [draftInk, setDraftInk] = useState<InkPoint[] | null>(null);
  const draftInkRef = useRef<InkPoint[] | null>(null);
  const [contextMenu, setContextMenu] = useState<DeskContextMenuTarget | null>(null);
  const [isPanning, setIsPanning] = useState(false);

  const tool = useUiStore((s) => s.tool);
  const setTool = useUiStore((s) => s.setTool);
  const inkColor = useUiStore((s) => s.inkColor);
  const inkSize = useUiStore((s) => s.inkSize);
  const clearSelection = useUiStore((s) => s.clearSelection);
  const setSelection = useUiStore((s) => s.setSelection);

  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const createInteractiveLeaf = useVaultStore((s) => s.createInteractiveLeaf);
  const addInkStroke = useVaultStore((s) => s.addInkStroke);
  const createFolio = useVaultStore((s) => s.createFolio);
  const createThread = useVaultStore((s) => s.createThread);
  const batchMoveObjects = useVaultStore((s) => s.batchMoveObjects);

  const {
    altCloneGhosts,
    handleStartDragPlacement,
    handleStartDragFolio,
    handleStartResizePlacement,
    handleStartResizeFolio
  } = useDeskObjectDragResize({ deskId, containerRef, screenToWorld, scheduleHydration });

  const createFolioAdoptingLooseCards = useCallback(
    (rect: Rect): Folio => {
      const created = createFolio(deskId, rect);
      const vs = useVaultStore.getState();
      const enclosed: Array<{ id: string; x: number; y: number; folioId: string }> = [];
      for (const pid of vs.placementIdsByDesk.get(deskId) ?? []) {
        const p = vs.placements.get(pid);
        if (!p || p.folioId !== null) continue;
        const cx = p.x + p.width / 2;
        const cy = p.y + effectivePlacementHeight(p) / 2;
        if (
          cx >= created.x &&
          cx <= created.x + created.width &&
          cy >= created.y &&
          cy <= created.y + created.height
        ) {
          enclosed.push({ id: p.id, x: p.x, y: p.y, folioId: created.id });
        }
      }
      if (enclosed.length > 0) {
        batchMoveObjects({ placements: enclosed, folios: [], label: '将卡片归入分组' });
      }
      return created;
    },
    [batchMoveObjects, createFolio, deskId]
  );

  const startPan = (
    e: React.PointerEvent,
    opts?: { clearOnClick?: boolean; contextMenuOnStationary?: boolean }
  ): void => {
    const startX = e.clientX;
    const startY = e.clientY;
    const startCam = { ...cameraStore.getState() };
    const pointerId = e.pointerId;
    const host = containerRef.current;
    let moved = false;

    try {
      host?.setPointerCapture(pointerId);
    } catch {
      // ignore
    }
    setIsPanning(true);
    document.body.style.cursor = 'grabbing';

    const onMove = (ev: PointerEvent): void => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 3) moved = true;
      interactionClock.mark();
      setCameraImmediate({ zoom: startCam.zoom, x: startCam.x + dx, y: startCam.y + dy });
    };
    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      try {
        if (host?.hasPointerCapture(pointerId)) host.releasePointerCapture(pointerId);
      } catch {
        // ignore
      }
      document.body.style.removeProperty('cursor');
      setIsPanning(false);
    };
    const onUp = (): void => {
      cleanup();
      if (moved) commitCamera();
      else if (opts?.contextMenuOnStationary) {
        const w = screenToWorld(startX, startY);
        setContextMenu({ clientX: startX, clientY: startY, worldX: w.x, worldY: w.y });
      } else if (opts?.clearOnClick) {
        clearSelection();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  };

  const startMiddleDragZoom = (e: React.PointerEvent): void => {
    const host = containerRef.current;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    const anchorX = e.clientX - rect.left;
    const anchorY = e.clientY - rect.top;
    let lastY = e.clientY;
    const pointerId = e.pointerId;
    let moved = false;

    try {
      host.setPointerCapture(pointerId);
    } catch {
      // ignore
    }
    setIsPanning(true);
    document.body.style.cursor = 'ns-resize';

    const onMove = (ev: PointerEvent): void => {
      const dy = ev.clientY - lastY;
      if (Math.abs(dy) < 0.01) return;
      lastY = ev.clientY;
      if (!moved && Math.abs(ev.clientY - e.clientY) > 2) moved = true;
      const cam = cameraStore.getState();
      const nextZoom = Math.max(
        CURE_CONSTANTS.MIN_ZOOM,
        Math.min(CURE_CONSTANTS.MAX_ZOOM, cam.zoom * Math.exp(-dy * 0.006))
      );
      const ratio = nextZoom / cam.zoom;
      interactionClock.mark();
      setCameraImmediate({
        zoom: nextZoom,
        x: anchorX - (anchorX - cam.x) * ratio,
        y: anchorY - (anchorY - cam.y) * ratio
      });
    };
    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      try {
        if (host.hasPointerCapture(pointerId)) host.releasePointerCapture(pointerId);
      } catch {
        // ignore
      }
      document.body.style.removeProperty('cursor');
      setIsPanning(false);
    };
    const onUp = (): void => {
      cleanup();
      if (moved) commitCamera();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (contextMenu) setContextMenu(null);
    if (e.button === 1) {
      e.preventDefault();
      startMiddleDragZoom(e);
      return;
    }
    if (e.button === 2) {
      e.preventDefault();
      const tgt = e.target as HTMLElement | null;
      const onBlankOrFolio =
        tgt === containerRef.current || Boolean(tgt?.hasAttribute('data-folio-id'));
      startPan(e, { contextMenuOnStationary: onBlankOrFolio });
      return;
    }
    if (e.button === 0 && tool === 'grab') {
      e.preventDefault();
      startPan(e);
      return;
    }
    if (e.button !== 0) return;

    const world = screenToWorld(e.clientX, e.clientY);

    if (tool === 'leaf') {
      createLeafOnDesk(deskId, { x: world.x - 150, y: world.y - 40, focus: true });
      setTool('select');
      return;
    }
    if (tool === 'widget') {
      const spawnX = world.x - 160;
      const spawnY = world.y - 80;
      setTool('select');
      window.addEventListener(
        'pointerup',
        () => createInteractiveLeaf(deskId, { x: spawnX, y: spawnY, templateId: 'budget-calc' }),
        { once: true }
      );
      return;
    }
    if (tool === 'ink') {
      e.preventDefault();
      const first: InkPoint = [world.x, world.y, e.pressure > 0 && e.pressure <= 1 ? e.pressure : 0.5];
      draftInkRef.current = [first];
      setDraftInk([first]);
      const onMove = (ev: PointerEvent): void => {
        const w = screenToWorld(ev.clientX, ev.clientY);
        const pt: InkPoint = [w.x, w.y, ev.pressure > 0 && ev.pressure <= 1 ? ev.pressure : 0.5];
        const next = [...(draftInkRef.current ?? []), pt];
        draftInkRef.current = next;
        setDraftInk(next);
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
        const pts = draftInkRef.current;
        draftInkRef.current = null;
        setDraftInk(null);
        if (pts && pts.length >= 2) addInkStroke(deskId, { points: pts, color: inkColor, size: inkSize });
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
      return;
    }
    if (tool === 'eraser') return;
    if (tool === 'folio') {
      createFolioAdoptingLooseCards({ x: world.x - 240, y: world.y - 140, width: 520, height: 320 });
      setTool('select');
      return;
    }

    if (!e.shiftKey) {
      e.preventDefault();
      startPan(e, { clearOnClick: true });
      return;
    }

    clearSelection();
    const startWorld = world;
    const onMove = (ev: PointerEvent): void => {
      const cur = screenToWorld(ev.clientX, ev.clientY);
      const box: Rect = {
        x: Math.min(startWorld.x, cur.x),
        y: Math.min(startWorld.y, cur.y),
        width: Math.abs(cur.x - startWorld.x),
        height: Math.abs(cur.y - startWorld.y)
      };
      if (box.width > 4 || box.height > 4) {
        setMarquee(box);
        const hits = getDeskSpatialIndex(deskId).queryRect(box);
        const pIds: string[] = [];
        const fIds: string[] = [];
        for (const h of hits) {
          if (h.kind === 'placement') {
            const p = useVaultStore.getState().placements.get(h.id);
            if (p && (!p.folioId || !collapsedFolioIds.has(p.folioId))) {
              if (
                rectsIntersect(box, {
                  x: p.x,
                  y: p.y,
                  width: p.width,
                  height: effectivePlacementHeight(p)
                })
              ) {
                pIds.push(h.id);
              }
            }
          } else {
            const f = useVaultStore.getState().folios.get(h.id);
            if (
              f &&
              rectContains(box, {
                x: f.x,
                y: f.y,
                width: collapsedFolioWidth(f),
                height: effectiveFolioHeight(f)
              })
            ) {
              fIds.push(h.id);
            }
          }
        }
        setSelection(pIds, fIds);
      }
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
      setMarquee(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  };

  const handleThreadClick = useCallback(
    (e: React.PointerEvent, placementId: string): boolean => {
      const activeTool = useUiStore.getState().tool;
      if (activeTool !== 'thread-ref' && activeTool !== 'thread-spine') return false;
      e.stopPropagation();
      const kind = activeTool === 'thread-spine' ? 'spine' : 'reference';
      const startW = screenToWorld(e.clientX, e.clientY);
      dragMetaStore.setState({
        draftThread: { kind, fromId: placementId, fromType: 'placement', toX: startW.x, toY: startW.y }
      });

      const onMove = (ev: PointerEvent): void => {
        const w = screenToWorld(ev.clientX, ev.clientY);
        dragMetaStore.setState({
          draftThread: { kind, fromId: placementId, fromType: 'placement', toX: w.x, toY: w.y }
        });
      };
      const onCancel = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
        dragMetaStore.setState({ draftThread: null });
        setTool('select');
      };
      const onUp = (ev: PointerEvent): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
        dragMetaStore.setState({ draftThread: null });
        const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
        const target = el?.closest<HTMLElement>('[data-placement-id]');
        const toId = target?.dataset.placementId;
        if (toId && toId !== placementId) {
          createThread({
            deskId,
            kind,
            fromType: 'placement',
            fromId: placementId,
            toType: 'placement',
            toId
          });
        }
        setTool('select');
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onCancel);
      return true;
    },
    [createThread, deskId, screenToWorld, setTool]
  );

  return {
    marquee,
    draftInk,
    contextMenu,
    setContextMenu,
    isPanning,
    altCloneGhosts,
    createFolioAdoptingLooseCards,
    handleCanvasPointerDown,
    handleThreadClick,
    handleStartDragPlacement,
    handleStartDragFolio,
    handleStartResizePlacement,
    handleStartResizeFolio
  };
}

/**
 * Camera transform, non-passive pinch-zoom/trackpad wheel controller,
 * idle-gated `rbush` LRU card hydration, and near-field / Macro LOD viewport culling
 * extracted from `DeskCanvas.tsx`.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  CURE_CONSTANTS,
  collapsedFolioWidth,
  computeDotGrid,
  signedViewportDistance,
  unionRects,
  type Folio,
  type Placement,
  type Rect,
  type Viewport
} from '@cure/core';
import { cameraStore, interactionClock, setCameraImmediate } from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import {
  effectiveFolioHeight,
  effectivePlacementHeight,
  getDeskSpatialIndex,
  useVaultStore
} from '../../store/vaultStore';

export interface UseDeskCameraParams {
  deskId: string;
  containerRef: RefObject<HTMLDivElement | null>;
  worldRef: RefObject<HTMLDivElement | null>;
  patternRef: RefObject<SVGPatternElement | null>;
  placements: Placement[];
  visiblePlacements: Placement[];
  folios: Folio[];
  collapsedFolioIds: ReadonlySet<string>;
  allPlacements: ReadonlyMap<string, Placement>;
  allFolios: ReadonlyMap<string, Folio>;
  onResetOverlayState?: () => void;
}

export function useDeskCameraAndCulling({
  deskId,
  containerRef,
  worldRef,
  patternRef,
  placements,
  visiblePlacements,
  folios,
  collapsedFolioIds,
  allPlacements,
  allFolios,
  onResetOverlayState
}: UseDeskCameraParams) {
  const [containerSize, setContainerSize] = useState({ width: 1000, height: 700 });
  const [zoomUi, setZoomUi] = useState(() => cameraStore.getState().zoom);
  const [hydratedIds, setHydratedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [cullTick, setCullTick] = useState(0);
  const [macroMode, setMacroMode] = useState(false);

  const macroModeRef = useRef(false);
  const wheelCommitTimerRef = useRef<number | null>(null);
  const lruRef = useRef<string[]>([]);
  const hydrateTimerRef = useRef<number | null>(null);

  const selectedPlacementIds = useUiStore((s) => s.selectedPlacementIds);
  const selectedFolioIds = useUiStore((s) => s.selectedFolioIds);
  const focusingPlacementId = useUiStore((s) => s.focusingPlacementId);
  const fitViewNonce = useUiStore((s) => s.fitViewNonce);
  const scrollReq = useUiStore((s) => s.scrollToPlacementRequest);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);

  const saveDeskViewport = useVaultStore((s) => s.saveDeskViewport);
  const updateFolio = useVaultStore((s) => s.updateFolio);

  // Restore saved viewport when switching desks
  useEffect(() => {
    const desk = useVaultStore.getState().desks.get(deskId);
    if (desk) {
      setCameraImmediate(desk.viewport);
      setZoomUi(desk.viewport.zoom);
      const isMacro = desk.viewport.zoom <= 0.28;
      macroModeRef.current = isMacro;
      setMacroMode(isMacro);
    }
    lruRef.current = [];
    setHydratedIds(new Set());
    onResetOverlayState?.();
    setCullTick((t) => t + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deskId]);

  // Track container dimensions
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setContainerSize({ width: el.clientWidth || 800, height: el.clientHeight || 600 });
    });
    ro.observe(el);
    setContainerSize({ width: el.clientWidth || 800, height: el.clientHeight || 600 });
    return () => ro.disconnect();
  }, [containerRef]);

  // Idle-gated rbush hydration + LRU warm eviction (keeps memory flat on 5,000+ leaf desks)
  const scheduleHydration = useCallback(() => {
    if (macroModeRef.current) return;
    if (hydrateTimerRef.current !== null) window.clearTimeout(hydrateTimerRef.current);
    hydrateTimerRef.current = window.setTimeout(() => {
      hydrateTimerRef.current = null;
      if (macroModeRef.current) return;
      if (!interactionClock.isIdle(CURE_CONSTANTS.MOUNT_IDLE_MS)) {
        scheduleHydration();
        return;
      }
      const el = containerRef.current;
      if (!el) return;
      const cam = cameraStore.getState();
      const w = el.clientWidth / cam.zoom;
      const h = el.clientHeight / cam.zoom;
      const overscan = Math.max(w, h) * 0.65;
      const vp: Rect = { x: -cam.x / cam.zoom, y: -cam.y / cam.zoom, width: w, height: h };
      const query: Rect = {
        x: vp.x - overscan,
        y: vp.y - overscan,
        width: w + overscan * 2,
        height: h + overscan * 2
      };

      const hits = getDeskSpatialIndex(deskId)
        .queryRect(query)
        .filter((it) => it.kind === 'placement');
      const ranked = hits
        .map((it) => ({
          id: it.id,
          dist: signedViewportDistance(
            { x: it.minX, y: it.minY, width: it.maxX - it.minX, height: it.maxY - it.minY },
            vp
          )
        }))
        .sort((a, b) => a.dist - b.dist);

      const inViewportSet = new Set(ranked.map((r) => r.id));
      const focusingId = useUiStore.getState().focusingPlacementId;
      if (focusingId) inViewportSet.add(focusingId);

      const nextLru: string[] = [];
      for (const r of ranked) nextLru.push(r.id);
      if (focusingId && !nextLru.includes(focusingId)) nextLru.unshift(focusingId);
      for (const prevId of lruRef.current) {
        if (!inViewportSet.has(prevId) && nextLru.length < CURE_CONSTANTS.WARM_LRU_LIMIT) {
          if (useVaultStore.getState().placements.has(prevId)) {
            nextLru.push(prevId);
          }
        }
      }
      lruRef.current = nextLru;
      setHydratedIds((prev) => {
        if (prev.size === nextLru.length && nextLru.every((id) => prev.has(id))) return prev;
        return new Set(nextLru);
      });
    }, CURE_CONSTANTS.MOUNT_IDLE_MS);
  }, [containerRef, deskId]);

  useEffect(() => {
    scheduleHydration();
    return () => {
      if (hydrateTimerRef.current !== null) window.clearTimeout(hydrateTimerRef.current);
    };
  }, [deskId, placements.length, containerSize, scheduleHydration]);

  // Direct DOM camera transform (bypasses React reconciliation, zero `will-change`)
  useLayoutEffect(() => {
    let lastZoom = cameraStore.getState().zoom;
    let lastCullX = cameraStore.getState().x;
    let lastCullY = cameraStore.getState().y;
    let lastCullZoom = lastZoom;
    const apply = (cam: Viewport): void => {
      const world = worldRef.current;
      if (world) {
        world.style.transform = `translate(${cam.x}px, ${cam.y}px) scale(${cam.zoom})`;
      }
      const pat = patternRef.current;
      if (pat) {
        pat.setAttribute('patternTransform', `translate(${cam.x}, ${cam.y})`);
      }
      const prevMacro = macroModeRef.current;
      const nextMacro = prevMacro ? cam.zoom <= 0.32 : cam.zoom <= 0.28;
      if (nextMacro !== prevMacro) {
        macroModeRef.current = nextMacro;
        setMacroMode(nextMacro);
      }
      if (Math.round(cam.zoom * 100) !== Math.round(lastZoom * 100)) {
        lastZoom = cam.zoom;
        setZoomUi(cam.zoom);
      }
      if (
        !macroModeRef.current &&
        (Math.abs(cam.x - lastCullX) > 140 ||
          Math.abs(cam.y - lastCullY) > 140 ||
          Math.abs(Math.log(Math.max(cam.zoom, 0.01) / Math.max(lastCullZoom, 0.01))) > 0.14)
      ) {
        lastCullX = cam.x;
        lastCullY = cam.y;
        lastCullZoom = cam.zoom;
        const count = useVaultStore.getState().placementIdsByDesk.get(deskId)?.size ?? 0;
        if (count > 120) setCullTick((t) => t + 1);
      }
    };
    apply(cameraStore.getState());
    return cameraStore.subscribe(apply);
  }, [deskId, patternRef, worldRef]);

  const commitCamera = useCallback(() => {
    saveDeskViewport(deskId, { ...cameraStore.getState() });
    if (!macroModeRef.current && (useVaultStore.getState().placementIdsByDesk.get(deskId)?.size ?? 0) > 120) {
      setCullTick((t) => t + 1);
    }
    scheduleHydration();
  }, [deskId, saveDeskViewport, scheduleHydration]);

  const animateCameraTo = useCallback(
    (target: Viewport, durationMs = 340) => {
      const start = { ...cameraStore.getState() };
      const t0 = performance.now();
      const step = (now: number): void => {
        const raw = Math.min(1, (now - t0) / durationMs);
        const ease = 1 - (1 - raw) ** 3;
        setCameraImmediate({
          x: start.x + (target.x - start.x) * ease,
          y: start.y + (target.y - start.y) * ease,
          zoom: start.zoom + (target.zoom - start.zoom) * ease
        });
        interactionClock.mark();
        if (raw < 1) requestAnimationFrame(step);
        else commitCamera();
      };
      requestAnimationFrame(step);
    },
    [commitCamera]
  );

  // Fit all desk content on Shift+1
  useEffect(() => {
    if (fitViewNonce === 0) return;
    const rects: Rect[] = [
      ...visiblePlacements.map((p) => ({
        x: p.x,
        y: p.y,
        width: p.width,
        height: effectivePlacementHeight(p)
      })),
      ...folios.map((f) => ({
        x: f.x,
        y: f.y,
        width: collapsedFolioWidth(f),
        height: effectiveFolioHeight(f)
      }))
    ];
    const bounds = unionRects(rects);
    if (!bounds) {
      animateCameraTo({ x: 80, y: 60, zoom: CURE_CONSTANTS.DEFAULT_ZOOM });
      return;
    }
    const pad = 72;
    const scale = Math.min(
      CURE_CONSTANTS.FIT_MAX_ZOOM,
      Math.max(
        CURE_CONSTANTS.MIN_ZOOM,
        Math.min(
          (containerSize.width - pad * 2) / Math.max(bounds.width, 1),
          (containerSize.height - pad * 2) / Math.max(bounds.height, 1)
        )
      )
    );
    animateCameraTo({
      zoom: scale,
      x: containerSize.width / 2 - (bounds.x + bounds.width / 2) * scale,
      y: containerSize.height / 2 - (bounds.y + bounds.height / 2) * scale
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitViewNonce]);

  // Smooth pan to requested placement
  useEffect(() => {
    if (!scrollReq) return;
    const vs = useVaultStore.getState();
    const p = vs.placements.get(scrollReq.placementId);
    if (!p || p.deskId !== deskId) return;
    if (p.folioId) {
      const parentFolio = vs.folios.get(p.folioId);
      if (parentFolio?.isCollapsed) {
        updateFolio(parentFolio.id, { isCollapsed: false });
      }
    }
    const cur = cameraStore.getState();
    const targetZoom = Math.max(cur.zoom, 0.85);
    animateCameraTo({
      zoom: targetZoom,
      x: containerSize.width / 2 - (p.x + p.width / 2) * targetZoom,
      y: containerSize.height / 2 - (p.y + effectivePlacementHeight(p) / 2) * targetZoom
    });
  }, [scrollReq, deskId, containerSize, animateCameraTo, updateFolio]);

  const screenToWorld = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } => {
      const r = containerRef.current!.getBoundingClientRect();
      const cam = cameraStore.getState();
      return {
        x: (clientX - r.left - cam.x) / cam.zoom,
        y: (clientY - r.top - cam.y) / cam.zoom
      };
    },
    [containerRef]
  );

  // Native non-passive wheel listener for smooth pinch-zoom-to-cursor & trackpad pan
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      const middleHeld = (e.buttons & 4) !== 0;
      const isZoomGesture = e.ctrlKey || e.metaKey || middleHeld;
      if (!isZoomGesture && !e.shiftKey && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
        let cur = e.target as HTMLElement | null;
        while (cur && cur !== el) {
          const style = window.getComputedStyle(cur);
          const overflowY = style.overflowY;
          if (
            (overflowY === 'auto' || overflowY === 'scroll') &&
            cur.scrollHeight > cur.clientHeight + 2
          ) {
            const canScrollDown = e.deltaY > 0 && cur.scrollTop + cur.clientHeight < cur.scrollHeight - 1;
            const canScrollUp = e.deltaY < 0 && cur.scrollTop > 1;
            if (canScrollDown || canScrollUp) return;
          }
          cur = cur.parentElement;
        }
      }
      e.preventDefault();
      interactionClock.mark();
      const cam = cameraStore.getState();
      const modeScale = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? containerSize.height : 1;
      const dx = e.deltaX * modeScale;
      const dy = e.deltaY * modeScale;
      if (isZoomGesture) {
        const clamped = Math.max(-14, Math.min(14, dy * (e.deltaMode === 0 ? 0.12 : 0.08)));
        const nextZoom = Math.max(
          CURE_CONSTANTS.MIN_ZOOM,
          Math.min(CURE_CONSTANTS.MAX_ZOOM, cam.zoom * Math.exp(-clamped * 0.045))
        );
        const r = el.getBoundingClientRect();
        const cx = e.clientX - r.left;
        const cy = e.clientY - r.top;
        const ratio = 1 - nextZoom / cam.zoom;
        setCameraImmediate({
          zoom: nextZoom,
          x: cam.x + (cx - cam.x) * ratio,
          y: cam.y + (cy - cam.y) * ratio
        });
      } else if (e.shiftKey) {
        setCameraImmediate({ ...cam, x: cam.x - (dy || dx) });
      } else {
        setCameraImmediate({ ...cam, x: cam.x - dx, y: cam.y - dy });
      }
      if (wheelCommitTimerRef.current !== null) window.clearTimeout(wheelCommitTimerRef.current);
      wheelCommitTimerRef.current = window.setTimeout(() => {
        wheelCommitTimerRef.current = null;
        commitCamera();
      }, 180);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (wheelCommitTimerRef.current !== null) {
        window.clearTimeout(wheelCommitTimerRef.current);
        wheelCommitTimerRef.current = null;
      }
    };
  }, [commitCamera, containerRef, containerSize.height]);

  const dotGrid = useMemo(() => computeDotGrid(zoomUi), [zoomUi]);
  const isLargeZoom = zoomUi <= 0.28;

  const { isMacroActive, mountedPlacements, mountedFolios, cullViewportRect } = useMemo(() => {
    void cullTick;
    const cam = cameraStore.getState();
    const z = cam.zoom;
    const total = visiblePlacements.length;
    if (macroMode || z <= 0.28 || (total > 400 && z < 0.45)) {
      return {
        isMacroActive: true,
        mountedPlacements: [] as Placement[],
        mountedFolios: [] as Folio[],
        cullViewportRect: null as Rect | null
      };
    }
    if (total <= 120) {
      return {
        isMacroActive: false,
        mountedPlacements: visiblePlacements,
        mountedFolios: folios,
        cullViewportRect: null as Rect | null
      };
    }
    const vw = containerSize.width / z;
    const vh = containerSize.height / z;
    const padX = vw * 0.45;
    const padY = vh * 0.45;
    const rect: Rect = {
      x: -cam.x / z - padX,
      y: -cam.y / z - padY,
      width: vw + padX * 2,
      height: vh + padY * 2
    };
    const hits = getDeskSpatialIndex(deskId).queryRect(rect);
    const pSet = new Set<string>();
    const fSet = new Set<string>();
    for (const h of hits) {
      if (h.kind === 'placement') pSet.add(h.id);
      else fSet.add(h.id);
    }
    for (const id of selectedPlacementIds) pSet.add(id);
    if (focusingPlacementId) pSet.add(focusingPlacementId);
    for (const id of selectedFolioIds) fSet.add(id);

    if (pSet.size > 220) {
      return {
        isMacroActive: true,
        mountedPlacements: [] as Placement[],
        mountedFolios: [] as Folio[],
        cullViewportRect: null as Rect | null
      };
    }
    const mp: Placement[] = [];
    for (const id of pSet) {
      const p = allPlacements.get(id);
      if (p && p.deskId === deskId && (!p.folioId || !collapsedFolioIds.has(p.folioId))) mp.push(p);
    }
    const mf: Folio[] = [];
    for (const id of fSet) {
      const f = allFolios.get(id);
      if (f && f.deskId === deskId) mf.push(f);
    }
    return { isMacroActive: false, mountedPlacements: mp, mountedFolios: mf, cullViewportRect: rect };
  }, [
    cullTick,
    macroMode,
    visiblePlacements,
    folios,
    containerSize,
    deskId,
    selectedPlacementIds,
    selectedFolioIds,
    focusingPlacementId,
    allPlacements,
    allFolios,
    collapsedFolioIds
  ]);

  const handleMacroDoubleClick = useCallback(
    (w: { x: number; y: number }): boolean => {
      const z = cameraStore.getState().zoom;
      const slop = 6 / Math.max(z, 0.02);
      const hits = getDeskSpatialIndex(deskId)
        .queryRect({ x: w.x - slop, y: w.y - slop, width: slop * 2, height: slop * 2 })
        .filter((h) => h.kind === 'placement');
      if (hits.length === 0) return false;
      const target = allPlacements.get(hits[0]!.id);
      if (!target) return false;
      const nextZoom = CURE_CONSTANTS.DEFAULT_ZOOM;
      const th = effectivePlacementHeight(target);
      selectSinglePlacement(target.id);
      animateCameraTo(
        {
          zoom: nextZoom,
          x: containerSize.width / 2 - (target.x + target.width / 2) * nextZoom,
          y: containerSize.height / 2 - (target.y + th / 2) * nextZoom
        },
        360
      );
      return true;
    },
    [allPlacements, animateCameraTo, containerSize, deskId, selectSinglePlacement]
  );

  const stepZoom = useCallback(
    (delta: number): void => {
      const cam = cameraStore.getState();
      const scaledDelta = cam.zoom < 0.25 ? delta * 0.4 : delta;
      const nextZoom = Math.max(
        CURE_CONSTANTS.MIN_ZOOM,
        Math.min(CURE_CONSTANTS.MAX_ZOOM, Math.round((cam.zoom + scaledDelta) * 100) / 100)
      );
      const ratio = 1 - nextZoom / cam.zoom;
      animateCameraTo(
        {
          zoom: nextZoom,
          x: cam.x + (containerSize.width / 2 - cam.x) * ratio,
          y: cam.y + (containerSize.height / 2 - cam.y) * ratio
        },
        180
      );
    },
    [animateCameraTo, containerSize]
  );

  return {
    containerSize,
    zoomUi,
    hydratedIds,
    dotGrid,
    isLargeZoom,
    isMacroActive,
    mountedPlacements,
    mountedFolios,
    cullViewportRect,
    screenToWorld,
    commitCamera,
    animateCameraTo,
    scheduleHydration,
    handleMacroDoubleClick,
    stepZoom
  };
}

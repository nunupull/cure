import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import {
  CURE_CONSTANTS,
  computeDotGrid,
  computeSnap,
  rectContains,
  rectsIntersect,
  signedViewportDistance,
  unionRects,
  type Folio,
  type Placement,
  type Rect,
  type Thread,
  type Viewport
} from '@cure/core';
import {
  beginDragSession,
  cameraStore,
  dragMetaStore,
  endDragSession,
  interactionClock,
  setCameraImmediate,
  updateDragDelta
} from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import {
  effectiveFolioHeight,
  effectivePlacementHeight,
  getDeskSpatialIndex,
  useVaultStore
} from '../../store/vaultStore';
import { PlacementCard } from './PlacementCard';
import { FolioGroup } from './FolioGroup';
import { ThreadLayer } from './ThreadLayer';
import { DeskToolbar } from './DeskToolbar';
import { SelectionBar } from './SelectionBar';
import { Minimap } from './Minimap';

interface DeskCanvasProps {
  deskId: string;
}

export function DeskCanvas({ deskId }: DeskCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const patternRef = useRef<SVGPatternElement | null>(null);
  const [containerSize, setContainerSize] = useState({ width: 1000, height: 700 });
  const [zoomUi, setZoomUi] = useState(() => cameraStore.getState().zoom);
  const [marquee, setMarquee] = useState<Rect | null>(null);
  const [hydratedIds, setHydratedIds] = useState<ReadonlySet<string>>(() => new Set());
  const lruRef = useRef<string[]>([]);
  const hydrateTimerRef = useRef<number | null>(null);

  const placementIdSet = useVaultStore((s) => s.placementIdsByDesk.get(deskId));
  const folioIdSet = useVaultStore((s) => s.folioIdsByDesk.get(deskId));
  const threadIdSet = useVaultStore((s) => s.threadIdsByDesk.get(deskId));
  const allPlacements = useVaultStore((s) => s.placements);
  const allFolios = useVaultStore((s) => s.folios);
  const allThreads = useVaultStore((s) => s.threads);
  const saveDeskViewport = useVaultStore((s) => s.saveDeskViewport);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const createFolio = useVaultStore((s) => s.createFolio);
  const createThread = useVaultStore((s) => s.createThread);
  const batchMoveObjects = useVaultStore((s) => s.batchMoveObjects);
  const updatePlacement = useVaultStore((s) => s.updatePlacement);
  const updateFolio = useVaultStore((s) => s.updateFolio);

  const tool = useUiStore((s) => s.tool);
  const setTool = useUiStore((s) => s.setTool);
  const showDotGrid = useUiStore((s) => s.showDotGrid);
  const showMinimap = useUiStore((s) => s.showMinimap);
  const smartGuides = useUiStore((s) => s.smartGuides);
  const gridSnap = useUiStore((s) => s.gridSnap);
  const fitViewNonce = useUiStore((s) => s.fitViewNonce);
  const scrollReq = useUiStore((s) => s.scrollToPlacementRequest);
  const clearSelection = useUiStore((s) => s.clearSelection);
  const setSelection = useUiStore((s) => s.setSelection);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const selectSingleFolio = useUiStore((s) => s.selectSingleFolio);
  const guides = dragMetaStore((s) => s.guides);

  const folios = useMemo(() => {
    if (!folioIdSet) return [] as Folio[];
    const out: Folio[] = [];
    for (const id of folioIdSet) {
      const f = allFolios.get(id);
      if (f) out.push(f);
    }
    return out;
  }, [folioIdSet, allFolios]);

  const collapsedFolioIds = useMemo(() => {
    const s = new Set<string>();
    for (const f of folios) if (f.isCollapsed) s.add(f.id);
    return s;
  }, [folios]);

  const placements = useMemo(() => {
    if (!placementIdSet) return [] as Placement[];
    const out: Placement[] = [];
    for (const id of placementIdSet) {
      const p = allPlacements.get(id);
      if (p) out.push(p);
    }
    return out;
  }, [placementIdSet, allPlacements]);

  const visiblePlacements = useMemo(
    () => placements.filter((p) => !p.folioId || !collapsedFolioIds.has(p.folioId)),
    [placements, collapsedFolioIds]
  );

  const childCountByFolio = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of placements) {
      if (p.folioId) m.set(p.folioId, (m.get(p.folioId) ?? 0) + 1);
    }
    return m;
  }, [placements]);

  const threads = useMemo(() => {
    if (!threadIdSet) return [] as Thread[];
    const out: Thread[] = [];
    for (const id of threadIdSet) {
      const t = allThreads.get(id);
      if (t) out.push(t);
    }
    return out;
  }, [threadIdSet, allThreads]);

  // Restore saved viewport when switching desks
  useEffect(() => {
    const desk = useVaultStore.getState().desks.get(deskId);
    if (desk) {
      setCameraImmediate(desk.viewport);
      setZoomUi(desk.viewport.zoom);
    }
    lruRef.current = [];
    setHydratedIds(new Set());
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
  }, []);

  // Idle-gated rbush hydration + LRU warm eviction (keeps memory flat on 5,000+ leaf desks)
  const scheduleHydration = useCallback(() => {
    if (hydrateTimerRef.current !== null) window.clearTimeout(hydrateTimerRef.current);
    hydrateTimerRef.current = window.setTimeout(() => {
      hydrateTimerRef.current = null;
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

      // Refresh LRU: keep visible items first, then older warm items up to cap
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
  }, [deskId]);

  useEffect(() => {
    scheduleHydration();
    return () => {
      if (hydrateTimerRef.current !== null) window.clearTimeout(hydrateTimerRef.current);
    };
  }, [deskId, placements.length, containerSize, scheduleHydration]);

  // Direct DOM camera transform (bypasses React reconciliation, zero `will-change`)
  useLayoutEffect(() => {
    let lastZoom = cameraStore.getState().zoom;
    const apply = (cam: Viewport): void => {
      const world = worldRef.current;
      if (world) {
        world.style.transform = `translate(${cam.x}px, ${cam.y}px) scale(${cam.zoom})`;
      }
      const pat = patternRef.current;
      if (pat) {
        pat.setAttribute('patternTransform', `translate(${cam.x}, ${cam.y})`);
      }
      if (Math.abs(cam.zoom - lastZoom) > 0.002) {
        lastZoom = cam.zoom;
        setZoomUi(cam.zoom);
      }
    };
    apply(cameraStore.getState());
    return cameraStore.subscribe(apply);
  }, []);

  const commitCamera = useCallback(() => {
    saveDeskViewport(deskId, { ...cameraStore.getState() });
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
      ...folios.map((f) => ({ x: f.x, y: f.y, width: f.width, height: effectiveFolioHeight(f) }))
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
  }, [fitViewNonce]);

  // Smooth pan to requested placement (e.g., from Command Palette or Manuscript outline)
  useEffect(() => {
    if (!scrollReq) return;
    const p = useVaultStore.getState().placements.get(scrollReq.placementId);
    if (!p || p.deskId !== deskId) return;
    const cur = cameraStore.getState();
    const targetZoom = Math.max(cur.zoom, 0.85);
    animateCameraTo({
      zoom: targetZoom,
      x: containerSize.width / 2 - (p.x + p.width / 2) * targetZoom,
      y: containerSize.height / 2 - (p.y + effectivePlacementHeight(p) / 2) * targetZoom
    });
  }, [scrollReq, deskId, containerSize, animateCameraTo]);

  const screenToWorld = (clientX: number, clientY: number): { x: number; y: number } => {
    const r = containerRef.current!.getBoundingClientRect();
    const cam = cameraStore.getState();
    return {
      x: (clientX - r.left - cam.x) / cam.zoom,
      y: (clientY - r.top - cam.y) / cam.zoom
    };
  };

  // Native non-passive wheel listener for smooth pinch-zoom-to-cursor & trackpad pan
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      interactionClock.mark();
      const cam = cameraStore.getState();
      if (e.ctrlKey || e.metaKey) {
        const clamped = Math.max(-8, Math.min(8, e.deltaY));
        const accel = Math.log10(Math.max(1, cam.zoom)) * -Math.sign(e.deltaY) * Math.min(1, Math.abs(e.deltaY) / 24);
        const nextZoom = Math.max(
          CURE_CONSTANTS.MIN_ZOOM,
          Math.min(CURE_CONSTANTS.MAX_ZOOM, cam.zoom - clamped / 110 + accel)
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
        setCameraImmediate({
          ...cam,
          x: cam.x - (e.deltaY || e.deltaX)
        });
      } else {
        setCameraImmediate({
          ...cam,
          x: cam.x - e.deltaX,
          y: cam.y - e.deltaY
        });
      }
      commitCamera();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [commitCamera]);

  const startPan = (e: React.PointerEvent): void => {
    const startX = e.clientX;
    const startY = e.clientY;
    const startCam = { ...cameraStore.getState() };
    const onMove = (ev: PointerEvent): void => {
      interactionClock.mark();
      setCameraImmediate({
        zoom: startCam.zoom,
        x: startCam.x + (ev.clientX - startX),
        y: startCam.y + (ev.clientY - startY)
      });
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      commitCamera();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button === 1 || (e.button === 0 && tool === 'grab') || e.button === 2) {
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

    if (tool === 'folio') {
      createFolio(deskId, {
        x: world.x - 240,
        y: world.y - 140,
        width: 520,
        height: 320
      });
      setTool('select');
      return;
    }

    // Marquee selection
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
              rectContains(box, { x: f.x, y: f.y, width: f.width, height: effectiveFolioHeight(f) })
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
      setMarquee(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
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
      const onUp = (ev: PointerEvent): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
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
      return true;
    },
    [deskId, createThread, setTool]
  );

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

      const freshUi = useUiStore.getState();
      const movingPIds = [...freshUi.selectedPlacementIds];
      const movingFIds = [...freshUi.selectedFolioIds];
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
          beginDragSession(movingSet);
        }
        interactionClock.mark();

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

        // Highlight potential drop-target Folio
        const ptrWorld = screenToWorld(ev.clientX, ev.clientY);
        const targetFolio = [...useVaultStore.getState().folios.values()]
          .filter(
            (f) =>
              f.deskId === deskId &&
              !f.isCollapsed &&
              !movingSet.has(f.id) &&
              ptrWorld.x >= f.x &&
              ptrWorld.x <= f.x + f.width &&
              ptrWorld.y >= f.y &&
              ptrWorld.y <= f.y + f.height
          )
          .sort((a, b) => a.width * a.height - b.width * b.height)[0];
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
        if (!started) return;
        endDragSession();
        if (Math.abs(lastDx) < 0.5 && Math.abs(lastDy) < 0.5) return;

        const allF = [...useVaultStore.getState().folios.values()].filter(
          (f) => f.deskId === deskId && !f.isCollapsed
        );
        batchMoveObjects({
          placements: movingP.map((p) => {
            const nx = Math.round(p.x + lastDx);
            const ny = Math.round(p.y + lastDy);
            const cx = nx + p.width / 2;
            const cy = ny + effectivePlacementHeight(p) / 2;
            const host = allF
              .filter(
                (f) =>
                  !movingSet.has(f.id) &&
                  cx >= f.x &&
                  cx <= f.x + f.width &&
                  cy >= f.y &&
                  cy <= f.y + f.height
              )
              .sort((a, b) => a.width * a.height - b.width * b.height)[0];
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
    },
    [deskId, smartGuides, gridSnap, selectSinglePlacement, batchMoveObjects, scheduleHydration]
  );

  const handleStartDragFolio = useCallback(
    (e: React.PointerEvent, folioId: string) => {
      e.stopPropagation();
      selectSingleFolio(folioId, e.shiftKey);
      const store = useVaultStore.getState();
      const folio = store.folios.get(folioId);
      if (!folio) return;
      // Moving a Folio moves all its member placements in unison (even when collapsed!)
      const children = [...(store.placementIdsByDesk.get(deskId) ?? [])]
        .map((id) => store.placements.get(id))
        .filter((p): p is Placement => p !== undefined && p.folioId === folioId);
      const movingSet = new Set([folioId, ...children.map((c) => c.id)]);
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
        lastDx = (ev.clientX - startX) / cam.zoom;
        lastDy = (ev.clientY - startY) / cam.zoom;
        updateDragDelta(lastDx, lastDy, []);
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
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
    },
    [deskId, selectSingleFolio, batchMoveObjects]
  );

  const handleStartResizePlacement = useCallback(
    (e: React.PointerEvent, placementId: string, dir: string) => {
      const orig = useVaultStore.getState().placements.get(placementId);
      if (!orig) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const origH = effectivePlacementHeight(orig);

      const onMove = (ev: PointerEvent): void => {
        const cam = cameraStore.getState();
        const dx = (ev.clientX - startX) / cam.zoom;
        const dy = (ev.clientY - startY) / cam.zoom;
        let x = orig.x;
        let width = orig.width;
        let height = origH;
        let isAutoHeight = orig.isAutoHeight;

        if (dir.includes('e')) width = Math.max(CURE_CONSTANTS.LEAF_MIN_WIDTH, Math.round(orig.width + dx));
        if (dir.includes('w')) {
          const nw = Math.max(CURE_CONSTANTS.LEAF_MIN_WIDTH, Math.round(orig.width - dx));
          x = orig.x + (orig.width - nw);
          width = nw;
        }
        if (dir.includes('s')) {
          height = Math.max(CURE_CONSTANTS.LEAF_MIN_HEIGHT, Math.round(origH + dy));
          isAutoHeight = false;
        }
        updatePlacement(placementId, { x, width, height, isAutoHeight });
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [updatePlacement]
  );

  const handleStartResizeFolio = useCallback(
    (e: React.PointerEvent, folioId: string) => {
      const orig = useVaultStore.getState().folios.get(folioId);
      if (!orig) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const onMove = (ev: PointerEvent): void => {
        const cam = cameraStore.getState();
        updateFolio(folioId, {
          width: Math.max(240, Math.round(orig.width + (ev.clientX - startX) / cam.zoom)),
          height: Math.max(140, Math.round(orig.height + (ev.clientY - startY) / cam.zoom))
        });
      };
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [updateFolio]
  );

  const dotGrid = useMemo(() => computeDotGrid(zoomUi), [zoomUi]);
  const patternId = `cure-dots-${deskId}`;
  const isLargeZoom = zoomUi <= 0.28;

  const cursorClass =
    tool === 'grab'
      ? 'cursor-grab active:cursor-grabbing'
      : tool === 'leaf' || tool === 'folio' || tool === 'thread-ref' || tool === 'thread-spine'
        ? 'cursor-crosshair'
        : 'cursor-default';

  const stepZoom = (delta: number): void => {
    const cam = cameraStore.getState();
    const nextZoom = Math.max(
      CURE_CONSTANTS.MIN_ZOOM,
      Math.min(CURE_CONSTANTS.MAX_ZOOM, Math.round((cam.zoom + delta) * 20) / 20)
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
  };

  return (
    <div
      ref={containerRef}
      className={`relative h-full w-full overflow-hidden bg-canvas select-none ${cursorClass}`}
      onPointerDown={handleCanvasPointerDown}
      onContextMenu={(e) => e.preventDefault()}
      onDoubleClick={(e) => {
        if (e.target !== containerRef.current) return;
        const w = screenToWorld(e.clientX, e.clientY);
        createLeafOnDesk(deskId, { x: w.x - 150, y: w.y - 36, focus: true });
      }}
    >
      {/* Adaptive SVG dual-layer dot grid (hidden by default; zero-reconcile pan via patternTransform) */}
      {showDotGrid && (
        <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden="true">
          <defs>
            <pattern
              ref={patternRef}
              id={patternId}
              width={dotGrid.screenSpacing}
              height={dotGrid.screenSpacing}
              patternUnits="userSpaceOnUse"
              patternTransform={`translate(${cameraStore.getState().x}, ${cameraStore.getState().y})`}
            >
              <circle cx={0.5} cy={0.5} r={dotGrid.primaryRadius} fill="var(--grid-dot)" />
              {dotGrid.secondaryOpacity > 0.02 && (
                <>
                  <circle
                    cx={dotGrid.screenSpacing / 2 + 0.5}
                    cy={0.5}
                    r={dotGrid.secondaryRadius}
                    fill="var(--grid-dot)"
                    fillOpacity={dotGrid.secondaryOpacity}
                  />
                  <circle
                    cx={0.5}
                    cy={dotGrid.screenSpacing / 2 + 0.5}
                    r={dotGrid.secondaryRadius}
                    fill="var(--grid-dot)"
                    fillOpacity={dotGrid.secondaryOpacity}
                  />
                  <circle
                    cx={dotGrid.screenSpacing / 2 + 0.5}
                    cy={dotGrid.screenSpacing / 2 + 0.5}
                    r={dotGrid.secondaryRadius}
                    fill="var(--grid-dot)"
                    fillOpacity={dotGrid.secondaryOpacity}
                  />
                </>
              )}
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill={`url(#${patternId})`} />
        </svg>
      )}

      {/* World transform root — 2D translate + scale, NO will-change so zoomed text stays razor sharp */}
      <div
        ref={worldRef}
        className="pointer-events-auto absolute top-0 left-0 origin-top-left"
        style={{
          transform: `translate(${cameraStore.getState().x}px, ${cameraStore.getState().y}px) scale(${cameraStore.getState().zoom})`
        }}
      >
        {folios.map((f) => (
          <FolioGroup
            key={f.id}
            folio={f}
            childCount={childCountByFolio.get(f.id) ?? 0}
            zoom={zoomUi}
            onStartDrag={handleStartDragFolio}
            onStartResize={handleStartResizeFolio}
          />
        ))}

        <ThreadLayer
          threads={threads}
          placements={allPlacements}
          folios={allFolios}
          zoom={zoomUi}
        />

        {visiblePlacements.map((p) => (
          <PlacementCard
            key={p.id}
            placement={p}
            isHydrated={hydratedIds.has(p.id) || placements.length <= 24}
            isLargeZoom={isLargeZoom}
            onStartDrag={handleStartDragPlacement}
            onStartResize={handleStartResizePlacement}
            onThreadClick={handleThreadClick}
          />
        ))}

        {/* Smart snap guides */}
        {guides.length > 0 && (
          <svg
            className="pointer-events-none absolute top-0 left-0 overflow-visible"
            width={1}
            height={1}
            style={{ zIndex: 20000 }}
          >
            {guides.map((g, idx) =>
              g.axis === 'x' ? (
                <line
                  key={idx}
                  x1={g.position}
                  y1={g.start}
                  x2={g.position}
                  y2={g.end}
                  stroke="var(--accent-seal)"
                  strokeWidth={1 / zoomUi}
                  strokeDasharray={g.kind === 'align' ? `${4 / zoomUi} ${3 / zoomUi}` : undefined}
                />
              ) : (
                <line
                  key={idx}
                  x1={g.start}
                  y1={g.position}
                  x2={g.end}
                  y2={g.position}
                  stroke="var(--accent-seal)"
                  strokeWidth={1 / zoomUi}
                  strokeDasharray={g.kind === 'align' ? `${4 / zoomUi} ${3 / zoomUi}` : undefined}
                />
              )
            )}
          </svg>
        )}

        {/* Marquee selection box */}
        {marquee && (
          <div
            className="pointer-events-none absolute rounded-[2px]"
            style={{
              left: marquee.x,
              top: marquee.y,
              width: marquee.width,
              height: marquee.height,
              zIndex: 20001,
              backgroundColor: 'var(--accent-indigo-soft)',
              border: `${1 / zoomUi}px solid var(--accent-indigo)`
            }}
          />
        )}
      </div>

      {/* Empty Desk gentle prompt */}
      {placements.length === 0 && folios.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center text-ink-muted">
          <p className="text-[15px] font-medium text-ink-secondary">案台尚空</p>
          <p className="mt-1 text-[13px]">双击空白处或按 N 新建第一张卡片，随后可一键投影为连续文卷</p>
        </div>
      )}

      <DeskToolbar />
      <SelectionBar deskId={deskId} />

      {showMinimap && (
        <Minimap
          placements={visiblePlacements}
          folios={folios}
          containerSize={containerSize}
          onCommitCamera={commitCamera}
        />
      )}

      {/* Subtle zoom pill */}
      <div
        className="cure-elevated cure-focus-fade cure-no-print cure-tabular absolute right-3.5 bottom-3 flex items-center gap-0.5 rounded-[var(--radius-sm)] px-1 py-0.5 text-[11.5px] text-ink-secondary"
        style={{ zIndex: 'var(--z-rail)' }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          title="缩小"
          className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)]"
          onClick={() => stepZoom(-0.1)}
        >
          <Minus size={12.5} />
        </button>
        <button
          type="button"
          title="重置为 100%"
          className="cure-wash min-w-[42px] rounded-[var(--radius-xs)] px-1 py-0.5 text-center"
          onClick={() => animateCameraTo({ ...cameraStore.getState(), zoom: 1 }, 200)}
        >
          {Math.round(zoomUi * 100)}%
        </button>
        <button
          type="button"
          title="放大"
          className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)]"
          onClick={() => stepZoom(0.1)}
        >
          <Plus size={12.5} />
        </button>
      </div>
    </div>
  );
}

import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Eraser, Maximize, Minus, PenTool, Plus, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import {
  CURE_CONSTANTS,
  classifyFile,
  computeDotGrid,
  computeSnap,
  decodeTextBuffer,
  formatFileSize,
  importJsonCanvasToDesk,
  isProbableJsonCanvas,
  normalizeExternalUrl,
  parseVideoEmbedUrl,
  rectContains,
  rectsIntersect,
  signedViewportDistance,
  unionRects,
  type Folio,
  type InkPoint,
  type InkStroke,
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
import { desktopApi, isElectronEnv } from '../../store/api';
import { uint8ToBase64 } from '../../store/ydocHub';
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
import { INK_COLORS, INK_SIZES } from './inkPalette';
import { MacroCanvasLayer } from './MacroCanvasLayer';

const InkLayer = lazy(() => import('./InkLayer').then((m) => ({ default: m.InkLayer })));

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
  const [draftInk, setDraftInk] = useState<InkPoint[] | null>(null);
  const draftInkRef = useRef<InkPoint[] | null>(null);
  const [isDragOverFiles, setIsDragOverFiles] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [hydratedIds, setHydratedIds] = useState<ReadonlySet<string>>(() => new Set());
  const wheelCommitTimerRef = useRef<number | null>(null);
  const [cullTick, setCullTick] = useState(0);
  const macroModeRef = useRef(false);
  const [macroMode, setMacroMode] = useState(false);
  const lruRef = useRef<string[]>([]);
  const hydrateTimerRef = useRef<number | null>(null);

  const placementIdSet = useVaultStore((s) => s.placementIdsByDesk.get(deskId));
  const folioIdSet = useVaultStore((s) => s.folioIdsByDesk.get(deskId));
  const threadIdSet = useVaultStore((s) => s.threadIdsByDesk.get(deskId));
  const inkIdSet = useVaultStore((s) => s.inkStrokeIdsByDesk.get(deskId));
  const allPlacements = useVaultStore((s) => s.placements);
  const allFolios = useVaultStore((s) => s.folios);
  const allThreads = useVaultStore((s) => s.threads);
  const allInkStrokes = useVaultStore((s) => s.inkStrokes);
  const allLeaves = useVaultStore((s) => s.leaves);
  const selectedPlacementIds = useUiStore((s) => s.selectedPlacementIds);
  const selectedFolioIds = useUiStore((s) => s.selectedFolioIds);
  const focusingPlacementId = useUiStore((s) => s.focusingPlacementId);
  const requestFitView = useUiStore((s) => s.requestFitView);
  const saveDeskViewport = useVaultStore((s) => s.saveDeskViewport);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const createInteractiveLeaf = useVaultStore((s) => s.createInteractiveLeaf);
  const addInkStroke = useVaultStore((s) => s.addInkStroke);
  const removeInkStroke = useVaultStore((s) => s.removeInkStroke);
  const clearDeskInk = useVaultStore((s) => s.clearDeskInk);
  const createFolio = useVaultStore((s) => s.createFolio);
  const createThread = useVaultStore((s) => s.createThread);
  const batchMoveObjects = useVaultStore((s) => s.batchMoveObjects);
  const updatePlacement = useVaultStore((s) => s.updatePlacement);
  const updateFolio = useVaultStore((s) => s.updateFolio);

  const tool = useUiStore((s) => s.tool);
  const setTool = useUiStore((s) => s.setTool);
  const inkColor = useUiStore((s) => s.inkColor);
  const setInkColor = useUiStore((s) => s.setInkColor);
  const inkSize = useUiStore((s) => s.inkSize);
  const setInkSize = useUiStore((s) => s.setInkSize);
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

  const inkStrokes = useMemo(() => {
    if (!inkIdSet) return [] as InkStroke[];
    const out: InkStroke[] = [];
    for (const id of inkIdSet) {
      const k = allInkStrokes.get(id);
      if (k) out.push(k);
    }
    return out;
  }, [inkIdSet, allInkStrokes]);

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

  // Auto-breathing minimum bounds so cards inside a group never awkwardly poke out the bottom/right edge
  const folioAutoBounds = useMemo(() => {
    const m = new Map<string, { minWidth: number; minHeight: number }>();
    for (const p of visiblePlacements) {
      if (!p.folioId) continue;
      const f = allFolios.get(p.folioId);
      if (!f || f.isCollapsed) continue;
      const reqW = p.x + p.width - f.x + 28;
      const reqH = p.y + effectivePlacementHeight(p) - f.y + 28;
      const cur = m.get(p.folioId);
      if (!cur) {
        m.set(p.folioId, { minWidth: reqW, minHeight: reqH });
      } else {
        if (reqW > cur.minWidth) cur.minWidth = reqW;
        if (reqH > cur.minHeight) cur.minHeight = reqH;
      }
    }
    return m;
  }, [visiblePlacements, allFolios]);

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
      const isMacro = desk.viewport.zoom <= 0.28;
      macroModeRef.current = isMacro;
      setMacroMode(isMacro);
    }
    lruRef.current = [];
    setHydratedIds(new Set());
    setCullTick((t) => t + 1);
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
    let lastCullX = cameraStore.getState().x;
    let lastCullY = cameraStore.getState().y;
    const apply = (cam: Viewport): void => {
      const world = worldRef.current;
      if (world) {
        world.style.transform = `translate(${cam.x}px, ${cam.y}px) scale(${cam.zoom})`;
      }
      const pat = patternRef.current;
      if (pat) {
        pat.setAttribute('patternTransform', `translate(${cam.x}, ${cam.y})`);
      }
      // Hysteresis switch for seamless hybrid LOD macro canvas mode
      const prevMacro = macroModeRef.current;
      const nextMacro = prevMacro ? cam.zoom <= 0.32 : cam.zoom <= 0.28;
      if (nextMacro !== prevMacro) {
        macroModeRef.current = nextMacro;
        setMacroMode(nextMacro);
      }
      if (Math.abs(cam.zoom - lastZoom) > 0.002) {
        lastZoom = cam.zoom;
        setZoomUi(cam.zoom);
      }
      // Only trigger viewport-culling re-slice when desk is large and camera moved noticeably
      if (
        !macroModeRef.current &&
        (Math.abs(cam.x - lastCullX) > 140 || Math.abs(cam.y - lastCullY) > 140)
      ) {
        lastCullX = cam.x;
        lastCullY = cam.y;
        const count = useVaultStore.getState().placementIdsByDesk.get(deskId)?.size ?? 0;
        if (count > 120) setCullTick((t) => t + 1);
      }
    };
    apply(cameraStore.getState());
    return cameraStore.subscribe(apply);
  }, [deskId]);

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
      const middleHeld = (e.buttons & 4) !== 0;
      const isZoomGesture = e.ctrlKey || e.metaKey || middleHeld;
      // Allow native vertical scrolling inside overflowing scrollable elements (e.g. expanded code cards, textareas)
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
        setCameraImmediate({
          ...cam,
          x: cam.x - (dy || dx)
        });
      } else {
        setCameraImmediate({
          ...cam,
          x: cam.x - dx,
          y: cam.y - dy
        });
      }
      if (wheelCommitTimerRef.current !== null) {
        window.clearTimeout(wheelCommitTimerRef.current);
      }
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
  }, [commitCamera, containerSize.height]);

  const startPan = (e: React.PointerEvent, opts?: { clearOnClick?: boolean }): void => {
    const startX = e.clientX;
    const startY = e.clientY;
    const startCam = { ...cameraStore.getState() };
    const pointerId = e.pointerId;
    const host = containerRef.current;
    let moved = false;

    try {
      host?.setPointerCapture(pointerId);
    } catch {
      // ignore if capture is unavailable
    }
    setIsPanning(true);
    document.body.style.cursor = 'grabbing';

    const onMove = (ev: PointerEvent): void => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 3) moved = true;
      interactionClock.mark();
      setCameraImmediate({
        zoom: startCam.zoom,
        x: startCam.x + dx,
        y: startCam.y + dy
      });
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
      if (moved) {
        commitCamera();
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
    if (e.button === 1) {
      e.preventDefault();
      startMiddleDragZoom(e);
      return;
    }
    if ((e.button === 0 && tool === 'grab') || e.button === 2) {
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
      // Spawn on pointerup so the release event doesn't land inside the newly mounted null-origin iframe
      const spawnX = world.x - 160;
      const spawnY = world.y - 80;
      setTool('select');
      window.addEventListener(
        'pointerup',
        () => {
          createInteractiveLeaf(deskId, { x: spawnX, y: spawnY, templateId: 'budget-calc' });
        },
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
        if (pts && pts.length >= 2) {
          addInkStroke(deskId, { points: pts, color: inkColor, size: inkSize });
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
      return;
    }

    if (tool === 'eraser') {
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

    // Default left-drag on empty canvas pans the whiteboard smoothly; hold Shift to marquee-select
    if (!e.shiftKey) {
      e.preventDefault();
      startPan(e, { clearOnClick: true });
      return;
    }

    // Shift + drag: Marquee selection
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
        window.removeEventListener('pointercancel', onUp);
        window.removeEventListener('blur', onUp);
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
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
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
    [deskId, selectSingleFolio, batchMoveObjects]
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
    [updatePlacement]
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
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
      window.addEventListener('blur', onUp);
    },
    [updateFolio]
  );

  const dotGrid = useMemo(() => computeDotGrid(zoomUi), [zoomUi]);
  const patternId = `cure-dots-${deskId}`;
  const isLargeZoom = zoomUi <= 0.28;

  // True near-field viewport culling for large desks (>120 placements) & instant macro guard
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

    // If too many cards still pack into one near-field frame, defer to MacroCanvasLayer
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

  const handleMacroDoubleClick = (w: { x: number; y: number }): boolean => {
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
  };

  const cursorClass = isPanning
    ? 'cursor-grabbing'
    : tool === 'grab' || tool === 'select'
      ? 'cursor-grab active:cursor-grabbing'
      : tool === 'leaf' || tool === 'widget' || tool === 'folio' || tool === 'thread-ref' || tool === 'thread-spine' || tool === 'ink' || tool === 'eraser'
        ? 'cursor-crosshair'
        : 'cursor-default';

  const stepZoom = (delta: number): void => {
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
  };

  const handleDragOverFiles = (e: React.DragEvent<HTMLDivElement>): void => {
    if (!e.dataTransfer.types.includes('Files') && !e.dataTransfer.types.includes('text/uri-list')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!isDragOverFiles) setIsDragOverFiles(true);
  };

  const handleDragLeaveFiles = (e: React.DragEvent<HTMLDivElement>): void => {
    if (!containerRef.current?.contains(e.relatedTarget as Node | null)) {
      setIsDragOverFiles(false);
    }
  };

  const importFilesToDesk = useCallback(
    async (files: File[], dropWorld: { x: number; y: number }): Promise<void> => {
      const vs = useVaultStore.getState();
      let cardOffset = 0;

      for (const file of files) {
        const lower = file.name.toLowerCase();
        const info = classifyFile(file.name, file.type);
        const x = Math.round(dropWorld.x - 160 + cardOffset);
        const y = Math.round(dropWorld.y - 40 + cardOffset);
        cardOffset += 28;

        try {
          // 1. JSON Canvas (.canvas, or .json that actually matches JSON Canvas shape) -> import as whiteboard
          if (lower.endsWith('.canvas') || lower.endsWith('.json')) {
            if (file.size <= 5 * 1024 * 1024) {
              const rawBytes = new Uint8Array(await file.arrayBuffer());
              const text = decodeTextBuffer(rawBytes);
              if (lower.endsWith('.canvas') || isProbableJsonCanvas(text)) {
                const stem = file.name.replace(/\.(canvas|json)$/i, '').trim() || '导入的白板';
                const bundle = importJsonCanvasToDesk(text, stem);
                const imported = vs.importDeskBundle(bundle);
                toast.success(`已导入白板「${imported.title}」（${bundle.leaves.length} 张卡片）`);
                continue;
              }
            }
          }

          // 2. Markdown (.md / .markdown) -> editable note card right on the whiteboard
          if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
            if (file.size > 5 * 1024 * 1024) {
              toast.error(`${file.name} 超过 5 MiB 文本卡片限制`);
              continue;
            }
            const text = decodeTextBuffer(new Uint8Array(await file.arrayBuffer()));
            const stem = file.name.replace(/\.(md|markdown)$/i, '').trim();
            const initialMd = text.trim() || (stem ? `## ${stem}` : '');
            createLeafOnDesk(deskId, { x, y, initialMd });
            toast.success(`已放入白板卡片「${stem || file.name}」`);
            continue;
          }

          // 3. Universal file -> save to CAS blobs & turn into a first-class whiteboard card (NEVER reject!)
          if (file.size > 128 * 1024 * 1024) {
            toast.error(`${file.name} 超过 128 MiB 拖放上限（大 PDF 可在书摘点击「导入文档」流式导入）`);
            continue;
          }
          const rawBuf = await file.arrayBuffer();
          const rawBytes = new Uint8Array(rawBuf);
          const meta = await desktopApi.saveBlobBytes({
            filename: file.name,
            mime: info.mime,
            base64: uint8ToBase64(rawBytes)
          });

          const stem = file.name.replace(/\.[^.]+$/, '').trim() || file.name;

          if (info.assetType === 'image') {
            const created = createLeafOnDesk(deskId, {
              x,
              y,
              width: 340,
              title: stem,
              initialMd: `## ${stem}\n\n> 图片：${file.name}（${formatFileSize(meta.size)}）`,
              plainText: `${stem}\n${file.name}`,
              kind: 'asset',
              tags: ['图片'],
              widgetData: {
                assetType: 'image',
                blobId: meta.blobId,
                filename: file.name,
                mime: info.mime,
                size: meta.size,
                ext: info.ext,
                formatLabel: info.formatLabel,
                caption: ''
              }
            });
            toast.success(`已放入图片卡片「${stem}」`);
            // Silent background WinRT OCR on Windows so screenshots/photos are searchable in Ctrl+K
            if (isElectronEnv && info.ext !== 'svg' && info.ext !== 'ico') {
              void desktopApi
                .ocrImageBlob(meta.blobId)
                .then((ocrRes) => {
                  if (ocrRes.ok && ocrRes.text.trim()) {
                    const latest = useVaultStore.getState().leaves.get(created.leaf.id);
                    if (!latest) return;
                    const cap = typeof latest.widgetData.caption === 'string' ? latest.widgetData.caption : '';
                    useVaultStore.getState().updateAssetLeaf(created.leaf.id, {
                      widgetData: { ocrText: ocrRes.text.trim() },
                      plainText: [latest.title, file.name, cap, ocrRes.text.trim()].filter(Boolean).join('\n')
                    });
                  }
                })
                .catch(() => {});
            }
          } else if (info.assetType === 'video' || info.assetType === 'audio') {
            createLeafOnDesk(deskId, {
              x,
              y,
              width: info.assetType === 'video' ? 380 : 320,
              title: stem,
              initialMd: `## ${stem}\n\n> ${info.assetType === 'video' ? '视频' : '音频'}：${file.name}（${formatFileSize(meta.size)}）`,
              plainText: `${stem}\n${file.name}`,
              kind: 'asset',
              tags: [info.assetType === 'video' ? '视频' : '音频'],
              widgetData: {
                assetType: info.assetType,
                blobId: meta.blobId,
                filename: file.name,
                mime: info.mime,
                size: meta.size,
                ext: info.ext,
                formatLabel: info.formatLabel,
                caption: ''
              }
            });
            toast.success(`已放入${info.assetType === 'video' ? '视频' : '音频'}卡片「${stem}」`);
          } else if (info.assetType === 'pdf') {
            const src = vs.createSource({
              kind: 'pdf',
              title: stem,
              blobId: meta.blobId,
              excerpt: formatFileSize(meta.size),
              siteName: file.name
            });
            createLeafOnDesk(deskId, {
              x,
              y,
              width: 320,
              title: src.title,
              initialMd: `## ${src.title}\n\n> PDF 文献：${file.name}（${formatFileSize(meta.size)}）`,
              plainText: `${src.title}\n${file.name}`,
              sourceId: src.id,
              kind: 'asset',
              tags: ['PDF'],
              widgetData: {
                assetType: 'pdf',
                blobId: meta.blobId,
                filename: file.name,
                mime: 'application/pdf',
                size: meta.size,
                ext: '.pdf',
                formatLabel: 'PDF',
                sourceId: src.id,
                caption: ''
              }
            });
            toast.success(`已放入 PDF 卡片「${src.title}」，并同步加入书摘`, {
              action: {
                label: '打开阅读',
                onClick: () => useUiStore.getState().openSource(src.id)
              }
            });
          } else if (info.assetType === 'document' && info.canOpenInReadingHub) {
            const parsed = await desktopApi.parseDocumentBlob({
              blobId: meta.blobId,
              filename: file.name,
              mime: info.mime
            });
            const src = vs.createSource({
              kind: parsed.sourceKind,
              title: parsed.title,
              blobId: meta.blobId,
              contentHtml: parsed.contentHtml,
              contentMd: parsed.contentMd,
              excerpt: parsed.excerpt,
              pageCount: parsed.pageCount,
              author: parsed.author,
              siteName: file.name
            });
            createLeafOnDesk(deskId, {
              x,
              y,
              width: 340,
              title: src.title,
              initialMd: `## ${src.title}\n\n> ${parsed.formatLabel} 文档：${file.name}（${formatFileSize(meta.size)}）\n\n${parsed.excerpt}`,
              plainText: `${src.title}\n${file.name}\n${parsed.plainText.slice(0, 4000)}`,
              sourceId: src.id,
              kind: 'asset',
              tags: [parsed.formatLabel],
              widgetData: {
                assetType: 'document',
                blobId: meta.blobId,
                filename: file.name,
                mime: info.mime,
                size: meta.size,
                ext: info.ext,
                formatLabel: parsed.formatLabel,
                pageCount: parsed.pageCount,
                sourceId: src.id,
                previewText: parsed.excerpt,
                caption: ''
              }
            });
            toast.success(`已放入 ${parsed.formatLabel} 卡片「${src.title}」，并同步加入书摘`, {
              action: {
                label: '打开阅读',
                onClick: () => useUiStore.getState().openSource(src.id)
              }
            });
          } else if (info.assetType === 'code') {
            const fullText = decodeTextBuffer(rawBytes);
            const preview = fullText.slice(0, 12000);
            createLeafOnDesk(deskId, {
              x,
              y,
              width: 380,
              title: file.name,
              initialMd: `## ${file.name}\n\n\`\`\`${info.language || ''}\n${preview.slice(0, 2000)}\n\`\`\``,
              plainText: `${file.name}\n${preview.slice(0, 4000)}`,
              kind: 'asset',
              tags: ['代码', (info.language || info.formatLabel).toUpperCase()],
              widgetData: {
                assetType: 'code',
                blobId: meta.blobId,
                filename: file.name,
                mime: info.mime,
                size: meta.size,
                ext: info.ext,
                formatLabel: info.formatLabel,
                language: info.language || info.formatLabel.toLowerCase(),
                previewText: preview,
                caption: ''
              }
            });
            toast.success(`已放入代码卡片「${file.name}」`);
          } else {
            createLeafOnDesk(deskId, {
              x,
              y,
              width: 300,
              title: file.name,
              initialMd: `## ${file.name}\n\n> 附件：${file.name}（${formatFileSize(meta.size)}）`,
              plainText: `${file.name}\n${info.formatLabel}`,
              kind: 'asset',
              tags: ['附件'],
              widgetData: {
                assetType: 'file',
                blobId: meta.blobId,
                filename: file.name,
                mime: info.mime,
                size: meta.size,
                ext: info.ext,
                formatLabel: info.formatLabel,
                caption: ''
              }
            });
            toast.success(`已放入文件卡片「${file.name}」`);
          }
        } catch (err) {
          toast.error(`导入 ${file.name} 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
    [createLeafOnDesk, deskId]
  );

  const getViewportCenterWorld = useCallback((): { x: number; y: number } => {
    const cam = cameraStore.getState();
    const rect = containerRef.current?.getBoundingClientRect();
    return {
      x: ((rect?.width ?? window.innerWidth) / 2 - cam.x) / cam.zoom,
      y: ((rect?.height ?? window.innerHeight) / 2 - cam.y) / cam.zoom
    };
  }, []);

  const insertUrlToDesk = useCallback(
    (rawUrl: string, worldPos: { x: number; y: number }): void => {
      const normalized = normalizeExternalUrl(rawUrl);
      if (!normalized) {
        toast.error('链接格式无效');
        return;
      }
      const videoEmbed = parseVideoEmbedUrl(normalized);
      const width = videoEmbed ? 420 : 320;
      const created = createLeafOnDesk(deskId, {
        x: Math.round(worldPos.x - width / 2),
        y: Math.round(worldPos.y - (videoEmbed ? 120 : 45)),
        width,
        title: normalized,
        initialMd: `## ${normalized}\n\n[${normalized}](${normalized})`,
        plainText: normalized,
        kind: 'asset',
        tags: [videoEmbed ? '视频' : '链接'],
        widgetData: {
          assetType: 'bookmark',
          url: normalized,
          formatLabel: videoEmbed ? videoEmbed.label : 'LINK',
          previewText: '',
          caption: ''
        }
      });
      toast.success(videoEmbed ? `已放入 ${videoEmbed.label} 视频卡片` : '已放入网页链接卡片');
      if (isElectronEnv && videoEmbed?.provider !== 'direct') {
        void desktopApi
          .clipWebUrl(normalized)
          .then((clipped) => {
            if (!clipped.title) return;
            useVaultStore.getState().updateAssetLeaf(created.leaf.id, {
              title: clipped.title,
              plainText: `${clipped.title}\n${normalized}\n${clipped.excerpt}`,
              contentMd: `## ${clipped.title}\n\n[${clipped.title}](${normalized})\n\n${clipped.excerpt}`,
              widgetData: { previewText: clipped.excerpt }
            });
          })
          .catch(() => {});
      }
    },
    [createLeafOnDesk, deskId]
  );

  const handleDropFiles = async (e: React.DragEvent<HTMLDivElement>): Promise<void> => {
    const dt = e.dataTransfer;
    if (dt.files && dt.files.length > 0) {
      e.preventDefault();
      setIsDragOverFiles(false);
      await importFilesToDesk(Array.from(dt.files), screenToWorld(e.clientX, e.clientY));
      return;
    }
    const droppedUrl = (dt.getData('text/uri-list') || dt.getData('text/plain') || '').trim();
    if (/^https?:\/\/\S+$/i.test(droppedUrl)) {
      e.preventDefault();
      setIsDragOverFiles(false);
      insertUrlToDesk(droppedUrl, screenToWorld(e.clientX, e.clientY));
    }
  };

  // Universal Ctrl+V paste onto whiteboard (screenshots, copied files, or http/https URLs)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent): void => {
      const ui = useUiStore.getState();
      if (ui.page !== 'desk' || ui.settingsOpen || ui.commandPaletteOpen || ui.focusingPlacementId) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable ||
          target.closest('[contenteditable="true"]'))
      ) {
        return;
      }
      const cd = e.clipboardData;
      if (!cd) return;

      const pastedFiles: File[] = [];
      if (cd.files && cd.files.length > 0) {
        pastedFiles.push(...Array.from(cd.files));
      } else if (cd.items) {
        for (const item of Array.from(cd.items)) {
          if (item.kind === 'file') {
            const f = item.getAsFile();
            if (f) pastedFiles.push(f);
          }
        }
      }

      const centerWorld = getViewportCenterWorld();

      if (pastedFiles.length > 0) {
        e.preventDefault();
        const namedFiles = pastedFiles.map((f, idx) => {
          if (f.name && f.name !== 'image.png') return f;
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const ext = f.type === 'image/jpeg' ? 'jpg' : f.type === 'image/webp' ? 'webp' : 'png';
          return new File([f], `剪贴板图片-${stamp}${idx > 0 ? `-${idx + 1}` : ''}.${ext}`, {
            type: f.type || 'image/png'
          });
        });
        void importFilesToDesk(namedFiles, centerWorld);
        return;
      }

      const pastedText = (cd.getData('text/plain') || '').trim();
      if (/^https?:\/\/\S+$/i.test(pastedText)) {
        e.preventDefault();
        insertUrlToDesk(pastedText, centerWorld);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [getViewportCenterWorld, importFilesToDesk, insertUrlToDesk]);

  return (
    <div
      ref={containerRef}
      className={`cure-canvas-surface relative h-full w-full overflow-hidden select-none ${cursorClass}`}
      onMouseDown={(e) => {
        // Prevent Windows Chromium's middle-click 4-way autoscroll indicator
        if (e.button === 1) e.preventDefault();
      }}
      onPointerDown={handleCanvasPointerDown}
      onDragOver={handleDragOverFiles}
      onDragLeave={handleDragLeaveFiles}
      onDrop={(e) => void handleDropFiles(e)}
      onContextMenu={(e) => e.preventDefault()}
      onDoubleClick={(e) => {
        const target = e.target as HTMLElement | null;
        if (target !== containerRef.current && !target?.hasAttribute('data-folio-id')) return;
        const w = screenToWorld(e.clientX, e.clientY);
        if (isMacroActive && handleMacroDoubleClick(w)) return;
        createLeafOnDesk(deskId, { x: w.x - 150, y: w.y - 36, focus: true });
      }}
    >
      {/* External file drop overlay */}
      {isDragOverFiles && (
        <div
          className="pointer-events-none absolute inset-3 flex items-center justify-center rounded-[var(--radius-lg)] border-2 border-dashed border-[var(--accent-seal)] bg-[var(--surface-overlay)]"
          style={{ zIndex: 'var(--z-popover)' }}
        >
          <div className="flex items-center gap-2 rounded-full bg-paper px-5 py-2.5 text-[13.5px] font-medium text-ink shadow-md">
            <Upload size={16} className="text-[var(--accent-seal)]" />
            松开即可变成白板卡片（支持任意文件与链接）
          </div>
        </div>
      )}

      {/* Adaptive SVG dual-layer dot grid (gentle spatial reference; zero-reconcile pan via patternTransform) */}
      {showDotGrid && (
        <svg className="pointer-events-none absolute inset-0 h-full w-full opacity-55" aria-hidden="true">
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

      {/* Seamless single-canvas macro LOD layer when zoomed out or densely packed */}
      {isMacroActive && (
        <MacroCanvasLayer
          deskId={deskId}
          containerSize={containerSize}
          placements={visiblePlacements}
          folios={folios}
          threads={threads}
          collapsedFolioIds={collapsedFolioIds}
          allPlacements={allPlacements}
          allFolios={allFolios}
          leaves={allLeaves}
        />
      )}

      {/* World transform root — 2D translate + scale, NO will-change so zoomed text stays razor sharp */}
      <div
        ref={worldRef}
        className="pointer-events-auto absolute top-0 left-0 origin-top-left"
        style={{
          transform: `translate(${cameraStore.getState().x}px, ${cameraStore.getState().y}px) scale(${cameraStore.getState().zoom})`
        }}
      >
        {!isMacroActive && (
          <div style={{ pointerEvents: tool === 'ink' || tool === 'eraser' || tool === 'grab' || isPanning ? 'none' : undefined }}>
            {mountedFolios.map((f) => {
              const autoB = folioAutoBounds.get(f.id);
              return (
                <FolioGroup
                  key={f.id}
                  folio={f}
                  childCount={childCountByFolio.get(f.id) ?? 0}
                  minWidth={autoB?.minWidth}
                  minHeight={autoB?.minHeight}
                  zoom={zoomUi}
                  onStartDrag={handleStartDragFolio}
                  onStartResize={handleStartResizeFolio}
                />
              );
            })}

            <ThreadLayer
              threads={threads}
              placements={allPlacements}
              folios={allFolios}
              zoom={zoomUi}
              viewportRect={cullViewportRect}
            />

            {mountedPlacements.map((p) => (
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
          </div>
        )}

        {(inkStrokes.length > 0 || tool === 'ink' || tool === 'eraser') && (
          <Suspense fallback={null}>
            <InkLayer
              strokes={inkStrokes}
              draftPoints={draftInk}
              draftColor={inkColor}
              draftSize={inkSize}
              eraserActive={tool === 'eraser'}
              onEraseStroke={removeInkStroke}
            />
          </Suspense>
        )}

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
          <p className="text-[15px] font-medium text-ink-secondary">白板还是空的</p>
          <p className="mt-1 text-[13px]">双击空白处、按 N 新建卡片，或直接拖入任意文件 / 粘贴截图与链接</p>
        </div>
      )}

      <DeskToolbar
        onImportFiles={(files) => void importFilesToDesk(files, getViewportCenterWorld())}
        onInsertUrl={(url) => insertUrlToDesk(url, getViewportCenterWorld())}
      />
      {(tool === 'ink' || tool === 'eraser') && (
        <div
          className="cure-elevated cure-pop-in cure-no-print absolute top-3.5 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full px-3 py-1.5 text-[12px] text-ink-secondary"
          style={{ zIndex: 'var(--z-rail)' }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            aria-label="画笔"
            aria-pressed={tool === 'ink'}
            onClick={() => setTool('ink')}
            className="cure-wash rounded-full p-1"
            style={{ color: tool === 'ink' ? 'var(--accent-seal)' : undefined }}
          >
            <PenTool size={13.5} />
          </button>
          <button
            type="button"
            aria-label="橡皮擦"
            aria-pressed={tool === 'eraser'}
            onClick={() => setTool('eraser')}
            className="cure-wash rounded-full p-1"
            style={{ color: tool === 'eraser' ? 'var(--accent-seal)' : undefined }}
          >
            <Eraser size={13.5} />
          </button>
          <div className="h-3.5 w-px bg-[var(--hairline-strong)]" />
          <div className="flex items-center gap-1.5">
            {INK_COLORS.map((c) => (
              <button
                key={c.id}
                type="button"
                aria-label={c.label}
                aria-pressed={inkColor === c.value}
                onClick={() => {
                  setInkColor(c.value);
                  if (tool === 'eraser') setTool('ink');
                }}
                className="h-4 w-4 rounded-full"
                style={{
                  backgroundColor: c.value,
                  boxShadow: inkColor === c.value ? '0 0 0 2px var(--surface-paper), 0 0 0 3.5px var(--accent-seal)' : undefined
                }}
              />
            ))}
          </div>
          <div className="h-3.5 w-px bg-[var(--hairline-strong)]" />
          <div className="flex items-center gap-1">
            {INK_SIZES.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-label={`笔触${s.label}`}
                aria-pressed={inkSize === s.value}
                onClick={() => setInkSize(s.value)}
                className="cure-wash rounded-full px-1.5 py-0.5 text-[11px]"
                style={{
                  backgroundColor: inkSize === s.value ? 'var(--wash-hover)' : undefined,
                  color: inkSize === s.value ? 'var(--ink-primary)' : undefined
                }}
              >
                {s.label}
              </button>
            ))}
          </div>
          {inkStrokes.length > 0 && (
            <>
              <div className="h-3.5 w-px bg-[var(--hairline-strong)]" />
              <button
                type="button"
                title="清空当前白板手绘"
                aria-label="清空当前白板手绘"
                onClick={() => clearDeskInk(deskId)}
                className="cure-wash rounded-full p-1 text-ink-muted hover:text-[var(--sem-danger)]"
              >
                <Trash2 size={13} />
              </button>
            </>
          )}
        </div>
      )}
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
        className="cure-elevated cure-focus-fade cure-no-print cure-tabular absolute right-3.5 bottom-3 flex items-center gap-0.5 rounded-[var(--radius-sm)] px-1 py-0.5 text-[11.5px] text-ink-secondary opacity-80 transition-opacity hover:opacity-100"
        style={{ zIndex: 'var(--z-rail)' }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          title="全局居中 (Shift+1)"
          aria-label="全局居中"
          className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)]"
          onClick={requestFitView}
        >
          <Maximize size={12} />
        </button>
        <div className="mx-0.5 h-3.5 w-px bg-[var(--hairline-strong)]" />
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

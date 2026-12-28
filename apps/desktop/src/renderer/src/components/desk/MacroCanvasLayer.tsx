import { memo, useEffect, useMemo, useRef } from 'react';
import {
  collapsedFolioWidth,
  type Folio,
  type Leaf,
  type LeafTint,
  type Placement,
  type Rect,
  type Thread,
  type Viewport
} from '@cure/core';
import { cameraStore } from '../../store/dragStore';
import { effectiveFolioHeight, effectivePlacementHeight, getDeskSpatialIndex, useVaultStore } from '../../store/vaultStore';

export interface MacroCanvasLayerProps {
  deskId: string;
  containerSize: { width: number; height: number };
  placements: Placement[];
  folios: Folio[];
  threads: Thread[];
  collapsedFolioIds: ReadonlySet<string>;
  allPlacements: Map<string, Placement>;
  allFolios: Map<string, Folio>;
  leaves?: Map<string, Leaf>;
}

interface ResolvedPalette {
  paper: string;
  border: string;
  inkPrimary: string;
  inkSecondary: string;
  inkMuted: string;
  seal: string;
  indigo: string;
  tintBg: Record<LeafTint, string>;
  tintBorder: Record<LeafTint, string>;
  tintFolio: Record<LeafTint, string>;
}

const TINT_KEYS: readonly LeafTint[] = [
  'default',
  'ginkgo',
  'camellia',
  'bamboo',
  'celadon',
  'wisteria',
  'walnut'
];

function samplePalette(): ResolvedPalette {
  const cs = getComputedStyle(document.documentElement);
  const read = (v: string, fb: string): string => cs.getPropertyValue(v).trim() || fb;
  const paper = read('--surface-paper', '#fdfbf7');
  const border = read('--hairline-strong', 'rgba(37,33,28,0.16)');
  const tintBg = {} as Record<LeafTint, string>;
  const tintBorder = {} as Record<LeafTint, string>;
  const tintFolio = {} as Record<LeafTint, string>;
  for (const k of TINT_KEYS) {
    if (k === 'default') {
      tintBg[k] = paper;
      tintBorder[k] = border;
      tintFolio[k] = read('--surface-sunken', '#efebe2');
    } else {
      tintBg[k] = read(`--tint-${k}-bg`, paper);
      tintBorder[k] = read(`--tint-${k}-border`, border);
      tintFolio[k] = read(`--tint-${k}-folio`, read('--surface-sunken', '#efebe2'));
    }
  }
  return {
    paper,
    border,
    inkPrimary: read('--ink-primary', '#25211c'),
    inkSecondary: read('--ink-secondary', '#4d4740'),
    inkMuted: read('--ink-muted', '#6e675f'),
    seal: read('--accent-seal', '#a92c2b'),
    indigo: read('--accent-indigo', '#38628c'),
    tintBg,
    tintBorder,
    tintFolio
  };
}

function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 1) return '';
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - 1) + '…';
}

/**
 * Seamless single-canvas macro LOD layer ("远观如画，近读如书").
 *
 * Takes over automatically when zoomed out or when hundreds/thousands of cards occupy
 * the viewport, rendering up to 10,000+ nodes at 60/120fps directly from `cameraStore`
 * with zero React re-renders. Implements semantic zoom: high-degree hub cards emerge
 * earlier than leaf notes, and screen-space occupancy hashing prevents overlapping text.
 */
export const MacroCanvasLayer = memo(function MacroCanvasLayer({
  deskId,
  containerSize,
  placements,
  folios,
  threads,
  collapsedFolioIds,
  allPlacements,
  allFolios,
  leaves: leavesProp
}: MacroCanvasLayerProps) {
  const storeLeaves = useVaultStore((s) => s.leaves);
  const leaves = leavesProp ?? storeLeaves;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const paletteRef = useRef<ResolvedPalette | null>(null);
  const dataRef = useRef({
    deskId,
    containerSize,
    placements,
    folios,
    threads,
    collapsedFolioIds,
    allPlacements,
    allFolios,
    leaves,
    degreeByPlacement: new Map<string, number>(),
    hubThreshold: 4,
    spineCoords: new Float32Array(0),
    refCoords: new Float32Array(0)
  });

  // Precompute graph degree + flat Float32Array thread endpoint slabs (0 Map.get() calls per 120Hz frame)
  const { degreeByPlacement, hubThreshold, spineCoords, refCoords } = useMemo(() => {
    const deg = new Map<string, number>();
    const spineBuf: number[] = [];
    const refBuf: number[] = [];

    const resolveCenter = (
      type: 'placement' | 'folio',
      id: string
    ): { x: number; y: number } | null => {
      if (type === 'placement') {
        const p = allPlacements.get(id);
        if (!p || (p.folioId && collapsedFolioIds.has(p.folioId))) return null;
        return { x: p.x + p.width * 0.5, y: p.y + effectivePlacementHeight(p) * 0.5 };
      }
      const f = allFolios.get(id);
      if (!f) return null;
      return { x: f.x + collapsedFolioWidth(f) * 0.5, y: f.y + effectiveFolioHeight(f) * 0.5 };
    };

    for (let i = 0; i < threads.length; i++) {
      const t = threads[i]!;
      if (t.fromType === 'placement') deg.set(t.fromId, (deg.get(t.fromId) ?? 0) + 1);
      if (t.toType === 'placement') deg.set(t.toId, (deg.get(t.toId) ?? 0) + 1);
      const a = resolveCenter(t.fromType, t.fromId);
      const b = resolveCenter(t.toType, t.toId);
      if (!a || !b) continue;
      const target = t.kind === 'spine' ? spineBuf : refBuf;
      target.push(a.x, a.y, b.x, b.y);
    }
    let maxDeg = 0;
    for (const v of deg.values()) if (v > maxDeg) maxDeg = v;
    return {
      degreeByPlacement: deg,
      hubThreshold: Math.max(4, Math.floor(maxDeg * 0.6)),
      spineCoords: Float32Array.from(spineBuf),
      refCoords: Float32Array.from(refBuf)
    };
  }, [threads, allPlacements, allFolios, collapsedFolioIds]);

  dataRef.current = {
    deskId,
    containerSize,
    placements,
    folios,
    threads,
    collapsedFolioIds,
    allPlacements,
    allFolios,
    leaves,
    degreeByPlacement,
    hubThreshold,
    spineCoords,
    refCoords
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    paletteRef.current = samplePalette();
    let rafId: number | null = null;
    let lastW = 0;
    let lastH = 0;
    let lastDpr = 0;

    const draw = (cam: Viewport): void => {
      const t0 = performance.now();
      const d = dataRef.current;
      const pal = paletteRef.current ?? (paletteRef.current = samplePalette());
      const W = Math.max(1, d.containerSize.width);
      const H = Math.max(1, d.containerSize.height);
      const dpr = Math.min(2, window.devicePixelRatio || 1);

      if (W !== lastW || H !== lastH || dpr !== lastDpr) {
        canvas.width = Math.floor(W * dpr);
        canvas.height = Math.floor(H * dpr);
        lastW = W;
        lastH = H;
        lastDpr = dpr;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      const z = cam.zoom;
      const cx = cam.x;
      const cy = cam.y;
      const vp: Rect = {
        x: -cx / z - 80 / z,
        y: -cy / z - 80 / z,
        width: (W + 160) / z,
        height: (H + 160) / z
      };

      const hits = getDeskSpatialIndex(d.deskId).queryRect(vp);
      const visFolios: Folio[] = [];
      const visPlacements: Placement[] = [];

      for (let i = 0; i < hits.length; i++) {
        const h = hits[i]!;
        if (h.kind === 'folio') {
          const f = d.allFolios.get(h.id);
          if (f && f.deskId === d.deskId) visFolios.push(f);
        } else {
          const p = d.allPlacements.get(h.id);
          if (p && p.deskId === d.deskId && (!p.folioId || !d.collapsedFolioIds.has(p.folioId))) {
            visPlacements.push(p);
          }
        }
      }

      // 1. Folios (tinted background regions)
      ctx.globalAlpha = z < 0.12 ? 0.55 : 0.72;
      ctx.lineWidth = 1;
      for (let i = 0; i < visFolios.length; i++) {
        const f = visFolios[i]!;
        const sx = f.x * z + cx;
        const sy = f.y * z + cy;
        const sw = collapsedFolioWidth(f) * z;
        const sh = effectiveFolioHeight(f) * z;
        if (sw < 1.5 && sh < 1.5) continue;
        ctx.fillStyle = pal.tintFolio[f.tint] ?? pal.tintFolio.default;
        ctx.fillRect(sx, sy, sw, sh);
        if (sw >= 18) {
          ctx.strokeStyle = pal.tintBorder[f.tint] ?? pal.border;
          ctx.strokeRect(sx + 0.5, sy + 0.5, Math.max(0, sw - 1), Math.max(0, sh - 1));
        }
      }

      // 2. Threads (pre-resolved Float32Array slabs batched into 2 GPU draw calls, 0 Map.get per frame)
      const totalThreads = d.threads.length;
      if (totalThreads > 0 && (z >= 0.045 || totalThreads <= 4000)) {
        const stepFloats = (totalThreads > 8000 ? Math.ceil(totalThreads / 8000) : 1) * 4;
        const vpMinX = vp.x;
        const vpMinY = vp.y;
        const vpMaxX = vp.x + vp.width;
        const vpMaxY = vp.y + vp.height;

        const drawThreadSlab = (slab: Float32Array): boolean => {
          let drawn = false;
          for (let i = 0; i < slab.length; i += stepFloats) {
            const ax = slab[i]!;
            const ay = slab[i + 1]!;
            const bx = slab[i + 2]!;
            const by = slab[i + 3]!;
            if (
              (ax < vpMinX && bx < vpMinX) ||
              (ax > vpMaxX && bx > vpMaxX) ||
              (ay < vpMinY && by < vpMinY) ||
              (ay > vpMaxY && by > vpMaxY)
            ) {
              continue;
            }
            ctx.moveTo(ax * z + cx, ay * z + cy);
            ctx.lineTo(bx * z + cx, by * z + cy);
            drawn = true;
          }
          return drawn;
        };

        if (d.spineCoords.length > 0) {
          ctx.beginPath();
          if (drawThreadSlab(d.spineCoords)) {
            ctx.globalAlpha = z < 0.12 ? 0.34 : 0.62;
            ctx.strokeStyle = pal.seal;
            ctx.lineWidth = Math.max(0.75, Math.min(2, z * 4.5));
            ctx.stroke();
          }
        }

        if (d.refCoords.length > 0 && z >= 0.095 && totalThreads <= 12000) {
          ctx.beginPath();
          if (drawThreadSlab(d.refCoords)) {
            ctx.globalAlpha = 0.28;
            ctx.strokeStyle = pal.indigo;
            ctx.lineWidth = 0.9;
            ctx.stroke();
          }
        }
      }

      // 3. Cards (bucketed by tint for minimal Canvas state switches)
      ctx.globalAlpha = 1;
      const drawBorders = z >= 0.08;
      let lastFill = '';
      const hubCards: Array<{ p: Placement; sx: number; sy: number; sw: number; sh: number; deg: number }> = [];

      for (let i = 0; i < visPlacements.length; i++) {
        const p = visPlacements[i]!;
        const sx = p.x * z + cx;
        const sy = p.y * z + cy;
        const sw = Math.max(1.5, p.width * z);
        const sh = Math.max(1.5, effectivePlacementHeight(p) * z);
        const fill = pal.tintBg[p.tint] ?? pal.paper;
        if (fill !== lastFill) {
          ctx.fillStyle = fill;
          lastFill = fill;
        }
        ctx.fillRect(sx, sy, sw, sh);

        const deg = d.degreeByPlacement.get(p.id) ?? 0;
        if (deg >= d.hubThreshold) {
          hubCards.push({ p, sx, sy, sw, sh, deg });
          ctx.strokeStyle = pal.seal;
          ctx.lineWidth = z < 0.12 ? 1.2 : 1.5;
          ctx.strokeRect(sx + 0.5, sy + 0.5, Math.max(0, sw - 1), Math.max(0, sh - 1));
        } else if (drawBorders && sw >= 10) {
          ctx.strokeStyle = pal.tintBorder[p.tint] ?? pal.border;
          ctx.lineWidth = 0.8;
          ctx.strokeRect(sx + 0.5, sy + 0.5, Math.max(0, sw - 1), Math.max(0, sh - 1));
        }
      }

      // 4. Semantic zoom labels (screen-space collision grid keeps titles clean and legible)
      const occupied = new Set<number>();
      const cellW = 96;
      const cellH = 20;
      const claim = (x: number, y: number, w: number, h: number): boolean => {
        const x0 = Math.floor(x / cellW);
        const x1 = Math.floor((x + w) / cellW);
        const y0 = Math.floor(y / cellH);
        const y1 = Math.floor((y + h) / cellH);
        for (let gy = y0; gy <= y1; gy++) {
          for (let gx = x0; gx <= x1; gx++) {
            const key = (gx + 10000) * 65536 + (gy + 10000);
            if (occupied.has(key)) return false;
          }
        }
        for (let gy = y0; gy <= y1; gy++) {
          for (let gx = x0; gx <= x1; gx++) {
            occupied.add((gx + 10000) * 65536 + (gy + 10000));
          }
        }
        return true;
      };

      const fontSans = "'IBM Plex Sans Variable', 'Microsoft YaHei UI', 'PingFang SC', sans-serif";
      ctx.textBaseline = 'middle';

      // 4a. Folio semantic titles
      if (visFolios.length > 0 && visFolios.length <= 400) {
        ctx.font = z < 0.16 ? `600 12px ${fontSans}` : `600 13px ${fontSans}`;
        ctx.fillStyle = pal.inkSecondary;
        ctx.textAlign = z < 0.14 ? 'center' : 'left';
        for (let i = 0; i < visFolios.length; i++) {
          const f = visFolios[i]!;
          const sx = f.x * z + cx;
          const sy = f.y * z + cy;
          const sw = collapsedFolioWidth(f) * z;
          const sh = effectiveFolioHeight(f) * z;
          if (sw < 48 || sh < 22) continue;
          const label = truncateText(f.title, Math.floor(sw / 10));
          if (!label) continue;
          const tx = z < 0.14 ? sx + sw * 0.5 : sx + 8;
          const ty = z < 0.14 ? sy + 14 : sy + 16;
          const boxX = z < 0.14 ? tx - 44 : tx;
          if (claim(boxX, ty - 8, 88, 16)) {
            ctx.fillText(label, tx, ty);
          }
        }
      }

      // 4b. High-degree hub card titles (emerge early like capital cities on a map)
      if (hubCards.length > 0 && z >= 0.065) {
        hubCards.sort((a, b) => b.deg - a.deg);
        ctx.font = `600 12px ${fontSans}`;
        ctx.textAlign = 'center';
        const limit = Math.min(hubCards.length, 48);
        for (let i = 0; i < limit; i++) {
          const item = hubCards[i]!;
          const leaf = d.leaves.get(item.p.leafId);
          if (!leaf?.title) continue;
          const label = truncateText(leaf.title, 12);
          const tx = item.sx + item.sw * 0.5;
          const ty = item.sy + item.sh * 0.5;
          if (!claim(tx - 48, ty - 9, 96, 18)) continue;
          ctx.fillStyle = pal.paper;
          ctx.globalAlpha = 0.88;
          ctx.fillRect(tx - 46, ty - 8, 92, 16);
          ctx.globalAlpha = 1;
          ctx.fillStyle = pal.inkPrimary;
          ctx.fillText(label, tx, ty);
        }
      }

      // 4c. Regular card titles once cards are wide enough to read comfortably
      if (z >= 0.14 && visPlacements.length <= 400) {
        const fontSize = Math.max(12, Math.min(13, Math.round(z * 44)));
        ctx.font = `500 ${fontSize}px ${fontSans}`;
        ctx.fillStyle = pal.inkPrimary;
        ctx.textAlign = 'left';
        for (let i = 0; i < visPlacements.length; i++) {
          const p = visPlacements[i]!;
          const sw = p.width * z;
          const sh = effectivePlacementHeight(p) * z;
          if (sw < 48 || sh < 18) continue;
          const leaf = d.leaves.get(p.leafId);
          if (!leaf?.title) continue;
          const sx = p.x * z + cx;
          const sy = p.y * z + cy;
          const maxChars = Math.max(3, Math.floor((sw - 12) / (fontSize * 0.9)));
          const label = truncateText(leaf.title, maxChars);
          if (claim(sx + 6, sy + 6, Math.min(92, sw - 8), fontSize + 4)) {
            ctx.fillText(label, sx + 6, sy + Math.min(sh * 0.5, 16));
          }
        }
      }

      const elapsed = performance.now() - t0;
      canvas.dataset.macroNodes = String(visPlacements.length);
      canvas.dataset.macroDrawMs = elapsed.toFixed(2);
    };

    const schedule = (): void => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        draw(cameraStore.getState());
      });
    };

    const unsub = cameraStore.subscribe(schedule);
    const mo = new MutationObserver(() => {
      paletteRef.current = samplePalette();
      schedule();
    });
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-paper']
    });

    // Draw immediately on mount / data refresh
    draw(cameraStore.getState());

    return () => {
      unsub();
      mo.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [deskId, containerSize, placements, folios, threads, collapsedFolioIds, allPlacements, allFolios, leaves, degreeByPlacement, hubThreshold, spineCoords, refCoords]);

  return (
    <canvas
      ref={canvasRef}
      data-testid="cure-macro-canvas"
      className="pointer-events-none absolute inset-0 h-full w-full"
      aria-hidden="true"
    />
  );
});

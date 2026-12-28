import RBush from 'rbush';
import { path as d3Path } from 'd3-path';
import potpack from 'potpack';
import {
  CURE_CONSTANTS,
  type AnchorSide,
  type ControlPoint,
  type Point,
  type Rect,
  type ThreadRouteStyle
} from './types';

export interface SpatialItem {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  id: string;
  kind: 'placement' | 'folio';
}

export class SpatialIndex {
  private readonly tree = new RBush<SpatialItem>(16);
  private readonly byKey = new Map<string, SpatialItem>();

  private keyOf(kind: SpatialItem['kind'], id: string): string {
    return `${kind}:${id}`;
  }

  upsert(kind: SpatialItem['kind'], id: string, rect: Rect): void {
    const key = this.keyOf(kind, id);
    const prev = this.byKey.get(key);
    if (prev) {
      this.tree.remove(prev);
    }
    const item: SpatialItem = {
      minX: rect.x,
      minY: rect.y,
      maxX: rect.x + Math.max(0, rect.width),
      maxY: rect.y + Math.max(0, rect.height),
      id,
      kind
    };
    this.tree.insert(item);
    this.byKey.set(key, item);
  }

  remove(kind: SpatialItem['kind'], id: string): void {
    const key = this.keyOf(kind, id);
    const prev = this.byKey.get(key);
    if (prev) {
      this.tree.remove(prev);
      this.byKey.delete(key);
    }
  }

  clear(): void {
    this.tree.clear();
    this.byKey.clear();
  }

  /**
   * STR bulk-pack many items into a freshly cleared or existing R-tree.
   * ~10x faster than repeated `upsert()` for 10,000+ card desks and yields tighter bounding boxes.
   */
  loadMany(entries: ReadonlyArray<{ kind: SpatialItem['kind']; id: string; rect: Rect }>): void {
    if (entries.length === 0) return;
    const batch: SpatialItem[] = [];
    for (const e of entries) {
      const key = this.keyOf(e.kind, e.id);
      const prev = this.byKey.get(key);
      if (prev) this.tree.remove(prev);
      const item: SpatialItem = {
        minX: e.rect.x,
        minY: e.rect.y,
        maxX: e.rect.x + Math.max(0, e.rect.width),
        maxY: e.rect.y + Math.max(0, e.rect.height),
        id: e.id,
        kind: e.kind
      };
      this.byKey.set(key, item);
      batch.push(item);
    }
    this.tree.load(batch);
  }

  /**
   * Batch-update positions for moved placements/folios.
   * For small selections (< 24 items and < 25% of desk), uses incremental R-tree remove+insert;
   * for large group moves (e.g. 100–3,000 cards), updates the hash index in O(K) and re-packs
   * the R-tree via STR `load()` in one pass, avoiding O(K * N) tree rebalancing & bbox bloat.
   */
  upsertMany(entries: ReadonlyArray<{ kind: SpatialItem['kind']; id: string; rect: Rect }>): void {
    if (entries.length === 0) return;
    if (entries.length < 24 && (this.byKey.size === 0 || entries.length * 4 < this.byKey.size)) {
      for (const e of entries) {
        this.upsert(e.kind, e.id, e.rect);
      }
      return;
    }
    for (const e of entries) {
      const key = this.keyOf(e.kind, e.id);
      this.byKey.set(key, {
        minX: e.rect.x,
        minY: e.rect.y,
        maxX: e.rect.x + Math.max(0, e.rect.width),
        maxY: e.rect.y + Math.max(0, e.rect.height),
        id: e.id,
        kind: e.kind
      });
    }
    this.tree.clear();
    this.tree.load([...this.byKey.values()]);
  }

  queryRect(rect: Rect): SpatialItem[] {
    return this.tree.search({
      minX: rect.x,
      minY: rect.y,
      maxX: rect.x + rect.width,
      maxY: rect.y + rect.height
    });
  }

  all(): SpatialItem[] {
    return this.tree.all();
  }

  get size(): number {
    return this.byKey.size;
  }
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;
}

export function rectContains(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/**
 * Signed distance from a rect to the visible viewport.
 * Intersecting rects return negative overlap diagonal so larger visible objects mount first.
 */
export function signedViewportDistance(rect: Rect, viewport: Rect): number {
  const ox = Math.min(rect.x + rect.width, viewport.x + viewport.width) - Math.max(rect.x, viewport.x);
  const oy = Math.min(rect.y + rect.height, viewport.y + viewport.height) - Math.max(rect.y, viewport.y);
  if (ox >= 0 && oy >= 0) {
    return -Math.hypot(ox, oy);
  }
  const dx = ox < 0 ? -ox : 0;
  const dy = oy < 0 ? -oy : 0;
  return Math.hypot(dx, dy);
}

export function unionRects(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of rects) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.width > maxX) maxX = r.x + r.width;
    if (r.y + r.height > maxY) maxY = r.y + r.height;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export function rectCenter(r: Rect): Point {
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}

/* ---------- Smart Snap Guides (object alignment > equal gap > grid) ---------- */

export interface SnapGuideLine {
  axis: 'x' | 'y';
  kind: 'align' | 'gap';
  position: number;
  start: number;
  end: number;
}

export interface SnapResult {
  x: number;
  y: number;
  dx: number;
  dy: number;
  guides: SnapGuideLine[];
}

export function computeSnap(
  moving: Rect,
  candidates: readonly Rect[],
  zoom: number,
  options: { enableSmartGuides: boolean; enableGridSnap: boolean; gridStep?: number }
): SnapResult {
  const threshold = CURE_CONSTANTS.SNAP_THRESHOLD_PX / Math.max(zoom, 0.08);
  const gridStep = options.gridStep ?? CURE_CONSTANTS.GRID_STEP;

  let snappedX = moving.x;
  let snappedY = moving.y;
  let bestDistX = threshold + 1e-6;
  let bestDistY = threshold + 1e-6;
  let guideX: SnapGuideLine | null = null;
  let guideY: SnapGuideLine | null = null;
  const pad = 16 / Math.max(zoom, 0.08);

  if (options.enableSmartGuides) {
    const mAnchorsX = [moving.x, moving.x + moving.width / 2, moving.x + moving.width];
    const mAnchorsY = [moving.y, moving.y + moving.height / 2, moving.y + moving.height];

    for (const c of candidates) {
      const cAnchorsX = [c.x, c.x + c.width / 2, c.x + c.width];
      for (const ma of mAnchorsX) {
        for (const ca of cAnchorsX) {
          const d = Math.abs(ca - ma);
          if (d < bestDistX) {
            bestDistX = d;
            snappedX = moving.x + (ca - ma);
            guideX = {
              axis: 'x',
              kind: 'align',
              position: ca,
              start: Math.min(moving.y, c.y) - pad,
              end: Math.max(moving.y + moving.height, c.y + c.height) + pad
            };
          }
        }
      }

      const cAnchorsY = [c.y, c.y + c.height / 2, c.y + c.height];
      for (const ma of mAnchorsY) {
        for (const ca of cAnchorsY) {
          const d = Math.abs(ca - ma);
          if (d < bestDistY) {
            bestDistY = d;
            snappedY = moving.y + (ca - ma);
            guideY = {
              axis: 'y',
              kind: 'align',
              position: ca,
              start: Math.min(moving.x, c.x) - pad,
              end: Math.max(moving.x + moving.width, c.x + c.width) + pad
            };
          }
        }
      }
    }

    // Equal-gap snapping on X axis when no alignment guide matched
    if (!guideX && candidates.length >= 2) {
      const rowPeers = candidates
        .filter((c) => c.y < snappedY + moving.height && c.y + c.height > snappedY)
        .sort((a, b) => a.x - b.x);
      let gapBest = threshold;
      for (let i = 0; i < rowPeers.length - 1; i++) {
        const a = rowPeers[i]!;
        const b = rowPeers[i + 1]!;
        const gap = b.x - (a.x + a.width);
        if (gap <= 4) continue;
        const slots = [a.x - gap - moving.width, b.x + b.width + gap];
        for (const slot of slots) {
          const d = Math.abs(slot - moving.x);
          if (d < gapBest) {
            gapBest = d;
            snappedX = slot;
            const cy = Math.min(moving.y + moving.height, b.y + b.height) + 8 / Math.max(zoom, 0.08);
            guideX = {
              axis: 'y',
              kind: 'gap',
              position: cy,
              start: Math.min(a.x + a.width, slot + moving.width),
              end: Math.max(b.x, slot)
            };
          }
        }
      }
    }

    // Equal-gap snapping on Y axis when no alignment guide matched
    if (!guideY && candidates.length >= 2) {
      const colPeers = candidates
        .filter((c) => c.x < snappedX + moving.width && c.x + c.width > snappedX)
        .sort((a, b) => a.y - b.y);
      let gapBest = threshold;
      for (let i = 0; i < colPeers.length - 1; i++) {
        const a = colPeers[i]!;
        const b = colPeers[i + 1]!;
        const gap = b.y - (a.y + a.height);
        if (gap <= 4) continue;
        const slots = [a.y - gap - moving.height, b.y + b.height + gap];
        for (const slot of slots) {
          const d = Math.abs(slot - moving.y);
          if (d < gapBest) {
            gapBest = d;
            snappedY = slot;
            const cx = Math.min(moving.x + moving.width, b.x + b.width) + 8 / Math.max(zoom, 0.08);
            guideY = {
              axis: 'x',
              kind: 'gap',
              position: cx,
              start: Math.min(a.y + a.height, slot + moving.height),
              end: Math.max(b.y, slot)
            };
          }
        }
      }
    }
  }

  if (options.enableGridSnap) {
    if (!guideX) {
      snappedX = Math.round(moving.x / gridStep) * gridStep;
    }
    if (!guideY) {
      snappedY = Math.round(moving.y / gridStep) * gridStep;
    }
  }

  const guides: SnapGuideLine[] = [];
  if (guideX) guides.push(guideX);
  if (guideY) guides.push(guideY);
  return { x: snappedX, y: snappedY, dx: snappedX - moving.x, dy: snappedY - moving.y, guides };
}

/* ---------- Thread / Connection Anchor & Path Routing ---------- */

type ConcreteSide = 'top' | 'right' | 'bottom' | 'left';

const SIDE_NORMALS: Record<ConcreteSide, Point> = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 }
};

export function sideAnchorPoint(rect: Rect, side: ConcreteSide): Point {
  switch (side) {
    case 'top':
      return { x: rect.x + rect.width / 2, y: rect.y };
    case 'right':
      return { x: rect.x + rect.width, y: rect.y + rect.height / 2 };
    case 'bottom':
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height };
    case 'left':
      return { x: rect.x, y: rect.y + rect.height / 2 };
  }
}

function resolveSides(
  from: Rect,
  to: Rect,
  fromSide: AnchorSide,
  toSide: AnchorSide
): [ConcreteSide, ConcreteSide] {
  const fc = rectCenter(from);
  const tc = rectCenter(to);
  const dx = tc.x - fc.x;
  const dy = tc.y - fc.y;
  const xOverlap = from.x < to.x + to.width && from.x + from.width > to.x;

  let resolvedFrom: ConcreteSide;
  let resolvedTo: ConcreteSide;
  if (xOverlap || Math.abs(dy) > Math.abs(dx) * 1.15) {
    resolvedFrom = dy >= 0 ? 'bottom' : 'top';
    resolvedTo = dy >= 0 ? 'top' : 'bottom';
  } else {
    resolvedFrom = dx >= 0 ? 'right' : 'left';
    resolvedTo = dx >= 0 ? 'left' : 'right';
  }

  return [
    fromSide === 'auto' ? resolvedFrom : fromSide,
    toSide === 'auto' ? resolvedTo : toSide
  ];
}

export const ACADEMIC_THREAD_RELATIONS = ['支持', '反例', '因果', '推导', '对比'] as const;

export function estimateThreadLabelWidth(label: string): number {
  const clean = label.trim();
  if (!clean) return 0;
  let width = 20;
  for (const ch of clean) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x2e80) width += 13;
    else if (cp === 0x20) width += 4.5;
    else if (cp >= 0x41 && cp <= 0x5a) width += 8.2;
    else width += 7.2;
  }
  return Math.max(38, Math.ceil(width));
}

export interface RoutedThread {
  d: string;
  start: Point;
  end: Point;
  endAngleDeg: number;
  labelPoint: Point;
}

export function routeThread(
  from: Rect,
  to: Rect,
  fromSide: AnchorSide,
  toSide: AnchorSide,
  style: ThreadRouteStyle,
  controlPoints: readonly ControlPoint[] = []
): RoutedThread {
  const [sSide, eSide] = resolveSides(from, to, fromSide, toSide);
  const start = sideAnchorPoint(from, sSide);
  const end = sideAnchorPoint(to, eSide);
  const p = d3Path();

  if (style === 'straight') {
    p.moveTo(start.x, start.y);
    for (const cp of controlPoints) p.lineTo(cp.x, cp.y);
    p.lineTo(end.x, end.y);
    const prev = controlPoints.length > 0 ? controlPoints[controlPoints.length - 1]! : start;
    const mid =
      controlPoints.length > 0
        ? controlPoints[Math.floor(controlPoints.length / 2)]!
        : { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
    return {
      d: p.toString(),
      start,
      end,
      endAngleDeg: (Math.atan2(end.y - prev.y, end.x - prev.x) * 180) / Math.PI,
      labelPoint: mid
    };
  }

  if (style === 'elbow') {
    const stub = 28;
    const sn = SIDE_NORMALS[sSide];
    const en = SIDE_NORMALS[eSide];
    const p1 = { x: start.x + sn.x * stub, y: start.y + sn.y * stub };
    const p2 = { x: end.x + en.x * stub, y: end.y + en.y * stub };
    const pts: Point[] = [start, p1];
    if (sSide === 'left' || sSide === 'right') {
      const mx = controlPoints[0]?.x ?? (p1.x + p2.x) / 2;
      pts.push({ x: mx, y: p1.y }, { x: mx, y: p2.y });
    } else {
      const my = controlPoints[0]?.y ?? (p1.y + p2.y) / 2;
      pts.push({ x: p1.x, y: my }, { x: p2.x, y: my });
    }
    pts.push(p2, end);

    // Build subtle rounded orthogonal corners
    p.moveTo(pts[0]!.x, pts[0]!.y);
    const cornerR = 10;
    for (let i = 1; i < pts.length - 1; i++) {
      const prev = pts[i - 1]!;
      const cur = pts[i]!;
      const next = pts[i + 1]!;
      const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
      const d2 = Math.hypot(next.x - cur.x, next.y - cur.y);
      const r = Math.min(cornerR, d1 / 2, d2 / 2);
      if (r > 0.5) {
        p.arcTo(cur.x, cur.y, next.x, next.y, r);
      } else {
        p.lineTo(cur.x, cur.y);
      }
    }
    p.lineTo(end.x, end.y);
    const mA = pts[2]!;
    const mB = pts[3]!;
    return {
      d: p.toString(),
      start,
      end,
      endAngleDeg: (Math.atan2(end.y - p2.y, end.x - p2.x) * 180) / Math.PI,
      labelPoint: { x: (mA.x + mB.x) / 2, y: (mA.y + mB.y) / 2 }
    };
  }

  // Smooth curve: if user dragged a midpoint bend handle, interpolate smoothly through `wp` at t = 0.5
  if (controlPoints.length > 0) {
    const wp = controlPoints[0]!;
    const cx = 2 * wp.x - 0.5 * (start.x + end.x);
    const cy = 2 * wp.y - 0.5 * (start.y + end.y);
    p.moveTo(start.x, start.y);
    p.quadraticCurveTo(cx, cy, end.x, end.y);
    return {
      d: p.toString(),
      start,
      end,
      endAngleDeg: (Math.atan2(end.y - cy, end.x - cx) * 180) / Math.PI,
      labelPoint: { x: wp.x, y: wp.y }
    };
  }

  // Default smooth cubic bezier
  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  const handleLen = Math.min(200, Math.max(44, dist * 0.36));
  const sn = SIDE_NORMALS[sSide];
  const en = SIDE_NORMALS[eSide];
  const cp1 = { x: start.x + sn.x * handleLen, y: start.y + sn.y * handleLen };
  const cp2 = { x: end.x + en.x * handleLen, y: end.y + en.y * handleLen };
  p.moveTo(start.x, start.y);
  p.bezierCurveTo(cp1.x, cp1.y, cp2.x, cp2.y, end.x, end.y);
  const mid = {
    x: (start.x + 3 * cp1.x + 3 * cp2.x + end.x) / 8,
    y: (start.y + 3 * cp1.y + 3 * cp2.y + end.y) / 8
  };
  return {
    d: p.toString(),
    start,
    end,
    endAngleDeg: (Math.atan2(end.y - cp2.y, end.x - cp2.x) * 180) / Math.PI,
    labelPoint: { x: mid.x, y: mid.y }
  };
}

/* ---------- Grid Pack & Alignment Helpers ---------- */

export function arrangeAsGrid(
  items: ReadonlyArray<{ id: string; rect: Rect }>,
  gap = 24
): Array<{ id: string; x: number; y: number }> {
  if (items.length === 0) return [];
  const bounds = unionRects(items.map((i) => i.rect))!;
  const boxes = items.map((item) => ({
    id: item.id,
    w: item.rect.width + gap,
    h: item.rect.height + gap,
    x: 0,
    y: 0
  }));
  potpack(boxes);
  return boxes.map((b) => ({
    id: b.id,
    x: Math.round(bounds.x + b.x),
    y: Math.round(bounds.y + b.y)
  }));
}

export type AlignMode = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom';

export function alignRects(
  items: ReadonlyArray<{ id: string; rect: Rect }>,
  mode: AlignMode
): Array<{ id: string; x: number; y: number }> {
  if (items.length < 2) return [];
  const bounds = unionRects(items.map((i) => i.rect))!;
  return items.map(({ id, rect }) => {
    let { x, y } = rect;
    switch (mode) {
      case 'left':
        x = bounds.x;
        break;
      case 'center':
        x = bounds.x + (bounds.width - rect.width) / 2;
        break;
      case 'right':
        x = bounds.x + bounds.width - rect.width;
        break;
      case 'top':
        y = bounds.y;
        break;
      case 'middle':
        y = bounds.y + (bounds.height - rect.height) / 2;
        break;
      case 'bottom':
        y = bounds.y + bounds.height - rect.height;
        break;
    }
    return { id, x: Math.round(x), y: Math.round(y) };
  });
}

export function distributeRects(
  items: ReadonlyArray<{ id: string; rect: Rect }>,
  axis: 'x' | 'y'
): Array<{ id: string; x: number; y: number }> {
  if (items.length < 3) return [];
  const sorted = [...items].sort((a, b) =>
    axis === 'x' ? a.rect.x - b.rect.x : a.rect.y - b.rect.y
  );
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const totalSpan =
    axis === 'x'
      ? last.rect.x + last.rect.width - first.rect.x
      : last.rect.y + last.rect.height - first.rect.y;
  const totalSize = sorted.reduce(
    (acc, it) => acc + (axis === 'x' ? it.rect.width : it.rect.height),
    0
  );
  const gap = (totalSpan - totalSize) / (sorted.length - 1);

  let cursor = axis === 'x' ? first.rect.x : first.rect.y;
  return sorted.map(({ id, rect }) => {
    const out = axis === 'x' ? { id, x: Math.round(cursor), y: rect.y } : { id, x: rect.x, y: Math.round(cursor) };
    cursor += (axis === 'x' ? rect.width : rect.height) + gap;
    return out;
  });
}

/* ---------- Adaptive Dot Grid (Hermite smoothstep) ---------- */

export interface DotGridParams {
  gridWorld: number;
  screenSpacing: number;
  primaryRadius: number;
  secondaryRadius: number;
  secondaryOpacity: number;
}

export function computeDotGrid(zoom: number, baseStep = CURE_CONSTANTS.GRID_STEP): DotGridParams {
  const safeZoom = Math.max(zoom, 0.02);
  const power = Math.max(0, Math.floor(Math.log2(1 / safeZoom)));
  const gridWorld = baseStep * 2 ** power;
  const screenSpacing = gridWorld * safeZoom;
  const baseRadius = 0.85;
  const t = Math.max(0, Math.min(1, (screenSpacing - 12) / 8));
  const secondaryOpacity = t * t * (3 - 2 * t);
  const secondaryRadius = baseRadius * Math.min(1, screenSpacing / baseStep);
  const primaryRadius = secondaryRadius + (baseRadius - secondaryRadius) * (1 - secondaryOpacity);
  return { gridWorld, screenSpacing, primaryRadius, secondaryRadius, secondaryOpacity };
}

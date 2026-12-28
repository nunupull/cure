import { useEffect, useRef, type MutableRefObject, type RefObject } from 'react';
import {
  createGridForceLayoutStepper,
  type KnowledgeGraphEdge,
  type KnowledgeGraphEdgeKind,
  type KnowledgeGraphNode,
  type KnowledgeGraphProjection,
  type ThemePreference
} from '@cure/core';

interface ScreenBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  ownerId?: string;
}

interface ResolvedGraphPalette {
  bg: string;
  ink: string;
  muted: string;
  seal: string;
  indigo: string;
  bamboo: string;
  amber: string;
  fontUi: string;
}

interface ResolvedEdge {
  a: KnowledgeGraphNode;
  b: KnowledgeGraphNode;
  kind: KnowledgeGraphEdgeKind;
  sourceId: string;
  targetId: string;
}

const HIT_CELL_SIZE = 64;
const OCC_CELL_W = 24;
const OCC_CELL_H = 18;
const MAX_VISIBLE_LABELS = 180;

export interface GraphSpatialHitGrid {
  readonly cellSize: number;
  readonly maxRadius: number;
  readonly buckets: Map<number, KnowledgeGraphNode[]>;
}

function packGridCell(cx: number, cy: number): number {
  const sx = Math.max(-32760, Math.min(32760, cx)) + 32768;
  const sy = Math.max(-32760, Math.min(32760, cy)) + 32768;
  return (sx << 16) | (sy & 0xffff);
}

export function buildGraphSpatialHitGrid(nodes: readonly KnowledgeGraphNode[]): GraphSpatialHitGrid {
  const buckets = new Map<number, KnowledgeGraphNode[]>();
  const inv = 1 / HIT_CELL_SIZE;
  let maxRadius = 13;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.radius > maxRadius) maxRadius = n.radius;
    const key = packGridCell(Math.floor(n.x * inv), Math.floor(n.y * inv));
    const list = buckets.get(key);
    if (list) list.push(n);
    else buckets.set(key, [n]);
  }
  return { cellSize: HIT_CELL_SIZE, maxRadius, buckets };
}

export function hitTestGraphSpatialGrid(
  grid: GraphSpatialHitGrid | null,
  fallbackNodes: readonly KnowledgeGraphNode[],
  wx: number,
  wy: number,
  zoom: number
): KnowledgeGraphNode | null {
  const extraTol = 7 / Math.max(0.4, zoom);
  if (!grid) {
    let best: KnowledgeGraphNode | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < fallbackNodes.length; i++) {
      const n = fallbackNodes[i]!;
      const d = Math.hypot(wx - n.x, wy - n.y);
      if (d <= n.radius + extraTol && d < bestDist) {
        bestDist = d;
        best = n;
      }
    }
    return best;
  }

  const reach = grid.maxRadius + extraTol;
  const minCx = Math.floor((wx - reach) / grid.cellSize);
  const maxCx = Math.floor((wx + reach) / grid.cellSize);
  const minCy = Math.floor((wy - reach) / grid.cellSize);
  const maxCy = Math.floor((wy + reach) / grid.cellSize);

  let best: KnowledgeGraphNode | null = null;
  let bestDist = Infinity;
  for (let cx = minCx; cx <= maxCx; cx++) {
    for (let cy = minCy; cy <= maxCy; cy++) {
      const list = grid.buckets.get(packGridCell(cx, cy));
      if (!list) continue;
      for (let i = 0; i < list.length; i++) {
        const n = list[i]!;
        const dx = wx - n.x;
        const dy = wy - n.y;
        const maxR = n.radius + extraTol;
        const dSq = dx * dx + dy * dy;
        if (dSq <= maxR * maxR) {
          const d = Math.sqrt(dSq);
          if (d < bestDist) {
            bestDist = d;
            best = n;
          }
        }
      }
    }
  }
  return best;
}

function boxesOverlap(a: ScreenBox, b: ScreenBox): boolean {
  return a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
}

class ScreenOccupancyGrid {
  private cells = new Map<number, ScreenBox[]>();

  insert(box: ScreenBox): void {
    const x0 = Math.floor(box.x1 / OCC_CELL_W);
    const x1 = Math.floor(box.x2 / OCC_CELL_W);
    const y0 = Math.floor(box.y1 / OCC_CELL_H);
    const y1 = Math.floor(box.y2 / OCC_CELL_H);
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        const key = packGridCell(gx, gy);
        const list = this.cells.get(key);
        if (list) list.push(box);
        else this.cells.set(key, [box]);
      }
    }
  }

  collides(cand: ScreenBox, ignoreOwnerId: string): boolean {
    const x0 = Math.floor(cand.x1 / OCC_CELL_W);
    const x1 = Math.floor(cand.x2 / OCC_CELL_W);
    const y0 = Math.floor(cand.y1 / OCC_CELL_H);
    const y1 = Math.floor(cand.y2 / OCC_CELL_H);
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        const list = this.cells.get(packGridCell(gx, gy));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const b = list[i]!;
          if (b.ownerId !== ignoreOwnerId && boxesOverlap(cand, b)) return true;
        }
      }
    }
    return false;
  }
}

export function sampleGraphCanvasPalette(isDark: boolean): ResolvedGraphPalette {
  const cs =
    typeof document !== 'undefined' ? getComputedStyle(document.documentElement) : null;
  const read = (name: string, fallback: string): string =>
    cs?.getPropertyValue(name).trim() || fallback;

  return {
    bg: read('--surface-canvas', isDark ? '#191716' : '#F6F3EC'),
    ink: read('--ink-primary', isDark ? '#EDEAE4' : '#221F1B'),
    muted: read('--ink-muted', isDark ? '#ACA69E' : '#6F685E'),
    seal: read('--accent-seal', isDark ? '#E18878' : '#B54434'),
    indigo: read('--accent-indigo', isDark ? '#7FA2D8' : '#3A5A8C'),
    bamboo: read('--sem-success', isDark ? '#70B078' : '#3E7546'),
    amber: read('--sem-warning', isDark ? '#D8AB56' : '#A47118'),
    fontUi: read(
      '--font-ui',
      '"Inter", "PingFang SC", "Microsoft YaHei UI", "Noto Sans CJK SC", sans-serif'
    )
  };
}

function resolveGraphEdges(
  edges: readonly KnowledgeGraphEdge[],
  nodeById: ReadonlyMap<string, KnowledgeGraphNode>
): ResolvedEdge[] {
  const out: ResolvedEdge[] = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]!;
    const a = nodeById.get(e.source);
    const b = nodeById.get(e.target);
    if (a && b) {
      out.push({ a, b, kind: e.kind, sourceId: e.source, targetId: e.target });
    }
  }
  return out;
}

export function useGraphCanvasRenderer(params: {
  hostRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  hitGridRef?: MutableRefObject<GraphSpatialHitGrid | null>;
  onLayoutSettled?: () => void;
  graph: KnowledgeGraphProjection;
  nodeById: ReadonlyMap<string, KnowledgeGraphNode>;
  cam: { x: number; y: number; zoom: number };
  selectedNodeId: string | null;
  hoveredNodeId: string | null;
  theme: ThemePreference;
  paperStock?: string;
}): void {
  const {
    hostRef,
    canvasRef,
    hitGridRef,
    onLayoutSettled,
    graph,
    nodeById,
    cam,
    selectedNodeId,
    hoveredNodeId,
    theme,
    paperStock
  } = params;

  const drawRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (hitGridRef) {
      hitGridRef.current = buildGraphSpatialHitGrid(graph.nodes);
    }
    if (!graph.needsProgressiveLayout) return;

    const totalIters = graph.nodes.length > 800 ? 42 : 76;
    const stepper = createGridForceLayoutStepper(graph.nodes, graph.edges, totalIters);
    let rafId: number | null = null;

    const tick = (): void => {
      const res = stepper.step(6);
      graph.bounds = res.bounds;
      if (hitGridRef) {
        hitGridRef.current = buildGraphSpatialHitGrid(graph.nodes);
      }
      drawRef.current?.();
      if (!res.done) {
        rafId = requestAnimationFrame(tick);
      } else {
        graph.needsProgressiveLayout = false;
        onLayoutSettled?.();
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [graph, hitGridRef, onLayoutSettled]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = hostRef.current;
    if (!canvas || !host) return;

    const resolvedEdges = resolveGraphEdges(graph.edges, nodeById);

    const draw = (): void => {
      const rect = host.getBoundingClientRect();
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.floor(rect.width));
      const h = Math.max(1, Math.floor(rect.height));
      if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const rootTheme = document.documentElement.dataset.theme;
      const isDark =
        rootTheme === 'dark' ||
        (rootTheme !== 'light' &&
          (theme === 'dark' ||
            (theme === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)));
      const pal = sampleGraphCanvasPalette(isDark);

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = pal.bg;
      ctx.fillRect(0, 0, w, h);

      ctx.translate(cam.x, cam.y);
      ctx.scale(cam.zoom, cam.zoom);

      const vpMinX = (-cam.x - 40) / cam.zoom;
      const vpMaxX = (w - cam.x + 40) / cam.zoom;
      const vpMinY = (-cam.y - 40) / cam.zoom;
      const vpMaxY = (h - cam.y + 40) / cam.zoom;

      const spotlightId = hoveredNodeId ?? selectedNodeId;
      const activeSet = spotlightId ? graph.adjacency.get(spotlightId) ?? new Set<string>() : null;
      const baseEdgeWidth = 1.15 / Math.max(0.55, Math.sqrt(cam.zoom));
      const hiEdgeWidth = 2 / Math.max(0.55, Math.sqrt(cam.zoom));

      // Batched background edges (3 GPU stroke calls instead of O(|E|) individual strokes)
      const highlightedEdges: ResolvedEdge[] = [];
      ctx.lineWidth = baseEdgeWidth;
      ctx.globalAlpha = spotlightId ? 0.1 : 0.28;
      ctx.strokeStyle = pal.muted;

      for (let pass = 0; pass < 3; pass++) {
        if (pass === 0) ctx.setLineDash([]);
        else if (pass === 1) ctx.setLineDash([5 / cam.zoom, 3 / cam.zoom]);
        else ctx.setLineDash([2.5 / cam.zoom, 3.5 / cam.zoom]);

        ctx.beginPath();
        let hasSeg = false;
        for (let i = 0; i < resolvedEdges.length; i++) {
          const edge = resolvedEdges[i]!;
          const targetPass = edge.kind === 'transclusion' ? 1 : edge.kind === 'tag' ? 2 : 0;
          if (targetPass !== pass) continue;

          if (
            spotlightId !== null &&
            (edge.sourceId === spotlightId || edge.targetId === spotlightId)
          ) {
            if (pass === targetPass) highlightedEdges.push(edge);
            continue;
          }
          const ax = edge.a.x;
          const ay = edge.a.y;
          const bx = edge.b.x;
          const by = edge.b.y;
          if (
            (ax < vpMinX && bx < vpMinX) ||
            (ax > vpMaxX && bx > vpMaxX) ||
            (ay < vpMinY && by < vpMinY) ||
            (ay > vpMaxY && by > vpMaxY)
          ) {
            continue;
          }
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          hasSeg = true;
        }
        if (hasSeg) ctx.stroke();
      }

      if (highlightedEdges.length > 0) {
        ctx.lineWidth = hiEdgeWidth;
        ctx.globalAlpha = 1;
        for (let i = 0; i < highlightedEdges.length; i++) {
          const edge = highlightedEdges[i]!;
          ctx.beginPath();
          if (edge.kind === 'transclusion') ctx.setLineDash([5 / cam.zoom, 3 / cam.zoom]);
          else if (edge.kind === 'tag') ctx.setLineDash([2.5 / cam.zoom, 3.5 / cam.zoom]);
          else ctx.setLineDash([]);
          ctx.strokeStyle =
            edge.kind === 'citation'
              ? pal.indigo
              : edge.kind === 'tag'
                ? pal.bamboo
                : pal.seal;
          ctx.moveTo(edge.a.x, edge.a.y);
          ctx.lineTo(edge.b.x, edge.b.y);
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);

      // Pass 1: Draw visible node circles, seed O(1) screen-space occupancy grid & collect on-screen label candidates
      const occupancy = new ScreenOccupancyGrid();
      const labelCandidates: KnowledgeGraphNode[] = [];
      const smallGraph = graph.nodes.length <= 64;

      for (let i = 0; i < graph.nodes.length; i++) {
        const node = graph.nodes[i]!;
        const sx = cam.x + node.x * cam.zoom;
        const sy = cam.y + node.y * cam.zoom;
        const sr = node.radius * cam.zoom;
        if (sx + sr < -180 || sx - sr > w + 180 || sy + sr < -32 || sy - sr > h + 32) {
          continue;
        }

        const isPrimary = node.id === spotlightId;
        const isNeighbor = activeSet ? activeSet.has(node.id) : false;
        const dimmed = Boolean(spotlightId && !isPrimary && !isNeighbor);

        if (sx + sr >= -8 && sx - sr <= w + 8 && sy + sr >= -8 && sy - sr <= h + 8) {
          ctx.globalAlpha = dimmed ? 0.2 : 1;
          ctx.beginPath();
          ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
          ctx.fillStyle =
            node.kind === 'source'
              ? pal.indigo
              : node.kind === 'tag'
                ? pal.bamboo
                : node.kind === 'desk'
                  ? pal.amber
                  : node.onActiveDesk
                    ? pal.seal
                    : pal.ink;
          ctx.fill();

          if (isPrimary || node.id === selectedNodeId) {
            ctx.lineWidth = 2.2 / cam.zoom;
            ctx.strokeStyle = pal.seal;
            ctx.stroke();
          }
        }

        if (sx + sr >= -20 && sx - sr <= w + 20 && sy + sr >= -20 && sy - sr <= h + 20) {
          occupancy.insert({
            x1: sx - sr - 3,
            y1: sy - sr - 3,
            x2: sx + sr + 3,
            y2: sy + sr + 3,
            ownerId: node.id
          });
        }

        if (
          sx >= -160 &&
          sx <= w + 160 &&
          sy >= -24 &&
          sy <= h + 24 &&
          (!spotlightId || isPrimary || isNeighbor) &&
          (isPrimary || isNeighbor || cam.zoom >= 0.62 || node.degree >= 2 || smallGraph)
        ) {
          labelCandidates.push(node);
        }
      }

      // Pass 2: Priority-sorted top-180 screen-space CJK labels via O(1) occupancy grid
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;

      const scoreNode = (n: KnowledgeGraphNode): number =>
        (n.id === spotlightId ? 10000 : 0) +
        (activeSet?.has(n.id) ? 5000 : 0) +
        (n.onActiveDesk ? 300 : 0) +
        (n.kind !== 'tag' ? 160 : 0) +
        n.degree * 12;

      labelCandidates.sort((a, b) => scoreNode(b) - scoreNode(a));
      const candidateLimit = Math.min(labelCandidates.length, MAX_VISIBLE_LABELS);

      for (let i = 0; i < candidateLimit; i++) {
        const node = labelCandidates[i]!;
        const isPrimary = node.id === spotlightId;
        const sx = cam.x + node.x * cam.zoom;
        const sy = cam.y + node.y * cam.zoom;
        const sr = Math.max(4, node.radius * cam.zoom);

        const fontSize = isPrimary ? 13 : 12.5;
        ctx.font = `${isPrimary ? 600 : 500} ${fontSize}px ${pal.fontUi}`;
        const text = node.label.length > 20 ? `${node.label.slice(0, 20)}…` : node.label;
        const tw = Math.ceil(ctx.measureText(text).width);
        const halfH = 8.5;

        const rightBox: ScreenBox = {
          x1: sx + sr + 6,
          y1: sy - halfH,
          x2: sx + sr + 6 + tw + 4,
          y2: sy + halfH
        };
        const leftBox: ScreenBox = {
          x1: sx - sr - 6 - tw - 4,
          y1: sy - halfH,
          x2: sx - sr - 6,
          y2: sy + halfH
        };

        let chosenBox: ScreenBox | null = null;
        let drawX = rightBox.x1;
        if (!occupancy.collides(rightBox, node.id)) {
          chosenBox = rightBox;
          drawX = rightBox.x1;
        } else if (!occupancy.collides(leftBox, node.id)) {
          chosenBox = leftBox;
          drawX = leftBox.x1 + 4;
        } else if (isPrimary) {
          chosenBox = rightBox;
          drawX = rightBox.x1;
        }

        if (!chosenBox) continue;
        occupancy.insert(chosenBox);

        ctx.globalAlpha = 1;
        ctx.lineWidth = 3.4;
        ctx.strokeStyle = pal.bg;
        ctx.strokeText(text, drawX, sy);
        ctx.fillStyle = pal.ink;
        ctx.fillText(text, drawX, sy);
      }

      ctx.restore();
    };

    drawRef.current = draw;
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(host);
    const mo = new MutationObserver(draw);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-paper']
    });
    return () => {
      if (drawRef.current === draw) drawRef.current = null;
      ro.disconnect();
      mo.disconnect();
    };
  }, [cam, canvasRef, graph, hostRef, hoveredNodeId, nodeById, paperStock, selectedNodeId, theme]);
}

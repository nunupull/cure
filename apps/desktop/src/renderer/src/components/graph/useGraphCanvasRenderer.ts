import { useEffect, type RefObject } from 'react';
import type {
  KnowledgeGraphNode,
  KnowledgeGraphProjection,
  ThemePreference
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

function boxesOverlap(a: ScreenBox, b: ScreenBox): boolean {
  return a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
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

export function useGraphCanvasRenderer(params: {
  hostRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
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
    graph,
    nodeById,
    cam,
    selectedNodeId,
    hoveredNodeId,
    theme,
    paperStock
  } = params;

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = hostRef.current;
    if (!canvas || !host) return;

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

      const spotlightId = hoveredNodeId ?? selectedNodeId;
      const activeSet = spotlightId ? graph.adjacency.get(spotlightId) ?? new Set<string>() : null;

      // Edges layer (world space)
      for (const edge of graph.edges) {
        const a = nodeById.get(edge.source);
        const b = nodeById.get(edge.target);
        if (!a || !b) continue;
        const highlighted =
          spotlightId !== null && (edge.source === spotlightId || edge.target === spotlightId);
        ctx.beginPath();
        if (edge.kind === 'transclusion') ctx.setLineDash([5 / cam.zoom, 3 / cam.zoom]);
        else if (edge.kind === 'tag') ctx.setLineDash([2.5 / cam.zoom, 3.5 / cam.zoom]);
        else ctx.setLineDash([]);
        ctx.lineWidth = (highlighted ? 2 : 1.15) / Math.max(0.55, Math.sqrt(cam.zoom));
        ctx.globalAlpha = highlighted ? 1 : spotlightId ? 0.1 : 0.28;
        ctx.strokeStyle = highlighted
          ? edge.kind === 'citation'
            ? pal.indigo
            : edge.kind === 'tag'
              ? pal.bamboo
              : pal.seal
          : pal.muted;
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // Pass 1: Draw all node circles & seed screen-space obstacle boxes
      const occupiedBoxes: ScreenBox[] = [];
      for (const node of graph.nodes) {
        const isPrimary = node.id === spotlightId;
        const isNeighbor = activeSet ? activeSet.has(node.id) : false;
        const dimmed = Boolean(spotlightId && !isPrimary && !isNeighbor);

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

        const sx = cam.x + node.x * cam.zoom;
        const sy = cam.y + node.y * cam.zoom;
        const sr = node.radius * cam.zoom;
        if (sx + sr >= -20 && sx - sr <= w + 20 && sy + sr >= -20 && sy - sr <= h + 20) {
          occupiedBoxes.push({
            x1: sx - sr - 3,
            y1: sy - sr - 3,
            x2: sx + sr + 3,
            y2: sy + sr + 3,
            ownerId: node.id
          });
        }
      }

      // Pass 2: Priority-sorted collision-free screen-space CJK labels with background halo
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;

      const labelCandidates = graph.nodes
        .filter((node) => {
          const isPrimary = node.id === spotlightId;
          const isNeighbor = activeSet ? activeSet.has(node.id) : false;
          if (spotlightId && !isPrimary && !isNeighbor) return false;
          return isPrimary || isNeighbor || cam.zoom >= 0.62 || node.degree >= 2 || graph.nodes.length <= 64;
        })
        .sort((a, b) => {
          const score = (n: KnowledgeGraphNode): number =>
            (n.id === spotlightId ? 10000 : 0) +
            (activeSet?.has(n.id) ? 5000 : 0) +
            (n.onActiveDesk ? 300 : 0) +
            (n.kind !== 'tag' ? 160 : 0) +
            n.degree * 12;
          return score(b) - score(a);
        });

      for (const node of labelCandidates) {
        const isPrimary = node.id === spotlightId;
        const sx = cam.x + node.x * cam.zoom;
        const sy = cam.y + node.y * cam.zoom;
        const sr = Math.max(4, node.radius * cam.zoom);
        if (sx < -160 || sx > w + 160 || sy < -24 || sy > h + 24) continue;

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

        const collides = (cand: ScreenBox): boolean =>
          occupiedBoxes.some((b) => b.ownerId !== node.id && boxesOverlap(cand, b));

        let chosenBox: ScreenBox | null = null;
        let drawX = rightBox.x1;
        if (!collides(rightBox)) {
          chosenBox = rightBox;
          drawX = rightBox.x1;
        } else if (!collides(leftBox)) {
          chosenBox = leftBox;
          drawX = leftBox.x1 + 4;
        } else if (isPrimary) {
          chosenBox = rightBox;
          drawX = rightBox.x1;
        }

        if (!chosenBox) continue;
        occupiedBoxes.push(chosenBox);

        ctx.globalAlpha = 1;
        ctx.lineWidth = 3.4;
        ctx.strokeStyle = pal.bg;
        ctx.strokeText(text, drawX, sy);
        ctx.fillStyle = pal.ink;
        ctx.fillText(text, drawX, sy);
      }

      ctx.restore();
    };

    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(host);
    const mo = new MutationObserver(draw);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-paper']
    });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [cam, canvasRef, graph, hostRef, hoveredNodeId, nodeById, paperStock, selectedNodeId, theme]);
}

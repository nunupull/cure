import { toast } from 'sonner';
import {
  computeKnowledgeGraphBounds,
  renderKnowledgeGraphToSvg,
  runGridForceLayout,
  sanitizeFilename,
  type KnowledgeGraphBounds,
  type KnowledgeGraphEdgeKind,
  type KnowledgeGraphNode,
  type KnowledgeGraphProjection
} from '@cure/core';
import {
  rasterizeSvgToRetinaPng,
  triggerBlobDownload
} from '../desk/deskVectorExportClient';

export const EDGE_KIND_FILTERS: ReadonlyArray<{ kind: KnowledgeGraphEdgeKind; label: string }> = [
  { kind: 'wikilink', label: '双链' },
  { kind: 'transclusion', label: '嵌入' },
  { kind: 'citation', label: '引用' },
  { kind: 'subdesk', label: '子白板' },
  { kind: 'tag', label: '标签' }
];

export const ALL_EDGE_KINDS: readonly KnowledgeGraphEdgeKind[] = EDGE_KIND_FILTERS.map((e) => e.kind);

export function pickDirectionalGraphNeighbor(
  nodes: readonly KnowledgeGraphNode[],
  currentId: string | null,
  dir: 'left' | 'right' | 'up' | 'down'
): KnowledgeGraphNode | null {
  if (nodes.length === 0) return null;
  const curIdx = currentId ? nodes.findIndex((n) => n.id === currentId) : -1;
  if (curIdx === -1) {
    return [...nodes].sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id))[0] ?? nodes[0]!;
  }
  const cur = nodes[curIdx]!;
  const vx = dir === 'right' ? 1 : dir === 'left' ? -1 : 0;
  const vy = dir === 'down' ? 1 : dir === 'up' ? -1 : 0;
  let best: KnowledgeGraphNode | null = null;
  let bestScore = Infinity;
  for (const cand of nodes) {
    if (cand.id === cur.id) continue;
    const dx = cand.x - cur.x;
    const dy = cand.y - cur.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.001) continue;
    const forward = dx * vx + dy * vy;
    if (forward / dist <= 0.15) continue;
    const perp = Math.abs(dx * vy - dy * vx);
    const score = forward + perp * 1.65;
    if (score < bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  if (best) return best;
  const step = dir === 'right' || dir === 'down' ? 1 : -1;
  return nodes[(curIdx + step + nodes.length) % nodes.length] ?? cur;
}

export function computeFittedGraphCamera(
  bounds: KnowledgeGraphBounds,
  viewportWidth: number,
  viewportHeight: number
): { x: number; y: number; zoom: number } {
  const bw = Math.max(240, bounds.maxX - bounds.minX);
  const bh = Math.max(180, bounds.maxY - bounds.minY);
  const pad = 72;
  const zoom = Math.max(
    0.25,
    Math.min(1.4, Math.min((viewportWidth - pad * 2) / bw, (viewportHeight - pad * 2) / bh))
  );
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  return {
    zoom,
    x: Math.round(viewportWidth / 2 - cx * zoom),
    y: Math.round(viewportHeight / 2 - cy * zoom)
  };
}

export async function exportKnowledgeGraphVisual(
  graph: KnowledgeGraphProjection,
  format: 'svg' | 'png',
  opts?: { title?: string; isDark?: boolean }
): Promise<void> {
  if (graph.nodes.length === 0) {
    toast.info('当前图谱没有可导出的节点');
    return;
  }
  if (graph.needsProgressiveLayout) {
    runGridForceLayout(graph.nodes, graph.edges, graph.nodes.length > 800 ? 42 : 76);
    graph.bounds = computeKnowledgeGraphBounds(graph.nodes, true);
    graph.needsProgressiveLayout = false;
  }
  const baseTitle = opts?.title?.trim() || '知识图谱';
  const { svg, width, height } = renderKnowledgeGraphToSvg(graph, {
    theme: opts?.isDark ? 'dark' : 'light',
    title: baseTitle
  });

  if (format === 'svg') {
    const filename = sanitizeFilename(baseTitle, 'svg');
    triggerBlobDownload(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), filename);
    toast.success(`已导出图谱矢量图（${filename}）`);
    return;
  }

  const pngBlob = await rasterizeSvgToRetinaPng(svg, width, height);
  const filename = sanitizeFilename(baseTitle, 'png');
  triggerBlobDownload(pngBlob, filename);
  toast.success(`已导出高清图谱图片（${filename}）`);
}

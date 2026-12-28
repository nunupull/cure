import type { KnowledgeGraphEdge, KnowledgeGraphNode } from './knowledge-graph';

/**
 * Deterministic O(N) spatial-hash grid repulsion + Hooke spring force layout solver,
 * tuned for horizontal CJK card/literature/tag label legibility (`v0.6.0`).
 */
export function runGridForceLayout(
  nodes: KnowledgeGraphNode[],
  edges: readonly KnowledgeGraphEdge[],
  iterations: number
): void {
  const n = nodes.length;
  if (n <= 1 || iterations <= 0) return;

  const idxById = new Map<string, number>();
  nodes.forEach((node, i) => idxById.set(node.id, i));
  const edgePairs: Array<[number, number, number]> = [];
  for (const e of edges) {
    const a = idxById.get(e.source);
    const b = idxById.get(e.target);
    if (a !== undefined && b !== undefined) {
      const ideal = e.kind === 'tag' ? 155 : e.kind === 'subdesk' ? 210 : 180;
      edgePairs.push([a, b, ideal]);
    }
  }

  const vx = new Float64Array(n);
  const vy = new Float64Array(n);
  const cellSize = 280;
  const maxRepelDistSq = cellSize * cellSize;

  for (let iter = 0; iter < iterations; iter++) {
    const alpha = 1 - iter / iterations;
    vx.fill(0);
    vy.fill(0);

    const grid = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const cx = Math.floor(nodes[i]!.x / cellSize);
      const cy = Math.floor(nodes[i]!.y / cellSize);
      const key = ((cx + 32768) << 16) | ((cy + 32768) & 0xffff);
      const bucket = grid.get(key);
      if (bucket) bucket.push(i);
      else grid.set(key, [i]);
    }

    for (let i = 0; i < n; i++) {
      const ni = nodes[i]!;
      const cx = Math.floor(ni.x / cellSize);
      const cy = Math.floor(ni.y / cellSize);
      for (let gx = cx - 1; gx <= cx + 1; gx++) {
        for (let gy = cy - 1; gy <= cy + 1; gy++) {
          const bucket = grid.get(((gx + 32768) << 16) | ((gy + 32768) & 0xffff));
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue;
            const nj = nodes[j]!;
            const dx = ni.x - nj.x;
            const dy = ni.y - nj.y;
            const dSq = dx * dx + dy * dy;
            if (dSq > maxRepelDistSq) continue;
            const dist = Math.max(14, Math.sqrt(dSq));
            const force = ((7200 * alpha) / (dist * dist)) * (ni.isOrphan || nj.isOrphan ? 0.72 : 1);
            const fx = (dx / dist) * force;
            const fy = (dy / dist) * force;
            vx[i]! += fx;
            vy[i]! += fy;
            vx[j]! -= fx;
            vy[j]! -= fy;
          }
        }
      }
      const grav = ni.isOrphan ? 0.009 : 0.013;
      vx[i]! -= ni.x * grav * alpha;
      vy[i]! -= ni.y * grav * alpha;
    }

    for (const [a, b, ideal] of edgePairs) {
      const na = nodes[a]!;
      const nb = nodes[b]!;
      const dx = nb.x - na.x;
      const dy = nb.y - na.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const pull = (dist - ideal) * 0.072 * alpha;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      vx[a]! += fx;
      vy[a]! += fy;
      vx[b]! -= fx;
      vy[b]! -= fy;
    }

    for (let i = 0; i < n; i++) {
      nodes[i]!.x += Math.max(-48, Math.min(48, vx[i]!));
      nodes[i]!.y += Math.max(-48, Math.min(48, vy[i]!));
    }
  }
}

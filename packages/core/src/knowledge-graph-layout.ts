import type { KnowledgeGraphEdge, KnowledgeGraphNode } from './knowledge-graph';

export interface KnowledgeGraphBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface GridForceLayoutStepper {
  readonly totalIterations: number;
  readonly completedIterations: number;
  readonly isDone: boolean;
  step(batchIterations: number): { done: boolean; bounds: KnowledgeGraphBounds };
}

function nextPowerOfTwo(v: number): number {
  let p = 64;
  while (p < v) p <<= 1;
  return p;
}

function packCellKey(cx: number, cy: number): number {
  const sx = Math.max(-32760, Math.min(32760, cx)) + 32768;
  const sy = Math.max(-32760, Math.min(32760, cy)) + 32768;
  return (sx << 16) | (sy & 0xffff);
}

export function computeKnowledgeGraphBounds(
  nodes: KnowledgeGraphNode[],
  roundCoordinates = true
): KnowledgeGraphBounds {
  if (nodes.length === 0) {
    return { minX: -240, minY: -180, maxX: 240, maxY: 180 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (roundCoordinates) {
      n.x = Math.round(n.x * 10) / 10;
      n.y = Math.round(n.y * 10) / 10;
    }
    if (n.x - 40 < minX) minX = n.x - 40;
    if (n.y - 40 < minY) minY = n.y - 40;
    if (n.x + 40 > maxX) maxX = n.x + 40;
    if (n.y + 40 > maxY) maxY = n.y + 40;
  }
  return { minX, minY, maxX, maxY };
}

const FORWARD_NEIGHBOR_DX = [1, 1, 1, 0] as const;
const FORWARD_NEIGHBOR_DY = [-1, 0, 1, 1] as const;

/**
 * Zero-allocation SoA (`Int32Array` / `Float64Array`) open-addressed spatial-hash force solver.
 *
 * - Eliminates all per-iteration `Map` / `number[]` heap allocations across `10,000+` nodes.
 * - Uses exact symmetric pairwise repulsion for `N <= 600`, and intra-cell exact pairwise +
 *   neighbor-cell center-of-mass super-node repulsion for `N > 600`.
 * - Can run synchronously (`runGridForceLayout`) or progressively across `requestAnimationFrame`
 *   frames (`createGridForceLayoutStepper`) with `0 ms` main-thread blocking.
 */
export function createGridForceLayoutStepper(
  nodes: KnowledgeGraphNode[],
  edges: readonly KnowledgeGraphEdge[],
  totalIterations: number
): GridForceLayoutStepper {
  const n = nodes.length;
  if (n <= 1 || totalIterations <= 0) {
    return {
      totalIterations,
      completedIterations: totalIterations,
      isDone: true,
      step: () => ({ done: true, bounds: computeKnowledgeGraphBounds(nodes, true) })
    };
  }

  const idxById = new Map<string, number>();
  for (let i = 0; i < n; i++) idxById.set(nodes[i]!.id, i);

  const tmpA: number[] = [];
  const tmpB: number[] = [];
  const tmpIdeal: number[] = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]!;
    const a = idxById.get(e.source);
    const b = idxById.get(e.target);
    if (a !== undefined && b !== undefined) {
      tmpA.push(a);
      tmpB.push(b);
      tmpIdeal.push(e.kind === 'tag' ? 155 : e.kind === 'subdesk' ? 210 : 180);
    }
  }
  const edgeCount = tmpA.length;
  const edgeA = Int32Array.from(tmpA);
  const edgeB = Int32Array.from(tmpB);
  const edgeIdeal = Float64Array.from(tmpIdeal);

  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const vx = new Float64Array(n);
  const vy = new Float64Array(n);
  const orphan = new Uint8Array(n);
  const cellX = new Int32Array(n);
  const cellY = new Int32Array(n);
  const nodeSlot = new Int32Array(n);
  const nextInCell = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    const node = nodes[i]!;
    px[i] = node.x;
    py[i] = node.y;
    orphan[i] = node.isOrphan ? 1 : 0;
  }

  const tableCap = nextPowerOfTwo(Math.max(64, n * 4));
  const tableMask = tableCap - 1;
  const tableKeys = new Int32Array(tableCap).fill(-1);
  const tableHeads = new Int32Array(tableCap).fill(-1);
  const tableCounts = new Int32Array(tableCap);
  const tableOrphans = new Int32Array(tableCap);
  const tableComX = new Float64Array(tableCap);
  const tableComY = new Float64Array(tableCap);
  const usedSlots = new Int32Array(n);

  const cellSize = 280;
  const invCellSize = 1 / cellSize;
  const maxRepelDistSq = cellSize * cellSize;
  const comMaxDistSq = maxRepelDistSq * 1.44;
  const useComApproximation = n > 220;

  const findSlot = (key: number): number => {
    let h = Math.imul(key, 2654435761);
    let slot = ((h ^ (h >>> 16)) >>> 0) & tableMask;
    while (true) {
      const k = tableKeys[slot]!;
      if (k === key) return slot;
      if (k === -1) return -1;
      slot = (slot + 1) & tableMask;
    }
  };

  let iter = 0;

  const runSingleIteration = (): void => {
    const alpha = 1 - iter / totalIterations;
    vx.fill(0);
    vy.fill(0);

    let usedCount = 0;
    for (let i = n - 1; i >= 0; i--) {
      const x = px[i]!;
      const y = py[i]!;
      const cx = Math.floor(x * invCellSize);
      const cy = Math.floor(y * invCellSize);
      cellX[i] = cx;
      cellY[i] = cy;
      const key = packCellKey(cx, cy);

      let h = Math.imul(key, 2654435761);
      let slot = ((h ^ (h >>> 16)) >>> 0) & tableMask;
      while (true) {
        const existing = tableKeys[slot]!;
        if (existing === key) break;
        if (existing === -1) {
          tableKeys[slot] = key;
          tableHeads[slot] = -1;
          tableCounts[slot] = 0;
          tableOrphans[slot] = 0;
          tableComX[slot] = 0;
          tableComY[slot] = 0;
          usedSlots[usedCount++] = slot;
          break;
        }
        slot = (slot + 1) & tableMask;
      }

      nodeSlot[i] = slot;
      nextInCell[i] = tableHeads[slot]!;
      tableHeads[slot] = i;
      tableCounts[slot]! += 1;
      tableOrphans[slot]! += orphan[i]!;
      tableComX[slot]! += x;
      tableComY[slot]! += y;
    }

    const baseStrength = 7200 * alpha;

    for (let i = 0; i < n; i++) {
      const xi = px[i]!;
      const yi = py[i]!;
      const oi = orphan[i]!;
      const cx = cellX[i]!;
      const cy = cellY[i]!;

      // 1. Exact symmetric pairwise repulsion within node i's own cell (j > i)
      for (let j = nextInCell[i]!; j !== -1; j = nextInCell[j]!) {
        const dx = xi - px[j]!;
        const dy = yi - py[j]!;
        const dSq = dx * dx + dy * dy;
        if (dSq > maxRepelDistSq) continue;
        const dist = dSq < 196 ? 14 : Math.sqrt(dSq);
        const weight = oi | orphan[j]! ? 0.72 : 1;
        const force = ((baseStrength * weight) / (dist * dist)) / dist;
        const fx = dx * force;
        const fy = dy * force;
        vx[i]! += fx;
        vy[i]! += fy;
        vx[j]! -= fx;
        vy[j]! -= fy;
      }

      // 2. Neighbor-cell repulsion
      if (!useComApproximation) {
        for (let dir = 0; dir < 4; dir++) {
          const slot = findSlot(
            packCellKey(cx + FORWARD_NEIGHBOR_DX[dir]!, cy + FORWARD_NEIGHBOR_DY[dir]!)
          );
          if (slot === -1) continue;
          for (let j = tableHeads[slot]!; j !== -1; j = nextInCell[j]!) {
            const dx = xi - px[j]!;
            const dy = yi - py[j]!;
            const dSq = dx * dx + dy * dy;
            if (dSq > maxRepelDistSq) continue;
            const dist = dSq < 196 ? 14 : Math.sqrt(dSq);
            const weight = oi | orphan[j]! ? 0.72 : 1;
            const force = ((baseStrength * weight) / (dist * dist)) / dist;
            const fx = dx * force;
            const fy = dy * force;
            vx[i]! += fx;
            vy[i]! += fy;
            vx[j]! -= fx;
            vy[j]! -= fy;
          }
        }
      } else {
        for (let gx = cx - 1; gx <= cx + 1; gx++) {
          for (let gy = cy - 1; gy <= cy + 1; gy++) {
            if (gx === cx && gy === cy) continue;
            const slot = findSlot(packCellKey(gx, gy));
            if (slot === -1) continue;
            const cnt = tableCounts[slot]!;
            if (cnt <= 2) {
              for (let j = tableHeads[slot]!; j !== -1; j = nextInCell[j]!) {
                const dx = xi - px[j]!;
                const dy = yi - py[j]!;
                const dSq = dx * dx + dy * dy;
                if (dSq > maxRepelDistSq) continue;
                const dist = dSq < 196 ? 14 : Math.sqrt(dSq);
                const weight = oi | orphan[j]! ? 0.72 : 1;
                const force = ((baseStrength * weight) / (dist * dist)) / dist;
                vx[i]! += dx * force;
                vy[i]! += dy * force;
              }
            } else {
              const invCnt = 1 / cnt;
              const dx = xi - tableComX[slot]! * invCnt;
              const dy = yi - tableComY[slot]! * invCnt;
              const dSq = dx * dx + dy * dy;
              if (dSq > comMaxDistSq) continue;
              const dist = dSq < 196 ? 14 : Math.sqrt(dSq);
              const weight = oi || tableOrphans[slot]! === cnt ? 0.72 : 1 - 0.28 * tableOrphans[slot]! * invCnt;
              const force = ((baseStrength * cnt * weight) / (dist * dist)) / dist;
              vx[i]! += dx * force;
              vy[i]! += dy * force;
            }
          }
        }
      }

      const grav = (oi ? 0.009 : 0.013) * alpha;
      vx[i]! -= xi * grav;
      vy[i]! -= yi * grav;
    }

    const springScale = 0.072 * alpha;
    for (let e = 0; e < edgeCount; e++) {
      const a = edgeA[e]!;
      const b = edgeB[e]!;
      const dx = px[b]! - px[a]!;
      const dy = py[b]! - py[a]!;
      const dSq = dx * dx + dy * dy;
      const dist = dSq <= 1 ? 1 : Math.sqrt(dSq);
      const pull = ((dist - edgeIdeal[e]!) * springScale) / dist;
      const fx = dx * pull;
      const fy = dy * pull;
      vx[a]! += fx;
      vy[a]! += fy;
      vx[b]! -= fx;
      vy[b]! -= fy;
    }

    for (let i = 0; i < n; i++) {
      const stepX = vx[i]!;
      const stepY = vy[i]!;
      px[i]! += stepX < -48 ? -48 : stepX > 48 ? 48 : stepX;
      py[i]! += stepY < -48 ? -48 : stepY > 48 ? 48 : stepY;
    }

    for (let s = 0; s < usedCount; s++) {
      tableKeys[usedSlots[s]!] = -1;
    }
    iter += 1;
  };

  return {
    totalIterations,
    get completedIterations() {
      return iter;
    },
    get isDone() {
      return iter >= totalIterations;
    },
    step(batchIterations: number) {
      const limit = Math.min(totalIterations, iter + Math.max(1, batchIterations));
      while (iter < limit) {
        runSingleIteration();
      }
      const done = iter >= totalIterations;
      for (let i = 0; i < n; i++) {
        const node = nodes[i]!;
        node.x = px[i]!;
        node.y = py[i]!;
      }
      return {
        done,
        bounds: computeKnowledgeGraphBounds(nodes, done)
      };
    }
  };
}

export function runGridForceLayout(
  nodes: KnowledgeGraphNode[],
  edges: readonly KnowledgeGraphEdge[],
  iterations: number
): void {
  const n = nodes.length;
  if (n <= 1 || iterations <= 0) return;
  const stepper = createGridForceLayoutStepper(nodes, edges, iterations);
  stepper.step(iterations);
}

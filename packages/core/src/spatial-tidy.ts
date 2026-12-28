/**
 * Spine-DAG-aware topological auto-tidy for whiteboard card selections.
 * Preserves narrative chains (`kind === 'spine'` threads) in deterministic left-to-right
 * reading columns while bin-packing remaining loose cards cleanly below.
 */

import { arrangeAsGrid, unionRects } from './spatial';
import type { Rect, Thread } from './types';

export interface TopologyTidyOptions {
  gap?: number;
  columnGap?: number;
  sectionGap?: number;
}

type SpineEdgeInput = Pick<
  Thread,
  'kind' | 'fromType' | 'fromId' | 'toType' | 'toId' | 'deletedAtHlc'
>;

function readingOrderCompare(
  a: { id: string; rect: Rect },
  b: { id: string; rect: Rect }
): number {
  const rowTol = 36;
  if (Math.abs(a.rect.y - b.rect.y) > rowTol) return a.rect.y - b.rect.y;
  if (a.rect.x !== b.rect.x) return a.rect.x - b.rect.x;
  return a.id.localeCompare(b.id);
}

/**
 * Arranges selected items respecting `spine` narrative connections:
 * - Connected `spine` chains (`A -> B -> C` and branching trees/DAGs) are laid out in
 *   topological left-to-right columns ordered by initial spatial reading order.
 * - Cycles in `spine` threads are broken deterministically using reading-order rank.
 * - Remaining unconnected items are arranged in a tidy grid below the narrative chains.
 */
export function arrangeSelectionTopology(
  items: ReadonlyArray<{ id: string; rect: Rect }>,
  threads: ReadonlyArray<SpineEdgeInput> = [],
  options: TopologyTidyOptions = {}
): Array<{ id: string; x: number; y: number }> {
  if (items.length === 0) return [];
  if (items.length === 1) {
    return [{ id: items[0]!.id, x: Math.round(items[0]!.rect.x), y: Math.round(items[0]!.rect.y) }];
  }

  const gap = options.gap ?? 28;
  const columnGap = options.columnGap ?? Math.max(48, gap + 24);
  const sectionGap = options.sectionGap ?? Math.max(44, gap + 16);

  const bounds = unionRects(items.map((i) => i.rect))!;
  const orderedItems = [...items].sort(readingOrderCompare);
  const itemById = new Map(orderedItems.map((it) => [it.id, it]));
  const rankById = new Map(orderedItems.map((it, idx) => [it.id, idx]));

  // Collect active `spine` edges strictly inside the selected item set
  const rawOutgoing = new Map<string, Set<string>>();
  const undirected = new Map<string, Set<string>>();
  let spineEdgeCount = 0;

  for (const t of threads) {
    if (
      t.deletedAtHlc !== null ||
      t.kind !== 'spine' ||
      t.fromType !== 'placement' ||
      t.toType !== 'placement' ||
      t.fromId === t.toId
    ) {
      continue;
    }
    if (!itemById.has(t.fromId) || !itemById.has(t.toId)) continue;
    let out = rawOutgoing.get(t.fromId);
    if (!out) {
      out = new Set();
      rawOutgoing.set(t.fromId, out);
    }
    if (!out.has(t.toId)) {
      out.add(t.toId);
      spineEdgeCount++;
    }
    let uFrom = undirected.get(t.fromId);
    if (!uFrom) {
      uFrom = new Set();
      undirected.set(t.fromId, uFrom);
    }
    uFrom.add(t.toId);
    let uTo = undirected.get(t.toId);
    if (!uTo) {
      uTo = new Set();
      undirected.set(t.toId, uTo);
    }
    uTo.add(t.fromId);
  }

  if (spineEdgeCount === 0) {
    return arrangeAsGrid(orderedItems, gap);
  }

  // Partition into spine-connected components (size >= 2) vs loose unconnected cards
  const visitedComp = new Set<string>();
  const spineComponents: string[][] = [];
  const looseItems: Array<{ id: string; rect: Rect }> = [];

  for (const it of orderedItems) {
    if (visitedComp.has(it.id)) continue;
    const neighbors = undirected.get(it.id);
    if (!neighbors || neighbors.size === 0) {
      visitedComp.add(it.id);
      looseItems.push(it);
      continue;
    }
    const comp: string[] = [];
    const queue = [it.id];
    visitedComp.add(it.id);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      comp.push(cur);
      const nexts = [...(undirected.get(cur) ?? [])].sort(
        (a, b) => (rankById.get(a) ?? 0) - (rankById.get(b) ?? 0)
      );
      for (const nx of nexts) {
        if (!visitedComp.has(nx)) {
          visitedComp.add(nx);
          queue.push(nx);
        }
      }
    }
    comp.sort((a, b) => (rankById.get(a) ?? 0) - (rankById.get(b) ?? 0));
    spineComponents.push(comp);
  }

  const placementsOut: Array<{ id: string; x: number; y: number }> = [];
  let cursorY = bounds.y;

  for (const comp of spineComponents) {
    const compSet = new Set(comp);
    // Build acyclic DAG for this component: break back-edges via DFS ordered by reading rank
    const dagOut = new Map<string, string[]>();
    const inDegree = new Map<string, number>();
    for (const id of comp) {
      dagOut.set(id, []);
      inDegree.set(id, 0);
    }

    const color = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
    const dfs = (u: string): void => {
      color.set(u, 1);
      const targets = [...(rawOutgoing.get(u) ?? [])]
        .filter((v) => compSet.has(v))
        .sort((a, b) => (rankById.get(a) ?? 0) - (rankById.get(b) ?? 0));
      for (const v of targets) {
        const st = color.get(v) ?? 0;
        if (st === 1) continue; // skip cycle-closing back-edge
        dagOut.get(u)!.push(v);
        inDegree.set(v, (inDegree.get(v) ?? 0) + 1);
        if (st === 0) dfs(v);
      }
      color.set(u, 2);
    };
    for (const id of comp) {
      if ((color.get(id) ?? 0) === 0) dfs(id);
    }

    // Longest-path column assignment via Kahn topological order
    const colOf = new Map<string, number>();
    const orderScore = new Map<string, number>();
    const q: string[] = [];
    for (const id of comp) {
      colOf.set(id, 0);
      orderScore.set(id, rankById.get(id) ?? 0);
      if ((inDegree.get(id) ?? 0) === 0) q.push(id);
    }

    const remIn = new Map(inDegree);
    while (q.length > 0) {
      q.sort((a, b) => (rankById.get(a) ?? 0) - (rankById.get(b) ?? 0));
      const u = q.shift()!;
      const uCol = colOf.get(u) ?? 0;
      const uScore = orderScore.get(u) ?? 0;
      for (const v of dagOut.get(u) ?? []) {
        const candCol = uCol + 1;
        if (candCol > (colOf.get(v) ?? 0)) {
          colOf.set(v, candCol);
          orderScore.set(v, uScore + (rankById.get(v) ?? 0) * 0.001);
        }
        const nextDeg = (remIn.get(v) ?? 1) - 1;
        remIn.set(v, nextDeg);
        if (nextDeg === 0) q.push(v);
      }
    }

    const columns = new Map<number, Array<{ id: string; rect: Rect }>>();
    let maxCol = 0;
    for (const id of comp) {
      const c = colOf.get(id) ?? 0;
      if (c > maxCol) maxCol = c;
      const arr = columns.get(c) ?? [];
      arr.push(itemById.get(id)!);
      columns.set(c, arr);
    }

    let colX = bounds.x;
    let compMaxBottom = cursorY;
    for (let c = 0; c <= maxCol; c++) {
      const colItems = columns.get(c) ?? [];
      colItems.sort(
        (a, b) =>
          (orderScore.get(a.id) ?? 0) - (orderScore.get(b.id) ?? 0) ||
          (rankById.get(a.id) ?? 0) - (rankById.get(b.id) ?? 0)
      );
      let colY = cursorY;
      let maxW = 0;
      for (const it of colItems) {
        placementsOut.push({
          id: it.id,
          x: Math.round(colX),
          y: Math.round(colY)
        });
        colY += it.rect.height + gap;
        if (it.rect.width > maxW) maxW = it.rect.width;
      }
      if (colItems.length > 0) {
        compMaxBottom = Math.max(compMaxBottom, colY - gap);
        colX += maxW + columnGap;
      }
    }

    cursorY = compMaxBottom + sectionGap;
  }

  if (looseItems.length > 0) {
    const packedLoose = arrangeAsGrid(looseItems, gap);
    const looseBounds = unionRects(looseItems.map((i) => i.rect))!;
    const shiftX = bounds.x - looseBounds.x;
    const shiftY = cursorY - looseBounds.y;
    for (const p of packedLoose) {
      placementsOut.push({
        id: p.id,
        x: Math.round(p.x + shiftX),
        y: Math.round(p.y + shiftY)
      });
    }
  }

  return placementsOut;
}

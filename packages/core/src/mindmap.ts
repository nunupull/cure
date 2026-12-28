/**
 * Live horizontal tidy-tree Mindmap projection of a Cure Desk.
 * Powered by `d3-hierarchy` (ISC) and `d3-path` (ISC).
 *
 * Hierarchy: Desk (root) -> nested Folios -> `spine` DAG forest of Placements
 * (cycles broken deterministically via Z-order). Editing the mindmap mutates
 * real Folios, Leaves, Placements, and `spine` Threads so Desk, Split,
 * Manuscript, and Mindmap stay a single source of truth.
 */

import { hierarchy, tree } from 'd3-hierarchy';
import { path as d3Path } from 'd3-path';
import { CURE_CONSTANTS, type Desk, type FlowRole, type Folio, type Leaf, type LeafTint, type Placement, type Thread } from './types';

export type MindmapNodeKind = 'desk' | 'folio' | 'placement';

export interface MindmapNodeData {
  id: string; // 'desk:<id>' | 'folio:<id>' | 'place:<id>'
  entityId: string;
  kind: MindmapNodeKind;
  label: string;
  subtitle?: string;
  tint: LeafTint;
  flowRole?: FlowRole;
  leafId?: string;
  depth: number;
  width: number;
  height: number;
  collapsed: boolean;
  hiddenChildCount: number;
  children?: MindmapNodeData[];
}

export interface MindmapLayoutNode extends Omit<MindmapNodeData, 'children'> {
  x: number; // left edge
  y: number; // top edge
  cx: number;
  cy: number;
}

export interface MindmapLayoutEdge {
  id: string;
  sourceId: string;
  targetId: string;
  d: string;
  tint: LeafTint;
  isAside: boolean;
  label: string;
  midX: number;
  midY: number;
  threadId: string | null;
}

export interface MindmapProjection {
  nodes: MindmapLayoutNode[];
  edges: MindmapLayoutEdge[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

function estimateNodeSize(label: string, kind: MindmapNodeKind): { width: number; height: number } {
  // Approximate visual width counting CJK glyphs as ~1.85 Latin chars
  let units = 0;
  for (const ch of label) {
    units += /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch) ? 1.85 : 1;
  }
  const minW = kind === 'desk' ? 180 : kind === 'folio' ? 156 : 168;
  const maxW = kind === 'desk' ? 280 : 250;
  const charPx = kind === 'desk' ? 8.8 : 7.6;
  const padX = kind === 'desk' ? 40 : 32;
  const rawW = Math.max(minW, units * charPx + padX);
  const width = Math.min(maxW, Math.round(rawW));
  const lines = Math.max(1, Math.min(3, Math.ceil(rawW / maxW)));
  const height = (kind === 'desk' ? 48 : 36) + (lines - 1) * 18;
  return { width, height };
}

function rowClusteredZSort<T extends { id: string; x: number; y: number }>(
  items: readonly T[],
  tolerance = CURE_CONSTANTS.ROW_CLUSTER_TOLERANCE_PX
): T[] {
  if (items.length <= 1) return [...items];
  const byY = [...items].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
  const rows: T[][] = [];
  for (const item of byY) {
    const lastRow = rows[rows.length - 1];
    if (!lastRow || Math.abs(item.y - lastRow[0]!.y) > tolerance) {
      rows.push([item]);
    } else {
      lastRow.push(item);
    }
  }
  const out: T[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x || a.y - b.y || a.id.localeCompare(b.id));
    out.push(...row);
  }
  return out;
}

function countDescendants(node: MindmapNodeData): number {
  if (!node.children || node.children.length === 0) return 0;
  let total = node.children.length;
  for (const c of node.children) total += countDescendants(c);
  return total;
}

function applyCollapse(node: MindmapNodeData, collapsedIds: ReadonlySet<string>): MindmapNodeData {
  if (!node.children || node.children.length === 0) return node;
  if (collapsedIds.has(node.id)) {
    return {
      ...node,
      collapsed: true,
      hiddenChildCount: countDescendants(node),
      children: []
    };
  }
  return {
    ...node,
    children: node.children.map((c) => applyCollapse(c, collapsedIds))
  };
}

export function projectDeskToMindmap(params: {
  desk: Desk;
  folios: readonly Folio[];
  placements: readonly Placement[];
  threads: readonly Thread[];
  leavesById: ReadonlyMap<string, Leaf>;
  collapsedIds?: ReadonlySet<string>;
}): MindmapProjection {
  const { desk, leavesById } = params;
  const collapsedIds = params.collapsedIds ?? new Set<string>();
  const activeFolios = params.folios.filter((f) => f.deskId === desk.id && f.deletedAtHlc === null);
  const activePlacements = params.placements.filter(
    (p) => p.deskId === desk.id && p.deletedAtHlc === null && p.flowRole !== 'excluded'
  );
  const activeSpines = params.threads.filter(
    (t) =>
      t.deskId === desk.id &&
      t.deletedAtHlc === null &&
      t.kind === 'spine' &&
      t.fromType === 'placement' &&
      t.toType === 'placement'
  );

  const placementById = new Map(activePlacements.map((p) => [p.id, p]));
  const folioById = new Map(activeFolios.map((f) => [f.id, f]));

  // Build spine parent -> children map scoped to active placements (single parent per node to stay a tree)
  const spineChildren = new Map<string, Placement[]>();
  const spineThreadByEdgeKey = new Map<string, Thread>();
  const hasSpineParent = new Set<string>();
  const sortedPlacementOrder = new Map(
    rowClusteredZSort(activePlacements).map((p, idx) => [p.id, idx])
  );
  const sortedSpines = [...activeSpines].sort((a, b) => {
    const ia = sortedPlacementOrder.get(a.fromId) ?? Number.MAX_SAFE_INTEGER;
    const ib = sortedPlacementOrder.get(b.fromId) ?? Number.MAX_SAFE_INTEGER;
    return ia - ib || a.id.localeCompare(b.id);
  });
  for (const t of sortedSpines) {
    if (t.fromId === t.toId) continue;
    const fromP = placementById.get(t.fromId);
    const toP = placementById.get(t.toId);
    if (!fromP || !toP) continue;
    if (hasSpineParent.has(toP.id)) continue;
    // Keep spine tree inside the same folio when both belong to different folios so chapters stay crisp
    if (fromP.folioId !== toP.folioId) continue;
    const list = spineChildren.get(fromP.id) ?? [];
    list.push(toP);
    spineChildren.set(fromP.id, list);
    hasSpineParent.add(toP.id);
    spineThreadByEdgeKey.set(`place:${fromP.id}->place:${toP.id}`, t);
  }

  const visitedPlacements = new Set<string>();
  const buildPlacementNode = (p: Placement, depth: number): MindmapNodeData => {
    visitedPlacements.add(p.id);
    const leaf = leavesById.get(p.leafId);
    const label = (leaf?.title || '未命名卡片').trim();
    const { width, height } = estimateNodeSize(label, 'placement');
    const rawKids = rowClusteredZSort(spineChildren.get(p.id) ?? []);
    const children: MindmapNodeData[] = [];
    for (const kid of rawKids) {
      if (visitedPlacements.has(kid.id)) continue;
      children.push(buildPlacementNode(kid, depth + 1));
    }
    return {
      id: `place:${p.id}`,
      entityId: p.id,
      kind: 'placement',
      label,
      tint: p.tint,
      flowRole: p.flowRole,
      leafId: p.leafId,
      depth,
      width,
      height,
      collapsed: false,
      hiddenChildCount: 0,
      children
    };
  };

  const buildBucketNodes = (bucket: Placement[], depth: number): MindmapNodeData[] => {
    const sorted = rowClusteredZSort(bucket);
    const roots = sorted.filter((p) => !hasSpineParent.has(p.id));
    const nodes: MindmapNodeData[] = [];
    for (const r of roots) {
      if (!visitedPlacements.has(r.id)) nodes.push(buildPlacementNode(r, depth));
    }
    // Break pure spine cycles by emitting any remaining unvisited placement in Z-order
    for (const p of sorted) {
      if (!visitedPlacements.has(p.id)) nodes.push(buildPlacementNode(p, depth));
    }
    return nodes;
  };

  const visitedFolios = new Set<string>();
  const buildFolioNode = (f: Folio, depth: number): MindmapNodeData => {
    visitedFolios.add(f.id);
    const label = (f.title || '未命名分组').trim();
    const { width, height } = estimateNodeSize(label, 'folio');
    const subFolios = rowClusteredZSort(
      activeFolios.filter((sf) => sf.parentFolioId === f.id && !visitedFolios.has(sf.id))
    ).map((sf) => buildFolioNode(sf, depth + 1));
    const memberPlacements = activePlacements.filter((p) => p.folioId === f.id);
    const memberNodes = buildBucketNodes(memberPlacements, depth + 1);
    return {
      id: `folio:${f.id}`,
      entityId: f.id,
      kind: 'folio',
      label,
      tint: f.tint,
      depth,
      width,
      height,
      collapsed: false,
      hiddenChildCount: 0,
      children: [...subFolios, ...memberNodes]
    };
  };

  const topFolios = rowClusteredZSort(
    activeFolios.filter((f) => !f.parentFolioId || !folioById.has(f.parentFolioId))
  );
  const rootChildren: MindmapNodeData[] = [];
  for (const f of topFolios) {
    if (!visitedFolios.has(f.id)) rootChildren.push(buildFolioNode(f, 1));
  }
  // Break cyclic parentFolioId chains (possible after concurrent LWW sync) so no folio subtree is hidden
  for (const f of rowClusteredZSort(activeFolios)) {
    if (!visitedFolios.has(f.id)) rootChildren.push(buildFolioNode(f, 1));
  }
  const loosePlacements = activePlacements.filter((p) => !p.folioId || !folioById.has(p.folioId));
  rootChildren.push(...buildBucketNodes(loosePlacements, 1));

  const rootLabel = (desk.title || '未命名白板').trim();
  const rootSize = estimateNodeSize(rootLabel, 'desk');
  const rawTree: MindmapNodeData = {
    id: `desk:${desk.id}`,
    entityId: desk.id,
    kind: 'desk',
    label: rootLabel,
    tint: 'default',
    depth: 0,
    width: rootSize.width,
    height: rootSize.height,
    collapsed: false,
    hiddenChildCount: 0,
    children: rootChildren
  };

  const pruned = applyCollapse(rawTree, collapsedIds);
  const root = hierarchy(pruned, (d) => d.children);

  // Use d3-hierarchy tidy tree layout with vertical separation scaled by node height
  const baseUnitY = 66;
  const colGapX = 88;
  const layout = tree<MindmapNodeData>()
    .nodeSize([baseUnitY, 260])
    .separation((a, b) => {
      const needed = (a.data.height + b.data.height) / 2 + (a.parent === b.parent ? 18 : 34);
      return Math.max(1, needed / baseUnitY);
    });
  layout(root);

  // Assign deterministic horizontal column offsets from the widest node in each depth column
  const maxWidthByDepth = new Map<number, number>();
  root.each((n) => {
    const prev = maxWidthByDepth.get(n.depth) ?? 0;
    if (n.data.width > prev) maxWidthByDepth.set(n.depth, n.data.width);
  });
  const colLeft = new Map<number, number>();
  let cursorX = 0;
  const maxDepth = Math.max(0, ...maxWidthByDepth.keys());
  for (let d = 0; d <= maxDepth; d++) {
    colLeft.set(d, cursorX);
    cursorX += (maxWidthByDepth.get(d) ?? 180) + colGapX;
  }

  const nodes: MindmapLayoutNode[] = [];
  const posById = new Map<string, MindmapLayoutNode>();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  root.each((n) => {
    const x = colLeft.get(n.depth) ?? 0;
    const cy = n.x ?? 0;
    const y = cy - n.data.height / 2;
    const { children: _ignored, ...rest } = n.data;
    const item: MindmapLayoutNode = {
      ...rest,
      x,
      y,
      cx: x + n.data.width / 2,
      cy
    };
    nodes.push(item);
    posById.set(item.id, item);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + item.width > maxX) maxX = x + item.width;
    if (y + item.height > maxY) maxY = y + item.height;
  });

  const edges: MindmapLayoutEdge[] = [];
  for (const link of root.links()) {
    const s = posById.get(link.source.data.id);
    const t = posById.get(link.target.data.id);
    if (!s || !t) continue;
    const sx = s.x + s.width;
    const sy = s.cy;
    const tx = t.x;
    const ty = t.cy;
    const midX = sx + (tx - sx) * 0.5;
    const midY = (sy + ty) * 0.5;
    const p = d3Path();
    p.moveTo(sx, sy);
    p.bezierCurveTo(midX, sy, midX, ty, tx, ty);
    const edgeKey = `${s.id}->${t.id}`;
    const matchedThread = spineThreadByEdgeKey.get(edgeKey) ?? null;
    edges.push({
      id: edgeKey,
      sourceId: s.id,
      targetId: t.id,
      d: p.toString(),
      tint: t.tint,
      isAside: t.flowRole === 'aside',
      label: matchedThread?.label?.trim() ?? '',
      midX: Math.round(midX),
      midY: Math.round(midY),
      threadId: matchedThread?.id ?? null
    });
  }

  return {
    nodes,
    edges,
    bounds: Number.isFinite(minX) ? { minX, minY, maxX, maxY } : { minX: 0, minY: 0, maxX: 400, maxY: 200 }
  };
}

export function parseMindmapNodeId(
  nodeId: string
): { kind: MindmapNodeKind; entityId: string } | null {
  if (nodeId.startsWith('desk:')) return { kind: 'desk', entityId: nodeId.slice(5) };
  if (nodeId.startsWith('folio:')) return { kind: 'folio', entityId: nodeId.slice(6) };
  if (nodeId.startsWith('place:')) return { kind: 'placement', entityId: nodeId.slice(6) };
  return null;
}

export type MindmapReparentPlan =
  | {
      ok: true;
      folioPatch?: { id: string; parentFolioId: string | null };
      placementPatches: Array<{ id: string; folioId: string | null; x?: number; y?: number }>;
      removeThreadIds: string[];
      createSpine?: { fromId: string; toId: string };
    }
  | {
      ok: false;
      reason: 'root' | 'self' | 'cycle' | 'invalid_target' | 'not_found';
    };

/**
 * Computes a cycle-safe bidirectional reparenting mutation plan when dragging
 * a Folio or Placement node onto another node (`desk:*`, `folio:*`, or `place:*`) in Mindmap view.
 */
export function reparentMindmapNode(params: {
  deskId: string;
  dragNodeId: string;
  targetNodeId: string;
  folios: readonly Folio[];
  placements: readonly Placement[];
  threads: readonly Thread[];
}): MindmapReparentPlan {
  if (params.dragNodeId === params.targetNodeId) return { ok: false, reason: 'self' };
  const drag = parseMindmapNodeId(params.dragNodeId);
  const target = parseMindmapNodeId(params.targetNodeId);
  if (!drag || !target) return { ok: false, reason: 'invalid_target' };
  if (drag.kind === 'desk') return { ok: false, reason: 'root' };

  const activeFolios = params.folios.filter((f) => f.deskId === params.deskId && f.deletedAtHlc === null);
  const activePlacements = params.placements.filter(
    (p) => p.deskId === params.deskId && p.deletedAtHlc === null
  );
  const activeSpines = params.threads.filter(
    (t) =>
      t.deskId === params.deskId &&
      t.deletedAtHlc === null &&
      t.kind === 'spine' &&
      t.fromType === 'placement' &&
      t.toType === 'placement'
  );

  const folioById = new Map(activeFolios.map((f) => [f.id, f]));
  const placementById = new Map(activePlacements.map((p) => [p.id, p]));

  if (drag.kind === 'folio') {
    const dragFolio = folioById.get(drag.entityId);
    if (!dragFolio) return { ok: false, reason: 'not_found' };
    if (target.kind === 'placement') return { ok: false, reason: 'invalid_target' };
    if (target.kind === 'desk') {
      return {
        ok: true,
        folioPatch: { id: dragFolio.id, parentFolioId: null },
        placementPatches: [],
        removeThreadIds: []
      };
    }
    const targetFolio = folioById.get(target.entityId);
    if (!targetFolio) return { ok: false, reason: 'not_found' };

    // Prevent parenting a Folio under itself or any of its descendants
    const seen = new Set<string>([dragFolio.id]);
    let cursor: string | null = targetFolio.id;
    while (cursor) {
      if (seen.has(cursor)) return { ok: false, reason: 'cycle' };
      seen.add(cursor);
      cursor = folioById.get(cursor)?.parentFolioId ?? null;
    }
    return {
      ok: true,
      folioPatch: { id: dragFolio.id, parentFolioId: targetFolio.id },
      placementPatches: [],
      removeThreadIds: []
    };
  }

  // Dragging a placement node
  const dragPlace = placementById.get(drag.entityId);
  if (!dragPlace) return { ok: false, reason: 'not_found' };

  // Collect dragPlace + its active same-folio spine descendants so the entire branch moves together
  const spineKids = new Map<string, string[]>();
  for (const t of activeSpines) {
    if (t.fromId === t.toId) continue;
    const fp = placementById.get(t.fromId);
    const tp = placementById.get(t.toId);
    if (!fp || !tp || fp.folioId !== tp.folioId) continue;
    const arr = spineKids.get(fp.id) ?? [];
    arr.push(tp.id);
    spineKids.set(fp.id, arr);
  }

  const subtreeIds = new Set<string>();
  const stack = [dragPlace.id];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (subtreeIds.has(cur)) continue;
    subtreeIds.add(cur);
    for (const kid of spineKids.get(cur) ?? []) {
      if (!subtreeIds.has(kid)) stack.push(kid);
    }
  }

  const incomingSpineThreadIds = activeSpines
    .filter((t) => t.toId === dragPlace.id)
    .map((t) => t.id);

  if (target.kind === 'desk') {
    const patches = [...subtreeIds].map((id) => ({ id, folioId: null }));
    return {
      ok: true,
      placementPatches: patches,
      removeThreadIds: incomingSpineThreadIds
    };
  }

  if (target.kind === 'folio') {
    const targetFolio = folioById.get(target.entityId);
    if (!targetFolio) return { ok: false, reason: 'not_found' };
    const needSpatialMove = dragPlace.folioId !== targetFolio.id;
    const dx = needSpatialMove ? targetFolio.x + 36 - dragPlace.x : 0;
    const dy = needSpatialMove ? targetFolio.y + 68 - dragPlace.y : 0;
    const patches = [...subtreeIds].map((id) => {
      const p = placementById.get(id)!;
      return needSpatialMove
        ? { id, folioId: targetFolio.id, x: Math.round(p.x + dx), y: Math.round(p.y + dy) }
        : { id, folioId: targetFolio.id };
    });
    return {
      ok: true,
      placementPatches: patches,
      removeThreadIds: incomingSpineThreadIds
    };
  }

  // Target is another placement
  const targetPlace = placementById.get(target.entityId);
  if (!targetPlace) return { ok: false, reason: 'not_found' };
  if (subtreeIds.has(targetPlace.id)) return { ok: false, reason: 'cycle' };

  // Also verify targetPlace cannot reach dragPlace backwards if cycle already existed in raw threads
  const targetFolioId = targetPlace.folioId;
  const patches = [...subtreeIds].map((id) => ({ id, folioId: targetFolioId }));
  return {
    ok: true,
    placementPatches: patches,
    removeThreadIds: incomingSpineThreadIds,
    createSpine: { fromId: targetPlace.id, toId: dragPlace.id }
  };
}

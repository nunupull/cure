/**
 * Nested Sub-Board Portals, cycle-safe hierarchy & breadcrumb resolution,
 * collapsed Folio compact geometry, and O(L + P) multi-board / unplaced card indexing.
 * Pure zero-dependency TypeScript (browser + Node compatible).
 */

import { parseLeafAssetData } from './assets';
import {
  CURE_CONSTANTS,
  type Desk,
  type FlowRole,
  type Folio,
  type Leaf,
  type LeafTint,
  type Placement
} from './types';

export const COLLAPSED_FOLIO_MAX_WIDTH = 320;
export const COLLAPSED_FOLIO_MIN_WIDTH = 200;

export function collapsedFolioWidth(folio: Pick<Folio, 'width' | 'isCollapsed'>): number {
  if (!folio.isCollapsed) return folio.width;
  return Math.max(COLLAPSED_FOLIO_MIN_WIDTH, Math.min(folio.width, COLLAPSED_FOLIO_MAX_WIDTH));
}

/* ---------- Sub-Board Portal Metadata & Serialization ---------- */

export interface SubDeskPortalPayload {
  targetDeskId: string;
  caption?: string;
}

export function buildSubDeskPortalWidgetData(
  params: SubDeskPortalPayload
): Record<string, unknown> {
  const targetDeskId = params.targetDeskId.trim();
  if (!targetDeskId) {
    throw new Error('targetDeskId is required for sub-board portal');
  }
  return {
    assetType: 'subdesk',
    targetDeskId,
    formatLabel: '子白板',
    caption: (params.caption ?? '').trim()
  };
}

export function buildSubDeskPortalMarkdown(title: string, caption = ''): string {
  const cleanTitle = title.trim() || '未命名白板';
  const cleanCaption = caption.trim();
  return cleanCaption
    ? `## ${cleanTitle}\n\n> 子白板入口\n\n${cleanCaption}`
    : `## ${cleanTitle}\n\n> 子白板入口`;
}

export function buildSubDeskPortalPlainText(title: string, caption = ''): string {
  return [title.trim() || '未命名白板', caption.trim(), '子白板'].filter(Boolean).join('\n');
}

export function extractSubDeskTargetId(
  leaf: Pick<Leaf, 'kind' | 'widgetData'> | null | undefined
): string | null {
  if (!leaf || leaf.kind !== 'asset') return null;
  const parsed = parseLeafAssetData(leaf.widgetData);
  if (!parsed || parsed.assetType !== 'subdesk') return null;
  const id = typeof parsed.targetDeskId === 'string' ? parsed.targetDeskId.trim() : '';
  return id.length > 0 ? id : null;
}

export function isSubDeskPortalWidgetData(widgetData: unknown): boolean {
  if (!widgetData || typeof widgetData !== 'object' || Array.isArray(widgetData)) return false;
  const parsed = parseLeafAssetData(widgetData as Record<string, unknown>);
  if (!parsed || parsed.assetType !== 'subdesk') return false;
  return typeof parsed.targetDeskId === 'string' && parsed.targetDeskId.trim().length > 0;
}

export function isSubDeskPortalLeaf(
  leaf: Pick<Leaf, 'kind' | 'widgetData'> | null | undefined
): boolean {
  return extractSubDeskTargetId(leaf) !== null;
}

/* ---------- Cycle-Safe Sub-Board Directed Graph & Breadcrumb Resolution ---------- */

export interface SubDeskGraph {
  childrenByDesk: Map<string, Set<string>>;
  parentsByDesk: Map<string, string[]>;
}

export type MinimalPortalLeaf = Pick<Leaf, 'id' | 'kind' | 'widgetData' | 'deletedAtHlc'>;

function isLiveDesk(desk: Desk | undefined): desk is Desk {
  return Boolean(desk && desk.deletedAtHlc === null && !desk.id.startsWith('bench-desk-'));
}

export function buildSubDeskGraph(params: {
  desks: Iterable<Desk>;
  placements: Iterable<Placement>;
  leavesById: ReadonlyMap<string, MinimalPortalLeaf>;
}): SubDeskGraph {
  const liveDesks = new Map<string, Desk>();
  for (const d of params.desks) {
    if (isLiveDesk(d)) liveDesks.set(d.id, d);
  }

  const childrenByDesk = new Map<string, Set<string>>();
  const rawParents = new Map<string, Set<string>>();

  const addEdge = (parentId: string, childId: string): void => {
    if (parentId === childId) return;
    if (!liveDesks.has(parentId) || !liveDesks.has(childId)) return;
    let children = childrenByDesk.get(parentId);
    if (!children) {
      children = new Set();
      childrenByDesk.set(parentId, children);
    }
    children.add(childId);

    let parents = rawParents.get(childId);
    if (!parents) {
      parents = new Set();
      rawParents.set(childId, parents);
    }
    parents.add(parentId);
  };

  for (const d of liveDesks.values()) {
    if (d.parentDeskId && liveDesks.has(d.parentDeskId) && d.parentDeskId !== d.id) {
      addEdge(d.parentDeskId, d.id);
    }
  }

  for (const p of params.placements) {
    if (p.deletedAtHlc !== null) continue;
    if (!liveDesks.has(p.deskId)) continue;
    const leaf = params.leavesById.get(p.leafId);
    if (!leaf || leaf.deletedAtHlc !== null) continue;
    const targetId = extractSubDeskTargetId(leaf);
    if (targetId && liveDesks.has(targetId) && targetId !== p.deskId) {
      addEdge(p.deskId, targetId);
    }
  }

  const parentsByDesk = new Map<string, string[]>();
  for (const [childId, parentSet] of rawParents) {
    const childDesk = liveDesks.get(childId);
    const ordered = [...parentSet].sort((a, b) => {
      if (childDesk?.parentDeskId === a) return -1;
      if (childDesk?.parentDeskId === b) return 1;
      const da = liveDesks.get(a)!;
      const db = liveDesks.get(b)!;
      return da.createdAt - db.createdAt || da.id.localeCompare(db.id);
    });
    parentsByDesk.set(childId, ordered);
  }

  return { childrenByDesk, parentsByDesk };
}

export type SubDeskEmbedCheckResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'self' | 'missing_desk' | 'cycle';
      cyclePath: string[];
    };

/**
 * Verifies whether placing a portal to `targetDeskId` onto `hostDeskId` is safe.
 * Rejects direct self-embedding (`A -> A`) and any multi-hop cycle (`A -> B -> ... -> A`).
 */
export function canEmbedSubDesk(params: {
  hostDeskId: string;
  targetDeskId: string;
  desks: Iterable<Desk>;
  placements: Iterable<Placement>;
  leavesById: ReadonlyMap<string, MinimalPortalLeaf>;
}): SubDeskEmbedCheckResult {
  const { hostDeskId, targetDeskId } = params;
  const liveDesks = new Map<string, Desk>();
  for (const d of params.desks) {
    if (isLiveDesk(d)) liveDesks.set(d.id, d);
  }

  if (!liveDesks.has(hostDeskId) || !liveDesks.has(targetDeskId)) {
    return { ok: false, reason: 'missing_desk', cyclePath: [] };
  }
  if (hostDeskId === targetDeskId) {
    return { ok: false, reason: 'self', cyclePath: [hostDeskId, targetDeskId] };
  }

  const { childrenByDesk } = buildSubDeskGraph(params);
  const visited = new Set<string>([targetDeskId]);
  const prevByNode = new Map<string, string>();
  const queue: string[] = [targetDeskId];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const children = childrenByDesk.get(cur);
    if (!children) continue;
    for (const next of children) {
      if (next === hostDeskId) {
        const chain: string[] = [hostDeskId];
        let step: string | undefined = cur;
        while (step !== undefined) {
          chain.push(step);
          step = prevByNode.get(step);
        }
        chain.reverse();
        return { ok: false, reason: 'cycle', cyclePath: [hostDeskId, ...chain] };
      }
      if (!visited.has(next)) {
        visited.add(next);
        prevByNode.set(next, cur);
        queue.push(next);
      }
    }
  }

  return { ok: true };
}

/**
 * Resolves a cycle-free breadcrumb chain `[RootDesk, ..., ActiveDesk]` for `activeDeskId`.
 * Honors runtime `navigationTrail` when structurally valid (disambiguating multi-parent sub-boards),
 * and falls back to structural portal/parent edges when opening a sub-board directly.
 */
export function resolveDeskBreadcrumbTrail(params: {
  activeDeskId: string;
  navigationTrail?: readonly string[];
  desksById: ReadonlyMap<string, Desk>;
  placements: Iterable<Placement>;
  leavesById: ReadonlyMap<string, MinimalPortalLeaf>;
  maxDepth?: number;
}): Desk[] {
  const maxDepth = Math.max(2, params.maxDepth ?? 12);
  const active = params.desksById.get(params.activeDeskId);
  if (!isLiveDesk(active)) return [];

  const graph = buildSubDeskGraph({
    desks: params.desksById.values(),
    placements: params.placements,
    leavesById: params.leavesById
  });

  const chainIds: string[] = [];
  const seen = new Set<string>();

  if (params.navigationTrail && params.navigationTrail.length > 0) {
    const idx = params.navigationTrail.indexOf(params.activeDeskId);
    if (idx > 0) {
      // Walk backward from activeDeskId along the explicit navigation trail while edges remain valid
      const reversedValid: string[] = [params.activeDeskId];
      seen.add(params.activeDeskId);
      let childId = params.activeDeskId;
      for (let i = idx - 1; i >= 0 && reversedValid.length < maxDepth; i--) {
        const candidateParent = params.navigationTrail[i]!;
        if (seen.has(candidateParent)) break;
        const d = params.desksById.get(candidateParent);
        if (!isLiveDesk(d)) break;
        const children = graph.childrenByDesk.get(candidateParent);
        if (!children || !children.has(childId)) break;
        reversedValid.push(candidateParent);
        seen.add(candidateParent);
        childId = candidateParent;
      }
      reversedValid.reverse();
      chainIds.push(...reversedValid);
    }
  }

  if (chainIds.length === 0) {
    chainIds.push(params.activeDeskId);
    seen.add(params.activeDeskId);
  }

  // Prepend any higher structural ancestors above the current chain head
  while (chainIds.length < maxDepth) {
    const headId = chainIds[0]!;
    const parents = graph.parentsByDesk.get(headId);
    if (!parents || parents.length === 0) break;
    const nextParent = parents.find((pid) => !seen.has(pid));
    if (!nextParent) break;
    seen.add(nextParent);
    chainIds.unshift(nextParent);
  }

  return chainIds
    .map((id) => params.desksById.get(id))
    .filter((d): d is Desk => isLiveDesk(d));
}

/* ---------- Spatial Mini-Constellation Preview ---------- */

export interface ConstellationFolioNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  tint: LeafTint;
  isCollapsed: boolean;
}

export interface ConstellationCardNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  tint: LeafTint;
  isAside: boolean;
  isSubDesk: boolean;
}

export interface SubDeskConstellation {
  viewWidth: number;
  viewHeight: number;
  cardCount: number;
  sectionCount: number;
  folios: ConstellationFolioNode[];
  cards: ConstellationCardNode[];
}

export function computeSubDeskConstellation(params: {
  folios: readonly Folio[];
  placements: readonly Placement[];
  leavesById?: ReadonlyMap<string, MinimalPortalLeaf>;
  viewWidth?: number;
  viewHeight?: number;
  padding?: number;
  maxCardNodes?: number;
}): SubDeskConstellation {
  const viewWidth = params.viewWidth ?? 248;
  const viewHeight = params.viewHeight ?? 84;
  const padding = params.padding ?? 8;
  const maxCardNodes = Math.max(8, params.maxCardNodes ?? 72);

  const activeFolios = params.folios.filter((f) => f.deletedAtHlc === null);
  const collapsedIds = new Set<string>();
  for (const f of activeFolios) {
    if (f.isCollapsed) collapsedIds.add(f.id);
  }

  const activePlacements = params.placements.filter((p) => {
    if (p.deletedAtHlc !== null) return false;
    if (params.leavesById) {
      const leaf = params.leavesById.get(p.leafId);
      if (!leaf || leaf.deletedAtHlc !== null) return false;
    }
    return true;
  });

  const visiblePlacements = activePlacements.filter(
    (p) => !p.folioId || !collapsedIds.has(p.folioId)
  );

  if (activeFolios.length === 0 && visiblePlacements.length === 0) {
    return {
      viewWidth,
      viewHeight,
      cardCount: activePlacements.length,
      sectionCount: activeFolios.length,
      folios: [],
      cards: []
    };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const includeRect = (x: number, y: number, w: number, h: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + w > maxX) maxX = x + w;
    if (y + h > maxY) maxY = y + h;
  };

  for (const f of activeFolios) {
    const fw = collapsedFolioWidth(f);
    const fh = f.isCollapsed ? CURE_CONSTANTS.FOLIO_HEADER_HEIGHT : f.height;
    includeRect(f.x, f.y, fw, fh);
  }
  for (const p of visiblePlacements) {
    const ph = p.isFolded
      ? CURE_CONSTANTS.LEAF_FOLDED_HEIGHT
      : p.height > 0
        ? p.height
        : 168;
    includeRect(p.x, p.y, p.width, ph);
  }

  const rawW = Math.max(1, maxX - minX);
  const rawH = Math.max(1, maxY - minY);
  const spanW = Math.max(rawW, 720);
  const spanH = Math.max(rawH, 280);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;

  const innerW = Math.max(16, viewWidth - padding * 2);
  const innerH = Math.max(16, viewHeight - padding * 2);
  const scale = Math.min(innerW / spanW, innerH / spanH);

  const projectX = (wx: number): number =>
    Math.round((viewWidth / 2 + (wx - cx) * scale) * 10) / 10;
  const projectY = (wy: number): number =>
    Math.round((viewHeight / 2 + (wy - cy) * scale) * 10) / 10;

  const folioNodes: ConstellationFolioNode[] = activeFolios.map((f) => {
    const fw = collapsedFolioWidth(f);
    const fh = f.isCollapsed ? CURE_CONSTANTS.FOLIO_HEADER_HEIGHT : f.height;
    return {
      id: f.id,
      x: projectX(f.x),
      y: projectY(f.y),
      width: Math.max(6, Math.round(fw * scale * 10) / 10),
      height: Math.max(4, Math.round(fh * scale * 10) / 10),
      tint: f.tint,
      isCollapsed: f.isCollapsed
    };
  });

  const stride =
    visiblePlacements.length > maxCardNodes
      ? Math.ceil(visiblePlacements.length / maxCardNodes)
      : 1;
  const cardNodes: ConstellationCardNode[] = [];
  for (let i = 0; i < visiblePlacements.length; i += stride) {
    const p = visiblePlacements[i]!;
    const ph = p.isFolded
      ? CURE_CONSTANTS.LEAF_FOLDED_HEIGHT
      : p.height > 0
        ? p.height
        : 168;
    const leaf = params.leavesById?.get(p.leafId);
    cardNodes.push({
      id: p.id,
      x: projectX(p.x),
      y: projectY(p.y),
      width: Math.max(4, Math.round(p.width * scale * 10) / 10),
      height: Math.max(3, Math.round(ph * scale * 10) / 10),
      tint: p.tint,
      isAside: p.flowRole === 'aside',
      isSubDesk: isSubDeskPortalLeaf(leaf)
    });
  }

  return {
    viewWidth,
    viewHeight,
    cardCount: activePlacements.length,
    sectionCount: activeFolios.length,
    folios: folioNodes,
    cards: cardNodes
  };
}

/* ---------- Multi-Board Card Reuse & Unplaced Card Filtering ---------- */

export interface LeafDeskAppearance {
  placementId: string;
  deskId: string;
  deskTitle: string;
  folioId: string | null;
  folioTitle: string | null;
  x: number;
  y: number;
  flowRole: FlowRole;
}

export function getLeafDeskAppearances(params: {
  leafId: string;
  placements: Iterable<Placement>;
  desksById: ReadonlyMap<string, Desk>;
  foliosById?: ReadonlyMap<string, Folio>;
}): LeafDeskAppearance[] {
  const out: Array<LeafDeskAppearance & { deskCreatedAt: number }> = [];
  for (const p of params.placements) {
    if (p.deletedAtHlc !== null || p.leafId !== params.leafId) continue;
    const desk = params.desksById.get(p.deskId);
    if (!isLiveDesk(desk)) continue;
    const folio =
      p.folioId && params.foliosById ? params.foliosById.get(p.folioId) : undefined;
    const liveFolio = folio && folio.deletedAtHlc === null ? folio : null;
    out.push({
      placementId: p.id,
      deskId: desk.id,
      deskTitle: desk.title || '未命名白板',
      folioId: liveFolio?.id ?? null,
      folioTitle: liveFolio?.title ?? null,
      x: Math.round(p.x),
      y: Math.round(p.y),
      flowRole: p.flowRole,
      deskCreatedAt: desk.createdAt
    });
  }
  out.sort(
    (a, b) =>
      a.deskCreatedAt - b.deskCreatedAt ||
      a.y - b.y ||
      a.x - b.x ||
      a.placementId.localeCompare(b.placementId)
  );
  return out.map(({ deskCreatedAt: _unused, ...item }) => item);
}

export type LibraryFilterMode = 'all' | 'unplaced' | 'multi-board';

export interface LibraryLeafEntry {
  leaf: Leaf;
  placementCount: number;
  deskIds: string[];
  appearances: LeafDeskAppearance[];
}

export interface FilteredLibraryResult {
  items: LibraryLeafEntry[];
  counts: {
    all: number;
    unplaced: number;
    multiBoard: number;
  };
}

/**
 * Single-pass O(L + P) library indexer & filter supporting "全部", "未入板", and "多白板复用".
 */
export function filterLibraryLeaves(params: {
  leaves: Iterable<Leaf>;
  placements: Iterable<Placement>;
  desksById: ReadonlyMap<string, Desk>;
  foliosById?: ReadonlyMap<string, Folio>;
  mode?: LibraryFilterMode;
  query?: string;
  includeSubDeskPortals?: boolean;
}): FilteredLibraryResult {
  const mode = params.mode ?? 'all';
  const q = (params.query ?? '').trim().toLowerCase();
  const includePortals = params.includeSubDeskPortals === true;

  const appearancesByLeaf = new Map<
    string,
    Array<LeafDeskAppearance & { deskCreatedAt: number }>
  >();

  for (const p of params.placements) {
    if (p.deletedAtHlc !== null) continue;
    const desk = params.desksById.get(p.deskId);
    if (!isLiveDesk(desk)) continue;
    const folio =
      p.folioId && params.foliosById ? params.foliosById.get(p.folioId) : undefined;
    const liveFolio = folio && folio.deletedAtHlc === null ? folio : null;
    let bucket = appearancesByLeaf.get(p.leafId);
    if (!bucket) {
      bucket = [];
      appearancesByLeaf.set(p.leafId, bucket);
    }
    bucket.push({
      placementId: p.id,
      deskId: desk.id,
      deskTitle: desk.title || '未命名白板',
      folioId: liveFolio?.id ?? null,
      folioTitle: liveFolio?.title ?? null,
      x: Math.round(p.x),
      y: Math.round(p.y),
      flowRole: p.flowRole,
      deskCreatedAt: desk.createdAt
    });
  }

  let countAll = 0;
  let countUnplaced = 0;
  let countMultiBoard = 0;
  const items: LibraryLeafEntry[] = [];

  for (const leaf of params.leaves) {
    if (leaf.deletedAtHlc !== null || leaf.id.startsWith('bench-leaf-')) continue;
    if (!includePortals && isSubDeskPortalLeaf(leaf)) continue;

    const rawApps = appearancesByLeaf.get(leaf.id) ?? [];
    rawApps.sort(
      (a, b) =>
        a.deskCreatedAt - b.deskCreatedAt ||
        a.y - b.y ||
        a.x - b.x ||
        a.placementId.localeCompare(b.placementId)
    );
    const appearances: LeafDeskAppearance[] = rawApps.map(
      ({ deskCreatedAt: _unused, ...item }) => item
    );
    const deskIdSet = new Set(appearances.map((a) => a.deskId));
    const deskIds = [...deskIdSet];
    const placementCount = appearances.length;
    const isUnplaced = placementCount === 0;
    const isMultiBoard = deskIds.length >= 2 || placementCount >= 2;

    countAll += 1;
    if (isUnplaced) countUnplaced += 1;
    if (isMultiBoard) countMultiBoard += 1;

    if (mode === 'unplaced' && !isUnplaced) continue;
    if (mode === 'multi-board' && !isMultiBoard) continue;

    if (q) {
      const haystack = `${leaf.title}\n${leaf.plainText}\n${leaf.tags.join(' ')}`.toLowerCase();
      if (!haystack.includes(q)) continue;
    }

    items.push({
      leaf,
      placementCount,
      deskIds,
      appearances
    });
  }

  items.sort((a, b) => b.leaf.updatedAt - a.leaf.updatedAt || a.leaf.id.localeCompare(b.leaf.id));

  return {
    items,
    counts: {
      all: countAll,
      unplaced: countUnplaced,
      multiBoard: countMultiBoard
    }
  };
}

/**
 * Computes a clean, non-overlapping coordinate near `(anchorX, anchorY)` so placing
 * multiple existing cards onto a whiteboard cascades neatly instead of stacking identically.
 */
export function computeSmartPlacementPosition(params: {
  existingPlacements: Iterable<Placement>;
  anchorX: number;
  anchorY: number;
  stepX?: number;
  stepY?: number;
}): { x: number; y: number } {
  const stepX = params.stepX ?? 28;
  const stepY = params.stepY ?? 28;
  const baseX = Math.round(params.anchorX);
  const baseY = Math.round(params.anchorY);
  const active = [...params.existingPlacements].filter((p) => p.deletedAtHlc === null);

  for (let i = 0; i < 32; i++) {
    const colWrap = Math.floor(i / 8);
    const offsetIdx = i % 8;
    const candidateX = baseX + offsetIdx * stepX + colWrap * 64;
    const candidateY = baseY + offsetIdx * stepY;
    const occupied = active.some(
      (p) => Math.abs(p.x - candidateX) < 24 && Math.abs(p.y - candidateY) < 24
    );
    if (!occupied) {
      return { x: candidateX, y: candidateY };
    }
  }
  return { x: baseX + 36, y: baseY + 36 };
}

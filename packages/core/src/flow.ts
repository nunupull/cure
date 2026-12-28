/**
 * Desk (2D spatial) -> Manuscript (1D continuous stream) projection engine.
 *
 * Guarantees:
 * - In `spatial` mode: Spine threads (Kahn topo sort, cycle-safe) -> Folio groups
 *   (sorted by group Z-order) -> row-clustered Z-order (rowTolerance = 48px).
 * - In `curated` mode: strictly obeys explicit fractional-indexing `orderKey`
 *   so nudging cards on the Desk never scrambles a curated draft.
 * - `aside` placements become right-gutter marginalia anchored to the body leaf
 *   linked via a `reference` thread (or nearest vertical neighbor), then passed
 *   through a 1D greedy collision solver so marginalia never overlap.
 */

import { compareOrderKeys, generateNKeysBetween } from './fractional';
import {
  CURE_CONSTANTS,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type Thread
} from './types';

export interface ManuscriptChapter {
  id: string;
  folioId: string | null;
  title: string;
  depth: number; // 1..3
  items: ManuscriptBodyItem[];
}

export interface ManuscriptBodyItem {
  placement: Placement;
  leaf: Leaf;
  folioId: string | null;
  index: number; // 0-based sequential reading index
  asides: ManuscriptAsideItem[];
}

export interface ManuscriptAsideItem {
  placement: Placement;
  leaf: Leaf;
  anchorPlacementId: string | null;
  relationLabel: string;
}

export interface ManuscriptProjection {
  desk: Desk;
  chapters: ManuscriptChapter[];
  flatBody: ManuscriptBodyItem[];
  unanchoredAsides: ManuscriptAsideItem[];
  excludedCount: number;
  hasSpineCycle: boolean;
  cyclePlacementIds: string[];
  totalCjkChars: number;
  totalLatinWords: number;
}

interface Positioned {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  orderKey: string;
}

function rowClusteredZSort<T extends Positioned>(items: readonly T[], tolerance: number): T[] {
  if (items.length <= 1) return [...items];
  const byY = [...items].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
  const rows: T[][] = [];
  for (const item of byY) {
    const lastRow = rows[rows.length - 1];
    if (!lastRow) {
      rows.push([item]);
      continue;
    }
    const rowAnchorY = lastRow[0]!.y;
    if (Math.abs(item.y - rowAnchorY) <= tolerance) {
      lastRow.push(item);
    } else {
      rows.push([item]);
    }
  }
  const out: T[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x || a.y - b.y || a.id.localeCompare(b.id));
    out.push(...row);
  }
  return out;
}

class PlacementRankMinHeap {
  private nodes: Placement[] = [];
  private ranks: number[] = [];

  get size(): number {
    return this.nodes.length;
  }

  push(node: Placement, rank: number): void {
    const nodes = this.nodes;
    const ranks = this.ranks;
    let i = nodes.length;
    nodes.push(node);
    ranks.push(rank);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (ranks[parent]! <= rank) break;
      nodes[i] = nodes[parent]!;
      ranks[i] = ranks[parent]!;
      i = parent;
    }
    nodes[i] = node;
    ranks[i] = rank;
  }

  pop(): Placement | undefined {
    const nodes = this.nodes;
    const ranks = this.ranks;
    const n = nodes.length;
    if (n === 0) return undefined;
    const top = nodes[0]!;
    const lastNode = nodes.pop()!;
    const lastRank = ranks.pop()!;
    const len = n - 1;
    if (len > 0) {
      let i = 0;
      while (true) {
        const left = (i << 1) + 1;
        if (left >= len) break;
        const right = left + 1;
        const bestChild = right < len && ranks[right]! < ranks[left]! ? right : left;
        if (lastRank <= ranks[bestChild]!) break;
        nodes[i] = nodes[bestChild]!;
        ranks[i] = ranks[bestChild]!;
        i = bestChild;
      }
      nodes[i] = lastNode;
      ranks[i] = lastRank;
    }
    return top;
  }
}

/**
 * Binary-min-heap Kahn topological sort over `spine` threads (`O((P + T) log P)`).
 * Ties are broken deterministically using the spatial Z-order rank.
 * If a cycle exists, remaining nodes are appended in spatial order and flagged.
 */
function sortWithSpineDag(
  placements: readonly Placement[],
  spineTargetsByFrom: ReadonlyMap<string, readonly string[]>,
  tolerance: number
): { ordered: Placement[]; hasCycle: boolean; cycleIds: string[] } {
  const spatial = rowClusteredZSort(placements, tolerance);
  const rank = new Map<string, number>();
  const byId = new Map<string, Placement>();
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();

  for (let idx = 0; idx < spatial.length; idx++) {
    const p = spatial[idx]!;
    rank.set(p.id, idx);
    byId.set(p.id, p);
    indeg.set(p.id, 0);
  }

  for (const p of spatial) {
    const rawTargets = spineTargetsByFrom.get(p.id);
    if (!rawTargets || rawTargets.length === 0) continue;
    let list: string[] | undefined;
    let seen: Set<string> | undefined;
    for (const toId of rawTargets) {
      if (toId === p.id || !byId.has(toId)) continue;
      if (!seen) {
        seen = new Set<string>();
        list = [];
      } else if (seen.has(toId)) {
        continue;
      }
      seen.add(toId);
      list!.push(toId);
      indeg.set(toId, (indeg.get(toId) ?? 0) + 1);
    }
    if (list && list.length > 0) {
      adj.set(p.id, list);
    }
  }

  const ready = new PlacementRankMinHeap();
  for (let idx = 0; idx < spatial.length; idx++) {
    const p = spatial[idx]!;
    if ((indeg.get(p.id) ?? 0) === 0) ready.push(p, idx);
  }

  const ordered: Placement[] = [];
  const visited = new Set<string>();

  while (ready.size > 0) {
    const cur = ready.pop()!;
    ordered.push(cur);
    visited.add(cur.id);
    const nextIds = adj.get(cur.id);
    if (!nextIds) continue;
    for (let i = 0; i < nextIds.length; i++) {
      const nextId = nextIds[i]!;
      const nextDeg = (indeg.get(nextId) ?? 1) - 1;
      indeg.set(nextId, nextDeg);
      if (nextDeg === 0) {
        const node = byId.get(nextId);
        if (node) ready.push(node, rank.get(nextId) ?? 0);
      }
    }
  }

  if (ordered.length === spatial.length) {
    return { ordered, hasCycle: false, cycleIds: [] };
  }

  const remaining = spatial.filter((p) => !visited.has(p.id));
  return {
    ordered: [...ordered, ...remaining],
    hasCycle: remaining.length > 0,
    cycleIds: remaining.map((p) => p.id)
  };
}

function isAsciiAlnum(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

export function countMixedText(text: string): { cjk: number; latinWords: number } {
  const len = text.length;
  if (len === 0) return { cjk: 0, latinWords: 0 };
  let cjk = 0;
  let latinWords = 0;
  let inWord = false;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
      inWord = false;
    } else if (isAsciiAlnum(code)) {
      if (!inWord) {
        latinWords += 1;
        inWord = true;
      }
    } else if (
      inWord &&
      (code === 39 || code === 45 || code === 0x2019) &&
      i + 1 < len &&
      isAsciiAlnum(text.charCodeAt(i + 1))
    ) {
      // internal apostrophe or hyphen inside word (e.g. don't, local-first)
    } else {
      inWord = false;
    }
  }
  return { cjk, latinWords };
}

function folioDepth(folio: Folio, folioMap: Map<string, Folio>): number {
  let depth = 1;
  let cur: Folio | undefined = folio;
  const seen = new Set<string>([folio.id]);
  while (cur?.parentFolioId && depth < 3) {
    if (seen.has(cur.parentFolioId)) break;
    seen.add(cur.parentFolioId);
    const parent = folioMap.get(cur.parentFolioId);
    if (!parent) break;
    depth += 1;
    cur = parent;
  }
  return depth;
}

export function projectDeskToManuscript(params: {
  desk: Desk;
  placements: readonly Placement[];
  folios: readonly Folio[];
  threads: readonly Thread[];
  leavesById: ReadonlyMap<string, Leaf>;
}): ManuscriptProjection {
  const { desk, leavesById } = params;
  const activeFolios = params.folios.filter((f) => f.deskId === desk.id && f.deletedAtHlc === null);
  const folioMap = new Map(activeFolios.map((f) => [f.id, f]));
  const activeThreads = params.threads.filter((t) => t.deskId === desk.id && t.deletedAtHlc === null);
  const activePlacements = params.placements.filter(
    (p) => p.deskId === desk.id && p.deletedAtHlc === null && leavesById.has(p.leafId)
  );

  const bodyPlacements = activePlacements.filter((p) => p.flowRole === 'body');
  const asidePlacements = activePlacements.filter((p) => p.flowRole === 'aside');
  const excludedCount = activePlacements.filter((p) => p.flowRole === 'excluded').length;

  const tolerance = CURE_CONSTANTS.ROW_CLUSTER_TOLERANCE_PX;
  let hasSpineCycle = false;
  let cyclePlacementIds: string[] = [];

  const chapters: ManuscriptChapter[] = [];
  const flatBody: ManuscriptBodyItem[] = [];
  const bodyItemByPlacementId = new Map<string, ManuscriptBodyItem>();

  if (desk.flowMode === 'curated') {
    const orderedBody = [...bodyPlacements].sort(
      (a, b) => compareOrderKeys(a.orderKey, b.orderKey) || a.id.localeCompare(b.id)
    );
    // Group contiguous items sharing the same folio into chapters while strictly honoring curated order
    for (const p of orderedBody) {
      const leaf = leavesById.get(p.leafId)!;
      const folio = p.folioId ? folioMap.get(p.folioId) ?? null : null;
      const item: ManuscriptBodyItem = {
        placement: p,
        leaf,
        folioId: folio?.id ?? null,
        index: flatBody.length,
        asides: []
      };
      flatBody.push(item);
      bodyItemByPlacementId.set(p.id, item);

      const lastChap = chapters[chapters.length - 1];
      if (lastChap && lastChap.folioId === (folio?.id ?? null)) {
        lastChap.items.push(item);
      } else {
        chapters.push({
          id: folio ? `chap:${folio.id}:${chapters.length}` : `chap:loose:${chapters.length}`,
          folioId: folio?.id ?? null,
          title: folio ? folio.title : '',
          depth: folio ? folioDepth(folio, folioMap) : 0,
          items: [item]
        });
      }
    }
  } else {
    // Spatial mode: sort buckets (Folios + loose body placements) by Z-order, spine-sort within each
    const orderedFolios = rowClusteredZSort(activeFolios, tolerance);
    const bodyByFolio = new Map<string | null, Placement[]>();
    for (const p of bodyPlacements) {
      const fid = p.folioId && folioMap.has(p.folioId) ? p.folioId : null;
      const bucket = bodyByFolio.get(fid);
      if (bucket) bucket.push(p);
      else bodyByFolio.set(fid, [p]);
    }

    const spineTargetsByFrom = new Map<string, string[]>();
    for (const t of activeThreads) {
      if (t.kind !== 'spine' || t.fromType !== 'placement' || t.toType !== 'placement') continue;
      if (t.fromId === t.toId) continue;
      const list = spineTargetsByFrom.get(t.fromId);
      if (list) list.push(t.toId);
      else spineTargetsByFrom.set(t.fromId, [t.toId]);
    }

    const loose = bodyByFolio.get(null) ?? [];
    const firstFolio = orderedFolios[0];
    const looseTop: Placement[] = [];
    const looseRest: Placement[] = [];
    for (const p of loose) {
      if (!firstFolio || p.y < firstFolio.y - tolerance) looseTop.push(p);
      else looseRest.push(p);
    }

    const pushBucket = (folio: Folio | null, items: Placement[], suffix: string): void => {
      if (items.length === 0) return;
      const sorted = sortWithSpineDag(items, spineTargetsByFrom, tolerance);
      if (sorted.hasCycle) {
        hasSpineCycle = true;
        cyclePlacementIds.push(...sorted.cycleIds);
      }
      const chapterItems: ManuscriptBodyItem[] = [];
      for (const p of sorted.ordered) {
        const leaf = leavesById.get(p.leafId)!;
        const item: ManuscriptBodyItem = {
          placement: p,
          leaf,
          folioId: folio?.id ?? null,
          index: flatBody.length,
          asides: []
        };
        flatBody.push(item);
        chapterItems.push(item);
        bodyItemByPlacementId.set(p.id, item);
      }
      chapters.push({
        id: folio ? `chap:${folio.id}` : `chap:loose:${suffix}`,
        folioId: folio?.id ?? null,
        title: folio ? folio.title : '',
        depth: folio ? folioDepth(folio, folioMap) : 0,
        items: chapterItems
      });
    };

    pushBucket(null, looseTop, 'top');
    for (const folio of orderedFolios) {
      pushBucket(folio, bodyByFolio.get(folio.id) ?? [], folio.id);
    }
    pushBucket(null, looseRest, 'rest');
  }

  // Attach `aside` placements (marginalia) via pre-indexed thread adjacency or nearest body placement
  const unanchoredAsides: ManuscriptAsideItem[] = [];
  if (asidePlacements.length > 0) {
    const asideAnchorById = new Map<string, { anchorId: string; label: string }>();
    for (const t of activeThreads) {
      if (t.fromType !== 'placement' || t.toType !== 'placement') continue;
      if (!asideAnchorById.has(t.fromId) && bodyItemByPlacementId.has(t.toId)) {
        asideAnchorById.set(t.fromId, { anchorId: t.toId, label: t.label });
      }
      if (!asideAnchorById.has(t.toId) && bodyItemByPlacementId.has(t.fromId)) {
        asideAnchorById.set(t.toId, { anchorId: t.fromId, label: t.label });
      }
    }

    const orderedAsides = rowClusteredZSort(asidePlacements, tolerance);
    for (const ap of orderedAsides) {
      const leaf = leavesById.get(ap.leafId)!;
      const linked = asideAnchorById.get(ap.id);
      let anchorId: string | null = linked ? linked.anchorId : null;
      const relationLabel = linked ? linked.label : '';

      if (!anchorId && flatBody.length > 0) {
        let bestDistSq = Infinity;
        for (let i = 0; i < flatBody.length; i++) {
          const bi = flatBody[i]!;
          const bonusSq = ap.folioId && bi.folioId === ap.folioId ? 0.1225 : 1; // 0.35^2
          const dx = bi.placement.x - ap.x;
          const dy = bi.placement.y - ap.y;
          const dSq = (dx * dx + dy * dy) * bonusSq;
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            anchorId = bi.placement.id;
          }
        }
      }

      const asideItem: ManuscriptAsideItem = {
        placement: ap,
        leaf,
        anchorPlacementId: anchorId,
        relationLabel
      };
      const target = anchorId ? bodyItemByPlacementId.get(anchorId) : undefined;
      if (target) {
        target.asides.push(asideItem);
      } else {
        unanchoredAsides.push(asideItem);
      }
    }
  }

  let totalCjkChars = 0;
  let totalLatinWords = 0;
  for (const bi of flatBody) {
    const c = countMixedText(bi.leaf.plainText);
    totalCjkChars += c.cjk;
    totalLatinWords += c.latinWords;
  }

  return {
    desk,
    chapters,
    flatBody,
    unanchoredAsides,
    excludedCount,
    hasSpineCycle,
    cyclePlacementIds,
    totalCjkChars,
    totalLatinWords
  };
}

/**
 * Generates fresh fractional-index keys matching a Desk's current spatial projection.
 */
export function snapshotSpatialOrderKeys(
  projection: ManuscriptProjection
): Array<{ placementId: string; orderKey: string }> {
  const keys = generateNKeysBetween(null, null, projection.flatBody.length);
  return projection.flatBody.map((item, i) => ({
    placementId: item.placement.id,
    orderKey: keys[i]!
  }));
}

/**
 * 1D greedy collision resolver for right-gutter Tufte-style marginalia.
 */
export interface MarginaliaBoxInput {
  id: string;
  anchorTop: number;
  height: number;
}

export interface MarginaliaLayoutOptions {
  /** Hard bottom edge of the gutter (article height). When the pushed-down stack exceeds it, notes are pulled back up. */
  bottomLimit?: number;
}

export interface MarginaliaLayoutResult {
  items: Array<{ id: string; top: number }>;
  /** Bottom edge of the last solved note; use as the gutter `min-height`. */
  bottom: number;
}

/**
 * Two-pass Tufte marginalia solver.
 * Pass 1 pushes colliding notes down from their anchors; pass 2 (only with `bottomLimit`) pulls the stack
 * back up from the bottom edge so late notes never overflow past the article. When the notes cannot fit
 * at all, the forward result is kept (no note ever overlaps another and none leaves the top edge).
 */
export function solveMarginaliaLayoutDetailed(
  boxes: readonly MarginaliaBoxInput[],
  gap: number = CURE_CONSTANTS.MARGINALIA_GAP_PX,
  opts: MarginaliaLayoutOptions = {}
): MarginaliaLayoutResult {
  const sorted = [...boxes].sort((a, b) => a.anchorTop - b.anchorTop || a.id.localeCompare(b.id));
  const heights = sorted.map((b) => Math.max(0, b.height));
  const tops: number[] = [];
  let cursorBottom = 0;
  for (let i = 0; i < sorted.length; i++) {
    const top = Math.max(sorted[i]!.anchorTop, cursorBottom);
    tops.push(top);
    cursorBottom = top + heights[i]! + gap;
  }

  const limit = opts.bottomLimit;
  if (limit !== undefined && Number.isFinite(limit) && sorted.length > 0) {
    const lastBottom = tops[tops.length - 1]! + heights[heights.length - 1]!;
    if (lastBottom > limit) {
      const pulled = [...tops];
      for (let i = sorted.length - 1; i >= 0; i--) {
        const maxTop = i === sorted.length - 1 ? limit - heights[i]! : pulled[i + 1]! - gap - heights[i]!;
        pulled[i] = Math.min(pulled[i]!, maxTop);
      }
      if (pulled[0]! >= 0) {
        for (let i = 0; i < tops.length; i++) tops[i] = pulled[i]!;
      }
    }
  }

  const items = sorted.map((b, i) => ({ id: b.id, top: tops[i]! }));
  const bottom = sorted.length > 0 ? tops[tops.length - 1]! + heights[heights.length - 1]! : 0;
  return { items, bottom };
}

export function solveMarginaliaLayout(
  boxes: readonly MarginaliaBoxInput[],
  gap = CURE_CONSTANTS.MARGINALIA_GAP_PX,
  opts: MarginaliaLayoutOptions = {}
): Array<{ id: string; top: number }> {
  return solveMarginaliaLayoutDetailed(boxes, gap, opts).items;
}

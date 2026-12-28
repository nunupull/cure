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

/**
 * Priority-queue Kahn topological sort over `spine` threads.
 * Ties are broken deterministically using the spatial Z-order rank.
 * If a cycle exists, remaining nodes are appended in spatial order and flagged.
 */
function sortWithSpineDag(
  placements: readonly Placement[],
  spineThreads: readonly Thread[],
  tolerance: number
): { ordered: Placement[]; hasCycle: boolean; cycleIds: string[] } {
  const spatial = rowClusteredZSort(placements, tolerance);
  const rank = new Map<string, number>();
  spatial.forEach((p, idx) => rank.set(p.id, idx));
  const byId = new Map(placements.map((p) => [p.id, p]));

  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const p of placements) {
    indeg.set(p.id, 0);
    adj.set(p.id, []);
  }

  for (const t of spineThreads) {
    if (t.deletedAtHlc !== null || t.kind !== 'spine') continue;
    if (t.fromType !== 'placement' || t.toType !== 'placement') continue;
    if (t.fromId === t.toId) continue;
    if (!byId.has(t.fromId) || !byId.has(t.toId)) continue;
    const list = adj.get(t.fromId)!;
    if (!list.includes(t.toId)) {
      list.push(t.toId);
      indeg.set(t.toId, (indeg.get(t.toId) ?? 0) + 1);
    }
  }

  const ready: Placement[] = [];
  for (const p of spatial) {
    if ((indeg.get(p.id) ?? 0) === 0) ready.push(p);
  }

  const ordered: Placement[] = [];
  const visited = new Set<string>();

  while (ready.length > 0) {
    ready.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
    const cur = ready.shift()!;
    ordered.push(cur);
    visited.add(cur.id);
    for (const nextId of adj.get(cur.id) ?? []) {
      const nextDeg = (indeg.get(nextId) ?? 1) - 1;
      indeg.set(nextId, nextDeg);
      if (nextDeg === 0) {
        const node = byId.get(nextId);
        if (node) ready.push(node);
      }
    }
  }

  const remaining = spatial.filter((p) => !visited.has(p.id));
  return {
    ordered: [...ordered, ...remaining],
    hasCycle: remaining.length > 0,
    cycleIds: remaining.map((p) => p.id)
  };
}

export function countMixedText(text: string): { cjk: number; latinWords: number } {
  if (!text) return { cjk: 0, latinWords: 0 };
  const cjkMatches = text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g);
  const withoutCjk = text.replace(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g, ' ');
  const wordMatches = withoutCjk.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g);
  return {
    cjk: cjkMatches ? cjkMatches.length : 0,
    latinWords: wordMatches ? wordMatches.length : 0
  };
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

    const loose = bodyByFolio.get(null) ?? [];
    const looseTop = loose.filter((p) => {
      const firstFolio = orderedFolios[0];
      return !firstFolio || p.y < firstFolio.y - tolerance;
    });
    const looseRest = loose.filter((p) => !looseTop.includes(p));

    const pushBucket = (folio: Folio | null, items: Placement[], suffix: string): void => {
      if (items.length === 0) return;
      const sorted = sortWithSpineDag(items, activeThreads, tolerance);
      if (sorted.hasCycle) {
        hasSpineCycle = true;
        cyclePlacementIds = [...cyclePlacementIds, ...sorted.cycleIds];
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

  // Attach `aside` placements (marginalia) via reference thread or nearest body placement in same folio/vertical band
  const unanchoredAsides: ManuscriptAsideItem[] = [];
  const orderedAsides = rowClusteredZSort(asidePlacements, tolerance);
  for (const ap of orderedAsides) {
    const leaf = leavesById.get(ap.leafId)!;
    let anchorId: string | null = null;
    let relationLabel = '';

    for (const t of activeThreads) {
      if (t.fromType === 'placement' && t.fromId === ap.id && bodyItemByPlacementId.has(t.toId)) {
        anchorId = t.toId;
        relationLabel = t.label;
        break;
      }
      if (t.toType === 'placement' && t.toId === ap.id && bodyItemByPlacementId.has(t.fromId)) {
        anchorId = t.fromId;
        relationLabel = t.label;
        break;
      }
    }

    if (!anchorId && flatBody.length > 0) {
      // Fallback: nearest body placement in the same folio (or closest overall)
      let bestDist = Infinity;
      for (const bi of flatBody) {
        const sameFolioBonus = ap.folioId && bi.folioId === ap.folioId ? 0.35 : 1;
        const d =
          Math.hypot(bi.placement.x - ap.x, bi.placement.y - ap.y) * sameFolioBonus;
        if (d < bestDist) {
          bestDist = d;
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

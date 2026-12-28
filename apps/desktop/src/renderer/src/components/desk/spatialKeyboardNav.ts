import {
  extractSubDeskTargetId,
  type Folio,
  type Leaf,
  type Placement
} from '@cure/core';
import { effectivePlacementHeight } from '../../store/vaultStore';

export type ArrowDirection = 'up' | 'down' | 'left' | 'right';

const DIR_VECTORS: Record<ArrowDirection, { x: number; y: number }> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 }
};

export function keyToArrowDirection(key: string): ArrowDirection | null {
  if (key === 'ArrowUp') return 'up';
  if (key === 'ArrowDown') return 'down';
  if (key === 'ArrowLeft') return 'left';
  if (key === 'ArrowRight') return 'right';
  return null;
}

export function listVisibleDeskPlacements(params: {
  deskId: string;
  placementIdsByDesk: ReadonlyMap<string, ReadonlySet<string>>;
  folioIdsByDesk: ReadonlyMap<string, ReadonlySet<string>>;
  placements: ReadonlyMap<string, Placement>;
  folios: ReadonlyMap<string, Folio>;
}): Placement[] {
  const collapsedFolios = new Set<string>();
  for (const fid of params.folioIdsByDesk.get(params.deskId) ?? []) {
    const f = params.folios.get(fid);
    if (f?.isCollapsed) collapsedFolios.add(f.id);
  }
  const out: Placement[] = [];
  for (const pid of params.placementIdsByDesk.get(params.deskId) ?? []) {
    const p = params.placements.get(pid);
    if (!p || p.deletedAtHlc !== null) continue;
    if (p.folioId && collapsedFolios.has(p.folioId)) continue;
    out.push(p);
  }
  return out;
}

/**
 * Finds the best directional neighbor card from `currentPlacementId` in `(up|down|left|right)` cone.
 * If no card is currently selected, picks the top-leftmost visible card on the desk.
 */
export function findDirectionalSpatialNeighbor(
  visiblePlacements: readonly Placement[],
  currentPlacementId: string | null,
  direction: ArrowDirection
): Placement | null {
  if (visiblePlacements.length === 0) return null;
  const current = currentPlacementId
    ? visiblePlacements.find((p) => p.id === currentPlacementId) ?? null
    : null;
  if (!current) {
    return [...visiblePlacements].sort((a, b) => a.y - b.y || a.x - b.x)[0] ?? null;
  }

  const vec = DIR_VECTORS[direction];
  const curCx = current.x + current.width / 2;
  const curCy = current.y + effectivePlacementHeight(current) / 2;

  let best: Placement | null = null;
  let bestScore = Infinity;

  for (const cand of visiblePlacements) {
    if (cand.id === current.id) continue;
    const cx = cand.x + cand.width / 2;
    const cy = cand.y + effectivePlacementHeight(cand) / 2;
    const dx = cx - curCx;
    const dy = cy - curCy;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) continue;

    const along = dx * vec.x + dy * vec.y;
    if (along <= 4) continue;
    const cos = along / dist;
    if (cos < 0.32) continue;

    const perp = Math.abs(dx * vec.y - dy * vec.x);
    const score = along + perp * 2.15;
    if (score < bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  return best;
}

export function buildKeyboardNudgeMoves(params: {
  deskId: string;
  selectedPlacementIds: ReadonlySet<string>;
  selectedFolioIds: ReadonlySet<string>;
  direction: ArrowDirection;
  stepPx: number;
  placementIdsByDesk: ReadonlyMap<string, ReadonlySet<string>>;
  placements: ReadonlyMap<string, Placement>;
  folios: ReadonlyMap<string, Folio>;
}): {
  placements: Array<{ id: string; x: number; y: number; folioId?: string | null }>;
  folios: Array<{ id: string; x: number; y: number }>;
} {
  const vec = DIR_VECTORS[params.direction];
  const dx = vec.x * params.stepPx;
  const dy = vec.y * params.stepPx;

  const movingPlacementMap = new Map<string, Placement>();
  for (const pid of params.selectedPlacementIds) {
    const p = params.placements.get(pid);
    if (p && p.deskId === params.deskId) movingPlacementMap.set(p.id, p);
  }
  for (const pid of params.placementIdsByDesk.get(params.deskId) ?? []) {
    const p = params.placements.get(pid);
    if (p && p.folioId && params.selectedFolioIds.has(p.folioId)) {
      movingPlacementMap.set(p.id, p);
    }
  }

  const folioMoves: Array<{ id: string; x: number; y: number }> = [];
  for (const fid of params.selectedFolioIds) {
    const f = params.folios.get(fid);
    if (f && f.deskId === params.deskId) {
      folioMoves.push({ id: f.id, x: Math.round(f.x + dx), y: Math.round(f.y + dy) });
    }
  }

  const placementMoves = [...movingPlacementMap.values()].map((p) => ({
    id: p.id,
    x: Math.round(p.x + dx),
    y: Math.round(p.y + dy),
    folioId: p.folioId
  }));

  return { placements: placementMoves, folios: folioMoves };
}

export function resolveEnterActionForPlacement(
  placement: Placement,
  leaves: ReadonlyMap<string, Leaf>
): { kind: 'portal'; targetDeskId: string } | { kind: 'edit'; placementId: string } | null {
  const leaf = leaves.get(placement.leafId);
  if (!leaf) return null;
  const subDeskId = extractSubDeskTargetId(leaf);
  if (subDeskId) return { kind: 'portal', targetDeskId: subDeskId };
  if (leaf.kind === 'asset') return null;
  return { kind: 'edit', placementId: placement.id };
}

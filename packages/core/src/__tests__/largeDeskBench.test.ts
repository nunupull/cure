import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  SpatialIndex,
  createLargeDeskBenchmarkFixture,
  projectDeskToManuscript,
  routeThread,
  type Folio,
  type Placement,
  type Rect
} from '../index';

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1)
  );
  return sortedAsc[idx]!;
}

function measureLatency(fn: () => void, warmup = 10, iterations = 120) {
  for (let i = 0; i < warmup; i++) fn();
  const samples = new Array<number>(iterations);
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    fn();
    samples[i] = performance.now() - t0;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50Ms: sorted[Math.floor(sorted.length * 0.5)]!,
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99)
  };
}

describe('Large whiteboard (360+ cards / 120+ threads & 10x 3,000-card) benchmark & invariants (CURE-008)', () => {
  it('sustains sub-4ms P50 pan/zoom viewport culling + 120+ thread routing on 360 cards and scales cleanly to 3,000 cards', () => {
    const fixture360 = createLargeDeskBenchmarkFixture(360, { tag: 'b360', now: 1735000000000 });
    expect(fixture360.placements.length).toBe(360);
    expect(fixture360.threads.length).toBeGreaterThanOrEqual(120);

    const index360 = new SpatialIndex();
    index360.loadMany(fixture360.spatialBatch);
    const placementsById = new Map<string, Placement>(
      fixture360.placements.map((p) => [p.id, p])
    );
    const foliosById = new Map<string, Folio>(fixture360.folios.map((f) => [f.id, f]));

    let panStep = 0;
    const frameStats360 = measureLatency(() => {
      const vp: Rect = {
        x: (panStep % 8) * 420,
        y: (panStep % 5) * 320,
        width: 1440 / 0.85,
        height: 900 / 0.85
      };
      panStep += 1;
      const hits = index360.queryRect(vp);
      let routedCount = 0;
      for (const t of fixture360.threads) {
        const a =
          t.fromType === 'placement' ? placementsById.get(t.fromId) : foliosById.get(t.fromId);
        const b = t.toType === 'placement' ? placementsById.get(t.toId) : foliosById.get(t.toId);
        if (!a || !b) continue;
        const minX = Math.min(a.x, b.x);
        const minY = Math.min(a.y, b.y);
        const maxX = Math.max(a.x + a.width, b.x + b.width);
        const maxY = Math.max(a.y + a.height, b.y + b.height);
        if (
          maxX < vp.x ||
          minX > vp.x + vp.width ||
          maxY < vp.y ||
          minY > vp.y + vp.height
        ) {
          continue;
        }
        const path = routeThread(
          { x: a.x, y: a.y, width: a.width, height: a.height },
          { x: b.x, y: b.y, width: b.width, height: b.height },
          t.fromSide,
          t.toSide,
          t.routeStyle,
          t.controlPoints
        );
        if (path.d.length > 0) routedCount += 1;
      }
      expect(hits.length).toBeGreaterThan(0);
      expect(routedCount).toBeGreaterThan(0);
    });

    expect(frameStats360.p50Ms).toBeLessThan(4);
    expect(frameStats360.p95Ms).toBeLessThan(15);

    // 10x Frontier Scale: 3,000 cards + 1,500+ threads
    const fixture3k = createLargeDeskBenchmarkFixture(3000, { tag: 'b3000', now: 1735000000000 });
    expect(fixture3k.placements.length).toBe(3000);
    expect(fixture3k.threads.length).toBeGreaterThan(1500);

    const index3k = new SpatialIndex();
    const loadStats3k = measureLatency(
      () => {
        index3k.loadMany(fixture3k.spatialBatch);
      },
      2,
      10
    );
    expect(loadStats3k.p50Ms).toBeLessThan(40);

    const queryStats3k = measureLatency(() => {
      const hits = index3k.queryRect({ x: 700, y: 420, width: 1600, height: 1000 });
      expect(hits.length).toBeGreaterThan(10);
      expect(hits.length).toBeLessThan(200);
    });
    expect(queryStats3k.p50Ms).toBeLessThan(1.5);
  });

  it('batch-updates 300+ moved cards via SpatialIndex.upsertMany with 100% query equivalence and projects manuscript deterministically', () => {
    const fixture = createLargeDeskBenchmarkFixture(360, { tag: 'move360', now: 1735000000000 });

    const seqIndex = new SpatialIndex();
    const batchIndex = new SpatialIndex();
    seqIndex.loadMany(fixture.spatialBatch);
    batchIndex.loadMany(fixture.spatialBatch);

    const moved300 = fixture.placements.slice(0, 300).map((p) => ({
      kind: 'placement' as const,
      id: p.id,
      rect: { x: p.x + 180, y: p.y + 95, width: p.width, height: p.height }
    }));

    for (const item of moved300) {
      seqIndex.upsert(item.kind, item.id, item.rect);
    }
    const batchStats = measureLatency(() => {
      batchIndex.upsertMany(moved300);
    }, 4, 30);

    expect(batchStats.p50Ms).toBeLessThan(5);
    expect(batchIndex.size).toBe(seqIndex.size);

    const probe: Rect = { x: 200, y: 150, width: 2400, height: 1600 };
    const seqHits = seqIndex
      .queryRect(probe)
      .map((h) => `${h.kind}:${h.id}`)
      .sort();
    const batchHits = batchIndex
      .queryRect(probe)
      .map((h) => `${h.kind}:${h.id}`)
      .sort();
    expect(batchHits).toEqual(seqHits);

    // Also test small incremental branch (< 24 items)
    batchIndex.upsertMany(moved300.slice(0, 5));
    expect(batchIndex.size).toBe(seqIndex.size);

    // Manuscript projection on 360 cards + 120+ threads must converge with zero dropped cards
    const leavesById = new Map(fixture.leaves.map((l) => [l.id, l]));
    const projected = projectDeskToManuscript({
      desk: fixture.desk,
      folios: fixture.folios,
      placements: fixture.placements,
      threads: fixture.threads,
      leavesById
    });
    const anchoredAsides = projected.flatBody.reduce((sum, item) => sum + item.asides.length, 0);
    const projectedCardCount =
      projected.flatBody.length + anchoredAsides + projected.unanchoredAsides.length;
    expect(projected.flatBody.length).toBeGreaterThan(300);
    expect(projectedCardCount).toBe(360);
  });
});

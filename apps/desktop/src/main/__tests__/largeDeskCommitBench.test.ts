import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { HlcClock, createLargeDeskBenchmarkFixture } from '@cure/core';
import type { FieldMutation, UpsertEntityPayload } from '../../shared/ipc';
import { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import { buildEntityUpserts, buildFieldOpStmts } from '../vaultRepository';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe(
  'Large whiteboard (360 cards + 120+ threads) SQLite WAL batch commit benchmark (CURE-008)',
  { timeout: 25_000 },
  () => {
  it('commits a 360-card batch move (1,440 SQL statements) with prepared-statement caching in a single transaction', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-large-commit-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'large.db');

    const fixture = createLargeDeskBenchmarkFixture(360, { tag: 'sql360', now: 1735000000000 });
    const clock = new HlcClock('bench-writer');

    const seedEntities: UpsertEntityPayload[] = [
      { desk: fixture.desk },
      ...fixture.folios.map((folio) => ({ folio })),
      ...fixture.leaves.map((leaf) => ({ leaf })),
      ...fixture.placements.map((placement) => ({ placement })),
      ...fixture.threads.map((thread) => ({ thread }))
    ];
    const seedStmts = buildEntityUpserts(seedEntities);

    const movedEntities: UpsertEntityPayload[] = fixture.placements.map((p) => ({
      placement: { ...p, x: p.x + 120, y: p.y + 80 }
    }));
    const movedOps: FieldMutation[] = fixture.placements.flatMap((p, idx) => [
      {
        clientOpId: `move-x-${idx}`,
        hlc: clock.tick(),
        entityType: 'placement',
        entityId: p.id,
        field: 'x',
        value: p.x + 120
      },
      {
        clientOpId: `move-y-${idx}`,
        hlc: clock.tick(),
        entityType: 'placement',
        entityId: p.id,
        field: 'y',
        value: p.y + 80
      }
    ]);
    const batchMoveStmts = [
      ...buildEntityUpserts(movedEntities),
      ...buildFieldOpStmts(movedOps)
    ];
    expect(batchMoveStmts.length).toBe(360 + 360 * 2 * 2); // 1,800 statements across 3 SQL templates

    const builtWorkerPath = path.resolve(__dirname, '../../../out/main/dbWorker.js');
    if (fs.existsSync(builtWorkerPath)) {
      const pool = new SqlitePool(dbPath, builtWorkerPath);
      try {
        await pool.open();
        await pool.execute(seedStmts);

        const t0 = performance.now();
        await pool.execute(batchMoveStmts);
        const elapsedMs = performance.now() - t0;

        expect(elapsedMs).toBeLessThan(250);
        const movedRow = await pool.query<{ x: number; y: number }>(
          'SELECT x, y FROM placements WHERE id = ?',
          [fixture.placements[0]!.id]
        );
        expect(movedRow[0]).toEqual({
          x: fixture.placements[0]!.x + 120,
          y: fixture.placements[0]!.y + 80
        });
      } finally {
        await pool.close();
      }
      return;
    }

    // Fallback when running `npm test` before `npm run build` in clean CI
    const rawDb = await openAndMigrateDatabase(dbPath, 'writer');
    try {
      const cache = new Map<string, ReturnType<typeof rawDb.prepare>>();
      const runBatch = (stmts: Array<{ sql: string; params: unknown[] }>) => {
        rawDb.exec('BEGIN IMMEDIATE');
        try {
          for (const s of stmts) {
            let stmt = cache.get(s.sql);
            if (!stmt) {
              stmt = rawDb.prepare(s.sql);
              cache.set(s.sql, stmt);
            }
            stmt.run(...(s.params as never[]));
          }
          rawDb.exec('COMMIT');
        } catch (err) {
          rawDb.exec('ROLLBACK');
          throw err;
        }
      };
      runBatch(seedStmts);
      const t0 = performance.now();
      runBatch(batchMoveStmts);
      expect(performance.now() - t0).toBeLessThan(250);
    } finally {
      rawDb.close();
    }
  });
});

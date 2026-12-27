import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { HlcClock } from '@cure/core';
import type { SqlitePool } from '../db/pool';
import { openAndMigrateDatabase } from '../db/worker';
import {
  applyRemoteOpsInDb,
  bindSyncTargetInDb,
  countSyncOutbox,
  peekSyncOutbox,
  removeSyncOutbox,
  type IncomingRemoteOp
} from '../syncRepository';
import { ensureVaultSeeded } from '../welcomeSeedRefresh';

const tempDirs: string[] = [];
const openDbs: DatabaseSync[] = [];

function toSqlParams(params?: unknown[]): SQLInputValue[] {
  if (!params || params.length === 0) return [];
  return params.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v instanceof Uint8Array) return v;
    return JSON.stringify(v);
  });
}

async function createDiskPool(): Promise<SqlitePool> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-sync-repo-'));
  tempDirs.push(dir);
  const db = await openAndMigrateDatabase(path.join(dir, 'cure.db'), 'writer');
  openDbs.push(db);
  const query = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T[]> =>
    db
      .prepare(sql)
      .all(...toSqlParams(params))
      .map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];

  return {
    query,
    queryOnWriter: query,
    run: async (sql: string, params: unknown[] = []) => {
      const info = db.prepare(sql).run(...toSqlParams(params));
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },
    execute: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      if (statements.length === 0) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) {
          db.prepare(s.sql).run(...toSqlParams(s.params));
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  } as unknown as SqlitePool;
}

function makeFieldOp(
  id: string,
  hlc: string,
  entityType: string,
  entityId: string,
  field: string,
  value: unknown
): IncomingRemoteOp {
  return {
    clientOpId: id,
    hlc,
    entityType,
    entityId,
    kind: 'field',
    payload: Buffer.from(JSON.stringify({ field, value }), 'utf8').toString('base64')
  };
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {}
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Desktop SQLite syncRepository isolation & cross-page staging', () => {
  it('isolates sync_outbox, staged_remote_fields, and last_pulled_seq when switching remote sync targets', async () => {
    const pool = await createDiskPool();
    await ensureVaultSeeded(pool);

    await pool.execute([
      {
        sql: "INSERT INTO vault_meta(key, value) VALUES ('last_pulled_seq', '420') ON CONFLICT(key) DO UPDATE SET value = '420'",
        params: []
      },
      {
        sql: `INSERT INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
              VALUES ('op-old-1', '00001700000000000-0001-devA', 'desk', 'desk-welcome', 'field', 'none', ?, ?)`,
        params: [Buffer.from('{"field":"title","value":"Old"}'), Date.now()]
      },
      {
        sql: `INSERT INTO staged_remote_fields(entity_type, entity_id, field, hlc, value_json)
              VALUES ('placement', 'pl-split', 'x', '00001700000000000-0002-devA', '128')`,
        params: []
      }
    ]);

    const firstBind = await bindSyncTargetInDb(pool, 'https://sync-a.example.com|vault-1|user-a');
    expect(firstBind.switched).toBe(false);
    expect(await countSyncOutbox(pool)).toBe(1);

    const rebindSame = await bindSyncTargetInDb(pool, 'https://sync-a.example.com|vault-1|user-a');
    expect(rebindSame.switched).toBe(false);
    expect((await peekSyncOutbox(pool, 10)).length).toBe(1);

    // Switch to account B -> must atomically clear outbox, staged fields, and reset cursor to 0
    const switched = await bindSyncTargetInDb(pool, 'https://sync-b.example.com|vault-2|user-b');
    expect(switched.switched).toBe(true);
    expect(await countSyncOutbox(pool)).toBe(0);

    const seqRows = await pool.query<{ value: string }>(
      "SELECT value FROM vault_meta WHERE key = 'last_pulled_seq'"
    );
    expect(seqRows[0]?.value).toBe('0');

    const stagedCount = await pool.query<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM staged_remote_fields'
    );
    expect(stagedCount[0]?.cnt).toBe(0);

    await removeSyncOutbox(pool, []);
  });

  it('stages cross-page partial placement fields without advancing field_clocks, then materializes on page 2 and resolves daybook_date conflicts', async () => {
    const pool = await createDiskPool();
    await ensureVaultSeeded(pool);
    const clock = new HlcClock('desktop-rx');

    // Page 1 arrives with placement.deskId and placement.x, but missing required placement.leafId
    await applyRemoteOpsInDb(pool, clock, [
      makeFieldOp('p1-1', '00001735000000000:0001:remote', 'leaf', 'leaf-remote-1', 'title', '跨页卡片'),
      makeFieldOp('p1-2', '00001735000000000:0002:remote', 'placement', 'place-split-1', 'deskId', 'desk-welcome'),
      makeFieldOp('p1-3', '00001735000000000:0003:remote', 'placement', 'place-split-1', 'x', 512)
    ]);

    const prematurePlace = await pool.query('SELECT id FROM placements WHERE id = ?', ['place-split-1']);
    expect(prematurePlace).toHaveLength(0);

    const prematureClock = await pool.query(
      "SELECT hlc FROM field_clocks WHERE entity_type = 'placement' AND entity_id = 'place-split-1'"
    );
    expect(prematureClock).toHaveLength(0);

    const staged = await pool.query<{ field: string }>(
      "SELECT field FROM staged_remote_fields WHERE entity_type = 'placement' AND entity_id = 'place-split-1' ORDER BY field"
    );
    expect(staged.map((r) => r.field)).toEqual(['deskId', 'x']);

    // Page 2 arrives with placement.leafId and placement.y -> must materialize row, apply x=512 & y=256, and clear staging
    await applyRemoteOpsInDb(pool, clock, [
      makeFieldOp('p2-1', '00001735000000000:0004:remote', 'placement', 'place-split-1', 'leafId', 'leaf-remote-1'),
      makeFieldOp('p2-2', '00001735000000000:0005:remote', 'placement', 'place-split-1', 'y', 256)
    ]);

    const materialized = await pool.query<{ desk_id: string; leaf_id: string; x: number; y: number }>(
      'SELECT desk_id, leaf_id, x, y FROM placements WHERE id = ?',
      ['place-split-1']
    );
    expect(materialized[0]).toEqual({
      desk_id: 'desk-welcome',
      leaf_id: 'leaf-remote-1',
      x: 512,
      y: 256
    });

    const stagedAfter = await pool.query(
      "SELECT field FROM staged_remote_fields WHERE entity_id = 'place-split-1'"
    );
    expect(stagedAfter).toHaveLength(0);

    // Concurrent multi-device daily journal creation for the same date must converge deterministically without UNIQUE constraint failure
    await applyRemoteOpsInDb(pool, clock, [
      makeFieldOp('d-1', '00001735000000100:0001:dev1', 'leaf', 'diary-a', 'daybookDate', '2026-12-24'),
      makeFieldOp('d-2', '00001735000000200:0001:dev2', 'leaf', 'diary-b', 'daybookDate', '2026-12-24')
    ]);
    const diaryWinner = await pool.query<{ id: string }>(
      "SELECT id FROM leaves WHERE daybook_date = '2026-12-24' AND deleted_at_hlc IS NULL"
    );
    expect(diaryWinner).toEqual([{ id: 'diary-b' }]);
  });
});

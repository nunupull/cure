import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { tokenizeForFts } from '@cure/core';

export interface SqlStatementEntry {
  sql: string;
  params: unknown[];
}

const DELETE_FTS_BY_MAP_SQL =
  'DELETE FROM search_fts WHERE rowid = (SELECT fts_rowid FROM search_fts_map WHERE leaf_id = ?)';
const DELETE_MAP_SQL = 'DELETE FROM search_fts_map WHERE leaf_id = ?';
const INSERT_FTS_SQL = 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)';
const UPSERT_MAP_LAST_ROWID_SQL =
  'INSERT OR REPLACE INTO search_fts_map(leaf_id, fts_rowid) VALUES (?, last_insert_rowid())';

interface PreparedFtsStatements {
  deleteFtsByMap: StatementSync;
  deleteMap: StatementSync;
  insertFts: StatementSync;
  upsertMap: StatementSync;
}

const preparedCache = new WeakMap<DatabaseSync, PreparedFtsStatements>();

function getPrepared(db: DatabaseSync): PreparedFtsStatements {
  let entry = preparedCache.get(db);
  if (!entry) {
    entry = {
      deleteFtsByMap: db.prepare(DELETE_FTS_BY_MAP_SQL),
      deleteMap: db.prepare(DELETE_MAP_SQL),
      insertFts: db.prepare(INSERT_FTS_SQL),
      upsertMap: db.prepare(UPSERT_MAP_LAST_ROWID_SQL)
    };
    preparedCache.set(db, entry);
  }
  return entry;
}

/**
 * Direct `DatabaseSync` O(log N) point-upsert into `search_fts` + `search_fts_map`
 * without scanning `UNINDEXED` `search_fts.leaf_id` (`25x` faster at 10,000+ leaves).
 */
export function upsertSearchFtsRow(
  db: DatabaseSync,
  leafId: string,
  title: string,
  plainText: string
): void {
  const stmts = getPrepared(db);
  stmts.deleteFtsByMap.run(leafId);
  stmts.insertFts.run(leafId, tokenizeForFts(title), tokenizeForFts(plainText));
  stmts.upsertMap.run(leafId);
}

/**
 * Direct `DatabaseSync` O(log N) point-delete from `search_fts` + `search_fts_map`.
 */
export function deleteSearchFtsRow(db: DatabaseSync, leafId: string): void {
  const stmts = getPrepared(db);
  stmts.deleteFtsByMap.run(leafId);
  stmts.deleteMap.run(leafId);
}

/**
 * Declarative statement-array builder for `SqlitePool.execute(...)` transactions
 * (`vaultRepository`, `syncRepository`, `main/index.ts`, `localBridge`).
 */
export function buildUpsertSearchFtsStmts(
  leafId: string,
  title: string,
  plainText: string
): SqlStatementEntry[] {
  return [
    { sql: DELETE_FTS_BY_MAP_SQL, params: [leafId] },
    { sql: INSERT_FTS_SQL, params: [leafId, tokenizeForFts(title), tokenizeForFts(plainText)] },
    { sql: UPSERT_MAP_LAST_ROWID_SQL, params: [leafId] }
  ];
}

/**
 * Declarative statement-array builder for deleting a leaf from `search_fts` + `search_fts_map`
 * inside `SqlitePool.execute(...)` transactions.
 */
export function buildDeleteSearchFtsStmts(leafId: string): SqlStatementEntry[] {
  return [
    { sql: DELETE_FTS_BY_MAP_SQL, params: [leafId] },
    { sql: DELETE_MAP_SQL, params: [leafId] }
  ];
}

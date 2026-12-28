/**
 * Pure SQLite WAL synchronization repository for Cure Desktop:
 * - Outbox inspection & pruning (`sync_outbox`)
 * - Target binding & cross-account isolation (`bindSyncTargetInDb` / ADR-0001)
 * - Cross-page partial-entity staging (`staged_remote_fields`) & CRDT Yjs reconciliation (`applyRemoteOpsInDb` / ADR-0002)
 */

import * as Y from 'yjs';
import {
  HLC_MAX_DRIFT_MS,
  HlcClock,
  clampRemoteHlc,
  createAcademicYjsCodec,
  markdownToPlainText,
  packHlc,
  tokenizeForFts
} from '@cure/core';
import type { SqlitePool } from './db/pool';
import { buildDeleteSearchFtsStmts, buildUpsertSearchFtsStmts } from './db/searchFtsHelper';

const academicYjs = createAcademicYjsCodec(Y);
export const YJS_SNAPSHOT_COMPACT_THRESHOLD = 64;
const CLOCK_QUERY_CHUNK_SIZE = 400;

export async function loadLeafYjsChunksInDb(
  db: SqlitePool,
  leafId: string
): Promise<{
  snapshot: Uint8Array | null;
  updates: Uint8Array[];
  updateCount: number;
  maxUpdateId: number;
}> {
  const [snapRows, updRows] = await Promise.all([
    db.queryOnWriter<{ snapshot_blob: Uint8Array }>(
      'SELECT snapshot_blob FROM yjs_snapshots WHERE leaf_id = ?',
      [leafId]
    ),
    db.queryOnWriter<{ id: number; update_blob: Uint8Array }>(
      'SELECT id, update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC',
      [leafId]
    )
  ]);
  const snapshot =
    snapRows[0]?.snapshot_blob && snapRows[0].snapshot_blob.byteLength > 0
      ? new Uint8Array(snapRows[0].snapshot_blob)
      : null;
  const updates: Uint8Array[] = [];
  let maxUpdateId = 0;
  for (const r of updRows) {
    if (r.update_blob && r.update_blob.byteLength > 0) {
      updates.push(new Uint8Array(r.update_blob));
    }
    if (Number(r.id) > maxUpdateId) maxUpdateId = Number(r.id);
  }
  return { snapshot, updates, updateCount: updRows.length, maxUpdateId };
}

export async function compactLeafYjsUpdatesInDb(
  db: SqlitePool,
  leafId: string,
  threshold = YJS_SNAPSHOT_COMPACT_THRESHOLD
): Promise<{ compacted: boolean; mergedCount: number }> {
  const { snapshot, updates, updateCount, maxUpdateId } = await loadLeafYjsChunksInDb(db, leafId);
  if (updateCount <= Math.max(1, threshold)) {
    return { compacted: false, mergedCount: 0 };
  }
  const mergedBlob = academicYjs.compactYjsUpdates(snapshot, updates);
  if (!mergedBlob) return { compacted: false, mergedCount: 0 };
  const stateVector = Y.encodeStateVectorFromUpdate(mergedBlob);
  await db.execute([
    {
      sql: `INSERT INTO yjs_snapshots(leaf_id, snapshot_blob, state_vector, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(leaf_id) DO UPDATE SET
              snapshot_blob = excluded.snapshot_blob,
              state_vector = excluded.state_vector,
              updated_at = excluded.updated_at`,
      params: [leafId, Buffer.from(mergedBlob), Buffer.from(stateVector), Date.now()]
    },
    {
      sql: 'DELETE FROM yjs_updates WHERE leaf_id = ? AND id <= ?',
      params: [leafId, maxUpdateId]
    }
  ]);
  return { compacted: true, mergedCount: updateCount };
}

export interface IncomingRemoteOp {
  clientOpId: string;
  hlc: string;
  entityType: string;
  entityId: string;
  kind: string;
  payload: string;
}

const FIELD_COLUMN_MAP: Record<
  string,
  { table: string; cols: Record<string, { col: string; encode?: 'bool' | 'json' }> }
> = {
  leaf: {
    table: 'leaves',
    cols: {
      title: { col: 'title' }, plainText: { col: 'plain_text' }, contentMd: { col: 'content_md' },
      tags: { col: 'tags_json', encode: 'json' }, status: { col: 'status' }, sourceId: { col: 'source_id' },
      sourcePage: { col: 'source_page' }, sourceAnnotationId: { col: 'source_annotation_id' },
      daybookDate: { col: 'daybook_date' }, createdBy: { col: 'created_by' }, kind: { col: 'kind' },
      widgetCode: { col: 'widget_code' }, widgetData: { col: 'widget_data_json', encode: 'json' },
      createdAt: { col: 'created_at' }, updatedAt: { col: 'updated_at' }, deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  desk: {
    table: 'desks',
    cols: {
      title: { col: 'title' }, flowMode: { col: 'flow_mode' }, parentDeskId: { col: 'parent_desk_id' },
      viewport: { col: 'viewport_json', encode: 'json' }, createdAt: { col: 'created_at' },
      updatedAt: { col: 'updated_at' }, deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  folio: {
    table: 'folios',
    cols: {
      deskId: { col: 'desk_id' }, parentFolioId: { col: 'parent_folio_id' }, title: { col: 'title' },
      tint: { col: 'tint' }, x: { col: 'x' }, y: { col: 'y' }, width: { col: 'width' }, height: { col: 'height' },
      isCollapsed: { col: 'is_collapsed', encode: 'bool' }, orderKey: { col: 'order_key' },
      zIndex: { col: 'z_index' }, deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  placement: {
    table: 'placements',
    cols: {
      deskId: { col: 'desk_id' }, leafId: { col: 'leaf_id' }, folioId: { col: 'folio_id' },
      x: { col: 'x' }, y: { col: 'y' }, width: { col: 'width' }, height: { col: 'height' },
      isAutoHeight: { col: 'is_auto_height', encode: 'bool' }, isFolded: { col: 'is_folded', encode: 'bool' },
      tint: { col: 'tint' }, flowRole: { col: 'flow_role' }, orderKey: { col: 'order_key' },
      bridgeNote: { col: 'bridge_note' }, headingShift: { col: 'heading_shift' },
      zIndex: { col: 'z_index' }, deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  thread: {
    table: 'threads',
    cols: {
      deskId: { col: 'desk_id' }, kind: { col: 'kind' }, fromType: { col: 'from_type' },
      fromId: { col: 'from_id' }, fromSide: { col: 'from_side' }, toType: { col: 'to_type' },
      toId: { col: 'to_id' }, toSide: { col: 'to_side' }, routeStyle: { col: 'route_style' },
      label: { col: 'label' }, tint: { col: 'tint' },
      controlPoints: { col: 'control_points_json', encode: 'json' }, deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  source: {
    table: 'sources',
    cols: {
      kind: { col: 'kind' }, title: { col: 'title' }, url: { col: 'url' }, blobId: { col: 'blob_id' },
      contentMd: { col: 'content_md' }, contentHtml: { col: 'content_html' }, excerpt: { col: 'excerpt' },
      pageCount: { col: 'page_count' }, author: { col: 'author' }, siteName: { col: 'site_name' },
      createdAt: { col: 'created_at' }, updatedAt: { col: 'updated_at' }, deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  annotation: {
    table: 'annotations',
    cols: {
      sourceId: { col: 'source_id' }, kind: { col: 'kind' }, page: { col: 'page' }, rotation: { col: 'rotation' },
      rects: { col: 'rects_json', encode: 'json' }, quote: { col: 'quote' }, note: { col: 'note' },
      color: { col: 'color' }, anchorPrefix: { col: 'anchor_prefix' }, anchorSuffix: { col: 'anchor_suffix' },
      sortKey: { col: 'sort_key' }, leafId: { col: 'leaf_id' }, createdAt: { col: 'created_at' },
      updatedAt: { col: 'updated_at' }, deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  ink_stroke: {
    table: 'ink_strokes',
    cols: {
      deskId: { col: 'desk_id' }, points: { col: 'points_json', encode: 'json' }, color: { col: 'color' },
      size: { col: 'size' }, opacity: { col: 'opacity' }, createdAt: { col: 'created_at' },
      deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  }
};

export async function countSyncOutbox(db: SqlitePool): Promise<number> {
  const rows = await db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM sync_outbox');
  return rows[0]?.cnt ?? 0;
}

export async function peekSyncOutbox(db: SqlitePool, limit = 50) {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const rows = await db.queryOnWriter<{
    client_op_id: string;
    hlc: string;
    entity_type: string;
    entity_id: string;
    kind: string;
    encryption_mode: string;
    key_id: string | null;
    nonce: string | null;
    payload: Uint8Array;
  }>(
    `SELECT client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, key_id, nonce, payload
       FROM sync_outbox ORDER BY id ASC LIMIT ?`,
    [safeLimit]
  );
  return rows.map((r) => ({
    clientOpId: r.client_op_id,
    hlc: r.hlc,
    entityType: r.entity_type,
    entityId: r.entity_id,
    kind: r.kind,
    encryptionMode: r.encryption_mode,
    keyId: r.key_id,
    nonce: r.nonce,
    payload: Buffer.from(r.payload).toString('base64')
  }));
}

export async function removeSyncOutbox(db: SqlitePool, clientOpIds: string[]): Promise<void> {
  if (clientOpIds.length === 0) return;
  await db.execute(
    clientOpIds.map((id) => ({ sql: 'DELETE FROM sync_outbox WHERE client_op_id = ?', params: [id] }))
  );
}

export async function bindSyncTargetInDb(
  db: SqlitePool,
  targetKey: string
): Promise<{ switched: boolean }> {
  const normalized = String(targetKey || '').trim();
  if (!normalized) return { switched: false };
  const rows = await db.queryOnWriter<{ value: string }>(
    "SELECT value FROM vault_meta WHERE key = 'sync_target_key'"
  );
  const prev = (rows[0]?.value ?? '').trim();
  const switched = Boolean(prev && prev !== normalized);
  const stmts: Array<{ sql: string; params: unknown[] }> = [
    {
      sql: "INSERT INTO vault_meta(key, value) VALUES ('sync_target_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      params: [normalized]
    }
  ];
  if (switched) {
    stmts.push(
      {
        sql: "INSERT INTO vault_meta(key, value) VALUES ('last_pulled_seq', '0') ON CONFLICT(key) DO UPDATE SET value = '0'",
        params: []
      },
      { sql: "DELETE FROM vault_meta WHERE key = 'daybook_claims_json'", params: [] },
      { sql: 'DELETE FROM sync_outbox', params: [] },
      { sql: 'DELETE FROM staged_remote_fields', params: [] }
    );
  }
  await db.execute(stmts);
  return { switched };
}

export async function applyRemoteOpsInDb(
  db: SqlitePool,
  mainClock: HlcClock,
  ops: IncomingRemoteOp[]
): Promise<{ applied: number }> {
  const now = Date.now();
  const maxAllowedHlc = packHlc({ wallMs: now + HLC_MAX_DRIFT_MS, counter: 0xffff, nodeId: '\uffff' });

  const stagedRows = await db.queryOnWriter<{
    entity_type: string; entity_id: string; field: string; hlc: string; value_json: string;
  }>('SELECT entity_type, entity_id, field, hlc, value_json FROM staged_remote_fields');

  const idsByType = new Map<string, Set<string>>();
  const trackEntity = (entityType: string, entityId: string): void => {
    if (!entityType || !entityId) return;
    let set = idsByType.get(entityType);
    if (!set) { set = new Set(); idsByType.set(entityType, set); }
    set.add(entityId);
  };
  for (const sr of stagedRows) trackEntity(sr.entity_type, sr.entity_id);
  for (const op of ops) if (op.kind === 'field') trackEntity(op.entityType, op.entityId);

  const clockRows: Array<{ entity_type: string; entity_id: string; field: string; hlc: string }> = [];
  for (const [entityType, idSet] of idsByType) {
    const ids = [...idSet];
    for (let offset = 0; offset < ids.length; offset += CLOCK_QUERY_CHUNK_SIZE) {
      const slice = ids.slice(offset, offset + CLOCK_QUERY_CHUNK_SIZE);
      const batchRows = await db.queryOnWriter<{ entity_type: string; entity_id: string; field: string; hlc: string }>(
        `SELECT entity_type, entity_id, field, hlc FROM field_clocks WHERE entity_type = ? AND entity_id IN (${slice.map(() => '?').join(',')})`,
        [entityType, ...slice]
      );
      for (const r of batchRows) clockRows.push(r);
    }
  }
  const clocks = new Map(
    clockRows.map((r) => [`${r.entity_type}:${r.entity_id}:${r.field}`, r.hlc > maxAllowedHlc ? '' : r.hlc])
  );

  const pendingByEntity = new Map<
    string,
    {
      type: string;
      id: string;
      hadStaged: boolean;
      fields: Map<string, { value: unknown; hlc: string; clientOpId?: string }>;
    }
  >();
  for (const sr of stagedRows) {
    try {
      const srHlc = clampRemoteHlc(sr.hlc, now).hlc;
      const ck = `${sr.entity_type}:${sr.entity_id}:${sr.field}`;
      const prevHlc = clocks.get(ck);
      if (prevHlc && prevHlc >= srHlc) continue;
      const ek = `${sr.entity_type}:${sr.entity_id}`;
      let bucket = pendingByEntity.get(ek);
      if (!bucket) {
        bucket = { type: sr.entity_type, id: sr.entity_id, hadStaged: true, fields: new Map() };
        pendingByEntity.set(ek, bucket);
      }
      bucket.fields.set(sr.field, { value: JSON.parse(sr.value_json), hlc: srHlc });
    } catch {
      // ignore malformed staged row
    }
  }

  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  const yjsTouchedLeafIds = new Set<string>();
  const winningFieldContentByLeaf = new Map<string, { contentMd: string; clientOpId: string; hlc: string }>();
  let daybookClaims: Record<string, { id: string; hlc: string }> | null = null;
  let daybookClaimsDirty = false;
  const ensureDaybookClaims = async (): Promise<Record<string, { id: string; hlc: string }>> => {
    if (daybookClaims) return daybookClaims;
    const rows = await db.queryOnWriter<{ value: string }>(
      "SELECT value FROM vault_meta WHERE key = 'daybook_claims_json' LIMIT 1"
    );
    try {
      daybookClaims = rows[0]?.value ? (JSON.parse(rows[0].value) as Record<string, { id: string; hlc: string }>) : {};
    } catch {
      daybookClaims = {};
    }
    return daybookClaims;
  };
  const recordDaybookClaim = (
    claims: Record<string, { id: string; hlc: string }>,
    dateStr: string,
    leafId: string,
    hlc: string
  ): boolean => {
    const cur = claims[dateStr];
    if (!cur || hlc > cur.hlc || (hlc === cur.hlc && leafId > cur.id)) {
      claims[dateStr] = { id: leafId, hlc };
      daybookClaimsDirty = true;
      return true;
    }
    return false;
  };
  let applied = 0;

  for (const op of ops) {
    const opHlc = op.hlc ? clampRemoteHlc(op.hlc, now).hlc : op.hlc;
    if (opHlc) {
      try { mainClock.receive(opHlc); } catch { /* tolerate non-colon synthetic test HLC */ }
    }
    if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') {
      const buf = Buffer.from(op.payload, 'base64');
      yjsTouchedLeafIds.add(op.entityId);
      stmts.push({
        sql: `INSERT OR IGNORE INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
              VALUES (?, '未命名卡片', '', '', ?, ?, NULL)`,
        params: [op.entityId, now, now]
      });
      stmts.push({
        sql: `INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at)
              VALUES (?, ?, ?, ?)`,
        params: [op.entityId, buf, op.clientOpId, now]
      });
      applied += 1;
      continue;
    }
    if (op.kind === 'field') {
      try {
        const delta = JSON.parse(Buffer.from(op.payload, 'base64').toString('utf8')) as {
          field?: string;
          value?: unknown;
        };
        if (!delta.field) continue;
        if (
          op.entityType === 'leaf' &&
          delta.field === 'daybookDate' &&
          typeof delta.value === 'string' &&
          delta.value.length > 0
        ) {
          const claims = await ensureDaybookClaims();
          if (recordDaybookClaim(claims, delta.value, op.entityId, opHlc)) {
            stmts.push({
              sql: 'UPDATE leaves SET daybook_date = NULL WHERE daybook_date = ? AND id != ?',
              params: [delta.value, op.entityId]
            });
          }
        }
        const ck = `${op.entityType}:${op.entityId}:${delta.field}`;
        const prevHlc = clocks.get(ck);
        if (prevHlc && prevHlc >= opHlc) continue;
        const ek = `${op.entityType}:${op.entityId}`;
        let bucket = pendingByEntity.get(ek);
        if (!bucket) {
          bucket = { type: op.entityType, id: op.entityId, hadStaged: false, fields: new Map() };
          pendingByEntity.set(ek, bucket);
        }
        const existing = bucket.fields.get(delta.field);
        if (!existing || opHlc > existing.hlc) {
          bucket.fields.set(delta.field, { value: delta.value, hlc: opHlc, clientOpId: op.clientOpId });
          if (op.entityType === 'leaf' && delta.field === 'contentMd' && typeof delta.value === 'string') {
            winningFieldContentByLeaf.set(op.entityId, {
              contentMd: delta.value,
              clientOpId: op.clientOpId,
              hlc: opHlc
            });
          }
        }
        applied += 1;
      } catch {
        // skip malformed envelope
      }
    }
  }

  const appliedLeafIds: string[] = [];
  const appliedSourceIds: string[] = [];
  const ensuredSourceIds = new Set<string>();

  const ROOT_ENTITY_TYPES = new Set(['desk', 'leaf', 'source']);
  const orderedBuckets = [...pendingByEntity.values()].sort(
    (a, b) => (ROOT_ENTITY_TYPES.has(a.type) ? 0 : 1) - (ROOT_ENTITY_TYPES.has(b.type) ? 0 : 1)
  );

  const isBucketTombstoned = (bucket: (typeof orderedBuckets)[number]): boolean => {
    const delEntry = bucket.fields.get('deletedAtHlc');
    if (delEntry !== undefined) {
      return typeof delEntry.value === 'string' && delEntry.value.length > 0;
    }
    return Boolean(clocks.get(`${bucket.type}:${bucket.id}:deletedAtHlc`));
  };

  for (const bucket of orderedBuckets) {
    const spec = FIELD_COLUMN_MAP[bucket.type];
    if (!spec) continue;
    const tombstoned = isBucketTombstoned(bucket);

    let canInsertOrUpdate = true;
    if (bucket.type === 'leaf') {
      stmts.push({
        sql: `INSERT OR IGNORE INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
              VALUES (?, '未命名卡片', '', '', ?, ?, NULL)`,
        params: [bucket.id, now, now]
      });
    } else if (bucket.type === 'desk') {
      stmts.push({
        sql: `INSERT OR IGNORE INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
              VALUES (?, '未命名白板', 'spatial', NULL, '{"x":80,"y":60,"zoom":0.9}', ?, ?, NULL)`,
        params: [bucket.id, now, now]
      });
    } else if (bucket.type === 'source') {
      stmts.push({
        sql: `INSERT OR IGNORE INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES (?, 'web', '未命名资料', NULL, NULL, '', '', '', 0, '', '', ?, ?, NULL)`,
        params: [bucket.id, now, now]
      });
      ensuredSourceIds.add(bucket.id);
    } else {
      const deskId = String(bucket.fields.get('deskId')?.value ?? '');
      const leafId = String(bucket.fields.get('leafId')?.value ?? '');
      const fromId = String(bucket.fields.get('fromId')?.value ?? '');
      const toId = String(bucket.fields.get('toId')?.value ?? '');
      const sourceId = String(bucket.fields.get('sourceId')?.value ?? '');

      if (tombstoned) {
        const existsRows = await db.queryOnWriter<{ id: string }>(
          `SELECT id FROM ${spec.table} WHERE id = ? LIMIT 1`,
          [bucket.id]
        );
        canInsertOrUpdate = existsRows.length > 0;
      } else if (bucket.type === 'folio' && deskId) {
        stmts.push({
          sql: `INSERT OR IGNORE INTO folios(id, desk_id, parent_folio_id, title, tint, x, y, width, height, is_collapsed, order_key, z_index, deleted_at_hlc)
                VALUES (?, ?, NULL, '新分组', 'default', 0, 0, 480, 300, 0, 'a0', 1, NULL)`,
          params: [bucket.id, deskId]
        });
      } else if (bucket.type === 'placement' && deskId && leafId) {
        stmts.push({
          sql: `INSERT OR IGNORE INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
                VALUES (?, ?, ?, NULL, 0, 0, 300, -1, 1, 0, 'default', 'body', 'a0', '', 0, 10, NULL)`,
          params: [bucket.id, deskId, leafId]
        });
      } else if (bucket.type === 'thread' && deskId && fromId && toId) {
        stmts.push({
          sql: `INSERT OR IGNORE INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
                VALUES (?, ?, 'reference', 'placement', ?, 'auto', 'placement', ?, 'auto', 'curve', '', 'default', '[]', NULL)`,
          params: [bucket.id, deskId, fromId, toId]
        });
      } else if (bucket.type === 'annotation' && sourceId) {
        let parentSourceReady = ensuredSourceIds.has(sourceId);
        if (!parentSourceReady) {
          const srcRows = await db.queryOnWriter<{ id: string }>(
            'SELECT id FROM sources WHERE id = ? LIMIT 1',
            [sourceId]
          );
          if (srcRows.length > 0) {
            parentSourceReady = true;
            ensuredSourceIds.add(sourceId);
          }
        }
        if (parentSourceReady) {
          stmts.push({
            sql: `INSERT OR IGNORE INTO annotations(id, source_id, kind, page, rotation, rects_json, quote, note, color, anchor_prefix, anchor_suffix, sort_key, leaf_id, created_at, updated_at, deleted_at_hlc)
                  VALUES (?, ?, 'web_text', 0, 0, '[]', '', '', 'amber', '', '', '000000:00000:00000', NULL, ?, ?, NULL)`,
            params: [bucket.id, sourceId, now, now]
          });
        } else {
          const existingAnn = await db.queryOnWriter<{ id: string }>(
            'SELECT id FROM annotations WHERE id = ? LIMIT 1',
            [bucket.id]
          );
          canInsertOrUpdate = existingAnn.length > 0;
        }
      } else if (bucket.type === 'ink_stroke' && deskId) {
        stmts.push({
          sql: `INSERT OR IGNORE INTO ink_strokes(id, desk_id, points_json, color, size, opacity, created_at, deleted_at_hlc)
                VALUES (?, ?, '[]', 'var(--ink-primary)', 6, 0.92, ?, NULL)`,
          params: [bucket.id, deskId, now]
        });
      } else {
        const existsRows = await db.queryOnWriter<{ id: string }>(
          `SELECT id FROM ${spec.table} WHERE id = ? LIMIT 1`,
          [bucket.id]
        );
        canInsertOrUpdate = existsRows.length > 0;
      }
    }

    if (!canInsertOrUpdate) {
      if (tombstoned) {
        if (bucket.hadStaged) {
          stmts.push({
            sql: 'DELETE FROM staged_remote_fields WHERE entity_type = ? AND entity_id = ?',
            params: [bucket.type, bucket.id]
          });
        }
        for (const [field, entry] of bucket.fields) {
          clocks.set(`${bucket.type}:${bucket.id}:${field}`, entry.hlc);
          stmts.push({
            sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)
                  ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
                    WHEN field_clocks.hlc > ? THEN excluded.hlc
                    WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`,
            params: [bucket.type, bucket.id, field, entry.hlc, maxAllowedHlc]
          });
        }
        continue;
      }
      for (const [field, entry] of bucket.fields) {
        stmts.push({
          sql: `INSERT INTO staged_remote_fields(entity_type, entity_id, field, hlc, value_json)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET
                  hlc = excluded.hlc,
                  value_json = excluded.value_json
                WHERE staged_remote_fields.hlc > ? OR excluded.hlc > staged_remote_fields.hlc`,
          params: [bucket.type, bucket.id, field, entry.hlc, JSON.stringify(entry.value ?? null), maxAllowedHlc]
        });
      }
      continue;
    }

    if (bucket.hadStaged) {
      stmts.push({
        sql: 'DELETE FROM staged_remote_fields WHERE entity_type = ? AND entity_id = ?',
        params: [bucket.type, bucket.id]
      });
    }
    if (bucket.type === 'leaf') appliedLeafIds.push(bucket.id);
    if (bucket.type === 'source') appliedSourceIds.push(bucket.id);

    for (const [field, entry] of bucket.fields) {
      const colSpec = spec.cols[field];
      if (!colSpec) continue;
      const val =
        colSpec.encode === 'bool'
          ? entry.value
            ? 1
            : 0
          : colSpec.encode === 'json'
            ? JSON.stringify(entry.value)
            : entry.value;

      let skipColumnUpdate = false;
      if (bucket.type === 'leaf' && field === 'daybookDate' && typeof val === 'string' && val.length > 0) {
        const claims = await ensureDaybookClaims();
        recordDaybookClaim(claims, val, bucket.id, entry.hlc);
        const conflictRows = await db.queryOnWriter<{ id: string }>(
          'SELECT id FROM leaves WHERE daybook_date = ? AND id != ?',
          [val, bucket.id]
        );
        for (const c of conflictRows) {
          const pendingPeerDate = pendingByEntity.get(`leaf:${c.id}`)?.fields.get('daybookDate');
          if (pendingPeerDate !== undefined && pendingPeerDate.value !== val) continue;
          const cKey = `leaf:${c.id}:daybookDate`;
          let cHlc = pendingPeerDate?.hlc ?? clocks.get(cKey);
          if (cHlc === undefined) {
            const cRows = await db.queryOnWriter<{ hlc: string }>(
              "SELECT hlc FROM field_clocks WHERE entity_type = 'leaf' AND entity_id = ? AND field = 'daybookDate' LIMIT 1",
              [c.id]
            );
            cHlc = cRows[0]?.hlc ?? '';
            if (cHlc > maxAllowedHlc) cHlc = '';
            clocks.set(cKey, cHlc);
          }
          recordDaybookClaim(claims, val, c.id, cHlc);
        }
        const winner = claims[val];
        if (winner && (winner.hlc > entry.hlc || (winner.hlc === entry.hlc && winner.id > bucket.id))) {
          skipColumnUpdate = true;
        } else {
          stmts.push({
            sql: 'UPDATE leaves SET daybook_date = NULL WHERE daybook_date = ? AND id != ?',
            params: [val, bucket.id]
          });
        }
      }

      if (!skipColumnUpdate) {
        stmts.push({
          sql: `UPDATE ${spec.table}
                   SET ${colSpec.col} = ?
                 WHERE id = ?
                   AND COALESCE((SELECT CASE WHEN hlc > ? THEN '' ELSE hlc END FROM field_clocks WHERE entity_type = ? AND entity_id = ? AND field = ?), '') < ?`,
          params: [val ?? null, bucket.id, maxAllowedHlc, bucket.type, bucket.id, field, entry.hlc]
        });
      }
      clocks.set(`${bucket.type}:${bucket.id}:${field}`, entry.hlc);
      stmts.push({
        sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)
              ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
                WHEN field_clocks.hlc > ? THEN excluded.hlc
                WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`,
        params: [bucket.type, bucket.id, field, entry.hlc, maxAllowedHlc]
      });
    }
  }

  if (daybookClaimsDirty && daybookClaims) {
    stmts.push({
      sql: `INSERT INTO vault_meta(key, value) VALUES ('daybook_claims_json', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      params: [JSON.stringify(daybookClaims)]
    });
  }
  if (stmts.length > 0) await db.execute(stmts);

  const reconcileCandidates = new Set<string>(yjsTouchedLeafIds);
  const appliedLeafSet = new Set<string>(appliedLeafIds);
  const synthFieldYjsStmts: Array<{ sql: string; params: unknown[] }> = [];

  for (const [lid, win] of winningFieldContentByLeaf) {
    if (yjsTouchedLeafIds.has(lid)) continue;
    if (win.clientOpId.endsWith(':contentMd')) {
      const baseOpId = win.clientOpId.slice(0, -':contentMd'.length);
      if (baseOpId) {
        const companion = await db.queryOnWriter<{ id: number }>(
          'SELECT id FROM yjs_updates WHERE leaf_id = ? AND client_op_id = ? LIMIT 1',
          [lid, baseOpId]
        );
        if (companion.length > 0) {
          reconcileCandidates.add(lid);
          continue;
        }
      }
    }
    const { snapshot, updates } = await loadLeafYjsChunksInDb(db, lid);
    if (snapshot || updates.length > 0) {
      const synthDelta = academicYjs.buildMarkdownYjsUpdate(updates, win.contentMd, {
        snapshot,
        origin: 'remote-field-lww'
      });
      const synthOpId = `field-lww:${win.clientOpId}`.slice(0, 128);
      synthFieldYjsStmts.push(
        {
          sql: 'INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
          params: [lid, Buffer.from(synthDelta), synthOpId, now]
        },
        {
          sql: 'UPDATE leaves SET content_md = ?, plain_text = ? WHERE id = ?',
          params: [win.contentMd, markdownToPlainText(win.contentMd), lid]
        }
      );
      appliedLeafSet.add(lid);
    }
  }
  if (synthFieldYjsStmts.length > 0) await db.execute(synthFieldYjsStmts);

  if (reconcileCandidates.size > 0) {
    const yjsStmts: Array<{ sql: string; params: unknown[] }> = [];
    const compactTargets: Array<{
      leafId: string;
      snapshot: Uint8Array | null;
      updates: Uint8Array[];
      maxUpdateId: number;
    }> = [];
    for (const lid of reconcileCandidates) {
      const { snapshot, updates, updateCount, maxUpdateId } = await loadLeafYjsChunksInDb(db, lid);
      if (!snapshot && updates.length === 0) continue;
      const reconciled = academicYjs.reconcileYjsUpdatesToMarkdown(updates, snapshot);
      if (reconciled) {
        yjsStmts.push({
          sql: 'UPDATE leaves SET content_md = ?, plain_text = ?, updated_at = ? WHERE id = ?',
          params: [reconciled.contentMd, reconciled.plainText, Date.now(), lid]
        });
        appliedLeafSet.add(lid);
      }
      if (updateCount > YJS_SNAPSHOT_COMPACT_THRESHOLD) {
        compactTargets.push({ leafId: lid, snapshot, updates, maxUpdateId });
      }
    }
    for (const ct of compactTargets) {
      const mergedBlob = academicYjs.compactYjsUpdates(ct.snapshot, ct.updates);
      if (!mergedBlob) continue;
      const stateVector = Y.encodeStateVectorFromUpdate(mergedBlob);
      yjsStmts.push(
        {
          sql: `INSERT INTO yjs_snapshots(leaf_id, snapshot_blob, state_vector, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(leaf_id) DO UPDATE SET
                  snapshot_blob = excluded.snapshot_blob,
                  state_vector = excluded.state_vector,
                  updated_at = excluded.updated_at`,
          params: [ct.leafId, Buffer.from(mergedBlob), Buffer.from(stateVector), Date.now()]
        },
        { sql: 'DELETE FROM yjs_updates WHERE leaf_id = ? AND id <= ?', params: [ct.leafId, ct.maxUpdateId] }
      );
    }
    if (yjsStmts.length > 0) await db.execute(yjsStmts);
  }

  const updatedLeafIds = [...appliedLeafSet];
  if (updatedLeafIds.length > 0) {
    const ftsStmts: Array<{ sql: string; params: unknown[] }> = [];
    for (const lid of updatedLeafIds) {
      const rows = await db.queryOnWriter<{
        title: string;
        plain_text: string;
        deleted_at_hlc: string | null;
      }>('SELECT title, plain_text, deleted_at_hlc FROM leaves WHERE id = ?', [lid]);
      const row = rows[0];
      if (row && row.deleted_at_hlc === null) {
        ftsStmts.push(...buildUpsertSearchFtsStmts(lid, row.title, row.plain_text));
      } else {
        ftsStmts.push(...buildDeleteSearchFtsStmts(lid));
      }
    }
    await db.execute(ftsStmts);
  }

  if (appliedSourceIds.length > 0) {
    const srcFtsStmts: Array<{ sql: string; params: unknown[] }> = [];
    for (const sid of appliedSourceIds) {
      const rows = await db.queryOnWriter<{
        title: string;
        content_md: string;
        excerpt: string;
        deleted_at_hlc: string | null;
      }>('SELECT title, content_md, excerpt, deleted_at_hlc FROM sources WHERE id = ?', [sid]);
      const row = rows[0];
      if (!row || row.deleted_at_hlc !== null) {
        srcFtsStmts.push({ sql: 'DELETE FROM source_fts WHERE source_id = ?', params: [sid] });
      } else {
        srcFtsStmts.push({ sql: 'DELETE FROM source_fts WHERE source_id = ? AND page = 0', params: [sid] });
        const bodyText = markdownToPlainText(row.content_md || row.excerpt || '');
        if (row.title.trim() || bodyText) {
          srcFtsStmts.push({
            sql: 'INSERT INTO source_fts(source_id, page, title, body) VALUES (?, 0, ?, ?)',
            params: [sid, tokenizeForFts(row.title), tokenizeForFts(bodyText)]
          });
        }
      }
    }
    await db.execute(srcFtsStmts);
  }

  return { applied };
}

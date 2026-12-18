import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  CURE_CONSTANTS,
  buildFtsMatchQuery,
  createWelcomeSeed,
  restoreFtsText,
  tokenizeForFts,
  type Annotation,
  type BlobMeta,
  type Desk,
  type EntityType,
  type Folio,
  type InkStroke,
  type Leaf,
  type Placement,
  type SearchHit,
  type Source,
  type Thread,
  type VaultMeta,
  type VaultSnapshot
} from '@cure/core';
import {
  normalizeServerOrigin,
  type AttachmentRef,
  type SequencedOp,
  type SyncOpEnvelope
} from '@cure/sync-protocol';
import { resolveSafeChild } from './config';
import { DB_MIGRATIONS } from './db/migrations';
import { SqlitePool } from './db/pool';
import type { FieldMutation, UpsertEntityPayload } from '../shared/ipc';

export interface DbBackend {
  open(): Promise<void>;
  close(): Promise<void>;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOnWriter<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number; lastInsertRowid: number }>;
  execute(statements: Array<{ sql: string; params?: unknown[] }>): Promise<void>;
}

export class PoolDbBackend implements DbBackend {
  private readonly pool: SqlitePool;

  constructor(dbPath: string, workerScript?: string) {
    this.pool = new SqlitePool(dbPath, workerScript);
  }

  open(): Promise<void> {
    return this.pool.open();
  }

  close(): Promise<void> {
    return this.pool.close();
  }

  query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.pool.query<T>(sql, params);
  }

  queryOnWriter<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.pool.queryOnWriter<T>(sql, params);
  }

  run(sql: string, params: unknown[] = []): Promise<{ changes: number; lastInsertRowid: number }> {
    return this.pool.run(sql, params);
  }

  execute(statements: Array<{ sql: string; params?: unknown[] }>): Promise<void> {
    return this.pool.execute(statements);
  }
}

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

export class DirectSqliteBackend implements DbBackend {
  private db: DatabaseSync | null = null;

  constructor(private readonly dbPath: string) {}

  async open(): Promise<void> {
    if (this.db) return;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const instance = new DatabaseSync(this.dbPath);
    instance.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
    `);
    const verRow = instance.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const currentVersion = Number(verRow?.user_version ?? 0);
    const pending = DB_MIGRATIONS.filter((m) => m.version > currentVersion);
    for (const migration of pending) {
      instance.exec('BEGIN IMMEDIATE');
      try {
        for (const stmt of migration.statements) {
          instance.exec(stmt);
        }
        instance.exec(`PRAGMA user_version = ${migration.version}`);
        instance.exec('COMMIT');
      } catch (err) {
        instance.exec('ROLLBACK');
        instance.close();
        throw err;
      }
    }
    this.db = instance;
  }

  async close(): Promise<void> {
    if (this.db) {
      try {
        this.db.close();
      } finally {
        this.db = null;
      }
    }
  }

  private getDb(): DatabaseSync {
    if (!this.db) throw new Error('DirectSqliteBackend is not open');
    return this.db;
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const rows = this.getDb()
      .prepare(sql)
      .all(...toSqlParams(params))
      .map((r) => (r && typeof r === 'object' ? (Object.assign({}, r) as T) : ({} as T)));
    return rows;
  }

  queryOnWriter<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.query<T>(sql, params);
  }

  async run(sql: string, params: unknown[] = []): Promise<{ changes: number; lastInsertRowid: number }> {
    const info = this.getDb().prepare(sql).run(...toSqlParams(params));
    return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
  }

  async execute(statements: Array<{ sql: string; params?: unknown[] }>): Promise<void> {
    if (statements.length === 0) return;
    const instance = this.getDb();
    instance.exec('BEGIN IMMEDIATE');
    try {
      for (const s of statements) {
        instance.prepare(s.sql).run(...toSqlParams(s.params));
      }
      instance.exec('COMMIT');
    } catch (err) {
      instance.exec('ROLLBACK');
      throw err;
    }
  }
}

interface TargetRegistryEntry {
  dbFile: string;
  blobsSubdir: string;
  serverUrl: string;
  vaultId: string;
}

interface TargetRegistry {
  activeDbFile: string;
  activeBlobsSubdir: string;
  targets: Record<string, TargetRegistryEntry>;
}

const FIELD_COLUMN_MAP: Record<
  string,
  { table: string; cols: Record<string, { col: string; encode?: 'bool' | 'json' }> }
> = {
  leaf: {
    table: 'leaves',
    cols: {
      title: { col: 'title' },
      plainText: { col: 'plain_text' },
      contentMd: { col: 'content_md' },
      tags: { col: 'tags_json', encode: 'json' },
      status: { col: 'status' },
      sourceId: { col: 'source_id' },
      sourcePage: { col: 'source_page' },
      sourceAnnotationId: { col: 'source_annotation_id' },
      daybookDate: { col: 'daybook_date' },
      createdBy: { col: 'created_by' },
      kind: { col: 'kind' },
      widgetCode: { col: 'widget_code' },
      widgetData: { col: 'widget_data_json', encode: 'json' },
      createdAt: { col: 'created_at' },
      updatedAt: { col: 'updated_at' },
      deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  desk: {
    table: 'desks',
    cols: {
      title: { col: 'title' },
      flowMode: { col: 'flow_mode' },
      parentDeskId: { col: 'parent_desk_id' },
      viewport: { col: 'viewport_json', encode: 'json' },
      createdAt: { col: 'created_at' },
      updatedAt: { col: 'updated_at' },
      deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  folio: {
    table: 'folios',
    cols: {
      deskId: { col: 'desk_id' },
      parentFolioId: { col: 'parent_folio_id' },
      title: { col: 'title' },
      tint: { col: 'tint' },
      x: { col: 'x' },
      y: { col: 'y' },
      width: { col: 'width' },
      height: { col: 'height' },
      isCollapsed: { col: 'is_collapsed', encode: 'bool' },
      collapsed: { col: 'is_collapsed', encode: 'bool' },
      orderKey: { col: 'order_key' },
      zIndex: { col: 'z_index' },
      deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  placement: {
    table: 'placements',
    cols: {
      deskId: { col: 'desk_id' },
      leafId: { col: 'leaf_id' },
      folioId: { col: 'folio_id' },
      parentGroupId: { col: 'folio_id' },
      x: { col: 'x' },
      y: { col: 'y' },
      width: { col: 'width' },
      height: { col: 'height' },
      isAutoHeight: { col: 'is_auto_height', encode: 'bool' },
      isFolded: { col: 'is_folded', encode: 'bool' },
      collapsed: { col: 'is_folded', encode: 'bool' },
      tint: { col: 'tint' },
      flowRole: { col: 'flow_role' },
      orderKey: { col: 'order_key' },
      bridgeNote: { col: 'bridge_note' },
      headingShift: { col: 'heading_shift' },
      zIndex: { col: 'z_index' },
      deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  thread: {
    table: 'threads',
    cols: {
      deskId: { col: 'desk_id' },
      kind: { col: 'kind' },
      fromType: { col: 'from_type' },
      fromId: { col: 'from_id' },
      fromSide: { col: 'from_side' },
      toType: { col: 'to_type' },
      toId: { col: 'to_id' },
      toSide: { col: 'to_side' },
      routeStyle: { col: 'route_style' },
      label: { col: 'label' },
      tint: { col: 'tint' },
      controlPoints: { col: 'control_points_json', encode: 'json' },
      deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  source: {
    table: 'sources',
    cols: {
      kind: { col: 'kind' },
      title: { col: 'title' },
      url: { col: 'url' },
      blobId: { col: 'blob_id' },
      contentMd: { col: 'content_md' },
      contentHtml: { col: 'content_html' },
      excerpt: { col: 'excerpt' },
      pageCount: { col: 'page_count' },
      author: { col: 'author' },
      siteName: { col: 'site_name' },
      createdAt: { col: 'created_at' },
      updatedAt: { col: 'updated_at' },
      deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  annotation: {
    table: 'annotations',
    cols: {
      sourceId: { col: 'source_id' },
      kind: { col: 'kind' },
      page: { col: 'page' },
      rotation: { col: 'rotation' },
      rects: { col: 'rects_json', encode: 'json' },
      quote: { col: 'quote' },
      note: { col: 'note' },
      color: { col: 'color' },
      anchorPrefix: { col: 'anchor_prefix' },
      anchorSuffix: { col: 'anchor_suffix' },
      sortKey: { col: 'sort_key' },
      leafId: { col: 'leaf_id' },
      createdAt: { col: 'created_at' },
      updatedAt: { col: 'updated_at' },
      deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  },
  ink_stroke: {
    table: 'ink_strokes',
    cols: {
      deskId: { col: 'desk_id' },
      points: { col: 'points_json', encode: 'json' },
      color: { col: 'color' },
      size: { col: 'size' },
      opacity: { col: 'opacity' },
      createdAt: { col: 'created_at' },
      deletedAtHlc: { col: 'deleted_at_hlc' }
    }
  }
};

const STAGED_REQUIRED_FIELDS: Record<string, readonly string[]> = {
  placement: ['deskId', 'leafId'],
  folio: ['deskId'],
  thread: ['deskId', 'fromId', 'toId'],
  annotation: ['sourceId'],
  ink_stroke: ['deskId']
};

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function hasRequiredSkeletonFields(
  entityType: string,
  fields: Map<string, { value: unknown; hlc: string }>
): boolean {
  const req = STAGED_REQUIRED_FIELDS[entityType];
  if (!req) return true;
  return req.every((f) => isNonEmptyString(fields.get(f)?.value));
}

function buildSkeletonInsertStmts(
  entityType: string,
  entityId: string,
  fields: Map<string, { value: unknown; hlc: string }>,
  now: number
): Array<{ sql: string; params: unknown[] }> {
  if (entityType === 'leaf') {
    return [
      {
        sql: `INSERT OR IGNORE INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
              VALUES (?, '未命名卡片', '', '', ?, ?, NULL)`,
        params: [entityId, now, now]
      }
    ];
  }
  if (entityType === 'desk') {
    return [
      {
        sql: `INSERT OR IGNORE INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
              VALUES (?, '未命名案台', 'spatial', NULL, '{"x":80,"y":60,"zoom":0.9}', ?, ?, NULL)`,
        params: [entityId, now, now]
      }
    ];
  }
  if (entityType === 'source') {
    return [
      {
        sql: `INSERT OR IGNORE INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES (?, 'web', '未命名资料', NULL, NULL, '', '', '', 0, '', '', ?, ?, NULL)`,
        params: [entityId, now, now]
      }
    ];
  }
  if (entityType === 'folio') {
    const deskId = String(fields.get('deskId')?.value ?? '');
    if (!deskId) return [];
    return [
      {
        sql: `INSERT OR IGNORE INTO folios(id, desk_id, parent_folio_id, title, tint, x, y, width, height, is_collapsed, order_key, z_index, deleted_at_hlc)
              VALUES (?, ?, NULL, '新章节', 'default', 0, 0, 480, 300, 0, 'a0', 1, NULL)`,
        params: [entityId, deskId]
      }
    ];
  }
  if (entityType === 'placement') {
    const deskId = String(fields.get('deskId')?.value ?? '');
    const leafId = String(fields.get('leafId')?.value ?? '');
    if (!deskId || !leafId) return [];
    return [
      {
        sql: `INSERT OR IGNORE INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
              VALUES (?, ?, ?, NULL, 0, 0, 300, -1, 1, 0, 'default', 'body', 'a0', '', 0, 10, NULL)`,
        params: [entityId, deskId, leafId]
      }
    ];
  }
  if (entityType === 'thread') {
    const deskId = String(fields.get('deskId')?.value ?? '');
    const fromId = String(fields.get('fromId')?.value ?? '');
    const toId = String(fields.get('toId')?.value ?? '');
    if (!deskId || !fromId || !toId) return [];
    return [
      {
        sql: `INSERT OR IGNORE INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
              VALUES (?, ?, 'reference', 'placement', ?, 'auto', 'placement', ?, 'auto', 'curve', '', 'default', '[]', NULL)`,
        params: [entityId, deskId, fromId, toId]
      }
    ];
  }
  if (entityType === 'annotation') {
    const sourceId = String(fields.get('sourceId')?.value ?? '');
    if (!sourceId) return [];
    return [
      {
        sql: `INSERT OR IGNORE INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES (?, 'web', '未命名资料', NULL, NULL, '', '', '', 0, '', '', ?, ?, NULL)`,
        params: [sourceId, now, now]
      },
      {
        sql: `INSERT OR IGNORE INTO annotations(id, source_id, kind, page, rotation, rects_json, quote, note, color, anchor_prefix, anchor_suffix, sort_key, leaf_id, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, 'web_text', 0, 0, '[]', '', '', 'amber', '', '', '000000:00000:00000', NULL, ?, ?, NULL)`,
        params: [entityId, sourceId, now, now]
      }
    ];
  }
  if (entityType === 'ink_stroke') {
    const deskId = String(fields.get('deskId')?.value ?? '');
    if (!deskId) return [];
    return [
      {
        sql: `INSERT OR IGNORE INTO ink_strokes(id, desk_id, points_json, color, size, opacity, created_at, deleted_at_hlc)
              VALUES (?, ?, '[]', 'var(--ink-primary)', 3, 0.92, ?, NULL)`,
        params: [entityId, deskId, now]
      }
    ];
  }
  return [];
}

function encodeColumnValue(
  colSpec: { col: string; encode?: 'bool' | 'json' },
  rawValue: unknown
): unknown {
  if (colSpec.encode === 'bool') return rawValue ? 1 : 0;
  if (colSpec.encode === 'json') return JSON.stringify(rawValue ?? null);
  return rawValue ?? null;
}

export function buildEntityUpserts(
  items: UpsertEntityPayload[]
): Array<{ sql: string; params: unknown[] }> {
  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  for (const item of items) {
    if (item.leaf) {
      const l = item.leaf;
      stmts.push({
        sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                plain_text = excluded.plain_text,
                content_md = excluded.content_md,
                tags_json = excluded.tags_json,
                status = excluded.status,
                source_id = excluded.source_id,
                source_page = excluded.source_page,
                source_annotation_id = excluded.source_annotation_id,
                daybook_date = excluded.daybook_date,
                created_by = excluded.created_by,
                kind = excluded.kind,
                widget_code = excluded.widget_code,
                widget_data_json = excluded.widget_data_json,
                updated_at = excluded.updated_at,
                deleted_at_hlc = excluded.deleted_at_hlc`,
        params: [
          l.id,
          l.title,
          l.plainText,
          l.contentMd,
          JSON.stringify(l.tags ?? []),
          l.status ?? 'note',
          l.sourceId ?? null,
          l.sourcePage ?? null,
          l.sourceAnnotationId ?? null,
          l.daybookDate ?? null,
          l.createdBy ?? 'user',
          l.kind ?? 'note',
          l.widgetCode ?? '',
          JSON.stringify(l.widgetData ?? {}),
          l.createdAt,
          l.updatedAt,
          l.deletedAtHlc
        ]
      });
      stmts.push({ sql: 'DELETE FROM search_fts WHERE leaf_id = ?', params: [l.id] });
      if (l.deletedAtHlc === null) {
        stmts.push({
          sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
          params: [l.id, tokenizeForFts(l.title), tokenizeForFts(l.plainText)]
        });
      }
    }
    if (item.desk) {
      const d = item.desk;
      stmts.push({
        sql: `INSERT OR REPLACE INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          d.id,
          d.title,
          d.flowMode,
          d.parentDeskId,
          JSON.stringify(d.viewport),
          d.createdAt,
          d.updatedAt,
          d.deletedAtHlc
        ]
      });
    }
    if (item.folio) {
      const f = item.folio;
      stmts.push({
        sql: `INSERT OR REPLACE INTO folios(id, desk_id, parent_folio_id, title, tint, x, y, width, height, is_collapsed, order_key, z_index, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          f.id,
          f.deskId,
          f.parentFolioId,
          f.title,
          f.tint,
          f.x,
          f.y,
          f.width,
          f.height,
          f.isCollapsed ? 1 : 0,
          f.orderKey,
          f.zIndex,
          f.deletedAtHlc
        ]
      });
    }
    if (item.placement) {
      const p = item.placement;
      stmts.push({
        sql: `INSERT OR REPLACE INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          p.id,
          p.deskId,
          p.leafId,
          p.folioId,
          p.x,
          p.y,
          p.width,
          p.height,
          p.isAutoHeight ? 1 : 0,
          p.isFolded ? 1 : 0,
          p.tint,
          p.flowRole,
          p.orderKey,
          p.bridgeNote,
          p.headingShift,
          p.zIndex,
          p.deletedAtHlc
        ]
      });
    }
    if (item.thread) {
      const t = item.thread;
      stmts.push({
        sql: `INSERT OR REPLACE INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          t.id,
          t.deskId,
          t.kind,
          t.fromType,
          t.fromId,
          t.fromSide,
          t.toType,
          t.toId,
          t.toSide,
          t.routeStyle,
          t.label,
          t.tint,
          JSON.stringify(t.controlPoints),
          t.deletedAtHlc
        ]
      });
    }
    if (item.source) {
      const s = item.source;
      stmts.push({
        sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                url = excluded.url,
                blob_id = excluded.blob_id,
                content_md = excluded.content_md,
                content_html = excluded.content_html,
                excerpt = excluded.excerpt,
                page_count = excluded.page_count,
                author = excluded.author,
                site_name = excluded.site_name,
                updated_at = excluded.updated_at,
                deleted_at_hlc = excluded.deleted_at_hlc`,
        params: [
          s.id,
          s.kind,
          s.title,
          s.url,
          s.blobId,
          s.contentMd,
          s.contentHtml,
          s.excerpt,
          s.pageCount,
          s.author,
          s.siteName,
          s.createdAt,
          s.updatedAt,
          s.deletedAtHlc
        ]
      });
    }
    if (item.annotation) {
      const a = item.annotation;
      stmts.push({
        sql: `INSERT INTO annotations(id, source_id, kind, page, rotation, rects_json, quote, note, color, anchor_prefix, anchor_suffix, sort_key, leaf_id, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                page = excluded.page,
                rotation = excluded.rotation,
                rects_json = excluded.rects_json,
                quote = excluded.quote,
                note = excluded.note,
                color = excluded.color,
                anchor_prefix = excluded.anchor_prefix,
                anchor_suffix = excluded.anchor_suffix,
                sort_key = excluded.sort_key,
                leaf_id = excluded.leaf_id,
                updated_at = excluded.updated_at,
                deleted_at_hlc = excluded.deleted_at_hlc`,
        params: [
          a.id,
          a.sourceId,
          a.kind,
          a.page,
          a.rotation,
          JSON.stringify(a.rects),
          a.quote,
          a.note,
          a.color,
          a.anchorPrefix,
          a.anchorSuffix,
          a.sortKey,
          a.leafId,
          a.createdAt,
          a.updatedAt,
          a.deletedAtHlc
        ]
      });
    }
    if (item.inkStroke) {
      const k = item.inkStroke;
      stmts.push({
        sql: `INSERT OR REPLACE INTO ink_strokes(id, desk_id, points_json, color, size, opacity, created_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          k.id,
          k.deskId,
          JSON.stringify(k.points),
          k.color,
          k.size,
          k.opacity,
          k.createdAt,
          k.deletedAtHlc
        ]
      });
    }
  }
  return stmts;
}

export function buildFieldOpStmts(
  ops: FieldMutation[],
  targetKey: string
): Array<{ sql: string; params: unknown[] }> {
  const now = Date.now();
  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  for (const op of ops) {
    stmts.push({
      sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)
            ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
              WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`,
      params: [op.entityType, op.entityId, op.field, op.hlc]
    });
    const envelopeObj: Record<string, unknown> = { field: op.field, value: op.value };
    if (op.seed && Object.keys(op.seed).length > 0) {
      envelopeObj.seed = op.seed;
    }
    const payload = Buffer.from(JSON.stringify(envelopeObj), 'utf8');
    stmts.push({
      sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, target_key, created_at)
            VALUES (?, ?, ?, ?, 'field', 'none', ?, ?, ?)`,
      params: [op.clientOpId, op.hlc, op.entityType, op.entityId, payload, targetKey, now]
    });
  }
  return stmts;
}

async function hashFileSha256(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve());
  });
  return hash.digest('hex');
}

export interface VaultServiceOptions {
  vaultDir: string;
  createBackend?: (dbPath: string) => DbBackend;
  fetchImpl?: typeof fetch;
}

export class VaultService {
  readonly vaultDir: string;
  private readonly registryPath: string;
  private readonly createBackend: (dbPath: string) => DbBackend;
  private readonly fetchImpl: typeof fetch;
  private registry: TargetRegistry;
  private db: DbBackend | null = null;
  private boundTargetKey = '';

  constructor(opts: VaultServiceOptions) {
    this.vaultDir = opts.vaultDir;
    this.registryPath = path.join(opts.vaultDir, 'targets.json');
    this.createBackend = opts.createBackend ?? ((p) => new DirectSqliteBackend(p));
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.registry = this.readRegistry();
  }

  private readRegistry(): TargetRegistry {
    try {
      const raw = JSON.parse(fs.readFileSync(this.registryPath, 'utf8')) as Partial<TargetRegistry>;
      if (raw && typeof raw.activeDbFile === 'string' && raw.activeDbFile) {
        return {
          activeDbFile: path.basename(raw.activeDbFile),
          activeBlobsSubdir:
            typeof raw.activeBlobsSubdir === 'string' && raw.activeBlobsSubdir
              ? path.basename(raw.activeBlobsSubdir)
              : 'blobs',
          targets: raw.targets && typeof raw.targets === 'object' ? raw.targets : {}
        };
      }
    } catch {
      // default below
    }
    return { activeDbFile: 'cure.db', activeBlobsSubdir: 'blobs', targets: {} };
  }

  private writeRegistry(): void {
    fs.mkdirSync(this.vaultDir, { recursive: true });
    const tmp = `${this.registryPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.registry, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.registryPath);
  }

  getActiveDbFile(): string {
    return this.registry.activeDbFile;
  }

  getActiveDbPath(): string {
    return path.join(this.vaultDir, this.registry.activeDbFile);
  }

  getBlobsDir(): string {
    return path.join(this.vaultDir, this.registry.activeBlobsSubdir);
  }

  getBoundTargetKey(): string {
    return this.boundTargetKey;
  }

  private getDb(): DbBackend {
    if (!this.db) throw new Error('Database not initialized');
    return this.db;
  }

  async open(opts?: { seedWelcome?: boolean }): Promise<void> {
    fs.mkdirSync(this.vaultDir, { recursive: true });
    fs.mkdirSync(this.getBlobsDir(), { recursive: true });
    const backend = this.createBackend(this.getActiveDbPath());
    await backend.open();
    this.db = backend;
    const isDefaultDb = this.registry.activeDbFile === 'cure.db';
    await this.ensureVaultSeeded(opts?.seedWelcome ?? isDefaultDb);
    await this.refreshBoundTargetFromMeta();
    await this.repairPlacements();
  }

  async close(): Promise<void> {
    if (this.db) {
      const cur = this.db;
      this.db = null;
      await cur.close();
    }
  }

  private async refreshBoundTargetFromMeta(): Promise<void> {
    const rows = await this.getDb().queryOnWriter<{ value: string }>(
      'SELECT value FROM vault_meta WHERE key = ?',
      ['bound_target_key']
    );
    this.boundTargetKey = rows[0]?.value?.trim() ?? '';
  }

  private async ensureVaultSeeded(seedWelcome: boolean): Promise<void> {
    const db = this.getDb();
    const metaRows = await db.queryOnWriter<{ key: string; value: string }>(
      'SELECT key, value FROM vault_meta'
    );
    const meta = new Map(metaRows.map((r) => [r.key, r.value]));
    const initStmts: Array<{ sql: string; params: unknown[] }> = [];
    if (!meta.has('vault_id')) {
      initStmts.push({
        sql: 'INSERT OR IGNORE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['vault_id', crypto.randomUUID()]
      });
    }
    if (!meta.has('device_id')) {
      initStmts.push({
        sql: 'INSERT OR IGNORE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['device_id', crypto.randomUUID()]
      });
    }
    if (!meta.has('encryption_mode')) {
      initStmts.push({
        sql: 'INSERT OR IGNORE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['encryption_mode', 'none']
      });
    }
    if (!meta.has('last_pulled_seq')) {
      initStmts.push({
        sql: 'INSERT OR IGNORE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['last_pulled_seq', '0']
      });
    }
    if (!meta.has('sync_enabled')) {
      initStmts.push({
        sql: 'INSERT OR IGNORE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['sync_enabled', '0']
      });
    }
    if (initStmts.length > 0) {
      await db.execute(initStmts);
    }
    if (!seedWelcome) return;

    const deskCount = await db.queryOnWriter<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM desks');
    if ((deskCount[0]?.cnt ?? 0) > 0) return;

    const seed = createWelcomeSeed(Date.now());
    const stmts: Array<{ sql: string; params: unknown[] }> = [
      ...seed.leaves.flatMap((l) => [
        {
          sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            l.id,
            l.title,
            l.plainText,
            l.contentMd,
            JSON.stringify(l.tags),
            l.status,
            l.sourceId,
            l.sourcePage,
            l.sourceAnnotationId,
            l.daybookDate,
            l.createdBy ?? 'user',
            l.kind ?? 'note',
            l.widgetCode ?? '',
            JSON.stringify(l.widgetData ?? {}),
            l.createdAt,
            l.updatedAt,
            l.deletedAtHlc
          ]
        },
        {
          sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
          params: [l.id, tokenizeForFts(l.title), tokenizeForFts(l.plainText)]
        }
      ]),
      {
        sql: `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          seed.desk.id,
          seed.desk.title,
          seed.desk.flowMode,
          seed.desk.parentDeskId,
          JSON.stringify(seed.desk.viewport),
          seed.desk.createdAt,
          seed.desk.updatedAt,
          seed.desk.deletedAtHlc
        ]
      },
      ...seed.folios.map((f) => ({
        sql: `INSERT INTO folios(id, desk_id, parent_folio_id, title, tint, x, y, width, height, is_collapsed, order_key, z_index, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          f.id,
          f.deskId,
          f.parentFolioId,
          f.title,
          f.tint,
          f.x,
          f.y,
          f.width,
          f.height,
          f.isCollapsed ? 1 : 0,
          f.orderKey,
          f.zIndex,
          f.deletedAtHlc
        ]
      })),
      ...seed.placements.map((p) => ({
        sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          p.id,
          p.deskId,
          p.leafId,
          p.folioId,
          p.x,
          p.y,
          p.width,
          p.height,
          p.isAutoHeight ? 1 : 0,
          p.isFolded ? 1 : 0,
          p.tint,
          p.flowRole,
          p.orderKey,
          p.bridgeNote,
          p.headingShift,
          p.zIndex,
          p.deletedAtHlc
        ]
      })),
      ...seed.threads.map((t) => ({
        sql: `INSERT INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          t.id,
          t.deskId,
          t.kind,
          t.fromType,
          t.fromId,
          t.fromSide,
          t.toType,
          t.toId,
          t.toSide,
          t.routeStyle,
          t.label,
          t.tint,
          JSON.stringify(t.controlPoints),
          t.deletedAtHlc
        ]
      }))
    ];
    await db.execute(stmts);
  }

  /**
   * Switch or bind local SQLite vault database to `(serverUrl, vaultId)` (`targetKey`).
   * - If the current DB has never been bound to any remote target (and has no foreign cursor/outbox),
   *   binds the current DB directly to `targetKey` and tags any offline local edits with `targetKey`.
   * - If `targetKey` already has a bound DB in the target registry, re-opens that DB so its cursor
   *   and pending outbox edits remain intact.
   * - If the current DB is bound to a different target (or carries legacy sync progress/outbox from
   *   another target), switches to a dedicated `cure-vault-<hash>.db` by default (`migrateLocalData`
   *   must be explicitly `true` to copy local records into the new target vault).
   */
  async switchSyncTarget(params: {
    targetKey: string;
    serverUrl: string;
    vaultId: string;
    migrateLocalData?: boolean;
  }): Promise<{ switchedDb: boolean; dbFile: string; lastPulledSeq: number; outboxCount: number }> {
    const targetKey = params.targetKey.trim();
    if (!targetKey) throw new Error('targetKey 不能为空');
    const cleanServerUrl = normalizeServerOrigin(params.serverUrl);
    const now = Date.now();

    // 1. Target already registered -> switch back to its dedicated DB if not already open
    const existingEntry = this.registry.targets[targetKey];
    if (existingEntry) {
      let switchedDb = false;
      if (
        this.registry.activeDbFile !== existingEntry.dbFile ||
        this.registry.activeBlobsSubdir !== existingEntry.blobsSubdir
      ) {
        await this.close();
        this.registry.activeDbFile = existingEntry.dbFile;
        this.registry.activeBlobsSubdir = existingEntry.blobsSubdir;
        this.writeRegistry();
        await this.open({ seedWelcome: false });
        switchedDb = true;
      }
      this.registry.targets[targetKey] = {
        ...existingEntry,
        serverUrl: cleanServerUrl,
        vaultId: params.vaultId
      };
      this.writeRegistry();
      await this.bindCurrentDbToTarget(targetKey, cleanServerUrl, params.vaultId, now);
      const lastPulledSeq = await this.getSyncCursor(targetKey);
      const outboxCount = await this.countOutbox(targetKey);
      return { switchedDb, dbFile: this.registry.activeDbFile, lastPulledSeq, outboxCount };
    }

    // 2. Inspect current DB to check whether it is unbound or belongs to another target
    const db = this.getDb();
    const metaRows = await db.queryOnWriter<{ key: string; value: string }>(
      'SELECT key, value FROM vault_meta'
    );
    const metaMap = new Map(metaRows.map((r) => [r.key, r.value]));
    const curBound = metaMap.get('bound_target_key')?.trim() ?? '';
    const legacyServerUrl = metaMap.get('server_url')?.trim() ?? '';
    const legacyLastSeq = Number.parseInt(metaMap.get('last_pulled_seq') ?? '0', 10) || 0;
    const foreignCursors = await db.queryOnWriter<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM sync_cursors WHERE target_key != ?',
      [targetKey]
    );
    const foreignOutbox = await db.queryOnWriter<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM sync_outbox WHERE target_key != '' AND target_key != ?`,
      [targetKey]
    );
    const hasLegacyForeignBinding =
      !curBound &&
      (legacyLastSeq > 0 || (legacyServerUrl.length > 0 && normalizeServerOrigin(legacyServerUrl) !== cleanServerUrl));
    const isBoundElsewhere =
      (curBound.length > 0 && curBound !== targetKey) ||
      (foreignCursors[0]?.cnt ?? 0) > 0 ||
      (foreignOutbox[0]?.cnt ?? 0) > 0 ||
      hasLegacyForeignBinding;

    if (!isBoundElsewhere) {
      // Safe to bind the current local DB directly to `targetKey`
      this.registry.targets[targetKey] = {
        dbFile: this.registry.activeDbFile,
        blobsSubdir: this.registry.activeBlobsSubdir,
        serverUrl: cleanServerUrl,
        vaultId: params.vaultId
      };
      this.writeRegistry();
      await this.bindCurrentDbToTarget(targetKey, cleanServerUrl, params.vaultId, now);
      const lastPulledSeq = await this.getSyncCursor(targetKey);
      const outboxCount = await this.countOutbox(targetKey);
      return { switchedDb: false, dbFile: this.registry.activeDbFile, lastPulledSeq, outboxCount };
    }

    // Record the previous target's DB mapping before switching away so switching back restores it
    if (curBound && !this.registry.targets[curBound]) {
      this.registry.targets[curBound] = {
        dbFile: this.registry.activeDbFile,
        blobsSubdir: this.registry.activeBlobsSubdir,
        serverUrl: legacyServerUrl,
        vaultId: metaMap.get('remote_vault_id') ?? ''
      };
    }

    // Optional explicit migration snapshot before closing previous DB
    const migrationBundle = params.migrateLocalData
      ? {
          snapshot: await this.loadVaultSnapshot(),
          yjsRows: await db.queryOnWriter<{ leaf_id: string; update_blob: Uint8Array; created_at: number }>(
            'SELECT leaf_id, update_blob, created_at FROM yjs_updates ORDER BY id ASC'
          ),
          prevBlobsDir: this.getBlobsDir()
        }
      : null;

    const hash = crypto.createHash('sha256').update(targetKey, 'utf8').digest('hex').slice(0, 16);
    const nextDbFile = `cure-vault-${hash}.db`;
    const nextBlobsSubdir = `blobs-${hash}`;

    await this.close();
    this.registry.activeDbFile = nextDbFile;
    this.registry.activeBlobsSubdir = nextBlobsSubdir;
    this.registry.targets[targetKey] = {
      dbFile: nextDbFile,
      blobsSubdir: nextBlobsSubdir,
      serverUrl: cleanServerUrl,
      vaultId: params.vaultId
    };
    this.writeRegistry();

    await this.open({ seedWelcome: false });
    await this.bindCurrentDbToTarget(targetKey, cleanServerUrl, params.vaultId, now);

    if (migrationBundle) {
      await this.importMigratedBundle(migrationBundle, targetKey);
    }

    const lastPulledSeq = await this.getSyncCursor(targetKey);
    const outboxCount = await this.countOutbox(targetKey);
    return { switchedDb: true, dbFile: nextDbFile, lastPulledSeq, outboxCount };
  }

  private async bindCurrentDbToTarget(
    targetKey: string,
    serverUrl: string,
    vaultId: string,
    now: number
  ): Promise<void> {
    const db = this.getDb();
    const cursorRows = await db.queryOnWriter<{ last_pulled_seq: number }>(
      'SELECT last_pulled_seq FROM sync_cursors WHERE target_key = ?',
      [targetKey]
    );
    const seq = cursorRows[0]?.last_pulled_seq ?? 0;
    await db.execute([
      {
        sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['bound_target_key', targetKey]
      },
      {
        sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['remote_vault_id', vaultId]
      },
      {
        sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['server_url', serverUrl]
      },
      {
        sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['sync_enabled', '1']
      },
      {
        sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['last_pulled_seq', String(seq)]
      },
      {
        sql: `INSERT INTO sync_cursors(target_key, server_url, vault_id, last_pulled_seq, updated_at)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(target_key) DO UPDATE SET
                server_url = excluded.server_url,
                vault_id = excluded.vault_id,
                updated_at = excluded.updated_at`,
        params: [targetKey, serverUrl, vaultId, seq, now]
      },
      {
        sql: `UPDATE sync_outbox SET target_key = ? WHERE target_key = ''`,
        params: [targetKey]
      }
    ]);
    this.boundTargetKey = targetKey;
  }

  private async importMigratedBundle(
    bundle: {
      snapshot: VaultSnapshot;
      yjsRows: Array<{ leaf_id: string; update_blob: Uint8Array; created_at: number }>;
      prevBlobsDir: string;
    },
    targetKey: string
  ): Promise<void> {
    const { snapshot, yjsRows, prevBlobsDir } = bundle;
    const entities: UpsertEntityPayload[] = [
      ...snapshot.desks.map((desk) => ({ desk })),
      ...snapshot.leaves.map((leaf) => ({ leaf })),
      ...snapshot.folios.map((folio) => ({ folio })),
      ...snapshot.placements.map((placement) => ({ placement })),
      ...snapshot.threads.map((thread) => ({ thread })),
      ...snapshot.sources.map((source) => ({ source })),
      ...snapshot.annotations.map((annotation) => ({ annotation })),
      ...snapshot.inkStrokes.map((inkStroke) => ({ inkStroke }))
    ];
    let tick = 1;
    const nextHlc = (): string =>
      `${String(Date.now()).padStart(13, '0')}:${(tick++).toString(16).padStart(4, '0')}:migrate`;
    const emitOps = (entityType: EntityType, entityId: string, record: Record<string, unknown>, seed?: Record<string, unknown>): FieldMutation[] =>
      Object.entries(record)
        .filter(([k]) => k !== 'id')
        .map(([field, value]) => ({
          clientOpId: crypto.randomUUID(),
          hlc: nextHlc(),
          entityType,
          entityId,
          field,
          value,
          seed
        }));

    const fieldOps: FieldMutation[] = [
      ...snapshot.desks.flatMap((d) => emitOps('desk', d.id, d as unknown as Record<string, unknown>)),
      ...snapshot.leaves.flatMap((l) => emitOps('leaf', l.id, l as unknown as Record<string, unknown>)),
      ...snapshot.folios.flatMap((f) =>
        emitOps('folio', f.id, f as unknown as Record<string, unknown>, { deskId: f.deskId })
      ),
      ...snapshot.placements.flatMap((p) =>
        emitOps('placement', p.id, p as unknown as Record<string, unknown>, {
          deskId: p.deskId,
          leafId: p.leafId
        })
      ),
      ...snapshot.threads.flatMap((t) =>
        emitOps('thread', t.id, t as unknown as Record<string, unknown>, {
          deskId: t.deskId,
          fromId: t.fromId,
          toId: t.toId
        })
      ),
      ...snapshot.sources.flatMap((s) => emitOps('source', s.id, s as unknown as Record<string, unknown>)),
      ...snapshot.annotations.flatMap((a) =>
        emitOps('annotation', a.id, a as unknown as Record<string, unknown>, { sourceId: a.sourceId })
      ),
      ...snapshot.inkStrokes.flatMap((k) =>
        emitOps('ink_stroke', k.id, k as unknown as Record<string, unknown>, { deskId: k.deskId })
      )
    ];

    const stmts: Array<{ sql: string; params: unknown[] }> = [
      ...buildEntityUpserts(entities),
      ...buildFieldOpStmts(fieldOps, targetKey)
    ];
    for (const yr of yjsRows) {
      const opId = crypto.randomUUID();
      stmts.push({
        sql: `INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)`,
        params: [yr.leaf_id, yr.update_blob, opId, yr.created_at]
      });
      stmts.push({
        sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, target_key, created_at)
              VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?, ?)`,
        params: [opId, nextHlc(), yr.leaf_id, yr.update_blob, targetKey, yr.created_at]
      });
    }

    const curBlobsDir = this.getBlobsDir();
    for (const b of snapshot.blobs) {
      const srcFile = resolveSafeChild(prevBlobsDir, b.blobId);
      const dstFile = resolveSafeChild(curBlobsDir, b.blobId);
      let localPresent = false;
      if (srcFile && dstFile && fs.existsSync(srcFile)) {
        if (!fs.existsSync(dstFile)) fs.copyFileSync(srcFile, dstFile);
        localPresent = true;
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
              VALUES (?, ?, ?, ?, 0, ?, ?)`,
        params: [b.blobId, b.mime, b.size, b.filename, localPresent ? 1 : 0, b.createdAt]
      });
    }
    if (stmts.length > 0) {
      await this.getDb().execute(stmts);
    }
  }

  async loadVaultSnapshot(): Promise<VaultSnapshot> {
    const db = this.getDb();
    const [
      metaRows,
      leafRows,
      deskRows,
      folioRows,
      placeRows,
      threadRows,
      blobRows,
      sourceRows,
      annotationRows,
      inkRows,
      yjsRows
    ] = await Promise.all([
      db.queryOnWriter<{ key: string; value: string }>('SELECT key, value FROM vault_meta'),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM leaves'),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM desks'),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM folios'),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM placements'),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM threads'),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM blobs'),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM sources'),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM annotations'),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM ink_strokes'),
      db.queryOnWriter<{ leaf_id: string; update_blob: Uint8Array }>(
        'SELECT leaf_id, update_blob FROM yjs_updates ORDER BY id ASC'
      )
    ]);

    const m = new Map(metaRows.map((r) => [r.key, r.value]));
    const boundKey = m.get('bound_target_key')?.trim() ?? '';
    let lastPulledSeq = Number.parseInt(m.get('last_pulled_seq') ?? '0', 10) || 0;
    if (boundKey) {
      const cRows = await db.queryOnWriter<{ last_pulled_seq: number }>(
        'SELECT last_pulled_seq FROM sync_cursors WHERE target_key = ?',
        [boundKey]
      );
      if (cRows[0]) lastPulledSeq = Number(cRows[0].last_pulled_seq);
    }

    const meta: VaultMeta = {
      vaultId: m.get('vault_id') ?? crypto.randomUUID(),
      deviceId: m.get('device_id') ?? crypto.randomUUID(),
      encryptionMode: m.get('encryption_mode') === 'e2ee' ? 'e2ee' : 'none',
      lastPulledSeq,
      schemaVersion: CURE_CONSTANTS.SCHEMA_VERSION,
      serverUrl: m.get('server_url') ?? null,
      syncEnabled: m.get('sync_enabled') === '1'
    };

    const safeParseJson = <T,>(raw: unknown, fallback: T): T => {
      if (typeof raw !== 'string' || !raw) return fallback;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    };

    const leaves: Leaf[] = leafRows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      plainText: String(r.plain_text),
      contentMd: String(r.content_md),
      tags: safeParseJson<string[]>(r.tags_json, []),
      status: (['inbox', 'note', 'draft', 'done'].includes(String(r.status))
        ? String(r.status)
        : 'note') as Leaf['status'],
      sourceId: r.source_id ? String(r.source_id) : null,
      sourcePage: r.source_page !== null && r.source_page !== undefined ? Number(r.source_page) : null,
      sourceAnnotationId: r.source_annotation_id ? String(r.source_annotation_id) : null,
      daybookDate: r.daybook_date ? String(r.daybook_date) : null,
      createdBy: r.created_by === 'ai' ? 'ai' : 'user',
      kind: r.kind === 'widget' ? 'widget' : 'note',
      widgetCode: String(r.widget_code ?? ''),
      widgetData: safeParseJson<Record<string, unknown>>(r.widget_data_json, {}),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
    }));

    const desks: Desk[] = deskRows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      flowMode: r.flow_mode === 'curated' ? 'curated' : 'spatial',
      parentDeskId: r.parent_desk_id ? String(r.parent_desk_id) : null,
      viewport: safeParseJson(r.viewport_json, { x: 80, y: 60, zoom: 0.9 }),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
    }));

    const folios: Folio[] = folioRows.map((r) => ({
      id: String(r.id),
      deskId: String(r.desk_id),
      parentFolioId: r.parent_folio_id ? String(r.parent_folio_id) : null,
      title: String(r.title),
      tint: String(r.tint) as Folio['tint'],
      x: Number(r.x),
      y: Number(r.y),
      width: Number(r.width),
      height: Number(r.height),
      isCollapsed: Number(r.is_collapsed) === 1,
      orderKey: String(r.order_key),
      zIndex: Number(r.z_index),
      deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
    }));

    const placements: Placement[] = placeRows.map((r) => ({
      id: String(r.id),
      deskId: String(r.desk_id),
      leafId: String(r.leaf_id),
      folioId: r.folio_id ? String(r.folio_id) : null,
      x: Number(r.x),
      y: Number(r.y),
      width: Number(r.width),
      height: Number(r.height),
      isAutoHeight: Number(r.is_auto_height) === 1,
      isFolded: Number(r.is_folded) === 1,
      tint: String(r.tint) as Placement['tint'],
      flowRole: String(r.flow_role) as Placement['flowRole'],
      orderKey: String(r.order_key),
      bridgeNote: String(r.bridge_note),
      headingShift: Number(r.heading_shift),
      zIndex: Number(r.z_index),
      deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
    }));

    const threads: Thread[] = threadRows.map((r) => ({
      id: String(r.id),
      deskId: String(r.desk_id),
      kind: r.kind === 'spine' ? 'spine' : 'reference',
      fromType: r.from_type === 'folio' ? 'folio' : 'placement',
      fromId: String(r.from_id),
      fromSide: String(r.from_side) as Thread['fromSide'],
      toType: r.to_type === 'folio' ? 'folio' : 'placement',
      toId: String(r.to_id),
      toSide: String(r.to_side) as Thread['toSide'],
      routeStyle: String(r.route_style) as Thread['routeStyle'],
      label: String(r.label),
      tint: String(r.tint) as Thread['tint'],
      controlPoints: safeParseJson(r.control_points_json, []),
      deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
    }));

    const activeBlobsDir = this.getBlobsDir();
    const blobs: BlobMeta[] = blobRows.map((r) => {
      const bid = String(r.blob_id);
      const fp = resolveSafeChild(activeBlobsDir, bid);
      const onDisk = Boolean(fp && fs.existsSync(fp));
      return {
        blobId: bid,
        mime: String(r.mime),
        size: Number(r.size),
        filename: String(r.filename),
        isUploaded: Number(r.is_uploaded) === 1,
        localPresent: onDisk && Number(r.local_present) === 1,
        createdAt: Number(r.created_at)
      };
    });

    const yjsGrouped = new Map<string, string[]>();
    for (const row of yjsRows) {
      const b64 = Buffer.from(row.update_blob).toString('base64');
      const list = yjsGrouped.get(row.leaf_id);
      if (list) list.push(b64);
      else yjsGrouped.set(row.leaf_id, [b64]);
    }
    const yjsStates: Record<string, string> = {};
    for (const [leafId, list] of yjsGrouped) {
      yjsStates[leafId] = JSON.stringify(list);
    }

    const sources: Source[] = sourceRows.map((r) => ({
      id: String(r.id),
      kind: r.kind === 'pdf' ? 'pdf' : 'web',
      title: String(r.title),
      url: r.url ? String(r.url) : null,
      blobId: r.blob_id ? String(r.blob_id) : null,
      contentMd: String(r.content_md ?? ''),
      contentHtml: String(r.content_html ?? ''),
      excerpt: String(r.excerpt ?? ''),
      pageCount: Number(r.page_count ?? 0),
      author: String(r.author ?? ''),
      siteName: String(r.site_name ?? ''),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
    }));

    const annotations: Annotation[] = annotationRows.map((r) => {
      const rot = Number(r.rotation ?? 0);
      return {
        id: String(r.id),
        sourceId: String(r.source_id),
        kind: (r.kind === 'pdf_area' || r.kind === 'web_text' ? r.kind : 'pdf_text') as Annotation['kind'],
        page: Number(r.page ?? 0),
        rotation: (rot === 90 || rot === 180 || rot === 270 ? rot : 0) as Annotation['rotation'],
        rects: safeParseJson<Annotation['rects']>(r.rects_json, []),
        quote: String(r.quote ?? ''),
        note: String(r.note ?? ''),
        color: (['amber', 'rose', 'moss', 'lake', 'plum'].includes(String(r.color))
          ? String(r.color)
          : 'amber') as Annotation['color'],
        anchorPrefix: String(r.anchor_prefix ?? ''),
        anchorSuffix: String(r.anchor_suffix ?? ''),
        sortKey: String(r.sort_key ?? '000000:00000:00000'),
        leafId: r.leaf_id ? String(r.leaf_id) : null,
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
        deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
      };
    });

    const inkStrokes: InkStroke[] = inkRows.map((r) => ({
      id: String(r.id),
      deskId: String(r.desk_id),
      points: safeParseJson<InkStroke['points']>(r.points_json, []),
      color: String(r.color),
      size: Number(r.size),
      opacity: Number(r.opacity ?? 0.92),
      createdAt: Number(r.created_at),
      deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
    }));

    return {
      meta,
      leaves,
      desks,
      folios,
      placements,
      threads,
      blobs,
      sources,
      annotations,
      inkStrokes,
      yjsStates
    };
  }

  async commitMutations(params: {
    entities?: UpsertEntityPayload[];
    fieldOps?: FieldMutation[];
  }): Promise<void> {
    const stmts = [
      ...buildEntityUpserts(params.entities ?? []),
      ...buildFieldOpStmts(params.fieldOps ?? [], this.boundTargetKey)
    ];
    if (stmts.length > 0) {
      await this.getDb().execute(stmts);
    }
  }

  async saveYjsUpdate(params: {
    leafId: string;
    clientOpId: string;
    hlc: string;
    updateBase64: string;
    title: string;
    plainText: string;
    contentMd: string;
    updatedAt: number;
  }): Promise<void> {
    const buf = Buffer.from(params.updateBase64, 'base64');
    await this.getDb().execute([
      {
        sql: `UPDATE leaves SET title = ?, plain_text = ?, content_md = ?, updated_at = ? WHERE id = ?`,
        params: [params.title, params.plainText, params.contentMd, params.updatedAt, params.leafId]
      },
      {
        sql: `INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at)
              VALUES (?, ?, ?, ?)`,
        params: [params.leafId, buf, params.clientOpId, params.updatedAt]
      },
      {
        sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, target_key, created_at)
              VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?, ?)`,
        params: [params.clientOpId, params.hlc, params.leafId, buf, this.boundTargetKey, params.updatedAt]
      },
      { sql: 'DELETE FROM search_fts WHERE leaf_id = ?', params: [params.leafId] },
      {
        sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
        params: [params.leafId, tokenizeForFts(params.title), tokenizeForFts(params.plainText)]
      }
    ]);
  }

  async updateVaultMeta(
    patch: Partial<Pick<VaultMeta, 'serverUrl' | 'syncEnabled' | 'lastPulledSeq'>>
  ): Promise<void> {
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    if (patch.serverUrl !== undefined) {
      if (patch.serverUrl === null) {
        stmts.push({ sql: 'DELETE FROM vault_meta WHERE key = ?', params: ['server_url'] });
      } else {
        stmts.push({
          sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)',
          params: ['server_url', patch.serverUrl]
        });
      }
    }
    if (patch.syncEnabled !== undefined) {
      stmts.push({
        sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['sync_enabled', patch.syncEnabled ? '1' : '0']
      });
    }
    if (patch.lastPulledSeq !== undefined) {
      stmts.push({
        sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['last_pulled_seq', String(patch.lastPulledSeq)]
      });
      if (this.boundTargetKey) {
        stmts.push({
          sql: 'UPDATE sync_cursors SET last_pulled_seq = ?, updated_at = ? WHERE target_key = ?',
          params: [patch.lastPulledSeq, Date.now(), this.boundTargetKey]
        });
      }
    }
    if (stmts.length > 0) {
      await this.getDb().execute(stmts);
    }
  }

  async getSyncCursor(targetKey: string): Promise<number> {
    const tk = targetKey.trim();
    if (!tk) return 0;
    const rows = await this.getDb().queryOnWriter<{ last_pulled_seq: number }>(
      'SELECT last_pulled_seq FROM sync_cursors WHERE target_key = ?',
      [tk]
    );
    return Number(rows[0]?.last_pulled_seq ?? 0);
  }

  async setSyncCursor(params: {
    targetKey: string;
    serverUrl: string;
    vaultId: string;
    seq: number;
  }): Promise<void> {
    const tk = params.targetKey.trim();
    if (!tk) return;
    const seq = Math.max(0, Math.floor(params.seq));
    const stmts: Array<{ sql: string; params: unknown[] }> = [
      {
        sql: `INSERT INTO sync_cursors(target_key, server_url, vault_id, last_pulled_seq, updated_at)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(target_key) DO UPDATE SET
                server_url = excluded.server_url,
                vault_id = excluded.vault_id,
                last_pulled_seq = excluded.last_pulled_seq,
                updated_at = excluded.updated_at`,
        params: [tk, normalizeServerOrigin(params.serverUrl), params.vaultId, seq, Date.now()]
      }
    ];
    if (this.boundTargetKey === tk) {
      stmts.push({
        sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)',
        params: ['last_pulled_seq', String(seq)]
      });
    }
    await this.getDb().execute(stmts);
  }

  async countOutbox(targetKey?: string): Promise<number> {
    if (targetKey !== undefined) {
      const tk = targetKey.trim();
      if (!tk) return 0;
      const rows = await this.getDb().queryOnWriter<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM sync_outbox WHERE target_key = ?',
        [tk]
      );
      return Number(rows[0]?.cnt ?? 0);
    }
    const tk = this.boundTargetKey;
    const rows = await this.getDb().query<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM sync_outbox WHERE target_key = ?',
      [tk]
    );
    return Number(rows[0]?.cnt ?? 0);
  }

  async peekOutbox(limit = 50, targetKey?: string): Promise<SyncOpEnvelope[]> {
    const tk = (targetKey ?? this.boundTargetKey).trim();
    if (!tk) return [];
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = await this.getDb().queryOnWriter<{
      client_op_id: string;
      hlc: string;
      entity_type: EntityType;
      entity_id: string;
      kind: 'field' | 'yjs_update' | 'yjs_snapshot';
      encryption_mode: 'none' | 'e2ee';
      key_id: string | null;
      nonce: string | null;
      payload: Uint8Array;
    }>(
      `SELECT client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, key_id, nonce, payload
         FROM sync_outbox
        WHERE target_key = ?
        ORDER BY id ASC
        LIMIT ?`,
      [tk, safeLimit]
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

  async removeOutbox(clientOpIds: string[], targetKey?: string): Promise<void> {
    if (clientOpIds.length === 0) return;
    const tk = (targetKey ?? this.boundTargetKey).trim();
    if (!tk) return;
    await this.getDb().execute(
      clientOpIds.map((id) => ({
        sql: 'DELETE FROM sync_outbox WHERE client_op_id = ? AND target_key = ?',
        params: [id, tk]
      }))
    );
  }

  /**
   * Apply paginated remote operations with durable SQLite staging (`staged_placement_fields`)
   * for entities whose required identifiers (`deskId`, `leafId`, etc.) split across 400-op
   * page boundaries or app restarts. Never writes `field_clocks` until the row is materialized.
   */
  async applyRemoteOps(
    ops: Array<
      Pick<SequencedOp, 'clientOpId' | 'hlc' | 'entityType' | 'entityId' | 'kind' | 'payload'>
    >
  ): Promise<{ applied: number }> {
    const db = this.getDb();
    const [clockRows, stagedRows] = await Promise.all([
      db.queryOnWriter<{
        entity_type: string;
        entity_id: string;
        field: string;
        hlc: string;
      }>('SELECT entity_type, entity_id, field, hlc FROM field_clocks'),
      db.queryOnWriter<{
        entity_type: string;
        entity_id: string;
        field: string;
        value_json: string;
        hlc: string;
      }>('SELECT entity_type, entity_id, field, value_json, hlc FROM staged_placement_fields')
    ]);

    const clocks = new Map(
      clockRows.map((r) => [`${r.entity_type}:${r.entity_id}:${r.field}`, r.hlc])
    );

    const stagedByEntity = new Map<string, Map<string, { value: unknown; hlc: string }>>();
    for (const r of stagedRows) {
      const ek = `${r.entity_type}:${r.entity_id}`;
      let map = stagedByEntity.get(ek);
      if (!map) {
        map = new Map();
        stagedByEntity.set(ek, map);
      }
      try {
        map.set(r.field, { value: JSON.parse(r.value_json), hlc: r.hlc });
      } catch {
        // ignore corrupted staged value
      }
    }

    // Check which touched staged-skeleton entities already exist in their SQLite table
    const touchedIdsByType = new Map<string, Set<string>>();
    for (const op of ops) {
      if (op.kind === 'field' && STAGED_REQUIRED_FIELDS[op.entityType]) {
        let s = touchedIdsByType.get(op.entityType);
        if (!s) {
          s = new Set();
          touchedIdsByType.set(op.entityType, s);
        }
        s.add(op.entityId);
      }
    }

    const existingEntities = new Set<string>();
    for (const [entityType, ids] of touchedIdsByType) {
      const spec = FIELD_COLUMN_MAP[entityType];
      if (!spec || ids.size === 0) continue;
      const idArr = [...ids];
      const placeholders = idArr.map(() => '?').join(',');
      const rows = await db.queryOnWriter<{ id: string }>(
        `SELECT id FROM ${spec.table} WHERE id IN (${placeholders})`,
        idArr
      );
      for (const r of rows) existingEntities.add(`${entityType}:${r.id}`);
    }

    const pendingByEntity = new Map<
      string,
      { type: string; id: string; fields: Map<string, { value: unknown; hlc: string }> }
    >();
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const now = Date.now();
    let applied = 0;

    const considerFieldDelta = (
      entityType: string,
      entityId: string,
      field: string,
      value: unknown,
      hlc: string,
      isSeedFallback = false
    ): boolean => {
      if (!FIELD_COLUMN_MAP[entityType]) return false;
      const ek = `${entityType}:${entityId}`;
      const requiresStaging = Boolean(STAGED_REQUIRED_FIELDS[entityType]);
      const rowExists = !requiresStaging || existingEntities.has(ek);
      const ck = `${entityType}:${entityId}:${field}`;

      const prevMaterializedHlc = rowExists ? clocks.get(ck) : undefined;
      const prevStagedHlc = stagedByEntity.get(ek)?.get(field)?.hlc;
      const prevPendingHlc = pendingByEntity.get(ek)?.fields.get(field)?.hlc;

      if (isSeedFallback && (prevMaterializedHlc || prevStagedHlc || prevPendingHlc)) {
        return false;
      }

      const bestPrev = [prevMaterializedHlc, prevStagedHlc, prevPendingHlc]
        .filter((x): x is string => Boolean(x))
        .sort()
        .pop();
      if (bestPrev && bestPrev >= hlc) return false;

      if (rowExists) clocks.set(ck, hlc);
      let bucket = pendingByEntity.get(ek);
      if (!bucket) {
        bucket = { type: entityType, id: entityId, fields: new Map() };
        pendingByEntity.set(ek, bucket);
      }
      bucket.fields.set(field, { value, hlc });
      return true;
    };

    for (const op of ops) {
      if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') {
        const buf = Buffer.from(op.payload, 'base64');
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
            seed?: Record<string, unknown>;
          };
          if (!delta.field) continue;
          let acceptedAny = false;
          if (delta.seed && typeof delta.seed === 'object') {
            for (const [sf, sv] of Object.entries(delta.seed)) {
              if (considerFieldDelta(op.entityType, op.entityId, sf, sv, op.hlc, true)) {
                acceptedAny = true;
              }
            }
          }
          if (considerFieldDelta(op.entityType, op.entityId, delta.field, delta.value, op.hlc, false)) {
            acceptedAny = true;
          }
          if (acceptedAny) applied += 1;
        } catch {
          // skip malformed envelope
        }
      }
    }

    for (const [ek, bucket] of pendingByEntity) {
      const spec = FIELD_COLUMN_MAP[bucket.type];
      if (!spec) continue;
      const requiresStaging = Boolean(STAGED_REQUIRED_FIELDS[bucket.type]);
      const rowExists = !requiresStaging || existingEntities.has(ek);

      if (rowExists) {
        stmts.push(...buildSkeletonInsertStmts(bucket.type, bucket.id, bucket.fields, now));
        for (const [field, entry] of bucket.fields) {
          const colSpec = spec.cols[field];
          if (!colSpec) continue;
          stmts.push({
            sql: `UPDATE ${spec.table} SET ${colSpec.col} = ? WHERE id = ?`,
            params: [encodeColumnValue(colSpec, entry.value), bucket.id]
          });
          stmts.push({
            sql: `INSERT OR REPLACE INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)`,
            params: [bucket.type, bucket.id, field, entry.hlc]
          });
        }
        if (stagedByEntity.has(ek)) {
          stmts.push({
            sql: `DELETE FROM staged_placement_fields WHERE entity_type = ? AND entity_id = ?`,
            params: [bucket.type, bucket.id]
          });
        }
        continue;
      }

      // Entity row does not exist yet -> merge previously staged fields with new batch fields
      const merged = new Map<string, { value: unknown; hlc: string }>();
      const prevStaged = stagedByEntity.get(ek);
      if (prevStaged) {
        for (const [f, entry] of prevStaged) merged.set(f, entry);
      }
      for (const [f, entry] of bucket.fields) {
        const cur = merged.get(f);
        if (!cur || entry.hlc > cur.hlc) merged.set(f, entry);
      }

      if (hasRequiredSkeletonFields(bucket.type, merged)) {
        stmts.push(...buildSkeletonInsertStmts(bucket.type, bucket.id, merged, now));
        for (const [field, entry] of merged) {
          const colSpec = spec.cols[field];
          if (!colSpec) continue;
          stmts.push({
            sql: `UPDATE ${spec.table} SET ${colSpec.col} = ? WHERE id = ?`,
            params: [encodeColumnValue(colSpec, entry.value), bucket.id]
          });
          stmts.push({
            sql: `INSERT OR REPLACE INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)`,
            params: [bucket.type, bucket.id, field, entry.hlc]
          });
        }
        stmts.push({
          sql: `DELETE FROM staged_placement_fields WHERE entity_type = ? AND entity_id = ?`,
          params: [bucket.type, bucket.id]
        });
      } else {
        // Persist partial fields into SQLite staging table until remaining required identifiers arrive
        for (const [field, entry] of bucket.fields) {
          if (!spec.cols[field]) continue;
          stmts.push({
            sql: `INSERT INTO staged_placement_fields(entity_type, entity_id, field, value_json, hlc, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET
                    value_json = CASE WHEN excluded.hlc > staged_placement_fields.hlc THEN excluded.value_json ELSE staged_placement_fields.value_json END,
                    hlc = CASE WHEN excluded.hlc > staged_placement_fields.hlc THEN excluded.hlc ELSE staged_placement_fields.hlc END,
                    updated_at = excluded.updated_at`,
            params: [bucket.type, bucket.id, field, JSON.stringify(entry.value ?? null), entry.hlc, now]
          });
        }
      }
    }

    if (stmts.length > 0) await db.execute(stmts);

    const updatedLeafIds = [...pendingByEntity.values()]
      .filter((b) => b.type === 'leaf')
      .map((b) => b.id);
    if (updatedLeafIds.length > 0) {
      const ftsStmts: Array<{ sql: string; params: unknown[] }> = [];
      for (const lid of updatedLeafIds) {
        const rows = await db.queryOnWriter<{
          title: string;
          plain_text: string;
          deleted_at_hlc: string | null;
        }>('SELECT title, plain_text, deleted_at_hlc FROM leaves WHERE id = ?', [lid]);
        ftsStmts.push({ sql: 'DELETE FROM search_fts WHERE leaf_id = ?', params: [lid] });
        const row = rows[0];
        if (row && row.deleted_at_hlc === null) {
          ftsStmts.push({
            sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
            params: [lid, tokenizeForFts(row.title), tokenizeForFts(row.plain_text)]
          });
        }
      }
      await db.execute(ftsStmts);
    }

    return { applied };
  }

  /**
   * Rebuild any placements/entities that have complete staged fields in `staged_placement_fields`,
   * and detect/clear legacy orphaned `field_clocks` (left by pre-fix clients that dropped
   * cross-page placements while advancing clocks & cursor) so the next sync re-pulls cleanly.
   */
  async repairPlacements(): Promise<{
    rebuiltFromStaged: number;
    clearedOrphanClocks: number;
    resetCursors: boolean;
  }> {
    const db = this.getDb();
    const now = Date.now();
    const stagedRows = await db.queryOnWriter<{
      entity_type: string;
      entity_id: string;
      field: string;
      value_json: string;
      hlc: string;
    }>('SELECT entity_type, entity_id, field, value_json, hlc FROM staged_placement_fields');

    const grouped = new Map<
      string,
      { type: string; id: string; fields: Map<string, { value: unknown; hlc: string }> }
    >();
    for (const r of stagedRows) {
      const ek = `${r.entity_type}:${r.entity_id}`;
      let bucket = grouped.get(ek);
      if (!bucket) {
        bucket = { type: r.entity_type, id: r.entity_id, fields: new Map() };
        grouped.set(ek, bucket);
      }
      try {
        bucket.fields.set(r.field, { value: JSON.parse(r.value_json), hlc: r.hlc });
      } catch {
        // skip invalid json
      }
    }

    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    let rebuiltFromStaged = 0;

    for (const bucket of grouped.values()) {
      const spec = FIELD_COLUMN_MAP[bucket.type];
      if (!spec || !hasRequiredSkeletonFields(bucket.type, bucket.fields)) continue;
      stmts.push(...buildSkeletonInsertStmts(bucket.type, bucket.id, bucket.fields, now));
      for (const [field, entry] of bucket.fields) {
        const colSpec = spec.cols[field];
        if (!colSpec) continue;
        stmts.push({
          sql: `UPDATE ${spec.table} SET ${colSpec.col} = ? WHERE id = ?`,
          params: [encodeColumnValue(colSpec, entry.value), bucket.id]
        });
        stmts.push({
          sql: `INSERT OR REPLACE INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)`,
          params: [bucket.type, bucket.id, field, entry.hlc]
        });
      }
      stmts.push({
        sql: 'DELETE FROM staged_placement_fields WHERE entity_type = ? AND entity_id = ?',
        params: [bucket.type, bucket.id]
      });
      rebuiltFromStaged += 1;
    }

    if (stmts.length > 0) {
      await db.execute(stmts);
    }

    // Check for legacy orphaned field_clocks where the target entity row was never inserted
    let clearedOrphanClocks = 0;
    const orphanStmts: Array<{ sql: string; params: unknown[] }> = [];
    for (const entityType of Object.keys(STAGED_REQUIRED_FIELDS)) {
      const spec = FIELD_COLUMN_MAP[entityType]!;
      const orphans = await db.queryOnWriter<{ entity_id: string }>(
        `SELECT DISTINCT fc.entity_id AS entity_id
           FROM field_clocks fc
           LEFT JOIN ${spec.table} t ON t.id = fc.entity_id
          WHERE fc.entity_type = ? AND t.id IS NULL`,
        [entityType]
      );
      for (const o of orphans) {
        orphanStmts.push({
          sql: 'DELETE FROM field_clocks WHERE entity_type = ? AND entity_id = ?',
          params: [entityType, o.entity_id]
        });
        clearedOrphanClocks += 1;
      }
    }

    let resetCursors = false;
    if (clearedOrphanClocks > 0) {
      orphanStmts.push({
        sql: 'UPDATE sync_cursors SET last_pulled_seq = 0, updated_at = ?',
        params: [now]
      });
      orphanStmts.push({
        sql: `INSERT OR REPLACE INTO vault_meta(key, value) VALUES ('last_pulled_seq', '0')`,
        params: []
      });
      await db.execute(orphanStmts);
      resetCursors = true;
    }

    return { rebuiltFromStaged, clearedOrphanClocks, resetCursors };
  }

  async searchLeaves(query: string, limit = 30): Promise<SearchHit[]> {
    const match = buildFtsMatchQuery(query);
    if (!match) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = await this.getDb().query<{
      leaf_id: string;
      title: string;
      snip: string;
      rank: number;
    }>(
      `SELECT l.id AS leaf_id, l.title AS title,
              replace(snippet(search_fts, 2, '[[', ']]', '…', 24), 'ㅤ', '') AS snip,
              bm25(search_fts, 6.0, 1.0) AS rank
         FROM search_fts
         JOIN leaves l ON l.id = search_fts.leaf_id
        WHERE search_fts MATCH ? AND l.deleted_at_hlc IS NULL
        ORDER BY rank ASC
        LIMIT ?`,
      [match, safeLimit]
    );
    return rows.map((r) => ({
      leafId: r.leaf_id,
      title: r.title,
      snippet: restoreFtsText(r.snip ?? ''),
      rank: Number(r.rank)
    }));
  }

  hasLocalBlob(blobId: string): boolean {
    const fp = resolveSafeChild(this.getBlobsDir(), blobId);
    return Boolean(fp && fs.existsSync(fp));
  }

  async storeBlobBuffer(filename: string, mime: string, buf: Buffer): Promise<BlobMeta> {
    const blobsDir = this.getBlobsDir();
    fs.mkdirSync(blobsDir, { recursive: true });
    const blobId = crypto.createHash('sha256').update(buf).digest('hex');
    const dest = path.join(blobsDir, blobId);
    if (!fs.existsSync(dest)) {
      fs.writeFileSync(dest, buf);
    }
    const meta: BlobMeta = {
      blobId,
      mime: mime || 'application/octet-stream',
      size: buf.byteLength,
      filename: path.basename(filename) || 'attachment',
      isUploaded: false,
      localPresent: true,
      createdAt: Date.now()
    };
    await this.getDb().run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, ?, ?, ?, 0, 1, ?)
       ON CONFLICT(blob_id) DO UPDATE SET local_present = 1, filename = excluded.filename, size = excluded.size`,
      [meta.blobId, meta.mime, meta.size, meta.filename, meta.createdAt]
    );
    return meta;
  }

  async importPdfFromPath(srcPath: string): Promise<BlobMeta> {
    const stat = fs.statSync(srcPath);
    if (stat.size > 512 * 1024 * 1024) {
      throw new Error('单个 PDF 体积超过 512 MiB 上限');
    }
    const blobsDir = this.getBlobsDir();
    fs.mkdirSync(blobsDir, { recursive: true });
    const hash = crypto.createHash('sha256');
    const tmpDest = path.join(blobsDir, `tmp-${crypto.randomUUID()}`);
    await new Promise<void>((resolve, reject) => {
      const rs = fs.createReadStream(srcPath);
      const ws = fs.createWriteStream(tmpDest);
      rs.on('data', (chunk) => hash.update(chunk));
      rs.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', () => resolve());
      rs.pipe(ws);
    }).catch((err) => {
      fs.rmSync(tmpDest, { force: true });
      throw err;
    });
    const blobId = hash.digest('hex');
    const finalDest = path.join(blobsDir, blobId);
    if (fs.existsSync(finalDest)) {
      fs.rmSync(tmpDest, { force: true });
    } else {
      fs.renameSync(tmpDest, finalDest);
    }
    const meta: BlobMeta = {
      blobId,
      mime: 'application/pdf',
      size: stat.size,
      filename: path.basename(srcPath),
      isUploaded: false,
      localPresent: true,
      createdAt: Date.now()
    };
    await this.getDb().run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, ?, ?, ?, 0, 1, ?)
       ON CONFLICT(blob_id) DO UPDATE SET local_present = 1, filename = excluded.filename, size = excluded.size`,
      [meta.blobId, meta.mime, meta.size, meta.filename, meta.createdAt]
    );
    return meta;
  }

  private async queryReferencedAttachments(): Promise<
    Array<{
      blob_id: string;
      title: string;
      mime: string | null;
      size: number | null;
      filename: string | null;
      is_uploaded: number | null;
      local_present: number | null;
    }>
  > {
    return this.getDb().queryOnWriter(
      `SELECT s.blob_id AS blob_id,
              MAX(s.title) AS title,
              b.mime AS mime,
              b.size AS size,
              b.filename AS filename,
              b.is_uploaded AS is_uploaded,
              b.local_present AS local_present
         FROM sources s
         LEFT JOIN blobs b ON b.blob_id = s.blob_id
        WHERE s.deleted_at_hlc IS NULL AND s.blob_id IS NOT NULL AND s.blob_id != ''
        GROUP BY s.blob_id`
    );
  }

  async listPendingBlobUploads(): Promise<AttachmentRef[]> {
    const rows = await this.queryReferencedAttachments();
    const blobsDir = this.getBlobsDir();
    const pending: AttachmentRef[] = [];
    for (const r of rows) {
      const fp = resolveSafeChild(blobsDir, r.blob_id);
      if (!fp || !fs.existsSync(fp)) continue;
      if (Number(r.is_uploaded ?? 0) === 1) continue;
      const stat = fs.statSync(fp);
      pending.push({
        blobId: r.blob_id,
        mime: r.mime || 'application/pdf',
        filename: r.filename || `${r.title || 'attachment'}.pdf`,
        size: Number(r.size ?? stat.size)
      });
    }
    return pending;
  }

  async listMissingBlobDownloads(): Promise<AttachmentRef[]> {
    const rows = await this.queryReferencedAttachments();
    const blobsDir = this.getBlobsDir();
    const missing: AttachmentRef[] = [];
    for (const r of rows) {
      const fp = resolveSafeChild(blobsDir, r.blob_id);
      if (fp && fs.existsSync(fp)) continue;
      if (Number(r.local_present ?? 0) === 1) {
        await this.getDb().run('UPDATE blobs SET local_present = 0 WHERE blob_id = ?', [r.blob_id]);
      }
      missing.push({
        blobId: r.blob_id,
        mime: r.mime || 'application/pdf',
        filename: r.filename || `${r.title || 'attachment'}.pdf`,
        size: Number(r.size ?? 0)
      });
    }
    return missing;
  }

  async uploadBlobToServer(params: {
    serverUrl: string;
    vaultId: string;
    blobId: string;
    mime: string;
    accessToken: string;
  }): Promise<{ ok: boolean; status: number; error?: string }> {
    const blobId = params.blobId.trim().toLowerCase();
    const filePath = resolveSafeChild(this.getBlobsDir(), blobId);
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, status: 404, error: `本地附件缺失 (${blobId.slice(0, 12)}…)` };
    }

    const actualSha256 = await hashFileSha256(filePath);
    if (actualSha256 !== blobId) {
      return {
        ok: false,
        status: 422,
        error: `本地附件 SHA-256 校验不一致（期望 ${blobId.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`
      };
    }

    const base = normalizeServerOrigin(params.serverUrl);
    const endpoint = `${base}/v1/vaults/${encodeURIComponent(params.vaultId)}/blobs/${encodeURIComponent(blobId)}`;

    const headRes = await this.fetchImpl(endpoint, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${params.accessToken}` }
    });
    if (headRes.status === 401) {
      return { ok: false, status: 401, error: 'unauthorized' };
    }
    if (headRes.status === 200) {
      await this.getDb().run(
        'UPDATE blobs SET is_uploaded = 1, local_present = 1 WHERE blob_id = ?',
        [blobId]
      );
      return { ok: true, status: 200 };
    }

    const stat = fs.statSync(filePath);
    const useStream = stat.size > 32 * 1024 * 1024;
    const body = useStream
      ? (Readable.toWeb(fs.createReadStream(filePath)) as unknown as BodyInit)
      : new Uint8Array(fs.readFileSync(filePath));
    const reqInit: RequestInit & { duplex?: 'half' } = {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/octet-stream',
        'X-Cure-Mime': params.mime || 'application/octet-stream',
        'X-Cure-Sha256': blobId
      },
      body,
      ...(useStream ? { duplex: 'half' } : {})
    };
    const putRes = await this.fetchImpl(endpoint, reqInit);
    if (!putRes.ok) {
      return {
        ok: false,
        status: putRes.status,
        error: `附件上传失败 (HTTP ${putRes.status})`
      };
    }

    await this.getDb().run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, ?, ?, ?, 1, 1, ?)
       ON CONFLICT(blob_id) DO UPDATE SET is_uploaded = 1, local_present = 1`,
      [blobId, params.mime || 'application/octet-stream', stat.size, blobId, Date.now()]
    );
    return { ok: true, status: 200 };
  }

  async downloadBlobFromServer(params: {
    serverUrl: string;
    vaultId: string;
    blobId: string;
    mime: string;
    filename: string;
    accessToken: string;
  }): Promise<{ ok: boolean; status: number; error?: string }> {
    const blobId = params.blobId.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(blobId)) {
      return { ok: false, status: 400, error: '无效的附件 SHA-256 标识' };
    }
    const blobsDir = this.getBlobsDir();
    fs.mkdirSync(blobsDir, { recursive: true });
    const finalDest = resolveSafeChild(blobsDir, blobId);
    if (!finalDest) {
      return { ok: false, status: 400, error: '无效的附件路径' };
    }
    if (fs.existsSync(finalDest)) {
      const existingSha = await hashFileSha256(finalDest);
      if (existingSha === blobId) {
        const st = fs.statSync(finalDest);
        await this.getDb().run(
          `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
           VALUES (?, ?, ?, ?, 1, 1, ?)
           ON CONFLICT(blob_id) DO UPDATE SET is_uploaded = 1, local_present = 1, size = excluded.size`,
          [blobId, params.mime || 'application/pdf', st.size, params.filename || blobId, Date.now()]
        );
        return { ok: true, status: 200 };
      }
      fs.rmSync(finalDest, { force: true });
    }

    const base = normalizeServerOrigin(params.serverUrl);
    const endpoint = `${base}/v1/vaults/${encodeURIComponent(params.vaultId)}/blobs/${encodeURIComponent(blobId)}`;
    const res = await this.fetchImpl(endpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${params.accessToken}` }
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error:
          res.status === 404
            ? `远端尚未上传此附件 (${blobId.slice(0, 12)}…)`
            : `附件下载失败 (HTTP ${res.status})`
      };
    }

    const tmpDest = path.join(blobsDir, `tmp-${crypto.randomUUID()}`);
    const hash = crypto.createHash('sha256');
    let byteSize = 0;

    try {
      if (res.body) {
        const ws = fs.createWriteStream(tmpDest, { flags: 'wx' });
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            byteSize += value.byteLength;
            hash.update(value);
            if (!ws.write(value)) {
              await new Promise<void>((r) => ws.once('drain', r));
            }
          }
        }
        await new Promise<void>((resolve, reject) => {
          ws.on('error', reject);
          ws.end(() => resolve());
        });
      } else {
        const ab = await res.arrayBuffer();
        const buf = Buffer.from(ab);
        byteSize = buf.byteLength;
        hash.update(buf);
        fs.writeFileSync(tmpDest, buf);
      }

      const actualSha256 = hash.digest('hex');
      if (actualSha256 !== blobId) {
        fs.rmSync(tmpDest, { force: true });
        return {
          ok: false,
          status: 422,
          error: `附件 SHA-256 摘要校验失败（期望 ${blobId.slice(0, 12)}…，实际 ${actualSha256.slice(0, 12)}…）`
        };
      }

      if (fs.existsSync(finalDest)) {
        fs.rmSync(tmpDest, { force: true });
      } else {
        fs.renameSync(tmpDest, finalDest);
      }
    } catch (err) {
      fs.rmSync(tmpDest, { force: true });
      return {
        ok: false,
        status: 500,
        error: err instanceof Error ? err.message : '附件写入失败'
      };
    }

    await this.getDb().run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, ?, ?, ?, 1, 1, ?)
       ON CONFLICT(blob_id) DO UPDATE SET
         is_uploaded = 1,
         local_present = 1,
         size = excluded.size,
         mime = excluded.mime,
         filename = excluded.filename`,
      [
        blobId,
        params.mime || 'application/pdf',
        byteSize,
        path.basename(params.filename || blobId) || 'attachment',
        Date.now()
      ]
    );
    return { ok: true, status: 200 };
  }
}

/**
 * Pure SQLite WAL persistence & row-mapping repository for Cure Desktop (`SqlitePool`).
 * Free of Electron runtime imports so snapshot loading, JSON fault-tolerance (`safeParseJsonRow`),
 * and mutation statement builders can be tested directly against temporary SQLite databases.
 */

import crypto from 'node:crypto';
import {
  CURE_CONSTANTS,
  SourceKindSchema,
  markdownToPlainText,
  tokenizeForFts,
  type Annotation,
  type BlobMeta,
  type Desk,
  type Folio,
  type InkStroke,
  type Leaf,
  type Placement,
  type Source,
  type SourceKind,
  type Thread,
  type VaultMeta,
  type VaultSnapshot
} from '@cure/core';
import type {
  DeskBundleSlice,
  FieldMutation,
  UpsertEntityPayload,
  VaultCoreSnapshot
} from '../shared/ipc';
import type { SqlitePool } from './db/pool';

export function normalizeLeafKind(raw: unknown): Leaf['kind'] {
  return raw === 'widget' || raw === 'asset' ? raw : 'note';
}

export function normalizeSourceKind(raw: unknown): SourceKind {
  const parsed = SourceKindSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'web';
}

export function safeParseJsonRow<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapLeafRow(r: Record<string, unknown>): Leaf {
  return {
    id: String(r.id),
    title: String(r.title),
    plainText: String(r.plain_text),
    contentMd: String(r.content_md),
    tags: safeParseJsonRow<string[]>(r.tags_json, []),
    status: (['inbox', 'note', 'draft', 'done'].includes(String(r.status))
      ? String(r.status)
      : 'note') as Leaf['status'],
    sourceId: r.source_id ? String(r.source_id) : null,
    sourcePage: r.source_page !== null && r.source_page !== undefined ? Number(r.source_page) : null,
    sourceAnnotationId: r.source_annotation_id ? String(r.source_annotation_id) : null,
    daybookDate: r.daybook_date ? String(r.daybook_date) : null,
    createdBy: r.created_by === 'ai' ? 'ai' : 'user',
    kind: normalizeLeafKind(r.kind),
    widgetCode: String(r.widget_code ?? ''),
    widgetData: safeParseJsonRow<Record<string, unknown>>(r.widget_data_json, {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  };
}

export function groupYjsRows(
  yjsRows: Array<{ leaf_id: string; update_blob: Uint8Array }>,
  snapRows: Array<{ leaf_id: string; snapshot_blob: Uint8Array }> = []
): Record<string, string> {
  const grouped = new Map<string, string[]>();
  for (const s of snapRows) {
    if (!s.snapshot_blob || s.snapshot_blob.byteLength === 0) continue;
    grouped.set(s.leaf_id, [Buffer.from(s.snapshot_blob).toString('base64')]);
  }
  for (const row of yjsRows) {
    if (!row.update_blob || row.update_blob.byteLength === 0) continue;
    const b64 = Buffer.from(row.update_blob).toString('base64');
    const list = grouped.get(row.leaf_id);
    if (list) list.push(b64);
    else grouped.set(row.leaf_id, [b64]);
  }
  const out: Record<string, string> = {};
  for (const [leafId, list] of grouped) out[leafId] = JSON.stringify(list);
  return out;
}

function mapVaultMeta(metaRows: Array<{ key: string; value: string }>): VaultMeta {
  const m = new Map(metaRows.map((r) => [r.key, r.value]));
  return {
    vaultId: m.get('vault_id') ?? crypto.randomUUID(),
    deviceId: m.get('device_id') ?? crypto.randomUUID(),
    encryptionMode: m.get('encryption_mode') === 'e2ee' ? 'e2ee' : 'none',
    lastPulledSeq: Number.parseInt(m.get('last_pulled_seq') ?? '0', 10) || 0,
    schemaVersion: CURE_CONSTANTS.SCHEMA_VERSION,
    serverUrl: m.get('server_url') ?? null,
    syncEnabled: m.get('sync_enabled') === '1'
  };
}

function mapBlobRow(r: Record<string, unknown>): BlobMeta {
  return {
    blobId: String(r.blob_id),
    mime: String(r.mime),
    size: Number(r.size),
    filename: String(r.filename),
    isUploaded: Number(r.is_uploaded) === 1,
    localPresent: Number(r.local_present) === 1,
    createdAt: Number(r.created_at)
  };
}

function mapSourceRow(r: Record<string, unknown>, forceLiveOnly = false): Source {
  return {
    id: String(r.id),
    kind: normalizeSourceKind(r.kind),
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
    deletedAtHlc: forceLiveOnly ? null : r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  };
}

function mapAnnotationRow(r: Record<string, unknown>, forceLiveOnly = false): Annotation {
  const rot = Number(r.rotation ?? 0);
  return {
    id: String(r.id),
    sourceId: String(r.source_id),
    kind: (r.kind === 'pdf_area' || r.kind === 'web_text' ? r.kind : 'pdf_text') as Annotation['kind'],
    page: Number(r.page ?? 0),
    rotation: (rot === 90 || rot === 180 || rot === 270 ? rot : 0) as Annotation['rotation'],
    rects: safeParseJsonRow<Annotation['rects']>(r.rects_json, []),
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
    deletedAtHlc: forceLiveOnly ? null : r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  };
}

export async function loadVaultSnapshot(db: SqlitePool): Promise<VaultSnapshot> {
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
    yjsRows,
    snapRows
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
    ),
    db.queryOnWriter<{ leaf_id: string; snapshot_blob: Uint8Array }>(
      'SELECT leaf_id, snapshot_blob FROM yjs_snapshots'
    )
  ]);

  const meta = mapVaultMeta(metaRows);
  const leaves: Leaf[] = leafRows.map(mapLeafRow);
  const desks: Desk[] = deskRows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    flowMode: r.flow_mode === 'curated' ? 'curated' : 'spatial',
    parentDeskId: r.parent_desk_id ? String(r.parent_desk_id) : null,
    viewport: safeParseJsonRow(r.viewport_json, { x: 80, y: 60, zoom: 0.9 }),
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
    controlPoints: safeParseJsonRow(r.control_points_json, []),
    deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  }));
  const blobs: BlobMeta[] = blobRows.map(mapBlobRow);
  const yjsStates = groupYjsRows(yjsRows, snapRows);
  const sources: Source[] = sourceRows.map((r) => mapSourceRow(r, false));
  const annotations: Annotation[] = annotationRows.map((r) => mapAnnotationRow(r, false));
  const inkStrokes: InkStroke[] = inkRows.map((r) => ({
    id: String(r.id),
    deskId: String(r.desk_id),
    points: safeParseJsonRow<InkStroke['points']>(r.points_json, []),
    color: String(r.color ?? 'var(--ink-primary)'),
    size: Number(r.size ?? 6),
    opacity: Number(r.opacity ?? 0.92),
    createdAt: Number(r.created_at),
    deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  }));

  return { meta, leaves, desks, folios, placements, threads, blobs, sources, annotations, inkStrokes, yjsStates };
}

export async function loadDeskSlice(db: SqlitePool, deskId: string): Promise<DeskBundleSlice> {
  const [folioRows, placeRows, threadRows, inkRows, leafRows, yjsRows, snapRows] = await Promise.all([
    db.queryOnWriter<Record<string, unknown>>(
      'SELECT * FROM folios WHERE desk_id = ? AND deleted_at_hlc IS NULL',
      [deskId]
    ),
    db.queryOnWriter<Record<string, unknown>>(
      'SELECT * FROM placements WHERE desk_id = ? AND deleted_at_hlc IS NULL',
      [deskId]
    ),
    db.queryOnWriter<Record<string, unknown>>(
      'SELECT * FROM threads WHERE desk_id = ? AND deleted_at_hlc IS NULL',
      [deskId]
    ),
    db.queryOnWriter<Record<string, unknown>>(
      'SELECT * FROM ink_strokes WHERE desk_id = ? AND deleted_at_hlc IS NULL',
      [deskId]
    ),
    db.queryOnWriter<Record<string, unknown>>(
      `SELECT l.* FROM leaves l
        WHERE l.deleted_at_hlc IS NULL
          AND l.id IN (SELECT leaf_id FROM placements WHERE desk_id = ? AND deleted_at_hlc IS NULL)`,
      [deskId]
    ),
    db.queryOnWriter<{ leaf_id: string; update_blob: Uint8Array }>(
      `SELECT leaf_id, update_blob FROM yjs_updates
        WHERE leaf_id IN (SELECT leaf_id FROM placements WHERE desk_id = ? AND deleted_at_hlc IS NULL)
        ORDER BY id ASC`,
      [deskId]
    ),
    db.queryOnWriter<{ leaf_id: string; snapshot_blob: Uint8Array }>(
      `SELECT leaf_id, snapshot_blob FROM yjs_snapshots
        WHERE leaf_id IN (SELECT leaf_id FROM placements WHERE desk_id = ? AND deleted_at_hlc IS NULL)`,
      [deskId]
    )
  ]);

  return {
    deskId,
    folios: folioRows.map((r) => ({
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
      deletedAtHlc: null
    })),
    placements: placeRows.map((r) => ({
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
      deletedAtHlc: null
    })),
    threads: threadRows.map((r) => ({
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
      controlPoints: safeParseJsonRow(r.control_points_json, []),
      deletedAtHlc: null
    })),
    inkStrokes: inkRows.map((r) => ({
      id: String(r.id),
      deskId: String(r.desk_id),
      points: safeParseJsonRow<InkStroke['points']>(r.points_json, []),
      color: String(r.color ?? 'var(--ink-primary)'),
      size: Number(r.size ?? 6),
      opacity: Number(r.opacity ?? 0.92),
      createdAt: Number(r.created_at),
      deletedAtHlc: null
    })),
    leaves: leafRows.map(mapLeafRow),
    yjsStates: groupYjsRows(yjsRows, snapRows)
  };
}

export async function loadVaultCore(
  db: SqlitePool,
  preferredDeskId?: string | null
): Promise<VaultCoreSnapshot> {
  const [metaRows, deskRows, blobRows, sourceRows, annotationRows] = await Promise.all([
    db.queryOnWriter<{ key: string; value: string }>('SELECT key, value FROM vault_meta'),
    db.queryOnWriter<Record<string, unknown>>(
      'SELECT * FROM desks WHERE deleted_at_hlc IS NULL ORDER BY created_at ASC'
    ),
    db.queryOnWriter<Record<string, unknown>>('SELECT * FROM blobs'),
    db.queryOnWriter<Record<string, unknown>>('SELECT * FROM sources WHERE deleted_at_hlc IS NULL'),
    db.queryOnWriter<Record<string, unknown>>('SELECT * FROM annotations WHERE deleted_at_hlc IS NULL')
  ]);

  const meta = mapVaultMeta(metaRows);
  const desks: Desk[] = deskRows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    flowMode: r.flow_mode === 'curated' ? 'curated' : 'spatial',
    parentDeskId: r.parent_desk_id ? String(r.parent_desk_id) : null,
    viewport: safeParseJsonRow(r.viewport_json, { x: 80, y: 60, zoom: 0.9 }),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAtHlc: null
  }));
  const blobs: BlobMeta[] = blobRows.map(mapBlobRow);
  const sources: Source[] = sourceRows.map((r) => mapSourceRow(r, true));
  const annotations: Annotation[] = annotationRows.map((r) => mapAnnotationRow(r, true));

  const chosen =
    (preferredDeskId ? desks.find((d) => d.id === preferredDeskId) : undefined) ?? desks[0] ?? null;
  const initialDesk = chosen ? await loadDeskSlice(db, chosen.id) : null;
  return { meta, desks, blobs, sources, annotations, initialDesk };
}

export function buildEntityUpserts(
  items: UpsertEntityPayload[]
): Array<{ sql: string; params: unknown[] }> {
  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  for (const item of items) {
    if (item.leaf) {
      const l = item.leaf;
      // Use ON CONFLICT DO UPDATE (never INSERT OR REPLACE) so FK ON DELETE CASCADE on yjs_updates does not fire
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
          l.id, l.title, l.plainText, l.contentMd, JSON.stringify(l.tags), l.status,
          l.sourceId, l.sourcePage, l.sourceAnnotationId, l.daybookDate,
          l.createdBy, l.kind, l.widgetCode, JSON.stringify(l.widgetData),
          l.createdAt, l.updatedAt, l.deletedAtHlc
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
          d.id, d.title, d.flowMode, d.parentDeskId, JSON.stringify(d.viewport),
          d.createdAt, d.updatedAt, d.deletedAtHlc
        ]
      });
    }
    if (item.folio) {
      const f = item.folio;
      stmts.push({
        sql: `INSERT OR REPLACE INTO folios(id, desk_id, parent_folio_id, title, tint, x, y, width, height, is_collapsed, order_key, z_index, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          f.id, f.deskId, f.parentFolioId, f.title, f.tint, f.x, f.y, f.width, f.height,
          f.isCollapsed ? 1 : 0, f.orderKey, f.zIndex, f.deletedAtHlc
        ]
      });
    }
    if (item.placement) {
      const p = item.placement;
      stmts.push({
        sql: `INSERT OR REPLACE INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          p.id, p.deskId, p.leafId, p.folioId, p.x, p.y, p.width, p.height,
          p.isAutoHeight ? 1 : 0, p.isFolded ? 1 : 0, p.tint, p.flowRole,
          p.orderKey, p.bridgeNote, p.headingShift, p.zIndex, p.deletedAtHlc
        ]
      });
    }
    if (item.thread) {
      const t = item.thread;
      stmts.push({
        sql: `INSERT OR REPLACE INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          t.id, t.deskId, t.kind, t.fromType, t.fromId, t.fromSide,
          t.toType, t.toId, t.toSide, t.routeStyle, t.label, t.tint,
          JSON.stringify(t.controlPoints), t.deletedAtHlc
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
          s.id, s.kind, s.title, s.url, s.blobId, s.contentMd, s.contentHtml, s.excerpt,
          s.pageCount, s.author, s.siteName, s.createdAt, s.updatedAt, s.deletedAtHlc
        ]
      });
      if (s.deletedAtHlc !== null) {
        stmts.push({ sql: 'DELETE FROM source_fts WHERE source_id = ?', params: [s.id] });
      } else {
        stmts.push({ sql: 'DELETE FROM source_fts WHERE source_id = ? AND page = 0', params: [s.id] });
        const bodyText = markdownToPlainText(s.contentMd || s.excerpt || '');
        if (s.title.trim() || bodyText) {
          stmts.push({
            sql: 'INSERT INTO source_fts(source_id, page, title, body) VALUES (?, 0, ?, ?)',
            params: [s.id, tokenizeForFts(s.title), tokenizeForFts(bodyText)]
          });
        }
      }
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
          a.id, a.sourceId, a.kind, a.page, a.rotation, JSON.stringify(a.rects),
          a.quote, a.note, a.color, a.anchorPrefix, a.anchorSuffix, a.sortKey,
          a.leafId, a.createdAt, a.updatedAt, a.deletedAtHlc
        ]
      });
    }
    if (item.inkStroke) {
      const k = item.inkStroke;
      stmts.push({
        sql: `INSERT INTO ink_strokes(id, desk_id, points_json, color, size, opacity, created_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                points_json = excluded.points_json,
                color = excluded.color,
                size = excluded.size,
                opacity = excluded.opacity,
                deleted_at_hlc = excluded.deleted_at_hlc`,
        params: [k.id, k.deskId, JSON.stringify(k.points), k.color, k.size, k.opacity, k.createdAt, k.deletedAtHlc]
      });
    }
  }
  return stmts;
}

export function buildFieldOpStmts(
  ops: FieldMutation[]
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
    const payload = Buffer.from(JSON.stringify({ field: op.field, value: op.value }), 'utf8');
    stmts.push({
      sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
            VALUES (?, ?, ?, ?, 'field', 'none', ?, ?)`,
      params: [op.clientOpId, op.hlc, op.entityType, op.entityId, payload, now]
    });
  }
  return stmts;
}

/**
 * Read queries, semantic auto-filing, and non-overlapping coordinate placement
 * for Cure LAN Mobile Bridge (`mobileBridgeStore.ts`).
 */

import crypto from 'node:crypto';
import {
  buildFtsMatchQuery,
  generateKeyBetween,
  restoreFtsText,
  tokenizeForFts,
  type Annotation,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type Source,
  type Thread
} from '@cure/core';
import type { SqlitePool } from './db/pool';

export function safeMobileJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function tokenizeKeywords(text: string): Set<string> {
  const norm = tokenizeForFts(text).toLowerCase();
  const parts = norm.split(/\s+/).filter((w) => w.length >= 1 && !/^[0-9\p{P}\p{S}]+$/u.test(w));
  return new Set(parts);
}

export async function emitMobileFieldOps(
  tickHlc: () => Promise<string>,
  entityType: string,
  entityId: string,
  fields: Record<string, unknown>
): Promise<Array<{ sql: string; params: unknown[] }>> {
  const now = Date.now();
  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  for (const [field, value] of Object.entries(fields)) {
    const hlc = await tickHlc();
    stmts.push({
      sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)
            ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
              WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`,
      params: [entityType, entityId, field, hlc]
    });
    stmts.push({
      sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
            VALUES (?, ?, ?, ?, 'field', 'none', ?, ?)`,
      params: [
        crypto.randomUUID(),
        hlc,
        entityType,
        entityId,
        Buffer.from(JSON.stringify({ field, value }), 'utf8'),
        now
      ]
    });
  }
  return stmts;
}

export async function loadMobileSnapshot(db: SqlitePool) {
  const [dRows, fRows, pRows, tRows, lRows, sRows, aRows, bRows] = await Promise.all([
    db.query<Record<string, unknown>>('SELECT * FROM desks WHERE deleted_at_hlc IS NULL ORDER BY created_at ASC'),
    db.query<Record<string, unknown>>('SELECT * FROM folios WHERE deleted_at_hlc IS NULL ORDER BY order_key ASC'),
    db.query<Record<string, unknown>>('SELECT * FROM placements WHERE deleted_at_hlc IS NULL ORDER BY order_key ASC'),
    db.query<Record<string, unknown>>('SELECT * FROM threads WHERE deleted_at_hlc IS NULL'),
    db.query<Record<string, unknown>>('SELECT * FROM leaves WHERE deleted_at_hlc IS NULL'),
    db.query<Record<string, unknown>>('SELECT * FROM sources WHERE deleted_at_hlc IS NULL ORDER BY updated_at DESC'),
    db.query<Record<string, unknown>>('SELECT * FROM annotations WHERE deleted_at_hlc IS NULL ORDER BY created_at ASC'),
    db.query<Record<string, unknown>>('SELECT * FROM blobs')
  ]);

  const desks: Desk[] = dRows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    flowMode: r.flow_mode === 'curated' ? 'curated' : 'spatial',
    parentDeskId: r.parent_desk_id ? String(r.parent_desk_id) : null,
    viewport: safeMobileJson(r.viewport_json, { x: 40, y: 20, zoom: 0.88 }),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAtHlc: null
  }));

  const folios: Folio[] = fRows.map((r) => ({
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
  }));

  const placements: Placement[] = pRows.map((r) => ({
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
    bridgeNote: String(r.bridge_note ?? ''),
    headingShift: Number(r.heading_shift ?? 0),
    zIndex: Number(r.z_index),
    deletedAtHlc: null
  }));

  const threads: Thread[] = tRows.map((r) => ({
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
    label: String(r.label ?? ''),
    tint: String(r.tint) as Thread['tint'],
    controlPoints: safeMobileJson(r.control_points_json, []),
    deletedAtHlc: null
  }));

  const leaves: Leaf[] = lRows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    plainText: String(r.plain_text),
    contentMd: String(r.content_md),
    tags: safeMobileJson<string[]>(r.tags_json, []),
    status: (['inbox', 'note', 'draft', 'done'].includes(String(r.status))
      ? String(r.status)
      : 'note') as Leaf['status'],
    sourceId: r.source_id ? String(r.source_id) : null,
    sourcePage: r.source_page !== null && r.source_page !== undefined ? Number(r.source_page) : null,
    sourceAnnotationId: r.source_annotation_id ? String(r.source_annotation_id) : null,
    daybookDate: r.daybook_date ? String(r.daybook_date) : null,
    createdBy: r.created_by === 'ai' ? 'ai' : 'user',
    kind: r.kind === 'widget' || r.kind === 'asset' ? r.kind : 'note',
    widgetCode: String(r.widget_code ?? ''),
    widgetData: safeMobileJson<Record<string, unknown>>(r.widget_data_json, {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAtHlc: null
  }));

  const sources: Source[] = sRows.map((r) => ({
    id: String(r.id),
    kind: (r.kind === 'pdf' || r.kind === 'web' || r.kind === 'markdown' ? r.kind : 'web') as Source['kind'],
    title: String(r.title),
    url: r.url ? String(r.url) : null,
    blobId: r.blob_id ? String(r.blob_id) : null,
    contentMd: String(r.content_md ?? ''),
    contentHtml: String(r.content_html ?? ''),
    excerpt: String(r.excerpt ?? ''),
    pageCount: Number(r.page_count ?? 0),
    author: String(r.author ?? ''),
    siteName: String(r.site_name ?? ''),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
    deletedAtHlc: null
  }));

  const annotations: Annotation[] = aRows.map((r) => {
    const rot = Number(r.rotation ?? 0);
    return {
      id: String(r.id),
      sourceId: String(r.source_id),
      kind: (r.kind === 'pdf_area' || r.kind === 'web_text' ? r.kind : 'pdf_text') as Annotation['kind'],
      page: Number(r.page ?? 0),
      rotation: (rot === 90 || rot === 180 || rot === 270 ? rot : 0) as Annotation['rotation'],
      rects: safeMobileJson<Annotation['rects']>(r.rects_json, []),
      quote: String(r.quote ?? ''),
      note: String(r.note ?? ''),
      color: (['amber', 'rose', 'moss', 'lake', 'plum'].includes(String(r.color))
        ? String(r.color)
        : 'amber') as Annotation['color'],
      anchorPrefix: String(r.anchor_prefix ?? ''),
      anchorSuffix: String(r.anchor_suffix ?? ''),
      sortKey: String(r.sort_key ?? '000000:00000:00000'),
      leafId: r.leaf_id ? String(r.leaf_id) : null,
      createdAt: Number(r.created_at ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
      deletedAtHlc: null
    };
  });

  const blobs = bRows.map((r) => ({
    id: String(r.blob_id ?? r.id ?? ''),
    mime: String(r.mime),
    size: Number(r.size),
    filename: String(r.filename),
    localPresent: Number(r.local_present) === 1
  }));

  return { desks, folios, placements, threads, leaves, sources, annotations, blobs, serverTime: Date.now() };
}

export async function pickMobileAutoFolio(
  db: SqlitePool,
  deskId: string,
  text: string
): Promise<{ folioId: string | null; folioTitle: string | null; autoFiled: boolean }> {
  const folios = await db.queryOnWriter<{
    id: string;
    title: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }>(
    'SELECT id, title, x, y, width, height FROM folios WHERE desk_id = ? AND deleted_at_hlc IS NULL ORDER BY order_key ASC',
    [deskId]
  );
  if (folios.length === 0) return { folioId: null, folioTitle: null, autoFiled: false };

  const qTokens = tokenizeKeywords(text);
  if (qTokens.size === 0) {
    return { folioId: folios[0]!.id, folioTitle: folios[0]!.title, autoFiled: false };
  }

  const memberRows = await db.queryOnWriter<{ folio_id: string; title: string; plain_text: string }>(
    `SELECT p.folio_id, l.title, l.plain_text
       FROM placements p JOIN leaves l ON l.id = p.leaf_id
      WHERE p.desk_id = ? AND p.folio_id IS NOT NULL
        AND p.deleted_at_hlc IS NULL AND l.deleted_at_hlc IS NULL`,
    [deskId]
  );
  const corpusByFolio = new Map<string, string>();
  for (const f of folios) corpusByFolio.set(f.id, `${f.title} ${f.title}`);
  for (const m of memberRows) {
    corpusByFolio.set(
      m.folio_id,
      `${corpusByFolio.get(m.folio_id) ?? ''} ${m.title} ${m.plain_text.slice(0, 260)}`
    );
  }

  let bestFolio = folios[0]!;
  let bestScore = 0;
  for (const f of folios) {
    const fTokens = tokenizeKeywords(corpusByFolio.get(f.id) ?? f.title);
    let hits = 0;
    for (const tok of qTokens) {
      if (fTokens.has(tok)) hits += tok.length > 1 ? 2 : 1;
    }
    const normScore = hits / Math.sqrt(Math.max(4, fTokens.size));
    if (normScore > bestScore) {
      bestScore = normScore;
      bestFolio = f;
    }
  }
  return { folioId: bestFolio.id, folioTitle: bestFolio.title, autoFiled: bestScore > 0 };
}

export async function computeMobileTidyPosition(
  db: SqlitePool,
  deskId: string,
  folioId: string | null,
  cardWidth = 340
): Promise<{ x: number; y: number; orderKey: string; zIndex: number }> {
  const allPlaces = await db.queryOnWriter<{
    folio_id: string | null;
    x: number;
    y: number;
    width: number;
    height: number;
    order_key: string;
    z_index: number;
  }>(
    'SELECT folio_id, x, y, width, height, order_key, z_index FROM placements WHERE desk_id = ? AND deleted_at_hlc IS NULL',
    [deskId]
  );
  const maxZ = allPlaces.reduce((m, r) => Math.max(m, Number(r.z_index)), 10);
  const maxOrder = allPlaces.reduce<string | null>(
    (m, r) => (m === null || r.order_key > m ? r.order_key : m),
    null
  );
  const orderKey = generateKeyBetween(maxOrder, null);

  if (folioId) {
    const fRows = await db.queryOnWriter<{ x: number; y: number; width: number; height: number }>(
      'SELECT x, y, width, height FROM folios WHERE id = ? AND deleted_at_hlc IS NULL',
      [folioId]
    );
    const folio = fRows[0];
    const members = allPlaces.filter((p) => p.folio_id === folioId);
    if (folio) {
      if (members.length === 0) {
        return { x: Math.round(folio.x + 36), y: Math.round(folio.y + 66), orderKey, zIndex: maxZ + 1 };
      }
      const maxBottom = members.reduce(
        (m, p) => Math.max(m, p.y + (p.height > 0 ? p.height : 220)),
        folio.y + 66
      );
      const colIndex = members.length % 3;
      const x = Math.round(folio.x + 36 + colIndex * (cardWidth + 32));
      const rowTop = members.length < 3 ? Math.round(folio.y + 66) : Math.round(maxBottom + 28);
      const collides = members.some(
        (p) =>
          x < p.x + p.width + 16 &&
          x + cardWidth + 16 > p.x &&
          rowTop < p.y + (p.height > 0 ? p.height : 220) + 16 &&
          rowTop + 200 > p.y
      );
      return {
        x: collides ? Math.round(folio.x + 36) : x,
        y: collides ? Math.round(maxBottom + 28) : rowTop,
        orderKey,
        zIndex: maxZ + 1
      };
    }
  }

  const maxBottom = allPlaces.reduce((m, p) => Math.max(m, p.y + (p.height > 0 ? p.height : 220)), 60);
  return { x: 80, y: Math.round(maxBottom + 36), orderKey, zIndex: maxZ + 1 };
}

export async function searchMobileLeaves(db: SqlitePool, rawQuery: string) {
  const match = buildFtsMatchQuery(rawQuery.trim());
  if (!match) return [];
  const rows = await db.query<{ leaf_id: string; title: string; snip: string }>(
    `SELECT l.id AS leaf_id, l.title, replace(snippet(search_fts, 2, '[[', ']]', '…', 22), 'ㅤ', '') AS snip
       FROM search_fts JOIN leaves l ON l.id = search_fts.leaf_id
      WHERE search_fts MATCH ? AND l.deleted_at_hlc IS NULL
      ORDER BY bm25(search_fts, 0.0, 6.0, 1.0) ASC LIMIT 30`,
    [match]
  );
  return rows.map((r) => ({
    leafId: r.leaf_id,
    title: r.title,
    snippet: restoreFtsText(r.snip ?? '')
  }));
}

export async function lookupMobileBlobMime(db: SqlitePool, blobId: string): Promise<string> {
  const rows = await db.query<{ mime: string }>(
    'SELECT mime FROM blobs WHERE blob_id = ? LIMIT 1',
    [blobId]
  );
  return rows[0]?.mime || 'application/octet-stream';
}

export async function resolveMobileDefaultDeskId(
  db: SqlitePool,
  requested: unknown
): Promise<string> {
  if (typeof requested === 'string' && requested.trim()) return requested.trim();
  const firstDesk = await db.queryOnWriter<{ id: string }>(
    'SELECT id FROM desks WHERE deleted_at_hlc IS NULL ORDER BY created_at ASC LIMIT 1'
  );
  return firstDesk[0]?.id ?? '';
}

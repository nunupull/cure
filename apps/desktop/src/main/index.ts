import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BrowserWindow,
  Menu,
  app,
  dialog,
  ipcMain,
  nativeTheme,
  protocol,
  safeStorage,
  shell
} from 'electron';
import {
  CURE_CONSTANTS,
  buildFtsMatchQuery,
  createWelcomeSeed,
  restoreFtsText,
  sanitizeFilename,
  tokenizeForFts,
  type Annotation,
  type BlobMeta,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type SearchHit,
  type Source,
  type ThemePreference,
  type Thread,
  type VaultMeta,
  type VaultSnapshot
} from '@cure/core';
import { readAppConfig, writeAppConfig, type AppConfig } from './config';
import { SqlitePool } from './db/pool';
import { registerCureBlobProtocol } from './protocols';
import { clipWebPageSafely, extractArticleFromHtml } from './clipper';
import type { FieldMutation, UpsertEntityPayload } from '../shared/ipc';

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'cure-blob',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
]);

// Isolate dev userData cleanly from packaged installs
if (!app.isPackaged) {
  const devData = path.join(app.getPath('appData'), 'cure-dev');
  app.setPath('userData', devData);
}

const userDataPath = app.getPath('userData');
const vaultDir = path.join(userDataPath, 'vault');
const dbPath = path.join(vaultDir, 'cure.db');
const blobsDir = path.join(vaultDir, 'blobs');

let config: AppConfig = readAppConfig(userDataPath);
let pool: SqlitePool | null = null;
let mainWindow: BrowserWindow | null = null;

function isTrustedSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  return mainWindow !== null && !mainWindow.isDestroyed() && event.sender.id === mainWindow.webContents.id;
}

function getPool(): SqlitePool {
  if (!pool) throw new Error('Database not initialized');
  return pool;
}

async function ensureVaultSeeded(db: SqlitePool): Promise<void> {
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
    // Plaintext default per user decision; E2EE envelope fields remain reserved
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

  const deskCount = await db.queryOnWriter<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM desks');
  if ((deskCount[0]?.cnt ?? 0) > 0) return;

  const seed = createWelcomeSeed(Date.now());
  const stmts: Array<{ sql: string; params: unknown[] }> = [
    ...seed.leaves.flatMap((l) => [
      {
        sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          l.id, l.title, l.plainText, l.contentMd, JSON.stringify(l.tags), l.status,
          l.sourceId, l.sourcePage, l.sourceAnnotationId, l.daybookDate,
          l.createdAt, l.updatedAt, l.deletedAtHlc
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
        f.id, f.deskId, f.parentFolioId, f.title, f.tint, f.x, f.y, f.width, f.height,
        f.isCollapsed ? 1 : 0, f.orderKey, f.zIndex, f.deletedAtHlc
      ]
    })),
    ...seed.placements.map((p) => ({
      sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        p.id, p.deskId, p.leafId, p.folioId, p.x, p.y, p.width, p.height,
        p.isAutoHeight ? 1 : 0, p.isFolded ? 1 : 0, p.tint, p.flowRole,
        p.orderKey, p.bridgeNote, p.headingShift, p.zIndex, p.deletedAtHlc
      ]
    })),
    ...seed.threads.map((t) => ({
      sql: `INSERT INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        t.id, t.deskId, t.kind, t.fromType, t.fromId, t.fromSide,
        t.toType, t.toId, t.toSide, t.routeStyle, t.label, t.tint,
        JSON.stringify(t.controlPoints), t.deletedAtHlc
      ]
    }))
  ];
  await db.execute(stmts);
}

async function loadVaultSnapshot(db: SqlitePool): Promise<VaultSnapshot> {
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
    db.queryOnWriter<{ leaf_id: string; update_blob: Uint8Array }>(
      'SELECT leaf_id, update_blob FROM yjs_updates ORDER BY id ASC'
    )
  ]);

  const m = new Map(metaRows.map((r) => [r.key, r.value]));
  const meta: VaultMeta = {
    vaultId: m.get('vault_id') ?? crypto.randomUUID(),
    deviceId: m.get('device_id') ?? crypto.randomUUID(),
    encryptionMode: m.get('encryption_mode') === 'e2ee' ? 'e2ee' : 'none',
    lastPulledSeq: Number.parseInt(m.get('last_pulled_seq') ?? '0', 10) || 0,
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
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  }));

  const desks: Desk[] = deskRows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    flowMode: r.flow_mode === 'curated' ? 'curated' : 'spatial',
    parentDeskId: r.parent_desk_id ? String(r.parent_desk_id) : null,
    viewport: JSON.parse(String(r.viewport_json)),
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
    controlPoints: JSON.parse(String(r.control_points_json)),
    deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  }));

  const blobs: BlobMeta[] = blobRows.map((r) => ({
    blobId: String(r.blob_id),
    mime: String(r.mime),
    size: Number(r.size),
    filename: String(r.filename),
    isUploaded: Number(r.is_uploaded) === 1,
    localPresent: Number(r.local_present) === 1,
    createdAt: Number(r.created_at)
  }));

  // Pack array of base64 updates per leafId (renderer applies each sequentially into Y.Doc)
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

  return { meta, leaves, desks, folios, placements, threads, blobs, sources, annotations, yjsStates };
}

function buildEntityUpserts(items: UpsertEntityPayload[]): Array<{ sql: string; params: unknown[] }> {
  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  for (const item of items) {
    if (item.leaf) {
      const l = item.leaf;
      // Use ON CONFLICT DO UPDATE (never INSERT OR REPLACE) so FK ON DELETE CASCADE on yjs_updates does not fire!
      stmts.push({
        sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                updated_at = excluded.updated_at,
                deleted_at_hlc = excluded.deleted_at_hlc`,
        params: [
          l.id, l.title, l.plainText, l.contentMd, JSON.stringify(l.tags), l.status,
          l.sourceId, l.sourcePage, l.sourceAnnotationId, l.daybookDate,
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
      // ON CONFLICT DO UPDATE preserves child annotations (ON DELETE CASCADE)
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
  }
  return stmts;
}

function buildFieldOpStmts(ops: FieldMutation[]): Array<{ sql: string; params: unknown[] }> {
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

function registerIpc(): void {
  ipcMain.on('cure:zoom:get-sync', (event) => {
    event.returnValue = config.zoomPercent / 100;
  });

  ipcMain.handle('cure:zoom:get', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return config.zoomPercent;
  });

  ipcMain.handle('cure:zoom:set', (event, percent: number) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const clamped = Math.max(50, Math.min(200, Math.round(Number(percent) || 100)));
    config = { ...config, zoomPercent: clamped };
    writeAppConfig(userDataPath, config);
    mainWindow?.webContents.setZoomFactor(clamped / 100);
    return clamped;
  });

  ipcMain.handle('cure:theme:set', (event, pref: ThemePreference) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    if (pref !== 'system' && pref !== 'light' && pref !== 'dark') return;
    config = { ...config, theme: pref };
    nativeTheme.themeSource = pref;
    writeAppConfig(userDataPath, config);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1d1b19' : '#f8f5ef');
    }
  });

  ipcMain.handle('cure:vault:path', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return vaultDir;
  });

  ipcMain.handle('cure:vault:load', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return loadVaultSnapshot(getPool());
  });

  ipcMain.handle(
    'cure:vault:commit',
    async (event, params: { entities?: UpsertEntityPayload[]; fieldOps?: FieldMutation[] }) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const stmts = [
        ...buildEntityUpserts(params.entities ?? []),
        ...buildFieldOpStmts(params.fieldOps ?? [])
      ];
      await getPool().execute(stmts);
    }
  );

  ipcMain.handle(
    'cure:leaf:save-yjs',
    async (
      event,
      params: {
        leafId: string;
        clientOpId: string;
        hlc: string;
        updateBase64: string;
        title: string;
        plainText: string;
        contentMd: string;
        updatedAt: number;
      }
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const buf = Buffer.from(params.updateBase64, 'base64');
      await getPool().execute([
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
          sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
                VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?)`,
          params: [params.clientOpId, params.hlc, params.leafId, buf, params.updatedAt]
        },
        { sql: 'DELETE FROM search_fts WHERE leaf_id = ?', params: [params.leafId] },
        {
          sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
          params: [params.leafId, tokenizeForFts(params.title), tokenizeForFts(params.plainText)]
        }
      ]);
    }
  );

  ipcMain.handle(
    'cure:vault:meta-update',
    async (
      event,
      patch: Partial<Pick<VaultMeta, 'serverUrl' | 'syncEnabled' | 'lastPulledSeq'>>
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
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
      }
      await getPool().execute(stmts);
    }
  );

  ipcMain.handle('cure:search:leaves', async (event, query: string, limit = 30): Promise<SearchHit[]> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const match = buildFtsMatchQuery(query);
    if (!match) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = await getPool().query<{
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
  });

  ipcMain.handle(
    'cure:export:file',
    async (
      event,
      params: {
        suggestedName: string;
        filters: Array<{ name: string; extensions: string[] }>;
        content: string;
      }
    ) => {
      if (!isTrustedSender(event) || !mainWindow) throw new Error('Untrusted sender');
      const ext = params.filters[0]?.extensions[0] ?? 'md';
      const defaultPath = path.join(app.getPath('documents'), sanitizeFilename(params.suggestedName, ext));
      const res = await dialog.showSaveDialog(mainWindow, {
        defaultPath,
        filters: params.filters
      });
      if (res.canceled || !res.filePath) return { saved: false };
      fs.writeFileSync(res.filePath, params.content, 'utf8');
      return { saved: true, filePath: res.filePath };
    }
  );

  ipcMain.handle('cure:export:pdf', async (event, suggestedName: string) => {
    if (!isTrustedSender(event) || !mainWindow) throw new Error('Untrusted sender');
    const defaultPath = path.join(app.getPath('documents'), sanitizeFilename(suggestedName, 'pdf'));
    const res = await dialog.showSaveDialog(mainWindow, {
      defaultPath,
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
    });
    if (res.canceled || !res.filePath) return { saved: false };
    const langs = app.getPreferredSystemLanguages();
    const useLetter = langs[0]?.startsWith('en-US') || langs[0]?.startsWith('en-CA');
    const pdf = await mainWindow.webContents.printToPDF({
      pageSize: useLetter ? 'Letter' : 'A4',
      printBackground: true,
      margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 }
    });
    fs.writeFileSync(res.filePath, pdf);
    return { saved: true, filePath: res.filePath };
  });

  const storeBlobBuffer = async (filename: string, mime: string, buf: Buffer): Promise<BlobMeta> => {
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
    await getPool().run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, ?, ?, ?, 0, 1, ?)
       ON CONFLICT(blob_id) DO UPDATE SET local_present = 1, filename = excluded.filename`,
      [meta.blobId, meta.mime, meta.size, meta.filename, meta.createdAt]
    );
    return meta;
  };

  ipcMain.handle('cure:blob:import-pdf', async (event) => {
    if (!isTrustedSender(event) || !mainWindow) throw new Error('Untrusted sender');
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '导入 PDF 文献',
      properties: ['openFile'],
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const srcPath = res.filePaths[0]!;
    const stat = fs.statSync(srcPath);
    if (stat.size > 512 * 1024 * 1024) {
      throw new Error('单个 PDF 体积超过 512 MiB 上限');
    }
    // Stream-hash & copy into CAS directory so large PDFs never spike heap memory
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
    await getPool().run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, ?, ?, ?, 0, 1, ?)
       ON CONFLICT(blob_id) DO UPDATE SET local_present = 1, filename = excluded.filename`,
      [meta.blobId, meta.mime, meta.size, meta.filename, meta.createdAt]
    );
    return meta;
  });

  ipcMain.handle(
    'cure:blob:save-bytes',
    async (event, params: { filename: string; mime: string; base64: string }) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const buf = Buffer.from(params.base64, 'base64');
      if (buf.byteLength > 128 * 1024 * 1024) {
        throw new Error('附件超过 128 MiB 限制');
      }
      return storeBlobBuffer(params.filename, params.mime, buf);
    }
  );

  ipcMain.handle('cure:clip:url', async (event, url: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return clipWebPageSafely(url);
  });

  ipcMain.handle('cure:clip:html', async (event, html: string, sourceUrl?: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    if (typeof html !== 'string' || html.length > 5 * 1024 * 1024) {
      throw new Error('HTML 内容无效或超过 5 MiB 上限');
    }
    return extractArticleFromHtml(html, sourceUrl || 'https://offline.local/');
  });

  ipcMain.handle('cure:sync:outbox-count', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const rows = await getPool().query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM sync_outbox');
    return rows[0]?.cnt ?? 0;
  });

  ipcMain.handle('cure:sync:outbox-peek', async (event, limit = 50) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = await getPool().queryOnWriter<{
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
  });

  ipcMain.handle('cure:sync:outbox-remove', async (event, clientOpIds: string[]) => {
    if (!isTrustedSender(event) || clientOpIds.length === 0) return;
    await getPool().execute(
      clientOpIds.map((id) => ({ sql: 'DELETE FROM sync_outbox WHERE client_op_id = ?', params: [id] }))
    );
  });

  const FIELD_COLUMN_MAP: Record<string, { table: string; cols: Record<string, { col: string; encode?: 'bool' | 'json' }> }> = {
    leaf: {
      table: 'leaves',
      cols: {
        title: { col: 'title' }, plainText: { col: 'plain_text' }, contentMd: { col: 'content_md' },
        tags: { col: 'tags_json', encode: 'json' }, status: { col: 'status' },
        sourceId: { col: 'source_id' }, sourcePage: { col: 'source_page' },
        sourceAnnotationId: { col: 'source_annotation_id' }, daybookDate: { col: 'daybook_date' },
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
        sourceId: { col: 'source_id' }, kind: { col: 'kind' }, page: { col: 'page' },
        rotation: { col: 'rotation' }, rects: { col: 'rects_json', encode: 'json' },
        quote: { col: 'quote' }, note: { col: 'note' }, color: { col: 'color' },
        anchorPrefix: { col: 'anchor_prefix' }, anchorSuffix: { col: 'anchor_suffix' },
        sortKey: { col: 'sort_key' }, leafId: { col: 'leaf_id' },
        createdAt: { col: 'created_at' }, updatedAt: { col: 'updated_at' }, deletedAtHlc: { col: 'deleted_at_hlc' }
      }
    }
  };

  ipcMain.handle(
    'cure:sync:apply-remote',
    async (
      event,
      ops: Array<{
        clientOpId: string;
        hlc: string;
        entityType: string;
        entityId: string;
        kind: string;
        payload: string;
      }>
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const db = getPool();
      const clockRows = await db.queryOnWriter<{
        entity_type: string;
        entity_id: string;
        field: string;
        hlc: string;
      }>('SELECT entity_type, entity_id, field, hlc FROM field_clocks');
      const clocks = new Map(clockRows.map((r) => [`${r.entity_type}:${r.entity_id}:${r.field}`, r.hlc]));

      // Group winning field ops by entity so newly created remote entities insert cleanly
      const pendingByEntity = new Map<string, { type: string; id: string; fields: Map<string, { value: unknown; hlc: string }> }>();
      const stmts: Array<{ sql: string; params: unknown[] }> = [];
      let applied = 0;

      for (const op of ops) {
        if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') {
          const buf = Buffer.from(op.payload, 'base64');
          stmts.push({
            sql: `INSERT OR IGNORE INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
                  VALUES (?, '未命名卡片', '', '', ?, ?, NULL)`,
            params: [op.entityId, Date.now(), Date.now()]
          });
          stmts.push({
            sql: `INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at)
                  VALUES (?, ?, ?, ?)`,
            params: [op.entityId, buf, op.clientOpId, Date.now()]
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
            const ck = `${op.entityType}:${op.entityId}:${delta.field}`;
            const prevHlc = clocks.get(ck);
            if (prevHlc && prevHlc >= op.hlc) continue;
            clocks.set(ck, op.hlc);
            const ek = `${op.entityType}:${op.entityId}`;
            let bucket = pendingByEntity.get(ek);
            if (!bucket) {
              bucket = { type: op.entityType, id: op.entityId, fields: new Map() };
              pendingByEntity.set(ek, bucket);
            }
            bucket.fields.set(delta.field, { value: delta.value, hlc: op.hlc });
            applied += 1;
          } catch {
            // skip malformed envelope
          }
        }
      }

      const now = Date.now();
      for (const bucket of pendingByEntity.values()) {
        const spec = FIELD_COLUMN_MAP[bucket.type];
        if (!spec) continue;
        // Ensure skeleton row exists before per-column LWW update
        if (bucket.type === 'leaf') {
          stmts.push({
            sql: `INSERT OR IGNORE INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
                  VALUES (?, '未命名卡片', '', '', ?, ?, NULL)`,
            params: [bucket.id, now, now]
          });
        } else if (bucket.type === 'desk') {
          stmts.push({
            sql: `INSERT OR IGNORE INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
                  VALUES (?, '未命名案台', 'spatial', NULL, '{"x":80,"y":60,"zoom":0.9}', ?, ?, NULL)`,
            params: [bucket.id, now, now]
          });
        } else if (bucket.type === 'folio') {
          const deskId = String(bucket.fields.get('deskId')?.value ?? '');
          if (deskId) {
            stmts.push({
              sql: `INSERT OR IGNORE INTO folios(id, desk_id, parent_folio_id, title, tint, x, y, width, height, is_collapsed, order_key, z_index, deleted_at_hlc)
                    VALUES (?, ?, NULL, '新章节', 'default', 0, 0, 480, 300, 0, 'a0', 1, NULL)`,
              params: [bucket.id, deskId]
            });
          }
        } else if (bucket.type === 'placement') {
          const deskId = String(bucket.fields.get('deskId')?.value ?? '');
          const leafId = String(bucket.fields.get('leafId')?.value ?? '');
          if (deskId && leafId) {
            stmts.push({
              sql: `INSERT OR IGNORE INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
                    VALUES (?, ?, ?, NULL, 0, 0, 300, -1, 1, 0, 'default', 'body', 'a0', '', 0, 10, NULL)`,
              params: [bucket.id, deskId, leafId]
            });
          }
        } else if (bucket.type === 'thread') {
          const deskId = String(bucket.fields.get('deskId')?.value ?? '');
          const fromId = String(bucket.fields.get('fromId')?.value ?? '');
          const toId = String(bucket.fields.get('toId')?.value ?? '');
          if (deskId && fromId && toId) {
            stmts.push({
              sql: `INSERT OR IGNORE INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
                    VALUES (?, ?, 'reference', 'placement', ?, 'auto', 'placement', ?, 'auto', 'curve', '', 'default', '[]', NULL)`,
              params: [bucket.id, deskId, fromId, toId]
            });
          }
        } else if (bucket.type === 'source') {
          stmts.push({
            sql: `INSERT OR IGNORE INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
                  VALUES (?, 'web', '未命名资料', NULL, NULL, '', '', '', 0, '', '', ?, ?, NULL)`,
            params: [bucket.id, now, now]
          });
        } else if (bucket.type === 'annotation') {
          const sourceId = String(bucket.fields.get('sourceId')?.value ?? '');
          if (sourceId) {
            stmts.push({
              sql: `INSERT OR IGNORE INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
                    VALUES (?, 'web', '未命名资料', NULL, NULL, '', '', '', 0, '', '', ?, ?, NULL)`,
              params: [sourceId, now, now]
            });
            stmts.push({
              sql: `INSERT OR IGNORE INTO annotations(id, source_id, kind, page, rotation, rects_json, quote, note, color, anchor_prefix, anchor_suffix, sort_key, leaf_id, created_at, updated_at, deleted_at_hlc)
                    VALUES (?, ?, 'web_text', 0, 0, '[]', '', '', 'amber', '', '', '000000:00000:00000', NULL, ?, ?, NULL)`,
              params: [bucket.id, sourceId, now, now]
            });
          }
        }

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
          stmts.push({
            sql: `UPDATE ${spec.table} SET ${colSpec.col} = ? WHERE id = ?`,
            params: [val ?? null, bucket.id]
          });
          stmts.push({
            sql: `INSERT OR REPLACE INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)`,
            params: [bucket.type, bucket.id, field, entry.hlc]
          });
        }
      }

      if (stmts.length > 0) await db.execute(stmts);
      // Rebuild FTS5 index entries for remotely updated leaves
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
  );

  const sessionFile = path.join(userDataPath, 'cure-sync-session.bin');
  ipcMain.handle('cure:sync:session-save', (event, raw: string | null) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    if (raw === null) {
      if (fs.existsSync(sessionFile)) fs.rmSync(sessionFile, { force: true });
      return;
    }
    const payload = safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(raw)
      : Buffer.from(raw, 'utf8');
    fs.writeFileSync(sessionFile, payload, { mode: 0o600 });
  });

  ipcMain.handle('cure:sync:session-load', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    if (!fs.existsSync(sessionFile)) return null;
    try {
      const buf = fs.readFileSync(sessionFile);
      return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8');
    } catch {
      return null;
    }
  });
}

function createMainWindow(): BrowserWindow {
  nativeTheme.themeSource = config.theme;
  const bounds = config.windowBounds;
  const win = new BrowserWindow({
    width: bounds?.width ?? 1380,
    height: bounds?.height ?? 880,
    x: bounds?.x,
    y: bounds?.y,
    minWidth: 720,
    minHeight: 520,
    title: 'Cure',
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1d1b19' : '#f8f5ef',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webSecurity: true
    }
  });

  if (bounds?.isMaximized) win.maximize();

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('render-process-gone', (_ev, details) => {
    if (details.reason === 'oom' && !win.isDestroyed()) {
      void loadRenderer(win, '?recovery=oom');
    }
  });

  win.on('close', () => {
    if (win.isDestroyed()) return;
    const isMaximized = win.isMaximized();
    const b = isMaximized ? win.getNormalBounds() : win.getBounds();
    config = { ...config, windowBounds: { ...b, isMaximized } };
    try {
      writeAppConfig(userDataPath, config);
    } catch {
      // ignore on shutdown
    }
  });

  void loadRenderer(win, '');
  return win;
}

async function loadRenderer(win: BrowserWindow, query: string): Promise<void> {
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    await win.loadURL(`${process.env.ELECTRON_RENDERER_URL}${query}`);
  } else {
    await win.loadFile(path.join(__dirname, '../renderer/index.html'), {
      search: query.replace(/^\?/, '')
    });
  }
}

function setupMenu(): void {
  const isMac = process.platform === 'darwin';
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: '文件',
      submenu: [
        { role: 'close', accelerator: 'CommandOrControl+Shift+W' },
        ...(isMac ? [] : [{ role: 'quit' as const }])
      ]
    },
    { role: 'editMenu' },
    {
      label: '视图',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const gotLock = !app.isPackaged || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    fs.mkdirSync(blobsDir, { recursive: true });
    registerCureBlobProtocol(blobsDir);
    pool = new SqlitePool(dbPath);
    await pool.open();
    await ensureVaultSeeded(pool);
    registerIpc();
    setupMenu();
    mainWindow = createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    void pool?.close();
  });
}

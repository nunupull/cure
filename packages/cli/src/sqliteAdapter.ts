import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as Y from 'yjs';
import {
  HlcClock,
  assembleManuscriptMarkdown,
  buildBacklinksIndex,
  buildFtsMatchQuery,
  createAcademicYjsCodec,
  extractTitleFromMarkdown,
  generateKeyBetween,
  markdownToPlainText,
  normalizeTag,
  projectDeskToManuscript,
  restoreFtsText,
  type Desk,
  type Folio,
  type Leaf,
  type OperationAdapter,
  type Placement,
  type Thread
} from '@cure/core';
import { upsertSearchFtsRow } from '../../../apps/desktop/src/main/db/searchFtsHelper.ts';
import { ensureCliSqliteSchema } from './maintenanceCommands.ts';

const academicYjs = createAcademicYjsCodec(Y);

export function candidateUserDataDirs(): string[] {
  const dirs: string[] = [];
  if (process.env.CURE_USER_DATA) dirs.push(process.env.CURE_USER_DATA);
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
    dirs.push(path.join(appData, 'cure'), path.join(appData, 'cure-dev'));
  } else if (process.platform === 'darwin') {
    dirs.push(
      path.join(home, 'Library', 'Application Support', 'cure'),
      path.join(home, 'Library', 'Application Support', 'cure-dev')
    );
  } else {
    const cfg = process.env.XDG_CONFIG_HOME ?? path.join(home, '.config');
    dirs.push(path.join(cfg, 'cure'), path.join(cfg, 'cure-dev'));
  }
  return dirs;
}

export interface BridgeConfig {
  port: number;
  token: string;
  pid: number;
}

export async function discoverLiveBridge(): Promise<BridgeConfig | null> {
  for (const dir of candidateUserDataDirs()) {
    const file = path.join(dir, 'cure-bridge.json');
    if (!fs.existsSync(file)) continue;
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<BridgeConfig>;
      if (!cfg.port || !cfg.token) continue;
      const r = await fetch(`http://127.0.0.1:${cfg.port}/v1/health`, {
        headers: { Authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(800)
      });
      if (r.ok) return { port: cfg.port, token: cfg.token, pid: cfg.pid ?? 0 };
    } catch {
      // Stale bridge file; try next candidate
    }
  }
  return null;
}

export async function callBridgeOperation(
  bridge: BridgeConfig,
  name: string,
  args: unknown,
  actor: 'user' | 'ai' = 'ai'
): Promise<unknown> {
  const r = await fetch(`http://127.0.0.1:${bridge.port}/v1/operations/${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${bridge.token}`
    },
    body: JSON.stringify({ actor, args: args ?? {} })
  });
  const json = (await r.json()) as { ok?: boolean; result?: unknown; error?: string };
  if (!r.ok || !json.ok) {
    throw new Error(json.error || `Bridge HTTP ${r.status}`);
  }
  return json.result;
}

export function createBridgeAdapter(bridge: BridgeConfig, actor: 'user' | 'ai' = 'ai'): OperationAdapter {
  const call = <T>(name: string, args: unknown = {}): Promise<T> =>
    callBridgeOperation(bridge, name, args, actor) as Promise<T>;
  return {
    listDesks: () => call('list_desks'),
    getDeskOverview: (deskId) => call('get_desk_overview', { deskId }),
    readManuscript: (deskId, asideStyle) => call('read_manuscript', { deskId, asideStyle }),
    searchLeaves: (query, limit) => call('search_leaves', { query, limit }),
    getLeaf: (leafId) => call('get_leaf', { leafId }),
    createLeaf: (input) =>
      input.kind === 'widget'
        ? call('create_interactive_leaf', {
            deskId: input.deskId,
            title: input.title ?? '交互卡片',
            code: input.widgetCode ?? '',
            data: input.widgetData ?? {},
            x: input.x,
            y: input.y
          })
        : call('create_leaf', input),
    updateLeaf: (input) => call('update_leaf', input),
    createFolio: (input) => call('create_folio', input),
    connectNodes: (input) => call('connect_nodes', input),
    listSources: () => call('list_sources'),
    captureScreenshot: () => call('capture_desk_screenshot')
  };
}

export function resolveDbPath(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  for (const dir of candidateUserDataDirs()) {
    const candidate = path.join(dir, 'vault', 'cure.db');
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('未找到运行中的 Cure 桌面端或本地 cure.db（请先启动 Cure，或通过 --db <路径> 指定数据库）');
}

export function resolveWritableDbPath(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  for (const dir of candidateUserDataDirs()) {
    const candidate = path.join(dir, 'vault', 'cure.db');
    if (fs.existsSync(candidate)) return candidate;
  }
  const primaryDir = candidateUserDataDirs()[0];
  if (!primaryDir) throw new Error('无法解析默认文库目录，请通过 --db <路径> 指定目标数据库');
  return path.join(primaryDir, 'vault', 'cure.db');
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapSqliteRowToLeaf(r: Record<string, unknown>): Leaf {
  return {
    id: String(r.id),
    title: String(r.title),
    plainText: String(r.plain_text),
    contentMd: String(r.content_md),
    tags: safeJson<string[]>(r.tags_json, []),
    status: (['inbox', 'note', 'draft', 'done'].includes(String(r.status)) ? String(r.status) : 'note') as Leaf['status'],
    sourceId: r.source_id ? String(r.source_id) : null,
    sourcePage: r.source_page !== null && r.source_page !== undefined ? Number(r.source_page) : null,
    sourceAnnotationId: r.source_annotation_id ? String(r.source_annotation_id) : null,
    daybookDate: r.daybook_date ? String(r.daybook_date) : null,
    createdBy: r.created_by === 'ai' ? 'ai' : 'user',
    kind: r.kind === 'widget' ? 'widget' : r.kind === 'asset' ? 'asset' : 'note',
    widgetCode: String(r.widget_code ?? ''),
    widgetData: safeJson<Record<string, unknown>>(r.widget_data_json, {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  };
}

export function loadDeskBundleFromSqlite(db: DatabaseSync, deskIdOrTitle: string) {
  const dr = (db
    .prepare('SELECT * FROM desks WHERE id = ? AND deleted_at_hlc IS NULL')
    .get(deskIdOrTitle) ??
    db
      .prepare('SELECT * FROM desks WHERE lower(title) = lower(?) AND deleted_at_hlc IS NULL ORDER BY created_at ASC LIMIT 1')
      .get(deskIdOrTitle)) as Record<string, unknown> | undefined;
  if (!dr) throw new Error(`未找到白板：${deskIdOrTitle}`);
  const deskId = String(dr.id);
  const desk: Desk = {
    id: deskId,
    title: String(dr.title),
    flowMode: dr.flow_mode === 'curated' ? 'curated' : 'spatial',
    parentDeskId: dr.parent_desk_id ? String(dr.parent_desk_id) : null,
    viewport: safeJson(dr.viewport_json, { x: 40, y: 20, zoom: 0.9 }),
    createdAt: Number(dr.created_at),
    updatedAt: Number(dr.updated_at),
    deletedAtHlc: null
  };
  const folios: Folio[] = (db.prepare('SELECT * FROM folios WHERE desk_id = ? AND deleted_at_hlc IS NULL').all(deskId) as Record<string, unknown>[]).map((r) => ({
    id: String(r.id), deskId: String(r.desk_id), parentFolioId: r.parent_folio_id ? String(r.parent_folio_id) : null,
    title: String(r.title), tint: String(r.tint) as Folio['tint'], x: Number(r.x), y: Number(r.y),
    width: Number(r.width), height: Number(r.height), isCollapsed: Number(r.is_collapsed) === 1,
    orderKey: String(r.order_key), zIndex: Number(r.z_index), deletedAtHlc: null
  }));
  const placements: Placement[] = (db.prepare('SELECT * FROM placements WHERE desk_id = ? AND deleted_at_hlc IS NULL').all(deskId) as Record<string, unknown>[]).map((r) => ({
    id: String(r.id), deskId: String(r.desk_id), leafId: String(r.leaf_id), folioId: r.folio_id ? String(r.folio_id) : null,
    x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height),
    isAutoHeight: Number(r.is_auto_height) === 1, isFolded: Number(r.is_folded) === 1,
    tint: String(r.tint) as Placement['tint'], flowRole: String(r.flow_role) as Placement['flowRole'],
    orderKey: String(r.order_key), bridgeNote: String(r.bridge_note), headingShift: Number(r.heading_shift),
    zIndex: Number(r.z_index), deletedAtHlc: null
  }));
  const threads: Thread[] = (db.prepare('SELECT * FROM threads WHERE desk_id = ? AND deleted_at_hlc IS NULL').all(deskId) as Record<string, unknown>[]).map((r) => ({
    id: String(r.id), deskId: String(r.desk_id), kind: r.kind === 'spine' ? 'spine' : 'reference',
    fromType: r.from_type === 'folio' ? 'folio' : 'placement', fromId: String(r.from_id), fromSide: String(r.from_side) as Thread['fromSide'],
    toType: r.to_type === 'folio' ? 'folio' : 'placement', toId: String(r.to_id), toSide: String(r.to_side) as Thread['toSide'],
    routeStyle: String(r.route_style) as Thread['routeStyle'], label: String(r.label), tint: String(r.tint) as Thread['tint'],
    controlPoints: safeJson(r.control_points_json, []), deletedAtHlc: null
  }));
  const leavesById = new Map(
    (db.prepare('SELECT * FROM leaves WHERE deleted_at_hlc IS NULL').all() as Record<string, unknown>[])
      .map(mapSqliteRowToLeaf)
      .map((l) => [l.id, l])
  );
  return { desk, folios, placements, threads, leavesById };
}

export function createHeadlessSqliteAdapter(dbPath: string): { adapter: OperationAdapter; close: () => void } {
  const db = ensureCliSqliteSchema(dbPath);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  const devRow = db
    .prepare("SELECT value FROM vault_meta WHERE key = 'device_id' LIMIT 1")
    .get() as { value?: string } | undefined;
  const clock = new HlcClock(devRow?.value?.trim() || 'cure-cli');

  const emitFieldOps = (entityType: string, entityId: string, fields: Record<string, unknown>): void => {
    const now = Date.now();
    const insClock = db.prepare(
      `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)
       ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
         WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`
    );
    const insOut = db.prepare(
      `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
       VALUES (?, ?, ?, ?, 'field', 'none', ?, ?)`
    );
    for (const [field, value] of Object.entries(fields)) {
      const hlc = clock.tick();
      insClock.run(entityType, entityId, field, hlc);
      insOut.run(crypto.randomUUID(), hlc, entityType, entityId, Buffer.from(JSON.stringify({ field, value }), 'utf8'), now);
    }
  };

  const appendCausalYjsUpdate = (leafId: string, nextMarkdown: string, now: number): void => {
    const snap = db
      .prepare('SELECT snapshot_blob FROM yjs_snapshots WHERE leaf_id = ?')
      .get(leafId) as { snapshot_blob?: Uint8Array } | undefined;
    const snapshot =
      snap?.snapshot_blob && snap.snapshot_blob.byteLength > 0
        ? new Uint8Array(snap.snapshot_blob)
        : null;

    const existing: Uint8Array[] = [];
    const rows = db
      .prepare('SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC')
      .all(leafId) as Array<{ update_blob: Uint8Array }>;
    for (const row of rows) {
      if (row.update_blob) existing.push(new Uint8Array(row.update_blob));
    }

    const delta = academicYjs.buildMarkdownYjsUpdate(existing, nextMarkdown, {
      snapshot,
      origin: 'cure-cli'
    });
    const clientOpId = crypto.randomUUID();
    const hlc = clock.tick();
    db.prepare(
      'INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)'
    ).run(leafId, delta, clientOpId, now);
    db.prepare(
      `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
       VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?)`
    ).run(clientOpId, hlc, leafId, delta, now);
  };

  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      db.exec('COMMIT');
      return res;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  const adapter: OperationAdapter = {
    listDesks: async () =>
      (db.prepare(
        `SELECT d.id, d.title, d.flow_mode,
                (SELECT COUNT(*) FROM placements p WHERE p.desk_id = d.id AND p.deleted_at_hlc IS NULL) AS cnt
           FROM desks d WHERE d.deleted_at_hlc IS NULL ORDER BY d.created_at ASC`
      ).all() as Array<{ id: string; title: string; flow_mode: string; cnt: number }>).map((r) => ({
        id: r.id, title: r.title, flowMode: r.flow_mode, cardCount: Number(r.cnt)
      })),

    getDeskOverview: async (deskId) => {
      const b = loadDeskBundleFromSqlite(db, deskId);
      return {
        desk: { id: b.desk.id, title: b.desk.title, flowMode: b.desk.flowMode },
        folios: b.folios.map((f) => ({ id: f.id, title: f.title, tint: f.tint })),
        placements: b.placements.map((p) => {
          const l = b.leavesById.get(p.leafId);
          return {
            placementId: p.id, leafId: p.leafId, folioId: p.folioId, flowRole: p.flowRole,
            title: l?.title ?? '', kind: l?.kind ?? 'note', createdBy: l?.createdBy ?? 'user',
            excerpt: (l?.plainText ?? '').slice(0, 140)
          };
        }),
        threads: b.threads.map((t) => ({ id: t.id, kind: t.kind, fromId: t.fromId, toId: t.toId, label: t.label }))
      };
    },

    readManuscript: async (deskId, asideStyle) => {
      const b = loadDeskBundleFromSqlite(db, deskId);
      const proj = projectDeskToManuscript(b);
      return { title: b.desk.title, markdown: assembleManuscriptMarkdown(proj, { asideStyle }) };
    },

    searchLeaves: async (query, limit) => {
      const match = buildFtsMatchQuery(query);
      if (!match) return [];
      const safeLim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 12)));
      return (db.prepare(
        `WITH top_fts AS (
           SELECT leaf_id,
                  replace(snippet(search_fts, 2, '[[', ']]', '…', 20), 'ㅤ', '') AS snip,
                  bm25(search_fts, 0.0, 6.0, 1.0) AS rank
             FROM search_fts
            WHERE search_fts MATCH ?
            ORDER BY rank ASC
            LIMIT ?
         )
         SELECT l.id AS leaf_id, l.title, top_fts.snip AS snip
           FROM top_fts
           JOIN leaves l ON l.id = top_fts.leaf_id
          WHERE l.deleted_at_hlc IS NULL
          ORDER BY top_fts.rank ASC
          LIMIT ?`
      ).all(match, safeLim + 12, safeLim) as Array<{ leaf_id: string; title: string; snip: string }>).map((r) => ({
        leafId: r.leaf_id, title: r.title, snippet: restoreFtsText(r.snip ?? '')
      }));
    },

    getLeaf: async (leafId) => {
      const all = (db.prepare('SELECT * FROM leaves WHERE deleted_at_hlc IS NULL').all() as Record<string, unknown>[]).map(mapSqliteRowToLeaf);
      const target = all.find((l) => l.id === leafId);
      if (!target) return null;
      const graph = buildBacklinksIndex(all);
      return { ...target, incomingBacklinks: graph.incoming.get(leafId) ?? [], outgoingLinks: graph.outgoing.get(leafId) ?? [] };
    },

    createLeaf: async (input) =>
      tx(() => {
        const now = Date.now();
        const leafId = `leaf-${crypto.randomUUID()}`;
        const title = input.title?.trim() || extractTitleFromMarkdown(input.contentMd, '未命名卡片');
        const plainText = markdownToPlainText(input.contentMd);
        const tags = [...new Set((input.tags ?? []).map(normalizeTag).filter(Boolean))];
        const status = input.status ?? 'note';
        const kind = input.kind ?? 'note';
        const widgetCode = input.widgetCode ?? '';
        const widgetData = input.widgetData ?? {};
        db.prepare(
          `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
           VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL)`
        ).run(leafId, title, plainText, input.contentMd, JSON.stringify(tags), status, input.createdBy, kind, widgetCode, JSON.stringify(widgetData), now, now);
        upsertSearchFtsRow(db, leafId, title, plainText);
        emitFieldOps('leaf', leafId, { title, plainText, contentMd: input.contentMd, tags, status, createdBy: input.createdBy, kind, widgetCode, widgetData, createdAt: now, updatedAt: now });
        appendCausalYjsUpdate(leafId, input.contentMd, now);

        let placementId: string | undefined;
        if (input.deskId) {
          const existing = db.prepare('SELECT order_key, z_index, y FROM placements WHERE desk_id = ? AND deleted_at_hlc IS NULL').all(input.deskId) as Array<{ order_key: string; z_index: number; y: number }>;
          const maxZ = existing.reduce((m, r) => Math.max(m, Number(r.z_index)), 10);
          const maxOrder = existing.reduce<string | null>((m, r) => (m === null || r.order_key > m ? r.order_key : m), null);
          const maxY = existing.reduce((m, r) => Math.max(m, Number(r.y)), 80);
          placementId = `place-${crypto.randomUUID()}`;
          const x = Math.round(input.x ?? 120);
          const y = Math.round(input.y ?? maxY + 260);
          const orderKey = generateKeyBetween(maxOrder, null);
          const tint = input.tint ?? (input.createdBy === 'ai' ? 'celadon' : 'default');
          db.prepare(
            `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
             VALUES (?, ?, ?, ?, ?, ?, ?, -1, 1, 0, ?, ?, ?, '', 0, ?, NULL)`
          ).run(placementId, input.deskId, leafId, input.folioId ?? null, x, y, kind === 'widget' ? 320 : 300, tint, input.flowRole ?? 'body', orderKey, maxZ + 1);
          emitFieldOps('placement', placementId, { deskId: input.deskId, leafId, folioId: input.folioId ?? null, x, y, tint, flowRole: input.flowRole ?? 'body', orderKey, zIndex: maxZ + 1 });
        }
        return { leafId, ...(placementId ? { placementId } : {}), title };
      }),

    updateLeaf: async (input) =>
      tx(() => {
        const row = db.prepare('SELECT * FROM leaves WHERE id = ? AND deleted_at_hlc IS NULL').get(input.leafId) as Record<string, unknown> | undefined;
        if (!row) return { ok: false, leafId: input.leafId };
        const cur = mapSqliteRowToLeaf(row);
        const contentMd = input.contentMd ?? cur.contentMd;
        const plainText = input.contentMd !== undefined ? markdownToPlainText(contentMd) : cur.plainText;
        const title = input.title?.trim() || (input.contentMd !== undefined ? extractTitleFromMarkdown(contentMd, cur.title) : cur.title);
        const tags = input.tags !== undefined ? [...new Set(input.tags.map(normalizeTag).filter(Boolean))] : cur.tags;
        const status = input.status ?? cur.status;
        const updatedAt = Date.now();
        db.prepare('UPDATE leaves SET title = ?, plain_text = ?, content_md = ?, tags_json = ?, status = ?, updated_at = ? WHERE id = ?')
          .run(title, plainText, contentMd, JSON.stringify(tags), status, updatedAt, input.leafId);
        upsertSearchFtsRow(db, input.leafId, title, plainText);
        emitFieldOps('leaf', input.leafId, { title, plainText, contentMd, tags, status, updatedAt });
        if (input.contentMd !== undefined) {
          appendCausalYjsUpdate(input.leafId, contentMd, updatedAt);
        }
        return { ok: true, leafId: input.leafId };
      }),

    createFolio: async (input) =>
      tx(() => {
        const existing = db.prepare('SELECT order_key, y FROM folios WHERE desk_id = ? AND deleted_at_hlc IS NULL').all(input.deskId) as Array<{ order_key: string; y: number }>;
        const maxOrder = existing.reduce<string | null>((m, r) => (m === null || r.order_key > m ? r.order_key : m), null);
        const maxY = existing.reduce((m, r) => Math.max(m, Number(r.y)), 60);
        const folioId = `folio-${crypto.randomUUID()}`;
        const orderKey = generateKeyBetween(maxOrder, null);
        db.prepare(
          `INSERT INTO folios(id, desk_id, parent_folio_id, title, tint, x, y, width, height, is_collapsed, order_key, z_index, deleted_at_hlc)
           VALUES (?, ?, NULL, ?, ?, ?, ?, 640, 320, 0, ?, 2, NULL)`
        ).run(folioId, input.deskId, input.title, input.tint ?? 'default', Math.round(input.x ?? 80), Math.round(input.y ?? maxY + 380), orderKey);
        emitFieldOps('folio', folioId, { deskId: input.deskId, title: input.title, orderKey });
        return { folioId, title: input.title };
      }),

    connectNodes: async (input) =>
      tx(() => {
        const threadId = `thread-${crypto.randomUUID()}`;
        db.prepare(
          `INSERT INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
           VALUES (?, ?, ?, 'placement', ?, 'auto', 'placement', ?, 'auto', 'curve', ?, 'default', '[]', NULL)`
        ).run(threadId, input.deskId, input.kind, input.fromPlacementId, input.toPlacementId, input.label ?? '');
        emitFieldOps('thread', threadId, { deskId: input.deskId, kind: input.kind, fromId: input.fromPlacementId, toId: input.toPlacementId });
        return { threadId };
      }),

    listSources: async () =>
      (db.prepare(
        `SELECT s.id, s.kind, s.title, s.page_count,
                (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id AND a.deleted_at_hlc IS NULL) AS cnt
           FROM sources s WHERE s.deleted_at_hlc IS NULL ORDER BY s.updated_at DESC`
      ).all() as Array<{ id: string; kind: string; title: string; page_count: number; cnt: number }>).map((r) => ({
        id: r.id, kind: r.kind, title: r.title, pageCount: Number(r.page_count), annotationCount: Number(r.cnt)
      })),

    captureScreenshot: async () => ({
      available: false,
      note: '当前为离线直连 SQLite 模式；请先启动 Cure Electron 桌面端以启用白板实时截图。'
    })
  };

  return { adapter, close: () => db.close() };
}

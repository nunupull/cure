/**
 * Local loopback HTTP bridge for CLI & MCP clients (RFC-001 §4.4):
 * - Binds strictly to 127.0.0.1 on an ephemeral port
 * - Writes `0o600` token file BEFORE calling `listen()`
 * - Authenticates every request via `Authorization: Bearer <token>` with `crypto.timingSafeEqual`
 * - Rejects requests containing an `Origin` header to block browser CSRF / DNS rebinding
 * - Shares the exact `CURE_OPERATIONS` registry and exposes live window PNG screenshot capture
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  HlcClock,
  assembleManuscriptMarkdown,
  buildBacklinksIndex,
  buildFtsMatchQuery,
  extractTitleFromMarkdown,
  generateKeyBetween,
  invokeOperation,
  markdownToPlainText,
  normalizeTag,
  operationsToMcpTools,
  projectDeskToManuscript,
  restoreFtsText,
  tokenizeForFts,
  type Desk,
  type Folio,
  type Leaf,
  type OperationAdapter,
  type Placement,
  type Thread
} from '@cure/core';
import type { SqlitePool } from './db/pool';

export interface LocalBridgeHandle {
  port: number;
  tokenFile: string;
  close: () => Promise<void>;
}

export function safeTokenEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function createMainOperationAdapter(deps: {
  getPool: () => SqlitePool;
  getMainWindow: () => BrowserWindow | null;
  notifyExternalChange: () => void;
  tickHlc?: () => Promise<string>;
}): OperationAdapter {
  let fallbackClock: HlcClock | null = null;
  const nextHlc = async (): Promise<string> => {
    if (deps.tickHlc) return deps.tickHlc();
    const db = deps.getPool();
    if (!fallbackClock) {
      const meta = await db.queryOnWriter<{ value: string }>(
        "SELECT value FROM vault_meta WHERE key = 'device_id'"
      );
      fallbackClock = new HlcClock(meta[0]?.value || 'main-bridge');
    }
    const maxRows = await db.queryOnWriter<{ max_hlc: string | null }>(
      'SELECT MAX(hlc) AS max_hlc FROM field_clocks'
    );
    if (maxRows[0]?.max_hlc) fallbackClock.receive(maxRows[0].max_hlc);
    return fallbackClock.tick();
  };

  const emitFieldOps = async (entityType: string, entityId: string, fields: Record<string, unknown>) => {
    const now = Date.now();
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    for (const [field, value] of Object.entries(fields)) {
      const hlc = await nextHlc();
      stmts.push({
        sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)
              ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
                WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`,
        params: [entityType, entityId, field, hlc]
      });
      stmts.push({
        sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
              VALUES (?, ?, ?, ?, 'field', 'none', ?, ?)`,
        params: [crypto.randomUUID(), hlc, entityType, entityId, Buffer.from(JSON.stringify({ field, value }), 'utf8'), now]
      });
    }
    return stmts;
  };

  const mapLeaf = (r: Record<string, unknown>): Leaf => ({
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
    kind: r.kind === 'widget' || r.kind === 'asset' ? r.kind : 'note',
    widgetCode: String(r.widget_code ?? ''),
    widgetData: safeJson<Record<string, unknown>>(r.widget_data_json, {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  });

  const loadDeskBundle = async (deskId: string) => {
    const db = deps.getPool();
    const [dRows, fRows, pRows, tRows, lRows] = await Promise.all([
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM desks WHERE id = ? AND deleted_at_hlc IS NULL', [deskId]),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM folios WHERE desk_id = ? AND deleted_at_hlc IS NULL', [deskId]),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM placements WHERE desk_id = ? AND deleted_at_hlc IS NULL', [deskId]),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM threads WHERE desk_id = ? AND deleted_at_hlc IS NULL', [deskId]),
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM leaves WHERE deleted_at_hlc IS NULL')
    ]);
    const dr = dRows[0];
    if (!dr) throw new Error(`未找到白板：${deskId}`);
    const desk: Desk = {
      id: String(dr.id),
      title: String(dr.title),
      flowMode: dr.flow_mode === 'curated' ? 'curated' : 'spatial',
      parentDeskId: dr.parent_desk_id ? String(dr.parent_desk_id) : null,
      viewport: safeJson(dr.viewport_json, { x: 40, y: 20, zoom: 0.9 }),
      createdAt: Number(dr.created_at),
      updatedAt: Number(dr.updated_at),
      deletedAtHlc: null
    };
    const folios: Folio[] = fRows.map((r) => ({
      id: String(r.id), deskId: String(r.desk_id), parentFolioId: r.parent_folio_id ? String(r.parent_folio_id) : null,
      title: String(r.title), tint: String(r.tint) as Folio['tint'],
      x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height),
      isCollapsed: Number(r.is_collapsed) === 1, orderKey: String(r.order_key), zIndex: Number(r.z_index), deletedAtHlc: null
    }));
    const placements: Placement[] = pRows.map((r) => ({
      id: String(r.id), deskId: String(r.desk_id), leafId: String(r.leaf_id), folioId: r.folio_id ? String(r.folio_id) : null,
      x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height),
      isAutoHeight: Number(r.is_auto_height) === 1, isFolded: Number(r.is_folded) === 1,
      tint: String(r.tint) as Placement['tint'], flowRole: String(r.flow_role) as Placement['flowRole'],
      orderKey: String(r.order_key), bridgeNote: String(r.bridge_note), headingShift: Number(r.heading_shift),
      zIndex: Number(r.z_index), deletedAtHlc: null
    }));
    const threads: Thread[] = tRows.map((r) => ({
      id: String(r.id), deskId: String(r.desk_id), kind: r.kind === 'spine' ? 'spine' : 'reference',
      fromType: r.from_type === 'folio' ? 'folio' : 'placement', fromId: String(r.from_id), fromSide: String(r.from_side) as Thread['fromSide'],
      toType: r.to_type === 'folio' ? 'folio' : 'placement', toId: String(r.to_id), toSide: String(r.to_side) as Thread['toSide'],
      routeStyle: String(r.route_style) as Thread['routeStyle'], label: String(r.label), tint: String(r.tint) as Thread['tint'],
      controlPoints: safeJson(r.control_points_json, []), deletedAtHlc: null
    }));
    const leavesById = new Map(lRows.map(mapLeaf).map((l) => [l.id, l]));
    return { desk, folios, placements, threads, leavesById };
  };

  return {
    listDesks: async () => {
      const db = deps.getPool();
      const rows = await db.query<{ id: string; title: string; flow_mode: string; cnt: number }>(
        `SELECT d.id, d.title, d.flow_mode,
                (SELECT COUNT(*) FROM placements p WHERE p.desk_id = d.id AND p.deleted_at_hlc IS NULL) AS cnt
           FROM desks d WHERE d.deleted_at_hlc IS NULL ORDER BY d.created_at ASC`
      );
      return rows.map((r) => ({ id: r.id, title: r.title, flowMode: r.flow_mode, cardCount: Number(r.cnt) }));
    },

    getDeskOverview: async (deskId) => {
      const b = await loadDeskBundle(deskId);
      return {
        desk: { id: b.desk.id, title: b.desk.title, flowMode: b.desk.flowMode },
        folios: b.folios.map((f) => ({ id: f.id, title: f.title, tint: f.tint, x: f.x, y: f.y })),
        placements: b.placements.map((p) => {
          const l = b.leavesById.get(p.leafId);
          return {
            placementId: p.id,
            leafId: p.leafId,
            folioId: p.folioId,
            flowRole: p.flowRole,
            tint: p.tint,
            x: p.x,
            y: p.y,
            title: l?.title ?? '',
            kind: l?.kind ?? 'note',
            createdBy: l?.createdBy ?? 'user',
            excerpt: (l?.plainText ?? '').slice(0, 140)
          };
        }),
        threads: b.threads.map((t) => ({ id: t.id, kind: t.kind, fromId: t.fromId, toId: t.toId, label: t.label }))
      };
    },

    readManuscript: async (deskId, asideStyle) => {
      const b = await loadDeskBundle(deskId);
      const proj = projectDeskToManuscript(b);
      return { title: b.desk.title, markdown: assembleManuscriptMarkdown(proj, { asideStyle }) };
    },

    searchLeaves: async (query, limit) => {
      const match = buildFtsMatchQuery(query);
      if (!match) return [];
      const rows = await deps.getPool().query<{ leaf_id: string; title: string; snip: string }>(
        `SELECT l.id AS leaf_id, l.title, replace(snippet(search_fts, 2, '[[', ']]', '…', 20), 'ㅤ', '') AS snip
           FROM search_fts JOIN leaves l ON l.id = search_fts.leaf_id
          WHERE search_fts MATCH ? AND l.deleted_at_hlc IS NULL
          ORDER BY bm25(search_fts, 0.0, 6.0, 1.0) ASC LIMIT ?`,
        [match, limit]
      );
      return rows.map((r) => ({ leafId: r.leaf_id, title: r.title, snippet: restoreFtsText(r.snip ?? '') }));
    },

    getLeaf: async (leafId) => {
      const db = deps.getPool();
      const rows = await db.queryOnWriter<Record<string, unknown>>('SELECT * FROM leaves WHERE deleted_at_hlc IS NULL');
      const all = rows.map(mapLeaf);
      const target = all.find((l) => l.id === leafId);
      if (!target) return null;
      const graph = buildBacklinksIndex(all);
      return {
        ...target,
        incomingBacklinks: graph.incoming.get(leafId) ?? [],
        outgoingLinks: graph.outgoing.get(leafId) ?? []
      };
    },

    createLeaf: async (input) => {
      const db = deps.getPool();
      const now = Date.now();
      const leafId = `leaf-${crypto.randomUUID()}`;
      const title = input.title?.trim() || extractTitleFromMarkdown(input.contentMd, '未命名卡片');
      const plainText = markdownToPlainText(input.contentMd);
      const tags = [...new Set((input.tags ?? []).map(normalizeTag).filter(Boolean))];
      const status = input.status ?? 'note';
      const kind = input.kind ?? 'note';
      const widgetCode = input.widgetCode ?? '';
      const widgetData = input.widgetData ?? {};
      const stmts: Array<{ sql: string; params: unknown[] }> = [
        {
          sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
                VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL)`,
          params: [leafId, title, plainText, input.contentMd, JSON.stringify(tags), status, input.createdBy, kind, widgetCode, JSON.stringify(widgetData), now, now]
        },
        { sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)', params: [leafId, tokenizeForFts(title), tokenizeForFts(plainText)] },
        ...(await emitFieldOps('leaf', leafId, { title, plainText, contentMd: input.contentMd, tags, status, createdBy: input.createdBy, kind, widgetCode, widgetData, createdAt: now, updatedAt: now }))
      ];

      let placementId: string | undefined;
      if (input.deskId) {
        const existing = await db.queryOnWriter<{ order_key: string; z_index: number; y: number }>(
          'SELECT order_key, z_index, y FROM placements WHERE desk_id = ? AND deleted_at_hlc IS NULL',
          [input.deskId]
        );
        const maxZ = existing.reduce((m, r) => Math.max(m, Number(r.z_index)), 10);
        const maxOrder = existing.reduce<string | null>((m, r) => (m === null || r.order_key > m ? r.order_key : m), null);
        const maxY = existing.reduce((m, r) => Math.max(m, Number(r.y)), 80);
        placementId = `place-${crypto.randomUUID()}`;
        const x = Math.round(input.x ?? 120);
        const y = Math.round(input.y ?? maxY + 260);
        const orderKey = generateKeyBetween(maxOrder, null);
        const flowRole = input.flowRole ?? 'body';
        const tint = input.tint ?? (input.createdBy === 'ai' ? 'celadon' : 'default');
        stmts.push({
          sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
                VALUES (?, ?, ?, ?, ?, ?, ?, -1, 1, 0, ?, ?, ?, '', 0, ?, NULL)`,
          params: [placementId, input.deskId, leafId, input.folioId ?? null, x, y, kind === 'widget' ? 320 : 300, tint, flowRole, orderKey, maxZ + 1]
        });
        stmts.push(
          ...(await emitFieldOps('placement', placementId, {
            deskId: input.deskId, leafId, folioId: input.folioId ?? null, x, y, width: kind === 'widget' ? 320 : 300,
            height: -1, isAutoHeight: true, isFolded: false, tint, flowRole, orderKey, bridgeNote: '', headingShift: 0, zIndex: maxZ + 1
          }))
        );
      }

      await db.execute(stmts);
      deps.notifyExternalChange();
      return { leafId, ...(placementId ? { placementId } : {}), title };
    },

    updateLeaf: async (input) => {
      const db = deps.getPool();
      const rows = await db.queryOnWriter<Record<string, unknown>>('SELECT * FROM leaves WHERE id = ? AND deleted_at_hlc IS NULL', [input.leafId]);
      if (!rows[0]) return { ok: false, leafId: input.leafId };
      const cur = mapLeaf(rows[0]);
      const contentMd = input.contentMd ?? cur.contentMd;
      const plainText = input.contentMd !== undefined ? markdownToPlainText(contentMd) : cur.plainText;
      const title = input.title?.trim() || (input.contentMd !== undefined ? extractTitleFromMarkdown(contentMd, cur.title) : cur.title);
      const tags = input.tags !== undefined ? [...new Set(input.tags.map(normalizeTag).filter(Boolean))] : cur.tags;
      const status = input.status ?? cur.status;
      const updatedAt = Date.now();
      const stmts: Array<{ sql: string; params: unknown[] }> = [
        {
          sql: `UPDATE leaves SET title = ?, plain_text = ?, content_md = ?, tags_json = ?, status = ?, updated_at = ? WHERE id = ?`,
          params: [title, plainText, contentMd, JSON.stringify(tags), status, updatedAt, input.leafId]
        },
        ...(input.contentMd !== undefined
          ? [{ sql: 'DELETE FROM yjs_updates WHERE leaf_id = ?', params: [input.leafId] }]
          : []),
        { sql: 'DELETE FROM search_fts WHERE leaf_id = ?', params: [input.leafId] },
        { sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)', params: [input.leafId, tokenizeForFts(title), tokenizeForFts(plainText)] },
        ...(await emitFieldOps('leaf', input.leafId, { title, plainText, contentMd, tags, status, updatedAt }))
      ];
      await db.execute(stmts);
      deps.notifyExternalChange();
      return { ok: true, leafId: input.leafId };
    },

    createFolio: async (input) => {
      const db = deps.getPool();
      const existing = await db.queryOnWriter<{ order_key: string; y: number }>(
        'SELECT order_key, y FROM folios WHERE desk_id = ? AND deleted_at_hlc IS NULL',
        [input.deskId]
      );
      const maxOrder = existing.reduce<string | null>((m, r) => (m === null || r.order_key > m ? r.order_key : m), null);
      const maxY = existing.reduce((m, r) => Math.max(m, Number(r.y)), 60);
      const folioId = `folio-${crypto.randomUUID()}`;
      const orderKey = generateKeyBetween(maxOrder, null);
      const x = Math.round(input.x ?? 80);
      const y = Math.round(input.y ?? maxY + 380);
      const tint = input.tint ?? 'default';
      await db.execute([
        {
          sql: `INSERT INTO folios(id, desk_id, parent_folio_id, title, tint, x, y, width, height, is_collapsed, order_key, z_index, deleted_at_hlc)
                VALUES (?, ?, NULL, ?, ?, ?, ?, 640, 320, 0, ?, 2, NULL)`,
          params: [folioId, input.deskId, input.title, tint, x, y, orderKey]
        },
        ...(await emitFieldOps('folio', folioId, { deskId: input.deskId, parentFolioId: null, title: input.title, tint, x, y, width: 640, height: 320, isCollapsed: false, orderKey, zIndex: 2 }))
      ]);
      deps.notifyExternalChange();
      return { folioId, title: input.title };
    },

    connectNodes: async (input) => {
      const threadId = `thread-${crypto.randomUUID()}`;
      await deps.getPool().execute([
        {
          sql: `INSERT INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
                VALUES (?, ?, ?, 'placement', ?, 'auto', 'placement', ?, 'auto', 'curve', ?, 'default', '[]', NULL)`,
          params: [threadId, input.deskId, input.kind, input.fromPlacementId, input.toPlacementId, input.label ?? '']
        },
        ...(await emitFieldOps('thread', threadId, { deskId: input.deskId, kind: input.kind, fromType: 'placement', fromId: input.fromPlacementId, fromSide: 'auto', toType: 'placement', toId: input.toPlacementId, toSide: 'auto', routeStyle: 'curve', label: input.label ?? '', tint: 'default', controlPoints: [] }))
      ]);
      deps.notifyExternalChange();
      return { threadId };
    },

    listSources: async () => {
      const rows = await deps.getPool().query<{ id: string; kind: string; title: string; page_count: number; cnt: number }>(
        `SELECT s.id, s.kind, s.title, s.page_count,
                (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id AND a.deleted_at_hlc IS NULL) AS cnt
           FROM sources s WHERE s.deleted_at_hlc IS NULL ORDER BY s.updated_at DESC`
      );
      return rows.map((r) => ({ id: r.id, kind: r.kind, title: r.title, pageCount: Number(r.page_count), annotationCount: Number(r.cnt) }));
    },

    captureScreenshot: async () => {
      const win = deps.getMainWindow();
      if (!win || win.isDestroyed()) {
        return { available: false, note: '桌面窗口未打开' };
      }
      const img = await win.webContents.capturePage();
      return { available: true, mime: 'image/png', base64: img.toPNG().toString('base64') };
    }
  };
}

export async function startLocalBridge(
  userDataPath: string,
  adapter: OperationAdapter
): Promise<LocalBridgeHandle> {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(userDataPath, 'cure-bridge.json');
  fs.mkdirSync(userDataPath, { recursive: true });
  // Write 0o600 token file BEFORE calling listen() per RFC-001 §4.4
  fs.writeFileSync(
    tokenFile,
    JSON.stringify({ port: 0, token, pid: process.pid, updatedAt: Date.now() }, null, 2),
    { mode: 0o600 }
  );

  const server = http.createServer(async (req, res) => {
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    // Block cross-origin browser requests / DNS rebinding attempts
    if (req.headers.origin) {
      send(403, { error: 'origin_not_allowed' });
      return;
    }

    const auth = req.headers.authorization ?? '';
    const presented = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!presented || !safeTokenEqual(token, presented)) {
      send(401, { error: 'unauthorized' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      if (req.method === 'GET' && url.pathname === '/v1/health') {
        send(200, { ok: true, service: 'cure-local-bridge', pid: process.pid });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/operations') {
        send(200, { operations: operationsToMcpTools() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/screenshot') {
        send(200, await adapter.captureScreenshot());
        return;
      }
      const opMatch = /^\/v1\/operations\/([a-z0-9_]+)$/.exec(url.pathname);
      if (req.method === 'POST' && opMatch) {
        const body = await readJsonBody(req);
        const actor = body.actor === 'ai' ? 'ai' : 'user';
        const args = (body.args && typeof body.args === 'object' ? body.args : body) as Record<string, unknown>;
        const result = await invokeOperation(opMatch[1]!, args, { actor, adapter });
        send(200, { ok: true, result });
        return;
      }
      send(404, { error: 'not_found' });
    } catch (err) {
      send(400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local bridge port'));
        return;
      }
      resolve(addr.port);
    });
  });

  fs.writeFileSync(
    tokenFile,
    JSON.stringify({ port, token, pid: process.pid, updatedAt: Date.now() }, null, 2),
    { mode: 0o600 }
  );

  return {
    port,
    tokenFile,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tokenFile, { force: true });
    }
  };
}

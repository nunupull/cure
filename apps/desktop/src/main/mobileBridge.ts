/**
 * Cure LAN Mobile Bridge:
 * - Serves the built `@cure/mobile` PWA directly from Cure Desktop over local Wi-Fi LAN
 * - Exposes a token-authenticated REST + SSE live-sync API directly backed by Cure's SQLite WAL pool
 * - Generates scannable QR pairing codes so phones connect in 1 scan with zero server deployment
 * - Provides silent semantic auto-filing, topology mutations (aside attach / reorder), and blob streaming
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import {
  buildFtsMatchQuery,
  classifyFile,
  extractTitleFromMarkdown,
  formatFileSize,
  generateKeyBetween,
  markdownToPlainText,
  normalizeTag,
  restoreFtsText,
  tokenizeForFts,
  type Desk,
  type Folio,
  type Leaf,
  type LeafAssetData,
  type Placement,
  type Thread
} from '@cure/core';
import type { SqlitePool } from './db/pool';
import { safeTokenEqual } from './localBridge';
import { buildMobileDocumentPreview, ensureMobileJournalLeaf } from './mobileBridgeExtras';
import { buildMarkdownYjsUpdate } from './yjsReconcile';

export interface MobileBridgeInfo {
  running: boolean;
  port?: number;
  url?: string;
  urls?: string[];
  qrSvg?: string;
  connectedClients: number;
  mobileDistReady: boolean;
}

export interface MobileBridgeHandle {
  getInfo: () => Promise<MobileBridgeInfo>;
  broadcastChange: () => void;
  rotateToken: () => Promise<MobileBridgeInfo>;
  close: () => Promise<void>;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon'
};

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 25 * 1024 * 1024): Promise<Record<string, unknown>> {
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

function listLanIpv4Addresses(): string[] {
  const ifaces = os.networkInterfaces();
  const ranked: Array<{ ip: string; score: number }> = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    const lower = name.toLowerCase();
    const isVirtual =
      /vethernet|wsl|hyper-v|docker|vmware|virtualbox|vbox|tailscale|zerotier|loopback|teredo/.test(lower);
    const isWifi = /wi-?fi|wlan|wireless|en0/.test(lower);
    for (const a of addrs) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      let score = 10;
      if (isWifi) score += 30;
      if (!isVirtual) score += 20;
      if (a.address.startsWith('192.168.')) score += 15;
      else if (a.address.startsWith('10.')) score += 8;
      ranked.push({ ip: a.address, score });
    }
  }
  ranked.sort((a, b) => b.score - a.score);
  const unique: string[] = [];
  for (const item of ranked) {
    if (!unique.includes(item.ip)) unique.push(item.ip);
  }
  if (unique.length === 0) unique.push('127.0.0.1');
  return unique;
}

function resolveMobileDistDir(): string {
  const candidates = [
    path.resolve(__dirname, '../../../mobile/dist'),
    path.resolve(__dirname, '../../../../apps/mobile/dist'),
    path.join(process.resourcesPath ?? '', 'mobile-dist')
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(path.join(c, 'index.html'))) return c;
  }
  return candidates[0]!;
}

function tokenizeKeywords(text: string): Set<string> {
  const norm = tokenizeForFts(text).toLowerCase();
  const parts = norm.split(/\s+/).filter((w) => w.length >= 1 && !/^[0-9\p{P}\p{S}]+$/u.test(w));
  return new Set(parts);
}

export async function startMobileBridge(deps: {
  getPool: () => SqlitePool;
  blobsDir: string;
  tickHlc: () => Promise<string>;
  notifyExternalChange: () => void;
  preferredPort?: number;
}): Promise<MobileBridgeHandle> {
  let pairToken = crypto.randomBytes(20).toString('hex');
  const sseClients = new Set<http.ServerResponse>();

  const emitFieldOps = async (entityType: string, entityId: string, fields: Record<string, unknown>) => {
    const now = Date.now();
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    for (const [field, value] of Object.entries(fields)) {
      const hlc = await deps.tickHlc();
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
  };

  const broadcastChange = (): void => {
    const payload = `event: vault-change\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`;
    for (const res of [...sseClients]) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const notifyAll = (): void => {
    deps.notifyExternalChange();
    broadcastChange();
  };

  const keepaliveTimer = setInterval(() => {
    for (const res of [...sseClients]) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 20000);
  keepaliveTimer.unref?.();

  const loadSnapshot = async () => {
    const db = deps.getPool();
    const [dRows, fRows, pRows, tRows, lRows, sRows, bRows] = await Promise.all([
      db.query<Record<string, unknown>>('SELECT * FROM desks WHERE deleted_at_hlc IS NULL ORDER BY created_at ASC'),
      db.query<Record<string, unknown>>('SELECT * FROM folios WHERE deleted_at_hlc IS NULL ORDER BY order_key ASC'),
      db.query<Record<string, unknown>>('SELECT * FROM placements WHERE deleted_at_hlc IS NULL ORDER BY order_key ASC'),
      db.query<Record<string, unknown>>('SELECT * FROM threads WHERE deleted_at_hlc IS NULL'),
      db.query<Record<string, unknown>>('SELECT * FROM leaves WHERE deleted_at_hlc IS NULL'),
      db.query<Record<string, unknown>>('SELECT * FROM sources WHERE deleted_at_hlc IS NULL ORDER BY updated_at DESC'),
      db.query<Record<string, unknown>>('SELECT * FROM blobs')
    ]);

    const desks: Desk[] = dRows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      flowMode: r.flow_mode === 'curated' ? 'curated' : 'spatial',
      parentDeskId: r.parent_desk_id ? String(r.parent_desk_id) : null,
      viewport: safeJson(r.viewport_json, { x: 40, y: 20, zoom: 0.88 }),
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
      controlPoints: safeJson(r.control_points_json, []),
      deletedAtHlc: null
    }));

    const leaves: Leaf[] = lRows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      plainText: String(r.plain_text),
      contentMd: String(r.content_md),
      tags: safeJson<string[]>(r.tags_json, []),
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
      widgetData: safeJson<Record<string, unknown>>(r.widget_data_json, {}),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      deletedAtHlc: null
    }));

    const sources = sRows.map((r) => ({
      id: String(r.id),
      kind: String(r.kind),
      title: String(r.title),
      url: r.url ? String(r.url) : null,
      blobId: r.blob_id ? String(r.blob_id) : null,
      excerpt: String(r.excerpt ?? ''),
      pageCount: Number(r.page_count ?? 0),
      author: String(r.author ?? ''),
      siteName: String(r.site_name ?? '')
    }));

    const blobs = bRows.map((r) => ({
      id: String(r.id),
      mime: String(r.mime),
      size: Number(r.size),
      filename: String(r.filename),
      localPresent: Number(r.local_present) === 1
    }));

    return { desks, folios, placements, threads, leaves, sources, blobs, serverTime: Date.now() };
  };

  /**
   * Silent semantic auto-filing: scores candidate folios in the active desk (or across all desks)
   * using CJK-aware token overlap against folio titles & member card content.
   */
  const pickAutoFolio = async (
    deskId: string,
    text: string
  ): Promise<{ folioId: string | null; folioTitle: string | null; autoFiled: boolean }> => {
    const db = deps.getPool();
    const folios = await db.queryOnWriter<{ id: string; title: string; x: number; y: number; width: number; height: number }>(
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
      corpusByFolio.set(m.folio_id, `${corpusByFolio.get(m.folio_id) ?? ''} ${m.title} ${m.plain_text.slice(0, 260)}`);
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
    return {
      folioId: bestFolio.id,
      folioTitle: bestFolio.title,
      autoFiled: bestScore > 0
    };
  };

  /** Computes a non-overlapping placement position inside a folio or on the desk. */
  const computeTidyPosition = async (
    deskId: string,
    folioId: string | null,
    cardWidth = 340
  ): Promise<{ x: number; y: number; orderKey: string; zIndex: number }> => {
    const db = deps.getPool();
    const allPlaces = await db.queryOnWriter<{
      folio_id: string | null;
      x: number;
      y: number;
      width: number;
      height: number;
      order_key: string;
      z_index: number;
    }>('SELECT folio_id, x, y, width, height, order_key, z_index FROM placements WHERE desk_id = ? AND deleted_at_hlc IS NULL', [
      deskId
    ]);
    const maxZ = allPlaces.reduce((m, r) => Math.max(m, Number(r.z_index)), 10);
    const maxOrder = allPlaces.reduce<string | null>((m, r) => (m === null || r.order_key > m ? r.order_key : m), null);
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
        const rowTop =
          members.length < 3
            ? Math.round(folio.y + 66)
            : Math.round(maxBottom + 28);
        // Check if horizontal slot overlaps any existing card; if so, place cleanly below
        const collides = members.some(
          (p) => x < p.x + p.width + 16 && x + cardWidth + 16 > p.x && rowTop < p.y + (p.height > 0 ? p.height : 220) + 16 && rowTop + 200 > p.y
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
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const origin = req.headers.origin;
    const corsHeaders: Record<string, string> = origin
      ? {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS'
        }
      : {};

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    const sendJson = (code: number, body: unknown): void => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders });
      res.end(JSON.stringify(body));
    };

    const extractToken = (): string => {
      const auth = req.headers.authorization ?? '';
      if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
      return reqUrl.searchParams.get('token')?.trim() ?? '';
    };

    const isAuthorized = (): boolean => {
      const presented = extractToken();
      return Boolean(presented && safeTokenEqual(pairToken, presented));
    };

    try {
      // Public pairing verification endpoint
      if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/pair') {
        const body = await readJsonBody(req);
        const presented = String(body.token ?? '').trim();
        if (!presented || !safeTokenEqual(pairToken, presented)) {
          sendJson(401, { ok: false, error: '配对码无效或已过期，请重新扫码' });
          return;
        }
        sendJson(200, { ok: true, token: pairToken, service: 'cure-mobile-bridge' });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/ping') {
        sendJson(200, { ok: true, service: 'cure-mobile-bridge', authenticated: isAuthorized() });
        return;
      }

      // All /api/mobile/* endpoints below require valid pairing token
      if (reqUrl.pathname.startsWith('/api/mobile/')) {
        if (!isAuthorized()) {
          sendJson(401, { ok: false, error: 'unauthorized' });
          return;
        }

        // SSE live updates
        if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            ...corsHeaders
          });
          res.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
          sseClients.add(res);
          req.on('close', () => {
            sseClients.delete(res);
          });
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/snapshot') {
          sendJson(200, await loadSnapshot());
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/search') {
          const q = (reqUrl.searchParams.get('q') ?? '').trim();
          const match = buildFtsMatchQuery(q);
          if (!match) {
            sendJson(200, { hits: [] });
            return;
          }
          const rows = await deps.getPool().query<{ leaf_id: string; title: string; snip: string }>(
            `SELECT l.id AS leaf_id, l.title, replace(snippet(search_fts, 2, '[[', ']]', '…', 22), 'ㅤ', '') AS snip
               FROM search_fts JOIN leaves l ON l.id = search_fts.leaf_id
              WHERE search_fts MATCH ? AND l.deleted_at_hlc IS NULL
              ORDER BY bm25(search_fts, 0.0, 6.0, 1.0) ASC LIMIT 30`,
            [match]
          );
          sendJson(200, {
            hits: rows.map((r) => ({
              leafId: r.leaf_id,
              title: r.title,
              snippet: restoreFtsText(r.snip ?? '')
            }))
          });
          return;
        }

        // Blob streaming (images / PDFs / media)
        const blobMatch = /^\/api\/mobile\/blobs\/([a-f0-9]{64})$/i.exec(reqUrl.pathname);
        if (req.method === 'GET' && blobMatch) {
          const blobId = blobMatch[1]!.toLowerCase();
          const filePath = path.join(deps.blobsDir, blobId);
          if (!fs.existsSync(filePath)) {
            sendJson(404, { ok: false, error: 'blob_not_found' });
            return;
          }
          const rows = await deps.getPool().query<{ mime: string; filename: string }>(
            'SELECT mime, filename FROM blobs WHERE id = ? LIMIT 1',
            [blobId]
          );
          const mime = rows[0]?.mime || 'application/octet-stream';
          const stat = fs.statSync(filePath);
          res.writeHead(200, {
            'Content-Type': mime,
            'Content-Length': stat.size,
            'Cache-Control': 'private, max-age=86400',
            ...corsHeaders
          });
          fs.createReadStream(filePath).pipe(res);
          return;
        }

        // Create desk
        if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/desks') {
          const body = await readJsonBody(req);
          const title = String(body.title ?? '').trim() || '新白板';
          const deskId = `desk-${crypto.randomUUID()}`;
          const now = Date.now();
          const viewport = { x: 80, y: 40, zoom: 0.9 };
          const db = deps.getPool();
          await db.execute([
            {
              sql: `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
                    VALUES (?, ?, 'spatial', NULL, ?, ?, ?, NULL)`,
              params: [deskId, title, JSON.stringify(viewport), now, now]
            },
            ...(await emitFieldOps('desk', deskId, {
              title,
              flowMode: 'spatial',
              parentDeskId: null,
              viewport,
              createdAt: now,
              updatedAt: now
            }))
          ]);
          notifyAll();
          sendJson(200, { ok: true, deskId, title });
          return;
        }

        // Pull-to-tear capture + silent semantic auto-filing
        if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/journal') {
          const body = await readJsonBody(req);
          const dateIso = typeof body.date === 'string' ? body.date : new Date().toISOString().slice(0, 10);
          const resJournal = await ensureMobileJournalLeaf({
            db: deps.getPool(),
            dateIso,
            tickHlc: deps.tickHlc,
            emitFieldOps,
            notifyAll
          });
          sendJson(200, { ok: true, ...resJournal });
          return;
        }

        if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/preview') {
          const leafId = reqUrl.searchParams.get('leafId') ?? undefined;
          const sourceId = reqUrl.searchParams.get('sourceId') ?? undefined;
          const preview = await buildMobileDocumentPreview({
            db: deps.getPool(),
            blobsDir: deps.blobsDir,
            leafId,
            sourceId
          });
          sendJson(200, preview);
          return;
        }

        if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/capture') {
          const body = await readJsonBody(req);
          const db = deps.getPool();
          const rawContent = String(body.contentMd ?? '').trim();
          if (!rawContent) {
            sendJson(400, { ok: false, error: '内容不能为空' });
            return;
          }

          let deskId = typeof body.deskId === 'string' && body.deskId.trim() ? body.deskId.trim() : '';
          if (!deskId) {
            const firstDesk = await db.queryOnWriter<{ id: string }>(
              'SELECT id FROM desks WHERE deleted_at_hlc IS NULL ORDER BY created_at ASC LIMIT 1'
            );
            deskId = firstDesk[0]?.id ?? '';
          }
          if (!deskId) {
            sendJson(404, { ok: false, error: '未找到可用白板' });
            return;
          }

          const attachToPlacementId =
            typeof body.attachToPlacementId === 'string' && body.attachToPlacementId.trim()
              ? body.attachToPlacementId.trim()
              : null;
          const requestedFolioId =
            typeof body.folioId === 'string' && body.folioId.trim() ? body.folioId.trim() : null;
          const flowRole =
            body.flowRole === 'aside' || body.flowRole === 'excluded'
              ? body.flowRole
              : attachToPlacementId
                ? 'aside'
                : 'body';

          let targetFolioId: string | null = requestedFolioId;
          let targetFolioTitle: string | null = null;
          let autoFiled = false;
          let targetX: number | null = null;
          let targetY: number | null = null;

          if (attachToPlacementId) {
            const targetRows = await db.queryOnWriter<{
              folio_id: string | null;
              x: number;
              y: number;
              width: number;
            }>(
              'SELECT folio_id, x, y, width FROM placements WHERE id = ? AND deleted_at_hlc IS NULL',
              [attachToPlacementId]
            );
            if (targetRows[0]) {
              targetFolioId = targetRows[0].folio_id;
              targetX = Math.round(targetRows[0].x + targetRows[0].width + 44);
              targetY = Math.round(targetRows[0].y + 12);
            }
          } else if (!targetFolioId && body.autoFile !== false) {
            const picked = await pickAutoFolio(deskId, rawContent);
            targetFolioId = picked.folioId;
            targetFolioTitle = picked.folioTitle;
            autoFiled = picked.autoFiled;
          } else if (targetFolioId) {
            const fRow = await db.queryOnWriter<{ title: string }>(
              'SELECT title FROM folios WHERE id = ? AND deleted_at_hlc IS NULL',
              [targetFolioId]
            );
            targetFolioTitle = fRow[0]?.title ?? null;
          }

          const pos = await computeTidyPosition(deskId, targetFolioId);
          const x = targetX ?? pos.x;
          const y = targetY ?? pos.y;
          const now = Date.now();
          const leafId = `leaf-${crypto.randomUUID()}`;
          const placementId = `place-${crypto.randomUUID()}`;
          const title = extractTitleFromMarkdown(rawContent, '随手卡片');
          const plainText = markdownToPlainText(rawContent);
          const inlineTags = [...rawContent.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]{1,32})/gu)]
            .map((m) => normalizeTag(m[1]!))
            .filter(Boolean);
          const extraTags = Array.isArray(body.tags)
            ? body.tags.map((t) => normalizeTag(String(t))).filter(Boolean)
            : [];
          const tags = [...new Set([...inlineTags, ...extraTags])];
          const tint =
            typeof body.tint === 'string' && body.tint
              ? body.tint
              : flowRole === 'aside'
                ? 'camellia'
                : 'default';

          const stmts: Array<{ sql: string; params: unknown[] }> = [
            {
              sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
                    VALUES (?, ?, ?, ?, ?, 'note', NULL, NULL, NULL, NULL, 'user', 'note', '', '{}', ?, ?, NULL)`,
              params: [leafId, title, plainText, rawContent, JSON.stringify(tags), now, now]
            },
            {
              sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
              params: [leafId, tokenizeForFts(title), tokenizeForFts(plainText)]
            },
            ...(await emitFieldOps('leaf', leafId, {
              title,
              plainText,
              contentMd: rawContent,
              tags,
              status: 'note',
              createdBy: 'user',
              kind: 'note',
              widgetCode: '',
              widgetData: {},
              createdAt: now,
              updatedAt: now
            })),
            {
              sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
                    VALUES (?, ?, ?, ?, ?, ?, ?, -1, 1, 0, ?, ?, ?, '', 0, ?, NULL)`,
              params: [
                placementId,
                deskId,
                leafId,
                targetFolioId,
                x,
                y,
                flowRole === 'aside' ? 280 : 340,
                tint,
                flowRole,
                pos.orderKey,
                pos.zIndex
              ]
            },
            ...(await emitFieldOps('placement', placementId, {
              deskId,
              leafId,
              folioId: targetFolioId,
              x,
              y,
              width: flowRole === 'aside' ? 280 : 340,
              height: -1,
              isAutoHeight: true,
              isFolded: false,
              tint,
              flowRole,
              orderKey: pos.orderKey,
              bridgeNote: '',
              headingShift: 0,
              zIndex: pos.zIndex
            }))
          ];

          if (attachToPlacementId) {
            const threadId = `thread-${crypto.randomUUID()}`;
            stmts.push(
              {
                sql: `INSERT INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
                      VALUES (?, ?, 'reference', 'placement', ?, 'left', 'placement', ?, 'right', 'curve', '旁注', 'camellia', '[]', NULL)`,
                params: [threadId, deskId, placementId, attachToPlacementId]
              },
              ...(await emitFieldOps('thread', threadId, {
                deskId,
                kind: 'reference',
                fromType: 'placement',
                fromId: placementId,
                fromSide: 'left',
                toType: 'placement',
                toId: attachToPlacementId,
                toSide: 'right',
                routeStyle: 'curve',
                label: '旁注',
                tint: 'camellia',
                controlPoints: []
              }))
            );
          }

          await db.execute(stmts);
          notifyAll();
          sendJson(200, {
            ok: true,
            leafId,
            placementId,
            deskId,
            folioId: targetFolioId,
            folioTitle: targetFolioTitle,
            autoFiled
          });
          return;
        }

        // Upload photo / file from mobile camera or picker
        if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/upload') {
          const body = await readJsonBody(req);
          const db = deps.getPool();
          const filename = String(body.filename ?? 'photo.jpg').trim() || 'photo.jpg';
          const mime = String(body.mime ?? 'application/octet-stream');
          const base64 = String(body.base64 ?? '');
          if (!base64) {
            sendJson(400, { ok: false, error: '缺少文件内容' });
            return;
          }
          const bytes = Buffer.from(base64, 'base64');
          const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
          fs.mkdirSync(deps.blobsDir, { recursive: true });
          const targetPath = path.join(deps.blobsDir, blobId);
          if (!fs.existsSync(targetPath)) {
            fs.writeFileSync(targetPath, bytes);
          }

          let deskId = typeof body.deskId === 'string' && body.deskId.trim() ? body.deskId.trim() : '';
          if (!deskId) {
            const firstDesk = await db.queryOnWriter<{ id: string }>(
              'SELECT id FROM desks WHERE deleted_at_hlc IS NULL ORDER BY created_at ASC LIMIT 1'
            );
            deskId = firstDesk[0]?.id ?? '';
          }
          if (!deskId) {
            sendJson(404, { ok: false, error: '未找到可用白板' });
            return;
          }

          const now = Date.now();
          const info = classifyFile(filename, mime);
          const caption = String(body.caption ?? '').trim();
          const leafId = `leaf-${crypto.randomUUID()}`;
          const placementId = `place-${crypto.randomUUID()}`;
          const title = caption || filename.replace(/\.[^.]+$/, '') || filename;
          const contentMd = `## ${title}\n\n${caption ? `${caption}\n\n` : ''}${info.formatLabel} · ${formatFileSize(bytes.length)}`;
          const plainText = markdownToPlainText(contentMd);
          const widgetData: LeafAssetData = {
            assetType: info.assetType,
            blobId,
            filename,
            mime,
            size: bytes.length,
            ext: info.ext,
            caption: caption || undefined,
            formatLabel: info.formatLabel
          };

          const requestedFolioId =
            typeof body.folioId === 'string' && body.folioId.trim() ? body.folioId.trim() : null;
          const picked = requestedFolioId
            ? { folioId: requestedFolioId, folioTitle: null, autoFiled: false }
            : await pickAutoFolio(deskId, `${title} ${caption}`);
          const pos = await computeTidyPosition(deskId, picked.folioId);

          await db.execute([
            {
              sql: `INSERT INTO blobs(id, mime, size, filename, created_at, local_present, is_uploaded)
                    VALUES (?, ?, ?, ?, ?, 1, 0)
                    ON CONFLICT(id) DO UPDATE SET local_present = 1`,
              params: [blobId, mime, bytes.length, filename, now]
            },
            {
              sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
                    VALUES (?, ?, ?, ?, '[]', 'note', NULL, NULL, NULL, NULL, 'user', 'asset', '', ?, ?, ?, NULL)`,
              params: [leafId, title, plainText, contentMd, JSON.stringify(widgetData), now, now]
            },
            {
              sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
              params: [leafId, tokenizeForFts(title), tokenizeForFts(plainText)]
            },
            ...(await emitFieldOps('leaf', leafId, {
              title,
              plainText,
              contentMd,
              tags: [],
              status: 'note',
              createdBy: 'user',
              kind: 'asset',
              widgetCode: '',
              widgetData,
              createdAt: now,
              updatedAt: now
            })),
            {
              sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
                    VALUES (?, ?, ?, ?, ?, ?, 340, -1, 1, 0, 'default', 'body', ?, '', 0, ?, NULL)`,
              params: [placementId, deskId, leafId, picked.folioId, pos.x, pos.y, pos.orderKey, pos.zIndex]
            },
            ...(await emitFieldOps('placement', placementId, {
              deskId,
              leafId,
              folioId: picked.folioId,
              x: pos.x,
              y: pos.y,
              width: 340,
              height: -1,
              isAutoHeight: true,
              isFolded: false,
              tint: 'default',
              flowRole: 'body',
              orderKey: pos.orderKey,
              bridgeNote: '',
              headingShift: 0,
              zIndex: pos.zIndex
            }))
          ]);
          notifyAll();
          sendJson(200, {
            ok: true,
            blobId,
            leafId,
            placementId,
            folioId: picked.folioId,
            folioTitle: picked.folioTitle
          });
          return;
        }

        // Update leaf Markdown / tags
        const leafPatchMatch = /^\/api\/mobile\/leaves\/([^/]+)$/.exec(reqUrl.pathname);
        if (req.method === 'PATCH' && leafPatchMatch) {
          const leafId = decodeURIComponent(leafPatchMatch[1]!);
          const body = await readJsonBody(req);
          const db = deps.getPool();
          const rows = await db.queryOnWriter<Record<string, unknown>>(
            'SELECT * FROM leaves WHERE id = ? AND deleted_at_hlc IS NULL',
            [leafId]
          );
          if (!rows[0]) {
            sendJson(404, { ok: false, error: 'leaf_not_found' });
            return;
          }
          const curMd = String(rows[0].content_md);
          const curTitle = String(rows[0].title);
          const contentMd = typeof body.contentMd === 'string' ? body.contentMd : curMd;
          const title =
            typeof body.title === 'string' && body.title.trim()
              ? body.title.trim()
              : extractTitleFromMarkdown(contentMd, curTitle);
          const plainText = markdownToPlainText(contentMd);
          const tags = Array.isArray(body.tags)
            ? [...new Set(body.tags.map((t) => normalizeTag(String(t))).filter(Boolean))]
            : safeJson<string[]>(rows[0].tags_json, []);
          const updatedAt = Date.now();
          const existingYjsRows = await db.queryOnWriter<{ update_blob: Uint8Array }>(
            'SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC',
            [leafId]
          );
          const existingYjs: Uint8Array[] = [];
          for (const r of existingYjsRows) {
            if (r.update_blob && r.update_blob.byteLength > 0) {
              existingYjs.push(new Uint8Array(r.update_blob));
            }
          }
          const yjsDelta = buildMarkdownYjsUpdate(existingYjs, contentMd);
          const yjsHlc = await deps.tickHlc();
          const yjsOpId = crypto.randomUUID();
          await db.execute([
            {
              sql: 'UPDATE leaves SET title = ?, plain_text = ?, content_md = ?, tags_json = ?, updated_at = ? WHERE id = ?',
              params: [title, plainText, contentMd, JSON.stringify(tags), updatedAt, leafId]
            },
            {
              sql: 'INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
              params: [leafId, Buffer.from(yjsDelta), yjsOpId, updatedAt]
            },
            {
              sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
                    VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?)`,
              params: [yjsOpId, yjsHlc, leafId, Buffer.from(yjsDelta), updatedAt]
            },
            { sql: 'DELETE FROM search_fts WHERE leaf_id = ?', params: [leafId] },
            {
              sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
              params: [leafId, tokenizeForFts(title), tokenizeForFts(plainText)]
            },
            ...(await emitFieldOps('leaf', leafId, { title, plainText, contentMd, tags, updatedAt }))
          ]);
          notifyAll();
          sendJson(200, { ok: true, leafId, title });
          return;
        }

        // Attach placement as aside onto target placement ("一指叠牌成旁注")
        const asideMatch = /^\/api\/mobile\/placements\/([^/]+)\/attach-aside$/.exec(reqUrl.pathname);
        if (req.method === 'POST' && asideMatch) {
          const placementId = decodeURIComponent(asideMatch[1]!);
          const body = await readJsonBody(req);
          const targetPlacementId = String(body.targetPlacementId ?? '').trim();
          if (!targetPlacementId || targetPlacementId === placementId) {
            sendJson(400, { ok: false, error: 'invalid_target' });
            return;
          }
          const db = deps.getPool();
          const [srcRows, dstRows] = await Promise.all([
            db.queryOnWriter<{ desk_id: string }>(
              'SELECT desk_id FROM placements WHERE id = ? AND deleted_at_hlc IS NULL',
              [placementId]
            ),
            db.queryOnWriter<{ desk_id: string; folio_id: string | null; x: number; y: number; width: number }>(
              'SELECT desk_id, folio_id, x, y, width FROM placements WHERE id = ? AND deleted_at_hlc IS NULL',
              [targetPlacementId]
            )
          ]);
          if (!srcRows[0] || !dstRows[0]) {
            sendJson(404, { ok: false, error: 'placement_not_found' });
            return;
          }
          const deskId = dstRows[0].desk_id;
          const x = Math.round(dstRows[0].x + dstRows[0].width + 44);
          const y = Math.round(dstRows[0].y + 12);
          const folioId = dstRows[0].folio_id;
          const hlcDel = await deps.tickHlc();
          const threadId = `thread-${crypto.randomUUID()}`;

          const oldThreads = await db.queryOnWriter<{ id: string }>(
            `SELECT id FROM threads WHERE from_id = ? AND kind = 'reference' AND deleted_at_hlc IS NULL`,
            [placementId]
          );
          const stmts: Array<{ sql: string; params: unknown[] }> = [
            {
              sql: `UPDATE placements SET flow_role = 'aside', folio_id = ?, tint = 'camellia', x = ?, y = ? WHERE id = ?`,
              params: [folioId, x, y, placementId]
            },
            ...(await emitFieldOps('placement', placementId, {
              flowRole: 'aside',
              folioId,
              tint: 'camellia',
              x,
              y
            }))
          ];
          for (const ot of oldThreads) {
            stmts.push(
              { sql: 'UPDATE threads SET deleted_at_hlc = ? WHERE id = ?', params: [hlcDel, ot.id] },
              ...(await emitFieldOps('thread', ot.id, { deletedAtHlc: hlcDel }))
            );
          }
          stmts.push(
            {
              sql: `INSERT INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
                    VALUES (?, ?, 'reference', 'placement', ?, 'left', 'placement', ?, 'right', 'curve', '旁注', 'camellia', '[]', NULL)`,
              params: [threadId, deskId, placementId, targetPlacementId]
            },
            ...(await emitFieldOps('thread', threadId, {
              deskId,
              kind: 'reference',
              fromType: 'placement',
              fromId: placementId,
              fromSide: 'left',
              toType: 'placement',
              toId: targetPlacementId,
              toSide: 'right',
              routeStyle: 'curve',
              label: '旁注',
              tint: 'camellia',
              controlPoints: []
            }))
          );
          await db.execute(stmts);
          notifyAll();
          sendJson(200, { ok: true, placementId, targetPlacementId, threadId });
          return;
        }

        // Reorder placement in reading sequence ("一指叠牌改顺序")
        const reorderMatch = /^\/api\/mobile\/placements\/([^/]+)\/reorder$/.exec(reqUrl.pathname);
        if (req.method === 'POST' && reorderMatch) {
          const placementId = decodeURIComponent(reorderMatch[1]!);
          const body = await readJsonBody(req);
          const db = deps.getPool();
          const srcRows = await db.queryOnWriter<{ desk_id: string; folio_id: string | null }>(
            'SELECT desk_id, folio_id FROM placements WHERE id = ? AND deleted_at_hlc IS NULL',
            [placementId]
          );
          if (!srcRows[0]) {
            sendJson(404, { ok: false, error: 'placement_not_found' });
            return;
          }
          const deskId = srcRows[0].desk_id;
          const afterId = typeof body.afterPlacementId === 'string' ? body.afterPlacementId : null;
          const beforeId = typeof body.beforePlacementId === 'string' ? body.beforePlacementId : null;
          const targetFolioId =
            body.folioId !== undefined
              ? body.folioId
                ? String(body.folioId)
                : null
              : srcRows[0].folio_id;

          const peers = await db.queryOnWriter<{ id: string; order_key: string }>(
            'SELECT id, order_key FROM placements WHERE desk_id = ? AND id != ? AND deleted_at_hlc IS NULL ORDER BY order_key ASC',
            [deskId, placementId]
          );
          const afterKey = afterId ? peers.find((p) => p.id === afterId)?.order_key ?? null : null;
          const beforeKey = beforeId ? peers.find((p) => p.id === beforeId)?.order_key ?? null : null;
          const orderKey = generateKeyBetween(afterKey, beforeKey);
          const now = Date.now();

          await db.execute([
            {
              sql: `UPDATE placements SET flow_role = 'body', folio_id = ?, order_key = ? WHERE id = ?`,
              params: [targetFolioId, orderKey, placementId]
            },
            {
              sql: `UPDATE desks SET flow_mode = 'curated', updated_at = ? WHERE id = ?`,
              params: [now, deskId]
            },
            ...(await emitFieldOps('placement', placementId, {
              flowRole: 'body',
              folioId: targetFolioId,
              orderKey
            })),
            ...(await emitFieldOps('desk', deskId, { flowMode: 'curated', updatedAt: now }))
          ]);
          notifyAll();
          sendJson(200, { ok: true, placementId, orderKey, folioId: targetFolioId });
          return;
        }

        // Update or delete placement
        const placeMatch = /^\/api\/mobile\/placements\/([^/]+)$/.exec(reqUrl.pathname);
        if (placeMatch) {
          const placementId = decodeURIComponent(placeMatch[1]!);
          const db = deps.getPool();
          if (req.method === 'DELETE') {
            const hlcDel = await deps.tickHlc();
            await db.execute([
              { sql: 'UPDATE placements SET deleted_at_hlc = ? WHERE id = ?', params: [hlcDel, placementId] },
              ...(await emitFieldOps('placement', placementId, { deletedAtHlc: hlcDel }))
            ]);
            notifyAll();
            sendJson(200, { ok: true, placementId });
            return;
          }
          if (req.method === 'PATCH') {
            const body = await readJsonBody(req);
            const rows = await db.queryOnWriter<{ desk_id: string; folio_id: string | null }>(
              'SELECT desk_id, folio_id FROM placements WHERE id = ? AND deleted_at_hlc IS NULL',
              [placementId]
            );
            if (!rows[0]) {
              sendJson(404, { ok: false, error: 'placement_not_found' });
              return;
            }
            const sets: string[] = [];
            const params: unknown[] = [];
            const fields: Record<string, unknown> = {};
            if (body.flowRole === 'body' || body.flowRole === 'aside' || body.flowRole === 'excluded') {
              sets.push('flow_role = ?');
              params.push(body.flowRole);
              fields.flowRole = body.flowRole;
            }
            if (typeof body.tint === 'string' && body.tint) {
              sets.push('tint = ?');
              params.push(body.tint);
              fields.tint = body.tint;
            }
            if (body.folioId !== undefined) {
              const nextFolioId = body.folioId ? String(body.folioId) : null;
              sets.push('folio_id = ?');
              params.push(nextFolioId);
              fields.folioId = nextFolioId;
              if (nextFolioId !== rows[0].folio_id) {
                const pos = await computeTidyPosition(rows[0].desk_id, nextFolioId);
                sets.push('x = ?', 'y = ?');
                params.push(pos.x, pos.y);
                fields.x = pos.x;
                fields.y = pos.y;
              }
            }
            if (sets.length > 0) {
              params.push(placementId);
              await db.execute([
                { sql: `UPDATE placements SET ${sets.join(', ')} WHERE id = ?`, params },
                ...(await emitFieldOps('placement', placementId, fields))
              ]);
              notifyAll();
            }
            sendJson(200, { ok: true, placementId });
            return;
          }
        }

        sendJson(404, { ok: false, error: 'not_found' });
        return;
      }

      // Serve static `@cure/mobile` PWA bundle
      const distDir = resolveMobileDistDir();
      if (!fs.existsSync(path.join(distDir, 'index.html'))) {
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:32px;background:#1d1b19;color:#eee"><h2>Cure 手机端尚未构建</h2><p>请先运行 <code>npm run build --workspace=@cure/mobile</code>。</p></body>'
        );
        return;
      }

      let relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
      if (!relPath) relPath = 'index.html';
      let absPath = path.resolve(distDir, relPath);
      const relCheck = path.relative(distDir, absPath);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck) || !fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) {
        absPath = path.join(distDir, 'index.html');
      }
      const ext = path.extname(absPath).toLowerCase();
      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': mime,
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
      });
      fs.createReadStream(absPath).pipe(res);
    } catch (err) {
      sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  const listenOnPort = (portToTry: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onErr = (err: NodeJS.ErrnoException) => {
        if (portToTry !== 0 && err.code === 'EADDRINUSE') {
          server.removeListener('error', onErr);
          resolve(listenOnPort(0));
          return;
        }
        reject(err);
      };
      server.once('error', onErr);
      server.listen(portToTry, '0.0.0.0', () => {
        server.removeListener('error', onErr);
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind mobile bridge'));
          return;
        }
        resolve(addr.port);
      });
    });

  const port = await listenOnPort(deps.preferredPort ?? 47821);

  const buildInfo = async (): Promise<MobileBridgeInfo> => {
    const ips = listLanIpv4Addresses();
    const urls = ips.map((ip) => `http://${ip}:${port}/?pair=${pairToken}`);
    const primaryUrl = urls[0]!;
    const qrSvg = await QRCode.toString(primaryUrl, {
      type: 'svg',
      margin: 1,
      width: 220,
      color: { dark: '#1d1b19', light: '#ffffff' }
    });
    const distDir = resolveMobileDistDir();
    return {
      running: true,
      port,
      url: primaryUrl,
      urls,
      qrSvg,
      connectedClients: sseClients.size,
      mobileDistReady: fs.existsSync(path.join(distDir, 'index.html'))
    };
  };

  return {
    getInfo: buildInfo,
    broadcastChange,
    rotateToken: async () => {
      pairToken = crypto.randomBytes(20).toString('hex');
      for (const res of [...sseClients]) {
        try {
          res.end();
        } catch {
          // ignore
        }
        sseClients.delete(res);
      }
      return buildInfo();
    },
    close: async () => {
      clearInterval(keepaliveTimer);
      for (const res of [...sseClients]) {
        try {
          res.end();
        } catch {
          // ignore
        }
        sseClients.delete(res);
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

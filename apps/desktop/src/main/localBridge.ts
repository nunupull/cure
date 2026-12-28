/**
 * Local loopback HTTP bridge for CLI, MCP & built-in AI assistant (RFC-001 §4.4):
 * - Binds strictly to 127.0.0.1 on an ephemeral port with `0o600` token + `timingSafeEqual`
 * - Rejects requests containing an `Origin` header to block browser CSRF / DNS rebinding
 * - Appends causal `yjs_updates` + `sync_outbox` `yjs_update` ops on `createLeaf` / `updateLeaf`
 * - Extends `@cure/core` operations with `search_sources` (`source_fts` + `@citekey`) & `get_source_annotations`
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import * as Y from 'yjs';
import {
  AgentBudget,
  CURE_OPERATIONS_MAP,
  HlcClock,
  assembleManuscriptMarkdown,
  buildBacklinksIndex,
  buildFtsMatchQuery,
  createAcademicYjsCodec,
  extractSourceBibMeta,
  extractTitleFromMarkdown,
  generateKeyBetween,
  invokeOperation,
  markdownToPlainText,
  normalizeTag,
  operationsToMcpTools,
  operationsToOpenAiTools,
  projectDeskToManuscript,
  restoreFtsText,
  type Desk,
  type Folio,
  type Leaf,
  type LeafActor,
  type OperationAdapter,
  type Placement,
  type Source,
  type Thread
} from '@cure/core';
import type { SqlitePool } from './db/pool';
import { buildUpsertSearchFtsStmts } from './db/searchFtsHelper';
import { normalizeSourceKind } from './vaultRepository';

const academicYjsCodec = createAcademicYjsCodec(Y);

export interface LocalBridgeHandle {
  port: number;
  tokenFile: string;
  close: () => Promise<void>;
}

export interface GroundedSourceSearchItem {
  sourceId: string;
  title: string;
  kind: string;
  citekey: string;
  author: string;
  year: string;
  page: number;
  snippet: string;
}

export interface ExtendedMainOperationAdapter extends OperationAdapter {
  searchSources?: (query: string, limit?: number) => Promise<GroundedSourceSearchItem[]>;
  getSourceAnnotations?: (
    sourceId: string,
    page?: number
  ) => Promise<{
    source: {
      id: string;
      title: string;
      kind: string;
      citekey: string;
      author: string;
      year: string;
      pageCount: number;
    } | null;
    annotations: Array<{
      id: string;
      kind: string;
      page: number;
      quote: string;
      note: string;
      color: string;
      leafId: string | null;
    }>;
  }>;
}

const EXTRA_SOURCE_TOOLS_SPEC = [
  {
    name: 'search_sources',
    description:
      '在书摘库（PDF 全文页、Word/EPUB/PPT/Excel/网页剪藏正文、批注摘录及 @citekey 学术题录）中检索匹配的文献页码、引用键（citekey）与摘录片段，用于撰写带 [@citekey, p. 页码] 的准确学术引用。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词、作者、标题或 @citekey' },
        limit: { type: 'number', default: 12, description: '返回条数上限（1–30）' }
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'get_source_annotations',
    description:
      '按 sourceId 获取指定文献的题录元数据（含 @citekey、作者、年份）及全部（或指定页码）高亮与批注摘录。',
    parameters: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '文献资料 ID（sourceId）' },
        page: { type: 'number', description: '可选：仅过滤指定 PDF 页码的批注' }
      },
      required: ['sourceId'],
      additionalProperties: false
    }
  }
] as const;

export function getExtendedOpenAiTools() {
  return [
    ...operationsToOpenAiTools(),
    ...EXTRA_SOURCE_TOOLS_SPEC.map((t) => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.parameters }
    }))
  ];
}

export function getExtendedMcpTools() {
  return [
    ...operationsToMcpTools(),
    ...EXTRA_SOURCE_TOOLS_SPEC.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.parameters
    }))
  ];
}

export function getExtendedOperationKind(name: string): 'read' | 'write' {
  return CURE_OPERATIONS_MAP.get(name)?.kind ?? 'read';
}

export async function invokeExtendedOperation(
  name: string,
  rawArgs: unknown,
  ctx: { actor: LeafActor; adapter: ExtendedMainOperationAdapter },
  budget?: AgentBudget
): Promise<unknown> {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
  if (name === 'search_sources' && ctx.adapter.searchSources) {
    const query = String(args.query ?? '').trim();
    if (!query) throw new Error('search_sources 缺少 query 参数');
    const limit = Math.max(1, Math.min(30, Math.floor(Number(args.limit) || 12)));
    return ctx.adapter.searchSources(query, limit);
  }
  if (name === 'get_source_annotations' && ctx.adapter.getSourceAnnotations) {
    const sourceId = String(args.sourceId ?? '').trim();
    if (!sourceId) throw new Error('get_source_annotations 缺少 sourceId 参数');
    const page =
      args.page !== undefined && args.page !== null ? Math.max(0, Math.floor(Number(args.page) || 0)) : undefined;
    return ctx.adapter.getSourceAnnotations(sourceId, page);
  }
  return invokeOperation(name, rawArgs, ctx, budget);
}

export function resolveLocalCliMcpEntryPath(
  baseDir = __dirname,
  resourcesDir = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
): string {
  if (resourcesDir) {
    const bundled = path.join(resourcesDir, 'cli-dist', 'index.mjs');
    if (fs.existsSync(bundled)) return bundled;
  }
  const candidates = [
    path.resolve(baseDir, '../../../packages/cli/dist/index.mjs'),
    path.resolve(baseDir, '../../../../packages/cli/dist/index.mjs'),
    path.resolve(process.cwd(), 'packages/cli/dist/index.mjs')
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

export function safeTokenEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) { req.destroy(); reject(new Error('Request body too large')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>); }
      catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function mapSourceRow(r: Record<string, unknown>): Source {
  return {
    id: String(r.id),
    kind: normalizeSourceKind(r.kind),
    title: String(r.title ?? ''),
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
    deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  };
}

export function createMainOperationAdapter(deps: {
  getPool: () => SqlitePool;
  getMainWindow: () => BrowserWindow | null;
  notifyExternalChange: () => void;
  tickHlc?: () => Promise<string>;
}): ExtendedMainOperationAdapter {
  let fallbackClock: HlcClock | null = null;
  const nextHlc = async (): Promise<string> => {
    if (deps.tickHlc) return deps.tickHlc();
    const db = deps.getPool();
    if (!fallbackClock) {
      const meta = await db.queryOnWriter<{ value: string }>("SELECT value FROM vault_meta WHERE key = 'device_id'");
      fallbackClock = new HlcClock(meta[0]?.value || 'main-bridge');
    }
    const maxRows = await db.queryOnWriter<{ max_hlc: string | null }>('SELECT MAX(hlc) AS max_hlc FROM field_clocks');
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

  const buildCausalYjsStmts = async (
    db: SqlitePool,
    leafId: string,
    nextMarkdown: string,
    now: number
  ): Promise<Array<{ sql: string; params: unknown[] }>> => {
    const [snaps, updates] = await Promise.all([
      db.queryOnWriter<{ snapshot_blob: Uint8Array }>(
        'SELECT snapshot_blob FROM yjs_snapshots WHERE leaf_id = ?',
        [leafId]
      ),
      db.queryOnWriter<{ update_blob: Uint8Array }>(
        'SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC',
        [leafId]
      )
    ]);
    const snapshot = snaps[0]?.snapshot_blob ? new Uint8Array(snaps[0].snapshot_blob) : null;
    const existing = updates.filter((r) => Boolean(r.update_blob)).map((r) => new Uint8Array(r.update_blob));
    const delta = academicYjsCodec.buildMarkdownYjsUpdate(existing, nextMarkdown, { snapshot });
    const clientOpId = crypto.randomUUID();
    const hlc = await nextHlc();
    return [
      {
        sql: 'INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
        params: [leafId, delta, clientOpId, now]
      },
      {
        sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
              VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?)`,
        params: [clientOpId, hlc, leafId, delta, now]
      }
    ];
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
      id: String(dr.id), title: String(dr.title), flowMode: dr.flow_mode === 'curated' ? 'curated' : 'spatial',
      parentDeskId: dr.parent_desk_id ? String(dr.parent_desk_id) : null,
      viewport: safeJson(dr.viewport_json, { x: 40, y: 20, zoom: 0.9 }),
      createdAt: Number(dr.created_at), updatedAt: Number(dr.updated_at), deletedAtHlc: null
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
      const rows = await deps.getPool().query<{ id: string; title: string; flow_mode: string; cnt: number }>(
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
            placementId: p.id, leafId: p.leafId, folioId: p.folioId, flowRole: p.flowRole, tint: p.tint,
            x: p.x, y: p.y, title: l?.title ?? '', kind: l?.kind ?? 'note',
            createdBy: l?.createdBy ?? 'user', excerpt: (l?.plainText ?? '').slice(0, 140)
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
      const safeLim = Math.max(1, Math.min(100, Math.floor(Number(limit) || 12)));
      const rows = await deps.getPool().query<{ leaf_id: string; title: string; snip: string }>(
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
          LIMIT ?`,
        [match, safeLim + 12, safeLim]
      );
      return rows.map((r) => ({ leafId: r.leaf_id, title: r.title, snippet: restoreFtsText(r.snip ?? '') }));
    },

    getLeaf: async (leafId) => {
      const rows = await deps.getPool().queryOnWriter<Record<string, unknown>>('SELECT * FROM leaves WHERE deleted_at_hlc IS NULL');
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
        ...buildUpsertSearchFtsStmts(leafId, title, plainText),
        ...(await buildCausalYjsStmts(db, leafId, input.contentMd, now)),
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
      const rows = await db.queryOnWriter<Record<string, unknown>>(
        'SELECT * FROM leaves WHERE id = ? AND deleted_at_hlc IS NULL',
        [input.leafId]
      );
      if (!rows[0]) return { ok: false, leafId: input.leafId };
      const cur = mapLeaf(rows[0]);
      const contentMd = input.contentMd ?? cur.contentMd;
      const plainText = input.contentMd !== undefined ? markdownToPlainText(contentMd) : cur.plainText;
      const title =
        input.title?.trim() || (input.contentMd !== undefined ? extractTitleFromMarkdown(contentMd, cur.title) : cur.title);
      const tags = input.tags !== undefined ? [...new Set(input.tags.map(normalizeTag).filter(Boolean))] : cur.tags;
      const status = input.status ?? cur.status;
      const updatedAt = Date.now();
      const stmts: Array<{ sql: string; params: unknown[] }> = [
        {
          sql: 'UPDATE leaves SET title = ?, plain_text = ?, content_md = ?, tags_json = ?, status = ?, updated_at = ? WHERE id = ?',
          params: [title, plainText, contentMd, JSON.stringify(tags), status, updatedAt, input.leafId]
        },
        ...(input.contentMd !== undefined ? await buildCausalYjsStmts(db, input.leafId, contentMd, updatedAt) : []),
        ...buildUpsertSearchFtsStmts(input.leafId, title, plainText),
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
      const rows = await deps.getPool().query<Record<string, unknown>>(
        `SELECT s.*,
                (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id AND a.deleted_at_hlc IS NULL) AS cnt
           FROM sources s WHERE s.deleted_at_hlc IS NULL ORDER BY s.updated_at DESC`
      );
      return rows.map((r) => {
        const bib = extractSourceBibMeta(mapSourceRow(r));
        return {
          id: String(r.id),
          kind: String(r.kind),
          title: String(r.title),
          citekey: bib.citekey,
          author: bib.authorText,
          year: bib.year,
          pageCount: Number(r.page_count),
          annotationCount: Number(r.cnt)
        };
      });
    },

    searchSources: async (query, limit = 12) => {
      const db = deps.getPool();
      const safeLimit = Math.max(1, Math.min(30, Math.floor(limit)));
      const raw = String(query ?? '').trim();
      if (!raw) return [];
      const cleanKey = raw.replace(/^[@[]+/, '').replace(/\].*$/, '').trim().toLowerCase();

      const allSrcRows = await db.query<Record<string, unknown>>(
        'SELECT * FROM sources WHERE deleted_at_hlc IS NULL ORDER BY updated_at DESC'
      );
      const srcById = new Map<string, { src: Source; bib: ReturnType<typeof extractSourceBibMeta> }>();
      for (const r of allSrcRows) {
        const src = mapSourceRow(r);
        srcById.set(src.id, { src, bib: extractSourceBibMeta(src) });
      }

      const seen = new Set<string>();
      const out: GroundedSourceSearchItem[] = [];
      const pushHit = (sid: string, page: number, snippet: string): void => {
        const entry = srcById.get(sid);
        if (!entry) return;
        const key = `${sid}:${page}`;
        if (seen.has(key) || out.length >= safeLimit) return;
        seen.add(key);
        out.push({
          sourceId: sid,
          title: entry.src.title,
          kind: entry.src.kind,
          citekey: entry.bib.citekey,
          author: entry.bib.authorText,
          year: entry.bib.year,
          page,
          snippet
        });
      };

      const match = buildFtsMatchQuery(raw.replace(/^@/, ''));
      if (match) {
        const ftsRows = await db.query<{ source_id: string; page: string | number; snip: string }>(
          `SELECT s.id AS source_id, CAST(source_fts.page AS INTEGER) AS page,
                  replace(snippet(source_fts, 3, '[[', ']]', '…', 24), 'ㅤ', '') AS snip
             FROM source_fts JOIN sources s ON s.id = source_fts.source_id
            WHERE source_fts MATCH ? AND s.deleted_at_hlc IS NULL
            ORDER BY bm25(source_fts, 0.0, 0.0, 4.0, 1.0) ASC LIMIT ?`,
          [match, safeLimit * 2]
        );
        for (const r of ftsRows) {
          pushHit(
            String(r.source_id),
            Math.max(0, Number.parseInt(String(r.page), 10) || 0),
            restoreFtsText(r.snip ?? '')
          );
        }
      }

      if (cleanKey && out.length < safeLimit) {
        for (const [sid, { src, bib }] of srcById) {
          const hay = `${bib.citekey} ${bib.title} ${bib.authorText} ${bib.year} ${bib.doi}`.toLowerCase();
          if (hay.includes(cleanKey)) {
            pushHit(sid, 0, src.excerpt || `${bib.authorText} (${bib.year}) ${bib.containerTitle}`.trim());
          }
        }
      }
      return out;
    },

    getSourceAnnotations: async (sourceId, page) => {
      const db = deps.getPool();
      const sRows = await db.query<Record<string, unknown>>(
        'SELECT * FROM sources WHERE id = ? AND deleted_at_hlc IS NULL LIMIT 1',
        [sourceId]
      );
      if (!sRows[0]) return { source: null, annotations: [] };
      const src = mapSourceRow(sRows[0]);
      const bib = extractSourceBibMeta(src);
      const aRows =
        page !== undefined
          ? await db.query<Record<string, unknown>>(
              'SELECT * FROM annotations WHERE source_id = ? AND page = ? AND deleted_at_hlc IS NULL ORDER BY sort_key ASC',
              [sourceId, page]
            )
          : await db.query<Record<string, unknown>>(
              'SELECT * FROM annotations WHERE source_id = ? AND deleted_at_hlc IS NULL ORDER BY sort_key ASC',
              [sourceId]
            );
      return {
        source: {
          id: src.id,
          title: src.title,
          kind: src.kind,
          citekey: bib.citekey,
          author: bib.authorText,
          year: bib.year,
          pageCount: src.pageCount
        },
        annotations: aRows.map((a) => ({
          id: String(a.id),
          kind: String(a.kind),
          page: Number(a.page ?? 0),
          quote: String(a.quote ?? ''),
          note: String(a.note ?? ''),
          color: String(a.color ?? 'amber'),
          leafId: a.leaf_id ? String(a.leaf_id) : null
        }))
      };
    },

    captureScreenshot: async () => {
      const win = deps.getMainWindow();
      if (!win || win.isDestroyed()) return { available: false, note: '桌面窗口未打开' };
      const img = await win.webContents.capturePage();
      return { available: true, mime: 'image/png', base64: img.toPNG().toString('base64') };
    }
  };
}

export async function startLocalBridge(
  userDataPath: string,
  adapter: ExtendedMainOperationAdapter
): Promise<LocalBridgeHandle> {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenFile = path.join(userDataPath, 'cure-bridge.json');
  fs.mkdirSync(userDataPath, { recursive: true });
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
        send(200, { operations: getExtendedMcpTools() });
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
        const result = await invokeExtendedOperation(opMatch[1]!, args, { actor, adapter });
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
      if (!addr || typeof addr === 'string') { reject(new Error('Failed to bind local bridge port')); return; }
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
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tokenFile, { force: true });
    }
  };
}

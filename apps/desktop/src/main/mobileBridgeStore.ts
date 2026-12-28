/**
 * SQLite WAL mutation handlers for Cure LAN Mobile Bridge (`mobileBridge.ts`).
 * Read queries & semantic auto-filing live in `mobileBridgeQueries.ts`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as Y from 'yjs';
import {
  classifyFile,
  createAcademicYjsCodec,
  extractTitleFromMarkdown,
  formatFileSize,
  generateKeyBetween,
  markdownToPlainText,
  normalizeTag,
  tokenizeForFts,
  type LeafAssetData
} from '@cure/core';
import type { SqlitePool } from './db/pool';
import { recordLeafRevision, resolveLeafHistoryPath } from './leafHistory';
import {
  computeMobileTidyPosition,
  emitMobileFieldOps,
  loadMobileSnapshot,
  lookupMobileBlobMime,
  pickMobileAutoFolio,
  resolveMobileDefaultDeskId,
  safeMobileJson,
  searchMobileLeaves
} from './mobileBridgeQueries';
import { compactLeafYjsUpdatesInDb, loadLeafYjsChunksInDb } from './syncRepository';

const academicYjs = createAcademicYjsCodec(Y);

export interface MobileStoreDeps {
  getPool: () => SqlitePool;
  blobsDir: string;
  tickHlc: () => Promise<string>;
  notifyAll: () => void;
}

export function createMobileBridgeStore(deps: MobileStoreDeps) {
  const vaultDir = path.dirname(path.resolve(deps.blobsDir));
  const emitFieldOps = (
    entityType: string,
    entityId: string,
    fields: Record<string, unknown>
  ) => emitMobileFieldOps(deps.tickHlc, entityType, entityId, fields);

  const createDesk = async (rawTitle: unknown) => {
    const title = String(rawTitle ?? '').trim() || '新白板';
    const deskId = `desk-${crypto.randomUUID()}`;
    const now = Date.now();
    const viewport = { x: 80, y: 40, zoom: 0.9 };
    await deps.getPool().execute([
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
    deps.notifyAll();
    return { ok: true, deskId, title };
  };

  const captureCard = async (
    body: Record<string, unknown>
  ): Promise<{ status: number; payload: Record<string, unknown> }> => {
    const db = deps.getPool();
    const rawContent = String(body.contentMd ?? '').trim();
    if (!rawContent) {
      return { status: 400, payload: { ok: false, error: '内容不能为空' } };
    }
    const deskId = await resolveMobileDefaultDeskId(db, body.deskId);
    if (!deskId) {
      return { status: 404, payload: { ok: false, error: '未找到可用白板' } };
    }

    const attachToPlacementId =
      typeof body.attachToPlacementId === 'string' && body.attachToPlacementId.trim()
        ? body.attachToPlacementId.trim()
        : null;
    const requestedFolioId =
      typeof body.folioId === 'string' && body.folioId.trim() ? body.folioId.trim() : null;
    const sourceId =
      typeof body.sourceId === 'string' && body.sourceId.trim() ? body.sourceId.trim() : null;
    const sourcePage =
      typeof body.sourcePage === 'number' && Number.isFinite(body.sourcePage)
        ? Math.floor(body.sourcePage)
        : null;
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
      }>('SELECT folio_id, x, y, width FROM placements WHERE id = ? AND deleted_at_hlc IS NULL', [
        attachToPlacementId
      ]);
      if (targetRows[0]) {
        targetFolioId = targetRows[0].folio_id;
        targetX = Math.round(targetRows[0].x + targetRows[0].width + 44);
        targetY = Math.round(targetRows[0].y + 12);
      }
    } else if (!targetFolioId && body.autoFile !== false) {
      const picked = await pickMobileAutoFolio(db, deskId, rawContent);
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

    const pos = await computeMobileTidyPosition(db, deskId, targetFolioId);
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
    const yjsDelta = academicYjs.buildMarkdownYjsUpdate([], rawContent, { origin: 'mobile-lan' });
    const yjsHlc = await deps.tickHlc();
    const yjsOpId = crypto.randomUUID();

    const stmts: Array<{ sql: string; params: unknown[] }> = [
      {
        sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, 'note', ?, ?, NULL, NULL, 'user', 'note', '', '{}', ?, ?, NULL)`,
        params: [leafId, title, plainText, rawContent, JSON.stringify(tags), sourceId, sourcePage, now, now]
      },
      {
        sql: 'INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
        params: [leafId, Buffer.from(yjsDelta), yjsOpId, now]
      },
      {
        sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
              VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?)`,
        params: [yjsOpId, yjsHlc, leafId, Buffer.from(yjsDelta), now]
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
        ...(sourceId ? { sourceId } : {}),
        ...(sourcePage !== null ? { sourcePage } : {}),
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
    deps.notifyAll();
    return {
      status: 200,
      payload: {
        ok: true,
        leafId,
        placementId,
        deskId,
        folioId: targetFolioId,
        folioTitle: targetFolioTitle,
        autoFiled
      }
    };
  };

  const uploadBlobCard = async (
    body: Record<string, unknown>
  ): Promise<{ status: number; payload: Record<string, unknown> }> => {
    const db = deps.getPool();
    const filename = path.basename(String(body.filename ?? 'photo.jpg').trim()) || 'photo.jpg';
    const mime = String(body.mime ?? 'application/octet-stream');
    const base64 = String(body.base64 ?? '');
    if (!base64) {
      return { status: 400, payload: { ok: false, error: '缺少文件内容' } };
    }
    const bytes = Buffer.from(base64, 'base64');
    const blobId = crypto.createHash('sha256').update(bytes).digest('hex');
    fs.mkdirSync(deps.blobsDir, { recursive: true });
    const targetPath = path.join(deps.blobsDir, blobId);
    if (!fs.existsSync(targetPath)) {
      fs.writeFileSync(targetPath, bytes);
    }

    const deskId = await resolveMobileDefaultDeskId(db, body.deskId);
    if (!deskId) {
      return { status: 404, payload: { ok: false, error: '未找到可用白板' } };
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
      : await pickMobileAutoFolio(db, deskId, `${title} ${caption}`);
    const pos = await computeMobileTidyPosition(db, deskId, picked.folioId);

    await db.execute([
      {
        sql: `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
              VALUES (?, ?, ?, ?, 0, 1, ?)
              ON CONFLICT(blob_id) DO UPDATE SET
                local_present = 1,
                filename = excluded.filename`,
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
    deps.notifyAll();
    return {
      status: 200,
      payload: {
        ok: true,
        blobId,
        leafId,
        placementId,
        folioId: picked.folioId,
        folioTitle: picked.folioTitle
      }
    };
  };

  const patchLeaf = async (
    leafId: string,
    body: Record<string, unknown>
  ): Promise<{ status: number; payload: Record<string, unknown> }> => {
    const db = deps.getPool();
    const rows = await db.queryOnWriter<Record<string, unknown>>(
      'SELECT * FROM leaves WHERE id = ? AND deleted_at_hlc IS NULL',
      [leafId]
    );
    if (!rows[0]) {
      return { status: 404, payload: { ok: false, error: 'leaf_not_found' } };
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
      : safeMobileJson<string[]>(rows[0].tags_json, []);
    const updatedAt = Date.now();
    try {
      if (!fs.existsSync(resolveLeafHistoryPath(vaultDir, leafId)) && (curTitle.trim() || curMd.trim())) {
        await recordLeafRevision({
          vaultDir,
          leafId,
          title: curTitle,
          contentMd: curMd,
          source: 'edit',
          deviceId: 'desktop-baseline'
        });
      }
    } catch {
      // non-fatal history baseline guard
    }

    const { snapshot, updates } = await loadLeafYjsChunksInDb(db, leafId);
    const yjsDelta = academicYjs.buildMarkdownYjsUpdate(updates, contentMd, {
      snapshot,
      origin: 'mobile-lan'
    });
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
    try {
      await recordLeafRevision({
        vaultDir,
        leafId,
        title,
        contentMd,
        source: 'edit',
        deviceId: 'mobile-lan',
        createdAt: updatedAt
      });
      await compactLeafYjsUpdatesInDb(db, leafId);
    } catch {
      // non-fatal post-save history/compaction guard
    }
    deps.notifyAll();
    return { status: 200, payload: { ok: true, leafId, title } };
  };

  const attachAside = async (
    placementId: string,
    targetPlacementIdRaw: unknown
  ): Promise<{ status: number; payload: Record<string, unknown> }> => {
    const targetPlacementId = String(targetPlacementIdRaw ?? '').trim();
    if (!targetPlacementId || targetPlacementId === placementId) {
      return { status: 400, payload: { ok: false, error: 'invalid_target' } };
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
      return { status: 404, payload: { ok: false, error: 'placement_not_found' } };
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
    deps.notifyAll();
    return { status: 200, payload: { ok: true, placementId, targetPlacementId, threadId } };
  };

  const reorderPlacement = async (
    placementId: string,
    body: Record<string, unknown>
  ): Promise<{ status: number; payload: Record<string, unknown> }> => {
    const db = deps.getPool();
    const srcRows = await db.queryOnWriter<{ desk_id: string; folio_id: string | null }>(
      'SELECT desk_id, folio_id FROM placements WHERE id = ? AND deleted_at_hlc IS NULL',
      [placementId]
    );
    if (!srcRows[0]) {
      return { status: 404, payload: { ok: false, error: 'placement_not_found' } };
    }
    const deskId = srcRows[0].desk_id;
    const afterId = typeof body.afterPlacementId === 'string' ? body.afterPlacementId : null;
    const beforeId = typeof body.beforePlacementId === 'string' ? body.beforePlacementId : null;
    const targetFolioId =
      body.folioId !== undefined ? (body.folioId ? String(body.folioId) : null) : srcRows[0].folio_id;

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
    deps.notifyAll();
    return { status: 200, payload: { ok: true, placementId, orderKey, folioId: targetFolioId } };
  };

  const deletePlacement = async (placementId: string) => {
    const hlcDel = await deps.tickHlc();
    await deps.getPool().execute([
      { sql: 'UPDATE placements SET deleted_at_hlc = ? WHERE id = ?', params: [hlcDel, placementId] },
      ...(await emitFieldOps('placement', placementId, { deletedAtHlc: hlcDel }))
    ]);
    deps.notifyAll();
    return { status: 200, payload: { ok: true, placementId } };
  };

  const patchPlacement = async (
    placementId: string,
    body: Record<string, unknown>
  ): Promise<{ status: number; payload: Record<string, unknown> }> => {
    const db = deps.getPool();
    const rows = await db.queryOnWriter<{ desk_id: string; folio_id: string | null }>(
      'SELECT desk_id, folio_id FROM placements WHERE id = ? AND deleted_at_hlc IS NULL',
      [placementId]
    );
    if (!rows[0]) {
      return { status: 404, payload: { ok: false, error: 'placement_not_found' } };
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
        const pos = await computeMobileTidyPosition(db, rows[0].desk_id, nextFolioId);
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
      deps.notifyAll();
    }
    return { status: 200, payload: { ok: true, placementId } };
  };

  return {
    emitFieldOps,
    loadSnapshot: () => loadMobileSnapshot(deps.getPool()),
    searchLeaves: (q: string) => searchMobileLeaves(deps.getPool(), q),
    lookupBlobMime: (blobId: string) => lookupMobileBlobMime(deps.getPool(), blobId),
    createDesk,
    captureCard,
    uploadBlobCard,
    patchLeaf,
    attachAside,
    reorderPlacement,
    deletePlacement,
    patchPlacement
  };
}

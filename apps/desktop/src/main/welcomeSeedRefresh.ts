/**
 * Vault seeding & non-destructive legacy welcome-desk refresh for Cure Desktop (`SqlitePool`).
 */

import crypto from 'node:crypto';
import { createWelcomeSeed, tokenizeForFts } from '@cure/core';
import type { SqlitePool } from './db/pool';

export const WELCOME_SEED_VERSION = '5';

export async function refreshUntouchedLegacyWelcomeSeed(
  db: SqlitePool,
  meta: Map<string, string>
): Promise<void> {
  if (meta.get('welcome_seed_version') === WELCOME_SEED_VERSION) return;

  const now = Date.now();
  const fresh = createWelcomeSeed(now);
  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  let refreshedAnyWelcomeRow = false;

  const legacyDeskTitles = new Set([
    '欢迎来到 Cure · 空间与文卷',
    '欢迎来到 Cure · 无限白板与长文',
    '欢迎来到 Cure · 无限白板与笔记',
    '欢迎来到 Cure'
  ]);
  const deskRows = await db.queryOnWriter<{ id: string; title: string }>(
    `SELECT id, title FROM desks WHERE id = 'desk-welcome' AND deleted_at_hlc IS NULL`
  );
  const hasWelcomeDesk = Boolean(deskRows[0]);
  if (deskRows[0] && legacyDeskTitles.has(deskRows[0].title.trim())) {
    if (deskRows[0].title !== fresh.desk.title) {
      stmts.push({
        sql: 'UPDATE desks SET title = ?, updated_at = ? WHERE id = ?',
        params: [fresh.desk.title, now, fresh.desk.id]
      });
    }
    refreshedAnyWelcomeRow = true;
  }

  const legacyFolioTitles: Record<string, Set<string>> = {
    'folio-intro': new Set([
      '一、理念：空间与长文的统一',
      '一、无限白板与长文',
      '一、无限白板与笔记',
      '开始使用',
      '一、核心玩法：白板、笔记与万能素材'
    ]),
    'folio-craft': new Set([
      '二、编次与日常顺手度',
      '二、文脉与快捷键',
      '二、排序规则与快捷键',
      '排序与操作',
      '二、排序规则、工作区与操作指南'
    ])
  };
  const folioRows = await db.queryOnWriter<{ id: string; title: string }>(
    `SELECT id, title FROM folios WHERE id IN ('folio-intro', 'folio-craft') AND deleted_at_hlc IS NULL`
  );
  const freshFoliosById = new Map(fresh.folios.map((f) => [f.id, f]));
  const matchedFolioIds = new Set<string>();
  for (const row of folioRows) {
    const allowed = legacyFolioTitles[row.id];
    const next = freshFoliosById.get(row.id);
    if (allowed && next && allowed.has(row.title.trim())) {
      matchedFolioIds.add(row.id);
      refreshedAnyWelcomeRow = true;
      stmts.push({
        sql: 'UPDATE folios SET title = ?, x = ?, y = ?, width = ?, height = ? WHERE id = ?',
        params: [next.title, next.x, next.y, next.width, next.height, row.id]
      });
    }
  }

  const legacyLeafMatchers: Record<string, RegExp> = {
    'leaf-welcome-1': /^#{1,3}\s*(散则为笺，聚则为卷|在白板上理清思路|白板与笔记同步|四视图实时同步)/,
    'leaf-welcome-2': /^#{1,3}\s*(改一处，处处零延迟同步|一处修改，各视图实时同步|任意内容都能放进白板|任意文件与链接)/,
    'leaf-welcome-aside': /^(\*\*)?(设计注记|眉批示例|侧边旁注说明|旁注卡片)(\*\*)?/,
    'leaf-welcome-3': /^#{1,3}\s*(文脉与双模排序|顺序线与双模排序|排序与连线|连线、分组与笔记排序)/,
    'leaf-welcome-4': /^#{1,3}\s*(快捷键与手势速览|细节与快捷键|快捷键与操作速览|常用操作|快捷键、多视图工作区与本地同步)/
  };
  const leafRows = await db.queryOnWriter<{ id: string; content_md: string }>(
    `SELECT id, content_md FROM leaves
     WHERE id IN ('leaf-welcome-1', 'leaf-welcome-2', 'leaf-welcome-aside', 'leaf-welcome-3', 'leaf-welcome-4')
       AND deleted_at_hlc IS NULL`
  );
  const freshLeavesById = new Map(fresh.leaves.map((l) => [l.id, l]));
  const refreshedLeafIds = new Set<string>();
  for (const row of leafRows) {
    const matcher = legacyLeafMatchers[row.id];
    const next = freshLeavesById.get(row.id);
    const trimmed = row.content_md.trim();
    if (matcher && next && trimmed.length <= 800 && matcher.test(trimmed)) {
      refreshedLeafIds.add(row.id);
      refreshedAnyWelcomeRow = true;
      stmts.push(
        {
          sql: `UPDATE leaves
                SET title = ?, plain_text = ?, content_md = ?, tags_json = ?, status = ?, updated_at = ?
                WHERE id = ?`,
          params: [
            next.title,
            next.plainText,
            next.contentMd,
            JSON.stringify(next.tags),
            next.status,
            now,
            row.id
          ]
        },
        {
          sql: 'DELETE FROM yjs_updates WHERE leaf_id = ?',
          params: [row.id]
        },
        {
          sql: 'DELETE FROM search_fts WHERE leaf_id = ?',
          params: [row.id]
        },
        {
          sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
          params: [row.id, tokenizeForFts(next.title), tokenizeForFts(next.plainText)]
        }
      );
    }
  }

  const threadRows = await db.queryOnWriter<{ id: string; label: string }>(
    `SELECT id, label FROM threads WHERE id = 'thread-ref-aside' AND deleted_at_hlc IS NULL`
  );
  if (threadRows[0] && threadRows[0].label.trim() === '眉批') {
    stmts.push({
      sql: 'UPDATE threads SET label = ? WHERE id = ?',
      params: ['旁注', 'thread-ref-aside']
    });
  }

  if (hasWelcomeDesk && refreshedAnyWelcomeRow) {
    const freshPlacesByLeafId = new Map(fresh.placements.map((p) => [p.leafId, p]));
    for (const lid of refreshedLeafIds) {
      const p = freshPlacesByLeafId.get(lid);
      if (!p) continue;
      stmts.push({
        sql: `UPDATE placements
              SET folio_id = ?, x = ?, y = ?, width = ?, height = ?, is_auto_height = 1, is_folded = 0
              WHERE id = ? AND desk_id = 'desk-welcome' AND deleted_at_hlc IS NULL`,
        params: [p.folioId, p.x, p.y, p.width, p.height, p.id]
      });
    }

    const pgLeaf = freshLeavesById.get('leaf-welcome-playground');
    const pgPlace = fresh.placements.find((p) => p.id === 'place-playground');
    if (pgLeaf && pgPlace && matchedFolioIds.has('folio-craft')) {
      const existingPg = await db.queryOnWriter<{ id: string }>(
        `SELECT id FROM leaves WHERE id = 'leaf-welcome-playground'`
      );
      if (existingPg.length === 0) {
        stmts.push(
          {
            sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            params: [
              pgLeaf.id, pgLeaf.title, pgLeaf.plainText, pgLeaf.contentMd, JSON.stringify(pgLeaf.tags), pgLeaf.status,
              pgLeaf.sourceId, pgLeaf.sourcePage, pgLeaf.sourceAnnotationId, pgLeaf.daybookDate,
              pgLeaf.createdBy, pgLeaf.kind, pgLeaf.widgetCode, JSON.stringify(pgLeaf.widgetData),
              pgLeaf.createdAt, pgLeaf.updatedAt, pgLeaf.deletedAtHlc
            ]
          },
          {
            sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
            params: [pgLeaf.id, tokenizeForFts(pgLeaf.title), tokenizeForFts(pgLeaf.plainText)]
          }
        );
      }
      const existingPgPlace = await db.queryOnWriter<{ id: string }>(
        `SELECT id FROM placements WHERE id = 'place-playground'`
      );
      if (existingPgPlace.length === 0) {
        stmts.push({
          sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            pgPlace.id, pgPlace.deskId, pgPlace.leafId, pgPlace.folioId, pgPlace.x, pgPlace.y, pgPlace.width, pgPlace.height,
            pgPlace.isAutoHeight ? 1 : 0, pgPlace.isFolded ? 1 : 0, pgPlace.tint, pgPlace.flowRole,
            pgPlace.orderKey, pgPlace.bridgeNote, pgPlace.headingShift, pgPlace.zIndex, pgPlace.deletedAtHlc
          ]
        });
      }
    }

    const galleryBox = { minX: 16, minY: 16, maxX: 1300, maxY: 896 };
    const overlapsGallery = (x: number, y: number, w: number, h: number): boolean =>
      x < galleryBox.maxX && x + w > galleryBox.minX && y < galleryBox.maxY && y + h > galleryBox.minY;

    const builtInFolioIds = new Set(['folio-intro', 'folio-craft']);
    const builtInPlaceIds = new Set(['place-1', 'place-2', 'place-aside', 'place-3', 'place-4', 'place-playground']);

    const otherFolios = await db.queryOnWriter<{ id: string; x: number; y: number; width: number; height: number }>(
      `SELECT id, x, y, width, height FROM folios WHERE desk_id = 'desk-welcome' AND deleted_at_hlc IS NULL`
    );
    const otherPlaces = await db.queryOnWriter<{
      id: string;
      folio_id: string | null;
      x: number;
      y: number;
      width: number;
      height: number;
    }>(
      `SELECT id, folio_id, x, y, width, height FROM placements WHERE desk_id = 'desk-welcome' AND deleted_at_hlc IS NULL`
    );

    let parkY = 36;
    const parkX = 1350;
    const movedFolioDeltas = new Map<string, { dx: number; dy: number }>();

    for (const f of otherFolios) {
      if (builtInFolioIds.has(f.id)) continue;
      if (overlapsGallery(f.x, f.y, f.width, f.height)) {
        const dx = parkX - f.x;
        const dy = parkY - f.y;
        movedFolioDeltas.set(f.id, { dx, dy });
        stmts.push({
          sql: 'UPDATE folios SET x = ?, y = ? WHERE id = ?',
          params: [parkX, parkY, f.id]
        });
        parkY += Math.max(160, f.height) + 28;
      }
    }

    for (const p of otherPlaces) {
      if (builtInPlaceIds.has(p.id)) continue;
      if (p.folio_id && movedFolioDeltas.has(p.folio_id)) {
        const d = movedFolioDeltas.get(p.folio_id)!;
        stmts.push({
          sql: 'UPDATE placements SET x = ?, y = ? WHERE id = ?',
          params: [p.x + d.dx, p.y + d.dy, p.id]
        });
      } else if (!p.folio_id && overlapsGallery(p.x, p.y, p.width, p.height)) {
        stmts.push({
          sql: 'UPDATE placements SET x = ?, y = ? WHERE id = ?',
          params: [parkX, parkY, p.id]
        });
        parkY += Math.max(96, p.height) + 24;
      }
    }

    stmts.push({
      sql: 'UPDATE desks SET viewport_json = ?, updated_at = ? WHERE id = ?',
      params: [JSON.stringify(fresh.desk.viewport), now, 'desk-welcome']
    });
  }

  stmts.push({
    sql: `INSERT INTO vault_meta(key, value) VALUES ('welcome_seed_version', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    params: [WELCOME_SEED_VERSION]
  });
  await db.execute(stmts);
}

export async function ensureVaultSeeded(db: SqlitePool): Promise<void> {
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

  const deskCount = await db.queryOnWriter<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM desks');
  if ((deskCount[0]?.cnt ?? 0) > 0) {
    await refreshUntouchedLegacyWelcomeSeed(db, meta);
    return;
  }

  const seed = createWelcomeSeed(Date.now());
  const stmts: Array<{ sql: string; params: unknown[] }> = [
    {
      sql: `INSERT INTO vault_meta(key, value) VALUES ('welcome_seed_version', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      params: [WELCOME_SEED_VERSION]
    },
    ...seed.leaves.flatMap((l) => [
      {
        sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          l.id, l.title, l.plainText, l.contentMd, JSON.stringify(l.tags), l.status,
          l.sourceId, l.sourcePage, l.sourceAnnotationId, l.daybookDate,
          l.createdBy, l.kind, l.widgetCode, JSON.stringify(l.widgetData),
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

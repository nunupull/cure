import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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
  HlcClock,
  SourceKindSchema,
  buildFtsMatchQuery,
  classifyFile,
  createWelcomeSeed,
  fuseRrf,
  markdownToPlainText,
  restoreFtsText,
  sanitizeFilename,
  tokenizeForFts,
  type Annotation,
  type BlobMeta,
  type Desk,
  type Folio,
  type InkStroke,
  type Leaf,
  type Placement,
  type SearchHit,
  type Source,
  type SourceKind,
  type ThemePreference,
  type Thread,
  type VaultMeta,
  type VaultSnapshot
} from '@cure/core';
import { readAppConfig, writeAppConfig, type AppConfig } from './config';
import { reconcileYjsUpdatesToMarkdown } from './yjsReconcile';
import { SqlitePool } from './db/pool';
import { registerCureBlobProtocol } from './protocols';
import { clipWebPageSafely, extractArticleFromHtml } from './clipper';
import { createMainOperationAdapter, startLocalBridge, type LocalBridgeHandle } from './localBridge';
import { startMobileBridge, type MobileBridgeHandle } from './mobileBridge';
import { loadAiConfigFile, runAiAgent, saveAiConfigFile } from './aiRunner';
import { parseDocumentBuffer } from './docParser';
import { LocalEmbeddingIndexer } from './embeddings';
import { NativeOcrService } from './ocr';
import { VaultMirrorManager } from './vaultMirror';
import type {
  AiConfigPayload,
  DeskBundleSlice,
  FieldMutation,
  ImportedDocumentPayload,
  OcrPageResultPayload,
  OcrWordBoxPayload,
  ParsedDocumentPayload,
  SourceSearchHit,
  UpsertEntityPayload,
  VaultCoreSnapshot
} from '../shared/ipc';

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'cure-blob',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

// Isolate dev userData cleanly from packaged installs; honor explicit --user-data-dir / CURE_USER_DATA_DIR
const explicitUserData =
  app.commandLine.getSwitchValue('user-data-dir') || process.env.CURE_USER_DATA_DIR;
if (explicitUserData) {
  app.setPath('userData', path.resolve(explicitUserData));
} else if (!app.isPackaged) {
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
let localBridge: LocalBridgeHandle | null = null;
let mobileBridge: MobileBridgeHandle | null = null;
let mainHlcClock: HlcClock | null = null;

async function ensureMainHlcClock(db: SqlitePool): Promise<HlcClock> {
  if (!mainHlcClock) {
    const meta = await db.queryOnWriter<{ value: string }>(
      "SELECT value FROM vault_meta WHERE key = 'device_id'"
    );
    mainHlcClock = new HlcClock(meta[0]?.value || 'desktop-main');
  }
  const maxRows = await db.queryOnWriter<{ max_hlc: string | null }>(
    'SELECT MAX(hlc) AS max_hlc FROM field_clocks'
  );
  if (maxRows[0]?.max_hlc) mainHlcClock.receive(maxRows[0].max_hlc);
  return mainHlcClock;
}

async function tickMainHlc(minHlc?: string): Promise<string> {
  const clock = await ensureMainHlcClock(getPool());
  if (minHlc) clock.receive(minHlc);
  return clock.tick();
}

const BLOCKED_OPEN_EXTERNAL_EXTS = new Set([
  'exe', 'bat', 'cmd', 'com', 'msi', 'msp', 'msu',
  'ps1', 'psm1', 'psd1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta',
  'scr', 'pif', 'lnk', 'url', 'reg', 'cpl', 'jar', 'jnlp',
  'app', 'command', 'sh', 'bash', 'zsh', 'dll', 'sys', 'drv', 'inf', 'scf', 'chm',
  'apk', 'dmg', 'pkg', 'deb', 'rpm'
]);

function isSameOrInsidePath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function streamHashCopyToBlob(srcPath: string, tmpDest: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const hasher = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      cb(null, chunk);
    }
  });
  try {
    await pipeline(fs.createReadStream(srcPath), hasher, fs.createWriteStream(tmpDest));
    return hash.digest('hex');
  } catch (err) {
    try {
      fs.rmSync(tmpDest, { force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
    throw err;
  }
}

function notifyExternalVaultChange(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('cure:vault:external-change');
  }
  mobileBridge?.broadcastChange();
}

const ocrService = new NativeOcrService();
const embeddingIndexer = new LocalEmbeddingIndexer(
  () => getPool(),
  () => loadAiConfigFile(userDataPath)
);
const vaultMirror = new VaultMirrorManager({
  loadSnapshot: () => loadVaultSnapshot(getPool()),
  getPool: () => getPool(),
  tickHlc: () => tickMainHlc(),
  onExternalChange: () => {
    notifyExternalVaultChange();
    embeddingIndexer.scheduleBackgroundIndex();
  }
});

const mainOperationAdapter = createMainOperationAdapter({
  getPool: () => getPool(),
  getMainWindow: () => mainWindow,
  tickHlc: () => tickMainHlc(),
  notifyExternalChange: () => {
    notifyExternalVaultChange();
    vaultMirror.scheduleExport();
    embeddingIndexer.scheduleBackgroundIndex();
  }
});

function normalizeLeafKind(raw: unknown): Leaf['kind'] {
  return raw === 'widget' || raw === 'asset' ? raw : 'note';
}

function normalizeSourceKind(raw: unknown): SourceKind {
  const parsed = SourceKindSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'web';
}

function isTrustedSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  return mainWindow !== null && !mainWindow.isDestroyed() && event.sender.id === mainWindow.webContents.id;
}

function getPool(): SqlitePool {
  if (!pool) throw new Error('Database not initialized');
  return pool;
}

const WELCOME_SEED_VERSION = '5';

async function refreshUntouchedLegacyWelcomeSeed(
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

  // Upgrade untouched legacy aside thread label ('眉批' -> '旁注')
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
    // Re-align ONLY the built-in welcome placements so the 3×2 showcase never self-overlaps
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

    // Add interactive welcome playground card if missing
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

    // Gently park any colliding user-created folios/cards neatly to the right of the welcome gallery
    // (never deletes or edits user content; prevents any card from overlapping the refreshed welcome grid)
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

    // Center the welcome viewport cleanly onto the refreshed 3×2 showcase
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
    createdBy: r.created_by === 'ai' ? 'ai' : 'user',
    kind: normalizeLeafKind(r.kind),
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
    color: String(r.color ?? 'var(--ink-primary)'),
    size: Number(r.size ?? 6),
    opacity: Number(r.opacity ?? 0.92),
    createdAt: Number(r.created_at),
    deletedAtHlc: r.deleted_at_hlc ? String(r.deleted_at_hlc) : null
  }));

  return { meta, leaves, desks, folios, placements, threads, blobs, sources, annotations, inkStrokes, yjsStates };
}

function safeParseJsonRow<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapLeafRow(r: Record<string, unknown>): Leaf {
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

function groupYjsRows(yjsRows: Array<{ leaf_id: string; update_blob: Uint8Array }>): Record<string, string> {
  const grouped = new Map<string, string[]>();
  for (const row of yjsRows) {
    const b64 = Buffer.from(row.update_blob).toString('base64');
    const list = grouped.get(row.leaf_id);
    if (list) list.push(b64);
    else grouped.set(row.leaf_id, [b64]);
  }
  const out: Record<string, string> = {};
  for (const [leafId, list] of grouped) out[leafId] = JSON.stringify(list);
  return out;
}

async function loadDeskSlice(db: SqlitePool, deskId: string): Promise<DeskBundleSlice> {
  const [folioRows, placeRows, threadRows, inkRows, leafRows, yjsRows] = await Promise.all([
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
    yjsStates: groupYjsRows(yjsRows)
  };
}

async function loadVaultCore(db: SqlitePool, preferredDeskId?: string | null): Promise<VaultCoreSnapshot> {
  const [metaRows, deskRows, blobRows, sourceRows, annotationRows] = await Promise.all([
    db.queryOnWriter<{ key: string; value: string }>('SELECT key, value FROM vault_meta'),
    db.queryOnWriter<Record<string, unknown>>('SELECT * FROM desks WHERE deleted_at_hlc IS NULL ORDER BY created_at ASC'),
    db.queryOnWriter<Record<string, unknown>>('SELECT * FROM blobs'),
    db.queryOnWriter<Record<string, unknown>>('SELECT * FROM sources WHERE deleted_at_hlc IS NULL'),
    db.queryOnWriter<Record<string, unknown>>('SELECT * FROM annotations WHERE deleted_at_hlc IS NULL')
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

  const blobs: BlobMeta[] = blobRows.map((r) => ({
    blobId: String(r.blob_id),
    mime: String(r.mime),
    size: Number(r.size),
    filename: String(r.filename),
    isUploaded: Number(r.is_uploaded) === 1,
    localPresent: Number(r.local_present) === 1,
    createdAt: Number(r.created_at)
  }));

  const sources: Source[] = sourceRows.map((r) => ({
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
    deletedAtHlc: null
  }));

  const annotations: Annotation[] = annotationRows.map((r) => {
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
      deletedAtHlc: null
    };
  });

  const chosen =
    (preferredDeskId ? desks.find((d) => d.id === preferredDeskId) : undefined) ?? desks[0] ?? null;
  const initialDesk = chosen ? await loadDeskSlice(db, chosen.id) : null;
  return { meta, desks, blobs, sources, annotations, initialDesk };
}

function buildEntityUpserts(items: UpsertEntityPayload[]): Array<{ sql: string; params: unknown[] }> {
  const stmts: Array<{ sql: string; params: unknown[] }> = [];
  for (const item of items) {
    if (item.leaf) {
      const l = item.leaf;
      // Use ON CONFLICT DO UPDATE (never INSERT OR REPLACE) so FK ON DELETE CASCADE on yjs_updates does not fire!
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

  ipcMain.handle('cure:vault:load-core', async (event, preferredDeskId?: string | null) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return loadVaultCore(getPool(), preferredDeskId);
  });

  ipcMain.handle('cure:vault:load-desk', async (event, deskId: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return loadDeskSlice(getPool(), String(deskId));
  });

  ipcMain.handle('cure:vault:load-all-leaves', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const db = getPool();
    const [leafRows, yjsRows] = await Promise.all([
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM leaves WHERE deleted_at_hlc IS NULL'),
      db.queryOnWriter<{ leaf_id: string; update_blob: Uint8Array }>(
        'SELECT leaf_id, update_blob FROM yjs_updates ORDER BY id ASC'
      )
    ]);
    return { leaves: leafRows.map(mapLeafRow), yjsStates: groupYjsRows(yjsRows) };
  });

  ipcMain.handle('cure:leaf:find-desks', async (event, leafId: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const rows = await getPool().query<{ desk_id: string }>(
      'SELECT DISTINCT desk_id FROM placements WHERE leaf_id = ? AND deleted_at_hlc IS NULL',
      [String(leafId)]
    );
    return rows.map((r) => r.desk_id);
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
      if (stmts.length > 0) {
        vaultMirror.scheduleExport();
        embeddingIndexer.scheduleBackgroundIndex();
        mobileBridge?.broadcastChange();
      }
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
      // Also enqueue denormalized leaf text/title field ops so synced devices immediately update
      // StaticLeafView, Manuscript, Mindmap, FTS5 search, semantic index, and Vault Mirror.
      const clock = await ensureMainHlcClock(getPool());
      if (params.hlc) clock.receive(params.hlc);
      const syncedFields: ReadonlyArray<[string, unknown]> = [
        ['title', params.title],
        ['plainText', params.plainText],
        ['contentMd', params.contentMd],
        ['updatedAt', params.updatedAt]
      ];
      const fieldStmts: Array<{ sql: string; params: unknown[] }> = [];
      for (const [field, value] of syncedFields) {
        const fHlc = clock.tick();
        fieldStmts.push({
          sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES ('leaf', ?, ?, ?)
                ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
                  WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`,
          params: [params.leafId, field, fHlc]
        });
        fieldStmts.push({
          sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
                VALUES (?, ?, 'leaf', ?, 'field', 'none', ?, ?)`,
          params: [
            `${params.clientOpId}:${field}`,
            fHlc,
            params.leafId,
            Buffer.from(JSON.stringify({ field, value }), 'utf8'),
            params.updatedAt
          ]
        });
      }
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
        ...fieldStmts,
        { sql: 'DELETE FROM search_fts WHERE leaf_id = ?', params: [params.leafId] },
        {
          sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)',
          params: [params.leafId, tokenizeForFts(params.title), tokenizeForFts(params.plainText)]
        }
      ]);
      const stats = await getPool().queryOnWriter<{ cnt: number; max_id: number }>(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id FROM yjs_updates WHERE leaf_id = ?',
        [params.leafId]
      );
      vaultMirror.scheduleExport();
      embeddingIndexer.scheduleBackgroundIndex();
      mobileBridge?.broadcastChange();
      return {
        rowCount: Number(stats[0]?.cnt ?? 1),
        maxRowId: Number(stats[0]?.max_id ?? 0)
      };
    }
  );

  ipcMain.handle(
    'cure:leaf:compact-yjs',
    async (
      event,
      params: { leafId: string; mergedBase64: string; maxRowId: number }
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const maxId = Math.floor(Number(params.maxRowId) || 0);
      if (maxId <= 0 || !params.mergedBase64) return;
      const db = getPool();
      const stats = await db.queryOnWriter<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM yjs_updates WHERE leaf_id = ? AND id <= ?',
        [params.leafId, maxId]
      );
      if ((stats[0]?.cnt ?? 0) <= 1) return;
      const buf = Buffer.from(params.mergedBase64, 'base64');
      // Yjs updates are commutative & idempotent, so inserting the merged snapshot after
      // any newer `id > maxRowId` row yields the exact same Y.Doc state without losing edits.
      await db.execute([
        {
          sql: 'DELETE FROM yjs_updates WHERE leaf_id = ? AND id <= ?',
          params: [params.leafId, maxId]
        },
        {
          sql: `INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at)
                VALUES (?, ?, ?, ?)`,
          params: [params.leafId, buf, `compact-${crypto.randomUUID()}`, Date.now()]
        }
      ]);
    }
  );

  ipcMain.handle(
    'cure:vault:meta-update',
    async (
      event,
      patch: Partial<Pick<VaultMeta, 'serverUrl' | 'syncEnabled' | 'lastPulledSeq' | 'encryptionMode'>>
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
      if (patch.encryptionMode === 'none' || patch.encryptionMode === 'e2ee') {
        stmts.push({
          sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)',
          params: ['encryption_mode', patch.encryptionMode]
        });
      }
      await getPool().execute(stmts);
    }
  );

  ipcMain.handle('cure:search:leaves', async (event, query: string, limit = 30): Promise<SearchHit[]> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const trimmed = String(query ?? '').trim();
    if (!trimmed) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const fetchLimit = Math.min(200, safeLimit * 2);
    const match = buildFtsMatchQuery(trimmed);

    const [ftsHits, semHits] = await Promise.all([
      match
        ? getPool()
            .query<{ leaf_id: string; title: string; snip: string; rank: number }>(
              `SELECT l.id AS leaf_id, l.title AS title,
                      replace(snippet(search_fts, 2, '[[', ']]', '…', 24), 'ㅤ', '') AS snip,
                      bm25(search_fts, 0.0, 6.0, 1.0) AS rank
                 FROM search_fts
                 JOIN leaves l ON l.id = search_fts.leaf_id
                WHERE search_fts MATCH ? AND l.deleted_at_hlc IS NULL
                ORDER BY rank ASC
                LIMIT ?`,
              [match, fetchLimit]
            )
            .then((rows) =>
              rows.map((r) => ({
                leafId: r.leaf_id,
                title: r.title,
                snippet: restoreFtsText(r.snip ?? ''),
                rank: Number(r.rank)
              }))
            )
        : Promise.resolve<SearchHit[]>([]),
      embeddingIndexer.searchSemantic(trimmed, fetchLimit, 1500)
    ]);

    if (semHits.length === 0) {
      return ftsHits.slice(0, safeLimit);
    }

    const fused = fuseRrf(
      ftsHits.map((h) => ({ id: h.leafId })),
      semHits.map((h) => ({ id: h.leafId })),
      { k: 60 }
    ).slice(0, safeLimit);

    const ftsById = new Map(ftsHits.map((h) => [h.leafId, h]));
    const missingIds = fused.map((f) => f.id).filter((id) => !ftsById.has(id));
    const extraById = new Map<string, { title: string; plain_text: string }>();
    if (missingIds.length > 0) {
      const placeholders = missingIds.map(() => '?').join(',');
      const extraRows = await getPool().query<{ id: string; title: string; plain_text: string }>(
        `SELECT id, title, plain_text FROM leaves WHERE id IN (${placeholders}) AND deleted_at_hlc IS NULL`,
        missingIds
      );
      for (const r of extraRows) {
        extraById.set(r.id, { title: String(r.title), plain_text: String(r.plain_text ?? '') });
      }
    }

    const out: SearchHit[] = [];
    for (const entry of fused) {
      const hit = ftsById.get(entry.id);
      if (hit) {
        out.push({ ...hit, rank: -entry.score });
      } else {
        const extra = extraById.get(entry.id);
        if (!extra) continue;
        out.push({
          leafId: entry.id,
          title: extra.title,
          snippet: extra.plain_text.replace(/\s+/g, ' ').trim().slice(0, 110),
          rank: -entry.score
        });
      }
    }
    return out;
  });

  ipcMain.handle('cure:search:sources', async (event, query: string, limit = 12): Promise<SourceSearchHit[]> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const match = buildFtsMatchQuery(String(query ?? ''));
    if (!match) return [];
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = await getPool().query<{
      source_id: string;
      page: number;
      title: string;
      kind: string;
      snip: string;
      rank: number;
    }>(
      `SELECT s.id AS source_id,
              CAST(source_fts.page AS INTEGER) AS page,
              s.title AS title,
              s.kind AS kind,
              replace(snippet(source_fts, 3, '[[', ']]', '…', 24), 'ㅤ', '') AS snip,
              bm25(source_fts, 0.0, 0.0, 4.0, 1.0) AS rank
         FROM source_fts
         JOIN sources s ON s.id = source_fts.source_id
        WHERE source_fts MATCH ? AND s.deleted_at_hlc IS NULL
        ORDER BY rank ASC
        LIMIT ?`,
      [match, safeLimit]
    );
    return rows.map((r) => ({
      sourceId: String(r.source_id),
      title: String(r.title),
      kind: normalizeSourceKind(r.kind),
      page: Number(r.page) || 0,
      snippet: restoreFtsText(r.snip ?? ''),
      rank: Number(r.rank)
    }));
  });

  ipcMain.handle('cure:ocr:status', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return ocrService.getStatus();
  });

  ipcMain.handle(
    'cure:ocr:get-page',
    async (event, sourceId: string, page: number): Promise<OcrPageResultPayload | null> => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const sid = String(sourceId ?? '').trim();
      const pageNum = Math.floor(Number(page) || 0);
      if (!sid || pageNum < 1) return null;
      const rows = await getPool().query<{ lang: string; text: string; words_json: string }>(
        'SELECT lang, text, words_json FROM source_page_ocr WHERE source_id = ? AND page = ?',
        [sid, pageNum]
      );
      const row = rows[0];
      if (!row) return null;
      return {
        ok: true,
        lang: String(row.lang ?? ''),
        text: String(row.text ?? ''),
        words: safeParseJsonRow<OcrWordBoxPayload[]>(row.words_json, []),
        cached: true
      };
    }
  );

  ipcMain.handle(
    'cure:ocr:run-page',
    async (
      event,
      params: { sourceId: string; page: number; pngBase64: string; lang?: string }
    ): Promise<OcrPageResultPayload> => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const sid = String(params?.sourceId ?? '').trim();
      const pageNum = Math.floor(Number(params?.page) || 0);
      if (!sid || pageNum < 1) {
        return { ok: false, lang: '', text: '', words: [], error: '无效的文献标识或页码' };
      }
      const db = getPool();
      const cachedRows = await db.queryOnWriter<{ lang: string; text: string; words_json: string }>(
        'SELECT lang, text, words_json FROM source_page_ocr WHERE source_id = ? AND page = ?',
        [sid, pageNum]
      );
      if (cachedRows[0] && (!params.lang || String(cachedRows[0].lang ?? '') === params.lang)) {
        return {
          ok: true,
          lang: String(cachedRows[0].lang ?? ''),
          text: String(cachedRows[0].text ?? ''),
          words: safeParseJsonRow<OcrWordBoxPayload[]>(cachedRows[0].words_json, []),
          cached: true
        };
      }
      const srcRows = await db.queryOnWriter<{ title: string; deleted_at_hlc: string | null }>(
        'SELECT title, deleted_at_hlc FROM sources WHERE id = ?',
        [sid]
      );
      const src = srcRows[0];
      if (!src || src.deleted_at_hlc !== null) {
        return { ok: false, lang: '', text: '', words: [], error: '未找到对应文献' };
      }

      const res = await ocrService.recognizePng(String(params.pngBase64 ?? ''), params.lang);
      if (!res.ok) return res;

      const stillExists = await db.queryOnWriter<{ title: string; deleted_at_hlc: string | null }>(
        'SELECT title, deleted_at_hlc FROM sources WHERE id = ?',
        [sid]
      );
      if (!stillExists[0] || stillExists[0].deleted_at_hlc !== null) {
        return res;
      }

      const stmts: Array<{ sql: string; params: unknown[] }> = [
        {
          sql: `INSERT INTO source_page_ocr(source_id, page, lang, text, words_json, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_id, page) DO UPDATE SET
                  lang = excluded.lang,
                  text = excluded.text,
                  words_json = excluded.words_json,
                  updated_at = excluded.updated_at`,
          params: [sid, pageNum, res.lang, res.text, JSON.stringify(res.words), Date.now()]
        },
        {
          sql: 'DELETE FROM source_fts WHERE source_id = ? AND page = ?',
          params: [sid, pageNum]
        }
      ];
      if (res.text.trim().length > 0) {
        stmts.push({
          sql: 'INSERT INTO source_fts(source_id, page, title, body) VALUES (?, ?, ?, ?)',
          params: [sid, pageNum, tokenizeForFts(String(stillExists[0].title)), tokenizeForFts(res.text)]
        });
      }
      await db.execute(stmts);
      return res;
    }
  );

  ipcMain.handle('cure:embed:status', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return embeddingIndexer.getStatus();
  });

  ipcMain.handle('cure:embed:rebuild', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return embeddingIndexer.indexDirtyLeaves();
  });

  ipcMain.handle('cure:mirror:status', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return vaultMirror.getStatus();
  });

  ipcMain.handle('cure:mirror:pick-enable', async (event) => {
    if (!isTrustedSender(event) || !mainWindow) throw new Error('Untrusted sender');
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地同步文件夹',
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const picked = path.resolve(res.filePaths[0]!);
    const normPicked = process.platform === 'win32' ? picked.toLowerCase() : picked;
    const normVault = process.platform === 'win32' ? path.resolve(vaultDir).toLowerCase() : path.resolve(vaultDir);
    const normUserData =
      process.platform === 'win32' ? path.resolve(userDataPath).toLowerCase() : path.resolve(userDataPath);
    if (
      isSameOrInsidePath(normVault, normPicked) ||
      isSameOrInsidePath(normPicked, normVault) ||
      isSameOrInsidePath(normUserData, normPicked) ||
      isSameOrInsidePath(normPicked, normUserData)
    ) {
      return {
        ...vaultMirror.getStatus(),
        lastError: '不能选择应用内部数据目录或其上级目录作为同步文件夹'
      };
    }
    const status = await vaultMirror.start(picked);
    if (status.enabled && status.dir) {
      config = { ...config, mirrorDir: status.dir };
      writeAppConfig(userDataPath, config);
    }
    return status;
  });

  ipcMain.handle('cure:mirror:sync-now', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return vaultMirror.syncAllToDisk();
  });

  ipcMain.handle('cure:mirror:disable', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    vaultMirror.stop();
    config = { ...config, mirrorDir: null };
    writeAppConfig(userDataPath, config);
    return vaultMirror.getStatus();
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

  ipcMain.handle(
    'cure:import:text-file',
    async (
      event,
      params: { title?: string; filters: Array<{ name: string; extensions: string[] }> }
    ) => {
      if (!isTrustedSender(event) || !mainWindow) throw new Error('Untrusted sender');
      const res = await dialog.showOpenDialog(mainWindow, {
        title: params.title ?? '导入文件',
        properties: ['openFile'],
        filters: params.filters
      });
      if (res.canceled || res.filePaths.length === 0) return null;
      const srcPath = res.filePaths[0]!;
      const stat = fs.statSync(srcPath);
      if (stat.size > 5 * 1024 * 1024) {
        throw new Error('导入文件体积超过 5 MiB 上限');
      }
      return { filename: path.basename(srcPath), content: fs.readFileSync(srcPath, 'utf8') };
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

  const storeBlobBuffer = async (
    filename: string,
    mime: string,
    buf: Buffer,
    isUploaded = false
  ): Promise<BlobMeta> => {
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
      isUploaded,
      localPresent: true,
      createdAt: Date.now()
    };
    await getPool().run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(blob_id) DO UPDATE SET
         local_present = 1,
         is_uploaded = CASE WHEN excluded.is_uploaded = 1 THEN 1 ELSE blobs.is_uploaded END,
         filename = excluded.filename`,
      [meta.blobId, meta.mime, meta.size, meta.filename, isUploaded ? 1 : 0, meta.createdAt]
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
    const tmpDest = path.join(blobsDir, `tmp-${crypto.randomUUID()}`);
    const blobId = await streamHashCopyToBlob(srcPath, tmpDest);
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
    'cure:doc:pick-import',
    async (event): Promise<ImportedDocumentPayload | null> => {
      if (!isTrustedSender(event) || !mainWindow) throw new Error('Untrusted sender');
      const res = await dialog.showOpenDialog(mainWindow, {
        title: '导入文档到书摘',
        properties: ['openFile'],
        filters: [
          {
            name: '所有支持文档',
            extensions: [
              'pdf',
              'docx',
              'epub',
              'pptx',
              'xlsx',
              'csv',
              'tsv',
              'html',
              'htm',
              'rtf',
              'md',
              'markdown',
              'txt',
              'srt',
              'vtt'
            ]
          },
          { name: 'PDF 文献', extensions: ['pdf'] },
          { name: 'Word / EPUB / PPT / Excel', extensions: ['docx', 'epub', 'pptx', 'xlsx', 'csv', 'tsv', 'rtf'] },
          { name: 'HTML / Markdown / 文本', extensions: ['html', 'htm', 'md', 'markdown', 'txt', 'srt', 'vtt'] }
        ]
      });
      if (res.canceled || res.filePaths.length === 0) return null;
      const srcPath = res.filePaths[0]!;
      const stat = fs.statSync(srcPath);
      const filename = path.basename(srcPath);
      const info = classifyFile(filename);
      const maxSize = info.sourceKind === 'pdf' ? 512 * 1024 * 1024 : 64 * 1024 * 1024;
      if (stat.size > maxSize) {
        throw new Error(`文件体积超过 ${info.sourceKind === 'pdf' ? '512' : '64'} MiB 上限`);
      }

      const tmpDest = path.join(blobsDir, `tmp-${crypto.randomUUID()}`);
      const blobId = await streamHashCopyToBlob(srcPath, tmpDest);
      const finalDest = path.join(blobsDir, blobId);
      if (fs.existsSync(finalDest)) {
        fs.rmSync(tmpDest, { force: true });
      } else {
        fs.renameSync(tmpDest, finalDest);
      }

      const blob: BlobMeta = {
        blobId,
        mime: info.mime,
        size: stat.size,
        filename,
        isUploaded: false,
        localPresent: true,
        createdAt: Date.now()
      };
      await getPool().run(
        `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
         VALUES (?, ?, ?, ?, 0, 1, ?)
         ON CONFLICT(blob_id) DO UPDATE SET local_present = 1, filename = excluded.filename`,
        [blob.blobId, blob.mime, blob.size, blob.filename, blob.createdAt]
      );

      if (info.sourceKind === 'pdf') {
        return { blob, parsed: null };
      }
      const buffer = fs.readFileSync(finalDest);
      const parsed = await parseDocumentBuffer({ buffer, filename, mime: info.mime });
      return { blob, parsed };
    }
  );

  ipcMain.handle(
    'cure:doc:parse-blob',
    async (
      event,
      params: { blobId: string; filename: string; mime?: string }
    ): Promise<ParsedDocumentPayload> => {
      if (!isTrustedSender(event) || !isValidBlobId(String(params?.blobId ?? ''))) {
        throw new Error('无效的文档附件标识');
      }
      const filePath = path.join(blobsDir, params.blobId);
      if (!fs.existsSync(filePath)) {
        throw new Error('未找到本地文档附件');
      }
      const stat = fs.statSync(filePath);
      if (stat.size > 64 * 1024 * 1024) {
        throw new Error('文档体积超过 64 MiB 解析上限');
      }
      const buffer = fs.readFileSync(filePath);
      return parseDocumentBuffer({
        buffer,
        filename: String(params.filename || 'document.txt'),
        mime: params.mime
      });
    }
  );

  ipcMain.handle(
    'cure:blob:open-external',
    async (
      event,
      params: { blobId: string; filename: string }
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedSender(event) || !isValidBlobId(String(params?.blobId ?? ''))) {
        return { ok: false, error: '无效的附件标识' };
      }
      const srcPath = path.join(blobsDir, params.blobId);
      if (!fs.existsSync(srcPath)) {
        return { ok: false, error: '本地未找到该附件文件' };
      }
      const openDir = path.join(os.tmpdir(), 'cure-open');
      fs.mkdirSync(openDir, { recursive: true });
      const rawName = path.basename(String(params.filename || 'attachment'));
      const dotIdx = rawName.lastIndexOf('.');
      const ext = dotIdx > 0 ? rawName.slice(dotIdx + 1).replace(/[^A-Za-z0-9]/g, '') : '';
      const lowerExt = ext.toLowerCase();
      const base = dotIdx > 0 ? rawName.slice(0, dotIdx) : rawName;
      const safeName = ext
        ? sanitizeFilename(`${params.blobId.slice(0, 8)}-${base}`, ext)
        : `${params.blobId.slice(0, 8)}-${sanitizeFilename(base, 'bin').replace(/\.bin$/i, '')}`;
      const destPath = path.join(openDir, safeName);
      if (!fs.existsSync(destPath)) {
        fs.copyFileSync(srcPath, destPath);
      }
      if (!lowerExt || BLOCKED_OPEN_EXTERNAL_EXTS.has(lowerExt)) {
        shell.showItemInFolder(destPath);
        return {
          ok: false,
          error: `出于安全策略，禁止直接运行 .${lowerExt || 'bin'} 可执行或脚本文件；已在文件夹中为你定位`
        };
      }
      const errMsg = await shell.openPath(destPath);
      return errMsg ? { ok: false, error: errMsg } : { ok: true };
    }
  );

  ipcMain.handle(
    'cure:blob:export-file',
    async (
      event,
      params: { blobId: string; filename: string }
    ): Promise<{ saved: boolean; filePath?: string }> => {
      if (!isTrustedSender(event) || !mainWindow || !isValidBlobId(String(params?.blobId ?? ''))) {
        return { saved: false };
      }
      const srcPath = path.join(blobsDir, params.blobId);
      if (!fs.existsSync(srcPath)) {
        throw new Error('本地未找到该附件文件');
      }
      const rawName = path.basename(String(params.filename || 'attachment'));
      const defaultPath = path.join(app.getPath('documents'), rawName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'));
      const res = await dialog.showSaveDialog(mainWindow, { defaultPath });
      if (res.canceled || !res.filePath) return { saved: false };
      fs.copyFileSync(srcPath, res.filePath);
      return { saved: true, filePath: res.filePath };
    }
  );

  ipcMain.handle(
    'cure:ocr:image-blob',
    async (event, blobId: string): Promise<OcrPageResultPayload> => {
      if (!isTrustedSender(event) || !isValidBlobId(String(blobId ?? ''))) {
        return { ok: false, lang: '', text: '', words: [], error: '无效的图片标识' };
      }
      const filePath = path.join(blobsDir, blobId);
      return ocrService.recognizeFile(filePath);
    }
  );

  ipcMain.handle(
    'cure:blob:save-bytes',
    async (
      event,
      params: { filename: string; mime: string; base64: string; isUploaded?: boolean }
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const buf = Buffer.from(params.base64, 'base64');
      if (buf.byteLength > 128 * 1024 * 1024) {
        throw new Error('附件超过 128 MiB 限制');
      }
      return storeBlobBuffer(params.filename, params.mime, buf, Boolean(params.isUploaded));
    }
  );

  const isValidBlobId = (id: string): boolean => /^[a-fA-F0-9]{32,128}$/.test(id);

  ipcMain.handle('cure:blob:list-pending', async (event): Promise<BlobMeta[]> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const rows = await getPool().queryOnWriter<Record<string, unknown>>(
      'SELECT blob_id, mime, size, filename, is_uploaded, local_present, created_at FROM blobs WHERE local_present = 1 AND is_uploaded = 0 ORDER BY created_at ASC'
    );
    return rows.map((r) => ({
      blobId: String(r.blob_id),
      mime: String(r.mime),
      size: Number(r.size),
      filename: String(r.filename),
      isUploaded: false,
      localPresent: true,
      createdAt: Number(r.created_at)
    }));
  });

  ipcMain.handle('cure:blob:read-base64', async (event, blobId: string): Promise<string | null> => {
    if (!isTrustedSender(event) || !isValidBlobId(blobId)) return null;
    const filePath = path.join(blobsDir, blobId);
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (stat.size > 64 * 1024 * 1024) {
      throw new Error('单个同步附件超过 64 MiB 上限');
    }
    return fs.readFileSync(filePath).toString('base64');
  });

  ipcMain.handle('cure:blob:mark-uploaded', async (event, blobId: string) => {
    if (!isTrustedSender(event) || !isValidBlobId(blobId)) return;
    await getPool().run('UPDATE blobs SET is_uploaded = 1 WHERE blob_id = ?', [blobId]);
  });

  ipcMain.handle('cure:blob:has-local', async (event, blobId: string): Promise<boolean> => {
    if (!isTrustedSender(event) || !isValidBlobId(blobId)) return false;
    return fs.existsSync(path.join(blobsDir, blobId));
  });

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
        createdBy: { col: 'created_by' }, kind: { col: 'kind' },
        widgetCode: { col: 'widget_code' }, widgetData: { col: 'widget_data_json', encode: 'json' },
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
    },
    ink_stroke: {
      table: 'ink_strokes',
      cols: {
        deskId: { col: 'desk_id' }, points: { col: 'points_json', encode: 'json' },
        color: { col: 'color' }, size: { col: 'size' }, opacity: { col: 'opacity' },
        createdAt: { col: 'created_at' }, deletedAtHlc: { col: 'deleted_at_hlc' }
      }
    }
  };

  ipcMain.handle('cure:sync:bind-target', async (event, targetKey: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const normalized = String(targetKey || '').trim();
    if (!normalized) return { switched: false };
    const db = getPool();
    const rows = await db.queryOnWriter<{ value: string }>(
      "SELECT value FROM vault_meta WHERE key = 'sync_target_key'"
    );
    const prev = (rows[0]?.value ?? '').trim();
    const switched = Boolean(prev && prev !== normalized);
    const stmts: Array<{ sql: string; params: unknown[] }> = [
      {
        sql: "INSERT INTO vault_meta(key, value) VALUES ('sync_target_key', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params: [normalized]
      }
    ];
    if (switched) {
      stmts.push(
        {
          sql: "INSERT INTO vault_meta(key, value) VALUES ('last_pulled_seq', '0') ON CONFLICT(key) DO UPDATE SET value = '0'",
          params: []
        },
        {
          sql: 'DELETE FROM sync_outbox',
          params: []
        },
        {
          sql: 'DELETE FROM staged_remote_fields',
          params: []
        }
      );
    }
    await db.execute(stmts);
    return { switched };
  });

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
          hlc: string;
          value_json: string;
        }>('SELECT entity_type, entity_id, field, hlc, value_json FROM staged_remote_fields')
      ]);
      const clocks = new Map(clockRows.map((r) => [`${r.entity_type}:${r.entity_id}:${r.field}`, r.hlc]));
      const mainClock = await ensureMainHlcClock(db);

      // Group winning field ops by entity (seeded with previously staged cross-page fields)
      const pendingByEntity = new Map<
        string,
        {
          type: string;
          id: string;
          hadStaged: boolean;
          fields: Map<string, { value: unknown; hlc: string }>;
        }
      >();
      for (const sr of stagedRows) {
        try {
          const ck = `${sr.entity_type}:${sr.entity_id}:${sr.field}`;
          const prevHlc = clocks.get(ck);
          if (prevHlc && prevHlc >= sr.hlc) continue;
          const ek = `${sr.entity_type}:${sr.entity_id}`;
          let bucket = pendingByEntity.get(ek);
          if (!bucket) {
            bucket = { type: sr.entity_type, id: sr.entity_id, hadStaged: true, fields: new Map() };
            pendingByEntity.set(ek, bucket);
          }
          bucket.fields.set(sr.field, { value: JSON.parse(sr.value_json), hlc: sr.hlc });
        } catch {
          // ignore malformed staged row
        }
      }

      const stmts: Array<{ sql: string; params: unknown[] }> = [];
      const yjsTouchedLeafIds = new Set<string>();
      const fieldContentLeafIds = new Set<string>();
      let applied = 0;

      for (const op of ops) {
        if (op.hlc) mainClock.receive(op.hlc);
        if (op.kind === 'yjs_update' || op.kind === 'yjs_snapshot') {
          const buf = Buffer.from(op.payload, 'base64');
          yjsTouchedLeafIds.add(op.entityId);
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
            if (op.entityType === 'leaf' && (delta.field === 'contentMd' || delta.field === 'plainText')) {
              fieldContentLeafIds.add(op.entityId);
            }
            const ck = `${op.entityType}:${op.entityId}:${delta.field}`;
            const prevHlc = clocks.get(ck);
            if (prevHlc && prevHlc >= op.hlc) continue;
            const ek = `${op.entityType}:${op.entityId}`;
            let bucket = pendingByEntity.get(ek);
            if (!bucket) {
              bucket = { type: op.entityType, id: op.entityId, hadStaged: false, fields: new Map() };
              pendingByEntity.set(ek, bucket);
            }
            const existing = bucket.fields.get(delta.field);
            if (!existing || op.hlc > existing.hlc) {
              bucket.fields.set(delta.field, { value: delta.value, hlc: op.hlc });
            }
            applied += 1;
          } catch {
            // skip malformed envelope
          }
        }
      }

      const now = Date.now();
      const appliedLeafIds: string[] = [];
      const appliedSourceIds: string[] = [];
      const claimedDaybookDates = new Map<string, { id: string; hlc: string }>();

      for (const bucket of pendingByEntity.values()) {
        const spec = FIELD_COLUMN_MAP[bucket.type];
        if (!spec) continue;

        let canInsertOrUpdate = true;
        if (bucket.type === 'leaf') {
          stmts.push({
            sql: `INSERT OR IGNORE INTO leaves(id, title, plain_text, content_md, created_at, updated_at, deleted_at_hlc)
                  VALUES (?, '未命名卡片', '', '', ?, ?, NULL)`,
            params: [bucket.id, now, now]
          });
        } else if (bucket.type === 'desk') {
          stmts.push({
            sql: `INSERT OR IGNORE INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc)
                  VALUES (?, '未命名白板', 'spatial', NULL, '{"x":80,"y":60,"zoom":0.9}', ?, ?, NULL)`,
            params: [bucket.id, now, now]
          });
        } else if (bucket.type === 'source') {
          stmts.push({
            sql: `INSERT OR IGNORE INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc)
                  VALUES (?, 'web', '未命名资料', NULL, NULL, '', '', '', 0, '', '', ?, ?, NULL)`,
            params: [bucket.id, now, now]
          });
        } else {
          // Check required skeleton foreign keys; if incomplete across a pull page boundary,
          // check if the row already exists before staging fields without advancing field_clocks.
          const deskId = String(bucket.fields.get('deskId')?.value ?? '');
          const leafId = String(bucket.fields.get('leafId')?.value ?? '');
          const fromId = String(bucket.fields.get('fromId')?.value ?? '');
          const toId = String(bucket.fields.get('toId')?.value ?? '');
          const sourceId = String(bucket.fields.get('sourceId')?.value ?? '');

          if (bucket.type === 'folio' && deskId) {
            stmts.push({
              sql: `INSERT OR IGNORE INTO folios(id, desk_id, parent_folio_id, title, tint, x, y, width, height, is_collapsed, order_key, z_index, deleted_at_hlc)
                    VALUES (?, ?, NULL, '新分组', 'default', 0, 0, 480, 300, 0, 'a0', 1, NULL)`,
              params: [bucket.id, deskId]
            });
          } else if (bucket.type === 'placement' && deskId && leafId) {
            stmts.push({
              sql: `INSERT OR IGNORE INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc)
                    VALUES (?, ?, ?, NULL, 0, 0, 300, -1, 1, 0, 'default', 'body', 'a0', '', 0, 10, NULL)`,
              params: [bucket.id, deskId, leafId]
            });
          } else if (bucket.type === 'thread' && deskId && fromId && toId) {
            stmts.push({
              sql: `INSERT OR IGNORE INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc)
                    VALUES (?, ?, 'reference', 'placement', ?, 'auto', 'placement', ?, 'auto', 'curve', '', 'default', '[]', NULL)`,
              params: [bucket.id, deskId, fromId, toId]
            });
          } else if (bucket.type === 'annotation' && sourceId) {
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
          } else if (bucket.type === 'ink_stroke' && deskId) {
            stmts.push({
              sql: `INSERT OR IGNORE INTO ink_strokes(id, desk_id, points_json, color, size, opacity, created_at, deleted_at_hlc)
                    VALUES (?, ?, '[]', 'var(--ink-primary)', 6, 0.92, ?, NULL)`,
              params: [bucket.id, deskId, now]
            });
          } else {
            const existsRows = await db.queryOnWriter<{ id: string }>(
              `SELECT id FROM ${spec.table} WHERE id = ? LIMIT 1`,
              [bucket.id]
            );
            canInsertOrUpdate = existsRows.length > 0;
          }
        }

        if (!canInsertOrUpdate) {
          for (const [field, entry] of bucket.fields) {
            stmts.push({
              sql: `INSERT INTO staged_remote_fields(entity_type, entity_id, field, hlc, value_json)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET
                      hlc = excluded.hlc,
                      value_json = excluded.value_json
                    WHERE excluded.hlc > staged_remote_fields.hlc`,
              params: [bucket.type, bucket.id, field, entry.hlc, JSON.stringify(entry.value ?? null)]
            });
          }
          continue;
        }

        if (bucket.hadStaged) {
          stmts.push({
            sql: 'DELETE FROM staged_remote_fields WHERE entity_type = ? AND entity_id = ?',
            params: [bucket.type, bucket.id]
          });
        }
        if (bucket.type === 'leaf') appliedLeafIds.push(bucket.id);
        if (bucket.type === 'source') appliedSourceIds.push(bucket.id);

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

          // Deterministic conflict resolution for UNIQUE(daybook_date) so multi-device diaries never deadlock sync
          let skipColumnUpdate = false;
          if (bucket.type === 'leaf' && field === 'daybookDate' && typeof val === 'string' && val.length > 0) {
            const batchWinner = claimedDaybookDates.get(val);
            if (
              batchWinner &&
              batchWinner.id !== bucket.id &&
              (batchWinner.hlc > entry.hlc || (batchWinner.hlc === entry.hlc && batchWinner.id > bucket.id))
            ) {
              skipColumnUpdate = true;
            } else {
              const conflictRows = await db.queryOnWriter<{ id: string }>(
                'SELECT id FROM leaves WHERE daybook_date = ? AND id != ? AND deleted_at_hlc IS NULL',
                [val, bucket.id]
              );
              let existingWins = false;
              for (const c of conflictRows) {
                const cHlc = clocks.get(`leaf:${c.id}:daybookDate`) ?? '';
                if (cHlc > entry.hlc || (cHlc === entry.hlc && c.id > bucket.id)) {
                  existingWins = true;
                  break;
                }
              }
              if (existingWins) {
                skipColumnUpdate = true;
              } else {
                claimedDaybookDates.set(val, { id: bucket.id, hlc: entry.hlc });
                stmts.push({
                  sql: 'UPDATE leaves SET daybook_date = NULL WHERE daybook_date = ? AND id != ? AND deleted_at_hlc IS NULL',
                  params: [val, bucket.id]
                });
              }
            }
          }

          if (!skipColumnUpdate) {
            // SQL-level HLC guard eliminates TOCTOU races against concurrent local commits
            stmts.push({
              sql: `UPDATE ${spec.table}
                       SET ${colSpec.col} = ?
                     WHERE id = ?
                       AND COALESCE((SELECT hlc FROM field_clocks WHERE entity_type = ? AND entity_id = ? AND field = ?), '') < ?`,
              params: [val ?? null, bucket.id, bucket.type, bucket.id, field, entry.hlc]
            });
          }
          stmts.push({
            sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?)
                  ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
                    WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`,
            params: [bucket.type, bucket.id, field, entry.hlc]
          });
        }
      }

      if (stmts.length > 0) await db.execute(stmts);

      // Reconcile CRDT Yjs updates into leaves.content_md / plain_text so concurrent edits never get clobbered by LWW
      const reconcileCandidates = new Set<string>([...yjsTouchedLeafIds, ...fieldContentLeafIds]);
      const appliedLeafSet = new Set<string>(appliedLeafIds);
      if (reconcileCandidates.size > 0) {
        const yjsStmts: Array<{ sql: string; params: unknown[] }> = [];
        for (const lid of reconcileCandidates) {
          const updRows = await db.queryOnWriter<{ update_blob: Uint8Array }>(
            'SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC',
            [lid]
          );
          if (updRows.length === 0) continue;
          const reconciled = reconcileYjsUpdatesToMarkdown(updRows.map((r) => new Uint8Array(r.update_blob)));
          if (!reconciled) continue;
          yjsStmts.push({
            sql: 'UPDATE leaves SET content_md = ?, plain_text = ?, updated_at = ? WHERE id = ?',
            params: [reconciled.contentMd, reconciled.plainText, Date.now(), lid]
          });
          appliedLeafSet.add(lid);
        }
        if (yjsStmts.length > 0) await db.execute(yjsStmts);
      }

      // Rebuild FTS5 index entries for remotely updated leaves
      const updatedLeafIds = [...appliedLeafSet];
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
      const updatedSourceIds = appliedSourceIds;
      if (updatedSourceIds.length > 0) {
        const srcFtsStmts: Array<{ sql: string; params: unknown[] }> = [];
        for (const sid of updatedSourceIds) {
          const rows = await db.queryOnWriter<{
            title: string;
            content_md: string;
            excerpt: string;
            deleted_at_hlc: string | null;
          }>('SELECT title, content_md, excerpt, deleted_at_hlc FROM sources WHERE id = ?', [sid]);
          const row = rows[0];
          if (!row || row.deleted_at_hlc !== null) {
            srcFtsStmts.push({ sql: 'DELETE FROM source_fts WHERE source_id = ?', params: [sid] });
          } else {
            srcFtsStmts.push({ sql: 'DELETE FROM source_fts WHERE source_id = ? AND page = 0', params: [sid] });
            const bodyText = markdownToPlainText(row.content_md || row.excerpt || '');
            if (row.title.trim() || bodyText) {
              srcFtsStmts.push({
                sql: 'INSERT INTO source_fts(source_id, page, title, body) VALUES (?, 0, ?, ?)',
                params: [sid, tokenizeForFts(row.title), tokenizeForFts(bodyText)]
              });
            }
          }
        }
        await db.execute(srcFtsStmts);
      }
      if (applied > 0) {
        vaultMirror.scheduleExport();
        embeddingIndexer.scheduleBackgroundIndex();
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

  ipcMain.handle('cure:ai:config-save', (event, cfg: AiConfigPayload) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const prev = loadAiConfigFile(userDataPath);
    const merged: AiConfigPayload = {
      ...cfg,
      embeddingModel: cfg.embeddingModel === undefined ? prev.embeddingModel : cfg.embeddingModel
    };
    saveAiConfigFile(userDataPath, merged);
    if (String(merged.embeddingModel ?? '').trim()) {
      embeddingIndexer.scheduleBackgroundIndex(500);
    } else {
      embeddingIndexer.dispose();
    }
  });

  ipcMain.handle('cure:ai:config-load', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return loadAiConfigFile(userDataPath);
  });

  ipcMain.handle(
    'cure:ai:run',
    async (
      event,
      params: { prompt: string; activeDeskId: string | null; history?: Array<{ role: 'user' | 'assistant'; content: string }> }
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const aiConfig = loadAiConfigFile(userDataPath);
      return runAiAgent({
        config: aiConfig,
        adapter: mainOperationAdapter,
        prompt: params.prompt,
        activeDeskId: params.activeDeskId,
        history: params.history
      });
    }
  );

  ipcMain.handle('cure:bridge:info', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return localBridge
      ? { running: true, port: localBridge.port, tokenFile: localBridge.tokenFile }
      : { running: false };
  });

  ipcMain.handle('cure:mobile-bridge:info', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    if (!mobileBridge) {
      return { running: false, connectedClients: 0, mobileDistReady: false };
    }
    return mobileBridge.getInfo();
  });

  ipcMain.handle('cure:mobile-bridge:rotate', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    if (!mobileBridge) {
      return { running: false, connectedClients: 0, mobileDistReady: false };
    }
    const next = await mobileBridge.rotateToken();
    try {
      fs.writeFileSync(
        path.join(userDataPath, 'cure-mobile-bridge.json'),
        JSON.stringify({ url: next.url, urls: next.urls, port: next.port, updatedAt: Date.now() }, null, 2),
        { mode: 0o600 }
      );
    } catch {}
    return next;
  });

  ipcMain.handle('cure:bridge:screenshot', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return mainOperationAdapter.captureScreenshot();
  });
}

function createMainWindow(): BrowserWindow {
  nativeTheme.themeSource = config.theme;
  const bounds = config.windowBounds;
  const iconPath = path.join(__dirname, '../../build/icon.png');
  const win = new BrowserWindow({
    width: bounds?.width ?? 1380,
    height: bounds?.height ?? 880,
    x: bounds?.x,
    y: bounds?.y,
    minWidth: 720,
    minHeight: 520,
    title: 'Cure',
    ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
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

  let allowClose = false;
  win.on('close', (e) => {
    if (win.isDestroyed()) return;
    const isMaximized = win.isMaximized();
    const b = isMaximized ? win.getNormalBounds() : win.getBounds();
    config = { ...config, windowBounds: { ...b, isMaximized } };
    try {
      writeAppConfig(userDataPath, config);
    } catch {
      // ignore on shutdown
    }

    const sessionFile = path.join(userDataPath, 'cure-sync-session.bin');
    if (allowClose || !pool || !fs.existsSync(sessionFile)) return;

    e.preventDefault();
    const activePool = pool;
    void (async () => {
      try {
        const [metaRows, outRows, blobRows] = await Promise.all([
          activePool.queryOnWriter<{ value: string }>(
            "SELECT value FROM vault_meta WHERE key = 'sync_enabled'"
          ),
          activePool.queryOnWriter<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM sync_outbox'),
          activePool.queryOnWriter<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM blobs WHERE local_present = 1 AND is_uploaded = 0'
          )
        ]);
        const syncEnabled = metaRows[0]?.value === '1';
        const pending = (outRows[0]?.cnt ?? 0) + (blobRows[0]?.cnt ?? 0);
        if (syncEnabled && pending > 0 && !win.isDestroyed()) {
          const { response } = await dialog.showMessageBox(win, {
            type: 'warning',
            buttons: ['取消', '仍要退出'],
            defaultId: 0,
            cancelId: 0,
            title: '仍有未同步变更',
            message: `仍有 ${pending} 条变更尚未同步`,
            detail: '你的修改已安全保存在本机，但尚未上传到同步服务器。确定现在退出吗？'
          });
          if (response !== 1) return;
        }
      } catch {
        // Proceed with close if DB query fails during shutdown
      }
      allowClose = true;
      if (!win.isDestroyed()) win.close();
    })();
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
    if (config.mirrorDir && fs.existsSync(config.mirrorDir)) {
      void vaultMirror.start(config.mirrorDir).catch((err) => {
        console.warn('[cure] vault mirror failed to start:', err);
      });
    }
    embeddingIndexer.scheduleBackgroundIndex(4000);
    try {
      localBridge = await startLocalBridge(userDataPath, mainOperationAdapter);
    } catch (err) {
      console.warn('[cure] local bridge failed to start:', err);
    }
    try {
      mobileBridge = await startMobileBridge({
        getPool: () => getPool(),
        blobsDir,
        tickHlc: () => tickMainHlc(),
        notifyExternalChange: () => {
          notifyExternalVaultChange();
          vaultMirror.scheduleExport();
          embeddingIndexer.scheduleBackgroundIndex();
        }
      });
      const mInfo = await mobileBridge.getInfo();
      fs.writeFileSync(
        path.join(userDataPath, 'cure-mobile-bridge.json'),
        JSON.stringify({ url: mInfo.url, urls: mInfo.urls, port: mInfo.port, updatedAt: Date.now() }, null, 2),
        { mode: 0o600 }
      );
    } catch (err) {
      console.warn('[cure] mobile bridge failed to start:', err);
    }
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

  let isQuitting = false;
  app.on('before-quit', (e) => {
    if (isQuitting) return;
    isQuitting = true;
    e.preventDefault();
    ocrService.dispose();
    embeddingIndexer.dispose();
    vaultMirror.stop();
    void Promise.race([
      Promise.allSettled([localBridge?.close(), mobileBridge?.close(), pool?.close()]),
      new Promise<void>((resolve) => setTimeout(resolve, 2500))
    ]).finally(() => {
      app.quit();
    });
  });
}

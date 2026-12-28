import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { App, BrowserWindow, Dialog, IpcMain, IpcMainInvokeEvent } from 'electron';
import {
  extractTitleFromMarkdown, markdownToPlainText, projectDeskToManuscript,
  sanitizeFilename, tokenizeForFts, type CitationStyle, type Leaf
} from '@cure/core';
import type { SqlitePool } from './db/pool';
import {
  computeLeafRevisionHash, diffRevisionLines, listLeafRevisions,
  prepareLeafRevisionRestore, recordLeafRevision, resolveLeafHistoryPath,
  type LeafRevisionRecord, type LeafRevisionSource
} from './leafHistory';
import {
  exportManuscriptBibTeX, exportManuscriptDocx, exportManuscriptHtml,
  exportManuscriptMarkdownBundle, exportManuscriptPlainMarkdown
} from './manuscriptExport';
import type { IncomingRemoteOp } from './syncRepository';
import { loadDeskSlice, loadVaultCore, mapLeafRow } from './vaultRepository';
import { buildMarkdownYjsUpdate } from './yjsReconcile';
import type {
  FieldMutation, ManuscriptExportFormat, RestoreLeafRevisionResult, UpsertEntityPayload
} from '../shared/ipc';

export type MainManuscriptExportFormat = ManuscriptExportFormat | 'bib';

async function resolveDeviceId(db: SqlitePool): Promise<string> {
  const rows = await db.query<{ value: string }>("SELECT value FROM vault_meta WHERE key = 'device_id'");
  return rows[0]?.value || 'desktop-main';
}

export async function buildManuscriptExportBytes(params: {
  db: SqlitePool; blobsDir: string; deskId: string;
  format: MainManuscriptExportFormat; suggestedName?: string; citationStyle?: CitationStyle;
}): Promise<{
  cleanTitle: string; defaultFilename: string;
  filters: Array<{ name: string; extensions: string[] }>; bytes: Buffer;
}> {
  const core = await loadVaultCore(params.db, params.deskId);
  const desk = core.desks.find((d) => d.id === params.deskId && d.deletedAtHlc === null);
  if (!desk) throw new Error('未找到要导出的白板文稿');

  const [slice, allLeafRows] = await Promise.all([
    core.initialDesk?.deskId === params.deskId
      ? Promise.resolve(core.initialDesk)
      : loadDeskSlice(params.db, params.deskId),
    params.db.queryOnWriter<Record<string, unknown>>('SELECT * FROM leaves WHERE deleted_at_hlc IS NULL')
  ]);
  const allLeavesById = new Map<string, Leaf>();
  for (const row of allLeafRows) {
    const leaf = mapLeafRow(row);
    allLeavesById.set(leaf.id, leaf);
  }
  for (const leaf of slice.leaves) if (!allLeavesById.has(leaf.id)) allLeavesById.set(leaf.id, leaf);

  const projection = projectDeskToManuscript({
    desk, placements: slice.placements, folios: slice.folios, threads: slice.threads, leavesById: allLeavesById
  });
  const cleanTitle = (params.suggestedName ?? '').trim() || desk.title.trim() || '未命名笔记';
  const input = {
    title: cleanTitle, projection, leaves: allLeavesById, citationStyle: params.citationStyle ?? 'gbt7714',
    sources: core.sources, annotations: core.annotations, blobs: core.blobs, blobsDir: params.blobsDir
  };

  if (params.format === 'docx') {
    return {
      cleanTitle, defaultFilename: sanitizeFilename(cleanTitle, 'docx'),
      filters: [{ name: 'Word 文档 (.docx)', extensions: ['docx'] }],
      bytes: Buffer.from(exportManuscriptDocx(input))
    };
  }
  if (params.format === 'html') {
    return {
      cleanTitle, defaultFilename: sanitizeFilename(cleanTitle, 'html'),
      filters: [{ name: 'HTML 单文件网页 (.html)', extensions: ['html'] }],
      bytes: Buffer.from(exportManuscriptHtml(input), 'utf8')
    };
  }
  if (params.format === 'zip') {
    return {
      cleanTitle, defaultFilename: sanitizeFilename(cleanTitle, 'zip'),
      filters: [{ name: 'Markdown 图文包 (.zip)', extensions: ['zip'] }],
      bytes: Buffer.from(exportManuscriptMarkdownBundle(input))
    };
  }
  if (params.format === 'bib') {
    return {
      cleanTitle, defaultFilename: sanitizeFilename(cleanTitle, 'bib'),
      filters: [{ name: 'BibTeX 题录 (.bib)', extensions: ['bib'] }],
      bytes: Buffer.from(exportManuscriptBibTeX(input) || '% 当前文稿暂无引用文献题录\n', 'utf8')
    };
  }
  return {
    cleanTitle, defaultFilename: sanitizeFilename(cleanTitle, 'md'),
    filters: [{ name: 'Markdown 文稿 (.md)', extensions: ['md'] }],
    bytes: Buffer.from(exportManuscriptPlainMarkdown(input), 'utf8')
  };
}

export async function seedBaselineLeafHistoryIfEmpty(db: SqlitePool, vaultDir: string, leafId: string): Promise<void> {
  try {
    if (fs.existsSync(resolveLeafHistoryPath(vaultDir, leafId))) return;
    const rows = await db.query<{ title: string; content_md: string }>(
      'SELECT title, content_md FROM leaves WHERE id = ? AND deleted_at_hlc IS NULL LIMIT 1', [leafId]
    );
    const cur = rows[0];
    if (!cur || (!cur.title.trim() && !cur.content_md.trim())) return;
    const deviceId = await resolveDeviceId(db);
    await recordLeafRevision({ vaultDir, leafId, title: cur.title, contentMd: cur.content_md, source: 'edit', deviceId });
  } catch {}
}

export async function recordEditSnapshotQuietly(
  db: SqlitePool, vaultDir: string, leafId: string,
  title: string, contentMd: string, source: LeafRevisionSource = 'edit'
): Promise<LeafRevisionRecord | null> {
  try {
    if (!title.trim() && !contentMd.trim()) return null;
    const deviceId = await resolveDeviceId(db);
    return (await recordLeafRevision({ vaultDir, leafId, title, contentMd, source, deviceId })).revision;
  } catch { return null; }
}

export async function captureCommitLeafHistory(
  db: SqlitePool, vaultDir: string,
  params: { entities?: UpsertEntityPayload[]; fieldOps?: FieldMutation[] },
  phase: 'before' | 'after'
): Promise<void> {
  const ids = new Set<string>();
  for (const ent of params.entities ?? []) if (ent.leaf && ent.leaf.deletedAtHlc === null) ids.add(ent.leaf.id);
  for (const op of params.fieldOps ?? []) {
    if (op.entityType === 'leaf' && (op.field === 'title' || op.field === 'contentMd')) ids.add(op.entityId);
  }
  if (ids.size === 0) return;
  if (phase === 'before') {
    for (const id of ids) await seedBaselineLeafHistoryIfEmpty(db, vaultDir, id);
    return;
  }
  for (const id of ids) {
    const rows = await db.queryOnWriter<{ title: string; content_md: string }>(
      'SELECT title, content_md FROM leaves WHERE id = ? AND deleted_at_hlc IS NULL LIMIT 1', [id]
    );
    if (rows[0]) await recordEditSnapshotQuietly(db, vaultDir, id, rows[0].title, rows[0].content_md, 'edit');
  }
}

export async function applyRemoteWithHistoryGuard(
  db: SqlitePool, vaultDir: string, ops: ReadonlyArray<IncomingRemoteOp>,
  runApply: () => Promise<{ applied: number }>
): Promise<{ applied: number }> {
  const leafIds = [...new Set(ops.filter((o) => o.entityType === 'leaf').map((o) => o.entityId))];
  const beforeMap = new Map<string, { title: string; contentMd: string }>();
  if (leafIds.length > 0) {
    const rows = await db.queryOnWriter<{ id: string; title: string; content_md: string }>(
      `SELECT id, title, content_md FROM leaves WHERE id IN (${leafIds.map(() => '?').join(',')}) AND deleted_at_hlc IS NULL`,
      leafIds
    );
    for (const r of rows) beforeMap.set(r.id, { title: r.title, contentMd: r.content_md });
  }
  const res = await runApply();
  if (res.applied > 0 && beforeMap.size > 0) {
    const ids = [...beforeMap.keys()];
    const afterRows = await db.queryOnWriter<{ id: string; title: string; content_md: string }>(
      `SELECT id, title, content_md FROM leaves WHERE id IN (${ids.map(() => '?').join(',')})`, ids
    );
    const deviceId = await resolveDeviceId(db);
    for (const after of afterRows) {
      const before = beforeMap.get(after.id);
      if (!before || (!before.title.trim() && !before.contentMd.trim())) continue;
      if (computeLeafRevisionHash(before.title, before.contentMd) !== computeLeafRevisionHash(after.title, after.content_md)) {
        await recordLeafRevision({
          vaultDir, leafId: after.id, title: before.title, contentMd: before.contentMd, source: 'sync-conflict', deviceId
        }).catch(() => {});
      }
    }
  }
  return res;
}

export async function restoreLeafRevisionInDb(params: {
  db: SqlitePool; vaultDir: string; leafId: string; targetRevId: string;
  tickHlc: () => Promise<string>; onVaultMutated?: () => void;
}): Promise<RestoreLeafRevisionResult> {
  const { db, vaultDir, leafId, targetRevId } = params;
  const rows = await db.queryOnWriter<{ title: string; content_md: string; deleted_at_hlc: string | null }>(
    'SELECT title, content_md, deleted_at_hlc FROM leaves WHERE id = ? LIMIT 1', [leafId]
  );
  const cur = rows[0];
  if (!cur || cur.deleted_at_hlc !== null) throw new Error('未找到要恢复的卡片');
  const deviceId = await resolveDeviceId(db);
  const prep = await prepareLeafRevisionRestore({
    vaultDir, leafId, targetRevId, currentTitle: cur.title, currentContentMd: cur.content_md, deviceId
  });
  const nextContentMd = prep.target.contentMd, nextPlainText = markdownToPlainText(nextContentMd);
  const nextTitle = prep.target.title.trim() || extractTitleFromMarkdown(nextContentMd) || '未命名卡片';
  const updatedAt = Date.now();
  const [snapRows, yjsRows] = await Promise.all([
    db.queryOnWriter<{ snapshot_blob: Uint8Array }>('SELECT snapshot_blob FROM yjs_snapshots WHERE leaf_id = ? LIMIT 1', [leafId]),
    db.queryOnWriter<{ update_blob: Uint8Array }>('SELECT update_blob FROM yjs_updates WHERE leaf_id = ? ORDER BY id ASC', [leafId])
  ]);
  const yjsDelta = Buffer.from(
    buildMarkdownYjsUpdate(yjsRows.map((r) => r.update_blob), nextContentMd, { snapshot: snapRows[0]?.snapshot_blob ?? null })
  );
  const baseOpId = crypto.randomUUID(), yjsHlc = await params.tickHlc();

  const syncedFields: ReadonlyArray<[string, unknown]> = [
    ['title', nextTitle], ['plainText', nextPlainText], ['contentMd', nextContentMd], ['updatedAt', updatedAt]
  ];
  const fieldStmts: Array<{ sql: string; params: unknown[] }> = [];
  for (const [field, value] of syncedFields) {
    const fHlc = await params.tickHlc();
    fieldStmts.push(
      {
        sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES ('leaf', ?, ?, ?)
              ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
                WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`,
        params: [leafId, field, fHlc]
      },
      {
        sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
              VALUES (?, ?, 'leaf', ?, 'field', 'none', ?, ?)`,
        params: [`${baseOpId}:${field}`, fHlc, leafId, Buffer.from(JSON.stringify({ field, value }), 'utf8'), updatedAt]
      }
    );
  }

  await db.execute([
    { sql: 'UPDATE leaves SET title = ?, plain_text = ?, content_md = ?, updated_at = ? WHERE id = ?', params: [nextTitle, nextPlainText, nextContentMd, updatedAt, leafId] },
    { sql: 'INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)', params: [leafId, yjsDelta, baseOpId, updatedAt] },
    { sql: "INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at) VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?)", params: [baseOpId, yjsHlc, leafId, yjsDelta, updatedAt] },
    ...fieldStmts,
    { sql: 'DELETE FROM search_fts WHERE leaf_id = ?', params: [leafId] },
    { sql: 'INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)', params: [leafId, tokenizeForFts(nextTitle), tokenizeForFts(nextPlainText)] }
  ]);
  params.onVaultMutated?.();
  return {
    leafId, title: nextTitle, plainText: nextPlainText, contentMd: nextContentMd,
    updatedAt, yjsUpdateBase64: yjsDelta.toString('base64'),
    restoredRevision: prep.target, backupRevision: prep.backup
  };
}

export function registerManuscriptHistoryIpc(deps: {
  app: Pick<App, 'getPath'>; dialog: Pick<Dialog, 'showSaveDialog'>;
  ipcMain: Pick<IpcMain, 'handle'>; isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  getMainWindow: () => BrowserWindow | null; getPool: () => SqlitePool;
  vaultDir: string; blobsDir: string; tickHlc: () => Promise<string>; onVaultMutated: () => void;
}): void {
  deps.ipcMain.handle(
    'cure:manuscript:export',
    async (event, params: { deskId: string; format: MainManuscriptExportFormat; suggestedName: string; citationStyle?: CitationStyle }) => {
      const win = deps.getMainWindow();
      if (!deps.isTrustedSender(event) || !win || win.isDestroyed()) throw new Error('Untrusted sender');
      const built = await buildManuscriptExportBytes({
        db: deps.getPool(), blobsDir: deps.blobsDir, deskId: String(params.deskId || ''),
        format: params.format, suggestedName: params.suggestedName, citationStyle: params.citationStyle
      });
      const res = await deps.dialog.showSaveDialog(win, {
        defaultPath: path.join(deps.app.getPath('documents'), built.defaultFilename),
        filters: built.filters
      });
      if (res.canceled || !res.filePath) return { saved: false };
      fs.writeFileSync(res.filePath, built.bytes);
      return { saved: true, filePath: res.filePath };
    }
  );
  deps.ipcMain.handle('cure:history:list', (event, leafId: string) => {
    if (!deps.isTrustedSender(event)) throw new Error('Untrusted sender');
    return listLeafRevisions(deps.vaultDir, String(leafId || ''), { order: 'desc' });
  });
  deps.ipcMain.handle('cure:history:record', (event, params: { leafId: string; title: string; contentMd: string; source?: LeafRevisionSource }) => {
    if (!deps.isTrustedSender(event)) throw new Error('Untrusted sender');
    return recordEditSnapshotQuietly(deps.getPool(), deps.vaultDir, String(params.leafId || ''), String(params.title ?? ''), String(params.contentMd ?? ''), params.source ?? 'edit');
  });
  deps.ipcMain.handle('cure:history:diff', (event, params: { oldMd: string; newMd: string }) => {
    if (!deps.isTrustedSender(event)) throw new Error('Untrusted sender');
    return diffRevisionLines(String(params?.oldMd ?? ''), String(params?.newMd ?? ''));
  });
  deps.ipcMain.handle('cure:history:restore', (event, params: { leafId: string; targetRevId: string }) => {
    if (!deps.isTrustedSender(event)) throw new Error('Untrusted sender');
    return restoreLeafRevisionInDb({
      db: deps.getPool(), vaultDir: deps.vaultDir, leafId: String(params.leafId || ''),
      targetRevId: String(params.targetRevId || ''), tickHlc: deps.tickHlc, onVaultMutated: deps.onVaultMutated
    });
  });
}

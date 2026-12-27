import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BrowserWindow, Menu, app, dialog, ipcMain, nativeTheme, protocol, safeStorage, shell
} from 'electron';
import {
  HlcClock, buildFtsMatchQuery, classifyFile, fuseRrf, restoreFtsText,
  sanitizeFilename, tokenizeForFts, type BlobMeta, type SearchHit, type ThemePreference, type VaultMeta
} from '@cure/core';
import { readAppConfig, writeAppConfig, type AppConfig } from './config';
import { SqlitePool } from './db/pool';
import {
  CURE_BLOB_PRIVILEGED_SCHEMES,
  ingestLocalFileToCasDir,
  isValidVaultBlobId,
  registerCureBlobProtocol,
  stageBlobForExternalOpen
} from './blobProtocol';
import { clipWebPageSafely, extractArticleFromHtml } from './clipper';
import { createMainOperationAdapter, startLocalBridge, type LocalBridgeHandle } from './localBridge';
import { startMobileBridge, type MobileBridgeHandle } from './mobileBridge';
import { loadAiConfigFile, runAiAgent, saveAiConfigFile } from './aiRunner';
import { parseDocumentBuffer } from './docParser';
import { LocalEmbeddingIndexer } from './embeddings';
import { NativeOcrService } from './ocr';
import {
  applyRemoteOpsInDb, bindSyncTargetInDb, countSyncOutbox,
  peekSyncOutbox, removeSyncOutbox, type IncomingRemoteOp
} from './syncRepository';
import { exportVaultBackupFile, extractAndVerifyVaultBackup, restoreVaultBackupFile } from './vaultBackup';
import { VaultMirrorManager } from './vaultMirror';
import {
  buildEntityUpserts, buildFieldOpStmts, groupYjsRows, loadDeskSlice,
  loadVaultCore, loadVaultSnapshot, mapLeafRow, normalizeSourceKind, safeParseJsonRow
} from './vaultRepository';
import { ensureVaultSeeded } from './welcomeSeedRefresh';
import { executeNodeWebDavRequest } from './webdavProxy';
import {
  applyRemoteWithHistoryGuard,
  captureCommitLeafHistory,
  recordEditSnapshotQuietly,
  registerManuscriptHistoryIpc,
  seedBaselineLeafHistoryIfEmpty
} from './manuscriptHistoryIpc';
import type {
  AiConfigPayload, ExportVaultBackupResult, FieldMutation, ImportedDocumentPayload,
  OcrPageResultPayload, OcrWordBoxPayload, ParsedDocumentPayload, RestoreVaultBackupResult,
  SourceSearchHit, UpsertEntityPayload, WebDavIpcRequest, WebDavIpcResponse
} from '../shared/ipc';

protocol.registerSchemesAsPrivileged(CURE_BLOB_PRIVILEGED_SCHEMES);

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
let mobileBridgePort: number | null = null;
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

function isSameOrInsidePath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function notifyExternalVaultChange(opts?: { fullReset?: boolean }): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('cure:vault:external-change', opts);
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

function isTrustedSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  return mainWindow !== null && !mainWindow.isDestroyed() && event.sender.id === mainWindow.webContents.id;
}

function getPool(): SqlitePool {
  if (!pool) throw new Error('Database not initialized');
  return pool;
}

let vaultBackupBusy = false;
async function withVaultBackupLock<T>(fn: () => Promise<T>): Promise<T> {
  if (vaultBackupBusy) throw new Error('正在执行文库备份或恢复，请稍候再试');
  vaultBackupBusy = true;
  try {
    return await fn();
  } finally {
    vaultBackupBusy = false;
  }
}

function normalizeFsPath(p: string): string {
  return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
}

function promptExportVaultBackup(): Promise<ExportVaultBackupResult> {
  return withVaultBackupLock(async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { saved: false };
    const stamp = new Date().toISOString().slice(0, 10);
    const defaultPath = path.join(app.getPath('documents'), sanitizeFilename(`cure-backup-${stamp}`, 'curebak'));
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出 Cure 整库备份 (.curebak)',
      defaultPath,
      filters: [{ name: 'Cure 整库备份 (.curebak)', extensions: ['curebak'] }]
    });
    if (res.canceled || !res.filePath) return { saved: false };
    if (isSameOrInsidePath(normalizeFsPath(vaultDir), normalizeFsPath(res.filePath))) {
      throw new Error('请将备份文件保存在应用内部文库目录之外的位置');
    }
    const out = await exportVaultBackupFile({
      db: getPool(),
      blobsDir,
      destPath: res.filePath,
      appVersion: app.getVersion()
    });
    return { saved: true, filePath: res.filePath, archiveBytes: out.archiveBytes, counts: out.manifest.counts };
  });
}

function promptRestoreVaultBackup(): Promise<RestoreVaultBackupResult> {
  return withVaultBackupLock(async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { restored: false, canceled: true };
    const pick = await dialog.showOpenDialog(mainWindow, {
      title: '选择要恢复的 Cure 整库备份',
      properties: ['openFile'],
      filters: [{ name: 'Cure 整库备份 (.curebak)', extensions: ['curebak', 'zip'] }]
    });
    if (pick.canceled || pick.filePaths.length === 0) return { restored: false, canceled: true };
    const archivePath = pick.filePaths[0]!;
    if (isSameOrInsidePath(normalizeFsPath(vaultDir), normalizeFsPath(archivePath))) {
      throw new Error('请先将备份文件移出应用内部文库目录后再执行恢复');
    }
    fs.mkdirSync(vaultDir, { recursive: true });
    const stagingDir = path.join(vaultDir, `.restore-staging-${crypto.randomUUID().slice(0, 8)}`);

    let manifest;
    try {
      manifest = await extractAndVerifyVaultBackup(archivePath, stagingDir);
    } catch (err) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      throw err;
    }

    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['取消', '确认恢复'],
      defaultId: 0,
      cancelId: 0,
      title: '确认从备份恢复文库',
      message: '备份文件已通过 SHA-256 完整性校验，确定恢复并替换当前本机文库吗？',
      detail: [
        `备份时间：${new Date(manifest.createdAt).toLocaleString()}（v${manifest.appVersion}）`,
        `包含内容：${manifest.counts.desks} 个白板、${manifest.counts.leaves} 张卡片、${manifest.counts.blobs} 份附件`,
        '',
        '恢复前会自动暂存当前本机数据；若切换途中出现任何异常将自动回滚。'
      ].join('\n')
    });

    if (response !== 1) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      return { restored: false, canceled: true };
    }

    const activeMirrorDir = vaultMirror.getStatus().enabled ? vaultMirror.getStatus().dir : null;
    const sessionFile = path.join(userDataPath, 'cure-sync-session.bin');

    await restoreVaultBackupFile({
      archivePath,
      vaultDir,
      preverifiedStagingDir: stagingDir,
      preverifiedManifest: manifest,
      stopLiveServices: async () => {
        vaultMirror.stop();
        embeddingIndexer.dispose();
        if (fs.existsSync(sessionFile)) fs.rmSync(sessionFile, { force: true });
        if (pool) { await pool.close(); pool = null; }
        mainHlcClock = null;
      },
      reopenLiveServices: async () => {
        fs.mkdirSync(blobsDir, { recursive: true });
        const nextPool = new SqlitePool(dbPath);
        await nextPool.open();
        pool = nextPool;
        await ensureVaultSeeded(nextPool);
        await ensureMainHlcClock(nextPool);
        if (activeMirrorDir && fs.existsSync(activeMirrorDir)) {
          void vaultMirror.start(activeMirrorDir).catch(() => {});
        }
        embeddingIndexer.scheduleBackgroundIndex(2000);
      }
    });

    notifyExternalVaultChange({ fullReset: true });
    return { restored: true, appVersion: manifest.appVersion, createdAt: manifest.createdAt, counts: manifest.counts };
  });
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
      const db = getPool();
      await captureCommitLeafHistory(db, vaultDir, params, 'before');
      const stmts = [
        ...buildEntityUpserts(params.entities ?? []),
        ...buildFieldOpStmts(params.fieldOps ?? [])
      ];
      await db.execute(stmts);
      if (stmts.length > 0) {
        void captureCommitLeafHistory(db, vaultDir, params, 'after');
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
        leafId: string; clientOpId: string; hlc: string; updateBase64: string;
        title: string; plainText: string; contentMd: string; updatedAt: number;
      }
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      await seedBaselineLeafHistoryIfEmpty(getPool(), vaultDir, params.leafId);
      const buf = Buffer.from(params.updateBase64, 'base64');
      const clock = await ensureMainHlcClock(getPool());
      if (params.hlc) clock.receive(params.hlc);
      const syncedFields: ReadonlyArray<[string, unknown]> = [
        ['title', params.title], ['plainText', params.plainText],
        ['contentMd', params.contentMd], ['updatedAt', params.updatedAt]
      ];
      const fieldStmts: Array<{ sql: string; params: unknown[] }> = [];
      for (const [field, value] of syncedFields) {
        const fHlc = clock.tick();
        fieldStmts.push(
          {
            sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES ('leaf', ?, ?, ?)
                  ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE
                    WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`,
            params: [params.leafId, field, fHlc]
          },
          {
            sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
                  VALUES (?, ?, 'leaf', ?, 'field', 'none', ?, ?)`,
            params: [`${params.clientOpId}:${field}`, fHlc, params.leafId, Buffer.from(JSON.stringify({ field, value }), 'utf8'), params.updatedAt]
          }
        );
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
      void recordEditSnapshotQuietly(getPool(), vaultDir, params.leafId, params.title, params.contentMd);
      return { rowCount: Number(stats[0]?.cnt ?? 1), maxRowId: Number(stats[0]?.max_id ?? 0) };
    }
  );

  ipcMain.handle(
    'cure:leaf:compact-yjs',
    async (event, params: { leafId: string; mergedBase64: string; maxRowId: number }) => {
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
      await db.execute([
        { sql: 'DELETE FROM yjs_updates WHERE leaf_id = ? AND id <= ?', params: [params.leafId, maxId] },
        {
          sql: 'INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
          params: [params.leafId, buf, `compact-${crypto.randomUUID()}`, Date.now()]
        }
      ]);
    }
  );

  ipcMain.handle(
    'cure:vault:meta-update',
    async (event, patch: Partial<Pick<VaultMeta, 'serverUrl' | 'syncEnabled' | 'lastPulledSeq' | 'encryptionMode'>>) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const stmts: Array<{ sql: string; params: unknown[] }> = [];
      if (patch.serverUrl !== undefined) {
        stmts.push(
          patch.serverUrl === null
            ? { sql: 'DELETE FROM vault_meta WHERE key = ?', params: ['server_url'] }
            : { sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)', params: ['server_url', patch.serverUrl] }
        );
      }
      if (patch.syncEnabled !== undefined) {
        stmts.push({ sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)', params: ['sync_enabled', patch.syncEnabled ? '1' : '0'] });
      }
      if (patch.lastPulledSeq !== undefined) {
        stmts.push({ sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)', params: ['last_pulled_seq', String(patch.lastPulledSeq)] });
      }
      if (patch.encryptionMode === 'none' || patch.encryptionMode === 'e2ee') {
        stmts.push({ sql: 'INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)', params: ['encryption_mode', patch.encryptionMode] });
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

  ipcMain.handle('cure:backup:export', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return promptExportVaultBackup();
  });

  ipcMain.handle('cure:backup:pick-restore', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return promptRestoreVaultBackup();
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

  const storeBlobBuffer = async (filename: string, mime: string, buf: Buffer, isUploaded = false): Promise<BlobMeta> => {
    const blobId = crypto.createHash('sha256').update(buf).digest('hex');
    const dest = path.join(blobsDir, blobId);
    if (!fs.existsSync(dest)) fs.writeFileSync(dest, buf);
    const meta: BlobMeta = {
      blobId, mime: mime || 'application/octet-stream', size: buf.byteLength,
      filename: path.basename(filename) || 'attachment', isUploaded, localPresent: true, createdAt: Date.now()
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
    const blobId = await ingestLocalFileToCasDir(srcPath, blobsDir);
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
              'pdf', 'docx', 'epub', 'pptx', 'xlsx', 'csv', 'tsv',
              'html', 'htm', 'rtf', 'md', 'markdown', 'txt', 'srt', 'vtt'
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

      const blobId = await ingestLocalFileToCasDir(srcPath, blobsDir);
      const finalDest = path.join(blobsDir, blobId);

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

  const isValidBlobId = isValidVaultBlobId;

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
      const staged = stageBlobForExternalOpen({
        blobsDir,
        blobId: params.blobId,
        filename: String(params.filename || 'attachment')
      });
      if (!staged.ok) return staged;
      if (staged.blockedExt) {
        shell.showItemInFolder(staged.destPath);
        return {
          ok: false,
          error: `出于安全策略，禁止直接运行 .${staged.blockedExt} 可执行或脚本文件；已在文件夹中为你定位`
        };
      }
      const errMsg = await shell.openPath(staged.destPath);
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
    return countSyncOutbox(getPool());
  });

  ipcMain.handle('cure:sync:outbox-peek', async (event, limit = 50) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return peekSyncOutbox(getPool(), limit);
  });

  ipcMain.handle('cure:sync:outbox-remove', async (event, clientOpIds: string[]) => {
    if (!isTrustedSender(event)) return;
    await removeSyncOutbox(getPool(), clientOpIds);
  });

  ipcMain.handle('cure:sync:bind-target', async (event, targetKey: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return bindSyncTargetInDb(getPool(), targetKey);
  });

  ipcMain.handle('cure:sync:apply-remote', async (event, ops: IncomingRemoteOp[]) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const db = getPool();
    const mainClock = await ensureMainHlcClock(db);
    const res = await applyRemoteWithHistoryGuard(db, vaultDir, ops, () => applyRemoteOpsInDb(db, mainClock, ops));
    if (res.applied > 0) {
      vaultMirror.scheduleExport();
      embeddingIndexer.scheduleBackgroundIndex();
    }
    return res;
  });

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

  ipcMain.handle('cure:sync:webdav-request', async (event, req: WebDavIpcRequest): Promise<WebDavIpcResponse> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const blockedLoopbackPorts = [localBridge?.port, mobileBridgePort].filter(
      (p): p is number => typeof p === 'number' && p > 0
    );
    const body = req.bodyBase64 ? new Uint8Array(Buffer.from(req.bodyBase64, 'base64')) : null;
    const res = await executeNodeWebDavRequest(
      { method: req.method, url: req.url, headers: req.headers, body, timeoutMs: req.timeoutMs },
      { blockedLoopbackPorts }
    );
    return { status: res.status, headers: res.headers, bodyBase64: Buffer.from(res.body).toString('base64') };
  });

  ipcMain.handle('cure:sync:webdav-cursor-get', async (event, targetKey: string): Promise<string | null> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const rows = await getPool().query<{ value: string }>("SELECT value FROM vault_meta WHERE key = 'webdav_cursor'");
    if (!rows[0]?.value) return null;
    try {
      const parsed = JSON.parse(rows[0].value) as { targetKey?: string; cursor?: string | null };
      return parsed.targetKey === String(targetKey || '').trim() ? (parsed.cursor ?? null) : null;
    } catch {
      return null;
    }
  });

  ipcMain.handle(
    'cure:sync:webdav-cursor-set',
    async (event, params: { targetKey: string; cursor: string | null }): Promise<void> => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      if (!params.cursor) {
        await getPool().run("DELETE FROM vault_meta WHERE key = 'webdav_cursor'");
        return;
      }
      const payload = JSON.stringify({ targetKey: String(params.targetKey || '').trim(), cursor: params.cursor });
      await getPool().run('INSERT OR REPLACE INTO vault_meta(key, value) VALUES (?, ?)', ['webdav_cursor', payload]);
    }
  );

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

  registerManuscriptHistoryIpc({
    app, dialog, ipcMain, isTrustedSender,
    getMainWindow: () => mainWindow, getPool: () => getPool(),
    vaultDir, blobsDir, tickHlc: () => tickMainHlc(),
    onVaultMutated: () => {
      vaultMirror.scheduleExport();
      embeddingIndexer.scheduleBackgroundIndex();
      mobileBridge?.broadcastChange();
    }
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
        {
          label: '导出整库备份 (.curebak)…',
          click: () => {
            void promptExportVaultBackup().catch((err) => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                void dialog.showMessageBox(mainWindow, {
                  type: 'error',
                  title: '导出备份失败',
                  message: err instanceof Error ? err.message : String(err)
                });
              }
            });
          }
        },
        {
          label: '从备份恢复文库…',
          click: () => {
            void promptRestoreVaultBackup().catch((err) => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                void dialog.showMessageBox(mainWindow, {
                  type: 'error',
                  title: '恢复备份失败',
                  message: err instanceof Error ? err.message : String(err)
                });
              }
            });
          }
        },
        { type: 'separator' },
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
    registerCureBlobProtocol(protocol, {
      blobsDir,
      lookupBlob: async (blobId) => {
        if (!pool) return null;
        const [bRows, sRows] = await Promise.all([
          pool.query<{ local_present: number; mime: string; filename: string }>(
            'SELECT local_present, mime, filename FROM blobs WHERE blob_id = ? LIMIT 1',
            [blobId]
          ),
          pool.query<{ id: string }>(
            'SELECT id FROM sources WHERE blob_id = ? AND deleted_at_hlc IS NULL LIMIT 1',
            [blobId]
          )
        ]);
        if (bRows[0]) {
          return {
            registered: true,
            localPresent: Number(bRows[0].local_present) === 1,
            mime: bRows[0].mime,
            filename: bRows[0].filename
          };
        }
        return { registered: Boolean(sRows[0]), localPresent: false };
      }
    });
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
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('cure:vault:external-change');
          vaultMirror.scheduleExport();
          embeddingIndexer.scheduleBackgroundIndex();
        }
      });
      const mInfo = await mobileBridge.getInfo();
      mobileBridgePort = mInfo.port ?? null;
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

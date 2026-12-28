import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BrowserWindow, app, dialog, ipcMain, nativeTheme, protocol, safeStorage, screen, shell
} from 'electron';
import {
  HlcClock, sanitizeFilename, type ThemePreference, type VaultMeta
} from '@cure/core';
import { isPaperStockId } from '@cure/design-tokens/paper-stocks';
import { DEFAULT_AUTO_BACKUP_KEEP_LAST, readAppConfig, writeAppConfig, type AppConfig } from './config';
import {
  getDefaultAutoBackupsDir, listAutoBackups, readAutoBackupState, runAutoBackupIfDue
} from './autoBackup';
import { SqlitePool } from './db/pool';
import { buildUpsertSearchFtsStmts } from './db/searchFtsHelper';
import { CURE_BLOB_PRIVILEGED_SCHEMES, registerCureBlobProtocol } from './blobProtocol';
import { createMainOperationAdapter, startLocalBridge, type LocalBridgeHandle } from './localBridge';
import { startMobileBridge, type MobileBridgeHandle } from './mobileBridge';
import { abortAllActiveAiRuns, loadAiConfigFile } from './aiRunner';
import {
  captureSafeWindowBounds,
  createPreCloseFlushCoordinator,
  resolveNativeWindowChromeHex,
  sanitizeWindowBoundsForDisplays,
  setupCureApplicationMenu
} from './windowBounds';
import { LocalEmbeddingIndexer } from './embeddings';
import { NativeOcrService } from './ocr';
import { exportVaultBackupFile, extractAndVerifyVaultBackup, restoreVaultBackupFile } from './vaultBackup';
import { EncryptedBackupError, isEncryptedVaultBackupFile } from './vaultBackupCrypto';
import { importMarkdownFolderToVault } from './vaultFolderImporter';
import { VaultMirrorManager } from './vaultMirror';
import {
  buildEntityUpserts, buildFieldOpStmts, groupYjsRows, loadDeskSlice,
  loadVaultCore, loadVaultSnapshot, mapLeafRow
} from './vaultRepository';
import { ensureVaultSeeded } from './welcomeSeedRefresh';
import { executeNodeS3Request } from './s3Proxy';
import {
  captureCommitLeafHistory,
  recordEditSnapshotQuietly,
  registerManuscriptHistoryIpc,
  seedBaselineLeafHistoryIfEmpty
} from './manuscriptHistoryIpc';
import { registerBlobClipperIpc } from './ipc/blobClipperIpc';
import {
  extractAffectedSourceIdsFromCommit,
  registerSearchOcrIpc,
  syncSourceAndAnnotationFtsInDb
} from './ipc/searchOcrIpc';
import { registerSyncAiBridgeIpc } from './ipc/syncAiBridgeIpc';
import type {
  AutoBackupStatusPayload, ExportVaultBackupResult, FieldMutation,
  ImportMarkdownFolderResult, RestoreVaultBackupResult, UpsertEntityPayload
} from '../shared/ipc';

protocol.registerSchemesAsPrivileged(CURE_BLOB_PRIVILEGED_SCHEMES);

const explicitUserData =
  app.commandLine.getSwitchValue('user-data-dir') || process.env.CURE_USER_DATA_DIR;
if (explicitUserData) {
  app.setPath('userData', path.resolve(explicitUserData));
} else if (!app.isPackaged) {
  app.setPath('userData', path.join(app.getPath('appData'), 'cure-dev'));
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
const preCloseFlush = createPreCloseFlushCoordinator(800);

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
let pendingEncryptedRestorePath: string | null = null;
async function withVaultBackupLock<T>(fn: () => Promise<T>): Promise<T> {
  if (vaultBackupBusy) throw new Error('正在执行文库备份或恢复，请稍候再试');
  vaultBackupBusy = true;
  try { return await fn(); } finally { vaultBackupBusy = false; }
}

function normalizeFsPath(p: string): string {
  return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
}

function resolveBackupsDir(): string {
  return config.autoBackup?.backupsDir?.trim()
    ? path.resolve(config.autoBackup.backupsDir.trim())
    : getDefaultAutoBackupsDir(userDataPath);
}

function buildAutoBackupStatusPayload(): AutoBackupStatusPayload {
  const backupsDir = resolveBackupsDir();
  const list = listAutoBackups(backupsDir);
  const st = readAutoBackupState(backupsDir);
  const latest = list[0];
  return {
    enabled: Boolean(config.autoBackup?.enabled),
    keepLast: config.autoBackup?.keepLast ?? DEFAULT_AUTO_BACKUP_KEEP_LAST,
    backupsDir,
    backupsCount: list.length,
    lastBackupAt: st?.lastBackupAt || (latest ? Math.round(latest.mtimeMs) : null),
    lastFileName: st?.lastFileName || latest?.fileName || null,
    lastArchiveBytes: st?.lastArchiveBytes || latest?.sizeBytes || 0
  };
}

async function runAutoBackupCheck(force = false): Promise<AutoBackupStatusPayload> {
  if (!pool) return buildAutoBackupStatusPayload();
  const enabled = Boolean(config.autoBackup?.enabled);
  const keepLast = config.autoBackup?.keepLast ?? DEFAULT_AUTO_BACKUP_KEEP_LAST;
  if (!enabled && !force) return buildAutoBackupStatusPayload();
  await withVaultBackupLock(() =>
    runAutoBackupIfDue({
      db: getPool(), blobsDir, historyDir: path.join(vaultDir, 'history'),
      backupsDir: resolveBackupsDir(), appVersion: app.getVersion(), enabled, keepLast, force
    })
  );
  return buildAutoBackupStatusPayload();
}

function promptExportVaultBackup(opts?: { passphrase?: string }): Promise<ExportVaultBackupResult> {
  return withVaultBackupLock(async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { saved: false };
    const passphrase = typeof opts?.passphrase === 'string' && opts.passphrase.length > 0 ? opts.passphrase : undefined;
    if (passphrase && passphrase.length < 8) throw new Error('备份加密口令至少需要 8 个字符');
    const stamp = new Date().toISOString().slice(0, 10);
    const defaultPath = path.join(app.getPath('documents'), sanitizeFilename(`cure-backup-${stamp}`, 'curebak'));
    const res = await dialog.showSaveDialog(mainWindow, {
      title: passphrase ? '导出口令加密的 Cure 整库备份 (.curebak)' : '导出 Cure 整库备份 (.curebak)',
      defaultPath, filters: [{ name: 'Cure 整库备份 (.curebak)', extensions: ['curebak'] }]
    });
    if (res.canceled || !res.filePath) return { saved: false };
    if (isSameOrInsidePath(normalizeFsPath(vaultDir), normalizeFsPath(res.filePath))) {
      throw new Error('请将备份文件保存在应用内部文库目录之外的位置');
    }
    const out = await exportVaultBackupFile({
      db: getPool(), blobsDir, destPath: res.filePath, appVersion: app.getVersion(), passphrase
    });
    return { saved: true, filePath: res.filePath, archiveBytes: out.archiveBytes, encrypted: out.encrypted, counts: out.manifest.counts };
  });
}

function promptRestoreVaultBackup(opts?: { passphrase?: string; usePendingArchive?: boolean }): Promise<RestoreVaultBackupResult> {
  return withVaultBackupLock(async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { restored: false, canceled: true };
    let archivePath: string | null = null;
    if (opts?.usePendingArchive) {
      if (!pendingEncryptedRestorePath || !fs.existsSync(pendingEncryptedRestorePath)) {
        pendingEncryptedRestorePath = null;
        throw new Error('待解密的备份文件已失效，请重新选择备份文件');
      }
      archivePath = pendingEncryptedRestorePath;
    } else {
      pendingEncryptedRestorePath = null;
      const pick = await dialog.showOpenDialog(mainWindow, {
        title: '选择要恢复的 Cure 整库备份', properties: ['openFile'],
        filters: [{ name: 'Cure 整库备份 (.curebak)', extensions: ['curebak', 'zip'] }]
      });
      if (pick.canceled || pick.filePaths.length === 0) return { restored: false, canceled: true };
      archivePath = pick.filePaths[0]!;
    }
    if (isSameOrInsidePath(normalizeFsPath(vaultDir), normalizeFsPath(archivePath))) {
      throw new Error('请先将备份文件移出应用内部文库目录后再执行恢复');
    }
    const passphrase = typeof opts?.passphrase === 'string' && opts.passphrase.length > 0 ? opts.passphrase : undefined;
    if (isEncryptedVaultBackupFile(archivePath) && !passphrase) {
      pendingEncryptedRestorePath = archivePath;
      return { restored: false, needsPassphrase: true, archiveName: path.basename(archivePath) };
    }
    fs.mkdirSync(vaultDir, { recursive: true });
    const stagingDir = path.join(vaultDir, `.restore-staging-${crypto.randomUUID().slice(0, 8)}`);

    let manifest;
    try {
      manifest = await extractAndVerifyVaultBackup(archivePath, stagingDir, { passphrase });
    } catch (err) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      if (err instanceof EncryptedBackupError && err.code === 'PASSPHRASE_REQUIRED') {
        pendingEncryptedRestorePath = archivePath;
        return { restored: false, needsPassphrase: true, archiveName: path.basename(archivePath) };
      }
      if (!(err instanceof EncryptedBackupError && err.code === 'DECRYPT_FAILED')) {
        pendingEncryptedRestorePath = null;
      }
      throw err;
    }
    pendingEncryptedRestorePath = null;

    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning', buttons: ['取消', '确认恢复'], defaultId: 0, cancelId: 0,
      title: '确认从备份恢复文库',
      message: '备份文件已通过完整性校验，确定恢复并替换当前本机文库吗？',
      detail: [
        `备份时间：${new Date(manifest.createdAt).toLocaleString()}（v${manifest.appVersion}）`,
        `包含内容：${manifest.counts.desks} 个白板、${manifest.counts.leaves} 张卡片、${manifest.counts.blobs} 份附件`,
        '', '恢复前会自动暂存当前本机数据；若切换途中出现任何异常将自动回滚。'
      ].join('\n')
    });

    if (response !== 1) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      return { restored: false, canceled: true };
    }

    const activeMirrorDir = vaultMirror.getStatus().enabled ? vaultMirror.getStatus().dir : null;
    const sessionFile = path.join(userDataPath, 'cure-sync-session.bin');

    await restoreVaultBackupFile({
      archivePath, vaultDir, passphrase, preverifiedStagingDir: stagingDir, preverifiedManifest: manifest,
      stopLiveServices: async () => {
        vaultMirror.stop(); embeddingIndexer.dispose();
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
        if (activeMirrorDir && fs.existsSync(activeMirrorDir)) void vaultMirror.start(activeMirrorDir).catch(() => {});
        embeddingIndexer.scheduleBackgroundIndex(2000);
      }
    });

    notifyExternalVaultChange({ fullReset: true });
    return { restored: true, appVersion: manifest.appVersion, createdAt: manifest.createdAt, counts: manifest.counts };
  });
}

async function promptImportMarkdownFolder(): Promise<ImportMarkdownFolderResult> {
  if (!mainWindow || mainWindow.isDestroyed()) return { imported: false, canceled: true };
  const pick = await dialog.showOpenDialog(mainWindow, {
    title: '选择要导入的 Markdown 知识文件夹',
    properties: ['openDirectory']
  });
  if (pick.canceled || pick.filePaths.length === 0) return { imported: false, canceled: true };
  const folderPath = path.resolve(pick.filePaths[0]!);
  if (
    isSameOrInsidePath(normalizeFsPath(vaultDir), normalizeFsPath(folderPath)) ||
    isSameOrInsidePath(normalizeFsPath(folderPath), normalizeFsPath(vaultDir))
  ) {
    throw new Error('请选择应用内部文库目录之外的 Markdown 文件夹');
  }
  const out = await importMarkdownFolderToVault({ folderPath, db: getPool(), blobsDir });
  vaultMirror.scheduleExport();
  embeddingIndexer.scheduleBackgroundIndex();
  notifyExternalVaultChange();
  return {
    imported: true, rootDeskId: out.rootDeskId, deskTitle: out.rootDeskTitle, deskCount: out.createdDesks,
    folioCount: out.createdFolios, leafCount: out.importedLeaves, blobCount: out.importedBlobs,
    sourceCount: out.importedPdfSources, threadCount: out.createdThreads
  };
}

function registerIpc(): void {
  ipcMain.on('cure:zoom:get-sync', (event) => { event.returnValue = config.zoomPercent / 100; });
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
      mainWindow.setBackgroundColor(resolveNativeWindowChromeHex(config.paperStock, nativeTheme.shouldUseDarkColors));
    }
  });
  ipcMain.handle('cure:appearance:set', (event, params: { theme: ThemePreference; paperStock?: string }) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const pref = params?.theme;
    const nextTheme = pref === 'system' || pref === 'light' || pref === 'dark' ? pref : config.theme;
    const nextStock = isPaperStockId(params?.paperStock) ? params.paperStock : config.paperStock ?? 'xuan';
    config = { ...config, theme: nextTheme, paperStock: nextStock };
    nativeTheme.themeSource = nextTheme;
    writeAppConfig(userDataPath, config);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(resolveNativeWindowChromeHex(nextStock, nativeTheme.shouldUseDarkColors));
    }
  });
  ipcMain.handle('cure:app:flush-before-close-ack', (event, nonce: string) => {
    if (!isTrustedSender(event)) return false;
    return preCloseFlush.acknowledgeFlush(nonce);
  });

  ipcMain.handle('cure:vault:path', (event) => { if (!isTrustedSender(event)) throw new Error('Untrusted sender'); return vaultDir; });
  ipcMain.handle('cure:vault:load', async (event) => { if (!isTrustedSender(event)) throw new Error('Untrusted sender'); return loadVaultSnapshot(getPool()); });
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
    const [leafRows, yjsRows, snapRows] = await Promise.all([
      db.queryOnWriter<Record<string, unknown>>('SELECT * FROM leaves WHERE deleted_at_hlc IS NULL'),
      db.queryOnWriter<{ leaf_id: string; update_blob: Uint8Array }>('SELECT leaf_id, update_blob FROM yjs_updates ORDER BY id ASC'),
      db.queryOnWriter<{ leaf_id: string; snapshot_blob: Uint8Array }>('SELECT leaf_id, snapshot_blob FROM yjs_snapshots')
    ]);
    return { leaves: leafRows.map(mapLeafRow), yjsStates: groupYjsRows(yjsRows, snapRows) };
  });
  ipcMain.handle('cure:leaf:find-desks', async (event, leafId: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const rows = await getPool().query<{ desk_id: string }>('SELECT DISTINCT desk_id FROM placements WHERE leaf_id = ? AND deleted_at_hlc IS NULL', [String(leafId)]);
    return rows.map((r) => r.desk_id);
  });

  const broadcastLocalMutation = (): void => {
    vaultMirror.scheduleExport();
    embeddingIndexer.scheduleBackgroundIndex();
    mobileBridge?.broadcastChange();
  };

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
        const touchedSources = await extractAffectedSourceIdsFromCommit(db, params);
        if (touchedSources.size > 0) await syncSourceAndAnnotationFtsInDb(db, touchedSources);
        void captureCommitLeafHistory(db, vaultDir, params, 'after');
        broadcastLocalMutation();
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
          sql: 'UPDATE leaves SET title = ?, plain_text = ?, content_md = ?, updated_at = ? WHERE id = ?',
          params: [params.title, params.plainText, params.contentMd, params.updatedAt, params.leafId]
        },
        {
          sql: 'INSERT OR IGNORE INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)',
          params: [params.leafId, buf, params.clientOpId, params.updatedAt]
        },
        {
          sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at)
                VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?)`,
          params: [params.clientOpId, params.hlc, params.leafId, buf, params.updatedAt]
        },
        ...fieldStmts,
        ...buildUpsertSearchFtsStmts(params.leafId, params.title, params.plainText)
      ]);
      const stats = await getPool().queryOnWriter<{ cnt: number; max_id: number }>(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id FROM yjs_updates WHERE leaf_id = ?',
        [params.leafId]
      );
      broadcastLocalMutation();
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

  registerSearchOcrIpc({
    ipcMain, isTrustedSender, getPool: () => getPool(),
    blobsDir, ocrService, embeddingIndexer
  });

  registerBlobClipperIpc({
    app, dialog, shell, ipcMain, isTrustedSender,
    getMainWindow: () => mainWindow, getPool: () => getPool(),
    userDataPath, vaultDir, blobsDir, vaultMirror,
    onMirrorDirChanged: (mirrorDir) => { config = { ...config, mirrorDir }; writeAppConfig(userDataPath, config); },
    promptExportVaultBackup,
    promptRestoreVaultBackup,
    getAutoBackupStatus: async () => buildAutoBackupStatusPayload(),
    setAutoBackupEnabled: async ({ enabled, keepLast }) => {
      const nextKeep = Math.max(1, Math.min(60, Math.round(keepLast ?? config.autoBackup?.keepLast ?? DEFAULT_AUTO_BACKUP_KEEP_LAST)));
      config = { ...config, autoBackup: { ...config.autoBackup, enabled: Boolean(enabled), keepLast: nextKeep } };
      writeAppConfig(userDataPath, config);
      return enabled ? runAutoBackupCheck(false) : buildAutoBackupStatusPayload();
    },
    runAutoBackupNow: () => runAutoBackupCheck(true),
    promptImportMarkdownFolder
  });

  registerSyncAiBridgeIpc({
    ipcMain, safeStorage, isTrustedSender,
    getPool: () => getPool(), ensureMainHlcClock,
    userDataPath, vaultDir, embeddingIndexer, mainOperationAdapter,
    getLocalBridge: () => localBridge,
    getMobileBridge: () => mobileBridge,
    getBlockedLoopbackPorts: () =>
      [localBridge?.port, mobileBridgePort].filter((p): p is number => typeof p === 'number' && p > 0),
    onRemoteApplied: () => {
      vaultMirror.scheduleExport();
      embeddingIndexer.scheduleBackgroundIndex();
    },
    executeS3Request: executeNodeS3Request
  });

  registerManuscriptHistoryIpc({
    app, dialog, ipcMain, isTrustedSender,
    getMainWindow: () => mainWindow, getPool: () => getPool(),
    vaultDir, blobsDir, tickHlc: () => tickMainHlc(),
    onVaultMutated: broadcastLocalMutation
  });
}

function createMainWindow(): BrowserWindow {
  nativeTheme.themeSource = config.theme;
  const displays = screen.getAllDisplays().map((d) => d.workArea);
  const primaryWorkArea = screen.getPrimaryDisplay().workArea;
  const bounds = sanitizeWindowBoundsForDisplays(config.windowBounds, displays, primaryWorkArea);
  const iconPath = path.join(__dirname, '../../build/icon.png');
  const win = new BrowserWindow({
    width: bounds.width, height: bounds.height, x: bounds.x, y: bounds.y,
    minWidth: 720, minHeight: 520, title: 'Cure', ...(fs.existsSync(iconPath) ? { icon: iconPath } : {}),
    autoHideMenuBar: true,
    backgroundColor: resolveNativeWindowChromeHex(config.paperStock, nativeTheme.shouldUseDarkColors),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInWorker: false, webSecurity: true
    }
  });

  if (bounds.isMaximized) win.maximize();

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  win.webContents.on('render-process-gone', (_ev, details) => {
    if (details.reason === 'oom' && !win.isDestroyed()) void loadRenderer(win, '?recovery=oom');
  });

  let allowClose = false;
  let closeInProgress = false;
  win.on('close', (e) => {
    if (win.isDestroyed()) return;
    const savedBounds = captureSafeWindowBounds(win, config.windowBounds);
    if (savedBounds) {
      config = { ...config, windowBounds: savedBounds };
      try { writeAppConfig(userDataPath, config); } catch {}
    }
    if (allowClose) return;

    e.preventDefault();
    if (closeInProgress) return;
    closeInProgress = true;
    const activePool = pool;
    void (async () => {
      try {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          await preCloseFlush.requestFlush((nonce) => {
            if (win.isDestroyed() || win.webContents.isDestroyed()) return false;
            win.webContents.send('cure:app:flush-before-close', nonce);
            return true;
          }, 800);
        }
        const sessionFile = path.join(userDataPath, 'cure-sync-session.bin');
        if (activePool && fs.existsSync(sessionFile) && !win.isDestroyed()) {
          const [metaRows, outRows, blobRows] = await Promise.all([
            activePool.queryOnWriter<{ value: string }>("SELECT value FROM vault_meta WHERE key = 'sync_enabled'"),
            activePool.queryOnWriter<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM sync_outbox'),
            activePool.queryOnWriter<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM blobs WHERE local_present = 1 AND is_uploaded = 0')
          ]);
          const pending = (outRows[0]?.cnt ?? 0) + (blobRows[0]?.cnt ?? 0);
          if (metaRows[0]?.value === '1' && pending > 0 && !win.isDestroyed()) {
            const { response } = await dialog.showMessageBox(win, {
              type: 'warning', buttons: ['取消', '仍要退出'], defaultId: 0, cancelId: 0,
              title: '仍有未同步变更', message: `仍有 ${pending} 条变更尚未同步`,
              detail: '你的修改已安全保存在本机，但尚未上传到同步服务器。确定现在退出吗？'
            });
            if (response !== 1) { closeInProgress = false; return; }
          }
        }
      } catch {}
      allowClose = true;
      closeInProgress = false;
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
            registered: true, localPresent: Number(bRows[0].local_present) === 1,
            mime: bRows[0].mime, filename: bRows[0].filename
          };
        }
        return { registered: Boolean(sRows[0]), localPresent: false };
      }
    });
    pool = new SqlitePool(dbPath);
    await pool.open();
    await ensureVaultSeeded(pool);
    void syncSourceAndAnnotationFtsInDb(pool).catch(() => {});
    if (config.mirrorDir && fs.existsSync(config.mirrorDir)) {
      void vaultMirror.start(config.mirrorDir).catch((err) => console.warn('[cure] vault mirror failed:', err));
    }
    if (config.autoBackup?.enabled) {
      setTimeout(() => { void runAutoBackupCheck(false).catch((err) => console.warn('[cure] auto-backup failed:', err)); }, 8000).unref?.();
    }
    embeddingIndexer.scheduleBackgroundIndex(4000);
    try {
      localBridge = await startLocalBridge(userDataPath, mainOperationAdapter);
    } catch (err) {
      console.warn('[cure] local bridge failed:', err);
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
      console.warn('[cure] mobile bridge failed:', err);
    }
    registerIpc();
    setupCureApplicationMenu({
      getMainWindow: () => mainWindow,
      onExportBackup: () => promptExportVaultBackup(),
      onRestoreBackup: () => promptRestoreVaultBackup()
    });
    mainWindow = createMainWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = createMainWindow();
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
    abortAllActiveAiRuns();
    ocrService.dispose();
    embeddingIndexer.dispose();
    vaultMirror.stop();
    try { fs.rmSync(path.join(userDataPath, 'cure-mobile-bridge.json'), { force: true }); } catch {}
    void Promise.race([
      Promise.allSettled([localBridge?.close(), mobileBridge?.close(), pool?.close()]),
      new Promise<void>((resolve) => setTimeout(resolve, 2500))
    ]).finally(() => app.quit());
  });
}

import fs from 'node:fs';
import path from 'node:path';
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
  sanitizeFilename,
  type SearchHit,
  type ThemePreference,
  type VaultMeta
} from '@cure/core';
import type { SequencedOp } from '@cure/sync-protocol';
import { readAppConfig, writeAppConfig, type AppConfig } from './config';
import { registerCureBlobProtocol } from './protocols';
import { clipWebPageSafely, extractArticleFromHtml } from './clipper';
import { PoolDbBackend, VaultService } from './vaultService';
import type { FieldMutation, UpsertEntityPayload } from '../shared/ipc';

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'cure-blob',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
]);

// Isolate dev userData cleanly from packaged installs
if (!app.isPackaged) {
  const devData = path.join(app.getPath('appData'), 'cure-dev');
  app.setPath('userData', devData);
}

const userDataPath = app.getPath('userData');
const vaultDir = path.join(userDataPath, 'vault');

let config: AppConfig = readAppConfig(userDataPath);
let vaultService: VaultService | null = null;
let mainWindow: BrowserWindow | null = null;

function isTrustedSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  return (
    mainWindow !== null &&
    !mainWindow.isDestroyed() &&
    event.sender.id === mainWindow.webContents.id
  );
}

function getVault(): VaultService {
  if (!vaultService) throw new Error('VaultService not initialized');
  return vaultService;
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
    return getVault().getActiveDbPath();
  });

  ipcMain.handle('cure:vault:load', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getVault().loadVaultSnapshot();
  });

  ipcMain.handle(
    'cure:vault:commit',
    async (event, params: { entities?: UpsertEntityPayload[]; fieldOps?: FieldMutation[] }) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      await getVault().commitMutations(params);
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
      await getVault().saveYjsUpdate(params);
    }
  );

  ipcMain.handle(
    'cure:vault:meta-update',
    async (
      event,
      patch: Partial<Pick<VaultMeta, 'serverUrl' | 'syncEnabled' | 'lastPulledSeq'>>
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      await getVault().updateVaultMeta(patch);
    }
  );

  ipcMain.handle('cure:search:leaves', async (event, query: string, limit = 30): Promise<SearchHit[]> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getVault().searchLeaves(query, limit);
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

  ipcMain.handle('cure:blob:import-pdf', async (event) => {
    if (!isTrustedSender(event) || !mainWindow) throw new Error('Untrusted sender');
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '导入 PDF 文献',
      properties: ['openFile'],
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return getVault().importPdfFromPath(res.filePaths[0]!);
  });

  ipcMain.handle(
    'cure:blob:save-bytes',
    async (event, params: { filename: string; mime: string; base64: string }) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      const buf = Buffer.from(params.base64, 'base64');
      if (buf.byteLength > 128 * 1024 * 1024) {
        throw new Error('附件超过 128 MiB 限制');
      }
      return getVault().storeBlobBuffer(params.filename, params.mime, buf);
    }
  );

  ipcMain.handle(
    'cure:blob:resolve-url',
    async (event, params: { blobId: string; mime: string }) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      if (!getVault().hasLocalBlob(params.blobId)) return null;
      return `cure-blob://vault/${encodeURIComponent(params.blobId)}?type=${encodeURIComponent(params.mime || 'application/octet-stream')}`;
    }
  );

  ipcMain.handle('cure:blob:list-pending-uploads', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getVault().listPendingBlobUploads();
  });

  ipcMain.handle('cure:blob:list-missing-downloads', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getVault().listMissingBlobDownloads();
  });

  ipcMain.handle(
    'cure:blob:upload',
    async (
      event,
      params: { serverUrl: string; vaultId: string; blobId: string; mime: string; accessToken: string }
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      return getVault().uploadBlobToServer(params);
    }
  );

  ipcMain.handle(
    'cure:blob:download',
    async (
      event,
      params: {
        serverUrl: string;
        vaultId: string;
        blobId: string;
        mime: string;
        filename: string;
        accessToken: string;
      }
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      return getVault().downloadBlobFromServer(params);
    }
  );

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

  ipcMain.handle('cure:sync:outbox-count', async (event, targetKey?: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getVault().countOutbox(targetKey);
  });

  ipcMain.handle('cure:sync:outbox-peek', async (event, limit = 50, targetKey?: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getVault().peekOutbox(limit, targetKey);
  });

  ipcMain.handle('cure:sync:outbox-remove', async (event, clientOpIds: string[], targetKey?: string) => {
    if (!isTrustedSender(event)) return;
    await getVault().removeOutbox(clientOpIds, targetKey);
  });

  ipcMain.handle('cure:sync:apply-remote', async (event, ops: SequencedOp[]) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getVault().applyRemoteOps(ops);
  });

  ipcMain.handle(
    'cure:sync:switch-target',
    async (
      event,
      params: { targetKey: string; serverUrl: string; vaultId: string; migrateLocalData?: boolean }
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      return getVault().switchSyncTarget(params);
    }
  );

  ipcMain.handle('cure:sync:cursor-get', async (event, targetKey: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getVault().getSyncCursor(targetKey);
  });

  ipcMain.handle(
    'cure:sync:cursor-set',
    async (
      event,
      params: { targetKey: string; serverUrl: string; vaultId: string; seq: number }
    ) => {
      if (!isTrustedSender(event)) throw new Error('Untrusted sender');
      await getVault().setSyncCursor(params);
    }
  );

  ipcMain.handle('cure:sync:repair-placements', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getVault().repairPlacements();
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
      return safeStorage.isEncryptionAvailable()
        ? safeStorage.decryptString(buf)
        : buf.toString('utf8');
    } catch {
      return null;
    }
  });
}

function createMainWindow(): BrowserWindow {
  nativeTheme.themeSource = config.theme;
  const bounds = config.windowBounds;
  const win = new BrowserWindow({
    width: bounds?.width ?? 1380,
    height: bounds?.height ?? 880,
    x: bounds?.x,
    y: bounds?.y,
    minWidth: 720,
    minHeight: 520,
    title: 'Cure',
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

  win.on('close', () => {
    if (win.isDestroyed()) return;
    const isMaximized = win.isMaximized();
    const b = isMaximized ? win.getNormalBounds() : win.getBounds();
    config = { ...config, windowBounds: { ...b, isMaximized } };
    try {
      writeAppConfig(userDataPath, config);
    } catch {
      // ignore on shutdown
    }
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
    vaultService = new VaultService({
      vaultDir,
      createBackend: (dbFile) => new PoolDbBackend(dbFile)
    });
    await vaultService.open();
    registerCureBlobProtocol(() => getVault().getBlobsDir());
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

  app.on('before-quit', () => {
    void vaultService?.close();
  });
}

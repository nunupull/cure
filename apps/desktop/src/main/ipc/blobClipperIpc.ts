import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrowserWindow, type App, type Dialog, type IpcMain, type IpcMainInvokeEvent, type Shell } from 'electron';
import { classifyFile, sanitizeFilename, type BlobMeta } from '@cure/core';
import type { SqlitePool } from '../db/pool';
import { ingestLocalFileToCasDir, isValidVaultBlobId, stageBlobForExternalOpen } from '../blobProtocol';
import { clipWebPageSafely, extractArticleFromHtml } from '../clipper';
import { parseDocumentBuffer } from '../docParser';
import { buildManuscriptExportBytes } from '../manuscriptHistoryIpc';
import { runOrphanBlobGc } from '../orphanBlobGc';
import type { VaultMirrorManager } from '../vaultMirror';
import type {
  AutoBackupStatusPayload, ExportVaultBackupResult, ImportMarkdownFolderResult,
  ImportedDocumentPayload, OrphanBlobGcResultPayload, ParsedDocumentPayload, RestoreVaultBackupResult
} from '../../shared/ipc';

const MAX_INLINE_BLOB_BYTES = 128 * 1024 * 1024;
const MAX_SYNC_BLOB_BYTES = 64 * 1024 * 1024;

export const OFFSCREEN_PDF_WEB_PREFERENCES = Object.freeze({
  sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, webSecurity: true
});
export const OFFSCREEN_PDF_CSP =
  "default-src 'none'; img-src data: cure-blob:; style-src 'unsafe-inline'; font-src data:;";

export function enforcePrintReadyHtmlCsp(rawHtml: string): string {
  const withoutScripts = String(rawHtml ?? '').replace(/<script\b[\s\S]*?<\/script>/gi, '');
  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${OFFSCREEN_PDF_CSP}">`;
  if (/<meta\s+http-equiv=["']?Content-Security-Policy["']?/i.test(withoutScripts)) {
    return withoutScripts.replace(/<meta\s+http-equiv=["']?Content-Security-Policy["']?[^>]*>/i, cspTag);
  }
  if (/<head\b[^>]*>/i.test(withoutScripts)) {
    return withoutScripts.replace(/<head\b[^>]*>/i, (m) => `${m}\n${cspTag}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${cspTag}</head><body>${withoutScripts}</body></html>`;
}

export interface OffscreenPrintWindowLike {
  webContents: {
    setWindowOpenHandler: (fn: () => { action: 'deny' }) => void;
    on: (ev: string, fn: (e: { preventDefault: () => void }) => void) => void;
    printToPDF: (opts: { pageSize: 'A4' | 'Letter'; printBackground: boolean; margins: { top: number; bottom: number; left: number; right: number } }) => Promise<Buffer>;
  };
  loadFile: (filePath: string) => Promise<void>;
  isDestroyed: () => boolean;
  destroy: () => void;
}

export async function renderHtmlOffscreenToPdfBuffer(params: {
  html: string; pageSize: 'A4' | 'Letter'; tempDir?: string;
  createWindow?: (opts: { show: boolean; webPreferences: typeof OFFSCREEN_PDF_WEB_PREFERENCES }) => OffscreenPrintWindowLike;
}): Promise<Buffer> {
  const safeHtml = enforcePrintReadyHtmlCsp(params.html);
  const tmpDir = params.tempDir || os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmpHtmlPath = path.join(tmpDir, `cure-manuscript-print-${crypto.randomUUID()}.html`);
  fs.writeFileSync(tmpHtmlPath, safeHtml, 'utf8');
  const makeWin = params.createWindow ?? ((opts) => new BrowserWindow(opts) as unknown as OffscreenPrintWindowLike);
  const printWin = makeWin({ show: false, webPreferences: OFFSCREEN_PDF_WEB_PREFERENCES });
  try {
    printWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    printWin.webContents.on('will-navigate', (e) => e.preventDefault());
    await printWin.loadFile(tmpHtmlPath);
    return await printWin.webContents.printToPDF({
      pageSize: params.pageSize, printBackground: true, margins: { top: 0.55, bottom: 0.55, left: 0.55, right: 0.55 }
    });
  } finally {
    try { if (!printWin.isDestroyed()) printWin.destroy(); } catch {}
    try { fs.rmSync(tmpHtmlPath, { force: true }); } catch {}
  }
}

function isSameOrInsidePath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export async function storeBlobBytesInCas(params: {
  db: SqlitePool; blobsDir: string; filename: string; mime: string;
  bytes: Uint8Array; expectedBlobId?: string; isUploaded?: boolean;
}): Promise<BlobMeta> {
  const buf = Buffer.isBuffer(params.bytes)
    ? params.bytes
    : Buffer.from(params.bytes.buffer, params.bytes.byteOffset, params.bytes.byteLength);
  if (buf.byteLength > MAX_INLINE_BLOB_BYTES) throw new Error('附件超过 128 MiB 限制');
  const blobId = crypto.createHash('sha256').update(buf).digest('hex');
  if (params.expectedBlobId && /^[0-9a-f]{64}$/i.test(params.expectedBlobId) && blobId !== params.expectedBlobId.toLowerCase()) {
    throw new Error(`附件 SHA-256 摘要校验未通过（期望 ${params.expectedBlobId.slice(0, 12)}…，实际 ${blobId.slice(0, 12)}…）`);
  }
  fs.mkdirSync(params.blobsDir, { recursive: true });
  const dest = path.join(params.blobsDir, blobId);
  if (!fs.existsSync(dest)) {
    const tmp = `${dest}.tmp-${crypto.randomUUID().slice(0, 8)}`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
  }
  const isUploaded = Boolean(params.isUploaded);
  const meta: BlobMeta = {
    blobId, mime: params.mime || 'application/octet-stream', size: buf.byteLength,
    filename: path.basename(params.filename || 'attachment') || 'attachment', isUploaded, localPresent: true, createdAt: Date.now()
  };
  await params.db.run(
    `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(blob_id) DO UPDATE SET local_present = 1, is_uploaded = CASE WHEN excluded.is_uploaded = 1 THEN 1 ELSE blobs.is_uploaded END, filename = excluded.filename`,
    [meta.blobId, meta.mime, meta.size, meta.filename, isUploaded ? 1 : 0, meta.createdAt]
  );
  return meta;
}

export async function readLocalBlobBytesFromCas(
  blobsDir: string, blobId: string, maxBytes = MAX_SYNC_BLOB_BYTES
): Promise<Uint8Array | null> {
  if (!isValidVaultBlobId(String(blobId ?? ''))) return null;
  const filePath = path.join(blobsDir, blobId.toLowerCase());
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (stat.size > maxBytes) throw new Error(`单个同步附件超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 上限`);
  const buf = await fs.promises.readFile(filePath);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export interface RegisterBlobClipperIpcDeps {
  app: Pick<App, 'getPath' | 'getPreferredSystemLanguages'>;
  dialog: Pick<Dialog, 'showOpenDialog' | 'showSaveDialog'>;
  shell: Pick<Shell, 'openPath' | 'showItemInFolder'>;
  ipcMain: Pick<IpcMain, 'handle'>;
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
  getMainWindow: () => BrowserWindow | null; getPool: () => SqlitePool;
  userDataPath: string; vaultDir: string; blobsDir: string; vaultMirror: VaultMirrorManager;
  onMirrorDirChanged: (mirrorDir: string | null) => void;
  promptExportVaultBackup: (opts?: { passphrase?: string }) => Promise<ExportVaultBackupResult>;
  promptRestoreVaultBackup: (opts?: { passphrase?: string; usePendingArchive?: boolean }) => Promise<RestoreVaultBackupResult>;
  getAutoBackupStatus?: () => Promise<AutoBackupStatusPayload>;
  setAutoBackupEnabled?: (params: { enabled: boolean; keepLast?: number }) => Promise<AutoBackupStatusPayload>;
  runAutoBackupNow?: () => Promise<AutoBackupStatusPayload>;
  promptImportMarkdownFolder?: () => Promise<ImportMarkdownFolderResult>;
}

const DEFAULT_AUTO_STATUS: AutoBackupStatusPayload = {
  enabled: false, keepLast: 7, backupsDir: '', backupsCount: 0, lastBackupAt: null, lastFileName: null, lastArchiveBytes: 0
};

export function registerBlobClipperIpc(deps: RegisterBlobClipperIpcDeps): void {
  const {
    app, dialog, shell, ipcMain, isTrustedSender, getMainWindow, getPool,
    userDataPath, vaultDir, blobsDir, vaultMirror, onMirrorDirChanged,
    promptExportVaultBackup, promptRestoreVaultBackup, promptImportMarkdownFolder,
    getAutoBackupStatus, setAutoBackupEnabled, runAutoBackupNow
  } = deps;

  ipcMain.handle('cure:mirror:status', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return vaultMirror.getStatus();
  });

  ipcMain.handle('cure:mirror:pick-enable', async (event) => {
    const win = getMainWindow();
    if (!isTrustedSender(event) || !win) throw new Error('Untrusted sender');
    const res = await dialog.showOpenDialog(win, {
      title: '选择本地同步文件夹', properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const picked = path.resolve(res.filePaths[0]!);
    const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    if (
      isSameOrInsidePath(norm(vaultDir), norm(picked)) || isSameOrInsidePath(norm(picked), norm(vaultDir)) ||
      isSameOrInsidePath(norm(userDataPath), norm(picked)) || isSameOrInsidePath(norm(picked), norm(userDataPath))
    ) {
      return { ...vaultMirror.getStatus(), lastError: '不能选择应用内部数据目录或其上级目录作为同步文件夹' };
    }
    const status = await vaultMirror.start(picked);
    if (status.enabled && status.dir) onMirrorDirChanged(status.dir);
    return status;
  });

  ipcMain.handle('cure:mirror:sync-now', async (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return vaultMirror.syncAllToDisk();
  });

  ipcMain.handle('cure:mirror:disable', (event) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    vaultMirror.stop();
    onMirrorDirChanged(null);
    return vaultMirror.getStatus();
  });

  ipcMain.handle('cure:backup:export', async (event, opts?: { passphrase?: string }) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return promptExportVaultBackup(opts);
  });
  ipcMain.handle('cure:backup:pick-restore', async (event, opts?: { passphrase?: string; usePendingArchive?: boolean }) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return promptRestoreVaultBackup(opts);
  });
  ipcMain.handle('cure:backup:auto-status', async (event): Promise<AutoBackupStatusPayload> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return getAutoBackupStatus ? getAutoBackupStatus() : DEFAULT_AUTO_STATUS;
  });
  ipcMain.handle('cure:backup:auto-set', async (event, params: { enabled: boolean; keepLast?: number }): Promise<AutoBackupStatusPayload> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return setAutoBackupEnabled ? setAutoBackupEnabled(params) : DEFAULT_AUTO_STATUS;
  });
  ipcMain.handle('cure:backup:auto-run-now', async (event): Promise<AutoBackupStatusPayload> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return runAutoBackupNow ? runAutoBackupNow() : DEFAULT_AUTO_STATUS;
  });
  ipcMain.handle('cure:vault:import-folder', async (event): Promise<ImportMarkdownFolderResult> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return promptImportMarkdownFolder ? promptImportMarkdownFolder() : { imported: false, canceled: true };
  });
  ipcMain.handle('cure:vault:gc-blobs', async (event, params?: { dryRun?: boolean }): Promise<OrphanBlobGcResultPayload> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return runOrphanBlobGc({ db: getPool(), blobsDir, historyDir: path.join(vaultDir, 'history'), dryRun: params?.dryRun !== false });
  });

  ipcMain.handle(
    'cure:export:file',
    async (event, params: { suggestedName: string; filters: Array<{ name: string; extensions: string[] }>; content: string }) => {
      const win = getMainWindow();
      if (!isTrustedSender(event) || !win) throw new Error('Untrusted sender');
      const ext = params.filters[0]?.extensions[0] ?? 'md';
      const defaultPath = path.join(app.getPath('documents'), sanitizeFilename(params.suggestedName, ext));
      const res = await dialog.showSaveDialog(win, { defaultPath, filters: params.filters });
      if (res.canceled || !res.filePath) return { saved: false };
      fs.writeFileSync(res.filePath, params.content, 'utf8');
      return { saved: true, filePath: res.filePath };
    }
  );

  ipcMain.handle(
    'cure:import:text-file',
    async (event, params: { title?: string; filters: Array<{ name: string; extensions: string[] }> }) => {
      const win = getMainWindow();
      if (!isTrustedSender(event) || !win) throw new Error('Untrusted sender');
      const res = await dialog.showOpenDialog(win, {
        title: params.title ?? '导入文件', properties: ['openFile'], filters: params.filters
      });
      if (res.canceled || res.filePaths.length === 0) return null;
      const srcPath = res.filePaths[0]!;
      if (fs.statSync(srcPath).size > 5 * 1024 * 1024) throw new Error('导入文件体积超过 5 MiB 上限');
      return { filename: path.basename(srcPath), content: fs.readFileSync(srcPath, 'utf8') };
    }
  );

  const runOffscreenManuscriptPdfSave = async (params: {
    win: BrowserWindow; deskId?: string | null; suggestedName?: string;
    citationStyle?: 'gbt7714' | 'apa7'; html?: string;
  }): Promise<{ saved: boolean; filePath?: string }> => {
    let htmlText = typeof params.html === 'string' && params.html.trim() ? params.html : '';
    let cleanTitle = String(params.suggestedName || '').trim();
    if (!htmlText) {
      let targetDeskId = String(params.deskId || '').trim();
      if (!targetDeskId) {
        const rows = await getPool().query<{ id: string }>(
          'SELECT id FROM desks WHERE deleted_at_hlc IS NULL ORDER BY created_at ASC LIMIT 1'
        );
        targetDeskId = rows[0]?.id ? String(rows[0].id) : '';
      }
      if (!targetDeskId) throw new Error('未找到可导出的白板文稿');
      const built = await buildManuscriptExportBytes({
        db: getPool(), blobsDir, deskId: targetDeskId, format: 'html', suggestedName: cleanTitle || undefined,
        ...(params.citationStyle ? { citationStyle: params.citationStyle } : {})
      } as Parameters<typeof buildManuscriptExportBytes>[0]);
      htmlText = built.bytes.toString('utf8');
      if (!cleanTitle) cleanTitle = built.cleanTitle;
    }
    const defaultPath = path.join(app.getPath('documents'), sanitizeFilename(cleanTitle || '未命名文稿', 'pdf'));
    const res = await dialog.showSaveDialog(params.win, {
      defaultPath, filters: [{ name: 'PDF 文稿 (.pdf)', extensions: ['pdf'] }]
    });
    if (res.canceled || !res.filePath) return { saved: false };
    const langs = app.getPreferredSystemLanguages();
    const pageSize = langs[0]?.startsWith('en-US') || langs[0]?.startsWith('en-CA') ? 'Letter' : 'A4';
    const pdf = await renderHtmlOffscreenToPdfBuffer({
      html: htmlText, pageSize, tempDir: app.getPath('temp')
    });
    fs.writeFileSync(res.filePath, pdf);
    return { saved: true, filePath: res.filePath };
  };

  ipcMain.handle(
    'cure:export:manuscript-pdf',
    async (
      event,
      params: { deskId?: string | null; suggestedName?: string; citationStyle?: 'gbt7714' | 'apa7'; html?: string }
    ) => {
      const win = getMainWindow();
      if (!isTrustedSender(event) || !win) throw new Error('Untrusted sender');
      return runOffscreenManuscriptPdfSave({ win, ...params });
    }
  );

  ipcMain.handle('cure:export:pdf', async (event, suggestedName: string) => {
    const win = getMainWindow();
    if (!isTrustedSender(event) || !win) throw new Error('Untrusted sender');
    return runOffscreenManuscriptPdfSave({ win, suggestedName });
  });

  ipcMain.handle('cure:blob:import-pdf', async (event) => {
    const win = getMainWindow();
    if (!isTrustedSender(event) || !win) throw new Error('Untrusted sender');
    const res = await dialog.showOpenDialog(win, {
      title: '导入 PDF 文献', properties: ['openFile'], filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const srcPath = res.filePaths[0]!;
    const stat = fs.statSync(srcPath);
    if (stat.size > 512 * 1024 * 1024) throw new Error('单个 PDF 体积超过 512 MiB 上限');
    const blobId = await ingestLocalFileToCasDir(srcPath, blobsDir);
    const meta: BlobMeta = {
      blobId, mime: 'application/pdf', size: stat.size,
      filename: path.basename(srcPath), isUploaded: false, localPresent: true, createdAt: Date.now()
    };
    await getPool().run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, ?, ?, ?, 0, 1, ?)
       ON CONFLICT(blob_id) DO UPDATE SET local_present = 1, filename = excluded.filename`,
      [meta.blobId, meta.mime, meta.size, meta.filename, meta.createdAt]
    );
    return meta;
  });

  ipcMain.handle('cure:doc:pick-import', async (event): Promise<ImportedDocumentPayload | null> => {
    const win = getMainWindow();
    if (!isTrustedSender(event) || !win) throw new Error('Untrusted sender');
    const allExts = ['pdf', 'docx', 'epub', 'pptx', 'xlsx', 'csv', 'tsv', 'html', 'htm', 'rtf', 'md', 'markdown', 'txt', 'srt', 'vtt'];
    const res = await dialog.showOpenDialog(win, {
      title: '导入文档到书摘', properties: ['openFile'],
      filters: [
        { name: '所有支持文档', extensions: allExts },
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
    if (stat.size > maxSize) throw new Error(`文件体积超过 ${info.sourceKind === 'pdf' ? '512' : '64'} MiB 上限`);
    const blobId = await ingestLocalFileToCasDir(srcPath, blobsDir);
    const blob: BlobMeta = { blobId, mime: info.mime, size: stat.size, filename, isUploaded: false, localPresent: true, createdAt: Date.now() };
    await getPool().run(
      `INSERT INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at)
       VALUES (?, ?, ?, ?, 0, 1, ?) ON CONFLICT(blob_id) DO UPDATE SET local_present = 1, filename = excluded.filename`,
      [blob.blobId, blob.mime, blob.size, blob.filename, blob.createdAt]
    );
    if (info.sourceKind === 'pdf') return { blob, parsed: null };
    return { blob, parsed: await parseDocumentBuffer({ buffer: fs.readFileSync(path.join(blobsDir, blobId)), filename, mime: info.mime }) };
  });

  ipcMain.handle('cure:doc:parse-blob', async (event, params: { blobId: string; filename: string; mime?: string }): Promise<ParsedDocumentPayload> => {
    if (!isTrustedSender(event) || !isValidVaultBlobId(String(params?.blobId ?? ''))) throw new Error('无效的文档附件标识');
    const filePath = path.join(blobsDir, params.blobId);
    if (!fs.existsSync(filePath)) throw new Error('未找到本地文档附件');
    if (fs.statSync(filePath).size > 64 * 1024 * 1024) throw new Error('文档体积超过 64 MiB 解析上限');
    return parseDocumentBuffer({ buffer: fs.readFileSync(filePath), filename: String(params.filename || 'document.txt'), mime: params.mime });
  });

  ipcMain.handle('cure:blob:open-external', async (event, params: { blobId: string; filename: string }): Promise<{ ok: boolean; error?: string }> => {
    if (!isTrustedSender(event) || !isValidVaultBlobId(String(params?.blobId ?? ''))) return { ok: false, error: '无效的附件标识' };
    const staged = stageBlobForExternalOpen({ blobsDir, blobId: params.blobId, filename: String(params.filename || 'attachment') });
    if (!staged.ok) return staged;
    if (staged.blockedExt) {
      shell.showItemInFolder(staged.destPath);
      return { ok: false, error: `出于安全策略，禁止直接运行 .${staged.blockedExt} 可执行或脚本文件；已在文件夹中为你定位` };
    }
    const errMsg = await shell.openPath(staged.destPath);
    return errMsg ? { ok: false, error: errMsg } : { ok: true };
  });

  ipcMain.handle('cure:blob:export-file', async (event, params: { blobId: string; filename: string }): Promise<{ saved: boolean; filePath?: string }> => {
    const win = getMainWindow();
    if (!isTrustedSender(event) || !win || !isValidVaultBlobId(String(params?.blobId ?? ''))) return { saved: false };
    const srcPath = path.join(blobsDir, params.blobId);
    if (!fs.existsSync(srcPath)) throw new Error('本地未找到该附件文件');
    const defaultPath = path.join(app.getPath('documents'), path.basename(String(params.filename || 'attachment')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'));
    const res = await dialog.showSaveDialog(win, { defaultPath });
    if (res.canceled || !res.filePath) return { saved: false };
    fs.copyFileSync(srcPath, res.filePath);
    return { saved: true, filePath: res.filePath };
  });

  ipcMain.handle('cure:blob:save-bytes', async (event, params: { filename: string; mime: string; bytes?: Uint8Array; base64?: string; expectedBlobId?: string; isUploaded?: boolean }) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const rawBytes = params.bytes instanceof Uint8Array ? params.bytes : Buffer.from(String(params.base64 ?? ''), 'base64');
    return storeBlobBytesInCas({ db: getPool(), blobsDir, filename: params.filename, mime: params.mime, bytes: rawBytes, expectedBlobId: params.expectedBlobId, isUploaded: params.isUploaded });
  });

  ipcMain.handle('cure:blob:write-bytes', async (event, params: { filename: string; mime: string; bytes: Uint8Array; expectedBlobId?: string; isUploaded?: boolean }) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    if (!(params?.bytes instanceof Uint8Array)) throw new Error('无效的二进制附件数据');
    return storeBlobBytesInCas({ db: getPool(), blobsDir, filename: params.filename, mime: params.mime, bytes: params.bytes, expectedBlobId: params.expectedBlobId, isUploaded: params.isUploaded });
  });

  ipcMain.handle('cure:blob:read-bytes', async (event, blobId: string): Promise<Uint8Array | null> => {
    if (!isTrustedSender(event)) return null;
    return readLocalBlobBytesFromCas(blobsDir, blobId);
  });

  ipcMain.handle('cure:blob:read-base64', async (event, blobId: string): Promise<string | null> => {
    if (!isTrustedSender(event)) return null;
    const bytes = await readLocalBlobBytesFromCas(blobsDir, blobId);
    return bytes ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') : null;
  });

  ipcMain.handle('cure:blob:list-pending', async (event): Promise<BlobMeta[]> => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    const rows = await getPool().queryOnWriter<Record<string, unknown>>(
      'SELECT blob_id, mime, size, filename, is_uploaded, local_present, created_at FROM blobs WHERE local_present = 1 AND is_uploaded = 0 ORDER BY created_at ASC'
    );
    return rows.map((r) => ({
      blobId: String(r.blob_id), mime: String(r.mime), size: Number(r.size),
      filename: String(r.filename), isUploaded: false, localPresent: true, createdAt: Number(r.created_at)
    }));
  });

  ipcMain.handle('cure:blob:mark-uploaded', async (event, blobId: string) => {
    if (!isTrustedSender(event) || !isValidVaultBlobId(blobId)) return;
    await getPool().run('UPDATE blobs SET is_uploaded = 1 WHERE blob_id = ?', [blobId]);
  });

  ipcMain.handle('cure:blob:has-local', async (event, blobId: string): Promise<boolean> => {
    if (!isTrustedSender(event) || !isValidVaultBlobId(blobId)) return false;
    return fs.existsSync(path.join(blobsDir, blobId));
  });

  ipcMain.handle('cure:clip:url', async (event, url: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    return clipWebPageSafely(url);
  });

  ipcMain.handle('cure:clip:html', async (event, html: string, sourceUrl?: string) => {
    if (!isTrustedSender(event)) throw new Error('Untrusted sender');
    if (typeof html !== 'string' || html.length > 5 * 1024 * 1024) throw new Error('HTML 内容无效或超过 5 MiB 上限');
    return extractArticleFromHtml(html, sourceUrl || 'https://offline.local/');
  });
}

import { contextBridge, ipcRenderer, webFrame } from 'electron';
import type { AiStreamEventPayload, CureDesktopApi } from '../shared/ipc';

// Apply saved zoom synchronously before first paint to prevent launch jitter
try {
  const initialFactor = ipcRenderer.sendSync('cure:zoom:get-sync') as number;
  if (typeof initialFactor === 'number' && Number.isFinite(initialFactor)) {
    webFrame.setZoomFactor(initialFactor);
  }
} catch {
  // ignore
}

const inFlightMutations = new Set<Promise<unknown>>();

function trackMutation<T>(promise: Promise<T>): Promise<T> {
  inFlightMutations.add(promise);
  return promise.finally(() => {
    inFlightMutations.delete(promise);
  });
}

async function drainInFlightMutations(maxPasses = 4): Promise<void> {
  for (let pass = 0; pass < maxPasses && inFlightMutations.size > 0; pass++) {
    await Promise.allSettled([...inFlightMutations]);
  }
}

const api: CureDesktopApi = {
  getZoomFactorSync: () => ipcRenderer.sendSync('cure:zoom:get-sync') as number,
  getZoomPercent: () => ipcRenderer.invoke('cure:zoom:get'),
  setZoomPercent: (percent) => ipcRenderer.invoke('cure:zoom:set', percent),
  setNativeTheme: (pref) => ipcRenderer.invoke('cure:theme:set', pref),
  setNativeAppearance: (params) => ipcRenderer.invoke('cure:appearance:set', params),
  onFlushBeforeClose: (cb) => {
    const handler = (_event: unknown, nonce: string): void => cb(nonce);
    ipcRenderer.on('cure:app:flush-before-close', handler);
    return () => ipcRenderer.removeListener('cure:app:flush-before-close', handler);
  },
  ackFlushBeforeClose: async (nonce) => {
    await drainInFlightMutations();
    await ipcRenderer.invoke('cure:app:flush-before-close-ack', nonce);
  },
  loadVault: () => ipcRenderer.invoke('cure:vault:load'),
  loadVaultCore: (preferredDeskId) => ipcRenderer.invoke('cure:vault:load-core', preferredDeskId),
  loadDeskEntities: (deskId) => ipcRenderer.invoke('cure:vault:load-desk', deskId),
  loadAllLeaves: () => ipcRenderer.invoke('cure:vault:load-all-leaves'),
  findLeafDesks: (leafId) => ipcRenderer.invoke('cure:leaf:find-desks', leafId),
  getVaultPath: () => ipcRenderer.invoke('cure:vault:path'),
  commitMutations: (params) => trackMutation(ipcRenderer.invoke('cure:vault:commit', params)),
  saveYjsUpdate: (params) => trackMutation(ipcRenderer.invoke('cure:leaf:save-yjs', params)),
  compactYjsUpdates: (params) => trackMutation(ipcRenderer.invoke('cure:leaf:compact-yjs', params)),
  updateVaultMeta: (patch) => trackMutation(ipcRenderer.invoke('cure:vault:meta-update', patch)),
  searchLeaves: (query, limit) => ipcRenderer.invoke('cure:search:leaves', query, limit),
  searchSources: (query, limit) => ipcRenderer.invoke('cure:search:sources', query, limit),
  getIndexedPdfPageCount: (sourceId) => ipcRenderer.invoke('cure:search:pdf-indexed-count', sourceId),
  indexPdfSourcePages: (params) => ipcRenderer.invoke('cure:search:index-pdf-pages', params),
  pickAndImportMarkdownFolder: () => ipcRenderer.invoke('cure:vault:import-folder'),
  getOcrStatus: () => ipcRenderer.invoke('cure:ocr:status'),
  getPdfPageOcr: (sourceId, page) => ipcRenderer.invoke('cure:ocr:get-page', sourceId, page),
  runPdfPageOcr: (params) => ipcRenderer.invoke('cure:ocr:run-page', params),
  getEmbeddingStatus: () => ipcRenderer.invoke('cure:embed:status'),
  rebuildEmbeddings: () => ipcRenderer.invoke('cure:embed:rebuild'),
  getMirrorStatus: () => ipcRenderer.invoke('cure:mirror:status'),
  pickAndEnableMirror: () => ipcRenderer.invoke('cure:mirror:pick-enable'),
  syncMirrorNow: () => ipcRenderer.invoke('cure:mirror:sync-now'),
  disableMirror: () => ipcRenderer.invoke('cure:mirror:disable'),
  exportVaultBackup: (opts) => ipcRenderer.invoke('cure:backup:export', opts),
  pickAndRestoreVaultBackup: (opts) => ipcRenderer.invoke('cure:backup:pick-restore', opts),
  getAutoBackupStatus: () => ipcRenderer.invoke('cure:backup:auto-status'),
  setAutoBackupEnabled: (params) => ipcRenderer.invoke('cure:backup:auto-set', params),
  runAutoBackupNow: () => ipcRenderer.invoke('cure:backup:auto-run-now'),
  exportFile: (params) => ipcRenderer.invoke('cure:export:file', params),
  pickAndImportTextFile: (params) => ipcRenderer.invoke('cure:import:text-file', params),
  exportPdf: (suggestedName) => ipcRenderer.invoke('cure:export:pdf', suggestedName),
  exportManuscriptPdf: (params) => ipcRenderer.invoke('cure:export:manuscript-pdf', params),
  gcOrphanBlobs: (params) => ipcRenderer.invoke('cure:vault:gc-blobs', params),
  pickAndImportPdf: () => ipcRenderer.invoke('cure:blob:import-pdf'),
  pickAndImportDocument: () => ipcRenderer.invoke('cure:doc:pick-import'),
  parseDocumentBlob: (params) => ipcRenderer.invoke('cure:doc:parse-blob', params),
  openBlobExternal: (params) => ipcRenderer.invoke('cure:blob:open-external', params),
  exportBlobFile: (params) => ipcRenderer.invoke('cure:blob:export-file', params),
  ocrImageBlob: (blobId) => ipcRenderer.invoke('cure:ocr:image-blob', blobId),
  saveBlobBytes: (params) => ipcRenderer.invoke('cure:blob:save-bytes', params),
  writeBlobBytes: (params) => ipcRenderer.invoke('cure:blob:write-bytes', params),
  readBlobBytes: (blobId) => ipcRenderer.invoke('cure:blob:read-bytes', blobId),
  resolveBlobUrl: async (blobId, mime) =>
    `cure-blob://vault/${encodeURIComponent(blobId)}?type=${encodeURIComponent(mime)}`,
  listPendingBlobs: () => ipcRenderer.invoke('cure:blob:list-pending'),
  readBlobBase64: (blobId) => ipcRenderer.invoke('cure:blob:read-base64', blobId),
  markBlobUploaded: (blobId) => ipcRenderer.invoke('cure:blob:mark-uploaded', blobId),
  hasLocalBlob: (blobId) => ipcRenderer.invoke('cure:blob:has-local', blobId),
  clipWebUrl: (url) => ipcRenderer.invoke('cure:clip:url', url),
  clipWebHtml: (html, sourceUrl) => ipcRenderer.invoke('cure:clip:html', html, sourceUrl),
  countOutbox: () => ipcRenderer.invoke('cure:sync:outbox-count'),
  peekOutbox: (limit) => ipcRenderer.invoke('cure:sync:outbox-peek', limit),
  removeOutbox: (ids) => ipcRenderer.invoke('cure:sync:outbox-remove', ids),
  applyRemoteOps: (ops) => ipcRenderer.invoke('cure:sync:apply-remote', ops),
  buildCheckpointSnapshotOps: () => ipcRenderer.invoke('cure:sync:checkpoint-ops'),
  bindSyncTarget: (targetKey) => ipcRenderer.invoke('cure:sync:bind-target', targetKey),
  saveSyncSession: (sessionJson) => ipcRenderer.invoke('cure:sync:session-save', sessionJson),
  loadSyncSession: () => ipcRenderer.invoke('cure:sync:session-load'),
  executeWebDavRequest: (req) => ipcRenderer.invoke('cure:sync:webdav-request', req),
  getWebDavCursor: (targetKey) => ipcRenderer.invoke('cure:sync:webdav-cursor-get', targetKey),
  setWebDavCursor: (targetKey, cursor) =>
    ipcRenderer.invoke('cure:sync:webdav-cursor-set', { targetKey, cursor }),
  executeS3Request: (req) => ipcRenderer.invoke('cure:sync:s3-request', req),
  getS3Cursor: (targetKey) => ipcRenderer.invoke('cure:sync:s3-cursor-get', targetKey),
  setS3Cursor: (targetKey, cursor) =>
    ipcRenderer.invoke('cure:sync:s3-cursor-set', { targetKey, cursor }),
  exportManuscript: (params) => ipcRenderer.invoke('cure:manuscript:export', params),
  listLeafHistory: (leafId) => ipcRenderer.invoke('cure:history:list', leafId),
  recordLeafHistory: (params) => ipcRenderer.invoke('cure:history:record', params),
  diffLeafHistory: (params) => ipcRenderer.invoke('cure:history:diff', params),
  restoreLeafHistory: (params) => ipcRenderer.invoke('cure:history:restore', params),
  saveAiConfig: (cfg) => ipcRenderer.invoke('cure:ai:config-save', cfg),
  loadAiConfig: () => ipcRenderer.invoke('cure:ai:config-load'),
  testAiConnection: (cfg) => ipcRenderer.invoke('cure:ai:test', cfg),
  runAiPrompt: (params) => ipcRenderer.invoke('cure:ai:run', params),
  cancelAiPrompt: (requestId) => ipcRenderer.invoke('cure:ai:cancel', requestId),
  onAiStream: (cb) => {
    const handler = (_event: unknown, ev: AiStreamEventPayload): void => cb(ev);
    ipcRenderer.on('cure:ai:stream', handler);
    return () => ipcRenderer.removeListener('cure:ai:stream', handler);
  },
  getLocalBridgeInfo: () => ipcRenderer.invoke('cure:bridge:info'),
  getMobileBridgeInfo: () => ipcRenderer.invoke('cure:mobile-bridge:info'),
  rotateMobileBridgeToken: () => ipcRenderer.invoke('cure:mobile-bridge:rotate'),
  captureScreenshot: () => ipcRenderer.invoke('cure:bridge:screenshot'),
  onVaultExternalChange: (cb) => {
    const handler = (_event: unknown, opts?: { fullReset?: boolean }): void => cb(opts);
    ipcRenderer.on('cure:vault:external-change', handler);
    return () => ipcRenderer.removeListener('cure:vault:external-change', handler);
  }
};

contextBridge.exposeInMainWorld('cureApi', api);

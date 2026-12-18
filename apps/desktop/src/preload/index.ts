import { contextBridge, ipcRenderer, webFrame } from 'electron';
import type { CureDesktopApi } from '../shared/ipc';

// Apply saved zoom synchronously before first paint to prevent launch jitter
try {
  const initialFactor = ipcRenderer.sendSync('cure:zoom:get-sync') as number;
  if (typeof initialFactor === 'number' && Number.isFinite(initialFactor)) {
    webFrame.setZoomFactor(initialFactor);
  }
} catch {
  // ignore
}

const api: CureDesktopApi = {
  getZoomFactorSync: () => ipcRenderer.sendSync('cure:zoom:get-sync') as number,
  getZoomPercent: () => ipcRenderer.invoke('cure:zoom:get'),
  setZoomPercent: (percent) => ipcRenderer.invoke('cure:zoom:set', percent),
  setNativeTheme: (pref) => ipcRenderer.invoke('cure:theme:set', pref),
  loadVault: () => ipcRenderer.invoke('cure:vault:load'),
  getVaultPath: () => ipcRenderer.invoke('cure:vault:path'),
  commitMutations: (params) => ipcRenderer.invoke('cure:vault:commit', params),
  saveYjsUpdate: (params) => ipcRenderer.invoke('cure:leaf:save-yjs', params),
  updateVaultMeta: (patch) => ipcRenderer.invoke('cure:vault:meta-update', patch),
  searchLeaves: (query, limit) => ipcRenderer.invoke('cure:search:leaves', query, limit),
  exportFile: (params) => ipcRenderer.invoke('cure:export:file', params),
  exportPdf: (suggestedName) => ipcRenderer.invoke('cure:export:pdf', suggestedName),
  pickAndImportPdf: () => ipcRenderer.invoke('cure:blob:import-pdf'),
  saveBlobBytes: (params) => ipcRenderer.invoke('cure:blob:save-bytes', params),
  resolveBlobUrl: async (blobId, mime) =>
    `cure-blob://vault/${encodeURIComponent(blobId)}?type=${encodeURIComponent(mime)}`,
  clipWebUrl: (url) => ipcRenderer.invoke('cure:clip:url', url),
  clipWebHtml: (html, sourceUrl) => ipcRenderer.invoke('cure:clip:html', html, sourceUrl),
  countOutbox: () => ipcRenderer.invoke('cure:sync:outbox-count'),
  peekOutbox: (limit) => ipcRenderer.invoke('cure:sync:outbox-peek', limit),
  removeOutbox: (ids) => ipcRenderer.invoke('cure:sync:outbox-remove', ids),
  applyRemoteOps: (ops) => ipcRenderer.invoke('cure:sync:apply-remote', ops),
  saveSyncSession: (sessionJson) => ipcRenderer.invoke('cure:sync:session-save', sessionJson),
  loadSyncSession: () => ipcRenderer.invoke('cure:sync:session-load'),
  saveAiConfig: (cfg) => ipcRenderer.invoke('cure:ai:config-save', cfg),
  loadAiConfig: () => ipcRenderer.invoke('cure:ai:config-load'),
  runAiPrompt: (params) => ipcRenderer.invoke('cure:ai:run', params),
  getLocalBridgeInfo: () => ipcRenderer.invoke('cure:bridge:info'),
  captureScreenshot: () => ipcRenderer.invoke('cure:bridge:screenshot'),
  onVaultExternalChange: (cb) => {
    const handler = (): void => cb();
    ipcRenderer.on('cure:vault:external-change', handler);
    return () => ipcRenderer.removeListener('cure:vault:external-change', handler);
  }
};

contextBridge.exposeInMainWorld('cureApi', api);

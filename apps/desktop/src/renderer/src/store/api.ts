/**
 * Unified backend bridge: uses Electron's `window.cureApi` (native SQLite WAL worker pool,
 * CAS blobs via `cure-blob://` with 206 Range, SSRF-safe web clipper) when running inside
 * Electron, and falls back to an isolated localStorage + IndexedDB store for standalone
 * browser dev preview (`npm run dev:web`).
 */

import * as Y from 'yjs';
import TurndownService from 'turndown';
import {
  CURE_CONSTANTS,
  createWelcomeSeed,
  type BlobMeta,
  type Leaf,
  type SearchHit,
  type VaultSnapshot
} from '@cure/core';
import type { ClippedArticlePayload, CureDesktopApi } from '../../../shared/ipc';
import { base64ToUint8, uint8ToBase64 } from './ydocHub';

declare global {
  interface Window {
    cureApi?: CureDesktopApi;
  }
}

const WEB_KEY = 'cure:web-preview-vault:v1';
const WEB_BLOB_DB = 'cure-web-preview-blobs';
const WEB_BLOB_STORE = 'blobs';

function openBlobDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(WEB_BLOB_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(WEB_BLOB_STORE)) {
        req.result.createObjectStore(WEB_BLOB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function putWebBlob(blobId: string, bytes: ArrayBuffer): Promise<void> {
  const db = await openBlobDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(WEB_BLOB_STORE, 'readwrite');
    tx.objectStore(WEB_BLOB_STORE).put(bytes, blobId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function getWebBlob(blobId: string): Promise<ArrayBuffer | null> {
  const db = await openBlobDb();
  const data = await new Promise<ArrayBuffer | null>((resolve, reject) => {
    const tx = db.transaction(WEB_BLOB_STORE, 'readonly');
    const req = tx.objectStore(WEB_BLOB_STORE).get(blobId);
    req.onsuccess = () => resolve((req.result as ArrayBuffer | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return data;
}

async function sha256HexBrowser(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function normalizeLeaf(l: Partial<Leaf> & Pick<Leaf, 'id' | 'title' | 'plainText' | 'contentMd' | 'createdAt' | 'updatedAt' | 'deletedAtHlc'>): Leaf {
  return {
    ...l,
    tags: Array.isArray(l.tags) ? l.tags : [],
    status: l.status === 'inbox' || l.status === 'draft' || l.status === 'done' ? l.status : 'note',
    sourceId: l.sourceId ?? null,
    sourcePage: typeof l.sourcePage === 'number' ? l.sourcePage : null,
    sourceAnnotationId: l.sourceAnnotationId ?? null,
    daybookDate: l.daybookDate ?? null,
    createdBy: l.createdBy === 'ai' ? 'ai' : 'user',
    kind: l.kind === 'widget' ? 'widget' : 'note',
    widgetCode: typeof l.widgetCode === 'string' ? l.widgetCode : '',
    widgetData: l.widgetData && typeof l.widgetData === 'object' ? l.widgetData : {}
  };
}

function createWebFallbackApi(): CureDesktopApi {
  let zoom = 100;
  const objectUrlCache = new Map<string, string>();

  const read = (): VaultSnapshot => {
    try {
      const raw = localStorage.getItem(WEB_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<VaultSnapshot>;
        if (parsed && parsed.meta && Array.isArray(parsed.leaves)) {
          return {
            meta: { ...parsed.meta, schemaVersion: CURE_CONSTANTS.SCHEMA_VERSION },
            leaves: parsed.leaves.map(normalizeLeaf),
            desks: parsed.desks ?? [],
            folios: parsed.folios ?? [],
            placements: parsed.placements ?? [],
            threads: parsed.threads ?? [],
            blobs: parsed.blobs ?? [],
            sources: parsed.sources ?? [],
            annotations: parsed.annotations ?? [],
            inkStrokes: parsed.inkStrokes ?? [],
            yjsStates: parsed.yjsStates ?? {}
          };
        }
      }
    } catch {
      // ignore
    }
    const seed = createWelcomeSeed(Date.now());
    const snap: VaultSnapshot = {
      meta: {
        vaultId: 'web-preview-vault',
        deviceId: 'web-preview-device',
        encryptionMode: 'none',
        lastPulledSeq: 0,
        schemaVersion: CURE_CONSTANTS.SCHEMA_VERSION,
        serverUrl: null,
        syncEnabled: false
      },
      leaves: seed.leaves,
      desks: [seed.desk],
      folios: seed.folios,
      placements: seed.placements,
      threads: seed.threads,
      blobs: [],
      sources: [],
      annotations: [],
      inkStrokes: [],
      yjsStates: {}
    };
    localStorage.setItem(WEB_KEY, JSON.stringify(snap));
    return snap;
  };

  const write = (snap: VaultSnapshot): void => {
    try {
      localStorage.setItem(WEB_KEY, JSON.stringify(snap));
    } catch {
      // quota guard
    }
  };

  const upsert = <T extends { id: string }>(arr: T[], item: T): T[] => {
    const idx = arr.findIndex((x) => x.id === item.id);
    if (idx === -1) return [...arr, item];
    const next = [...arr];
    next[idx] = item;
    return next;
  };

  const saveWebBuffer = async (filename: string, mime: string, buf: ArrayBuffer): Promise<BlobMeta> => {
    const blobId = await sha256HexBrowser(buf);
    await putWebBlob(blobId, buf);
    const meta: BlobMeta = {
      blobId,
      mime: mime || 'application/octet-stream',
      size: buf.byteLength,
      filename,
      isUploaded: false,
      localPresent: true,
      createdAt: Date.now()
    };
    const snap = read();
    const exists = snap.blobs.some((b) => b.blobId === blobId);
    if (!exists) {
      snap.blobs = [...snap.blobs, meta];
      write(snap);
    }
    return meta;
  };

  return {
    getZoomFactorSync: () => zoom / 100,
    getZoomPercent: async () => zoom,
    setZoomPercent: async (p) => {
      zoom = p;
      return zoom;
    },
    setNativeTheme: async () => {},
    getVaultPath: async () => 'Browser Preview (localStorage)',
    loadVault: async () => read(),
    commitMutations: async ({ entities }) => {
      if (!entities || entities.length === 0) return;
      const snap = read();
      for (const e of entities) {
        if (e.leaf) snap.leaves = upsert(snap.leaves, e.leaf);
        if (e.desk) snap.desks = upsert(snap.desks, e.desk);
        if (e.folio) snap.folios = upsert(snap.folios, e.folio);
        if (e.placement) snap.placements = upsert(snap.placements, e.placement);
        if (e.thread) snap.threads = upsert(snap.threads, e.thread);
        if (e.source) snap.sources = upsert(snap.sources, e.source);
        if (e.annotation) snap.annotations = upsert(snap.annotations, e.annotation);
        if (e.inkStroke) snap.inkStrokes = upsert(snap.inkStrokes ?? [], e.inkStroke);
      }
      write(snap);
    },
    saveYjsUpdate: async (params) => {
      const snap = read();
      snap.leaves = snap.leaves.map((l) =>
        l.id === params.leafId
          ? {
              ...l,
              title: params.title,
              plainText: params.plainText,
              contentMd: params.contentMd,
              updatedAt: params.updatedAt
            }
          : l
      );
      const prevList: string[] = snap.yjsStates[params.leafId]
        ? (JSON.parse(snap.yjsStates[params.leafId]!) as string[])
        : [];
      prevList.push(params.updateBase64);
      // Compact via Y.mergeUpdates instead of slicing off the head (which would drop the base state)
      if (prevList.length > 16) {
        try {
          const compacted = uint8ToBase64(Y.mergeUpdates(prevList.map(base64ToUint8)));
          snap.yjsStates[params.leafId] = JSON.stringify([compacted]);
        } catch {
          snap.yjsStates[params.leafId] = JSON.stringify(prevList);
        }
      } else {
        snap.yjsStates[params.leafId] = JSON.stringify(prevList);
      }
      write(snap);
    },
    updateVaultMeta: async (patch) => {
      const snap = read();
      snap.meta = { ...snap.meta, ...patch };
      write(snap);
    },
    searchLeaves: async (query, limit = 30): Promise<SearchHit[]> => {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const snap = read();
      const hits: SearchHit[] = [];
      for (const l of snap.leaves) {
        if (l.deletedAtHlc !== null) continue;
        const hay = `${l.title}\n${l.tags.join(' ')}\n${l.plainText}`.toLowerCase();
        const pos = hay.indexOf(q);
        if (pos === -1) continue;
        const bodyPos = l.plainText.toLowerCase().indexOf(q);
        const start = Math.max(0, bodyPos - 24);
        const snippet =
          bodyPos >= 0
            ? l.plainText.slice(start, start + 90).replace(/\n+/g, ' ')
            : l.plainText.slice(0, 90).replace(/\n+/g, ' ');
        hits.push({ leafId: l.id, title: l.title, snippet, rank: pos });
      }
      return hits.sort((a, b) => a.rank - b.rank).slice(0, limit);
    },
    exportFile: async ({ suggestedName, content }) => {
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = suggestedName;
      a.click();
      URL.revokeObjectURL(url);
      return { saved: true, filePath: suggestedName };
    },
    exportPdf: async () => {
      window.print();
      return { saved: true };
    },
    pickAndImportPdf: async () => {
      return new Promise<BlobMeta | null>((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'application/pdf,.pdf';
        input.onchange = async () => {
          const file = input.files?.[0];
          if (!file) {
            resolve(null);
            return;
          }
          try {
            const buf = await file.arrayBuffer();
            resolve(await saveWebBuffer(file.name, 'application/pdf', buf));
          } catch {
            resolve(null);
          }
        };
        input.oncancel = () => resolve(null);
        input.click();
      });
    },
    saveBlobBytes: async ({ filename, mime, base64 }) => {
      const bytes = base64ToUint8(base64);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return saveWebBuffer(filename, mime, copy.buffer);
    },
    resolveBlobUrl: async (blobId, mime) => {
      const cached = objectUrlCache.get(blobId);
      if (cached) return cached;
      const buf = await getWebBlob(blobId);
      if (!buf) return null;
      const url = URL.createObjectURL(new Blob([buf], { type: mime || 'application/octet-stream' }));
      objectUrlCache.set(blobId, url);
      return url;
    },
    clipWebUrl: async () => {
      throw new Error('浏览器预览受 CORS 限制，无法直接跨站抓取 URL；请切至「粘贴 HTML / 正文」或在 Electron 桌面端使用。');
    },
    clipWebHtml: async (html, sourceUrl = 'https://offline.local/'): Promise<ClippedArticlePayload> => {
      const { Readability } = await import('@mozilla/readability');
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, 'text/html');
      const parsed = new Readability(doc.cloneNode(true) as Document, { charThreshold: 40 }).parse();
      const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
      td.remove(['script', 'style', 'noscript', 'iframe']);
      const contentHtml = parsed?.content || doc.body?.innerHTML || html;
      const contentMd = td.turndown(contentHtml).trim();
      const title = (parsed?.title || doc.title || contentMd.split('\n')[0] || '未命名文章')
        .replace(/^#+\s*/, '')
        .trim()
        .slice(0, 180);
      return {
        url: sourceUrl,
        title: title || '未命名文章',
        author: (parsed?.byline || '').trim(),
        siteName: (parsed?.siteName || '').trim(),
        excerpt: (parsed?.excerpt || contentMd.slice(0, 180)).replace(/\s+/g, ' ').trim().slice(0, 240),
        contentHtml,
        contentMd
      };
    },
    countOutbox: async () => 0,
    peekOutbox: async () => [],
    removeOutbox: async () => {},
    applyRemoteOps: async () => ({ applied: 0 }),
    saveSyncSession: async (raw) => {
      if (raw === null) localStorage.removeItem('cure:sync-session');
      else localStorage.setItem('cure:sync-session', raw);
    },
    loadSyncSession: async () => localStorage.getItem('cure:sync-session'),
    saveAiConfig: async (cfg) => {
      sessionStorage.setItem('cure:ai-config', JSON.stringify(cfg));
    },
    loadAiConfig: async () => {
      try {
        const raw = sessionStorage.getItem('cure:ai-config');
        if (raw) return JSON.parse(raw);
      } catch {}
      return {
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5:7b',
        apiKey: '',
        maxSteps: 8,
        maxTotalTokens: 32000,
        maxWriteOps: 12
      };
    },
    runAiPrompt: async () => ({
      ok: false,
      reply: '',
      error: '浏览器预览模式请改用 Electron 桌面端运行 AI 助手（桌面端内置 safeStorage 密钥加密与无 CORS 限制的 OpenAI 兼容调用）。',
      steps: [],
      budget: {
        steps: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        writeOps: 0,
        elapsedMs: 0,
        limits: { maxSteps: 8, maxTotalTokens: 32000, maxWriteOps: 12, maxDurationMs: 90000 }
      }
    }),
    getLocalBridgeInfo: async () => ({ running: false }),
    captureScreenshot: async () => ({ available: false, note: '仅 Electron 桌面端支持窗口截图' }),
    onVaultExternalChange: () => () => {}
  };
}

export const desktopApi: CureDesktopApi = window.cureApi ?? createWebFallbackApi();
export const isElectronEnv = Boolean(window.cureApi);

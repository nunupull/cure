/**
 * Unified backend bridge: uses Electron's `window.cureApi` (native SQLite WAL worker pool,
 * CAS blobs via `cure-blob://` with 206 Range, SSRF-safe web clipper) when running inside
 * Electron, and falls back to an isolated localStorage + IndexedDB store for standalone
 * browser dev preview (`npm run dev:web`).
 */

import {
  CURE_CONSTANTS,
  classifyFile,
  createWelcomeSeed,
  decodeTextBuffer,
  type BlobMeta,
  type Leaf,
  type SearchHit,
  type SourceKind,
  type VaultSnapshot
} from '@cure/core';
import type {
  ClippedArticlePayload,
  CureDesktopApi,
  DeskBundleSlice,
  ImportedDocumentPayload,
  ParsedDocumentPayload
} from '../../../shared/ipc';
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
    kind: l.kind === 'widget' || l.kind === 'asset' ? l.kind : 'note',
    widgetCode: typeof l.widgetCode === 'string' ? l.widgetCode : '',
    widgetData: l.widgetData && typeof l.widgetData === 'object' ? l.widgetData : {}
  };
}

function escapeHtmlLite(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

async function parseWebDocumentBytes(
  bytes: Uint8Array,
  filename: string,
  mime?: string
): Promise<ParsedDocumentPayload> {
  const info = classifyFile(filename, mime);
  const stem = filename.replace(/\.[^.]+$/, '').trim() || filename;
  if (info.sourceKind === 'html') {
    const html = decodeTextBuffer(bytes);
    return {
      sourceKind: 'html',
      title: stem,
      author: '',
      excerpt: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 220),
      pageCount: 1,
      contentHtml: html,
      contentMd: '',
      plainText: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      formatLabel: 'HTML'
    };
  }
  if (info.isTextBased || info.ext === '.csv' || info.ext === '.tsv') {
    const text = decodeTextBuffer(bytes);
    const contentHtml =
      info.sourceKind === 'markdown'
        ? ((await import('marked')).marked.parse(text, { async: false, gfm: true, breaks: true }) as string)
        : `<pre>${escapeHtmlLite(text)}</pre>`;
    return {
      sourceKind: info.sourceKind ?? 'text',
      title: stem,
      author: '',
      excerpt: text.replace(/\s+/g, ' ').trim().slice(0, 220),
      pageCount: 1,
      contentHtml,
      contentMd: text,
      plainText: text,
      formatLabel: info.formatLabel
    };
  }
  return {
    sourceKind: info.sourceKind ?? 'text',
    title: stem,
    author: '',
    excerpt: `${info.formatLabel} 文件完整离线解析请在桌面端查看`,
    pageCount: 1,
    contentHtml: `<p>已保存原文件（${escapeHtmlLite(filename)}）。Word / EPUB / PPTX / XLSX 的离线解析请在 Cure 桌面端打开查看，或点击上方「导出原文件」。</p>`,
    contentMd: '',
    plainText: stem,
    formatLabel: info.formatLabel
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

  const saveWebBuffer = async (
    filename: string,
    mime: string,
    buf: ArrayBuffer,
    isUploaded = false
  ): Promise<BlobMeta> => {
    const blobId = await sha256HexBrowser(buf);
    await putWebBlob(blobId, buf);
    const meta: BlobMeta = {
      blobId,
      mime: mime || 'application/octet-stream',
      size: buf.byteLength,
      filename,
      isUploaded,
      localPresent: true,
      createdAt: Date.now()
    };
    const snap = read();
    const exists = snap.blobs.some((b) => b.blobId === blobId);
    if (!exists) {
      snap.blobs = [...snap.blobs, meta];
      write(snap);
    } else if (isUploaded) {
      snap.blobs = snap.blobs.map((b) => (b.blobId === blobId ? { ...b, isUploaded: true } : b));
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
    loadVaultCore: async (preferredDeskId) => {
      const snap = read();
      const activeDesks = snap.desks.filter((d) => d.deletedAtHlc === null);
      const chosen =
        (preferredDeskId ? activeDesks.find((d) => d.id === preferredDeskId) : undefined) ??
        [...activeDesks].sort((a, b) => a.createdAt - b.createdAt)[0] ??
        null;
      const sliceDesk = (deskId: string): DeskBundleSlice => {
        const placements = snap.placements.filter((p) => p.deskId === deskId && p.deletedAtHlc === null);
        const leafIdSet = new Set(placements.map((p) => p.leafId));
        const leaves = snap.leaves.filter((l) => l.deletedAtHlc === null && leafIdSet.has(l.id));
        const yjsStates: Record<string, string> = {};
        for (const lid of leafIdSet) {
          if (snap.yjsStates[lid]) yjsStates[lid] = snap.yjsStates[lid]!;
        }
        return {
          deskId,
          folios: snap.folios.filter((f) => f.deskId === deskId && f.deletedAtHlc === null),
          placements,
          threads: snap.threads.filter((t) => t.deskId === deskId && t.deletedAtHlc === null),
          inkStrokes: (snap.inkStrokes ?? []).filter((k) => k.deskId === deskId && k.deletedAtHlc === null),
          leaves,
          yjsStates
        };
      };
      return {
        meta: snap.meta,
        desks: snap.desks,
        blobs: snap.blobs,
        sources: snap.sources ?? [],
        annotations: snap.annotations ?? [],
        initialDesk: chosen ? sliceDesk(chosen.id) : null
      };
    },
    loadDeskEntities: async (deskId) => {
      const snap = read();
      const placements = snap.placements.filter((p) => p.deskId === deskId && p.deletedAtHlc === null);
      const leafIdSet = new Set(placements.map((p) => p.leafId));
      const leaves = snap.leaves.filter((l) => l.deletedAtHlc === null && leafIdSet.has(l.id));
      const yjsStates: Record<string, string> = {};
      for (const lid of leafIdSet) {
        if (snap.yjsStates[lid]) yjsStates[lid] = snap.yjsStates[lid]!;
      }
      return {
        deskId,
        folios: snap.folios.filter((f) => f.deskId === deskId && f.deletedAtHlc === null),
        placements,
        threads: snap.threads.filter((t) => t.deskId === deskId && t.deletedAtHlc === null),
        inkStrokes: (snap.inkStrokes ?? []).filter((k) => k.deskId === deskId && k.deletedAtHlc === null),
        leaves,
        yjsStates
      };
    },
    loadAllLeaves: async () => {
      const snap = read();
      return {
        leaves: snap.leaves.filter((l) => l.deletedAtHlc === null),
        yjsStates: snap.yjsStates
      };
    },
    findLeafDesks: async (leafId) => {
      const snap = read();
      const set = new Set<string>();
      for (const p of snap.placements) {
        if (p.leafId === leafId && p.deletedAtHlc === null) set.add(p.deskId);
      }
      return [...set];
    },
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
          const Y = await import('yjs');
          const compacted = uint8ToBase64(Y.mergeUpdates(prevList.map(base64ToUint8)));
          snap.yjsStates[params.leafId] = JSON.stringify([compacted]);
          write(snap);
          return { rowCount: 1, maxRowId: 1 };
        } catch {
          snap.yjsStates[params.leafId] = JSON.stringify(prevList);
        }
      } else {
        snap.yjsStates[params.leafId] = JSON.stringify(prevList);
      }
      write(snap);
      return { rowCount: prevList.length, maxRowId: prevList.length };
    },
    compactYjsUpdates: async ({ leafId, mergedBase64 }) => {
      const snap = read();
      snap.yjsStates[leafId] = JSON.stringify([mergedBase64]);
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
    searchSources: async (query, limit = 10) => {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const snap = read();
      const hits: Array<{ sourceId: string; title: string; kind: SourceKind; page: number; snippet: string; rank: number }> = [];
      for (const s of snap.sources ?? []) {
        if (s.deletedAtHlc !== null) continue;
        const hay = `${s.title}\n${s.contentMd}\n${s.excerpt}`.toLowerCase();
        const pos = hay.indexOf(q);
        if (pos === -1) continue;
        const bodyPos = (s.contentMd || s.excerpt).toLowerCase().indexOf(q);
        const raw = s.contentMd || s.excerpt;
        const snippet = bodyPos >= 0 ? raw.slice(Math.max(0, bodyPos - 20), bodyPos + 80).replace(/\n+/g, ' ') : raw.slice(0, 80);
        hits.push({ sourceId: s.id, title: s.title, kind: s.kind, page: 0, snippet, rank: pos });
      }
      return hits.sort((a, b) => a.rank - b.rank).slice(0, limit);
    },
    getIndexedPdfPageCount: async () => 0,
    indexPdfSourcePages: async ({ pages }) => ({ indexedPages: pages.length }),
    pickAndImportMarkdownFolder: async () => ({ imported: false, canceled: true }),
    getOcrStatus: async () => ({ available: false, platform: 'web', lang: null, langs: [] }),
    getPdfPageOcr: async () => null,
    runPdfPageOcr: async () => ({ ok: false, lang: '', text: '', words: [], error: '仅桌面端支持系统原生 OCR' }),
    getEmbeddingStatus: async () => ({ enabled: false, model: '', indexed: 0, total: 0, indexing: false, lastError: null }),
    rebuildEmbeddings: async () => ({ indexed: 0, skipped: 0, error: '仅桌面端支持本地向量索引' }),
    getMirrorStatus: async () => ({ enabled: false, dir: null, leafCount: 0, deskCount: 0, lastSyncedAt: null, lastError: null }),
    pickAndEnableMirror: async () => null,
    syncMirrorNow: async () => ({ enabled: false, dir: null, leafCount: 0, deskCount: 0, lastSyncedAt: null, lastError: null }),
    disableMirror: async () => ({ enabled: false, dir: null, leafCount: 0, deskCount: 0, lastSyncedAt: null, lastError: null }),
    exportVaultBackup: async () => {
      throw new Error('仅 Cure 桌面端支持导出含二进制附件的 .curebak 整库归档');
    },
    pickAndRestoreVaultBackup: async () => {
      throw new Error('仅 Cure 桌面端支持从 .curebak 归档恢复本地文库');
    },
    getAutoBackupStatus: async () => ({
      enabled: false, keepLast: 7, backupsDir: '', backupsCount: 0,
      lastBackupAt: null, lastFileName: null, lastArchiveBytes: 0
    }),
    setAutoBackupEnabled: async ({ enabled, keepLast = 7 }) => ({
      enabled, keepLast, backupsDir: '', backupsCount: 0,
      lastBackupAt: null, lastFileName: null, lastArchiveBytes: 0
    }),
    runAutoBackupNow: async () => ({
      enabled: false, keepLast: 7, backupsDir: '', backupsCount: 0,
      lastBackupAt: null, lastFileName: null, lastArchiveBytes: 0
    }),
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
    pickAndImportTextFile: async ({ filters }) =>
      new Promise<{ filename: string; content: string } | null>((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = filters.flatMap((f) => f.extensions).map((ext) => `.${ext.replace(/^\.+/, '')}`).join(',');
        input.onchange = async () => {
          const file = input.files?.[0];
          if (!file) { resolve(null); return; }
          if (file.size > 5 * 1024 * 1024) { reject(new Error('导入文件体积超过 5 MiB 上限')); return; }
          try { resolve({ filename: file.name, content: await file.text() }); } catch (err) { reject(err); }
        };
        input.oncancel = () => resolve(null);
        input.click();
      }),
    exportPdf: async () => { window.print(); return { saved: true }; },
    exportManuscriptPdf: undefined as unknown as CureDesktopApi['exportManuscriptPdf'],
    gcOrphanBlobs: async (params) => ({
      dryRun: params?.dryRun !== false, pendingOutboxCount: 0, scannedBlobFiles: 0,
      referencedBlobCount: 0, orphanCount: 0, reclaimableBytes: 0, deletedCount: 0, reclaimedBytes: 0, orphans: []
    }),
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
    pickAndImportDocument: async (): Promise<ImportedDocumentPayload | null> => {
      return new Promise<ImportedDocumentPayload | null>((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.pdf,.docx,.epub,.pptx,.xlsx,.csv,.tsv,.html,.htm,.rtf,.md,.markdown,.txt,.srt,.vtt';
        input.onchange = async () => {
          const file = input.files?.[0];
          if (!file) {
            resolve(null);
            return;
          }
          try {
            const info = classifyFile(file.name, file.type);
            const buf = await file.arrayBuffer();
            const blob = await saveWebBuffer(file.name, info.mime, buf);
            if (info.sourceKind === 'pdf') {
              resolve({ blob, parsed: null });
              return;
            }
            const parsed = await parseWebDocumentBytes(new Uint8Array(buf), file.name, info.mime);
            resolve({ blob, parsed });
          } catch {
            resolve(null);
          }
        };
        input.oncancel = () => resolve(null);
        input.click();
      });
    },
    parseDocumentBlob: async ({ blobId, filename, mime }): Promise<ParsedDocumentPayload> => {
      const buf = await getWebBlob(blobId);
      if (!buf) {
        const stem = filename.replace(/\.[^.]+$/, '').trim() || filename;
        return {
          sourceKind: 'text',
          title: stem,
          author: '',
          excerpt: '未找到本地文件内容',
          pageCount: 1,
          contentHtml: '<p>未找到本地文件内容</p>',
          contentMd: '',
          plainText: '',
          formatLabel: 'FILE'
        };
      }
      return parseWebDocumentBytes(new Uint8Array(buf), filename, mime);
    },
    openBlobExternal: async ({ blobId }) => {
      const url = objectUrlCache.get(blobId) ?? (await (async () => {
        const buf = await getWebBlob(blobId);
        if (!buf) return null;
        const u = URL.createObjectURL(new Blob([buf]));
        objectUrlCache.set(blobId, u);
        return u;
      })());
      if (!url) return { ok: false, error: '未找到本地附件' };
      window.open(url, '_blank', 'noopener');
      return { ok: true };
    },
    exportBlobFile: async ({ blobId, filename }) => {
      const buf = await getWebBlob(blobId);
      if (!buf) return { saved: false };
      const url = URL.createObjectURL(new Blob([buf]));
      const a = document.createElement('a');
      a.href = url;
      a.download = filename || 'attachment';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return { saved: true };
    },
    ocrImageBlob: async () => ({ ok: false, lang: '', text: '', words: [], error: '仅桌面端支持系统原生 OCR' }),
    saveBlobBytes: async ({ filename, mime, bytes, base64, isUploaded }) => {
      const raw = bytes ?? base64ToUint8(base64 ?? '');
      const copy = new Uint8Array(raw.byteLength);
      copy.set(raw);
      return saveWebBuffer(filename, mime, copy.buffer, Boolean(isUploaded));
    },
    writeBlobBytes: async ({ filename, mime, bytes, isUploaded }) => {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return saveWebBuffer(filename, mime, copy.buffer, Boolean(isUploaded));
    },
    readBlobBytes: async (blobId) => {
      const buf = await getWebBlob(blobId);
      return buf ? new Uint8Array(buf) : null;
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
    listPendingBlobs: async () => read().blobs.filter((b) => b.localPresent && !b.isUploaded),
    readBlobBase64: async (blobId) => {
      const buf = await getWebBlob(blobId);
      return buf ? uint8ToBase64(new Uint8Array(buf)) : null;
    },
    markBlobUploaded: async (blobId) => {
      const snap = read();
      snap.blobs = snap.blobs.map((b) => (b.blobId === blobId ? { ...b, isUploaded: true } : b));
      write(snap);
    },
    hasLocalBlob: async (blobId) => (await getWebBlob(blobId)) !== null,
    clipWebUrl: async () => {
      throw new Error('浏览器预览受安全策略限制，无法直接抓取外部网页；请切换到「粘贴 HTML / 正文」或在 Cure 桌面端使用。');
    },
    clipWebHtml: async (html, sourceUrl = 'https://offline.local/'): Promise<ClippedArticlePayload> => {
      const [{ Readability }, { default: TurndownService }] = await Promise.all([
        import('@mozilla/readability'),
        import('turndown')
      ]);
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
    buildCheckpointSnapshotOps: async () => {
      const snap = read();
      const { encodeVaultSnapshotToCheckpointOps } = await import('@cure/sync-protocol');
      return encodeVaultSnapshotToCheckpointOps(snap, { deviceId: snap.meta.deviceId });
    },
    bindSyncTarget: async (targetKey) => {
      const prev = localStorage.getItem('cure:sync-target-key');
      const switched = Boolean(prev && prev !== targetKey);
      localStorage.setItem('cure:sync-target-key', targetKey);
      return { switched };
    },
    saveSyncSession: async (raw) => {
      if (raw === null) localStorage.removeItem('cure:sync-session');
      else localStorage.setItem('cure:sync-session', raw);
    },
    loadSyncSession: async () => localStorage.getItem('cure:sync-session'),
    executeWebDavRequest: async (req) => {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), req.timeoutMs ?? 20_000);
      try {
        let body: BodyInit | undefined;
        const srcBytes = req.body ?? (req.bodyBase64 ? base64ToUint8(req.bodyBase64) : null);
        if (srcBytes) { const copy = new Uint8Array(srcBytes.byteLength); copy.set(srcBytes); body = copy; }
        const res = await fetch(req.url, { method: req.method, headers: req.headers, body, signal: ctrl.signal });
        const headers: Record<string, string> = {};
        res.headers.forEach((val, key) => { headers[key.toLowerCase()] = val; });
        const buf = req.method === 'HEAD' ? new Uint8Array(0) : new Uint8Array(await res.arrayBuffer());
        return { status: res.status, headers, body: buf, bodyBase64: req.binaryResponse ? '' : uint8ToBase64(buf) };
      } finally { window.clearTimeout(timer); }
    },
    getWebDavCursor: async (targetKey) => {
      try {
        const parsed = JSON.parse(localStorage.getItem('cure:webdav-cursor') ?? '') as { targetKey?: string; cursor?: string | null };
        return parsed.targetKey === targetKey ? (parsed.cursor ?? null) : null;
      } catch { return null; }
    },
    setWebDavCursor: async (targetKey, cursor) => {
      if (!cursor) localStorage.removeItem('cure:webdav-cursor');
      else localStorage.setItem('cure:webdav-cursor', JSON.stringify({ targetKey, cursor }));
    },
    executeS3Request: async (req) => {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), req.timeoutMs ?? 20_000);
      try {
        let body: BodyInit | undefined;
        const srcBytes = req.body ?? (req.bodyBase64 ? base64ToUint8(req.bodyBase64) : null);
        if (srcBytes) { const copy = new Uint8Array(srcBytes.byteLength); copy.set(srcBytes); body = copy; }
        const res = await fetch(req.url, { method: req.method, headers: req.headers, body, signal: ctrl.signal });
        const headers: Record<string, string> = {};
        res.headers.forEach((val, key) => { headers[key.toLowerCase()] = val; });
        const buf = req.method === 'HEAD' ? new Uint8Array(0) : new Uint8Array(await res.arrayBuffer());
        return { status: res.status, headers, body: buf };
      } finally { window.clearTimeout(timer); }
    },
    getS3Cursor: async (targetKey) => {
      try {
        const parsed = JSON.parse(localStorage.getItem('cure:s3-cursor') ?? '') as { targetKey?: string; cursor?: string | null };
        return parsed.targetKey === targetKey ? (parsed.cursor ?? null) : null;
      } catch { return null; }
    },
    setS3Cursor: async (targetKey, cursor) => {
      if (!cursor) localStorage.removeItem('cure:s3-cursor');
      else localStorage.setItem('cure:s3-cursor', JSON.stringify({ targetKey, cursor }));
    },
    exportManuscript: undefined as unknown as CureDesktopApi['exportManuscript'],
    listLeafHistory: async (leafId) => {
      try {
        const raw = localStorage.getItem(`cure:leaf-history:${leafId}`);
        return raw ? JSON.parse(raw) : [];
      } catch { return []; }
    },
    recordLeafHistory: async ({ leafId, title, contentMd, source = 'edit' }) => {
      const list = await createWebFallbackApi().listLeafHistory(leafId);
      const rev = {
        revId: `rev-${Date.now().toString(36)}`, leafId, contentHash: `${title.length}:${contentMd.length}`,
        createdAt: Date.now(), source, title, contentMd, deviceId: 'web-preview'
      };
      localStorage.setItem(`cure:leaf-history:${leafId}`, JSON.stringify([rev, ...list].slice(0, 50)));
      return rev;
    },
    diffLeafHistory: async ({ oldMd, newMd }) => [
      ...(oldMd ? oldMd.split('\n').map((text, i) => ({ type: 'remove' as const, text, oldLineNumber: i + 1, newLineNumber: null })) : []),
      ...(newMd ? newMd.split('\n').map((text, i) => ({ type: 'add' as const, text, oldLineNumber: null, newLineNumber: i + 1 })) : [])
    ],
    restoreLeafHistory: async ({ leafId, targetRevId }) => {
      const list = await createWebFallbackApi().listLeafHistory(leafId);
      const target = list.find((r) => r.revId === targetRevId);
      if (!target) throw new Error('未找到历史版本');
      return {
        leafId, title: target.title || '未命名卡片', plainText: target.contentMd, contentMd: target.contentMd,
        updatedAt: Date.now(), yjsUpdateBase64: '', restoredRevision: target, backupRevision: target
      };
    },
    saveAiConfig: async (cfg) => {
      let prevEmbedding = '';
      if (cfg.embeddingModel === undefined) {
        try {
          prevEmbedding = (JSON.parse(sessionStorage.getItem('cure:ai-config') ?? '{}') as { embeddingModel?: string }).embeddingModel ?? '';
        } catch {}
      }
      sessionStorage.setItem('cure:ai-config', JSON.stringify({ ...cfg, embeddingModel: cfg.embeddingModel ?? prevEmbedding }));
    },
    loadAiConfig: async () => {
      try {
        const raw = sessionStorage.getItem('cure:ai-config');
        if (raw) {
          const parsed = JSON.parse(raw);
          const legacyMap: Record<string, string> = {
            'qwen2.5:7b': 'qwen3.5:9b',
            'gpt-4o-mini': 'gpt-6-luna',
            'google/gemini-2.5-flash': 'google/gemini-4-neon'
          };
          if (!String(parsed?.apiKey ?? '').trim() && legacyMap[String(parsed?.model ?? '')]) {
            return { ...parsed, model: legacyMap[String(parsed.model)] };
          }
          return parsed;
        }
      } catch {}
      return {
        baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.5:9b', embeddingModel: '', apiKey: '',
        maxSteps: 8, maxTotalTokens: 32000, maxWriteOps: 12, disableThinking: false
      };
    },
    testAiConnection: async () => ({
      ok: false, latencyMs: 0, message: '浏览器预览模式暂不支持直接测试模型连接，请在 Cure 桌面端使用。'
    }),
    runAiPrompt: async () => ({
      ok: false, reply: '', error: '浏览器预览模式暂不支持直接调用 AI 接口，请在 Cure 桌面端使用 AI 助手。', steps: [],
      budget: {
        steps: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, writeOps: 0, elapsedMs: 0,
        limits: { maxSteps: 8, maxTotalTokens: 32000, maxWriteOps: 12, maxDurationMs: 90000 }
      }
    }),
    cancelAiPrompt: async () => ({ canceled: false }),
    onAiStream: () => () => {},
    getLocalBridgeInfo: async () => ({ running: false }),
    getMobileBridgeInfo: async () => ({ running: false, connectedClients: 0, mobileDistReady: false }),
    rotateMobileBridgeToken: async () => ({ running: false, connectedClients: 0, mobileDistReady: false }),
    captureScreenshot: async () => ({ available: false, note: '仅 Electron 桌面端支持窗口截图' }),
    onVaultExternalChange: () => () => {}
  };
}

const hostCureApi = typeof window !== 'undefined' ? window.cureApi : undefined;
export const desktopApi: CureDesktopApi = hostCureApi ?? createWebFallbackApi();
export const isElectronEnv = Boolean(hostCureApi);

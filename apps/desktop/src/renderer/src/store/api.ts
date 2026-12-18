/**
 * Unified backend bridge: uses Electron's `window.cureApi` (native SQLite WAL worker pool,
 * CAS blobs via `cure-blob://` with 206 Range, SSRF-safe web clipper) when running inside
 * Electron, and falls back to an isolated target-scoped localStorage + IndexedDB store for
 * standalone browser dev preview (`npm run dev:web`).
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
import {
  normalizeServerOrigin,
  type AttachmentRef,
  type SyncOpEnvelope
} from '@cure/sync-protocol';
import type { ClippedArticlePayload, CureDesktopApi } from '../../../shared/ipc';
import { base64ToUint8, uint8ToBase64 } from './ydocHub';

declare global {
  interface Window {
    cureApi?: CureDesktopApi;
  }
}

const WEB_DEFAULT_KEY = 'cure:web-preview-vault:v1';
const WEB_REGISTRY_KEY = 'cure:web-preview-targets:v1';
const WEB_BLOB_DB = 'cure-web-preview-blobs';
const WEB_BLOB_STORE = 'blobs';

function getStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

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

async function putWebBlob(key: string, bytes: ArrayBuffer): Promise<void> {
  const db = await openBlobDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(WEB_BLOB_STORE, 'readwrite');
    tx.objectStore(WEB_BLOB_STORE).put(bytes, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function getWebBlob(key: string): Promise<ArrayBuffer | null> {
  const db = await openBlobDb();
  const data = await new Promise<ArrayBuffer | null>((resolve, reject) => {
    const tx = db.transaction(WEB_BLOB_STORE, 'readonly');
    const req = tx.objectStore(WEB_BLOB_STORE).get(key);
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

function normalizeLeaf(
  l: Partial<Leaf> &
    Pick<Leaf, 'id' | 'title' | 'plainText' | 'contentMd' | 'createdAt' | 'updatedAt' | 'deletedAtHlc'>
): Leaf {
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

interface WebTargetSlot {
  storageKey: string;
  boundTargetKey: string;
}

interface WebVaultPayload extends VaultSnapshot {
  boundTargetKey?: string;
  cursorsByTarget?: Record<string, number>;
  outboxByTarget?: Record<string, SyncOpEnvelope[]>;
}

function createWebFallbackApi(): CureDesktopApi {
  let zoom = 100;
  const objectUrlCache = new Map<string, string>();
  const memFallback = new Map<string, string>();

  const readRaw = (k: string): string | null => {
    const ls = getStorage();
    return ls ? ls.getItem(k) : (memFallback.get(k) ?? null);
  };

  const writeRaw = (k: string, v: string | null): void => {
    const ls = getStorage();
    if (v === null) {
      ls?.removeItem(k);
      memFallback.delete(k);
      return;
    }
    try {
      if (ls) ls.setItem(k, v);
      else memFallback.set(k, v);
    } catch {
      // quota guard
    }
  };

  const readRegistry = (): { activeKey: string; targets: Record<string, WebTargetSlot> } => {
    try {
      const raw = readRaw(WEB_REGISTRY_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { activeKey?: string; targets?: Record<string, WebTargetSlot> };
        if (parsed.activeKey) {
          return { activeKey: parsed.activeKey, targets: parsed.targets ?? {} };
        }
      }
    } catch {
      // ignore
    }
    return { activeKey: WEB_DEFAULT_KEY, targets: {} };
  };

  const writeRegistry = (reg: { activeKey: string; targets: Record<string, WebTargetSlot> }): void => {
    writeRaw(WEB_REGISTRY_KEY, JSON.stringify(reg));
  };

  const read = (seedIfMissing = true): WebVaultPayload => {
    const reg = readRegistry();
    try {
      const raw = readRaw(reg.activeKey);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<WebVaultPayload>;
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
            yjsStates: parsed.yjsStates ?? {},
            boundTargetKey: parsed.boundTargetKey ?? '',
            cursorsByTarget: parsed.cursorsByTarget ?? {},
            outboxByTarget: parsed.outboxByTarget ?? {}
          };
        }
      }
    } catch {
      // ignore
    }
    const seed = seedIfMissing ? createWelcomeSeed(Date.now()) : null;
    const snap: WebVaultPayload = {
      meta: {
        vaultId: 'web-preview-vault',
        deviceId: 'web-preview-device',
        encryptionMode: 'none',
        lastPulledSeq: 0,
        schemaVersion: CURE_CONSTANTS.SCHEMA_VERSION,
        serverUrl: null,
        syncEnabled: false
      },
      leaves: seed ? seed.leaves : [],
      desks: seed ? [seed.desk] : [],
      folios: seed ? seed.folios : [],
      placements: seed ? seed.placements : [],
      threads: seed ? seed.threads : [],
      blobs: [],
      sources: [],
      annotations: [],
      inkStrokes: [],
      yjsStates: {},
      boundTargetKey: '',
      cursorsByTarget: {},
      outboxByTarget: {}
    };
    writeRaw(reg.activeKey, JSON.stringify(snap));
    return snap;
  };

  const write = (snap: WebVaultPayload): void => {
    const reg = readRegistry();
    writeRaw(reg.activeKey, JSON.stringify(snap));
  };

  const blobSlotKey = (blobId: string): string => {
    const reg = readRegistry();
    return `${reg.activeKey}:${blobId}`;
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
    await putWebBlob(blobSlotKey(blobId), buf);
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
    const idx = snap.blobs.findIndex((b) => b.blobId === blobId);
    if (idx === -1) snap.blobs = [...snap.blobs, meta];
    else snap.blobs[idx] = { ...snap.blobs[idx]!, localPresent: true };
    write(snap);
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
    getVaultPath: async () => `Browser Preview (${readRegistry().activeKey})`,
    loadVault: async () => {
      const snap = read();
      const { boundTargetKey: _b, cursorsByTarget: _c, outboxByTarget: _o, ...clean } = snap;
      return clean;
    },
    commitMutations: async ({ entities, fieldOps }) => {
      const snap = read();
      for (const e of entities ?? []) {
        if (e.leaf) snap.leaves = upsert(snap.leaves, e.leaf);
        if (e.desk) snap.desks = upsert(snap.desks, e.desk);
        if (e.folio) snap.folios = upsert(snap.folios, e.folio);
        if (e.placement) snap.placements = upsert(snap.placements, e.placement);
        if (e.thread) snap.threads = upsert(snap.threads, e.thread);
        if (e.source) snap.sources = upsert(snap.sources, e.source);
        if (e.annotation) snap.annotations = upsert(snap.annotations, e.annotation);
        if (e.inkStroke) snap.inkStrokes = upsert(snap.inkStrokes ?? [], e.inkStroke);
      }
      if (fieldOps && fieldOps.length > 0) {
        const tk = snap.boundTargetKey ?? '';
        const outboxMap = { ...(snap.outboxByTarget ?? {}) };
        const queue = [...(outboxMap[tk] ?? [])];
        for (const op of fieldOps) {
          const payloadObj: Record<string, unknown> = { field: op.field, value: op.value };
          if (op.seed) payloadObj.seed = op.seed;
          queue.push({
            clientOpId: op.clientOpId,
            hlc: op.hlc,
            entityType: op.entityType,
            entityId: op.entityId,
            kind: 'field',
            encryptionMode: 'none',
            keyId: null,
            nonce: null,
            payload: uint8ToBase64(new TextEncoder().encode(JSON.stringify(payloadObj)))
          });
        }
        outboxMap[tk] = queue;
        snap.outboxByTarget = outboxMap;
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
      const tk = snap.boundTargetKey ?? '';
      const outboxMap = { ...(snap.outboxByTarget ?? {}) };
      outboxMap[tk] = [
        ...(outboxMap[tk] ?? []),
        {
          clientOpId: params.clientOpId,
          hlc: params.hlc,
          entityType: 'leaf',
          entityId: params.leafId,
          kind: 'yjs_update',
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: params.updateBase64
        }
      ];
      snap.outboxByTarget = outboxMap;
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
      const slot = blobSlotKey(blobId);
      const cached = objectUrlCache.get(slot);
      if (cached) return cached;
      const buf = await getWebBlob(slot);
      if (!buf) return null;
      const url = URL.createObjectURL(new Blob([buf], { type: mime || 'application/octet-stream' }));
      objectUrlCache.set(slot, url);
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
    countOutbox: async (targetKey) => {
      const snap = read();
      const tk = targetKey !== undefined ? targetKey.trim() : (snap.boundTargetKey ?? '');
      if (targetKey !== undefined && !tk) return 0;
      return (snap.outboxByTarget?.[tk] ?? []).length;
    },
    peekOutbox: async (limit, targetKey) => {
      const snap = read();
      const tk = (targetKey ?? snap.boundTargetKey ?? '').trim();
      if (!tk) return [];
      return (snap.outboxByTarget?.[tk] ?? []).slice(0, limit);
    },
    removeOutbox: async (ids, targetKey) => {
      const snap = read();
      const tk = (targetKey ?? snap.boundTargetKey ?? '').trim();
      if (!tk) return;
      const removeSet = new Set(ids);
      const outboxMap = { ...(snap.outboxByTarget ?? {}) };
      outboxMap[tk] = (outboxMap[tk] ?? []).filter((o) => !removeSet.has(o.clientOpId));
      snap.outboxByTarget = outboxMap;
      write(snap);
    },
    applyRemoteOps: async () => ({ applied: 0 }),
    switchSyncTarget: async ({ targetKey, serverUrl, migrateLocalData }) => {
      const tk = targetKey.trim();
      const reg = readRegistry();
      const existing = reg.targets[tk];
      let switchedDb = false;
      if (existing) {
        if (reg.activeKey !== existing.storageKey) {
          reg.activeKey = existing.storageKey;
          writeRegistry(reg);
          switchedDb = true;
        }
      } else {
        const cur = read();
        if (!cur.boundTargetKey) {
          cur.boundTargetKey = tk;
          const outboxMap = { ...(cur.outboxByTarget ?? {}) };
          if (outboxMap['']?.length) {
            outboxMap[tk] = [...(outboxMap[tk] ?? []), ...outboxMap['']];
            delete outboxMap[''];
            cur.outboxByTarget = outboxMap;
          }
          write(cur);
          reg.targets[tk] = { storageKey: reg.activeKey, boundTargetKey: tk };
          writeRegistry(reg);
        } else {
          const prevSnap = migrateLocalData ? cur : null;
          const nextStorageKey = `cure:web-preview-vault:${encodeURIComponent(tk)}`;
          reg.activeKey = nextStorageKey;
          reg.targets[tk] = { storageKey: nextStorageKey, boundTargetKey: tk };
          writeRegistry(reg);
          const fresh = read(false);
          fresh.boundTargetKey = tk;
          if (prevSnap) {
            fresh.leaves = prevSnap.leaves;
            fresh.desks = prevSnap.desks;
            fresh.folios = prevSnap.folios;
            fresh.placements = prevSnap.placements;
            fresh.threads = prevSnap.threads;
            fresh.sources = prevSnap.sources;
            fresh.annotations = prevSnap.annotations;
          }
          write(fresh);
          switchedDb = true;
        }
      }
      const snap = read(false);
      snap.boundTargetKey = tk;
      snap.meta = {
        ...snap.meta,
        serverUrl: normalizeServerOrigin(serverUrl),
        syncEnabled: true,
        lastPulledSeq: snap.cursorsByTarget?.[tk] ?? 0
      };
      write(snap);
      return {
        switchedDb,
        dbFile: reg.activeKey,
        lastPulledSeq: snap.cursorsByTarget?.[tk] ?? 0,
        outboxCount: (snap.outboxByTarget?.[tk] ?? []).length
      };
    },
    getSyncCursor: async (targetKey) => {
      const snap = read();
      return snap.cursorsByTarget?.[targetKey.trim()] ?? 0;
    },
    setSyncCursor: async ({ targetKey, seq }) => {
      const snap = read();
      const tk = targetKey.trim();
      snap.cursorsByTarget = { ...(snap.cursorsByTarget ?? {}), [tk]: seq };
      if (snap.boundTargetKey === tk) {
        snap.meta = { ...snap.meta, lastPulledSeq: seq };
      }
      write(snap);
    },
    repairPlacements: async () => ({
      rebuiltFromStaged: 0,
      clearedOrphanClocks: 0,
      resetCursors: false
    }),
    listPendingBlobUploads: async (): Promise<AttachmentRef[]> => {
      const snap = read();
      const blobMap = new Map(snap.blobs.map((b) => [b.blobId, b]));
      const out: AttachmentRef[] = [];
      for (const s of snap.sources) {
        if (s.deletedAtHlc !== null || !s.blobId) continue;
        const b = blobMap.get(s.blobId);
        if (b && b.localPresent && !b.isUploaded) {
          out.push({ blobId: b.blobId, mime: b.mime, filename: b.filename, size: b.size });
        }
      }
      return out;
    },
    listMissingBlobDownloads: async (): Promise<AttachmentRef[]> => {
      const snap = read();
      const blobMap = new Map(snap.blobs.map((b) => [b.blobId, b]));
      const out: AttachmentRef[] = [];
      for (const s of snap.sources) {
        if (s.deletedAtHlc !== null || !s.blobId) continue;
        const b = blobMap.get(s.blobId);
        if (!b || !b.localPresent) {
          out.push({
            blobId: s.blobId,
            mime: b?.mime ?? 'application/pdf',
            filename: b?.filename ?? `${s.title}.pdf`,
            size: b?.size ?? 0
          });
        }
      }
      return out;
    },
    uploadBlobToServer: async ({ serverUrl, vaultId, blobId, mime, accessToken }) => {
      const buf = await getWebBlob(blobSlotKey(blobId));
      if (!buf) return { ok: false, status: 404, error: '本地附件缺失' };
      const base = normalizeServerOrigin(serverUrl);
      const url = `${base}/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(blobId)}`;
      const res = await fetch(url, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Cure-Mime': mime,
          'X-Cure-Sha256': blobId.toLowerCase()
        },
        body: buf
      });
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      const snap = read();
      snap.blobs = snap.blobs.map((b) => (b.blobId === blobId ? { ...b, isUploaded: true } : b));
      write(snap);
      return { ok: true, status: 200 };
    },
    downloadBlobFromServer: async ({ serverUrl, vaultId, blobId, mime, filename, accessToken }) => {
      const base = normalizeServerOrigin(serverUrl);
      const url = `${base}/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(blobId)}`;
      const res = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      const buf = await res.arrayBuffer();
      const sha = await sha256HexBrowser(buf);
      if (sha !== blobId.toLowerCase()) {
        return { ok: false, status: 422, error: '附件 SHA-256 摘要校验失败' };
      }
      await putWebBlob(blobSlotKey(blobId), buf);
      const snap = read();
      const meta: BlobMeta = {
        blobId: blobId.toLowerCase(),
        mime: mime || 'application/pdf',
        size: buf.byteLength,
        filename,
        isUploaded: true,
        localPresent: true,
        createdAt: Date.now()
      };
      const idx = snap.blobs.findIndex((b) => b.blobId === meta.blobId);
      if (idx === -1) snap.blobs = [...snap.blobs, meta];
      else snap.blobs[idx] = meta;
      write(snap);
      return { ok: true, status: 200 };
    },
    saveSyncSession: async (raw) => writeRaw('cure:sync-session', raw),
    loadSyncSession: async () => readRaw('cure:sync-session'),
    saveAiConfig: async (cfg) => {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('cure:ai-config', JSON.stringify(cfg));
      }
    },
    loadAiConfig: async () => {
      try {
        if (typeof sessionStorage !== 'undefined') {
          const raw = sessionStorage.getItem('cure:ai-config');
          if (raw) return JSON.parse(raw);
        }
      } catch {
        // fallback below
      }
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

const nativeCureApi = typeof window !== 'undefined' ? window.cureApi : undefined;
const defaultApi: CureDesktopApi = nativeCureApi ?? createWebFallbackApi();
let activeApi: CureDesktopApi = defaultApi;

export const desktopApi: CureDesktopApi = new Proxy({} as CureDesktopApi, {
  get(_target, prop, receiver) {
    const fn = Reflect.get(activeApi, prop, receiver);
    return typeof fn === 'function' ? fn.bind(activeApi) : fn;
  }
});

export function setDesktopApiForTesting(customApi: CureDesktopApi | null): void {
  activeApi = customApi ?? defaultApi;
}

export const isElectronEnv = Boolean(nativeCureApi);

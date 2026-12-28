/**
 * Mobile theme/token persistence, sync target normalization, and transport types
 * extracted from `mobileStore.ts` so state shape and transport orchestration stay modular.
 */

import type {
  Annotation,
  Desk,
  FlowRole,
  Folio,
  HighlightColor,
  Leaf,
  NormalizedRect,
  Placement,
  Source,
  SourceKind,
  ThemePreference,
  Thread
} from '@cure/core';
import {
  DEFAULT_PAPER_STOCK,
  isPaperStockId,
  resolvePaperChromeHex,
  type PaperPolarity,
  type PaperStockId,
  type ReadingScale,
  type ReadingVoice
} from '@cure/design-tokens/paper-stocks';
import { buildS3SyncTargetKey, type SyncOpEnvelope } from '@cure/sync-protocol';
import type { BuildMobileE2eeInput } from '../sync/mobileKeyring';
import {
  offlineVaultCache,
  type CachedVaultRecord,
  type CloudSyncSession,
  type OfflineBlobCacheStats,
  type QueuedLanRequest,
  type S3SyncSession,
  type WebDavSyncSession
} from '../sync/offlineVaultCache';
import type { ParsedMobilePairing } from '../sync/pairingCodec';
import { StatusBar, Style as StatusBarStyle } from '@capacitor/status-bar';
import { safeRandomUUID } from '../utils/ids';
import {
  isNativeMobileRuntime,
  normalizeHttpBaseUrl,
  type WebDavHttpTransport
} from '../utils/mobileHttp';

export type MobileSource = Source;

export function normalizeMobileSource(
  raw: Partial<Source> & { id: string; kind?: string }
): Source {
  const now = Date.now();
  const validKinds = new Set<SourceKind>([
    'pdf',
    'web',
    'docx',
    'epub',
    'markdown',
    'text',
    'spreadsheet',
    'slides',
    'html'
  ]);
  const kind: SourceKind =
    typeof raw.kind === 'string' && validKinds.has(raw.kind as SourceKind)
      ? (raw.kind as SourceKind)
      : 'pdf';
  return {
    id: raw.id,
    kind,
    title: typeof raw.title === 'string' ? raw.title : '未命名文献',
    url: raw.url ?? null,
    blobId: raw.blobId ?? null,
    contentMd: typeof raw.contentMd === 'string' ? raw.contentMd : '',
    contentHtml: typeof raw.contentHtml === 'string' ? raw.contentHtml : '',
    excerpt: typeof raw.excerpt === 'string' ? raw.excerpt : '',
    pageCount: typeof raw.pageCount === 'number' ? raw.pageCount : 0,
    author: typeof raw.author === 'string' ? raw.author : '',
    siteName: typeof raw.siteName === 'string' ? raw.siteName : '',
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
    deletedAtHlc: raw.deletedAtHlc ?? null
  };
}

export interface MobileBlob {
  id: string;
  mime: string;
  size: number;
  filename: string;
  localPresent: boolean;
}

export type MobileSearchHitKind = 'leaf' | 'source' | 'annotation';

export interface MobileSearchHit {
  id?: string;
  kind?: MobileSearchHitKind;
  leafId: string;
  sourceId?: string | null;
  page?: number | null;
  citekey?: string | null;
  title: string;
  snippet: string;
}

export interface AutoFileBanner {
  id: number;
  message: string;
  placementId?: string;
  folioTitle?: string | null;
  canRefile?: boolean;
  undoLabel?: string;
  onUndo?: () => Promise<void> | void;
}

export type ConnectionMode =
  | 'connecting'
  | 'lan'
  | 'cloud'
  | 'webdav'
  | 's3'
  | 'offline'
  | 'demo'
  | 'auth-required';

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'warning' | 'offline' | 'error';
export type ViewDepth = 'stream' | 'spatial';
export type MobileSyncTab = 'cloud' | 'webdav' | 's3' | 'lan';

export const TOKEN_STORAGE_KEY = 'cure:mobile:pair-token';
export const LAN_URL_STORAGE_KEY = 'cure:mobile:lan-url';
export const THEME_STORAGE_KEY = 'cure:theme';
export const LEGACY_MOBILE_THEME_KEY = 'cure:mobile:theme';
export const PAPER_STOCK_STORAGE_KEY = 'cure:paper-stock';
export const READING_VOICE_STORAGE_KEY = 'cure:reading-voice';
export const READING_SCALE_STORAGE_KEY = 'cure:reading-scale';
export const DEVICE_ID_KEY = 'cure:mobile:device-id';

/**
 * Pluggable Phase-2 WebDAV sync engine hook so `@cure/sync-protocol`'s WebDAV
 * engine binds cleanly into Mobile without restructuring store actions.
 */
export interface MobileWebDavSyncRunner {
  sync(params: {
    session: WebDavSyncSession;
    outbox: SyncOpEnvelope[];
    currentVault: CachedVaultRecord;
    transport: WebDavHttpTransport;
  }): Promise<{
    vault: CachedVaultRecord;
    nextCursor?: string;
    failedBlobs?: number;
  }>;
  downloadBlob?(params: {
    session: WebDavSyncSession;
    blobId: string;
    transport: WebDavHttpTransport;
  }): Promise<{ bytes: Uint8Array; mime: string }>;
}

let registeredWebDavRunner: MobileWebDavSyncRunner | null = null;

export function registerMobileWebDavSyncRunner(runner: MobileWebDavSyncRunner | null): void {
  registeredWebDavRunner = runner;
}

export function getMobileWebDavSyncRunner(): MobileWebDavSyncRunner | null {
  return registeredWebDavRunner;
}

export interface MobileS3SyncRunner {
  sync(params: {
    session: S3SyncSession;
    outbox: SyncOpEnvelope[];
    currentVault: CachedVaultRecord;
    transport: WebDavHttpTransport;
  }): Promise<{
    vault: CachedVaultRecord;
    nextCursor?: string;
    failedBlobs?: number;
  }>;
  downloadBlob?(params: {
    session: S3SyncSession;
    blobId: string;
    transport: WebDavHttpTransport;
  }): Promise<{ bytes: Uint8Array; mime: string }>;
}

let registeredS3Runner: MobileS3SyncRunner | null = null;

export function registerMobileS3SyncRunner(runner: MobileS3SyncRunner | null): void {
  registeredS3Runner = runner;
}

export function getMobileS3SyncRunner(): MobileS3SyncRunner | null {
  return registeredS3Runner;
}

export function buildMobileS3TargetKey(params: {
  endpoint: string;
  bucket: string;
  prefix?: string;
  accessKeyId: string;
}): string {
  return buildS3SyncTargetKey({
    endpoint: params.endpoint,
    bucket: params.bucket,
    keyPrefix: params.prefix,
    accessKeyId: params.accessKeyId
  });
}

export function buildMobileWebDavTargetKey(
  serverUrl: string,
  remotePath: string,
  username: string
): string {
  let origin = normalizeHttpBaseUrl(serverUrl).toLowerCase();
  try {
    const u = new URL(origin);
    origin = `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    // keep normalized
  }
  const normPath = `/${remotePath.trim().replace(/^\/+/, '').replace(/\/+$/, '')}`;
  return `webdav|${origin}|${normPath}|${username.trim().toLowerCase()}`;
}

export interface MobileSyncConflictSummaryItem {
  leafId: string;
  title: string;
  conflictCount: number;
  latestAt: number;
}

export interface MobileSyncDiagnostics {
  connectionMode: ConnectionMode;
  lastPulledSeq: number;
  remoteCursor: string | null;
  pendingOutboxCount: number;
  e2eeEnabled: boolean;
  e2eeKeyId: string | null;
  e2eeEpochCount: number;
  conflictLeaves: MobileSyncConflictSummaryItem[];
}

export interface MobilePairingApplyResult {
  ok: boolean;
  connected?: boolean;
  tab?: MobileSyncTab;
  prefill?: ParsedMobilePairing;
  error?: string;
}

export interface MobileState {
  connectionMode: ConnectionMode;
  syncStatus: SyncStatus;
  syncError: string | null;
  pendingOutboxCount: number;
  hostedOnSyncServer: boolean;
  token: string;
  lanServerUrl: string;
  cloudSession: CloudSyncSession | null;
  webdavSession: WebDavSyncSession | null;
  s3Session: S3SyncSession | null;
  activeSyncTab: MobileSyncTab;
  pendingSyncPrefill: ParsedMobilePairing | null;
  offlineBlobStats: OfflineBlobCacheStats;
  lastSyncedAt: number | null;

  desks: Desk[];
  folios: Folio[];
  placements: Placement[];
  threads: Thread[];
  leaves: Leaf[];
  sources: MobileSource[];
  annotations: Annotation[];
  blobs: MobileBlob[];

  activeDeskId: string | null;
  deskTrailIds: string[];
  viewDepth: ViewDepth;
  walletOpen: boolean;
  journalOpen: boolean;
  syncSettingsOpen: boolean;
  readingLeafId: string | null;
  readingSourceTarget: { sourceId: string; page?: number | null } | null;
  lightboxImage: { src: string; title: string; leafId?: string } | null;
  captureOpen: boolean;
  captureAttachPlacementId: string | null;
  captureInitialMarkdown: string;
  editingLeafId: string | null;
  historyLeafId: string | null;
  asideDrawerPlacementId: string | null;
  refilePlacementId: string | null;
  searchOpen: boolean;
  initialSearchTag: string | null;
  focusPlacementId: string | null;
  banner: AutoFileBanner | null;
  theme: ThemePreference;
  paperStock: PaperStockId;
  readingVoice: ReadingVoice;
  readingScale: ReadingScale;

  bootstrap: () => Promise<void>;
  pairWithToken: (token: string, lanUrlOverride?: string) => Promise<boolean>;
  testLanBridge: (
    serverUrl: string,
    token?: string
  ) => Promise<{ ok: boolean; latencyMs: number; authenticated?: boolean; error?: string }>;
  connectLanBridge: (params: {
    serverUrl: string;
    token: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  disconnectLanBridge: () => Promise<void>;

  connectCloudSync: (params: {
    mode: 'login' | 'register';
    serverUrl: string;
    username: string;
    password: string;
    e2ee?: BuildMobileE2eeInput;
  }) => Promise<{ ok: boolean; error?: string }>;
  changeCloudPassword: (params: {
    currentPassword: string;
    newPassword: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  rotateActiveE2eePassphrase: (params: {
    newPassphrase: string;
    newSalt?: string;
    previousPassphrase?: string;
    previousSalt?: string;
  }) => Promise<{ ok: boolean; keyId?: string; epochCount?: number; error?: string }>;
  getSyncDiagnostics: () => Promise<MobileSyncDiagnostics>;
  testCloudServer: (
    serverUrl: string
  ) => Promise<{ ok: boolean; latencyMs: number; serverVersion?: string; error?: string }>;
  disconnectCloudSync: () => Promise<void>;

  testWebDavServer: (params: {
    serverUrl: string;
    username: string;
    password: string;
    remotePath: string;
  }) => Promise<{ ok: boolean; latencyMs: number; humanMessage: string }>;
  connectWebDavSync: (params: {
    serverUrl: string;
    username: string;
    password: string;
    remotePath: string;
    e2ee?: BuildMobileE2eeInput;
  }) => Promise<{ ok: boolean; error?: string }>;
  disconnectWebDavSync: () => Promise<void>;

  testS3Server: (params: {
    endpoint: string;
    region?: string;
    bucket: string;
    prefix?: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle?: boolean;
  }) => Promise<{ ok: boolean; latencyMs: number; humanMessage: string }>;
  connectS3Sync: (params: {
    endpoint: string;
    region?: string;
    bucket: string;
    prefix?: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle?: boolean;
    e2ee?: BuildMobileE2eeInput;
  }) => Promise<{ ok: boolean; error?: string }>;
  disconnectS3Sync: () => Promise<void>;

  applyPairingCode: (rawInput: string) => Promise<MobilePairingApplyResult>;
  ensureBlobCachedOffline: (
    blobId: string,
    meta?: { mime?: string; filename?: string }
  ) => Promise<{ bytes: Uint8Array; mime: string } | null>;
  cacheAllVaultBlobsOffline: () => Promise<{ cached: number; failed: number }>;
  refreshOfflineBlobStats: () => Promise<void>;

  syncNow: () => Promise<void>;
  enterDemoMode: () => void;
  refreshSnapshot: () => Promise<void>;

  setActiveDesk: (deskId: string) => void;
  enterSubDesk: (deskId: string) => void;
  navigateBreadcrumbDesk: (deskId: string) => void;
  setViewDepth: (depth: ViewDepth) => void;
  setWalletOpen: (open: boolean) => void;
  setJournalOpen: (open: boolean) => void;
  setSyncSettingsOpen: (open: boolean, tab?: MobileSyncTab) => void;
  setActiveSyncTab: (tab: MobileSyncTab) => void;
  setReadingLeafId: (leafId: string | null) => void;
  openSourceReader: (sourceId: string, page?: number | null) => void;
  closeDocumentReader: () => void;
  setLightboxImage: (img: { src: string; title: string; leafId?: string } | null) => void;
  openCapture: (attachToPlacementId?: string | null, initialMarkdown?: string) => void;
  closeCapture: () => void;
  setEditingLeafId: (leafId: string | null) => void;
  setHistoryLeafId: (leafId: string | null) => void;
  setAsideDrawerPlacementId: (placementId: string | null) => void;
  setRefilePlacementId: (placementId: string | null) => void;
  setSearchOpen: (open: boolean) => void;
  openSearchWithTag: (tag: string | null) => void;
  jumpToPlacement: (placementId: string) => void;
  clearBanner: () => void;
  showBanner: (banner: Omit<AutoFileBanner, 'id'>) => void;
  setTheme: (pref: ThemePreference) => void;
  setPaperStock: (stock: PaperStockId) => void;
  setReadingVoice: (voice: ReadingVoice) => void;
  setReadingScale: (scale: ReadingScale) => void;

  ensureDailyJournal: (dateIso?: string) => Promise<Leaf | null>;
  createDesk: (title: string) => Promise<string | null>;
  createSubDeskPortal: (title: string, caption?: string) => Promise<string | null>;
  renameDesk: (deskId: string, title: string) => Promise<void>;
  deleteDesk: (deskId: string) => Promise<void>;
  movePlacementToDesk: (placementId: string, targetDeskId: string) => Promise<void>;
  captureCard: (params: {
    contentMd: string;
    folioId?: string | null;
    flowRole?: FlowRole;
    attachToPlacementId?: string | null;
    sourceId?: string | null;
    sourcePage?: number | null;
  }) => Promise<boolean>;
  uploadBinaryCard: (params: {
    bytes: Uint8Array;
    filename: string;
    mime: string;
    caption?: string;
    durationSec?: number;
  }) => Promise<boolean>;
  uploadFileCard: (file: File, caption?: string) => Promise<boolean>;
  updateLeaf: (
    leafId: string,
    contentMd: string,
    options?: { recordRevision?: boolean }
  ) => Promise<void>;
  attachAside: (placementId: string, targetPlacementId: string) => Promise<void>;
  reorderCard: (params: {
    placementId: string;
    afterPlacementId?: string | null;
    beforePlacementId?: string | null;
    folioId?: string | null;
  }) => Promise<void>;
  updatePlacement: (
    placementId: string,
    patch: { flowRole?: FlowRole; folioId?: string | null; tint?: string }
  ) => Promise<void>;
  deletePlacement: (placementId: string) => Promise<void>;
  createPdfAnnotation: (params: {
    sourceId: string;
    page: number;
    rotation?: 0 | 90 | 180 | 270;
    rects: NormalizedRect[];
    quote: string;
    note?: string;
    color?: HighlightColor;
    anchorPrefix?: string;
    anchorSuffix?: string;
    sortKey?: string;
  }) => Promise<Annotation | null>;
  updatePdfAnnotation: (
    annotationId: string,
    patch: { color?: HighlightColor; note?: string }
  ) => Promise<void>;
  deletePdfAnnotation: (annotationId: string) => Promise<void>;
  searchVault: (query: string) => Promise<MobileSearchHit[]>;
  resolveBlobUrl: (blobId: string) => string;
}

export interface MobileCachedSyncMeta {
  fieldClocks?: Record<string, string>;
  stagedFields?: Record<string, Record<string, unknown>>;
  yjsByLeaf: Record<string, string[]>;
  lastPulledSeq: number;
  webdavCursor?: string;
  s3Cursor?: string;
  syncTargetKey: string | null;
}

export function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing) return existing;
    const id = `mobile-${safeRandomUUID().slice(0, 12)}`;
    localStorage.setItem(DEVICE_ID_KEY, id);
    return id;
  } catch {
    return `mobile-${safeRandomUUID().slice(0, 12)}`;
  }
}

export function readStoredToken(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    const pairFromUrl = params.get('pair')?.trim();
    if (pairFromUrl) {
      localStorage.setItem(TOKEN_STORAGE_KEY, pairFromUrl);
      const cleanUrl = `${window.location.pathname}${window.location.hash}`;
      window.history.replaceState({}, '', cleanUrl || '/');
      return pairFromUrl;
    }
    return localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function readStoredLanUrl(): string {
  try {
    return normalizeHttpBaseUrl(localStorage.getItem(LAN_URL_STORAGE_KEY) ?? '');
  } catch {
    return '';
  }
}

export interface MobileAppearancePrefs {
  theme: ThemePreference;
  paperStock: PaperStockId;
  readingVoice: ReadingVoice;
  readingScale: ReadingScale;
}

export function resolveMobilePolarity(pref: ThemePreference): PaperPolarity {
  const dark =
    pref === 'dark' ||
    (pref === 'system' &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  return dark ? 'dark' : 'light';
}

export function applyMobileAppearance(prefs: MobileAppearancePrefs): void {
  const polarity = resolveMobilePolarity(prefs.theme);
  const dark = polarity === 'dark';
  const stock = isPaperStockId(prefs.paperStock) ? prefs.paperStock : DEFAULT_PAPER_STOCK;
  const chromeHex = resolvePaperChromeHex(stock, polarity);

  if (typeof document !== 'undefined') {
    const r = document.documentElement;
    r.dataset.theme = polarity;
    r.dataset.paper = stock;
    r.dataset.readingVoice = prefs.readingVoice;
    r.dataset.readingScale = prefs.readingScale;
    r.style.colorScheme = polarity;
    r.style.backgroundColor = chromeHex;
    for (const meta of Array.from(document.querySelectorAll('meta[name="theme-color"]'))) {
      meta.setAttribute('content', chromeHex);
    }
  }
  if (isNativeMobileRuntime()) {
    void StatusBar.setStyle({
      style: dark ? StatusBarStyle.Dark : StatusBarStyle.Light
    }).catch(() => {});
    void StatusBar.setBackgroundColor({
      color: chromeHex
    }).catch(() => {});
  }
}

export function applyMobileTheme(pref: ThemePreference, stock?: PaperStockId): void {
  applyMobileAppearance({
    theme: pref,
    paperStock: stock ?? readStoredPaperStock(),
    readingVoice: readStoredReadingVoice(),
    readingScale: readStoredReadingScale()
  });
}

export function readStoredTheme(): ThemePreference {
  try {
    const v =
      localStorage.getItem(THEME_STORAGE_KEY) ??
      localStorage.getItem(LEGACY_MOBILE_THEME_KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {
    // ignore storage errors
  }
  return 'system';
}

export function readStoredPaperStock(): PaperStockId {
  try {
    const v = localStorage.getItem(PAPER_STOCK_STORAGE_KEY);
    if (isPaperStockId(v)) return v;
  } catch {}
  return DEFAULT_PAPER_STOCK;
}

export function readStoredReadingVoice(): ReadingVoice {
  try {
    const v = localStorage.getItem(READING_VOICE_STORAGE_KEY);
    if (v === 'sans' || v === 'serif' || v === 'mixed') return v;
  } catch {}
  return 'sans';
}

export function readStoredReadingScale(): ReadingScale {
  try {
    const v = localStorage.getItem(READING_SCALE_STORAGE_KEY);
    if (v === 'compact' || v === 'standard' || v === 'relaxed') return v;
  } catch {}
  return 'standard';
}

export function persistAndApplyMobileAppearance(next: MobileAppearancePrefs): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next.theme);
    localStorage.setItem(LEGACY_MOBILE_THEME_KEY, next.theme);
    localStorage.setItem(PAPER_STOCK_STORAGE_KEY, next.paperStock);
    localStorage.setItem(READING_VOICE_STORAGE_KEY, next.readingVoice);
    localStorage.setItem(READING_SCALE_STORAGE_KEY, next.readingScale);
  } catch {}
  applyMobileAppearance(next);
}

export function readFileAsBase64(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result ?? '');
      resolve(s.includes(',') ? s.slice(s.indexOf(',') + 1) : s);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function buildVaultRecord(s: MobileState, meta: MobileCachedSyncMeta): CachedVaultRecord {
  return {
    desks: s.desks,
    folios: s.folios,
    placements: s.placements,
    threads: s.threads,
    leaves: s.leaves,
    sources: s.sources,
    annotations: s.annotations,
    blobs: s.blobs,
    fieldClocks: meta.fieldClocks,
    stagedFields: meta.stagedFields,
    yjsByLeaf: meta.yjsByLeaf,
    lastPulledSeq: meta.lastPulledSeq,
    webdavCursor: meta.webdavCursor,
    s3Cursor: meta.s3Cursor,
    syncTargetKey: meta.syncTargetKey,
    updatedAt: Date.now()
  };
}

export async function enqueueCloudOutboxOps(ops: SyncOpEnvelope[]): Promise<number> {
  const existing = await offlineVaultCache.loadCloudOutbox();
  const next = [...existing, ...ops];
  await offlineVaultCache.saveCloudOutbox(next);
  return next.length;
}

export async function enqueueWebDavOutboxOps(ops: SyncOpEnvelope[]): Promise<number> {
  const existing = await offlineVaultCache.loadWebDavOutbox();
  const next = [...existing, ...ops];
  await offlineVaultCache.saveWebDavOutbox(next);
  return next.length;
}

export async function enqueueS3OutboxOps(ops: SyncOpEnvelope[]): Promise<number> {
  const existing = await offlineVaultCache.loadS3Outbox();
  const next = [...existing, ...ops];
  await offlineVaultCache.saveS3Outbox(next);
  return next.length;
}

export async function enqueueLanOutboxRequest(
  req: Omit<QueuedLanRequest, 'id' | 'createdAt'>
): Promise<number> {
  const existing = await offlineVaultCache.loadLanOutbox();
  const next = [...existing, { ...req, id: safeRandomUUID(), createdAt: Date.now() }];
  await offlineVaultCache.saveLanOutbox(next);
  return next.length;
}

export async function flushLanOutboxQueue(
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>
): Promise<{ flushed: number; remaining: number }> {
  const queue = await offlineVaultCache.loadLanOutbox();
  if (queue.length === 0) return { flushed: 0, remaining: 0 };
  let flushed = 0;
  const remaining: QueuedLanRequest[] = [];
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i]!;
    try {
      const res = await apiFetch(item.path, {
        method: item.method,
        ...(item.body !== undefined ? { body: JSON.stringify(item.body) } : {})
      });
      if (!res.ok) {
        remaining.push(...queue.slice(i));
        break;
      }
      flushed += 1;
    } catch {
      remaining.push(...queue.slice(i));
      break;
    }
  }
  await offlineVaultCache.saveLanOutbox(remaining);
  return { flushed, remaining: remaining.length };
}

import type {
  Annotation,
  BlobMeta,
  Desk,
  EntityType,
  Folio,
  InkStroke,
  Leaf,
  Placement,
  SearchHit,
  Source,
  SourceKind,
  ThemePreference,
  Thread,
  VaultMeta,
  VaultSnapshot
} from '@cure/core';

export interface FieldMutation {
  clientOpId: string;
  hlc: string;
  entityType: EntityType;
  entityId: string;
  field: string;
  value: unknown;
}

export interface UpsertEntityPayload {
  leaf?: Leaf;
  desk?: Desk;
  folio?: Folio;
  placement?: Placement;
  thread?: Thread;
  source?: Source;
  annotation?: Annotation;
  inkStroke?: InkStroke;
}

export interface AiConfigPayload {
  baseUrl: string;
  model: string;
  embeddingModel?: string;
  apiKey: string;
  maxSteps: number;
  maxTotalTokens: number;
  maxWriteOps: number;
  disableThinking?: boolean;
}

export interface AiConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  models?: string[];
}

export interface AiStreamEventPayload {
  requestId: string;
  type: 'delta' | 'step';
  delta?: string;
  step?: AiToolStepLog;
}

export interface OcrWordBoxPayload {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  line: number;
}

export interface OcrPageResultPayload {
  ok: boolean;
  lang: string;
  text: string;
  words: OcrWordBoxPayload[];
  cached?: boolean;
  error?: string;
}

export interface OcrStatusPayload {
  available: boolean;
  platform: string;
  lang: string | null;
  langs: string[];
}

export interface SourceSearchHit {
  sourceId: string;
  title: string;
  kind: SourceKind;
  page: number;
  snippet: string;
  rank: number;
}

export interface ParsedDocumentPayload {
  sourceKind: SourceKind;
  title: string;
  author: string;
  excerpt: string;
  pageCount: number;
  contentHtml: string;
  contentMd: string;
  plainText: string;
  formatLabel: string;
}

export interface ImportedDocumentPayload {
  blob: BlobMeta;
  parsed: ParsedDocumentPayload | null;
}

export interface EmbeddingIndexStatusPayload {
  enabled: boolean;
  model: string;
  indexed: number;
  total: number;
  indexing: boolean;
  lastError: string | null;
}

export interface VaultMirrorStatusPayload {
  enabled: boolean;
  dir: string | null;
  leafCount: number;
  deskCount: number;
  lastSyncedAt: number | null;
  lastError: string | null;
}

export interface VaultBackupCounts {
  desks: number;
  folios: number;
  placements: number;
  threads: number;
  leaves: number;
  yjsUpdates: number;
  sources: number;
  annotations: number;
  inkStrokes: number;
  ocrPages: number;
  blobs: number;
  missingRemoteBlobs: number;
}

export interface ExportVaultBackupResult {
  saved: boolean;
  filePath?: string;
  archiveBytes?: number;
  encrypted?: boolean;
  counts?: VaultBackupCounts;
}

export interface RestoreVaultBackupResult {
  restored: boolean;
  canceled?: boolean;
  needsPassphrase?: boolean;
  archiveName?: string;
  appVersion?: string;
  createdAt?: number;
  counts?: VaultBackupCounts;
}

export interface AutoBackupStatusPayload {
  enabled: boolean;
  keepLast: number;
  backupsDir: string;
  backupsCount: number;
  lastBackupAt: number | null;
  lastFileName: string | null;
  lastArchiveBytes: number;
}

export interface AiToolStepLog {
  step: number;
  tool: string;
  argsPreview: string;
  resultPreview: string;
  kind: 'read' | 'write';
  ok: boolean;
}

export interface AiRunResult {
  ok: boolean;
  reply: string;
  error?: string;
  aborted?: boolean;
  steps: AiToolStepLog[];
  budget: import('@cure/core').BudgetSnapshot;
}

export interface LocalBridgeInfo {
  running: boolean;
  port?: number;
  tokenFile?: string;
  cliMcpPath?: string;
}

export interface OrphanBlobGcEntryPayload {
  blobId: string;
  filename: string;
  mime: string;
  bytes: number;
  inBlobsTable: boolean;
  onDisk: boolean;
}

export interface OrphanBlobGcResultPayload {
  dryRun: boolean;
  pendingOutboxCount: number;
  scannedBlobFiles: number;
  referencedBlobCount: number;
  orphanCount: number;
  reclaimableBytes: number;
  deletedCount: number;
  reclaimedBytes: number;
  orphans: OrphanBlobGcEntryPayload[];
}

export interface MobileBridgeInfo {
  running: boolean;
  port?: number;
  url?: string;
  urls?: string[];
  qrSvg?: string;
  connectedClients: number;
  mobileDistReady: boolean;
}

export interface WebDavIpcRequest {
  method: 'GET' | 'PUT' | 'HEAD' | 'MKCOL' | 'PROPFIND';
  url: string;
  headers?: Record<string, string>;
  body?: Uint8Array | null;
  bodyBase64?: string | null;
  binaryResponse?: boolean;
  timeoutMs?: number;
}

export interface WebDavIpcResponse {
  status: number;
  headers: Record<string, string>;
  body?: Uint8Array;
  bodyBase64: string;
}

export interface S3IpcRequest {
  method: 'GET' | 'PUT' | 'HEAD';
  url: string;
  headers?: Record<string, string>;
  body?: Uint8Array | null;
  bodyBase64?: string | null;
  timeoutMs?: number;
}

export interface S3IpcResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export type ManuscriptExportFormat = 'docx' | 'html' | 'zip' | 'md' | 'bib';
export type LeafRevisionSource = 'edit' | 'sync-conflict' | 'restore-backup';

export interface LeafRevisionPayload {
  revId: string;
  leafId: string;
  contentHash: string;
  createdAt: number;
  source: LeafRevisionSource;
  title: string;
  contentMd: string;
  deviceId: string;
}

export interface RevisionDiffLinePayload {
  type: 'equal' | 'add' | 'remove';
  text: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

export interface RestoreLeafRevisionResult {
  leafId: string;
  title: string;
  plainText: string;
  contentMd: string;
  updatedAt: number;
  yjsUpdateBase64: string;
  restoredRevision: LeafRevisionPayload;
  backupRevision: LeafRevisionPayload;
}

export interface ImportMarkdownFolderResult {
  imported: boolean;
  canceled?: boolean;
  rootDeskId?: string;
  deskTitle?: string;
  deskCount?: number;
  folioCount?: number;
  leafCount?: number;
  blobCount?: number;
  sourceCount?: number;
  threadCount?: number;
}

export interface ClippedArticlePayload {
  url: string;
  title: string;
  author: string;
  siteName: string;
  excerpt: string;
  contentHtml: string;
  contentMd: string;
}

export interface DeskBundleSlice {
  deskId: string;
  folios: Folio[];
  placements: Placement[];
  threads: Thread[];
  inkStrokes: InkStroke[];
  leaves: Leaf[];
  yjsStates: Record<string, string>;
}

export interface VaultCoreSnapshot {
  meta: VaultMeta;
  desks: Desk[];
  blobs: BlobMeta[];
  sources: Source[];
  annotations: Annotation[];
  initialDesk: DeskBundleSlice | null;
}

export interface CureDesktopApi {
  getZoomFactorSync: () => number;
  setZoomPercent: (percent: number) => Promise<number>;
  getZoomPercent: () => Promise<number>;
  setNativeTheme: (pref: ThemePreference) => Promise<void>;
  setNativeAppearance?: (params: { theme: ThemePreference; paperStock?: string }) => Promise<void>;
  onFlushBeforeClose?: (cb: (nonce: string) => void) => () => void;
  ackFlushBeforeClose?: (nonce: string) => Promise<void>;
  loadVault: () => Promise<VaultSnapshot>;
  loadVaultCore: (preferredDeskId?: string | null) => Promise<VaultCoreSnapshot>;
  loadDeskEntities: (deskId: string) => Promise<DeskBundleSlice>;
  loadAllLeaves: () => Promise<{ leaves: Leaf[]; yjsStates: Record<string, string> }>;
  findLeafDesks: (leafId: string) => Promise<string[]>;
  getVaultPath: () => Promise<string>;
  commitMutations: (params: {
    entities?: UpsertEntityPayload[];
    fieldOps?: FieldMutation[];
  }) => Promise<void>;
  saveYjsUpdate: (params: {
    leafId: string;
    clientOpId: string;
    hlc: string;
    updateBase64: string;
    title: string;
    plainText: string;
    contentMd: string;
    updatedAt: number;
  }) => Promise<{ rowCount: number; maxRowId: number }>;
  compactYjsUpdates: (params: {
    leafId: string;
    mergedBase64: string;
    maxRowId: number;
  }) => Promise<void>;
  updateVaultMeta: (
    patch: Partial<Pick<VaultMeta, 'serverUrl' | 'syncEnabled' | 'lastPulledSeq' | 'encryptionMode'>>
  ) => Promise<void>;
  searchLeaves: (query: string, limit?: number) => Promise<SearchHit[]>;
  searchSources: (query: string, limit?: number) => Promise<SourceSearchHit[]>;
  getIndexedPdfPageCount: (sourceId: string) => Promise<number>;
  indexPdfSourcePages: (params: {
    sourceId: string;
    pages: Array<{ page: number; text: string }>;
  }) => Promise<{ indexedPages: number }>;
  pickAndImportMarkdownFolder: () => Promise<ImportMarkdownFolderResult>;
  getOcrStatus: () => Promise<OcrStatusPayload>;
  getPdfPageOcr: (sourceId: string, page: number) => Promise<OcrPageResultPayload | null>;
  runPdfPageOcr: (params: {
    sourceId: string;
    page: number;
    pngBase64?: string;
    pngBytes?: Uint8Array;
    lang?: string;
  }) => Promise<OcrPageResultPayload>;
  getEmbeddingStatus: () => Promise<EmbeddingIndexStatusPayload>;
  rebuildEmbeddings: () => Promise<{ indexed: number; skipped: number; error?: string }>;
  getMirrorStatus: () => Promise<VaultMirrorStatusPayload>;
  pickAndEnableMirror: () => Promise<VaultMirrorStatusPayload | null>;
  syncMirrorNow: () => Promise<VaultMirrorStatusPayload>;
  disableMirror: () => Promise<VaultMirrorStatusPayload>;
  exportVaultBackup: (opts?: { passphrase?: string }) => Promise<ExportVaultBackupResult>;
  pickAndRestoreVaultBackup: (opts?: {
    passphrase?: string;
    usePendingArchive?: boolean;
  }) => Promise<RestoreVaultBackupResult>;
  getAutoBackupStatus: () => Promise<AutoBackupStatusPayload>;
  setAutoBackupEnabled: (params: {
    enabled: boolean;
    keepLast?: number;
  }) => Promise<AutoBackupStatusPayload>;
  runAutoBackupNow: () => Promise<AutoBackupStatusPayload>;
  exportFile: (params: {
    suggestedName: string;
    filters: Array<{ name: string; extensions: string[] }>;
    content: string;
  }) => Promise<{ saved: boolean; filePath?: string }>;
  pickAndImportTextFile: (params: {
    title?: string;
    filters: Array<{ name: string; extensions: string[] }>;
  }) => Promise<{ filename: string; content: string } | null>;
  exportPdf: (suggestedName: string) => Promise<{ saved: boolean; filePath?: string }>;
  exportManuscriptPdf: (params: {
    deskId?: string | null;
    suggestedName: string;
    citationStyle?: 'gbt7714' | 'apa7';
    html?: string;
  }) => Promise<{ saved: boolean; filePath?: string }>;
  gcOrphanBlobs: (params?: { dryRun?: boolean }) => Promise<OrphanBlobGcResultPayload>;
  pickAndImportPdf: () => Promise<BlobMeta | null>;
  pickAndImportDocument: () => Promise<ImportedDocumentPayload | null>;
  parseDocumentBlob: (params: {
    blobId: string;
    filename: string;
    mime?: string;
  }) => Promise<ParsedDocumentPayload>;
  openBlobExternal: (params: { blobId: string; filename: string }) => Promise<{ ok: boolean; error?: string }>;
  exportBlobFile: (params: {
    blobId: string;
    filename: string;
  }) => Promise<{ saved: boolean; filePath?: string }>;
  ocrImageBlob: (blobId: string) => Promise<OcrPageResultPayload>;
  saveBlobBytes: (params: {
    filename: string;
    mime: string;
    bytes?: Uint8Array;
    base64?: string;
    expectedBlobId?: string;
    isUploaded?: boolean;
  }) => Promise<BlobMeta>;
  writeBlobBytes: (params: {
    filename: string;
    mime: string;
    bytes: Uint8Array;
    expectedBlobId?: string;
    isUploaded?: boolean;
  }) => Promise<BlobMeta>;
  readBlobBytes: (blobId: string) => Promise<Uint8Array | null>;
  resolveBlobUrl: (blobId: string, mime: string) => Promise<string | null>;
  listPendingBlobs: () => Promise<BlobMeta[]>;
  readBlobBase64: (blobId: string) => Promise<string | null>;
  markBlobUploaded: (blobId: string) => Promise<void>;
  hasLocalBlob: (blobId: string) => Promise<boolean>;
  clipWebUrl: (url: string) => Promise<ClippedArticlePayload>;
  clipWebHtml: (html: string, sourceUrl?: string) => Promise<ClippedArticlePayload>;
  countOutbox: () => Promise<number>;
  peekOutbox: (limit: number) => Promise<import('@cure/sync-protocol').SyncOpEnvelope[]>;
  removeOutbox: (clientOpIds: string[]) => Promise<void>;
  applyRemoteOps: (ops: import('@cure/sync-protocol').SequencedOp[]) => Promise<{ applied: number }>;
  buildCheckpointSnapshotOps: () => Promise<import('@cure/sync-protocol').SyncPushOp[]>;
  bindSyncTarget: (targetKey: string) => Promise<{ switched: boolean }>;
  saveSyncSession: (sessionJson: string | null) => Promise<void>;
  loadSyncSession: () => Promise<string | null>;
  executeWebDavRequest: (req: WebDavIpcRequest) => Promise<WebDavIpcResponse>;
  getWebDavCursor: (targetKey: string) => Promise<string | null>;
  setWebDavCursor: (targetKey: string, cursor: string | null) => Promise<void>;
  executeS3Request: (req: S3IpcRequest) => Promise<S3IpcResponse>;
  getS3Cursor: (targetKey: string) => Promise<string | null>;
  setS3Cursor: (targetKey: string, cursor: string | null) => Promise<void>;
  exportManuscript: (params: {
    deskId: string;
    format: ManuscriptExportFormat;
    suggestedName: string;
    citationStyle?: 'gbt7714' | 'apa7';
  }) => Promise<{ saved: boolean; filePath?: string }>;
  listLeafHistory: (leafId: string) => Promise<LeafRevisionPayload[]>;
  recordLeafHistory: (params: {
    leafId: string;
    title: string;
    contentMd: string;
    source?: LeafRevisionSource;
  }) => Promise<LeafRevisionPayload | null>;
  diffLeafHistory: (params: { oldMd: string; newMd: string }) => Promise<RevisionDiffLinePayload[]>;
  restoreLeafHistory: (params: {
    leafId: string;
    targetRevId: string;
  }) => Promise<RestoreLeafRevisionResult>;
  saveAiConfig: (cfg: AiConfigPayload) => Promise<void>;
  loadAiConfig: () => Promise<AiConfigPayload>;
  testAiConnection: (cfg: AiConfigPayload) => Promise<AiConnectionTestResult>;
  runAiPrompt: (params: {
    requestId?: string;
    prompt: string;
    activeDeskId: string | null;
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  }) => Promise<AiRunResult>;
  cancelAiPrompt: (requestId: string) => Promise<{ canceled: boolean }>;
  onAiStream: (cb: (ev: AiStreamEventPayload) => void) => () => void;
  getLocalBridgeInfo: () => Promise<LocalBridgeInfo>;
  getMobileBridgeInfo: () => Promise<MobileBridgeInfo>;
  rotateMobileBridgeToken: () => Promise<MobileBridgeInfo>;
  captureScreenshot: () => Promise<{ available: boolean; base64?: string; note?: string }>;
  onVaultExternalChange: (cb: (opts?: { fullReset?: boolean }) => void) => () => void;
}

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
  seed?: Record<string, unknown>;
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
  apiKey: string;
  maxSteps: number;
  maxTotalTokens: number;
  maxWriteOps: number;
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
  steps: AiToolStepLog[];
  budget: import('@cure/core').BudgetSnapshot;
}

export interface LocalBridgeInfo {
  running: boolean;
  port?: number;
  tokenFile?: string;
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

export interface CureDesktopApi {
  getZoomFactorSync: () => number;
  setZoomPercent: (percent: number) => Promise<number>;
  getZoomPercent: () => Promise<number>;
  setNativeTheme: (pref: ThemePreference) => Promise<void>;
  loadVault: () => Promise<VaultSnapshot>;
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
  }) => Promise<void>;
  updateVaultMeta: (patch: Partial<Pick<VaultMeta, 'serverUrl' | 'syncEnabled' | 'lastPulledSeq'>>) => Promise<void>;
  searchLeaves: (query: string, limit?: number) => Promise<SearchHit[]>;
  exportFile: (params: {
    suggestedName: string;
    filters: Array<{ name: string; extensions: string[] }>;
    content: string;
  }) => Promise<{ saved: boolean; filePath?: string }>;
  exportPdf: (suggestedName: string) => Promise<{ saved: boolean; filePath?: string }>;
  pickAndImportPdf: () => Promise<BlobMeta | null>;
  saveBlobBytes: (params: { filename: string; mime: string; base64: string }) => Promise<BlobMeta>;
  resolveBlobUrl: (blobId: string, mime: string) => Promise<string | null>;
  clipWebUrl: (url: string) => Promise<ClippedArticlePayload>;
  clipWebHtml: (html: string, sourceUrl?: string) => Promise<ClippedArticlePayload>;
  countOutbox: (targetKey?: string) => Promise<number>;
  peekOutbox: (limit: number, targetKey?: string) => Promise<import('@cure/sync-protocol').SyncOpEnvelope[]>;
  removeOutbox: (clientOpIds: string[], targetKey?: string) => Promise<void>;
  applyRemoteOps: (ops: import('@cure/sync-protocol').SequencedOp[]) => Promise<{ applied: number }>;
  switchSyncTarget: (params: {
    targetKey: string;
    serverUrl: string;
    vaultId: string;
    migrateLocalData?: boolean;
  }) => Promise<{ switchedDb: boolean; dbFile: string; lastPulledSeq: number; outboxCount: number }>;
  getSyncCursor: (targetKey: string) => Promise<number>;
  setSyncCursor: (params: {
    targetKey: string;
    serverUrl: string;
    vaultId: string;
    seq: number;
  }) => Promise<void>;
  repairPlacements: () => Promise<{
    rebuiltFromStaged: number;
    clearedOrphanClocks: number;
    resetCursors: boolean;
  }>;
  listPendingBlobUploads: () => Promise<import('@cure/sync-protocol').AttachmentRef[]>;
  listMissingBlobDownloads: () => Promise<import('@cure/sync-protocol').AttachmentRef[]>;
  uploadBlobToServer: (params: {
    serverUrl: string;
    vaultId: string;
    blobId: string;
    mime: string;
    accessToken: string;
  }) => Promise<{ ok: boolean; status: number; error?: string }>;
  downloadBlobFromServer: (params: {
    serverUrl: string;
    vaultId: string;
    blobId: string;
    mime: string;
    filename: string;
    accessToken: string;
  }) => Promise<{ ok: boolean; status: number; error?: string }>;
  saveSyncSession: (sessionJson: string | null) => Promise<void>;
  loadSyncSession: () => Promise<string | null>;
  saveAiConfig: (cfg: AiConfigPayload) => Promise<void>;
  loadAiConfig: () => Promise<AiConfigPayload>;
  runAiPrompt: (params: {
    prompt: string;
    activeDeskId: string | null;
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  }) => Promise<AiRunResult>;
  getLocalBridgeInfo: () => Promise<LocalBridgeInfo>;
  captureScreenshot: () => Promise<{ available: boolean; base64?: string; note?: string }>;
  onVaultExternalChange: (cb: () => void) => () => void;
}

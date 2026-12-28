import { z } from 'zod';

export const LeafTintSchema = z.enum([
  'default',
  'ginkgo',
  'camellia',
  'bamboo',
  'celadon',
  'wisteria',
  'walnut'
]);
export type LeafTint = z.infer<typeof LeafTintSchema>;

export const HighlightColorSchema = z.enum(['amber', 'rose', 'moss', 'lake', 'plum']);
export type HighlightColor = z.infer<typeof HighlightColorSchema>;

export const FlowModeSchema = z.enum(['spatial', 'curated']);
export type FlowMode = z.infer<typeof FlowModeSchema>;

export const FlowRoleSchema = z.enum(['body', 'aside', 'excluded']);
export type FlowRole = z.infer<typeof FlowRoleSchema>;

export const ThreadKindSchema = z.enum(['reference', 'spine']);
export type ThreadKind = z.infer<typeof ThreadKindSchema>;

export const ThreadRouteStyleSchema = z.enum(['curve', 'elbow', 'straight']);
export type ThreadRouteStyle = z.infer<typeof ThreadRouteStyleSchema>;

export const AnchorSideSchema = z.enum(['auto', 'top', 'right', 'bottom', 'left']);
export type AnchorSide = z.infer<typeof AnchorSideSchema>;

export const ThreadEndpointTypeSchema = z.enum(['placement', 'folio']);
export type ThreadEndpointType = z.infer<typeof ThreadEndpointTypeSchema>;

export const EncryptionModeSchema = z.enum(['none', 'e2ee']);
export type EncryptionMode = z.infer<typeof EncryptionModeSchema>;

export const ViewModeSchema = z.enum(['desk', 'split', 'manuscript', 'mindmap', 'graph']);
export type ViewMode = z.infer<typeof ViewModeSchema>;

export const LeafStatusSchema = z.enum(['inbox', 'note', 'draft', 'done']);
export type LeafStatus = z.infer<typeof LeafStatusSchema>;

export const LeafKindSchema = z.enum(['note', 'widget', 'asset']);
export type LeafKind = z.infer<typeof LeafKindSchema>;

export const LeafActorSchema = z.enum(['user', 'ai']);
export type LeafActor = z.infer<typeof LeafActorSchema>;

export const ThemePreferenceSchema = z.enum(['system', 'light', 'dark']);
export type ThemePreference = z.infer<typeof ThemePreferenceSchema>;

export const ReadingVoiceSchema = z.enum(['sans', 'serif']);
export type ReadingVoice = z.infer<typeof ReadingVoiceSchema>;

export const ViewportSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  zoom: z.number().finite().min(0.02).max(2.5)
});
export type Viewport = z.infer<typeof ViewportSchema>;

export const PointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite()
});
export type Point = z.infer<typeof PointSchema>;

export const RectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative()
});
export type Rect = z.infer<typeof RectSchema>;

export const LeafSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  plainText: z.string(),
  contentMd: z.string(),
  tags: z.array(z.string()).default([]),
  status: LeafStatusSchema.default('note'),
  sourceId: z.string().nullable().default(null),
  sourcePage: z.number().int().positive().nullable().default(null),
  sourceAnnotationId: z.string().nullable().default(null),
  daybookDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  createdBy: LeafActorSchema.default('user'),
  kind: LeafKindSchema.default('note'),
  widgetCode: z.string().default(''),
  widgetData: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  deletedAtHlc: z.string().nullable()
});
export type Leaf = z.infer<typeof LeafSchema>;

export const DeskSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  flowMode: FlowModeSchema,
  parentDeskId: z.string().nullable(),
  viewport: ViewportSchema,
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  deletedAtHlc: z.string().nullable()
});
export type Desk = z.infer<typeof DeskSchema>;

export const FolioSchema = z.object({
  id: z.string().min(1),
  deskId: z.string().min(1),
  parentFolioId: z.string().nullable(),
  title: z.string(),
  tint: LeafTintSchema,
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().min(120),
  height: z.number().finite().min(60),
  isCollapsed: z.boolean(),
  orderKey: z.string().min(1),
  zIndex: z.number().finite(),
  deletedAtHlc: z.string().nullable()
});
export type Folio = z.infer<typeof FolioSchema>;

export const PlacementSchema = z.object({
  id: z.string().min(1),
  deskId: z.string().min(1),
  leafId: z.string().min(1),
  folioId: z.string().nullable(),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().min(180),
  height: z.number().finite(), // -1 = sentinel for unmeasured auto-height
  isAutoHeight: z.boolean(),
  isFolded: z.boolean(),
  tint: LeafTintSchema,
  flowRole: FlowRoleSchema,
  orderKey: z.string().min(1),
  bridgeNote: z.string(),
  headingShift: z.number().int().min(0).max(3),
  zIndex: z.number().finite(),
  deletedAtHlc: z.string().nullable()
});
export type Placement = z.infer<typeof PlacementSchema>;

export const ControlPointSchema = z.object({
  id: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite()
});
export type ControlPoint = z.infer<typeof ControlPointSchema>;

export const ThreadSchema = z.object({
  id: z.string().min(1),
  deskId: z.string().min(1),
  kind: ThreadKindSchema,
  fromType: ThreadEndpointTypeSchema,
  fromId: z.string().min(1),
  fromSide: AnchorSideSchema,
  toType: ThreadEndpointTypeSchema,
  toId: z.string().min(1),
  toSide: AnchorSideSchema,
  routeStyle: ThreadRouteStyleSchema,
  label: z.string(),
  tint: LeafTintSchema,
  controlPoints: z.array(ControlPointSchema),
  deletedAtHlc: z.string().nullable()
});
export type Thread = z.infer<typeof ThreadSchema>;

export const BlobMetaSchema = z.object({
  blobId: z.string().min(1),
  mime: z.string().min(1),
  size: z.number().int().nonnegative(),
  filename: z.string(),
  isUploaded: z.boolean(),
  localPresent: z.boolean(),
  createdAt: z.number().int()
});
export type BlobMeta = z.infer<typeof BlobMetaSchema>;

export const SourceKindSchema = z.enum([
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
export type SourceKind = z.infer<typeof SourceKindSchema>;

export const SourceSchema = z.object({
  id: z.string().min(1),
  kind: SourceKindSchema,
  title: z.string(),
  url: z.string().nullable(),
  blobId: z.string().nullable(),
  contentMd: z.string(),
  contentHtml: z.string(),
  excerpt: z.string(),
  pageCount: z.number().int().nonnegative(),
  author: z.string(),
  siteName: z.string(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  deletedAtHlc: z.string().nullable()
});
export type Source = z.infer<typeof SourceSchema>;

export const AnnotationKindSchema = z.enum(['pdf_text', 'pdf_area', 'web_text']);
export type AnnotationKind = z.infer<typeof AnnotationKindSchema>;

export const NormalizedRectSchema = z.object({
  x: z.number().finite().min(0).max(1),
  y: z.number().finite().min(0).max(1),
  width: z.number().finite().min(0).max(1),
  height: z.number().finite().min(0).max(1)
});
export type NormalizedRect = z.infer<typeof NormalizedRectSchema>;

export const AnnotationSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  kind: AnnotationKindSchema,
  page: z.number().int().nonnegative(), // 1-based for PDF, 0 for web
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  rects: z.array(NormalizedRectSchema).default([]),
  quote: z.string(),
  note: z.string(),
  color: HighlightColorSchema.default('amber'),
  anchorPrefix: z.string().default(''),
  anchorSuffix: z.string().default(''),
  sortKey: z.string().min(1),
  leafId: z.string().nullable().default(null),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  deletedAtHlc: z.string().nullable()
});
export type Annotation = z.infer<typeof AnnotationSchema>;

export const InkPointSchema = z.tuple([z.number().finite(), z.number().finite(), z.number().finite().min(0).max(1)]);
export type InkPoint = z.infer<typeof InkPointSchema>;

export const InkStrokeSchema = z.object({
  id: z.string().min(1),
  deskId: z.string().min(1),
  points: z.array(InkPointSchema),
  color: z.string().min(1),
  size: z.number().finite().min(1).max(32),
  opacity: z.number().finite().min(0.1).max(1).default(0.92),
  createdAt: z.number().int(),
  deletedAtHlc: z.string().nullable()
});
export type InkStroke = z.infer<typeof InkStrokeSchema>;

export const EntityTypeSchema = z.enum([
  'leaf',
  'desk',
  'folio',
  'placement',
  'thread',
  'source',
  'annotation',
  'ink_stroke'
]);
export type EntityType = z.infer<typeof EntityTypeSchema>;

export const VaultMetaSchema = z.object({
  vaultId: z.string().min(1),
  deviceId: z.string().min(1),
  encryptionMode: EncryptionModeSchema, // default 'none' (plaintext on self-hosted server)
  lastPulledSeq: z.number().int().nonnegative(),
  schemaVersion: z.number().int().positive(),
  serverUrl: z.string().nullable(),
  syncEnabled: z.boolean()
});
export type VaultMeta = z.infer<typeof VaultMetaSchema>;

export const VaultSnapshotSchema = z.object({
  meta: VaultMetaSchema,
  leaves: z.array(LeafSchema),
  desks: z.array(DeskSchema),
  folios: z.array(FolioSchema),
  placements: z.array(PlacementSchema),
  threads: z.array(ThreadSchema),
  blobs: z.array(BlobMetaSchema),
  sources: z.array(SourceSchema).default([]),
  annotations: z.array(AnnotationSchema).default([]),
  inkStrokes: z.array(InkStrokeSchema).default([]),
  yjsStates: z.record(z.string(), z.string()) // leafId -> base64 merged Yjs update
});
export type VaultSnapshot = z.infer<typeof VaultSnapshotSchema>;

export const SearchHitSchema = z.object({
  leafId: z.string(),
  title: z.string(),
  snippet: z.string(),
  rank: z.number()
});
export type SearchHit = z.infer<typeof SearchHitSchema>;

export const LEAF_TINT_LIST: ReadonlyArray<{ id: LeafTint; label: string }> = [
  { id: 'default', label: '默认' },
  { id: 'ginkgo', label: '浅黄' },
  { id: 'camellia', label: '浅红' },
  { id: 'bamboo', label: '浅绿' },
  { id: 'celadon', label: '浅蓝' },
  { id: 'wisteria', label: '浅紫' },
  { id: 'walnut', label: '浅棕' }
];

export const HIGHLIGHT_COLOR_LIST: ReadonlyArray<{ id: HighlightColor; label: string; cssVar: string }> = [
  { id: 'amber', label: '黄色', cssVar: '--hl-amber' },
  { id: 'rose', label: '红色', cssVar: '--hl-rose' },
  { id: 'moss', label: '绿色', cssVar: '--hl-moss' },
  { id: 'lake', label: '蓝色', cssVar: '--hl-lake' },
  { id: 'plum', label: '紫色', cssVar: '--hl-plum' }
];

export const LEAF_STATUS_LIST: ReadonlyArray<{ id: LeafStatus; label: string }> = [
  { id: 'inbox', label: '收集箱' },
  { id: 'note', label: '笔记' },
  { id: 'draft', label: '草稿' },
  { id: 'done', label: '已完成' }
];

export const CURE_CONSTANTS = {
  SCHEMA_VERSION: 5,
  MIN_ZOOM: 0.025,
  MAX_ZOOM: 2.2,
  DEFAULT_ZOOM: 0.9,
  FIT_MAX_ZOOM: 1.0,
  GRID_STEP: 20,
  SNAP_THRESHOLD_PX: 7,
  SNAP_CANDIDATE_MARGIN_PX: 90,
  EDGE_PAN_ZONE_PX: 56,
  EDGE_PAN_SPEED_PX_PER_SEC: 660,
  INERTIA_TAU_MS: 260,
  INERTIA_MIN_VELOCITY: 0.06,
  INERTIA_STOP_VELOCITY: 0.014,
  MOUNT_IDLE_MS: 140,
  MOUNT_CONCURRENCY: 20,
  WARM_LRU_LIMIT: 120,
  LEAF_DEFAULT_WIDTH: 300,
  LEAF_MIN_WIDTH: 200,
  LEAF_MIN_HEIGHT: 72,
  LEAF_FOLDED_HEIGHT: 48,
  LEAF_AUTO_MAX_HEIGHT: 640,
  FOLIO_DEFAULT_WIDTH: 720,
  FOLIO_DEFAULT_HEIGHT: 460,
  FOLIO_HEADER_HEIGHT: 40,
  FOLIO_FIT_PADDING: 36,
  ROW_CLUSTER_TOLERANCE_PX: 48,
  MARGINALIA_GAP_PX: 16,
  UNDO_LIMIT: 120
} as const;

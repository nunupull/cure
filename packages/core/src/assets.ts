/**
 * Universal asset classification, metadata normalization, and text decoding helpers.
 * Pure zero-dependency TypeScript (browser + Node compatible, side-effect free).
 */

export type AssetCategory =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'document'
  | 'code'
  | 'bookmark'
  | 'file'
  | 'subdesk';

export type DocumentSourceKind =
  | 'pdf'
  | 'web'
  | 'docx'
  | 'epub'
  | 'markdown'
  | 'text'
  | 'spreadsheet'
  | 'slides'
  | 'html';

export interface LeafAssetData {
  assetType: AssetCategory;
  blobId?: string | null;
  filename?: string;
  mime?: string;
  size?: number;
  ext?: string;
  url?: string | null;
  width?: number;
  height?: number;
  sourceId?: string | null;
  caption?: string;
  previewText?: string;
  language?: string;
  pageCount?: number;
  formatLabel?: string;
  targetDeskId?: string | null;
}

export interface FileClassification {
  assetType: AssetCategory;
  ext: string;
  mime: string;
  sourceKind: DocumentSourceKind | null;
  formatLabel: string;
  language?: string;
  canOpenInReadingHub: boolean;
  isTextBased: boolean;
}

const VALID_ASSET_CATEGORIES: ReadonlySet<string> = new Set<AssetCategory>([
  'image',
  'video',
  'audio',
  'pdf',
  'document',
  'code',
  'bookmark',
  'file',
  'subdesk'
]);

interface ExtensionRule {
  assetType: AssetCategory;
  mime: string;
  sourceKind: DocumentSourceKind | null;
  formatLabel?: string;
  language?: string;
  canOpenInReadingHub: boolean;
  isTextBased: boolean;
}

const EXTENSION_RULES: Readonly<Record<string, ExtensionRule>> = {
  // Images
  png: { assetType: 'image', mime: 'image/png', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  jpg: { assetType: 'image', mime: 'image/jpeg', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  jpeg: { assetType: 'image', mime: 'image/jpeg', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  webp: { assetType: 'image', mime: 'image/webp', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  gif: { assetType: 'image', mime: 'image/gif', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  bmp: { assetType: 'image', mime: 'image/bmp', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  avif: { assetType: 'image', mime: 'image/avif', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  svg: { assetType: 'image', mime: 'image/svg+xml', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  ico: { assetType: 'image', mime: 'image/x-icon', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },

  // Video
  mp4: { assetType: 'video', mime: 'video/mp4', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  webm: { assetType: 'video', mime: 'video/webm', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  mov: { assetType: 'video', mime: 'video/quicktime', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  m4v: { assetType: 'video', mime: 'video/x-m4v', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  ogv: { assetType: 'video', mime: 'video/ogg', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  mkv: { assetType: 'video', mime: 'video/x-matroska', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  avi: { assetType: 'video', mime: 'video/x-msvideo', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },

  // Audio
  mp3: { assetType: 'audio', mime: 'audio/mpeg', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  wav: { assetType: 'audio', mime: 'audio/wav', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  ogg: { assetType: 'audio', mime: 'audio/ogg', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  m4a: { assetType: 'audio', mime: 'audio/mp4', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  flac: { assetType: 'audio', mime: 'audio/flac', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  aac: { assetType: 'audio', mime: 'audio/aac', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  opus: { assetType: 'audio', mime: 'audio/opus', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },
  oga: { assetType: 'audio', mime: 'audio/ogg', sourceKind: null, canOpenInReadingHub: false, isTextBased: false },

  // PDF
  pdf: {
    assetType: 'pdf',
    mime: 'application/pdf',
    sourceKind: 'pdf',
    formatLabel: 'PDF',
    canOpenInReadingHub: true,
    isTextBased: false
  },

  // Structured documents
  docx: {
    assetType: 'document',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sourceKind: 'docx',
    formatLabel: 'DOCX',
    canOpenInReadingHub: true,
    isTextBased: false
  },
  epub: {
    assetType: 'document',
    mime: 'application/epub+zip',
    sourceKind: 'epub',
    formatLabel: 'EPUB',
    canOpenInReadingHub: true,
    isTextBased: false
  },
  pptx: {
    assetType: 'document',
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    sourceKind: 'slides',
    formatLabel: 'PPTX',
    canOpenInReadingHub: true,
    isTextBased: false
  },
  xlsx: {
    assetType: 'document',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    sourceKind: 'spreadsheet',
    formatLabel: 'XLSX',
    canOpenInReadingHub: true,
    isTextBased: false
  },
  csv: {
    assetType: 'document',
    mime: 'text/csv',
    sourceKind: 'spreadsheet',
    formatLabel: 'CSV',
    canOpenInReadingHub: true,
    isTextBased: true
  },
  tsv: {
    assetType: 'document',
    mime: 'text/tab-separated-values',
    sourceKind: 'spreadsheet',
    formatLabel: 'TSV',
    canOpenInReadingHub: true,
    isTextBased: true
  },
  html: {
    assetType: 'document',
    mime: 'text/html',
    sourceKind: 'html',
    formatLabel: 'HTML',
    canOpenInReadingHub: true,
    isTextBased: true
  },
  htm: {
    assetType: 'document',
    mime: 'text/html',
    sourceKind: 'html',
    formatLabel: 'HTML',
    canOpenInReadingHub: true,
    isTextBased: true
  },
  xhtml: {
    assetType: 'document',
    mime: 'application/xhtml+xml',
    sourceKind: 'html',
    formatLabel: 'HTML',
    canOpenInReadingHub: true,
    isTextBased: true
  },
  rtf: {
    assetType: 'document',
    mime: 'application/rtf',
    sourceKind: 'text',
    formatLabel: 'RTF',
    canOpenInReadingHub: true,
    isTextBased: true
  },

  // Markdown
  md: {
    assetType: 'document',
    mime: 'text/markdown',
    sourceKind: 'markdown',
    formatLabel: 'MD',
    canOpenInReadingHub: true,
    isTextBased: true
  },
  markdown: {
    assetType: 'document',
    mime: 'text/markdown',
    sourceKind: 'markdown',
    formatLabel: 'MD',
    canOpenInReadingHub: true,
    isTextBased: true
  },
  mdx: {
    assetType: 'document',
    mime: 'text/markdown',
    sourceKind: 'markdown',
    formatLabel: 'MD',
    canOpenInReadingHub: true,
    isTextBased: true
  },

  // Plain text / subtitles / logs
  txt: { assetType: 'document', mime: 'text/plain', sourceKind: 'text', canOpenInReadingHub: true, isTextBased: true },
  log: { assetType: 'document', mime: 'text/plain', sourceKind: 'text', canOpenInReadingHub: true, isTextBased: true },
  srt: { assetType: 'document', mime: 'text/plain', sourceKind: 'text', canOpenInReadingHub: true, isTextBased: true },
  vtt: { assetType: 'document', mime: 'text/vtt', sourceKind: 'text', canOpenInReadingHub: true, isTextBased: true },
  rst: { assetType: 'document', mime: 'text/plain', sourceKind: 'text', canOpenInReadingHub: true, isTextBased: true },
  org: { assetType: 'document', mime: 'text/plain', sourceKind: 'text', canOpenInReadingHub: true, isTextBased: true },
  tex: { assetType: 'document', mime: 'application/x-tex', sourceKind: 'text', canOpenInReadingHub: true, isTextBased: true },

  // Code / config / data
  ts: { assetType: 'code', mime: 'text/typescript', sourceKind: null, language: 'typescript', canOpenInReadingHub: false, isTextBased: true },
  tsx: { assetType: 'code', mime: 'text/typescript', sourceKind: null, language: 'tsx', canOpenInReadingHub: false, isTextBased: true },
  js: { assetType: 'code', mime: 'text/javascript', sourceKind: null, language: 'javascript', canOpenInReadingHub: false, isTextBased: true },
  jsx: { assetType: 'code', mime: 'text/javascript', sourceKind: null, language: 'jsx', canOpenInReadingHub: false, isTextBased: true },
  mjs: { assetType: 'code', mime: 'text/javascript', sourceKind: null, language: 'javascript', canOpenInReadingHub: false, isTextBased: true },
  cjs: { assetType: 'code', mime: 'text/javascript', sourceKind: null, language: 'javascript', canOpenInReadingHub: false, isTextBased: true },
  py: { assetType: 'code', mime: 'text/x-python', sourceKind: null, language: 'python', canOpenInReadingHub: false, isTextBased: true },
  rs: { assetType: 'code', mime: 'text/x-rust', sourceKind: null, language: 'rust', canOpenInReadingHub: false, isTextBased: true },
  go: { assetType: 'code', mime: 'text/x-go', sourceKind: null, language: 'go', canOpenInReadingHub: false, isTextBased: true },
  java: { assetType: 'code', mime: 'text/x-java', sourceKind: null, language: 'java', canOpenInReadingHub: false, isTextBased: true },
  c: { assetType: 'code', mime: 'text/x-c', sourceKind: null, language: 'c', canOpenInReadingHub: false, isTextBased: true },
  cc: { assetType: 'code', mime: 'text/x-c++', sourceKind: null, language: 'cpp', canOpenInReadingHub: false, isTextBased: true },
  cpp: { assetType: 'code', mime: 'text/x-c++', sourceKind: null, language: 'cpp', canOpenInReadingHub: false, isTextBased: true },
  h: { assetType: 'code', mime: 'text/x-c', sourceKind: null, language: 'c', canOpenInReadingHub: false, isTextBased: true },
  hpp: { assetType: 'code', mime: 'text/x-c++', sourceKind: null, language: 'cpp', canOpenInReadingHub: false, isTextBased: true },
  cs: { assetType: 'code', mime: 'text/x-csharp', sourceKind: null, language: 'csharp', canOpenInReadingHub: false, isTextBased: true },
  rb: { assetType: 'code', mime: 'text/x-ruby', sourceKind: null, language: 'ruby', canOpenInReadingHub: false, isTextBased: true },
  php: { assetType: 'code', mime: 'text/x-php', sourceKind: null, language: 'php', canOpenInReadingHub: false, isTextBased: true },
  swift: { assetType: 'code', mime: 'text/x-swift', sourceKind: null, language: 'swift', canOpenInReadingHub: false, isTextBased: true },
  kt: { assetType: 'code', mime: 'text/x-kotlin', sourceKind: null, language: 'kotlin', canOpenInReadingHub: false, isTextBased: true },
  sh: { assetType: 'code', mime: 'text/x-shellscript', sourceKind: null, language: 'bash', canOpenInReadingHub: false, isTextBased: true },
  bash: { assetType: 'code', mime: 'text/x-shellscript', sourceKind: null, language: 'bash', canOpenInReadingHub: false, isTextBased: true },
  ps1: { assetType: 'code', mime: 'text/x-powershell', sourceKind: null, language: 'powershell', canOpenInReadingHub: false, isTextBased: true },
  sql: { assetType: 'code', mime: 'application/sql', sourceKind: null, language: 'sql', canOpenInReadingHub: false, isTextBased: true },
  css: { assetType: 'code', mime: 'text/css', sourceKind: null, language: 'css', canOpenInReadingHub: false, isTextBased: true },
  scss: { assetType: 'code', mime: 'text/x-scss', sourceKind: null, language: 'scss', canOpenInReadingHub: false, isTextBased: true },
  less: { assetType: 'code', mime: 'text/x-less', sourceKind: null, language: 'less', canOpenInReadingHub: false, isTextBased: true },
  json: { assetType: 'code', mime: 'application/json', sourceKind: null, language: 'json', canOpenInReadingHub: false, isTextBased: true },
  jsonc: { assetType: 'code', mime: 'application/json', sourceKind: null, language: 'jsonc', canOpenInReadingHub: false, isTextBased: true },
  yaml: { assetType: 'code', mime: 'application/yaml', sourceKind: null, language: 'yaml', canOpenInReadingHub: false, isTextBased: true },
  yml: { assetType: 'code', mime: 'application/yaml', sourceKind: null, language: 'yaml', canOpenInReadingHub: false, isTextBased: true },
  toml: { assetType: 'code', mime: 'application/toml', sourceKind: null, language: 'toml', canOpenInReadingHub: false, isTextBased: true },
  xml: { assetType: 'code', mime: 'application/xml', sourceKind: null, language: 'xml', canOpenInReadingHub: false, isTextBased: true },
  ini: { assetType: 'code', mime: 'text/plain', sourceKind: null, language: 'ini', canOpenInReadingHub: false, isTextBased: true },
  env: { assetType: 'code', mime: 'text/plain', sourceKind: null, language: 'dotenv', canOpenInReadingHub: false, isTextBased: true },
  dockerfile: { assetType: 'code', mime: 'text/plain', sourceKind: null, language: 'dockerfile', canOpenInReadingHub: false, isTextBased: true },
  makefile: { assetType: 'code', mime: 'text/x-makefile', sourceKind: null, language: 'makefile', canOpenInReadingHub: false, isTextBased: true }
};

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/ogg': 'ogv',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/flac': 'flac',
  'audio/aac': 'aac',
  'audio/opus': 'opus',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/epub+zip': 'epub',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'text/html': 'html',
  'application/xhtml+xml': 'xhtml',
  'application/rtf': 'rtf',
  'text/rtf': 'rtf',
  'text/markdown': 'md',
  'text/x-markdown': 'md',
  'text/plain': 'txt',
  'text/vtt': 'vtt',
  'application/json': 'json',
  'text/javascript': 'js',
  'application/javascript': 'js',
  'text/typescript': 'ts',
  'text/css': 'css',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'application/yaml': 'yaml',
  'text/yaml': 'yaml',
  'application/toml': 'toml'
};

function extractNormalizedExtension(filename: string): string {
  const base = filename.trim().replace(/^.*[\\/]/, '');
  if (!base) return '';
  const lower = base.toLowerCase();

  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) {
    return 'dockerfile';
  }
  if (lower === 'makefile' || lower === 'gnumakefile') {
    return 'makefile';
  }
  if (lower === '.env' || lower.startsWith('.env.')) {
    return 'env';
  }

  const lastDot = lower.lastIndexOf('.');
  if (lastDot > 0 && lastDot < lower.length - 1) {
    return lower.slice(lastDot + 1);
  }
  if (lastDot === 0 && lower.length > 1) {
    const candidate = lower.slice(1);
    if (Object.prototype.hasOwnProperty.call(EXTENSION_RULES, candidate)) {
      return candidate;
    }
  }
  return '';
}

function normalizeMime(mime?: string): string {
  if (!mime) return '';
  return mime.split(';')[0]?.trim().toLowerCase() ?? '';
}

export function classifyFile(filename: string, mime?: string): FileClassification {
  const rawExt = extractNormalizedExtension(filename);
  const cleanMime = normalizeMime(mime);

  let resolvedExt = rawExt;
  let rule = rawExt && Object.hasOwn(EXTENSION_RULES, rawExt) ? EXTENSION_RULES[rawExt] : undefined;

  // Only fall back to MIME inference when filename has no extension, so formats like
  // `.psd` (`image/vnd.adobe.photoshop`) stay `file` instead of misclassifying as browser `image`.
  if (!rule && !rawExt && cleanMime) {
    const mappedExt = Object.hasOwn(MIME_TO_EXT, cleanMime) ? MIME_TO_EXT[cleanMime] : undefined;
    if (mappedExt && Object.hasOwn(EXTENSION_RULES, mappedExt)) {
      rule = EXTENSION_RULES[mappedExt];
      resolvedExt = mappedExt;
    } else if (cleanMime.startsWith('image/')) {
      const sub = cleanMime.slice('image/'.length).replace(/[^a-z0-9]/g, '');
      return {
        assetType: 'image',
        ext: sub,
        mime: cleanMime,
        sourceKind: null,
        formatLabel: sub ? sub.toUpperCase() : 'IMAGE',
        canOpenInReadingHub: false,
        isTextBased: false
      };
    } else if (cleanMime.startsWith('video/')) {
      const sub = cleanMime.slice('video/'.length).replace(/[^a-z0-9]/g, '');
      return {
        assetType: 'video',
        ext: sub,
        mime: cleanMime,
        sourceKind: null,
        formatLabel: sub ? sub.toUpperCase() : 'VIDEO',
        canOpenInReadingHub: false,
        isTextBased: false
      };
    } else if (cleanMime.startsWith('audio/')) {
      const sub = cleanMime.slice('audio/'.length).replace(/[^a-z0-9]/g, '');
      return {
        assetType: 'audio',
        ext: sub,
        mime: cleanMime,
        sourceKind: null,
        formatLabel: sub ? sub.toUpperCase() : 'AUDIO',
        canOpenInReadingHub: false,
        isTextBased: false
      };
    }
  }

  if (rule) {
    const extUpper = resolvedExt.toUpperCase();
    const result: FileClassification = {
      assetType: rule.assetType,
      ext: resolvedExt,
      mime: rule.mime,
      sourceKind: rule.sourceKind,
      formatLabel: rule.formatLabel ?? (extUpper || 'FILE'),
      canOpenInReadingHub: rule.canOpenInReadingHub,
      isTextBased: rule.isTextBased
    };
    if (rule.language !== undefined) {
      result.language = rule.language;
    }
    return result;
  }

  const extUpper = resolvedExt.toUpperCase();
  return {
    assetType: 'file',
    ext: resolvedExt,
    mime: cleanMime || 'application/octet-stream',
    sourceKind: null,
    formatLabel: extUpper || 'FILE',
    canOpenInReadingHub: false,
    isTextBased: false
  };
}

export function parseLeafAssetData(
  raw: Record<string, unknown> | undefined | null
): LeafAssetData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const rawType = raw.assetType;
  if (typeof rawType !== 'string' || !VALID_ASSET_CATEGORIES.has(rawType)) {
    return null;
  }

  const out: LeafAssetData = {
    assetType: rawType as AssetCategory
  };

  if (raw.blobId === null) {
    out.blobId = null;
  } else if (typeof raw.blobId === 'string' && raw.blobId.trim().length > 0) {
    out.blobId = raw.blobId.trim();
  }

  if (typeof raw.filename === 'string') {
    out.filename = raw.filename;
  }
  if (typeof raw.mime === 'string' && raw.mime.trim().length > 0) {
    out.mime = raw.mime.trim();
  }
  if (typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0) {
    out.size = Math.floor(raw.size);
  }
  if (typeof raw.ext === 'string') {
    out.ext = raw.ext.trim().toLowerCase().replace(/^\.+/, '');
  }

  if (raw.url === null) {
    out.url = null;
  } else if (typeof raw.url === 'string') {
    out.url = raw.url;
  }

  if (typeof raw.width === 'number' && Number.isFinite(raw.width) && raw.width > 0) {
    out.width = raw.width;
  }
  if (typeof raw.height === 'number' && Number.isFinite(raw.height) && raw.height > 0) {
    out.height = raw.height;
  }

  if (raw.sourceId === null) {
    out.sourceId = null;
  } else if (typeof raw.sourceId === 'string' && raw.sourceId.trim().length > 0) {
    out.sourceId = raw.sourceId.trim();
  }

  if (typeof raw.caption === 'string') {
    out.caption = raw.caption;
  }
  if (typeof raw.previewText === 'string') {
    out.previewText = raw.previewText;
  }
  if (typeof raw.language === 'string' && raw.language.trim().length > 0) {
    out.language = raw.language.trim();
  }
  if (typeof raw.pageCount === 'number' && Number.isFinite(raw.pageCount) && raw.pageCount >= 0) {
    out.pageCount = Math.floor(raw.pageCount);
  }
  if (typeof raw.formatLabel === 'string' && raw.formatLabel.trim().length > 0) {
    out.formatLabel = raw.formatLabel.trim();
  }
  if (raw.targetDeskId === null) {
    out.targetDeskId = null;
  } else if (typeof raw.targetDeskId === 'string' && raw.targetDeskId.trim().length > 0) {
    out.targetDeskId = raw.targetDeskId.trim();
  }

  return out;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'] as const;
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  const formatted =
    value < 10
      ? value.toFixed(2).replace(/\.00$/, '')
      : value < 100
        ? value.toFixed(1).replace(/\.0$/, '')
        : String(Math.round(value));
  return `${formatted} ${units[unitIdx]!}`;
}

export function getSourceKindBadge(kind: DocumentSourceKind, titleOrFilename?: string): string {
  const ext = titleOrFilename ? extractNormalizedExtension(titleOrFilename) : '';
  switch (kind) {
    case 'pdf':
      return 'PDF';
    case 'web':
      return '网页';
    case 'docx':
      return 'DOCX';
    case 'epub':
      return 'EPUB';
    case 'slides':
      return 'PPTX';
    case 'spreadsheet':
      if (ext === 'csv') return 'CSV';
      if (ext === 'tsv') return 'TSV';
      if (ext === 'xlsx') return 'XLSX';
      return '表格';
    case 'html':
      return 'HTML';
    case 'markdown':
      return 'MD';
    case 'text':
      if (ext === 'rtf') return 'RTF';
      if (ext === 'srt') return 'SRT';
      if (ext === 'vtt') return 'VTT';
      return '文本';
  }
}

export function isProbableJsonCanvas(text: string): boolean {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed.startsWith('{')) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.nodes !== undefined && !Array.isArray(obj.nodes)) {
    return false;
  }
  if (obj.edges !== undefined && !Array.isArray(obj.edges)) {
    return false;
  }
  const hasNodes =
    Array.isArray(obj.nodes) &&
    (obj.nodes.length === 0 || (typeof obj.nodes[0] === 'object' && obj.nodes[0] !== null));
  const hasEdges =
    Array.isArray(obj.edges) &&
    (obj.edges.length === 0 || (typeof obj.edges[0] === 'object' && obj.edges[0] !== null));
  return hasNodes || hasEdges;
}

function decodeUtf16BeFallback(bytes: Uint8Array): string {
  const evenLen = bytes.byteLength - (bytes.byteLength % 2);
  const swapped = new Uint8Array(evenLen);
  for (let i = 0; i < evenLen; i += 2) {
    swapped[i] = bytes[i + 1]!;
    swapped[i + 1] = bytes[i]!;
  }
  return new TextDecoder('utf-16le').decode(swapped);
}

export function decodeTextBuffer(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) {
    return '';
  }

  // UTF-8 BOM (EF BB BF)
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(3));
  }

  // UTF-16LE BOM (FF FE)
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }

  // UTF-16BE BOM (FE FF)
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    } catch {
      return decodeUtf16BeFallback(bytes.subarray(2));
    }
  }

  // Strict UTF-8 first
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch {
    // Fall back to GB18030 for legacy Chinese GBK/GB2312/GB18030 text/CSV files
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(bytes);
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
  }
}

export interface VideoEmbedInfo {
  provider: 'bilibili' | 'youtube' | 'vimeo' | 'direct';
  label: string;
  embedUrl: string;
}

/**
 * Normalizes a user-pasted URL (auto-prepending `https://` for bare domains like `www.bilibili.com/...`).
 * Only permits `http:` and `https:` schemes.
 */
export function normalizeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname || !u.hostname.includes('.')) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Detects Bilibili, YouTube, Vimeo, and direct video URLs for inline playback on whiteboard cards.
 */
export function parseVideoEmbedUrl(rawUrl: string | null | undefined): VideoEmbedInfo | null {
  if (!rawUrl) return null;
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = u.pathname;

  // Direct video file URL
  if (/\.(mp4|webm|mov|m4v|ogv)$/i.test(pathname)) {
    return { provider: 'direct', label: '视频直链', embedUrl: u.toString() };
  }

  // Bilibili (BV / av)
  if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    const bv = /\/video\/(BV[0-9A-Za-z]+)/i.exec(pathname);
    const page = Math.max(1, Number.parseInt(u.searchParams.get('p') ?? '1', 10) || 1);
    if (bv?.[1]) {
      return {
        provider: 'bilibili',
        label: 'Bilibili',
        embedUrl: `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bv[1])}&page=${page}&autoplay=0&high_quality=1&danmaku=0`
      };
    }
    const av = /\/video\/av(\d+)/i.exec(pathname);
    if (av?.[1]) {
      return {
        provider: 'bilibili',
        label: 'Bilibili',
        embedUrl: `https://player.bilibili.com/player.html?aid=${encodeURIComponent(av[1])}&page=${page}&autoplay=0&high_quality=1&danmaku=0`
      };
    }
  }

  // YouTube (watch, youtu.be, shorts, embed)
  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtube-nocookie.com') {
    let vid = u.searchParams.get('v');
    if (!vid) {
      const m = /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,20})/.exec(pathname);
      vid = m?.[1] ?? null;
    }
    if (vid && /^[A-Za-z0-9_-]{6,20}$/.test(vid)) {
      return {
        provider: 'youtube',
        label: 'YouTube',
        embedUrl: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(vid)}`
      };
    }
  } else if (host === 'youtu.be') {
    const m = /^\/([A-Za-z0-9_-]{6,20})/.exec(pathname);
    if (m?.[1]) {
      return {
        provider: 'youtube',
        label: 'YouTube',
        embedUrl: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(m[1])}`
      };
    }
  }

  // Vimeo
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const m = /(?:^\/video\/|^\/)(\d{5,15})/.exec(pathname);
    if (m?.[1]) {
      return {
        provider: 'vimeo',
        label: 'Vimeo',
        embedUrl: `https://player.vimeo.com/video/${encodeURIComponent(m[1])}`
      };
    }
  }

  return null;
}

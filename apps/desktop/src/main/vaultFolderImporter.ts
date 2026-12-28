/**
 * Streaming Nested Markdown Knowledge Folder Importer (`vaultFolderImporter.ts`):
 * - Recursively ingests `.md`/`.markdown` notes + local images/PDFs/media into SQLite + CAS `blobs/<sha256>`
 * - Preserves nested subfolders as `Folio` containers (default) or nested `Sub-Desk` portals
 * - Parses YAML frontmatter `title`, `tags` (preserving `#父/子` hierarchies), and `aliases`
 * - Streams attachments in `64 KiB` chunks into `blobs/<sha256>`, rewrites `![[img.png]]` and
 *   relative `![](assets/...)` links to `cure-blob://vault/<sha256>`, and creates PDF `sources`
 * - Converts `[[wikilinks]]` into `reference` threads, writes `yjs_updates` + `search_fts` + `source_fts`
 *   + `field_clocks` + `sync_outbox`, and lays out boards via `@cure/core` `arrangeSelectionTopology`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  HlcClock, arrangeSelectionTopology, buildSubDeskPortalMarkdown, buildSubDeskPortalPlainText,
  buildSubDeskPortalWidgetData, classifyFile, extractTitleFromMarkdown, generateKeyBetween,
  markdownToPlainText, normalizeTag, parseWikiLinkTarget, tokenizeForFts
} from '@cure/core';
import { buildUpsertSearchFtsStmts } from './db/searchFtsHelper';
import { buildMarkdownYjsUpdate } from './yjsReconcile';

const CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_FILES = 5_000;
const DEFAULT_MAX_NOTE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024;
const SKIP_DIR_NAMES = new Set(['node_modules', '__macosx']);
const ATTACHMENT_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif',
  'pdf', 'mp3', 'm4a', 'wav', 'ogg', 'opus', 'aac', 'flac', 'webm', 'mp4'
]);

export interface VaultImportDbStatement { sql: string; params?: unknown[]; }

export interface VaultImportDbExecutor {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> | T[];
  execute(statements: VaultImportDbStatement[]): Promise<void> | void;
}

export interface ImportMarkdownFolderOptions {
  folderPath: string;
  db: VaultImportDbExecutor;
  blobsDir: string;
  rootDeskTitle?: string;
  subfolderMode?: 'folios' | 'subdesks';
  deviceId?: string;
  maxFiles?: number;
  maxSingleAttachmentBytes?: number;
}

export interface ImportMarkdownFolderResult {
  rootDeskId: string;
  rootDeskTitle: string;
  importedLeaves: number;
  createdDesks: number;
  createdFolios: number;
  createdThreads: number;
  importedBlobs: number;
  importedPdfSources: number;
  skippedFiles: number;
}

export interface ParsedNoteFrontmatter {
  title: string | null; tags: string[]; aliases: string[]; body: string;
}

function toSqlValues(params?: unknown[]): SQLInputValue[] {
  if (!params || params.length === 0) return [];
  return params.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v instanceof Uint8Array ? v : JSON.stringify(v);
  });
}

export function createDirectSqliteImportExecutor(db: DatabaseSync): VaultImportDbExecutor {
  return {
    query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
      return db.prepare(sql).all(...toSqlValues(params)).map((r) => Object.assign({}, r as Record<string, unknown>)) as T[];
    },
    execute(statements: VaultImportDbStatement[]): void {
      if (statements.length === 0) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const st of statements) db.prepare(st.sql).run(...toSqlValues(st.params));
        db.exec('COMMIT');
      } catch (err) { db.exec('ROLLBACK'); throw err; }
    }
  };
}

const unquoteYaml = (val: string): string => {
  const t = val.trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1).trim() : t;
};

function parseYamlListOrScalar(lines: string[], startIdx: number, inlineRest: string): { values: string[]; nextIdx: number } {
  const trimmed = inlineRest.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    return { values: inner ? inner.split(',').map(unquoteYaml).filter(Boolean) : [], nextIdx: startIdx + 1 };
  }
  if (trimmed.length > 0) return { values: trimmed.split(/[,\s]+/).map(unquoteYaml).filter(Boolean), nextIdx: startIdx + 1 };
  const values: string[] = [];
  let i = startIdx + 1;
  while (i < lines.length) {
    const m = /^\s*-\s+(.+)$/.exec(lines[i]!);
    if (!m?.[1]) break;
    const v = unquoteYaml(m[1]);
    if (v) values.push(v);
    i += 1;
  }
  return { values, nextIdx: i };
}

export function parseNoteFrontmatter(rawText: string): ParsedNoteFrontmatter {
  const clean = (rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText).replace(/\r\n?/g, '\n');
  const fmMatch = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(clean);
  if (!fmMatch) return { title: null, tags: [], aliases: [], body: clean.trim() };

  const fmLines = (fmMatch[1] ?? '').split('\n');
  const body = clean.slice(fmMatch[0].length).trim();
  let title: string | null = null;
  const tags: string[] = [];
  const aliases: string[] = [];

  let i = 0;
  while (i < fmLines.length) {
    const kv = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(fmLines[i]!);
    if (!kv) { i += 1; continue; }
    const key = kv[1]!.toLowerCase();
    const rest = kv[2] ?? '';
    if (key === 'title') {
      const t = unquoteYaml(rest);
      if (t) title = t;
      i += 1;
    } else if (key === 'tags' || key === 'tag') {
      const parsed = parseYamlListOrScalar(fmLines, i, rest);
      for (const rawTag of parsed.values) {
        const norm = normalizeTag(rawTag.replace(/^#+/, ''));
        if (norm && !tags.includes(norm)) tags.push(norm);
      }
      i = parsed.nextIdx;
    } else if (key === 'aliases' || key === 'alias') {
      const parsed = parseYamlListOrScalar(fmLines, i, rest);
      for (const a of parsed.values) if (a && !aliases.includes(a)) aliases.push(a);
      i = parsed.nextIdx;
    } else i += 1;
  }
  return { title, tags, aliases, body };
}

function extractInlineHashtags(md: string): string[] {
  const withoutFences = md.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '');
  const found: string[] = [];
  for (const m of withoutFences.matchAll(/(?:^|[\s(（\[])#([\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_-]+)*)/gu)) {
    const raw = m[1] ?? '';
    if (/^[0-9a-fA-F]{3,8}$/.test(raw) && !/[\p{Script=Han}]/u.test(raw)) continue;
    const norm = normalizeTag(raw);
    if (norm && !found.includes(norm)) found.push(norm);
  }
  return found;
}

type CasBlobInfo = { blobId: string; size: number; mime: string; filename: string };

async function streamImportAttachmentToCas(
  srcPath: string, blobsDir: string, maxBytes: number, cache: Map<string, CasBlobInfo>
): Promise<CasBlobInfo | null> {
  const key = process.platform === 'win32' ? srcPath.toLowerCase() : srcPath;
  const cached = cache.get(key);
  if (cached) return cached;

  let stat: fs.Stats;
  try { stat = fs.lstatSync(srcPath); } catch { return null; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxBytes) return null;

  fs.mkdirSync(blobsDir, { recursive: true });
  const tmpDest = path.join(blobsDir, `.import-${process.pid}-${crypto.randomUUID().slice(0, 8)}.tmp`);
  const hash = crypto.createHash('sha256');
  let size = 0;

  try {
    const outFd = fs.openSync(tmpDest, 'w');
    try {
      for await (const chunk of fs.createReadStream(srcPath, { highWaterMark: CHUNK_BYTES })) {
        const buf = chunk as Buffer;
        size += buf.byteLength;
        if (size > maxBytes) throw new Error('attachment_too_large');
        hash.update(buf);
        fs.writeSync(outFd, buf);
      }
      fs.fsyncSync(outFd);
    } finally { fs.closeSync(outFd); }
    const blobId = hash.digest('hex');
    const finalDest = path.join(blobsDir, blobId);
    if (fs.existsSync(finalDest)) fs.rmSync(tmpDest, { force: true });
    else fs.renameSync(tmpDest, finalDest);
    const filename = path.basename(srcPath);
    const entry: CasBlobInfo = { blobId, size, mime: classifyFile(filename).mime || 'application/octet-stream', filename };
    cache.set(key, entry);
    return entry;
  } catch {
    try { fs.rmSync(tmpDest, { force: true }); } catch {}
    return null;
  }
}

export async function importMarkdownFolderToVault(options: ImportMarkdownFolderOptions): Promise<ImportMarkdownFolderResult> {
  const rootDir = path.resolve(options.folderPath);
  if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) {
    throw new Error('待导入的 Markdown 文件夹不存在或不是有效目录');
  }

  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
  const maxAttBytes = Math.max(1024, options.maxSingleAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES);
  const subfolderMode = options.subfolderMode ?? 'folios';

  const notes: Array<{ absPath: string; relDir: string; stem: string }> = [];
  const attachmentsByRelLower = new Map<string, string>();
  const attachmentsByBaseLower = new Map<string, string>();
  let scannedFiles = 0;
  let skippedFiles = 0;

  const walk = (dir: string, relPrefix: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (scannedFiles >= maxFiles) { skippedFiles += 1; continue; }
      if (ent.isSymbolicLink() || ent.name.startsWith('.')) { if (ent.isFile()) skippedFiles += 1; continue; }
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIR_NAMES.has(ent.name.toLowerCase())) walk(abs, relPrefix ? `${relPrefix}/${ent.name}` : ent.name);
        continue;
      }
      if (!ent.isFile()) continue;
      scannedFiles += 1;
      const ext = path.extname(ent.name).replace(/^\./, '').toLowerCase();
      const relFile = (relPrefix ? `${relPrefix}/${ent.name}` : ent.name).normalize('NFC');
      if (ext === 'md' || ext === 'markdown') {
        notes.push({ absPath: abs, relDir: relPrefix.normalize('NFC'), stem: ent.name.slice(0, ent.name.length - path.extname(ent.name).length).normalize('NFC') });
      } else if (ATTACHMENT_EXTS.has(ext)) {
        attachmentsByRelLower.set(relFile.toLowerCase(), abs);
        const baseLower = ent.name.normalize('NFC').toLowerCase();
        if (!attachmentsByBaseLower.has(baseLower)) attachmentsByBaseLower.set(baseLower, abs);
      } else skippedFiles += 1;
    }
  };
  walk(rootDir, '');

  if (notes.length === 0 && attachmentsByRelLower.size === 0) {
    throw new Error('所选文件夹内未找到可导入的 Markdown 笔记或附件');
  }

  const metaRows = await options.db.query<{ value?: string }>("SELECT value FROM vault_meta WHERE key = 'device_id' LIMIT 1");
  const clock = new HlcClock(options.deviceId?.trim() || metaRows[0]?.value?.trim() || 'cure-folder-import');
  const now = Date.now();
  const stmts: VaultImportDbStatement[] = [];

  const emitFieldMutations = (entityType: string, entityId: string, fields: Record<string, unknown>): void => {
    for (const [field, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      const hlc = clock.tick();
      stmts.push(
        { sql: `INSERT INTO field_clocks(entity_type, entity_id, field, hlc) VALUES (?, ?, ?, ?) ON CONFLICT(entity_type, entity_id, field) DO UPDATE SET hlc = CASE WHEN excluded.hlc > field_clocks.hlc THEN excluded.hlc ELSE field_clocks.hlc END`, params: [entityType, entityId, field, hlc] },
        { sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at) VALUES (?, ?, ?, ?, 'field', 'none', ?, ?)`, params: [crypto.randomUUID(), hlc, entityType, entityId, Buffer.from(JSON.stringify({ field, value }), 'utf8'), now] }
      );
    }
  };

  const rootDeskId = `desk-${crypto.randomUUID()}`;
  const rootDeskTitle = (options.rootDeskTitle?.trim() || path.basename(rootDir) || '导入的知识库').slice(0, 120);
  let createdDesks = 0;
  let createdFolios = 0;

  const insertDesk = (id: string, title: string, parentDeskId: string | null): void => {
    createdDesks += 1;
    const viewport = { x: 40, y: 20, zoom: 0.9 };
    stmts.push({ sql: `INSERT INTO desks(id, title, flow_mode, parent_desk_id, viewport_json, created_at, updated_at, deleted_at_hlc) VALUES (?, ?, 'spatial', ?, ?, ?, ?, NULL)`, params: [id, title, parentDeskId, JSON.stringify(viewport), now, now] });
    emitFieldMutations('desk', id, { title, flowMode: 'spatial', parentDeskId, viewport, createdAt: now, updatedAt: now });
  };
  insertDesk(rootDeskId, rootDeskTitle, null);

  const deskIdByRelDir = new Map<string, string>([['', rootDeskId]]);
  const folioIdByRelDir = new Map<string, string>();
  const placementsByDesk = new Map<string, Array<{ id: string; leafId: string; folioId: string | null; width: number; height: number }>>([[rootDeskId, []]]);
  const distinctDirs = [...new Set(notes.map((n) => n.relDir).filter(Boolean))].sort();

  if (subfolderMode === 'subdesks') {
    for (const relDir of distinctDirs) {
      let curPath = '';
      for (const seg of relDir.split('/')) {
        const parentPath = curPath;
        curPath = curPath ? `${curPath}/${seg}` : seg;
        if (deskIdByRelDir.has(curPath)) continue;
        const parentDeskId = deskIdByRelDir.get(parentPath) ?? rootDeskId;
        const childDeskId = `desk-${crypto.randomUUID()}`;
        const portalTitle = seg.slice(0, 120);
        insertDesk(childDeskId, portalTitle, parentDeskId);
        deskIdByRelDir.set(curPath, childDeskId);
        placementsByDesk.set(childDeskId, []);

        const portalLeafId = `leaf-${crypto.randomUUID()}`;
        const widgetData = buildSubDeskPortalWidgetData({ targetDeskId: childDeskId });
        const portalMd = buildSubDeskPortalMarkdown(portalTitle);
        const portalPlain = buildSubDeskPortalPlainText(portalTitle);
        stmts.push(
          {
            sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc) VALUES (?, ?, ?, ?, '[]', 'note', NULL, NULL, NULL, NULL, 'user', 'asset', '', ?, ?, ?, NULL)`,
            params: [portalLeafId, portalTitle, portalPlain, portalMd, JSON.stringify(widgetData), now, now]
          },
          ...buildUpsertSearchFtsStmts(portalLeafId, portalTitle, portalPlain)
        );
        emitFieldMutations('leaf', portalLeafId, { title: portalTitle, plainText: portalPlain, contentMd: portalMd, tags: [], status: 'note', createdBy: 'user', kind: 'asset', widgetCode: '', widgetData, createdAt: now, updatedAt: now });
        placementsByDesk.get(parentDeskId)!.push({ id: `place-${crypto.randomUUID()}`, leafId: portalLeafId, folioId: null, width: 300, height: 180 });
      }
    }
  } else {
    let prevFolioOrder: string | null = null;
    distinctDirs.forEach((relDir, idx) => {
      const folioId = `folio-${crypto.randomUUID()}`;
      const orderKey = generateKeyBetween(prevFolioOrder, null);
      prevFolioOrder = orderKey;
      const fx = 80 + (idx % 2) * 740, fy = 80 + Math.floor(idx / 2) * 520;
      createdFolios += 1;
      stmts.push({ sql: `INSERT INTO folios(id, desk_id, parent_folio_id, title, tint, x, y, width, height, is_collapsed, order_key, z_index, deleted_at_hlc) VALUES (?, ?, NULL, ?, 'default', ?, ?, 680, 440, 0, ?, 2, NULL)`, params: [folioId, rootDeskId, relDir.slice(0, 120), fx, fy, orderKey] });
      emitFieldMutations('folio', folioId, { deskId: rootDeskId, parentFolioId: null, title: relDir.slice(0, 120), tint: 'default', x: fx, y: fy, width: 680, height: 440, isCollapsed: false, orderKey, zIndex: 2 });
      folioIdByRelDir.set(relDir, folioId);
    });
  }

  const casCache = new Map<string, CasBlobInfo>();
  const insertedBlobIds = new Set<string>();
  const sourceIdByBlobId = new Map<string, string>();
  let importedPdfSources = 0;

  const ensureAttachmentImported = async (absAttPath: string) => {
    const imported = await streamImportAttachmentToCas(absAttPath, options.blobsDir, maxAttBytes, casCache);
    if (!imported) return null;
    if (!insertedBlobIds.has(imported.blobId)) {
      insertedBlobIds.add(imported.blobId);
      stmts.push({ sql: `INSERT OR IGNORE INTO blobs(blob_id, mime, size, filename, is_uploaded, local_present, created_at) VALUES (?, ?, ?, ?, 0, 1, ?)`, params: [imported.blobId, imported.mime, imported.size, imported.filename, now] });
    }
    let sourceId = sourceIdByBlobId.get(imported.blobId) ?? null;
    if (!sourceId && imported.mime === 'application/pdf') {
      sourceId = `src-${crypto.randomUUID()}`;
      sourceIdByBlobId.set(imported.blobId, sourceId);
      importedPdfSources += 1;
      const pdfTitle = imported.filename.replace(/\.pdf$/i, '').trim() || imported.filename;
      stmts.push(
        { sql: `INSERT INTO sources(id, kind, title, url, blob_id, content_md, content_html, excerpt, page_count, author, site_name, created_at, updated_at, deleted_at_hlc) VALUES (?, 'pdf', ?, NULL, ?, '', '', '', 0, '', ?, ?, ?, NULL)`, params: [sourceId, pdfTitle, imported.blobId, imported.filename, now, now] },
        { sql: 'INSERT INTO source_fts(source_id, page, title, body) VALUES (?, 0, ?, ?)', params: [sourceId, tokenizeForFts(pdfTitle), tokenizeForFts(imported.filename)] }
      );
      emitFieldMutations('source', sourceId, { kind: 'pdf', title: pdfTitle, url: null, blobId: imported.blobId, contentMd: '', contentHtml: '', excerpt: '', pageCount: 0, author: '', siteName: imported.filename, createdAt: now, updatedAt: now });
    }
    return { ...imported, sourceId };
  };

  const resolveLocalAttachment = (noteRelDir: string, rawRef: string): string | null => {
    const clean = rawRef.split('#')[0]!.split('?')[0]!.trim();
    if (!clean || /^(?:https?:|mailto:|data:|cure-blob:)/i.test(clean)) return null;
    let decoded = clean;
    try { decoded = decodeURIComponent(clean); } catch {}
    const slashRef = decoded.replace(/\\/g, '/');
    const normTarget = path.posix.normalize(noteRelDir ? `${noteRelDir}/${slashRef}` : slashRef).replace(/^\/+/, '').normalize('NFC');
    if (normTarget.startsWith('..')) return null;
    return (
      attachmentsByRelLower.get(normTarget.toLowerCase()) ??
      attachmentsByRelLower.get(slashRef.replace(/^\/+/, '').normalize('NFC').toLowerCase()) ??
      attachmentsByBaseLower.get(path.posix.basename(normTarget).toLowerCase()) ??
      null
    );
  };

  const noteRecords: Array<{ leafId: string; placementId: string; deskId: string; outgoingTargets: string[] }> = [];
  const lookupPlacementByKey = new Map<string, { leafId: string; placementId: string; deskId: string }>();

  for (const note of notes) {
    let stat: fs.Stats;
    try { stat = fs.statSync(note.absPath); } catch { skippedFiles += 1; continue; }
    if (stat.size > DEFAULT_MAX_NOTE_BYTES) { skippedFiles += 1; continue; }

    const fm = parseNoteFrontmatter(fs.readFileSync(note.absPath, 'utf8'));
    let body = fm.body;
    let linkedPdfSourceId: string | null = null;

    for (const m of [...body.matchAll(/!\[\[([^\[\]\n]+)\]\]/g)]) {
      const [rawTarget, rawAlias] = m[1]!.split('|');
      const attAbs = resolveLocalAttachment(note.relDir, rawTarget ?? '');
      if (!attAbs) continue;
      const att = await ensureAttachmentImported(attAbs);
      if (!att) continue;
      if (att.sourceId && !linkedPdfSourceId) linkedPdfSourceId = att.sourceId;
      const caption = rawAlias && !/^\d+(?:x\d+)?$/.test(rawAlias.trim()) ? rawAlias.trim() : att.filename;
      body = body.replace(m[0], `${att.mime.startsWith('image/') ? '!' : ''}[${caption}](cure-blob://vault/${att.blobId})`);
    }

    for (const m of [...body.matchAll(/(!?)\[([^\]]*)\]\(([^)\n]+)\)/g)]) {
      const hrefClean = (m[3] ?? '').trim().replace(/^<|>$/g, '').split(/\s+/)[0] ?? '';
      const attAbs = resolveLocalAttachment(note.relDir, hrefClean);
      if (!attAbs) continue;
      const att = await ensureAttachmentImported(attAbs);
      if (!att) continue;
      if (att.sourceId && !linkedPdfSourceId) linkedPdfSourceId = att.sourceId;
      const useImage = m[1] === '!' || att.mime.startsWith('image/');
      body = body.replace(m[0], `${useImage ? '!' : ''}[${(m[2] ?? '').trim() || att.filename}](cure-blob://vault/${att.blobId})`);
    }

    const title = (fm.title || extractTitleFromMarkdown(body, '') || note.stem || '未命名笔记').slice(0, 200);
    const contentMd = /^#\s+/m.test(body) ? body : (body ? `## ${title}\n\n${body}` : `## ${title}`);
    const plainText = markdownToPlainText(contentMd);
    const mergedTags = [...fm.tags];
    for (const t of extractInlineHashtags(contentMd)) if (!mergedTags.includes(t)) mergedTags.push(t);

    const outgoingTargets: string[] = [];
    for (const wm of contentMd.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]+`/g, '').matchAll(/(?<!!)\[\[([^\[\]\n]+)\]\]/g)) {
      const parts = parseWikiLinkTarget(wm[1]!);
      if (parts.title) outgoingTargets.push(parts.title);
    }

    const leafId = `leaf-${crypto.randomUUID()}`, placementId = `place-${crypto.randomUUID()}`;
    const deskId = subfolderMode === 'subdesks' ? (deskIdByRelDir.get(note.relDir) ?? rootDeskId) : rootDeskId;
    const folioId = subfolderMode === 'folios' && note.relDir ? (folioIdByRelDir.get(note.relDir) ?? null) : null;
    const yjsBytes = buildMarkdownYjsUpdate([], contentMd);
    const yjsOpId = crypto.randomUUID(), yjsHlc = clock.tick();

    stmts.push(
      { sql: `INSERT INTO leaves(id, title, plain_text, content_md, tags_json, status, source_id, source_page, source_annotation_id, daybook_date, created_by, kind, widget_code, widget_data_json, created_at, updated_at, deleted_at_hlc) VALUES (?, ?, ?, ?, ?, 'note', ?, NULL, NULL, NULL, 'user', 'note', '', '{}', ?, ?, NULL)`, params: [leafId, title, plainText, contentMd, JSON.stringify(mergedTags), linkedPdfSourceId, now, now] },
      ...buildUpsertSearchFtsStmts(leafId, title, plainText),
      { sql: 'INSERT INTO yjs_updates(leaf_id, update_blob, client_op_id, created_at) VALUES (?, ?, ?, ?)', params: [leafId, yjsBytes, yjsOpId, now] },
      { sql: `INSERT OR IGNORE INTO sync_outbox(client_op_id, hlc, entity_type, entity_id, kind, encryption_mode, payload, created_at) VALUES (?, ?, 'leaf', ?, 'yjs_update', 'none', ?, ?)`, params: [yjsOpId, yjsHlc, leafId, yjsBytes, now] }
    );
    emitFieldMutations('leaf', leafId, { title, plainText, contentMd, tags: mergedTags, status: 'note', sourceId: linkedPdfSourceId, createdBy: 'user', kind: 'note', widgetCode: '', widgetData: {}, createdAt: now, updatedAt: now });

    placementsByDesk.get(deskId)!.push({ id: placementId, leafId, folioId, width: 300, height: 220 });
    noteRecords.push({ leafId, placementId, deskId, outgoingTargets });

    for (const rk of [title, note.stem, note.relDir ? `${note.relDir}/${note.stem}` : note.stem, ...fm.aliases]) {
      const k = rk.trim().normalize('NFC').toLowerCase();
      if (k && !lookupPlacementByKey.has(k)) lookupPlacementByKey.set(k, { leafId, placementId, deskId });
    }
  }

  if (noteRecords.length === 0) {
    for (const [, absAtt] of attachmentsByRelLower) {
      if (absAtt.toLowerCase().endsWith('.pdf')) await ensureAttachmentImported(absAtt);
    }
  }

  let createdThreads = 0;
  const seenThreadPairs = new Set<string>();
  for (const rec of noteRecords) {
    for (const rawTarget of rec.outgoingTargets) {
      const normKey = rawTarget.replace(/\\/g, '/').trim().normalize('NFC').toLowerCase();
      const hit = lookupPlacementByKey.get(normKey) ?? lookupPlacementByKey.get(path.posix.basename(normKey));
      if (!hit || hit.deskId !== rec.deskId || hit.placementId === rec.placementId) continue;
      const pairKey = `${rec.deskId}|${rec.placementId}->${hit.placementId}`;
      if (seenThreadPairs.has(pairKey)) continue;
      seenThreadPairs.add(pairKey);

      const threadId = `thread-${crypto.randomUUID()}`;
      createdThreads += 1;
      stmts.push({ sql: `INSERT INTO threads(id, desk_id, kind, from_type, from_id, from_side, to_type, to_id, to_side, route_style, label, tint, control_points_json, deleted_at_hlc) VALUES (?, ?, 'reference', 'placement', ?, 'auto', 'placement', ?, 'auto', 'curve', '', 'default', '[]', NULL)`, params: [threadId, rec.deskId, rec.placementId, hit.placementId] });
      emitFieldMutations('thread', threadId, { deskId: rec.deskId, kind: 'reference', fromType: 'placement', fromId: rec.placementId, fromSide: 'auto', toType: 'placement', toId: hit.placementId, toSide: 'auto', routeStyle: 'curve', label: '', tint: 'default', controlPoints: [] });
    }
  }

  for (const [deskId, items] of placementsByDesk) {
    if (items.length === 0) continue;
    const arranged = arrangeSelectionTopology(
      items.map((it, idx) => ({ id: it.id, rect: { x: 100 + (idx % 4) * 340, y: 100 + Math.floor(idx / 4) * 260, width: it.width, height: it.height } })),
      []
    );
    const posById = new Map(arranged.map((a) => [a.id, a]));
    let prevOrder: string | null = null;
    items.forEach((it, idx) => {
      const orderKey = generateKeyBetween(prevOrder, null);
      prevOrder = orderKey;
      const pos = posById.get(it.id) ?? { x: 100 + (idx % 4) * 340, y: 100 + Math.floor(idx / 4) * 260 };
      const zIndex = 11 + idx;
      stmts.push({ sql: `INSERT INTO placements(id, desk_id, leaf_id, folio_id, x, y, width, height, is_auto_height, is_folded, tint, flow_role, order_key, bridge_note, heading_shift, z_index, deleted_at_hlc) VALUES (?, ?, ?, ?, ?, ?, ?, -1, 1, 0, 'default', 'body', ?, '', 0, ?, NULL)`, params: [it.id, deskId, it.leafId, it.folioId, pos.x, pos.y, it.width, orderKey, zIndex] });
      emitFieldMutations('placement', it.id, { deskId, leafId: it.leafId, folioId: it.folioId, x: pos.x, y: pos.y, width: it.width, height: -1, isAutoHeight: true, isFolded: false, tint: 'default', flowRole: 'body', orderKey, bridgeNote: '', headingShift: 0, zIndex });
    });
  }

  await options.db.execute(stmts);
  return { rootDeskId, rootDeskTitle, importedLeaves: noteRecords.length, createdDesks, createdFolios, createdThreads, importedBlobs: insertedBlobIds.size, importedPdfSources, skippedFiles };
}

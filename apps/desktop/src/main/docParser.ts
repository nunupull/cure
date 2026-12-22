/**
 * Multi-format offline document parser for Cure Reading Hub & asset cards.
 * Pure Node (zero Electron imports) using fflate, mammoth, marked, turndown, and clipper.
 */

import { unzipSync, type Unzipped } from 'fflate';
import { marked } from 'marked';
import TurndownService from 'turndown';
import {
  classifyFile,
  decodeTextBuffer,
  markdownToPlainText,
  type DocumentSourceKind,
  type FileClassification
} from '@cure/core';
import { extractArticleFromHtml } from './clipper';

export interface ParsedDocument {
  sourceKind: DocumentSourceKind;
  title: string;
  author: string;
  excerpt: string;
  pageCount: number;
  contentHtml: string;
  contentMd: string;
  plainText: string;
  formatLabel: string;
}

const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024; // 64 MiB
const MAX_ZIP_ENTRY_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_ZIP_ENTRIES = 4096;
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_SHEET_ROWS = 500;
const MAX_SHEET_COLS = 50;

/* ---------- Shared HTML / XML / Markdown helpers ---------- */

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g,
    (match, entity: string) => {
      switch (entity) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'nbsp':
          return '\u00A0';
        default: {
          const isHex = entity.startsWith('#x') || entity.startsWith('#X');
          const numStr = isHex ? entity.slice(2) : entity.slice(1);
          const cp = Number.parseInt(numStr, isHex ? 16 : 10);
          if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) {
            return match;
          }
          if (cp >= 0xd800 && cp <= 0xdfff) {
            return '';
          }
          try {
            return String.fromCodePoint(cp);
          } catch {
            return match;
          }
        }
      }
    }
  );
}

function sanitizeDocumentHtml(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*\/?>/gi, '')
    .replace(/<base\b[^>]*\/?>/gi, '')
    .replace(/<meta\b[^>]*\/?>/gi, '')
    .replace(/<link\b[^>]*\/?>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /(href|src)\s*=\s*(['"])\s*(?:javascript:|vbscript:|data:(?!image\/))[^'"]*\2/gi,
      '$1=$2#$2'
    );
}

function htmlToPlainText(html: string): string {
  const withoutBlocks = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article|blockquote|pre)>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, '\t')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(withoutBlocks)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function getFilenameStem(filename: string): string {
  const base = filename.trim().replace(/^.*[\\/]/, '');
  if (!base) return '未命名文档';
  const lastDot = base.lastIndexOf('.');
  const stem = lastDot > 0 ? base.slice(0, lastDot).trim() : base.trim();
  return stem || '未命名文档';
}

function buildExcerpt(text: string, maxLen = 240): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function extractFirstHeadingFromHtml(html: string): string {
  const match = /<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/i.exec(html);
  if (!match?.[1]) return '';
  const text = decodeXmlEntities(match[1].replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 180);
}

interface SimpleDomNode {
  nodeName?: string;
  textContent?: string | null;
  childNodes?: ArrayLike<SimpleDomNode>;
  getAttribute?: (name: string) => string | null;
}

function collectElementsByTag(root: SimpleDomNode, tagUpper: string, out: SimpleDomNode[] = []): SimpleDomNode[] {
  const children = root.childNodes;
  if (!children) return out;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.nodeName?.toUpperCase() === tagUpper) {
      out.push(child);
    } else {
      collectElementsByTag(child, tagUpper, out);
    }
  }
  return out;
}

function makeTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
    emDelimiter: '*'
  });
  td.remove(['script', 'style', 'noscript', 'iframe', 'object', 'embed']);

  // Keep Markdown concise when inline data URIs are large (HTML retains full offline data URI).
  td.addRule('compactDataImages', {
    filter: 'img',
    replacement(_content, node) {
      const el = node as unknown as SimpleDomNode;
      const src = el.getAttribute?.('src') ?? '';
      const alt = (el.getAttribute?.('alt') ?? '').replace(/[\r\n]+/g, ' ').trim();
      if (!src) return '';
      if (src.startsWith('data:') && src.length > 2048) {
        return alt ? `![${alt}](embedded-image)` : '';
      }
      return `![${alt}](${src})`;
    }
  });

  // Render simple HTML tables cleanly as Markdown pipe tables.
  td.addRule('pipeTables', {
    filter: 'table',
    replacement(_content, node) {
      const rows = collectElementsByTag(node as unknown as SimpleDomNode, 'TR');
      if (rows.length === 0) return '';
      const matrix: string[][] = [];
      for (const tr of rows) {
        const cells: string[] = [];
        const children = tr.childNodes;
        if (children) {
          for (let i = 0; i < children.length; i++) {
            const child = children[i]!;
            const name = child.nodeName?.toUpperCase();
            if (name === 'TH' || name === 'TD') {
              const raw = (child.textContent ?? '').replace(/\s+/g, ' ').trim();
              cells.push(raw.replaceAll('|', '\\|'));
            }
          }
        }
        if (cells.length > 0) matrix.push(cells);
      }
      if (matrix.length === 0) return '';
      const colCount = Math.max(...matrix.map((r) => r.length));
      if (colCount === 0) return '';
      const padRow = (r: string[]) =>
        `| ${Array.from({ length: colCount }, (_, i) => r[i] ?? '').join(' | ')} |`;
      const header = padRow(matrix[0]!);
      const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
      const body = matrix.slice(1).map(padRow);
      return `\n\n${[header, sep, ...body].join('\n')}\n\n`;
    }
  });

  return td;
}

function getXmlAttr(tagText: string, attrName: string): string | null {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[\\s<])${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = re.exec(tagText);
  if (!match) return null;
  return decodeXmlEntities(match[1] ?? match[2] ?? '');
}

/* ---------- Safe ZIP extraction & path helpers ---------- */

function normalizeZipPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '');
}

function resolveZipPath(baseDir: string, relativeHref: string): string {
  const cleanHref = relativeHref.split('#')[0]?.split('?')[0] ?? '';
  let decoded = cleanHref;
  try {
    decoded = decodeURIComponent(cleanHref);
  } catch {
    decoded = cleanHref;
  }
  const combined = decoded.startsWith('/')
    ? decoded.slice(1)
    : baseDir
      ? `${baseDir.replace(/\/+$/, '')}/${decoded}`
      : decoded;
  const segments = combined.replace(/\\/g, '/').split('/');
  const resolved: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }
  return resolved.join('/');
}

function getZipDir(path: string): string {
  const norm = normalizeZipPath(path);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

interface ZipArchiveIndex {
  entries: Unzipped;
  byExact: Map<string, Uint8Array>;
  byLower: Map<string, { path: string; data: Uint8Array }>;
}

function safeUnzip(bytes: Uint8Array, entryPredicate?: (name: string) => boolean): ZipArchiveIndex {
  let declaredTotal = 0;
  let entryCount = 0;

  const entries = unzipSync(bytes, {
    filter(file) {
      entryCount++;
      if (entryCount > MAX_ZIP_ENTRIES) {
        throw new Error('压缩文档包含过多条目，已中止解析');
      }
      if (file.name.endsWith('/')) {
        return false;
      }
      if (file.originalSize > MAX_ZIP_ENTRY_BYTES) {
        throw new Error('文档内单个文件解压后超过 16 MiB 上限，已中止解析');
      }
      declaredTotal += file.originalSize;
      if (declaredTotal > MAX_ZIP_TOTAL_BYTES) {
        throw new Error('文档解压总体积超过 64 MiB 上限，已中止解析');
      }
      if (file.compression !== 0 && file.compression !== 8) {
        return false;
      }
      if (entryPredicate && !entryPredicate(normalizeZipPath(file.name))) {
        return false;
      }
      return true;
    }
  });

  let actualTotal = 0;
  const byExact = new Map<string, Uint8Array>();
  const byLower = new Map<string, { path: string; data: Uint8Array }>();

  for (const [rawName, data] of Object.entries(entries)) {
    if (data.byteLength > MAX_ZIP_ENTRY_BYTES) {
      throw new Error('文档内单个文件解压后超过 16 MiB 上限，已中止解析');
    }
    actualTotal += data.byteLength;
    if (actualTotal > MAX_ZIP_TOTAL_BYTES) {
      throw new Error('文档解压总体积超过 64 MiB 上限，已中止解析');
    }
    const norm = normalizeZipPath(rawName);
    byExact.set(norm, data);
    const lower = norm.toLowerCase();
    if (!byLower.has(lower)) {
      byLower.set(lower, { path: norm, data });
    }
  }

  return { entries, byExact, byLower };
}

function getZipEntry(archive: ZipArchiveIndex, path: string): Uint8Array | undefined {
  const norm = normalizeZipPath(path);
  return archive.byExact.get(norm) ?? archive.byLower.get(norm.toLowerCase())?.data;
}

function extractCoreXmlMetadata(archive: ZipArchiveIndex): { title: string; author: string } {
  const coreBytes = getZipEntry(archive, 'docProps/core.xml');
  if (!coreBytes) return { title: '', author: '' };
  const xml = decodeTextBuffer(coreBytes);
  const titleMatch = /<(?:dc:)?title\b[^>]*>([\s\S]*?)<\/(?:dc:)?title>/i.exec(xml);
  const creatorMatch = /<(?:dc:)?creator\b[^>]*>([\s\S]*?)<\/(?:dc:)?creator>/i.exec(xml);
  return {
    title: titleMatch?.[1] ? decodeXmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 180) : '',
    author: creatorMatch?.[1] ? decodeXmlEntities(creatorMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 120) : ''
  };
}

/* ---------- 1. DOCX Parser ---------- */

interface MammothLike {
  convertToHtml: (input: { buffer: Buffer }) => Promise<{ value: string }>;
}

async function parseDocx(bytes: Uint8Array, filename: string): Promise<ParsedDocument> {
  // Enforce ZIP bomb guard before passing buffer to mammoth
  const archive = safeUnzip(bytes);
  const coreMeta = extractCoreXmlMetadata(archive);

  const mammothMod = await import('mammoth');
  const mammoth: MammothLike =
    (mammothMod as unknown as { default?: MammothLike }).default ??
    (mammothMod as unknown as MammothLike);

  const converted = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) });
  const contentHtml = sanitizeDocumentHtml(converted.value ?? '').trim();
  const td = makeTurndown();
  const contentMd = td.turndown(contentHtml).trim();
  const plainText = markdownToPlainText(contentMd) || htmlToPlainText(contentHtml);
  const headingTitle = extractFirstHeadingFromHtml(contentHtml);
  const title = headingTitle || coreMeta.title || getFilenameStem(filename);

  return {
    sourceKind: 'docx',
    title,
    author: coreMeta.author,
    excerpt: buildExcerpt(plainText),
    pageCount: 1,
    contentHtml,
    contentMd,
    plainText,
    formatLabel: 'DOCX'
  };
}

/* ---------- 2. EPUB Parser ---------- */

function inlineEpubImages(
  bodyHtml: string,
  chapterDir: string,
  archive: ZipArchiveIndex,
  manifestMimeByPath: ReadonlyMap<string, string>
): string {
  const replaceImageAttr = (tag: string, attrName: string): string => {
    const re = new RegExp(`(\\b${attrName}\\s*=\\s*)(["'])([^"']+)\\2`, 'i');
    return tag.replace(re, (full, prefix: string, quote: string, rawSrc: string) => {
      const trimmed = rawSrc.trim();
      if (
        !trimmed ||
        trimmed.startsWith('data:') ||
        trimmed.startsWith('http://') ||
        trimmed.startsWith('https://') ||
        trimmed.startsWith('mailto:')
      ) {
        return full;
      }
      const resolved = resolveZipPath(chapterDir, trimmed);
      const imgBytes = getZipEntry(archive, resolved);
      if (!imgBytes || imgBytes.byteLength === 0 || imgBytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
        return full;
      }
      const mime =
        manifestMimeByPath.get(resolved.toLowerCase()) ??
        classifyFile(resolved).mime;
      if (!mime.startsWith('image/')) {
        return full;
      }
      const b64 = Buffer.from(imgBytes).toString('base64');
      return `${prefix}${quote}data:${mime};base64,${b64}${quote}`;
    });
  };

  return bodyHtml
    .replace(/<img\b[^>]*>/gi, (tag) => replaceImageAttr(tag, 'src'))
    .replace(/<image\b[^>]*>/gi, (tag) =>
      replaceImageAttr(replaceImageAttr(tag, 'xlink:href'), 'href')
    );
}

function parseEpub(bytes: Uint8Array, filename: string): ParsedDocument {
  const archive = safeUnzip(bytes);

  // Locate OPF via META-INF/container.xml (with fallback search for *.opf)
  let opfPath = '';
  const containerBytes = getZipEntry(archive, 'META-INF/container.xml');
  if (containerBytes) {
    const containerXml = decodeTextBuffer(containerBytes);
    const rootfileMatch = /<rootfile\b[^>]*>/i.exec(containerXml);
    if (rootfileMatch) {
      opfPath = getXmlAttr(rootfileMatch[0], 'full-path') ?? '';
    }
  }
  if (!opfPath) {
    for (const key of archive.byExact.keys()) {
      if (key.toLowerCase().endsWith('.opf')) {
        opfPath = key;
        break;
      }
    }
  }
  const opfBytes = opfPath ? getZipEntry(archive, opfPath) : undefined;
  if (!opfBytes) {
    throw new Error('无效的 EPUB 文件：未找到 OPF 清单');
  }

  const opfXml = decodeTextBuffer(opfBytes);
  const opfDir = getZipDir(opfPath);

  const titleMatch = /<(?:dc:)?title\b[^>]*>([\s\S]*?)<\/(?:dc:)?title>/i.exec(opfXml);
  const bookTitle =
    (titleMatch?.[1] ? decodeXmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '') ||
    getFilenameStem(filename);

  const creators: string[] = [];
  const creatorRe = /<(?:dc:)?creator\b[^>]*>([\s\S]*?)<\/(?:dc:)?creator>/gi;
  let creatorMatch: RegExpExecArray | null;
  while ((creatorMatch = creatorRe.exec(opfXml)) !== null) {
    const val = decodeXmlEntities(creatorMatch[1] ?? '').replace(/\s+/g, ' ').trim();
    if (val && !creators.includes(val)) {
      creators.push(val);
    }
  }
  const author = creators.join(', ').slice(0, 120);

  // Parse <manifest>
  const manifestById = new Map<string, { href: string; mediaType: string; resolvedPath: string }>();
  const manifestMimeByPath = new Map<string, string>();
  const manifestBlock = /<manifest\b[^>]*>([\s\S]*?)<\/manifest>/i.exec(opfXml)?.[1] ?? opfXml;
  const itemRe = /<item\b[^>]*>/gi;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRe.exec(manifestBlock)) !== null) {
    const tag = itemMatch[0];
    const id = getXmlAttr(tag, 'id');
    const href = getXmlAttr(tag, 'href');
    const mediaType = (getXmlAttr(tag, 'media-type') ?? '').toLowerCase();
    if (id && href) {
      const resolvedPath = resolveZipPath(opfDir, href);
      manifestById.set(id, { href, mediaType, resolvedPath });
      if (mediaType) {
        manifestMimeByPath.set(resolvedPath.toLowerCase(), mediaType);
      }
    }
  }

  // Parse <spine>
  const spineIds: string[] = [];
  const spineBlock = /<spine\b[^>]*>([\s\S]*?)<\/spine>/i.exec(opfXml)?.[1] ?? '';
  const itemrefRe = /<itemref\b[^>]*>/gi;
  let refMatch: RegExpExecArray | null;
  while ((refMatch = itemrefRe.exec(spineBlock)) !== null) {
    const idref = getXmlAttr(refMatch[0], 'idref');
    if (idref) spineIds.push(idref);
  }

  const chapterSections: string[] = [];
  let chapterIdx = 0;

  for (const idref of spineIds) {
    const manifestItem = manifestById.get(idref);
    if (!manifestItem) continue;
    const isHtmlLike =
      !manifestItem.mediaType ||
      manifestItem.mediaType.includes('html') ||
      manifestItem.mediaType.includes('xml') ||
      /\.(?:xhtml|html|htm)$/i.test(manifestItem.resolvedPath);
    if (!isHtmlLike) continue;

    const chapterBytes = getZipEntry(archive, manifestItem.resolvedPath);
    if (!chapterBytes) continue;

    const rawChapter = decodeTextBuffer(chapterBytes);
    const chapterTitleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(rawChapter);
    const docTitle = chapterTitleMatch?.[1]
      ? decodeXmlEntities(chapterTitleMatch[1]).replace(/\s+/g, ' ').trim()
      : '';

    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(rawChapter);
    let bodyInner = bodyMatch?.[1]
      ? bodyMatch[1]
      : rawChapter
          .replace(/<\?xml[\s\S]*?\?>/gi, '')
          .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
          .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
          .replace(/<\/?html\b[^>]*>/gi, '');

    bodyInner = sanitizeDocumentHtml(bodyInner);
    bodyInner = inlineEpubImages(
      bodyInner,
      getZipDir(manifestItem.resolvedPath),
      archive,
      manifestMimeByPath
    ).trim();

    if (!bodyInner) continue;
    chapterIdx++;

    const hasHeading = /<h[1-3]\b[^>]*>/i.test(bodyInner);
    const headingLine = hasHeading
      ? ''
      : `<h2>${escapeHtml(docTitle || `第 ${chapterIdx} 章`)}</h2>\n`;
    chapterSections.push(`<section class="cure-doc-chapter">\n${headingLine}${bodyInner}\n</section>`);
  }

  const contentHtml = chapterSections.join('\n');
  const td = makeTurndown();
  const contentMd = td.turndown(contentHtml).trim();
  const plainText = markdownToPlainText(contentMd) || htmlToPlainText(contentHtml);

  return {
    sourceKind: 'epub',
    title: bookTitle.slice(0, 180),
    author,
    excerpt: buildExcerpt(plainText),
    pageCount: chapterSections.length,
    contentHtml,
    contentMd,
    plainText,
    formatLabel: 'EPUB'
  };
}

/* ---------- 3. PPTX Parser ---------- */

function extractPresentationParagraphs(xml: string, stripSlideNumField = false): string[] {
  const cleanedXml = stripSlideNumField
    ? xml.replace(/<a:fld\b[^>]*type=["']slidenum["'][^>]*>[\s\S]*?<\/a:fld>/gi, '')
    : xml;

  const paragraphs: string[] = [];
  const pRe = /<a:p\b[^>]*\/>|<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRe.exec(cleanedXml)) !== null) {
    const inner = pMatch[1];
    if (inner === undefined) continue;
    const tokenRe = /<a:t\b[^>]*\/>|<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>|<a:tab\b[^>]*\/>/gi;
    const parts: string[] = [];
    let tok: RegExpExecArray | null;
    while ((tok = tokenRe.exec(inner)) !== null) {
      if (tok[1] !== undefined) {
        parts.push(decodeXmlEntities(tok[1]));
      } else if (tok[0].toLowerCase().startsWith('<a:t')) {
        // Self-closing empty <a:t/> -> emit nothing
      } else if (tok[0].toLowerCase().startsWith('<a:br')) {
        parts.push('\n');
      } else {
        parts.push('\t');
      }
    }
    const text = parts.join('').trim();
    if (text) {
      paragraphs.push(text);
    }
  }
  return paragraphs;
}

function findSlideNotesPath(archive: ZipArchiveIndex, slideNum: number): string | null {
  const relsPath = `ppt/slides/_rels/slide${slideNum}.xml.rels`;
  const relsBytes = getZipEntry(archive, relsPath);
  if (relsBytes) {
    const relsXml = decodeTextBuffer(relsBytes);
    const relRe = /<Relationship\b[^>]*>/gi;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(relsXml)) !== null) {
      const type = getXmlAttr(relMatch[0], 'Type') ?? '';
      const target = getXmlAttr(relMatch[0], 'Target') ?? '';
      if (type.toLowerCase().includes('notesslide') && target) {
        const resolved = resolveZipPath('ppt/slides', target);
        if (getZipEntry(archive, resolved)) {
          return resolved;
        }
      }
    }
  }
  const direct = `ppt/notesSlides/notesSlide${slideNum}.xml`;
  return getZipEntry(archive, direct) ? direct : null;
}

function parsePptx(bytes: Uint8Array, filename: string): ParsedDocument {
  const archive = safeUnzip(bytes);
  const coreMeta = extractCoreXmlMetadata(archive);

  const slideMap = new Map<string, { num: number; path: string; data: Uint8Array }>();
  for (const [p, data] of archive.byExact.entries()) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(p);
    if (m?.[1]) {
      slideMap.set(p.toLowerCase(), { num: Number.parseInt(m[1], 10), path: p, data });
    }
  }

  // Honor true slide deck order from ppt/presentation.xml + ppt/_rels/presentation.xml.rels
  const orderedPaths: string[] = [];
  const presBytes = getZipEntry(archive, 'ppt/presentation.xml');
  const presRelsBytes = getZipEntry(archive, 'ppt/_rels/presentation.xml.rels');
  if (presBytes && presRelsBytes) {
    const relTargets = new Map<string, string>();
    const relsXml = decodeTextBuffer(presRelsBytes);
    const relRe = /<Relationship\b[^>]*>/gi;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(relsXml)) !== null) {
      const id = getXmlAttr(relMatch[0], 'Id');
      const target = getXmlAttr(relMatch[0], 'Target');
      if (id && target) {
        relTargets.set(id, resolveZipPath('ppt', target).toLowerCase());
      }
    }
    const presXml = decodeTextBuffer(presBytes);
    const sldIdRe = /<p:sldId\b[^>]*>/gi;
    let sldMatch: RegExpExecArray | null;
    while ((sldMatch = sldIdRe.exec(presXml)) !== null) {
      const rId = getXmlAttr(sldMatch[0], 'r:id') ?? getXmlAttr(sldMatch[0], 'id');
      const resolved = rId ? relTargets.get(rId) : undefined;
      if (resolved && slideMap.has(resolved) && !orderedPaths.includes(resolved)) {
        orderedPaths.push(resolved);
      }
    }
  }

  const slideEntries: Array<{ num: number; path: string; data: Uint8Array }> = [];
  const seen = new Set<string>();
  for (const key of orderedPaths) {
    const entry = slideMap.get(key);
    if (entry) {
      slideEntries.push(entry);
      seen.add(key);
    }
  }
  const remaining = [...slideMap.entries()]
    .filter(([k]) => !seen.has(k))
    .map(([, v]) => v)
    .sort((a, b) => a.num - b.num);
  slideEntries.push(...remaining);

  const htmlSections: string[] = [];
  const mdSections: string[] = [];
  const plainSections: string[] = [];
  let firstSlideHeading = '';

  slideEntries.forEach((slide, idx) => {
    const displayNum = idx + 1;
    const slideXml = decodeTextBuffer(slide.data);
    const paragraphs = extractPresentationParagraphs(slideXml);
    if (idx === 0 && paragraphs[0]) {
      firstSlideHeading = paragraphs[0].split('\n')[0]?.trim().slice(0, 120) ?? '';
    }

    const notesPath = findSlideNotesPath(archive, slide.num);
    let notesText = '';
    if (notesPath) {
      const notesBytes = getZipEntry(archive, notesPath);
      if (notesBytes) {
        const notesParas = extractPresentationParagraphs(decodeTextBuffer(notesBytes), true);
        notesText = notesParas.join('\n').trim();
      }
    }

    const bodyHtml = paragraphs
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
      .join('\n');
    const notesHtml = notesText
      ? `\n<blockquote>备注：${escapeHtml(notesText).replace(/\n/g, '<br>')}</blockquote>`
      : '';
    htmlSections.push(
      `<section class="cure-doc-slide">\n<h2>第 ${displayNum} 页</h2>${bodyHtml ? `\n${bodyHtml}` : ''}${notesHtml}\n</section>`
    );

    const mdLines = [`## 第 ${displayNum} 页`];
    if (paragraphs.length > 0) {
      mdLines.push(paragraphs.join('\n\n'));
    }
    if (notesText) {
      const quoted = notesText
        .split('\n')
        .map((line, lineIdx) => (lineIdx === 0 ? `> 备注：${line}` : `> ${line}`))
        .join('\n');
      mdLines.push(quoted);
    }
    mdSections.push(mdLines.join('\n\n'));

    const plainLines = [`第 ${displayNum} 页`, ...paragraphs];
    if (notesText) plainLines.push(`备注：${notesText}`);
    plainSections.push(plainLines.join('\n'));
  });

  const contentHtml = htmlSections.join('\n');
  const contentMd = mdSections.join('\n\n');
  const plainText = plainSections.join('\n\n').trim();
  const title = coreMeta.title || firstSlideHeading || getFilenameStem(filename);

  return {
    sourceKind: 'slides',
    title,
    author: coreMeta.author,
    excerpt: buildExcerpt(plainText),
    pageCount: slideEntries.length,
    contentHtml,
    contentMd,
    plainText,
    formatLabel: 'PPTX'
  };
}

/* ---------- 4. XLSX Parser & Shared Table Renderer ---------- */

function colLettersToIndex(letters: string): number {
  const upper = letters.toUpperCase();
  let idx = 0;
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) continue;
    idx = idx * 26 + (code - 64);
  }
  return Math.max(0, idx - 1);
}

function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*\/>|<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  let match: RegExpExecArray | null;
  while ((match = siRe.exec(xml)) !== null) {
    const inner = match[1];
    if (inner === undefined) {
      strings.push('');
      continue;
    }
    const withoutPhonetic = inner.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, '');
    const tRe = /<t\b[^>]*\/>|<t\b[^>]*>([\s\S]*?)<\/t>/gi;
    const chunks: string[] = [];
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(withoutPhonetic)) !== null) {
      if (tMatch[1] !== undefined) {
        chunks.push(decodeXmlEntities(tMatch[1]));
      }
    }
    strings.push(chunks.join(''));
  }
  return strings;
}

function buildTruncationNote(truncatedRows: boolean, truncatedCols: boolean): string {
  if (truncatedRows && truncatedCols) {
    return `仅展示前 ${MAX_SHEET_ROWS} 行、前 ${MAX_SHEET_COLS} 列`;
  }
  if (truncatedRows) {
    return `仅展示前 ${MAX_SHEET_ROWS} 行`;
  }
  if (truncatedCols) {
    return `仅展示前 ${MAX_SHEET_COLS} 列`;
  }
  return '';
}

function renderTableOutputs(
  sheetName: string | null,
  rows: string[][],
  truncatedRows: boolean,
  truncatedCols: boolean
): { html: string; md: string; plain: string } {
  const colCount = rows.reduce((max, r) => Math.max(max, r.length), 0);
  const normalizedRows = rows.map((r) =>
    Array.from({ length: colCount }, (_, i) => r[i] ?? '')
  );
  const note = buildTruncationNote(truncatedRows, truncatedCols);

  const headingHtml = sheetName ? `<h2>${escapeHtml(sheetName)}</h2>\n` : '';
  const headingMd = sheetName ? `## ${sheetName}\n\n` : '';

  if (normalizedRows.length === 0 || colCount === 0) {
    const emptyHtml = `<section class="cure-doc-sheet">\n${headingHtml}<p>（空白工作表）</p>\n</section>`;
    const emptyMd = `${headingMd}（空白工作表）`;
    const emptyPlain = sheetName ? `${sheetName}\n（空白工作表）` : '';
    return { html: emptyHtml, md: emptyMd, plain: emptyPlain };
  }

  const [headerRow, ...bodyRows] = normalizedRows;
  const theadHtml = `<thead><tr>${headerRow!.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead>`;
  const tbodyHtml =
    bodyRows.length > 0
      ? `<tbody>${bodyRows
          .map((row) => `<tr>${row.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`)
          .join('')}</tbody>`
      : '';
  const noteHtml = note ? `\n<p class="cure-doc-note">${escapeHtml(note)}</p>` : '';
  const html = `<section class="cure-doc-sheet">\n${headingHtml}<table>${theadHtml}${tbodyHtml}</table>${noteHtml}\n</section>`;

  const escapeMdCell = (cell: string) =>
    cell.replace(/\r?\n/g, ' ').replaceAll('|', '\\|').trim();
  const mdHeader = `| ${headerRow!.map(escapeMdCell).join(' | ')} |`;
  const mdSep = `| ${headerRow!.map(() => '---').join(' | ')} |`;
  const mdBody = bodyRows.map((row) => `| ${row.map(escapeMdCell).join(' | ')} |`);
  const mdNote = note ? `\n\n*${note}*` : '';
  const md = `${headingMd}${[mdHeader, mdSep, ...mdBody].join('\n')}${mdNote}`;

  const plainLines = normalizedRows.map((row) => row.join('\t').trimEnd());
  if (sheetName) plainLines.unshift(sheetName);
  if (note) plainLines.push(note);
  const plain = plainLines.join('\n');

  return { html, md, plain };
}

function parseWorksheetXml(
  xml: string,
  sharedStrings: readonly string[]
): { rows: string[][]; truncatedRows: boolean; truncatedCols: boolean } {
  const rows: string[][] = [];
  let truncatedRows = false;
  let truncatedCols = false;

  const rowRe = /<row\b[^>]*\/>|<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowBody = rowMatch[1];
    if (rowBody === undefined) continue;
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    const rowValues = new Map<number, string>();
    let seqCol = 0;
    let maxColInRow = -1;
    let cellMatch: RegExpExecArray | null;

    while ((cellMatch = cellRe.exec(rowBody)) !== null) {
      const attrPart = `<c ${cellMatch[1] ?? ''}>`;
      const inner = cellMatch[2] ?? '';
      const ref = getXmlAttr(attrPart, 'r');
      const colMatch = ref ? /^([A-Za-z]+)/.exec(ref) : null;
      const colIdx = colMatch?.[1] ? colLettersToIndex(colMatch[1]) : seqCol;
      seqCol = colIdx + 1;

      if (colIdx >= MAX_SHEET_COLS) {
        truncatedCols = true;
        continue;
      }

      const cellType = getXmlAttr(attrPart, 't') ?? '';
      let value = '';
      if (cellType === 's') {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner);
        const sIdx = vMatch?.[1] ? Number.parseInt(vMatch[1].trim(), 10) : Number.NaN;
        if (Number.isFinite(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length) {
          value = sharedStrings[sIdx]!;
        }
      } else if (cellType === 'inlineStr') {
        const withoutPhonetic = inner.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, '');
        const tRe = /<t\b[^>]*\/>|<t\b[^>]*>([\s\S]*?)<\/t>/gi;
        const parts: string[] = [];
        let tMatch: RegExpExecArray | null;
        while ((tMatch = tRe.exec(withoutPhonetic)) !== null) {
          if (tMatch[1] !== undefined) {
            parts.push(decodeXmlEntities(tMatch[1]));
          }
        }
        value = parts.join('');
      } else if (cellType === 'b') {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner);
        value = vMatch?.[1]?.trim() === '1' ? 'TRUE' : 'FALSE';
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(inner);
        if (vMatch?.[1] !== undefined) {
          value = decodeXmlEntities(vMatch[1]);
        }
      }

      if (value !== '') {
        rowValues.set(colIdx, value);
        if (colIdx > maxColInRow) maxColInRow = colIdx;
      }
    }

    if (maxColInRow < 0) continue;
    if (rows.length >= MAX_SHEET_ROWS) {
      truncatedRows = true;
      continue;
    }

    const denseRow = Array.from({ length: maxColInRow + 1 }, (_, i) => rowValues.get(i) ?? '');
    rows.push(denseRow);
  }

  return { rows, truncatedRows, truncatedCols };
}

function resolveWorkbookSheets(archive: ZipArchiveIndex): Array<{ name: string; path: string }> {
  const sheets: Array<{ name: string; path: string }> = [];
  const wbBytes = getZipEntry(archive, 'xl/workbook.xml');
  if (wbBytes) {
    const relsMap = new Map<string, string>();
    const relsBytes = getZipEntry(archive, 'xl/_rels/workbook.xml.rels');
    if (relsBytes) {
      const relsXml = decodeTextBuffer(relsBytes);
      const relRe = /<Relationship\b[^>]*>/gi;
      let relMatch: RegExpExecArray | null;
      while ((relMatch = relRe.exec(relsXml)) !== null) {
        const id = getXmlAttr(relMatch[0], 'Id');
        const target = getXmlAttr(relMatch[0], 'Target');
        if (id && target) {
          relsMap.set(id, resolveZipPath('xl', target));
        }
      }
    }

    const wbXml = decodeTextBuffer(wbBytes);
    const sheetRe = /<sheet\b[^>]*>/gi;
    let sheetMatch: RegExpExecArray | null;
    let fallbackIdx = 0;
    while ((sheetMatch = sheetRe.exec(wbXml)) !== null) {
      fallbackIdx++;
      const tag = sheetMatch[0];
      const name = getXmlAttr(tag, 'name') || `工作表 ${fallbackIdx}`;
      const rId = getXmlAttr(tag, 'r:id') ?? getXmlAttr(tag, 'id');
      const path = (rId ? relsMap.get(rId) : undefined) ?? `xl/worksheets/sheet${fallbackIdx}.xml`;
      if (getZipEntry(archive, path)) {
        sheets.push({ name, path });
      }
    }
  }

  if (sheets.length > 0) {
    return sheets;
  }

  const discovered: Array<{ num: number; path: string }> = [];
  for (const path of archive.byExact.keys()) {
    const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(path);
    if (m?.[1]) {
      discovered.push({ num: Number.parseInt(m[1], 10), path });
    }
  }
  discovered.sort((a, b) => a.num - b.num);
  return discovered.map((s) => ({ name: `工作表 ${s.num}`, path: s.path }));
}

function parseXlsx(bytes: Uint8Array, filename: string): ParsedDocument {
  const archive = safeUnzip(bytes);
  const coreMeta = extractCoreXmlMetadata(archive);

  const ssBytes = getZipEntry(archive, 'xl/sharedStrings.xml');
  const sharedStrings = ssBytes ? parseSharedStringsXml(decodeTextBuffer(ssBytes)) : [];

  const sheetSpecs = resolveWorkbookSheets(archive);
  const htmlParts: string[] = [];
  const mdParts: string[] = [];
  const plainParts: string[] = [];

  for (const spec of sheetSpecs) {
    const sheetBytes = getZipEntry(archive, spec.path);
    if (!sheetBytes) continue;
    const { rows, truncatedRows, truncatedCols } = parseWorksheetXml(
      decodeTextBuffer(sheetBytes),
      sharedStrings
    );
    const rendered = renderTableOutputs(spec.name, rows, truncatedRows, truncatedCols);
    htmlParts.push(rendered.html);
    mdParts.push(rendered.md);
    plainParts.push(rendered.plain);
  }

  const contentHtml = htmlParts.join('\n');
  const contentMd = mdParts.join('\n\n');
  const plainText = plainParts.join('\n\n').trim();
  const title = coreMeta.title || getFilenameStem(filename);

  return {
    sourceKind: 'spreadsheet',
    title,
    author: coreMeta.author,
    excerpt: buildExcerpt(plainText),
    pageCount: sheetSpecs.length,
    contentHtml,
    contentMd,
    plainText,
    formatLabel: 'XLSX'
  };
}

/* ---------- 5. CSV / TSV Parser ---------- */

function detectDelimiter(text: string, ext: string): string {
  if (ext === 'tsv') return '\t';
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  let inQuotes = false;
  let hasComma = false;
  let hasTab = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ',') hasComma = true;
      else if (ch === '\t') hasTab = true;
    }
  }
  if (!hasComma && hasTab) return '\t';
  return ',';
}

function parseDelimitedText(
  text: string,
  delimiter: string
): { rows: string[][]; truncatedRows: boolean; truncatedCols: boolean } {
  const rows: string[][] = [];
  let truncatedRows = false;
  let truncatedCols = false;

  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let colIdx = 0;

  const pushField = () => {
    if (colIdx < MAX_SHEET_COLS) {
      row.push(field);
    } else {
      truncatedCols = true;
    }
    colIdx++;
    field = '';
  };

  const pushRow = () => {
    const isCompletelyEmpty = row.length === 1 && row[0] === '';
    if (!isCompletelyEmpty && row.length > 0) {
      if (rows.length < MAX_SHEET_ROWS) {
        rows.push(row);
      } else {
        truncatedRows = true;
      }
    }
    row = [];
    colIdx = 0;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      pushField();
    } else if (ch === '\r') {
      pushField();
      pushRow();
      if (text[i + 1] === '\n') i++;
    } else if (ch === '\n') {
      pushField();
      pushRow();
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    pushField();
    pushRow();
  }

  return { rows, truncatedRows, truncatedCols };
}

function parseDelimitedDocument(bytes: Uint8Array, filename: string, ext: string): ParsedDocument {
  const text = decodeTextBuffer(bytes);
  const delimiter = detectDelimiter(text, ext);
  const { rows, truncatedRows, truncatedCols } = parseDelimitedText(text, delimiter);
  const rendered = renderTableOutputs(null, rows, truncatedRows, truncatedCols);

  return {
    sourceKind: 'spreadsheet',
    title: getFilenameStem(filename),
    author: '',
    excerpt: buildExcerpt(rendered.plain),
    pageCount: 1,
    contentHtml: rendered.html,
    contentMd: rendered.md,
    plainText: rendered.plain.trim(),
    formatLabel: ext === 'tsv' ? 'TSV' : 'CSV'
  };
}

/* ---------- 6. HTML Parser ---------- */

function parseHtmlDocument(bytes: Uint8Array, filename: string): ParsedDocument {
  const html = decodeTextBuffer(bytes);
  const article = extractArticleFromHtml(html, 'https://local.document/');
  const contentHtml = sanitizeDocumentHtml(article.contentHtml).trim();
  const contentMd = article.contentMd.trim();
  const plainText = markdownToPlainText(contentMd) || htmlToPlainText(contentHtml);
  const stem = getFilenameStem(filename);
  const title =
    article.title && article.title !== '未命名网页' ? article.title : stem;

  return {
    sourceKind: 'html',
    title,
    author: article.author,
    excerpt: article.excerpt || buildExcerpt(plainText),
    pageCount: 1,
    contentHtml,
    contentMd,
    plainText,
    formatLabel: 'HTML'
  };
}

/* ---------- 7. Pure-TS RTF Parser ---------- */

const RTF_SKIP_DESTINATIONS: ReadonlySet<string> = new Set([
  'fonttbl',
  'colortbl',
  'stylesheet',
  'info',
  'pict',
  'object',
  'header',
  'headerl',
  'headerr',
  'headerf',
  'footer',
  'footerl',
  'footerr',
  'footerf',
  'listtable',
  'listoverridetable',
  'revtbl',
  'rsidtbl',
  'pgdsctbl',
  'themedata',
  'colorschememapping',
  'datastore',
  'latentstyles',
  'xmlnstbl',
  'fldinst',
  'mmathpr'
]);

function decodeRtfHexBytes(
  bytes: number[],
  preferGb18030: boolean,
  explicitWesternCpg: boolean
): string {
  if (bytes.length === 0) return '';
  let out = '';
  const gbDecoder = new TextDecoder('gb18030', { fatal: false });
  const winDecoder = new TextDecoder('windows-1252', { fatal: false });

  if (explicitWesternCpg && !preferGb18030) {
    return winDecoder.decode(new Uint8Array(bytes));
  }

  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i]!;
    const next = i + 1 < bytes.length ? bytes[i + 1]! : -1;
    const isConsecutiveHighPair = b >= 0x80 && next >= 0x80;
    const isGbLeadTrail =
      preferGb18030 && b >= 0x81 && b <= 0xfe && next >= 0x40 && next <= 0xfe && next !== 0x7f;

    if (isConsecutiveHighPair || isGbLeadTrail) {
      // Collect contiguous double-byte pairs for accurate GB18030 decoding
      const start = i;
      while (i + 1 < bytes.length) {
        const cur = bytes[i]!;
        const nxt = bytes[i + 1]!;
        const pairMatch =
          (cur >= 0x80 && nxt >= 0x80) ||
          (preferGb18030 && cur >= 0x81 && cur <= 0xfe && nxt >= 0x40 && nxt <= 0xfe && nxt !== 0x7f);
        if (!pairMatch) break;
        i += 2;
      }
      out += gbDecoder.decode(new Uint8Array(bytes.slice(start, i)));
    } else {
      out += winDecoder.decode(new Uint8Array([b]));
      i++;
    }
  }
  return out;
}

function parseRtfText(rawRtf: string): string {
  const stack: Array<{ uc: number; skip: boolean }> = [{ uc: 1, skip: false }];
  let out = '';
  let pendingHex: number[] = [];
  let skipChars = 0;
  let justOpenedGroup = false;
  let preferGb18030 = false;
  let explicitWesternCpg = false;

  const top = () => stack[stack.length - 1]!;
  const flushHex = () => {
    if (pendingHex.length === 0) return;
    if (!top().skip) {
      out += decodeRtfHexBytes(pendingHex, preferGb18030, explicitWesternCpg);
    }
    pendingHex = [];
  };

  let i = 0;
  const len = rawRtf.length;

  while (i < len) {
    const ch = rawRtf[i]!;

    if (ch === '{') {
      flushHex();
      const parent = top();
      stack.push({ uc: parent.uc, skip: parent.skip });
      justOpenedGroup = true;
      i++;
      continue;
    }

    if (ch === '}') {
      flushHex();
      if (stack.length > 1) {
        stack.pop();
      }
      justOpenedGroup = false;
      i++;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    if (ch === '\\') {
      i++;
      if (i >= len) break;
      const next = rawRtf[i]!;

      // Hex escape \'hh
      if (next === "'") {
        const hex = rawRtf.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          i += 3;
          justOpenedGroup = false;
          if (skipChars > 0) {
            skipChars--;
          } else if (!top().skip) {
            pendingHex.push(Number.parseInt(hex, 16));
          }
          continue;
        }
        i++;
        continue;
      }

      // Any non-hex token flushes accumulated hex bytes first
      flushHex();

      // Ignorable destination \*
      if (next === '*') {
        if (justOpenedGroup) {
          top().skip = true;
        }
        justOpenedGroup = false;
        i++;
        continue;
      }

      // Escaped literal characters or control symbols
      if (!/[a-zA-Z]/.test(next)) {
        justOpenedGroup = false;
        i++;
        if (next === '\r') {
          if (rawRtf[i] === '\n') i++;
          if (!top().skip) out += '\n';
          continue;
        }
        if (next === '\n') {
          if (!top().skip) out += '\n';
          continue;
        }
        if (skipChars > 0) {
          skipChars--;
          continue;
        }
        if (!top().skip) {
          if (next === '\\' || next === '{' || next === '}') {
            out += next;
          } else if (next === '~') {
            out += '\u00A0';
          } else if (next === '_') {
            out += '-';
          }
        }
        continue;
      }

      // Control word: [a-zA-Z]+ optionally followed by -?\d+ and optional single space delimiter
      const wordStart = i;
      while (i < len && /[a-zA-Z]/.test(rawRtf[i]!)) {
        i++;
      }
      const word = rawRtf.slice(wordStart, i).toLowerCase();

      let param: number | null = null;
      const paramStart = i;
      if (i < len && (rawRtf[i] === '-' || /[0-9]/.test(rawRtf[i]!))) {
        if (rawRtf[i] === '-') i++;
        while (i < len && /[0-9]/.test(rawRtf[i]!)) {
          i++;
        }
        const rawParam = rawRtf.slice(paramStart, i);
        if (/^-?\d+$/.test(rawParam)) {
          param = Number.parseInt(rawParam, 10);
        }
      }

      // Consume optional single space delimiter after control word
      if (i < len && rawRtf[i] === ' ') {
        i++;
      }

      const wasGroupStart = justOpenedGroup;
      justOpenedGroup = false;

      if (word === 'ansicpg' && param !== null) {
        if (param === 936 || param === 54936) {
          preferGb18030 = true;
          explicitWesternCpg = false;
        } else if (param > 0) {
          preferGb18030 = false;
          explicitWesternCpg = true;
        }
        continue;
      }
      if (word === 'bin' && param !== null && param > 0) {
        i += param;
        continue;
      }
      if (wasGroupStart && RTF_SKIP_DESTINATIONS.has(word)) {
        top().skip = true;
        continue;
      }
      if (top().skip) {
        continue;
      }

      if (word === 'uc' && param !== null) {
        top().uc = Math.max(0, param);
      } else if (word === 'u' && param !== null) {
        const codeUnit = param < 0 ? param + 65536 : param;
        if (codeUnit >= 0 && codeUnit <= 0xffff) {
          out += String.fromCharCode(codeUnit);
        }
        skipChars = top().uc;
      } else if (word === 'par' || word === 'line' || word === 'row') {
        out += '\n';
      } else if (word === 'tab' || word === 'cell') {
        out += '\t';
      } else if (word === 'emdash') {
        out += '—';
      } else if (word === 'endash') {
        out += '–';
      } else if (word === 'lquote') {
        out += '‘';
      } else if (word === 'rquote') {
        out += '’';
      } else if (word === 'ldblquote') {
        out += '“';
      } else if (word === 'rdblquote') {
        out += '”';
      } else if (word === 'bullet') {
        out += '•';
      }
      continue;
    }

    // Plain character
    flushHex();
    justOpenedGroup = false;
    i++;
    if (skipChars > 0) {
      skipChars--;
      continue;
    }
    if (!top().skip) {
      out += ch;
    }
  }

  flushHex();
  return out;
}

function parseRtfDocument(bytes: Uint8Array, filename: string): ParsedDocument {
  // RTF control syntax is ASCII; decode safely as latin1 so hex escapes and ASCII stay exact
  const rawRtf = new TextDecoder('latin1').decode(bytes);
  const extracted = parseRtfText(rawRtf);
  const paragraphs = extracted
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const contentHtml = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('\n');
  const contentMd = paragraphs.join('\n\n');
  const plainText = paragraphs.join('\n');

  return {
    sourceKind: 'text',
    title: getFilenameStem(filename),
    author: '',
    excerpt: buildExcerpt(plainText),
    pageCount: 1,
    contentHtml,
    contentMd,
    plainText,
    formatLabel: 'RTF'
  };
}

/* ---------- 8. Markdown Parser ---------- */

function extractFirstAtxHeading(md: string): string {
  let inFence = false;
  for (const rawLine of md.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#{1,6}\s+(.+)$/.exec(rawLine.trim());
    if (m?.[1]) {
      const cleaned = m[1]
        .replace(/#+\s*$/, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[*_`~]/g, '')
        .trim();
      if (cleaned) return cleaned.slice(0, 180);
    }
  }
  return '';
}

function parseMarkdownDocument(bytes: Uint8Array, filename: string): ParsedDocument {
  const text = decodeTextBuffer(bytes);
  const rendered = marked.parse(text, { async: false, gfm: true, breaks: true });
  const rawHtml = typeof rendered === 'string' ? rendered : '';
  const contentHtml = sanitizeDocumentHtml(rawHtml).trim();
  const contentMd = text.trim();
  const plainText = markdownToPlainText(contentMd);
  const title = extractFirstAtxHeading(contentMd) || getFilenameStem(filename);

  return {
    sourceKind: 'markdown',
    title,
    author: '',
    excerpt: buildExcerpt(plainText),
    pageCount: 1,
    contentHtml,
    contentMd,
    plainText,
    formatLabel: 'MD'
  };
}

/* ---------- 9. Plain Text / Subtitles / Logs / Fallback Parser ---------- */

function parsePlainTextDocument(
  bytes: Uint8Array,
  filename: string,
  info: FileClassification
): ParsedDocument {
  const decoded = decodeTextBuffer(bytes);
  const normalized = decoded.replace(/\r\n?/g, '\n');
  const trimmed = normalized.trim();
  const isCodeOrLog = info.ext === 'log' || info.assetType === 'code';

  let contentHtml: string;
  let contentMd: string;

  if (isCodeOrLog) {
    const langAttr = info.language ? ` class="language-${escapeHtml(info.language)}"` : '';
    contentHtml = `<pre><code${langAttr}>${escapeHtml(trimmed)}</code></pre>`;
    const fenceLang = info.language ?? '';
    contentMd = `\`\`\`${fenceLang}\n${trimmed}\n\`\`\``;
  } else {
    const paragraphs = trimmed
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    contentHtml = paragraphs
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
      .join('\n');
    contentMd = trimmed;
  }

  return {
    sourceKind: 'text',
    title: getFilenameStem(filename),
    author: '',
    excerpt: buildExcerpt(trimmed),
    pageCount: 1,
    contentHtml,
    contentMd,
    plainText: trimmed,
    formatLabel: info.formatLabel || 'TXT'
  };
}

/* ---------- Public Entry Point ---------- */

export async function parseDocumentBuffer(params: {
  buffer: Buffer | Uint8Array;
  filename: string;
  mime?: string;
}): Promise<ParsedDocument> {
  const bytes =
    params.buffer instanceof Uint8Array
      ? params.buffer
      : new Uint8Array(params.buffer);
  const info = classifyFile(params.filename, params.mime);

  switch (info.ext) {
    case 'docx':
      return parseDocx(bytes, params.filename);
    case 'epub':
      return parseEpub(bytes, params.filename);
    case 'pptx':
      return parsePptx(bytes, params.filename);
    case 'xlsx':
      return parseXlsx(bytes, params.filename);
    case 'csv':
    case 'tsv':
      return parseDelimitedDocument(bytes, params.filename, info.ext);
    case 'html':
    case 'htm':
    case 'xhtml':
      return parseHtmlDocument(bytes, params.filename);
    case 'rtf':
      return parseRtfDocument(bytes, params.filename);
    case 'md':
    case 'markdown':
    case 'mdx':
      return parseMarkdownDocument(bytes, params.filename);
    default:
      return parsePlainTextDocument(bytes, params.filename, info);
  }
}

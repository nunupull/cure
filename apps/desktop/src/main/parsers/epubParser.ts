/**
 * EPUB 2/3 offline parser + shared OOXML/ZIP bomb-safe extraction & HTML/XML utilities
 * for Cure Reading Hub & asset cards (pure Node, zero Electron imports).
 */

import { unzipSync, type Unzipped } from 'fflate';
import { classifyFile, decodeTextBuffer, markdownToPlainText } from '@cure/core';
import type { ParsedDocument } from '../docParser';

const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024; // 64 MiB
const MAX_ZIP_ENTRY_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_ZIP_ENTRIES = 4096;
export const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function decodeXmlEntities(text: string): string {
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

export function sanitizeDocumentHtml(html: string): string {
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

export function htmlToPlainText(html: string): string {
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

export function getFilenameStem(filename: string): string {
  const base = filename.trim().replace(/^.*[\\/]/, '');
  if (!base) return '未命名文档';
  const lastDot = base.lastIndexOf('.');
  const stem = lastDot > 0 ? base.slice(0, lastDot).trim() : base.trim();
  return stem || '未命名文档';
}

export function buildExcerpt(text: string, maxLen = 240): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function getXmlAttr(tagText: string, attrName: string): string | null {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[\\s<])${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = re.exec(tagText);
  if (!match) return null;
  return decodeXmlEntities(match[1] ?? match[2] ?? '');
}

export function normalizeZipPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function resolveZipPath(baseDir: string, relativeHref: string): string {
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

export function getZipDir(path: string): string {
  const norm = normalizeZipPath(path);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

export interface ZipArchiveIndex {
  entries: Unzipped;
  byExact: Map<string, Uint8Array>;
  byLower: Map<string, { path: string; data: Uint8Array }>;
}

export function safeUnzip(
  bytes: Uint8Array,
  entryPredicate?: (name: string) => boolean
): ZipArchiveIndex {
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
  const byLower = new Map<string, { path: string; data: Uint8Array }>;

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

export function getZipEntry(archive: ZipArchiveIndex, path: string): Uint8Array | undefined {
  const norm = normalizeZipPath(path);
  return archive.byExact.get(norm) ?? archive.byLower.get(norm.toLowerCase())?.data;
}

export function extractCoreXmlMetadata(archive: ZipArchiveIndex): {
  title: string;
  author: string;
} {
  const coreBytes = getZipEntry(archive, 'docProps/core.xml');
  if (!coreBytes) return { title: '', author: '' };
  const xml = decodeTextBuffer(coreBytes);
  const titleMatch = /<(?:dc:)?title\b[^>]*>([\s\S]*?)<\/(?:dc:)?title>/i.exec(xml);
  const creatorMatch = /<(?:dc:)?creator\b[^>]*>([\s\S]*?)<\/(?:dc:)?creator>/i.exec(xml);
  return {
    title: titleMatch?.[1]
      ? decodeXmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 180)
      : '',
    author: creatorMatch?.[1]
      ? decodeXmlEntities(creatorMatch[1]).replace(/\s+/g, ' ').trim().slice(0, 120)
      : ''
  };
}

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
        manifestMimeByPath.get(resolved.toLowerCase()) ?? classifyFile(resolved).mime;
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

export function parseEpub(
  bytes: Uint8Array,
  filename: string,
  htmlToMarkdown: (html: string) => string
): ParsedDocument {
  const archive = safeUnzip(bytes);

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
    chapterSections.push(
      `<section class="cure-doc-chapter">\n${headingLine}${bodyInner}\n</section>`
    );
  }

  const contentHtml = chapterSections.join('\n');
  const contentMd = htmlToMarkdown(contentHtml).trim();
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

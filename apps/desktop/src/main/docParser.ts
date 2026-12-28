/**
 * Multi-format offline document parser entry point for Cure Reading Hub & asset cards.
 * Pure Node (zero Electron imports) delegating format-specific parsing to `./parsers/*`.
 */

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
import {
  buildExcerpt,
  decodeXmlEntities,
  escapeHtml,
  extractCoreXmlMetadata,
  getFilenameStem,
  htmlToPlainText,
  parseEpub,
  safeUnzip,
  sanitizeDocumentHtml
} from './parsers/epubParser';
import { parsePptx } from './parsers/pptxParser';
import { parseRtfDocument } from './parsers/rtfParser';
import { parseDelimitedDocument, parseXlsx } from './parsers/xlsxCsvParser';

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

function collectElementsByTag(
  root: SimpleDomNode,
  tagUpper: string,
  out: SimpleDomNode[] = []
): SimpleDomNode[] {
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

function htmlToMarkdownWithTurndown(html: string): string {
  return makeTurndown().turndown(html);
}

interface MammothLike {
  convertToHtml: (input: { buffer: Buffer }) => Promise<{ value: string }>;
}

async function parseDocx(bytes: Uint8Array, filename: string): Promise<ParsedDocument> {
  const archive = safeUnzip(bytes);
  const coreMeta = extractCoreXmlMetadata(archive);

  const mammothMod = await import('mammoth');
  const mammoth: MammothLike =
    (mammothMod as unknown as { default?: MammothLike }).default ??
    (mammothMod as unknown as MammothLike);

  const converted = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) });
  const contentHtml = sanitizeDocumentHtml(converted.value ?? '').trim();
  const contentMd = htmlToMarkdownWithTurndown(contentHtml).trim();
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

function parseHtmlDocument(bytes: Uint8Array, filename: string): ParsedDocument {
  const html = decodeTextBuffer(bytes);
  const article = extractArticleFromHtml(html, 'https://local.document/');
  const contentHtml = sanitizeDocumentHtml(article.contentHtml).trim();
  const contentMd = article.contentMd.trim();
  const plainText = markdownToPlainText(contentMd) || htmlToPlainText(contentHtml);
  const stem = getFilenameStem(filename);
  const title = article.title && article.title !== '未命名网页' ? article.title : stem;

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

export async function parseDocumentBuffer(params: {
  buffer: Buffer | Uint8Array;
  filename: string;
  mime?: string;
}): Promise<ParsedDocument> {
  const bytes =
    params.buffer instanceof Uint8Array ? params.buffer : new Uint8Array(params.buffer);
  const info = classifyFile(params.filename, params.mime);

  switch (info.ext) {
    case 'docx':
      return parseDocx(bytes, params.filename);
    case 'epub':
      return parseEpub(bytes, params.filename, htmlToMarkdownWithTurndown);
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

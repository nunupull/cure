import { marked } from 'marked';
import TurndownService from 'turndown';
import { renderMathWithFallback } from './katexRenderer';
import {
  escapeHtmlAttr,
  renderWikiLinkSpanHtml,
  resolveInitialDisplayImageSrc,
  sanitizeEditorImageSrc
} from './wikiLinkUtils';

marked.setOptions({ gfm: true, breaks: true });

export type CalloutKind = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION';

export const CALLOUT_LABELS: Readonly<Record<CalloutKind, string>> = {
  NOTE: '说明',
  TIP: '提示',
  IMPORTANT: '重点',
  WARNING: '注意',
  CAUTION: '风险'
};

export const CALLOUT_ORDER: readonly CalloutKind[] = ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION'];

export function normalizeCalloutKind(raw: string | null | undefined): CalloutKind {
  const upper = (raw ?? '').trim().toUpperCase();
  return (CALLOUT_ORDER as readonly string[]).includes(upper) ? (upper as CalloutKind) : 'NOTE';
}

function escapeHtmlText(raw: string): string {
  return raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

interface MarkdownTokenStore {
  blockMath: string[];
  inlineMath: string[];
  callouts: Array<{ kind: CalloutKind; title: string; innerHtml: string }>;
  wikiLinks: string[];
}

function extractCalloutsAndBlockMath(
  md: string,
  store: MarkdownTokenStore,
  renderStaticEnhancements: boolean
): string {
  const lines = md.split('\n');
  const out: string[] = [];
  let i = 0;
  let activeFence: string | null = null;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0]!;
      if (activeFence === null) activeFence = fenceMatch[1]!;
      else if (trimmed.startsWith(ch.repeat(activeFence.length))) activeFence = null;
      out.push(line);
      i += 1;
      continue;
    }
    if (activeFence !== null) {
      out.push(line);
      i += 1;
      continue;
    }

    if (/^\s*\$\$/.test(line)) {
      const singleLine = /^\s*\$\$(.+?)\$\$\s*$/.exec(line);
      if (singleLine) {
        const id = store.blockMath.push(singleLine[1]!.trim()) - 1;
        out.push('', `CUREMATHBLOCK${id}END`, '');
        i += 1;
        continue;
      }
      if (/^\s*\$\$\s*$/.test(line)) {
        let closeIdx = i + 1;
        while (closeIdx < lines.length && !/^\s*\$\$\s*$/.test(lines[closeIdx]!)) closeIdx += 1;
        if (closeIdx < lines.length) {
          const latex = lines.slice(i + 1, closeIdx).join('\n').trim();
          const id = store.blockMath.push(latex) - 1;
          out.push('', `CUREMATHBLOCK${id}END`, '');
          i = closeIdx + 1;
          continue;
        }
      }
    }

    const calloutStart = /^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i.exec(line);
    if (calloutStart) {
      const kind = normalizeCalloutKind(calloutStart[1]);
      const title = (calloutStart[2] ?? '').trim();
      const bodyLines: string[] = [];
      i += 1;
      while (i < lines.length && /^\s*>/.test(lines[i]!)) {
        bodyLines.push(lines[i]!.replace(/^\s*> ?/, ''));
        i += 1;
      }
      const innerMd = bodyLines.join('\n').trim();
      const innerHtml = innerMd ? markdownToHtml(innerMd, { renderStaticEnhancements }) : '<p></p>';
      const id = store.callouts.push({ kind, title, innerHtml }) - 1;
      out.push('', `CURECALLOUT${id}END`, '');
      continue;
    }

    out.push(line);
    i += 1;
  }
  return out.join('\n');
}

function isLikelyInlineMathBody(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return false;
  if (/^\d[\d,.]*\s+[A-Za-z]{2,}/.test(trimmed) && !/[=+\-*/^_\\<>{}]/.test(trimmed)) {
    return false;
  }
  return true;
}

function protectInlineSyntaxOutsideCode(md: string, store: MarkdownTokenStore): string {
  const codeShieldRe = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`+[^`\n]+?`+)/g;
  return md
    .split(codeShieldRe)
    .map((segment, idx) => {
      if (idx % 2 === 1) return segment;
      let next = segment.replace(/\[\[([^\[\]\n]+)\]\]/g, (_m, inner: string) => {
        const id = store.wikiLinks.push(inner.replace(/\\\|/g, '|')) - 1;
        return `CUREWIKILINK${id}END`;
      });
      next = next.replace(/(?<!\\)\$\$([^\n$]+?)\$\$/g, (_m, body: string) => {
        const id = store.inlineMath.push(body.trim()) - 1;
        return `CUREMATHINLINE${id}END`;
      });
      next = next.replace(
        /(?<!\\|\$)\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s|\\)\$(?!\$|\d)/g,
        (full, body: string) => {
          if (!isLikelyInlineMathBody(body)) return full;
          const id = store.inlineMath.push(body.trim()) - 1;
          return `CUREMATHINLINE${id}END`;
        }
      );
      return next.replace(/==([^=\n]+?)==/g, '<mark>$1</mark>');
    })
    .join('');
}

export interface MarkdownToHtmlOptions {
  renderStaticEnhancements?: boolean;
}

export function markdownToHtml(md: string, options?: MarkdownToHtmlOptions): string {
  if (!md || !md.trim()) return '<p></p>';
  const renderStatic = options?.renderStaticEnhancements === true;
  const store: MarkdownTokenStore = { blockMath: [], inlineMath: [], callouts: [], wikiLinks: [] };

  const withBlocks = extractCalloutsAndBlockMath(md.replace(/\r\n/g, '\n'), store, renderStatic);
  const protectedMd = protectInlineSyntaxOutsideCode(withBlocks, store);
  let html = marked.parse(protectedMd, { async: false, gfm: true, breaks: true }) as string;

  html = html
    .replace(/<ul>(\s*<li>\s*<input[^>]*type="checkbox")/g, '<ul data-type="taskList">$1')
    .replace(/<li>\s*<input([^>]*)type="checkbox"([^>]*)>\s*/g, (_m, a: string, b: string) => {
      const checked = /checked/i.test(a) || /checked/i.test(b);
      return `<li data-type="taskItem" data-checked="${checked}">`;
    });

  html = html.replace(/<(th|td)([^>]*)>/gi, (full, tag: string, attrs: string) => {
    const alignMatch =
      /\balign="(left|center|right)"/i.exec(attrs) ??
      /text-align:\s*(left|center|right)/i.exec(attrs);
    if (!alignMatch) return full;
    const align = alignMatch[1]!.toLowerCase();
    const cleaned = attrs
      .replace(/\s*\bdata-align="[^"]*"/gi, '')
      .replace(/\s*\balign="[^"]*"/gi, '');
    return `<${tag.toLowerCase()}${cleaned} data-align="${align}" style="text-align: ${align}">`;
  });

  html = html.replace(/<img\b([^>]*)>/gi, (_full, attrs: string) => {
    const srcMatch = /\bsrc="([^"]*)"/i.exec(attrs);
    if (!srcMatch) return '';
    const decodedSrc = srcMatch[1]!
      .replaceAll('&amp;', '&')
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'");
    const safeSrc = sanitizeEditorImageSrc(decodedSrc);
    if (!safeSrc) return '';
    const alt = /\balt="([^"]*)"/i.exec(attrs)?.[1] ?? '';
    const title = /\btitle="([^"]*)"/i.exec(attrs)?.[1] ?? '';
    const resolved = resolveInitialDisplayImageSrc(safeSrc);
    const blobAttrs = resolved.blobId
      ? ` data-cure-blob-id="${escapeHtmlAttr(resolved.blobId)}" data-cure-blob-mime="${escapeHtmlAttr(resolved.mime)}"`
      : '';
    const titleAttr = title ? ` title="${title}"` : '';
    return `<img class="cure-inline-figure" src="${escapeHtmlAttr(resolved.displaySrc)}" data-markdown-src="${escapeHtmlAttr(safeSrc)}" alt="${alt}"${titleAttr}${blobAttrs}>`;
  });

  store.blockMath.forEach((latex, id) => {
    const tokenRe = new RegExp(`(?:<p>\\s*)?CUREMATHBLOCK${id}END(?:\\s*<\\/p>)?`, 'g');
    const replacement = renderStatic
      ? `<div class="cure-math-block" data-cure-math="block" data-latex="${escapeHtmlAttr(latex)}">${renderMathWithFallback(latex, true)}</div>`
      : `<div data-cure-math="block" data-latex="${escapeHtmlAttr(latex)}">${escapeHtmlText(latex)}</div>`;
    html = html.replace(tokenRe, () => replacement);
  });

  store.callouts.forEach((callout, id) => {
    const tokenRe = new RegExp(`(?:<p>\\s*)?CURECALLOUT${id}END(?:\\s*<\\/p>)?`, 'g');
    const headerHtml = renderStatic
      ? `<div class="cure-callout-header"><span class="cure-callout-badge">${CALLOUT_LABELS[callout.kind]}</span>${callout.title ? `<span class="cure-callout-title">${escapeHtmlText(callout.title)}</span>` : ''}</div>`
      : '';
    const replacement = `<div class="cure-callout" data-callout="${callout.kind}" data-callout-title="${escapeHtmlAttr(callout.title)}">${headerHtml}${callout.innerHtml}</div>`;
    html = html.replace(tokenRe, () => replacement);
  });

  store.inlineMath.forEach((latex, id) => {
    const tokenRe = new RegExp(`CUREMATHINLINE${id}END`, 'g');
    const replacement = renderStatic
      ? `<span class="cure-math-inline" data-cure-math="inline" data-latex="${escapeHtmlAttr(latex)}">${renderMathWithFallback(latex, false)}</span>`
      : `<span data-cure-math="inline" data-latex="${escapeHtmlAttr(latex)}">${escapeHtmlText(latex)}</span>`;
    html = html.replace(tokenRe, () => replacement);
  });

  store.wikiLinks.forEach((rawInner, id) => {
    const tokenRe = new RegExp(`CUREWIKILINK${id}END`, 'g');
    const replacement = renderStatic
      ? (renderWikiLinkSpanHtml(rawInner) ?? `[[${escapeHtmlText(rawInner)}]]`)
      : `[[${escapeHtmlText(rawInner)}]]`;
    html = html.replace(tokenRe, () => replacement);
  });

  return html;
}

/* ---------- HTML -> Markdown Serializer (Turndown + Custom Academic Rules) ---------- */

function unescapeCureInlineTokens(md: string): string {
  const codeShieldRe = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`+[^`\n]+?`+)/g;
  return md
    .split(codeShieldRe)
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      return seg
        .replace(/\\\[\\\[((?:(?!\\\[\\\[|\\\]\\\])[^\n])+?)\\\]\\\]/g, (_m, inner: string) => {
          return `[[${inner.replace(/\\([_*#[\]|\\~])/g, '$1')}]]`;
        })
        .replace(/(^|[\s(（[【，。；：])\\#([\p{L}\p{N}_/\u4e00-\u9fff])/gu, '$1#$2');
    })
    .join('');
}

function escapePipesForTableCell(cellMd: string): string {
  return cellMd
    .split(/(`+[^`\n]+?`+)/g)
    .map((seg, idx) => (idx % 2 === 1 ? seg : seg.replace(/(?<!\\)\|/g, '\\|')))
    .join('');
}

function readCellAlignment(el: Element): 'left' | 'center' | 'right' | null {
  const raw =
    el.getAttribute('data-align') ??
    el.getAttribute('align') ??
    /text-align:\s*(left|center|right)/i.exec(el.getAttribute('style') ?? '')?.[1] ??
    null;
  const lower = raw?.toLowerCase();
  return lower === 'left' || lower === 'center' || lower === 'right' ? lower : null;
}

function collectTableRows(tableEl: Element): Element[] {
  const rows: Element[] = [];
  const walk = (parent: Element): void => {
    for (let i = 0; i < parent.childNodes.length; i++) {
      const child = parent.childNodes[i] as Element;
      if (!child || child.nodeType !== 1) continue;
      if (child.nodeName === 'TR') rows.push(child);
      else if (child.nodeName === 'THEAD' || child.nodeName === 'TBODY' || child.nodeName === 'TFOOT') {
        walk(child);
      }
    }
  };
  walk(tableEl);
  return rows;
}

const turndown = new TurndownService({
  headingStyle: 'atx',
  hr: '---',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '*'
});

turndown.addRule('strikethrough', {
  filter: ['del', 's'],
  replacement: (content) => `~~${content}~~`
});

turndown.addRule('highlight', {
  filter: 'mark',
  replacement: (content) => `==${content}==`
});

turndown.addRule('inlineMath', {
  filter: (node) =>
    node.nodeName === 'SPAN' && (node as Element).getAttribute('data-cure-math') === 'inline',
  replacement: (_content, node) => {
    const el = node as Element;
    const latex = (el.getAttribute('data-latex') ?? el.textContent ?? '').trim();
    return latex ? `$${latex}$` : '';
  }
});

turndown.addRule('blockMath', {
  filter: (node) =>
    node.nodeName === 'DIV' && (node as Element).getAttribute('data-cure-math') === 'block',
  replacement: (_content, node) => {
    const el = node as Element;
    const latex = (el.getAttribute('data-latex') ?? el.textContent ?? '').trim();
    return latex ? `\n\n$$\n${latex}\n$$\n\n` : '';
  }
});

turndown.addRule('cureImage', {
  filter: 'img',
  replacement: (_content, node) => {
    const el = node as Element;
    const safeSrc = sanitizeEditorImageSrc(
      (el.getAttribute('data-markdown-src') || el.getAttribute('src') || '').trim()
    );
    if (!safeSrc) return '';
    const alt = (el.getAttribute('alt') || '').replace(/\]/g, '\\]');
    const title = (el.getAttribute('title') || '').trim();
    return title
      ? `![${alt}](${safeSrc} "${title.replace(/"/g, '\\"')}")`
      : `![${alt}](${safeSrc})`;
  }
});

turndown.addRule('calloutHeaderIgnore', {
  filter: (node) =>
    node.nodeName === 'DIV' &&
    ((node as Element).getAttribute('class') ?? '').includes('cure-callout-header'),
  replacement: () => ''
});

turndown.addRule('calloutBlock', {
  filter: (node) =>
    node.nodeName === 'DIV' && Boolean((node as Element).getAttribute('data-callout')),
  replacement: (content, node) => {
    const el = node as Element;
    const kind = normalizeCalloutKind(el.getAttribute('data-callout'));
    const title = (el.getAttribute('data-callout-title') ?? '').trim();
    const header = `> [!${kind}]${title ? ` ${title}` : ''}`;
    const cleaned = unescapeCureInlineTokens(content).trim();
    if (!cleaned) return `\n\n${header}\n\n`;
    const quotedBody = cleaned
      .split('\n')
      .map((line) => (line.trim().length > 0 ? `> ${line}` : '>'))
      .join('\n');
    return `\n\n${header}\n${quotedBody}\n\n`;
  }
});

turndown.addRule('gfmTable', {
  filter: 'table',
  replacement: (_content, node) => {
    const rows = collectTableRows(node as Element);
    if (rows.length === 0) return '';
    const matrix: Element[][] = rows.map((tr) => {
      const cells: Element[] = [];
      for (let i = 0; i < tr.childNodes.length; i++) {
        const c = tr.childNodes[i] as Element;
        if (c && c.nodeType === 1 && (c.nodeName === 'TH' || c.nodeName === 'TD')) cells.push(c);
      }
      return cells;
    });
    const colCount = Math.max(0, ...matrix.map((r) => r.length));
    if (colCount === 0) return '';

    const serializeCell = (cell: Element | undefined): string => {
      if (!cell) return '';
      const raw = unescapeCureInlineTokens(turndown.turndown(cell.innerHTML ?? ''))
        .trim()
        .replace(/\r?\n+/g, ' ');
      return escapePipesForTableCell(raw);
    };

    const alignments = Array.from({ length: colCount }, (_, colIdx) => {
      const hCell = matrix[0]?.[colIdx];
      const bCell = matrix[1]?.[colIdx];
      return (hCell && readCellAlignment(hCell)) || (bCell && readCellAlignment(bCell)) || null;
    });
    const headerCells = Array.from({ length: colCount }, (_, c) => serializeCell(matrix[0]?.[c]));
    const dividerCells = alignments.map((a) =>
      a === 'left' ? ':---' : a === 'center' ? ':---:' : a === 'right' ? '---:' : '---'
    );
    const outLines = [`| ${headerCells.join(' | ')} |`, `| ${dividerCells.join(' | ')} |`];
    for (let r = 1; r < matrix.length; r++) {
      const rowCells = Array.from({ length: colCount }, (_, c) => serializeCell(matrix[r]?.[c]));
      outLines.push(`| ${rowCells.join(' | ')} |`);
    }
    return `\n\n${outLines.join('\n')}\n\n`;
  }
});

turndown.addRule('taskListItem', {
  filter: (node) =>
    node.nodeName === 'LI' && (node as Element).getAttribute('data-type') === 'taskItem',
  replacement: (content, node) => {
    const checked = (node as Element).getAttribute('data-checked') === 'true';
    const cleaned = content.replace(/^\n+|\n+$/g, '').replace(/\n/gm, '\n  ');
    return `- [${checked ? 'x' : ' '}] ${cleaned}\n`;
  }
});

export function htmlToMarkdown(html: string): string {
  if (!html || html === '<p></p>') return '';
  return unescapeCureInlineTokens(turndown.turndown(html))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

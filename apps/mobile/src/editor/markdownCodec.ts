/**
 * Lossless Academic Markdown <-> TipTap HTML Codec for Cure Mobile (`v0.5.0`).
 * Preserves GFM tables (with column alignments), `cure-blob://vault/<sha256>` & `https://` images,
 * `$inline$` & `$$block$$` KaTeX math, `[!NOTE|TIP|IMPORTANT|WARNING|CAUTION]` callouts,
 * `![[卡片#小节]]` transclusions, `[[双链]]`, and `#父/子` tags 1:1 with Cure Desktop.
 */

import { marked } from 'marked';
import TurndownService from 'turndown';
import { toggleNthTaskCheckbox } from '../utils/taskCheckbox';

export { toggleNthTaskCheckbox };

export type MobileCalloutKind = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION';

export const MOBILE_CALLOUT_LABELS: Readonly<Record<MobileCalloutKind, string>> = {
  NOTE: '说明',
  TIP: '提示',
  IMPORTANT: '重点',
  WARNING: '注意',
  CAUTION: '风险'
};

export const MOBILE_CALLOUT_ORDER: readonly MobileCalloutKind[] = [
  'NOTE',
  'TIP',
  'IMPORTANT',
  'WARNING',
  'CAUTION'
];

export function normalizeMobileCalloutKind(raw: string | null | undefined): MobileCalloutKind {
  const upper = (raw ?? '').trim().toUpperCase();
  return (MOBILE_CALLOUT_ORDER as readonly string[]).includes(upper)
    ? (upper as MobileCalloutKind)
    : 'NOTE';
}

export function sanitizeMobileImageSrc(rawSrc: string): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  if (/^cure-blob:\/\/vault\/[a-f0-9]{64}$/i.test(trimmed)) {
    return trimmed.toLowerCase().replace(/^cure-blob:\/\/vault\//, 'cure-blob://vault/');
  }
  if (/^https?:\/\//i.test(trimmed) || /^blob:/i.test(trimmed) || /^data:image\//i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function escapeAttr(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeText(raw: string): string {
  return raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

interface TokenVault {
  blockMath: string[];
  inlineMath: string[];
  callouts: Array<{ kind: MobileCalloutKind; title: string; innerHtml: string }>;
  transclusions: string[];
  wikiLinks: string[];
  citations: string[];
}

function extractBlocksOutsideCode(md: string, vault: TokenVault): string {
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

    const transMatch = /^!\[\[([^[\]\n]+)\]\]$/.exec(trimmed);
    if (transMatch) {
      const id = vault.transclusions.push(transMatch[1]!.trim()) - 1;
      out.push('', `CURETRANSBLOCK${id}END`, '');
      i += 1;
      continue;
    }

    if (/^\s*\$\$/.test(line)) {
      const single = /^\s*\$\$(.+?)\$\$\s*$/.exec(line);
      if (single) {
        const id = vault.blockMath.push(single[1]!.trim()) - 1;
        out.push('', `CUREMATHBLOCK${id}END`, '');
        i += 1;
        continue;
      }
      if (/^\s*\$\$\s*$/.test(line)) {
        let closeIdx = i + 1;
        while (closeIdx < lines.length && !/^\s*\$\$\s*$/.test(lines[closeIdx]!)) closeIdx += 1;
        if (closeIdx < lines.length) {
          const id = vault.blockMath.push(lines.slice(i + 1, closeIdx).join('\n').trim()) - 1;
          out.push('', `CUREMATHBLOCK${id}END`, '');
          i = closeIdx + 1;
          continue;
        }
      }
    }

    const calloutStart = /^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i.exec(
      line
    );
    if (calloutStart) {
      const kind = normalizeMobileCalloutKind(calloutStart[1]);
      const title = (calloutStart[2] ?? '').trim();
      const bodyLines: string[] = [];
      i += 1;
      while (i < lines.length && /^\s*>/.test(lines[i]!)) {
        bodyLines.push(lines[i]!.replace(/^\s*> ?/, ''));
        i += 1;
      }
      const innerMd = bodyLines.join('\n').trim();
      const innerHtml = innerMd ? markdownToHtml(innerMd) : '<p></p>';
      const id = vault.callouts.push({ kind, title, innerHtml }) - 1;
      out.push('', `CURECALLOUT${id}END`, '');
      continue;
    }

    out.push(line);
    i += 1;
  }
  return out.join('\n');
}

function isLikelyInlineMath(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return false;
  if (/^\d[\d,.]*\s+[A-Za-z]{2,}/.test(trimmed) && !/[=+\-*/^_\\<>{}]/.test(trimmed)) {
    return false;
  }
  if (/^\d+(?:[.,]\d+)?$/.test(trimmed)) return false;
  return true;
}

function protectInlineTokens(md: string, vault: TokenVault): string {
  const codeShieldRe = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`+[^`\n]+?`+)/g;
  return md
    .split(codeShieldRe)
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      let next = seg.replace(/(?<!!)\[\[([^[\]\n]+)\]\]/g, (_m, inner: string) => {
        const id = vault.wikiLinks.push(inner.replace(/\\\|/g, '|')) - 1;
        return `CUREWIKILINK${id}END`;
      });
      next = next.replace(
        /(?<!!)\[([^[\]\n]*@[A-Za-z0-9_\u4e00-\u9fff][\w:.\-\u4e00-\u9fff]*[^[\]\n]*)\](?!\()/g,
        (_m, inner: string) => {
          const id = vault.citations.push(inner) - 1;
          return `CURECITATION${id}END`;
        }
      );
      next = next.replace(/(?<!\\)\$\$([^\n$]+?)\$\$/g, (_m, body: string) => {
        const id = vault.inlineMath.push(body.trim()) - 1;
        return `CUREMATHINLINE${id}END`;
      });
      next = next.replace(
        /(?<!\\|\$)\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s|\\)\$(?!\$|\d)/g,
        (full, body: string) => {
          if (!isLikelyInlineMath(body)) return full;
          const id = vault.inlineMath.push(body.trim()) - 1;
          return `CUREMATHINLINE${id}END`;
        }
      );
      return next.replace(/==([^=\n]+?)==/g, '<mark>$1</mark>');
    })
    .join('');
}

export function markdownToHtml(md: string): string {
  if (!md || !md.trim()) return '<p></p>';
  const vault: TokenVault = {
    blockMath: [],
    inlineMath: [],
    callouts: [],
    transclusions: [],
    wikiLinks: [],
    citations: []
  };

  const withBlocks = extractBlocksOutsideCode(md.replace(/\r\n/g, '\n'), vault);
  const protectedMd = protectInlineTokens(withBlocks, vault);
  let html = marked.parse(protectedMd, { async: false, gfm: true, breaks: true }) as string;

  html = html
    .replace(/<ul>(\s*<li>\s*<input[^>]*type="checkbox")/g, '<ul data-type="taskList">$1')
    .replace(/<li>\s*<input([^>]*)type="checkbox"([^>]*)>\s*/g, (_m, a: string, b: string) => {
      const checked = /checked/i.test(a) || /checked/i.test(b);
      return `<li data-type="taskItem" data-checked="${checked}">`;
    })
    .replace(/<(th|td)([^>]*)>/gi, (full, tag: string, attrs: string) => {
      const alignMatch =
        /\balign="(left|center|right)"/i.exec(attrs) ??
        /text-align:\s*(left|center|right)/i.exec(attrs);
      if (!alignMatch) return full;
      const align = alignMatch[1]!.toLowerCase();
      const cleaned = attrs
        .replace(/\s*\bdata-align="[^"]*"/gi, '')
        .replace(/\s*\balign="[^"]*"/gi, '');
      return `<${tag.toLowerCase()}${cleaned} data-align="${align}" style="text-align: ${align}">`;
    })
    .replace(/<img\b([^>]*)>/gi, (_full, attrs: string) => {
      const srcMatch = /\bsrc="([^"]*)"/i.exec(attrs);
      if (!srcMatch) return '';
      const decoded = srcMatch[1]!
        .replaceAll('&amp;', '&')
        .replaceAll('&quot;', '"')
        .replaceAll('&#39;', "'");
      const safe = sanitizeMobileImageSrc(decoded);
      if (!safe) return '';
      const alt = /\balt="([^"]*)"/i.exec(attrs)?.[1] ?? '';
      const title = /\btitle="([^"]*)"/i.exec(attrs)?.[1] ?? '';
      const titleAttr = title ? ` title="${title}"` : '';
      return `<img src="${escapeAttr(safe)}" data-markdown-src="${escapeAttr(safe)}" alt="${alt}"${titleAttr}>`;
    });

  vault.transclusions.forEach((target, id) => {
    const re = new RegExp(`(?:<p>\\s*)?CURETRANSBLOCK${id}END(?:\\s*<\\/p>)?`, 'g');
    html = html.replace(
      re,
      () => `<div data-cure-transclusion="${escapeAttr(target)}">![[${escapeText(target)}]]</div>`
    );
  });

  vault.blockMath.forEach((latex, id) => {
    const re = new RegExp(`(?:<p>\\s*)?CUREMATHBLOCK${id}END(?:\\s*<\\/p>)?`, 'g');
    html = html.replace(
      re,
      () => `<div data-cure-math="block" data-latex="${escapeAttr(latex)}">${escapeText(latex)}</div>`
    );
  });

  vault.callouts.forEach((c, id) => {
    const re = new RegExp(`(?:<p>\\s*)?CURECALLOUT${id}END(?:\\s*<\\/p>)?`, 'g');
    html = html.replace(
      re,
      () =>
        `<div class="cure-callout" data-callout="${c.kind}" data-callout-title="${escapeAttr(c.title)}">${c.innerHtml}</div>`
    );
  });

  vault.inlineMath.forEach((latex, id) => {
    const re = new RegExp(`CUREMATHINLINE${id}END`, 'g');
    html = html.replace(
      re,
      () => `<span data-cure-math="inline" data-latex="${escapeAttr(latex)}">${escapeText(latex)}</span>`
    );
  });

  vault.wikiLinks.forEach((inner, id) => {
    const re = new RegExp(`CUREWIKILINK${id}END`, 'g');
    html = html.replace(re, () => `[[${escapeText(inner)}]]`);
  });

  vault.citations.forEach((inner, id) => {
    const re = new RegExp(`CURECITATION${id}END`, 'g');
    html = html.replace(re, () => `[${escapeText(inner)}]`);
  });

  return html;
}

function unescapeCureInlineTokens(md: string): string {
  const codeShieldRe = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`+[^`\n]+?`+)/g;
  return md
    .split(codeShieldRe)
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      return seg
        .replace(/(!?)\\\[\\\[((?:(?!\\\[\\\[|\\\]\\\])[^\n])+?)\\\]\\\]/g, (_m, bang: string, inner: string) => {
          return `${bang}[[${inner.replace(/\\([_*#[\]|\\~])/g, '$1')}]]`;
        })
        .replace(
          /\\\[((?:(?!\\\[|\\\])[^\n])*?@[A-Za-z0-9_\u4e00-\u9fff](?:\\[_*#[\]|\\~]|[\w:.\-\u4e00-\u9fff\s,;，；])*)\\\]/g,
          (_m, inner: string) => `[${inner.replace(/\\([_*#[\]|\\~])/g, '$1')}]`
        )
        .replace(/(^|[\s(（[【，。；：])\\#([\p{L}\p{N}_/\u4e00-\u9fff])/gu, '$1#$2');
    })
    .join('');
}

function escapePipesForCell(cellMd: string): string {
  return cellMd
    .split(/(`+[^`\n]+?`+)/g)
    .map((seg, idx) => (idx % 2 === 1 ? seg : seg.replace(/(?<!\\)\|/g, '\\|')))
    .join('');
}

function readCellAlign(el: Element): 'left' | 'center' | 'right' | null {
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
      else if (
        child.nodeName === 'THEAD' ||
        child.nodeName === 'TBODY' ||
        child.nodeName === 'TFOOT'
      ) {
        walk(child);
      }
    }
  };
  walk(tableEl);
  return rows;
}

let cachedTurndown: TurndownService | null = null;

function getTurndown(): TurndownService {
  if (cachedTurndown) return cachedTurndown;
  const td = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*'
  });
  td.addRule('strikethrough', {
    filter: ['del', 's'],
    replacement: (content) => `~~${content}~~`
  });
  td.addRule('highlight', {
    filter: 'mark',
    replacement: (content) => `==${content}==`
  });
  td.addRule('inlineMath', {
    filter: (node) =>
      node.nodeName === 'SPAN' && (node as Element).getAttribute('data-cure-math') === 'inline',
    replacement: (_content, node) => {
      const el = node as Element;
      const latex = (el.getAttribute('data-latex') ?? el.textContent ?? '').trim();
      return latex ? `$${latex}$` : '';
    }
  });
  td.addRule('blockMath', {
    filter: (node) =>
      node.nodeName === 'DIV' && (node as Element).getAttribute('data-cure-math') === 'block',
    replacement: (_content, node) => {
      const el = node as Element;
      const latex = (el.getAttribute('data-latex') ?? el.textContent ?? '').trim();
      return latex ? `\n\n$$\n${latex}\n$$\n\n` : '';
    }
  });
  td.addRule('transclusionBlock', {
    filter: (node) =>
      node.nodeName === 'DIV' && Boolean((node as Element).getAttribute('data-cure-transclusion')),
    replacement: (_content, node) => {
      const target = ((node as Element).getAttribute('data-cure-transclusion') ?? '').trim();
      return target ? `\n\n![[${target}]]\n\n` : '';
    }
  });
  td.addRule('cureImage', {
    filter: 'img',
    replacement: (_content, node) => {
      const el = node as Element;
      const safeSrc = sanitizeMobileImageSrc(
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
  td.addRule('calloutBlock', {
    filter: (node) =>
      node.nodeName === 'DIV' && Boolean((node as Element).getAttribute('data-callout')),
    replacement: (content, node) => {
      const el = node as Element;
      const kind = normalizeMobileCalloutKind(el.getAttribute('data-callout'));
      const title = (el.getAttribute('data-callout-title') ?? '').trim();
      const header = `> [!${kind}]${title ? ` ${title}` : ''}`;
      const cleaned = unescapeCureInlineTokens(content).trim();
      if (!cleaned) return `\n\n${header}\n\n`;
      const quoted = cleaned
        .split('\n')
        .map((line) => (line.trim().length > 0 ? `> ${line}` : '>'))
        .join('\n');
      return `\n\n${header}\n${quoted}\n\n`;
    }
  });
  td.addRule('gfmTable', {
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
        const raw = unescapeCureInlineTokens(td.turndown(cell.innerHTML ?? ''))
          .trim()
          .replace(/\r?\n+/g, ' ');
        return escapePipesForCell(raw);
      };
      const aligns = Array.from({ length: colCount }, (_, colIdx) => {
        const hCell = matrix[0]?.[colIdx];
        const bCell = matrix[1]?.[colIdx];
        return (hCell && readCellAlign(hCell)) || (bCell && readCellAlign(bCell)) || null;
      });
      const headerCells = Array.from({ length: colCount }, (_, c) => serializeCell(matrix[0]?.[c]));
      const dividerCells = aligns.map((a) =>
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
  td.addRule('taskListItem', {
    filter: (node) =>
      node.nodeName === 'LI' && (node as HTMLElement).getAttribute('data-type') === 'taskItem',
    replacement: (content, node) => {
      const checked = (node as HTMLElement).getAttribute('data-checked') === 'true';
      const cleaned = content.replace(/^\n+|\n+$/g, '').replace(/\n/gm, '\n  ');
      return `- [${checked ? 'x' : ' '}] ${cleaned}\n`;
    }
  });
  cachedTurndown = td;
  return td;
}

export function htmlToMarkdown(html: string): string {
  if (!html || html === '<p></p>') return '';
  return unescapeCureInlineTokens(getTurndown().turndown(html))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

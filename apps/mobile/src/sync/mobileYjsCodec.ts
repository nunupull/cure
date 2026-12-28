/**
 * Browser-native lossless Yjs CRDT <-> Markdown codec for Cure Mobile Sync (v0.5.0).
 * 100% wire-compatible with Cure Desktop's TipTap ProseMirror `XmlFragment('content')`:
 * - Standard blocks: `heading`, `paragraph`, `blockquote`, `codeBlock`, `horizontalRule`,
 *   `bulletList`, `orderedList`, `taskList` (`taskItem[checked]`)
 * - Academic v0.4.0/v0.5.0 nodes: `table` (`tableRow` / `tableHeader[align]` / `tableCell[align]`),
 *   `image` (`src` preserving `cure-blob://vault/<sha256>`, `alt`, `title`),
 *   `inlineMath[latex]`, `blockMath[latex]`, `callout[calloutType,title]`,
 *   and `transclusion` / `transclusionBlock` (`![[卡片#小节]]`)
 */

import * as Y from 'yjs';
import { base64ToBytes, bytesToBase64 } from '@cure/sync-protocol';

type TableAlign = 'left' | 'center' | 'right' | null;

const CALLOUT_TYPES = new Set(['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']);

function normalizeCalloutType(raw: unknown): string {
  const upper = String(raw ?? 'NOTE').trim().toUpperCase();
  return CALLOUT_TYPES.has(upper) ? upper : 'NOTE';
}

function normalizeTableAlign(raw: unknown): TableAlign {
  const lower = String(raw ?? '').trim().toLowerCase();
  return lower === 'left' || lower === 'center' || lower === 'right' ? lower : null;
}

function escapePipesOutsideCode(md: string): string {
  return md
    .split(/(`+[^`\n]+?`+)/g)
    .map((seg, idx) => (idx % 2 === 1 ? seg : seg.replace(/(?<!\\)\|/g, '\\|')))
    .join('');
}

function serializeXmlText(node: Y.XmlText): string {
  const delta = node.toDelta() as Array<{ insert?: unknown; attributes?: Record<string, unknown> }>;
  let out = '';
  for (const op of delta) {
    if (typeof op.insert !== 'string') continue;
    let chunk = op.insert;
    const attrs = op.attributes ?? {};
    if (attrs.code) {
      chunk = `\`${chunk}\``;
    } else {
      if (attrs.highlight) chunk = `==${chunk}==`;
      if (attrs.bold) chunk = `**${chunk}**`;
      if (attrs.italic) chunk = `*${chunk}*`;
      if (attrs.strike) chunk = `~~${chunk}~~`;
    }
    if (attrs.link && typeof attrs.link === 'object') {
      const href = String((attrs.link as Record<string, unknown>).href ?? '').trim();
      if (href) chunk = `[${chunk}](${href})`;
    } else if (typeof attrs.link === 'string' && attrs.link.trim()) {
      chunk = `[${chunk}](${attrs.link.trim()})`;
    }
    out += chunk;
  }
  return out;
}

function serializeImageElement(el: Y.XmlElement): string {
  const src = String(el.getAttribute('data-markdown-src') ?? el.getAttribute('src') ?? '').trim();
  if (!src) return '';
  const alt = String(el.getAttribute('alt') ?? '').replace(/\]/g, '\\]');
  const title = String(el.getAttribute('title') ?? '').trim();
  return title ? `![${alt}](${src} "${title.replace(/"/g, '\\"')}")` : `![${alt}](${src})`;
}

function serializeTransclusionElement(el: Y.XmlElement): string {
  const raw = String(el.getAttribute('raw') ?? el.getAttribute('target') ?? el.getAttribute('src') ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('![[') && raw.endsWith(']]')) return raw;
  const inner = raw.replace(/^!?\[\[/, '').replace(/\]\]$/, '').trim();
  return inner ? `![[${inner}]]` : '';
}

function serializeInlineChildren(el: Y.XmlElement): string {
  return el
    .toArray()
    .map((child) => {
      if (child instanceof Y.XmlText) return serializeXmlText(child);
      if (child instanceof Y.XmlElement) {
        const name = child.nodeName;
        if (name === 'hardBreak') return '\n';
        if (name === 'inlineMath') {
          const latex = String(child.getAttribute('latex') ?? '').trim();
          return latex ? `$${latex}$` : '';
        }
        if (name === 'image' || name === 'cureImage') {
          return serializeImageElement(child);
        }
        if (name === 'transclusion' || name === 'transclusionBlock') {
          return serializeTransclusionElement(child);
        }
        return serializeInlineChildren(child);
      }
      return '';
    })
    .join('');
}

function serializeTableElement(tableNode: Y.XmlElement): string {
  const rows: Array<Array<{ text: string; align: TableAlign }>> = [];
  for (const rowChild of tableNode.toArray()) {
    if (!(rowChild instanceof Y.XmlElement)) continue;
    if (rowChild.nodeName !== 'tableRow' && rowChild.nodeName !== 'cureTableRow') continue;
    const rowCells: Array<{ text: string; align: TableAlign }> = [];
    for (const cellChild of rowChild.toArray()) {
      if (!(cellChild instanceof Y.XmlElement)) continue;
      if (!['tableHeader', 'tableCell', 'cureTableHeader', 'cureTableCell'].includes(cellChild.nodeName)) continue;
      const align = normalizeTableAlign(cellChild.getAttribute('align'));
      const cellText = serializeInlineChildren(cellChild).replace(/\r?\n+/g, ' ').trim();
      rowCells.push({ text: escapePipesOutsideCode(cellText), align });
    }
    if (rowCells.length > 0) rows.push(rowCells);
  }
  if (rows.length === 0) return '';
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  const alignments: TableAlign[] = Array.from({ length: colCount }, (_, c) => rows[0]?.[c]?.align ?? rows[1]?.[c]?.align ?? null);
  const headerCells = Array.from({ length: colCount }, (_, c) => rows[0]?.[c]?.text ?? '');
  const dividerCells = alignments.map((a) => (a === 'left' ? ':---' : a === 'center' ? ':---:' : a === 'right' ? '---:' : '---'));
  const lines = [`| ${headerCells.join(' | ')} |`, `| ${dividerCells.join(' | ')} |`];
  for (let r = 1; r < rows.length; r++) {
    lines.push(`| ${Array.from({ length: colCount }, (_, c) => rows[r]?.[c]?.text ?? '').join(' | ')} |`);
  }
  return lines.join('\n');
}

function serializeXmlBlock(node: unknown, depth = 0): string {
  if (node instanceof Y.XmlText) return serializeXmlText(node);
  if (!(node instanceof Y.XmlElement)) return '';
  const name = node.nodeName;
  const indent = '  '.repeat(depth);

  if (name === 'heading') {
    const level = Math.max(1, Math.min(6, Number(node.getAttribute('level') ?? 2) || 2));
    return `${'#'.repeat(level)} ${serializeInlineChildren(node).trim()}`.trimEnd();
  }
  if (name === 'paragraph') return serializeInlineChildren(node);
  if (name === 'image' || name === 'cureImage') return serializeImageElement(node);
  if (name === 'transclusion' || name === 'transclusionBlock') {
    return serializeTransclusionElement(node);
  }
  if (name === 'blockMath') {
    const latex = String(node.getAttribute('latex') ?? '').trim();
    return latex ? `$$\n${latex}\n$$` : '';
  }
  if (name === 'callout') {
    const kind = normalizeCalloutType(node.getAttribute('calloutType') ?? node.getAttribute('kind'));
    const title = String(node.getAttribute('title') ?? '').trim();
    const header = `> [!${kind}]${title ? ` ${title}` : ''}`;
    const inner = node.toArray().map((c) => serializeXmlBlock(c, depth)).filter((s) => s.trim().length > 0).join('\n\n');
    if (!inner) return header;
    return `${header}\n${inner.split('\n').map((l) => (l.trim().length > 0 ? `> ${l}` : '>')).join('\n')}`;
  }
  if (name === 'table' || name === 'cureTable') {
    return serializeTableElement(node);
  }
  if (name === 'blockquote') {
    const inner = node
      .toArray()
      .map((c) => serializeXmlBlock(c, depth))
      .filter(Boolean)
      .join('\n\n');
    return inner
      .split('\n')
      .map((l) => (l ? `> ${l}` : '>'))
      .join('\n');
  }
  if (name === 'codeBlock') {
    const lang = String(node.getAttribute('language') ?? '').trim();
    return `\`\`\`${lang}\n${serializeInlineChildren(node)}\n\`\`\``;
  }
  if (name === 'horizontalRule') return '---';
  if (name === 'bulletList' || name === 'orderedList' || name === 'taskList') {
    const lines: string[] = [];
    node.toArray().forEach((item, idx) => {
      if (!(item instanceof Y.XmlElement)) return;
      const checked: unknown = item.getAttribute('checked');
      const marker =
        name === 'orderedList'
          ? `${idx + 1}. `
          : name === 'taskList'
            ? checked === true || checked === 'true'
              ? '- [x] '
              : '- [ ] '
            : '- ';
      const blocks = item.toArray().map((c) =>
        c instanceof Y.XmlElement && ['bulletList', 'orderedList', 'taskList'].includes(c.nodeName)
          ? serializeXmlBlock(c, depth + 1)
          : serializeXmlBlock(c, depth)
      );
      lines.push(`${indent}${marker}${blocks[0] ?? ''}`);
      for (const extra of blocks.slice(1).filter(Boolean)) lines.push(extra);
    });
    return lines.join('\n');
  }
  return serializeInlineChildren(node);
}

export function reconcileBase64YjsToMarkdown(b64List: ReadonlyArray<string>): string | null {
  if (!b64List.length) return null;
  const doc = new Y.Doc();
  try {
    let applied = false;
    for (const b64 of b64List) {
      try {
        Y.applyUpdate(doc, base64ToBytes(b64));
        applied = true;
      } catch {
        // ignore corrupted chunk
      }
    }
    if (!applied) return null;
    const frag = doc.getXmlFragment('content');
    if (frag.length === 0) return null;
    const md = frag
      .toArray()
      .map((n) => serializeXmlBlock(n, 0))
      .filter((s) => s.trim().length > 0)
      .join('\n\n')
      .trim();
    return md || null;
  } finally {
    doc.destroy();
  }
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

function appendInlineMd(target: Y.XmlElement, text: string): void {
  if (!text) return;
  const children: Array<Y.XmlElement | Y.XmlText> = [];
  let pendingOps: Array<{ insert: string; attributes?: Record<string, unknown> }> = [];

  const flushText = () => {
    if (pendingOps.length === 0) return;
    const t = new Y.XmlText();
    t.applyDelta(pendingOps);
    children.push(t);
    pendingOps = [];
  };

  const pushText = (str: string, attrs?: Record<string, unknown>) => {
    if (!str) return;
    pendingOps.push(attrs ? { insert: str, attributes: attrs } : { insert: str });
  };

  // Tokenize code spans, inline images, inline math, links, highlights, bold, strike, italic
  const tokenRe =
    /(`+[^`\n]+?`+|!\[(?:\\\]|[^\]\n])*\]\([^)\n]+\)|(?<!\\|\$)\$(?!\s|\$)(?:\\.|[^$\\\n])+?(?<!\s|\\|\$)\$(?!\$)|\[[^\]\n]+\]\([^)\n]+\)|==[^=\n]+==|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g;

  let cursor = 0;
  for (const m of text.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > cursor) pushText(text.slice(cursor, idx));
    const raw = m[0];

    if (raw.startsWith('`')) {
      const tickMatch = /^(`+)([\s\S]*?)\1$/.exec(raw);
      pushText(tickMatch ? tickMatch[2]! : raw.slice(1, -1), { code: {} });
    } else if (raw.startsWith('![')) {
      const imgMatch = /^!\[((?:\\\]|[^\]])*)\]\(([^\s)"]+)(?:\s+"((?:\\"|[^"])*)")?\)$/.exec(raw);
      if (imgMatch) {
        flushText();
        const imgEl = new Y.XmlElement('image');
        imgEl.setAttribute('src', imgMatch[2]!.trim());
        imgEl.setAttribute('alt', imgMatch[1]!.replace(/\\\]/g, ']'));
        if (imgMatch[3]) imgEl.setAttribute('title', imgMatch[3].replace(/\\"/g, '"'));
        children.push(imgEl);
      } else {
        pushText(raw);
      }
    } else if (raw.startsWith('$') && raw.endsWith('$')) {
      const body = raw.slice(1, -1).trim();
      if (isLikelyInlineMath(body)) {
        flushText();
        const mathEl = new Y.XmlElement('inlineMath');
        mathEl.setAttribute('latex', body);
        children.push(mathEl);
      } else {
        pushText(raw);
      }
    } else if (raw.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(raw);
      if (linkMatch) pushText(linkMatch[1]!, { link: { href: linkMatch[2]! } });
      else pushText(raw);
    } else if (raw.startsWith('==')) pushText(raw.slice(2, -2), { highlight: {} });
    else if (raw.startsWith('**')) pushText(raw.slice(2, -2), { bold: {} });
    else if (raw.startsWith('~~')) pushText(raw.slice(2, -2), { strike: {} });
    else if (raw.startsWith('*')) pushText(raw.slice(1, -1), { italic: {} });
    else pushText(raw);
    cursor = idx + raw.length;
  }
  if (cursor < text.length) pushText(text.slice(cursor));
  flushText();
  if (children.length > 0) target.insert(0, children);
}

function splitGfmTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '`') { inCode = !inCode; cur += ch; continue; }
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') { cur += '|'; i += 1; continue; }
    if (ch === '|' && !inCode) { cells.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isGfmTableDividerLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false;
  const cells = splitGfmTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function parseDividerAlignments(dividerLine: string): TableAlign[] {
  return splitGfmTableRow(dividerLine).map((c) => {
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
  });
}

function buildTableXmlElement(tableLines: string[]): Y.XmlElement {
  const headerTexts = splitGfmTableRow(tableLines[0]!);
  const aligns = parseDividerAlignments(tableLines[1]!);
  const colCount = Math.max(headerTexts.length, aligns.length);

  const tableEl = new Y.XmlElement('table');
  const rowEls: Y.XmlElement[] = [];

  const headerRow = new Y.XmlElement('tableRow');
  const headerCells: Y.XmlElement[] = [];
  for (let c = 0; c < colCount; c++) {
    const th = new Y.XmlElement('tableHeader');
    const align = aligns[c] ?? null;
    if (align) th.setAttribute('align', align);
    appendInlineMd(th, headerTexts[c] ?? '');
    headerCells.push(th);
  }
  headerRow.insert(0, headerCells);
  rowEls.push(headerRow);

  for (let r = 2; r < tableLines.length; r++) {
    const rowTexts = splitGfmTableRow(tableLines[r]!);
    const tr = new Y.XmlElement('tableRow');
    const tdCells: Y.XmlElement[] = [];
    for (let c = 0; c < colCount; c++) {
      const td = new Y.XmlElement('tableCell');
      const align = aligns[c] ?? null;
      if (align) td.setAttribute('align', align);
      appendInlineMd(td, rowTexts[c] ?? '');
      tdCells.push(td);
    }
    tr.insert(0, tdCells);
    rowEls.push(tr);
  }

  tableEl.insert(0, rowEls);
  return tableEl;
}

const STANDALONE_IMAGE_RE = /^!\[((?:\\\]|[^\]])*)\]\(([^\s)"]+)(?:\s+"((?:\\"|[^"])*)")?\)$/;

function isSpecialBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx]!;
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^(#{1,6}\s+|```|~~~|\s*>\s?|\s*[-*+]\s+|\s*\d+\.\s+|(?:---+|\*\*\*+|___+)\s*$)/.test(line)) {
    return true;
  }
  if (/^\$\$/.test(trimmed)) return true;
  if (/^!\[\[[^[\]\n]+\]\]$/.test(trimmed)) return true;
  if (STANDALONE_IMAGE_RE.test(trimmed)) return true;
  if (trimmed.includes('|') && idx + 1 < lines.length && isGfmTableDividerLine(lines[idx + 1]!)) {
    return true;
  }
  return false;
}

function buildBlocks(md: string): Y.XmlElement[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: Y.XmlElement[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. Fenced code block (` ``` ` or ` ~~~ `)
    const fence = /^(`{3,}|~{3,})([\w-]*)\s*$/.exec(trimmed);
    if (fence) {
      const fenceMarker = fence[1]!;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith(fenceMarker)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const el = new Y.XmlElement('codeBlock');
      if (fence[2]) el.setAttribute('language', fence[2]);
      el.insert(0, [new Y.XmlText(codeLines.join('\n'))]);
      out.push(el);
      continue;
    }

    // 2. Display block math (`$$ ... $$` single-line or multi-line)
    if (/^\$\$/.test(trimmed)) {
      const singleMath = /^\$\$(.+?)\$\$$/.exec(trimmed);
      if (singleMath) {
        const el = new Y.XmlElement('blockMath');
        el.setAttribute('latex', singleMath[1]!.trim());
        out.push(el);
        i += 1;
        continue;
      }
      if (trimmed === '$$') {
        let closeIdx = i + 1;
        while (closeIdx < lines.length && lines[closeIdx]!.trim() !== '$$') closeIdx += 1;
        if (closeIdx < lines.length) {
          const el = new Y.XmlElement('blockMath');
          el.setAttribute('latex', lines.slice(i + 1, closeIdx).join('\n').trim());
          out.push(el);
          i = closeIdx + 1;
          continue;
        }
      }
    }

    // 3. Standalone block image (`![alt](cure-blob://vault/<sha256> "title")`)
    const standaloneImg = STANDALONE_IMAGE_RE.exec(trimmed);
    if (standaloneImg) {
      const imgEl = new Y.XmlElement('image');
      imgEl.setAttribute('src', standaloneImg[2]!.trim());
      imgEl.setAttribute('alt', standaloneImg[1]!.replace(/\\\]/g, ']'));
      if (standaloneImg[3]) imgEl.setAttribute('title', standaloneImg[3].replace(/\\"/g, '"'));
      out.push(imgEl);
      i += 1;
      continue;
    }

    // 4. Standalone live transclusion (`![[卡片]]` / `![[卡片#小节]]`) -> 1:1 with Desktop `transclusion[raw]`
    const transMatch = /^!\[\[([^[\]\n]+)\]\]$/.exec(trimmed);
    if (transMatch) {
      const transEl = new Y.XmlElement('transclusion');
      transEl.setAttribute('raw', transMatch[1]!.trim());
      out.push(transEl);
      i += 1;
      continue;
    }

    // 4. Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
      out.push(new Y.XmlElement('horizontalRule'));
      i += 1;
      continue;
    }

    // 5. ATX Heading
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const el = new Y.XmlElement('heading');
      el.setAttribute('level', h[1]!.length as unknown as string);
      appendInlineMd(el, h[2]!.trim());
      out.push(el);
      i += 1;
      continue;
    }

    // 6. GFM Callout (`> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION] Title`) or Blockquote
    if (/^\s*>\s?/.test(line)) {
      const calloutStart = /^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i.exec(
        line
      );
      if (calloutStart) {
        const kind = normalizeCalloutType(calloutStart[1]);
        const title = (calloutStart[2] ?? '').trim();
        const bodyLines: string[] = [];
        i += 1;
        while (i < lines.length && /^\s*>/.test(lines[i]!)) {
          bodyLines.push(lines[i]!.replace(/^\s*> ?/, ''));
          i += 1;
        }
        const calloutEl = new Y.XmlElement('callout');
        calloutEl.setAttribute('calloutType', kind);
        calloutEl.setAttribute('title', title);
        const innerBlocks = buildBlocks(bodyLines.join('\n'));
        calloutEl.insert(
          0,
          innerBlocks.length > 0 ? innerBlocks : [new Y.XmlElement('paragraph')]
        );
        out.push(calloutEl);
        continue;
      }

      const q: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        q.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const bq = new Y.XmlElement('blockquote');
      const inner = buildBlocks(q.join('\n'));
      if (inner.length) bq.insert(0, inner);
      out.push(bq);
      continue;
    }

    // 7. GFM Table (`| H1 | H2 |\n| --- | --- |...`)
    if (trimmed.includes('|') && i + 1 < lines.length && isGfmTableDividerLine(lines[i + 1]!)) {
      const tableLines: string[] = [lines[i]!, lines[i + 1]!];
      i += 2;
      while (i < lines.length && lines[i]!.trim().includes('|') && lines[i]!.trim().length > 0) {
        tableLines.push(lines[i]!);
        i += 1;
      }
      out.push(buildTableXmlElement(tableLines));
      continue;
    }

    // 8. Task List
    if (/^\s*[-*+]\s+\[[ xX]\]\s+/.test(line)) {
      const list = new Y.XmlElement('taskList');
      const items: Y.XmlElement[] = [];
      while (i < lines.length && /^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[i]!)) {
        const m = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(lines[i]!)!;
        const li = new Y.XmlElement('taskItem');
        li.setAttribute('checked', (m[1]!.toLowerCase() === 'x') as unknown as string);
        const p = new Y.XmlElement('paragraph');
        appendInlineMd(p, m[2]!);
        li.insert(0, [p]);
        items.push(li);
        i += 1;
      }
      if (items.length) list.insert(0, items);
      out.push(list);
      continue;
    }

    // 9. Bullet List
    if (/^\s*[-*+]\s+/.test(line)) {
      const list = new Y.XmlElement('bulletList');
      const items: Y.XmlElement[] = [];
      while (
        i < lines.length &&
        /^\s*[-*+]\s+/.test(lines[i]!) &&
        !/^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[i]!)
      ) {
        const li = new Y.XmlElement('listItem');
        const p = new Y.XmlElement('paragraph');
        appendInlineMd(p, lines[i]!.replace(/^\s*[-*+]\s+/, ''));
        li.insert(0, [p]);
        items.push(li);
        i += 1;
      }
      if (items.length) list.insert(0, items);
      out.push(list);
      continue;
    }

    // 10. Ordered List
    if (/^\s*\d+\.\s+/.test(line)) {
      const list = new Y.XmlElement('orderedList');
      const items: Y.XmlElement[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        const li = new Y.XmlElement('listItem');
        const p = new Y.XmlElement('paragraph');
        appendInlineMd(p, lines[i]!.replace(/^\s*\d+\.\s+/, ''));
        li.insert(0, [p]);
        items.push(li);
        i += 1;
      }
      if (items.length) list.insert(0, items);
      out.push(list);
      continue;
    }

    // 11. Paragraph
    const para: string[] = [line];
    i += 1;
    while (i < lines.length && !isSpecialBlockStart(lines, i)) {
      para.push(lines[i]!);
      i += 1;
    }
    const p = new Y.XmlElement('paragraph');
    appendInlineMd(p, para.join('\n'));
    out.push(p);
  }

  return out;
}

export function buildBase64YjsUpdateFromMarkdown(
  existingB64: ReadonlyArray<string>,
  nextMarkdown: string
): string {
  const doc = new Y.Doc();
  try {
    for (const b64 of existingB64) {
      try {
        Y.applyUpdate(doc, base64ToBytes(b64));
      } catch {
        // ignore bad chunk
      }
    }
    const before = Y.encodeStateVector(doc);
    doc.transact(() => {
      const frag = doc.getXmlFragment('content');
      if (frag.length > 0) frag.delete(0, frag.length);
      const nextBlocks = buildBlocks(nextMarkdown);
      frag.insert(0, nextBlocks.length ? nextBlocks : [new Y.XmlElement('paragraph')]);
    }, 'mobile-cloud');
    return bytesToBase64(Y.encodeStateAsUpdate(doc, before));
  } finally {
    doc.destroy();
  }
}

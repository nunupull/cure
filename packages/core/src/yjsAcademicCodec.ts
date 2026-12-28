/**
 * Zero-import, dependency-injected lossless Academic Yjs CRDT <-> Markdown codec (`v0.6.0`).
 * Re-exports XML->Markdown serialization (`./yjsAcademicSerializer`) and provides Markdown->XML
 * building, causal incremental update generation, and `yjs_snapshots` compaction.
 */

import { markdownToPlainText } from './markdown';
import {
  normalizeAcademicCalloutType,
  serializeAcademicXmlFragment,
  type ReconciledYjsDocument,
  type TableAlign,
  type YDocLike,
  type YjsModuleLike,
  type YXmlElementLike,
  type YXmlFragmentLike,
  type YXmlTextLike
} from './yjsAcademicSerializer';

export {
  serializeAcademicXmlFragment,
  type ReconciledYjsDocument,
  type YDeltaOpLike,
  type YDocLike,
  type YjsModuleLike,
  type YXmlElementLike,
  type YXmlFragmentLike,
  type YXmlTextLike
} from './yjsAcademicSerializer';

const STANDALONE_IMAGE_RE = /^!\[((?:\\\]|[^\]])*)\]\(([^\s)"]+)(?:\s+"((?:\\"|[^"])*)")?\)$/;

function isLikelyInlineMath(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return false;
  if (/^\d[\d,.]*\s+[A-Za-z]{2,}/.test(trimmed) && !/[=+\-*/^_\\<>{}]/.test(trimmed)) return false;
  if (/^\d+(?:[.,]\d+)?$/.test(trimmed)) return false;
  return true;
}

function appendInlineMarkdown(Y: YjsModuleLike, target: YXmlElementLike, text: string): void {
  if (!text) return;
  const children: Array<YXmlElementLike | YXmlTextLike> = [];
  let pendingOps: Array<{ insert: string; attributes?: Record<string, unknown> }> = [];

  const flushText = (): void => {
    if (pendingOps.length === 0) return;
    const t = new Y.XmlText() as YXmlTextLike;
    t.applyDelta(pendingOps);
    children.push(t);
    pendingOps = [];
  };
  const pushText = (str: string, attrs?: Record<string, unknown>): void => {
    if (!str) return;
    pendingOps.push(attrs ? { insert: str, attributes: attrs } : { insert: str });
  };

  const tokenRe =
    /(`+[^`\n]+?`+|!\[(?:\\\]|[^\]\n])*\]\([^)\n]+\)|(?<!\\|\$)\$(?!\s|\$)(?:\\.|[^$\\\n])+?(?<!\s|\\|\$)\$(?!\$)|(?<!!)\[[^[\]\n]+\]\([^)\s]+(?:\s+"[^"]*")?\)|==[^=\n]+==|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g;

  let cursor = 0;
  for (const m of text.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > cursor) pushText(text.slice(cursor, idx));
    const raw = m[0];

    if (raw.startsWith('`')) {
      const tickMatch = /^(`+)([\s\S]*?)\1$/.exec(raw);
      const inner = tickMatch ? tickMatch[2]!.replace(/^ (.*) $/, '$1') : raw.slice(1, -1);
      pushText(inner, { code: {} });
    } else if (raw.startsWith('![')) {
      const imgMatch = /^!\[((?:\\\]|[^\]])*)\]\(([^\s)"]+)(?:\s+"((?:\\"|[^"])*)")?\)$/.exec(raw);
      if (imgMatch) {
        flushText();
        const imgEl = new Y.XmlElement('image') as YXmlElementLike;
        imgEl.setAttribute('src', imgMatch[2]!.trim());
        imgEl.setAttribute('alt', imgMatch[1]!.replace(/\\\]/g, ']'));
        if (imgMatch[3]) imgEl.setAttribute('title', imgMatch[3].replace(/\\"/g, '"'));
        children.push(imgEl);
      } else pushText(raw);
    } else if (raw.startsWith('$') && raw.endsWith('$')) {
      const body = raw.slice(1, -1).trim();
      if (isLikelyInlineMath(body)) {
        flushText();
        const mathEl = new Y.XmlElement('inlineMath') as YXmlElementLike;
        mathEl.setAttribute('latex', body);
        children.push(mathEl);
      } else pushText(raw);
    } else if (raw.startsWith('[')) {
      const linkMatch = /^\[([^[\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/.exec(raw);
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

function buildTableXmlElement(Y: YjsModuleLike, tableLines: string[]): YXmlElementLike {
  const headerTexts = splitGfmTableRow(tableLines[0]!);
  const aligns: TableAlign[] = splitGfmTableRow(tableLines[1]!).map((c) =>
    c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null
  );
  const colCount = Math.max(headerTexts.length, aligns.length);

  const tableEl = new Y.XmlElement('table') as YXmlElementLike;
  const rowEls: YXmlElementLike[] = [];

  const headerRow = new Y.XmlElement('tableRow') as YXmlElementLike;
  const headerCells: YXmlElementLike[] = [];
  for (let c = 0; c < colCount; c++) {
    const th = new Y.XmlElement('tableHeader') as YXmlElementLike;
    if (aligns[c]) th.setAttribute('align', aligns[c]!);
    appendInlineMarkdown(Y, th, headerTexts[c] ?? '');
    headerCells.push(th);
  }
  headerRow.insert(0, headerCells);
  rowEls.push(headerRow);

  for (let r = 2; r < tableLines.length; r++) {
    const rowTexts = splitGfmTableRow(tableLines[r]!);
    const tr = new Y.XmlElement('tableRow') as YXmlElementLike;
    const tdCells: YXmlElementLike[] = [];
    for (let c = 0; c < colCount; c++) {
      const td = new Y.XmlElement('tableCell') as YXmlElementLike;
      if (aligns[c]) td.setAttribute('align', aligns[c]!);
      appendInlineMarkdown(Y, td, rowTexts[c] ?? '');
      tdCells.push(td);
    }
    tr.insert(0, tdCells);
    rowEls.push(tr);
  }
  tableEl.insert(0, rowEls);
  return tableEl;
}

function isSpecialBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx]!;
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^(#{1,6}\s+|`{3,}|~{3,}|\s*>\s?|\s*[-*+]\s+|\s*\d+\.\s+|(?:---+|\*\*\*+|___+)\s*$)/.test(line)) return true;
  if (/^\$\$/.test(trimmed) || /^!\[\[[^[\]\n]+\]\]$/.test(trimmed) || STANDALONE_IMAGE_RE.test(trimmed)) return true;
  return trimmed.includes('|') && idx + 1 < lines.length && isGfmTableDividerLine(lines[idx + 1]!);
}

export function buildAcademicXmlBlocks(Y: YjsModuleLike, md: string): YXmlElementLike[] {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out: YXmlElementLike[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) { i += 1; continue; }

    const fence = /^(`{3,}|~{3,})([\w-]*)\s*$/.exec(trimmed);
    if (fence) {
      const fenceMarker = fence[1]!;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith(fenceMarker)) { codeLines.push(lines[i]!); i += 1; }
      if (i < lines.length) i += 1;
      const el = new Y.XmlElement('codeBlock') as YXmlElementLike;
      if (fence[2]) el.setAttribute('language', fence[2]);
      el.insert(0, [new Y.XmlText(codeLines.join('\n')) as YXmlTextLike]);
      out.push(el);
      continue;
    }

    if (/^\$\$/.test(trimmed)) {
      const singleMath = /^\$\$(.+?)\$\$$/.exec(trimmed);
      if (singleMath) {
        const el = new Y.XmlElement('blockMath') as YXmlElementLike;
        el.setAttribute('latex', singleMath[1]!.trim());
        out.push(el);
        i += 1;
        continue;
      }
      if (trimmed === '$$') {
        let closeIdx = i + 1;
        while (closeIdx < lines.length && lines[closeIdx]!.trim() !== '$$') closeIdx += 1;
        if (closeIdx < lines.length) {
          const el = new Y.XmlElement('blockMath') as YXmlElementLike;
          el.setAttribute('latex', lines.slice(i + 1, closeIdx).join('\n').trim());
          out.push(el);
          i = closeIdx + 1;
          continue;
        }
      }
    }

    const standaloneImg = STANDALONE_IMAGE_RE.exec(trimmed);
    if (standaloneImg) {
      const p = new Y.XmlElement('paragraph') as YXmlElementLike;
      const imgEl = new Y.XmlElement('image') as YXmlElementLike;
      imgEl.setAttribute('src', standaloneImg[2]!.trim());
      imgEl.setAttribute('alt', standaloneImg[1]!.replace(/\\\]/g, ']'));
      if (standaloneImg[3]) imgEl.setAttribute('title', standaloneImg[3].replace(/\\"/g, '"'));
      p.insert(0, [imgEl]);
      out.push(p);
      i += 1;
      continue;
    }

    const transMatch = /^!\[\[([^[\]\n]+)\]\]$/.exec(trimmed);
    if (transMatch) {
      const transEl = new Y.XmlElement('transclusion') as YXmlElementLike;
      transEl.setAttribute('raw', transMatch[1]!.trim());
      out.push(transEl);
      i += 1;
      continue;
    }

    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
      out.push(new Y.XmlElement('horizontalRule') as YXmlElementLike);
      i += 1;
      continue;
    }

    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const el = new Y.XmlElement('heading') as YXmlElementLike;
      el.setAttribute('level', h[1]!.length as unknown as string);
      appendInlineMarkdown(Y, el, h[2]!.trim());
      out.push(el);
      i += 1;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const calloutStart = /^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+(.*))?$/i.exec(line);
      if (calloutStart) {
        const kind = normalizeAcademicCalloutType(calloutStart[1]);
        const title = (calloutStart[2] ?? '').trim();
        const bodyLines: string[] = [];
        i += 1;
        while (i < lines.length && /^\s*>/.test(lines[i]!)) { bodyLines.push(lines[i]!.replace(/^\s*> ?/, '')); i += 1; }
        const calloutEl = new Y.XmlElement('callout') as YXmlElementLike;
        calloutEl.setAttribute('calloutType', kind);
        calloutEl.setAttribute('title', title);
        const innerBlocks = buildAcademicXmlBlocks(Y, bodyLines.join('\n'));
        calloutEl.insert(0, innerBlocks.length > 0 ? innerBlocks : [new Y.XmlElement('paragraph') as YXmlElementLike]);
        out.push(calloutEl);
        continue;
      }
      const qLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) { qLines.push(lines[i]!.replace(/^\s*>\s?/, '')); i += 1; }
      const bq = new Y.XmlElement('blockquote') as YXmlElementLike;
      const inner = buildAcademicXmlBlocks(Y, qLines.join('\n'));
      if (inner.length > 0) bq.insert(0, inner);
      out.push(bq);
      continue;
    }

    if (trimmed.includes('|') && i + 1 < lines.length && isGfmTableDividerLine(lines[i + 1]!)) {
      const tableLines: string[] = [lines[i]!, lines[i + 1]!];
      i += 2;
      while (i < lines.length && lines[i]!.trim().includes('|') && lines[i]!.trim().length > 0) {
        tableLines.push(lines[i]!);
        i += 1;
      }
      out.push(buildTableXmlElement(Y, tableLines));
      continue;
    }

    if (/^\s*[-*+]\s+\[[ xX]\]\s+/.test(line)) {
      const list = new Y.XmlElement('taskList') as YXmlElementLike;
      const items: YXmlElementLike[] = [];
      while (i < lines.length && /^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[i]!)) {
        const m = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(lines[i]!)!;
        const li = new Y.XmlElement('taskItem') as YXmlElementLike;
        li.setAttribute('checked', (m[1]!.toLowerCase() === 'x') as unknown as string);
        const p = new Y.XmlElement('paragraph') as YXmlElementLike;
        appendInlineMarkdown(Y, p, m[2]!);
        li.insert(0, [p]);
        items.push(li);
        i += 1;
      }
      if (items.length > 0) list.insert(0, items);
      out.push(list);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const list = new Y.XmlElement('bulletList') as YXmlElementLike;
      const items: YXmlElementLike[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!) && !/^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[i]!)) {
        const li = new Y.XmlElement('listItem') as YXmlElementLike;
        const p = new Y.XmlElement('paragraph') as YXmlElementLike;
        appendInlineMarkdown(Y, p, lines[i]!.replace(/^\s*[-*+]\s+/, ''));
        li.insert(0, [p]);
        items.push(li);
        i += 1;
      }
      if (items.length > 0) list.insert(0, items);
      out.push(list);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const list = new Y.XmlElement('orderedList') as YXmlElementLike;
      const items: YXmlElementLike[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        const li = new Y.XmlElement('listItem') as YXmlElementLike;
        const p = new Y.XmlElement('paragraph') as YXmlElementLike;
        appendInlineMarkdown(Y, p, lines[i]!.replace(/^\s*\d+\.\s+/, ''));
        li.insert(0, [p]);
        items.push(li);
        i += 1;
      }
      if (items.length > 0) list.insert(0, items);
      out.push(list);
      continue;
    }

    const para: string[] = [line];
    i += 1;
    while (i < lines.length && !isSpecialBlockStart(lines, i)) { para.push(lines[i]!); i += 1; }
    const p = new Y.XmlElement('paragraph') as YXmlElementLike;
    appendInlineMarkdown(Y, p, para.join('\n'));
    out.push(p);
  }
  return out;
}

export function reconcileAcademicYjsToMarkdown(
  Y: YjsModuleLike,
  updates: ReadonlyArray<Uint8Array>,
  snapshot?: Uint8Array | null
): ReconciledYjsDocument | null {
  const hasSnapshot = Boolean(snapshot && snapshot.byteLength > 0);
  if (!hasSnapshot && (!updates || updates.length === 0)) return null;

  const doc = new Y.Doc() as YDocLike;
  try {
    let appliedAny = false;
    if (snapshot && snapshot.byteLength > 0) {
      try { Y.applyUpdate(doc, snapshot); appliedAny = true; } catch { /* ignore */ }
    }
    for (const upd of updates ?? []) {
      if (!upd || upd.byteLength === 0) continue;
      try { Y.applyUpdate(doc, upd); appliedAny = true; } catch { /* ignore */ }
    }
    if (!appliedAny) return null;

    const contentMd = serializeAcademicXmlFragment(Y, doc.getXmlFragment('content'));
    if (!contentMd) return null;

    const plainText = markdownToPlainText(contentMd);
    const firstLine = (contentMd.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '')
      .replace(/^#+\s*/, '')
      .replace(/^>\s*(?:\[![A-Z]+\]\s*)?/i, '')
      .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
      .trim()
      .slice(0, 120);

    return { contentMd, plainText, title: firstLine || '未命名卡片' };
  } finally {
    doc.destroy();
  }
}

export function buildAcademicMarkdownYjsUpdate(
  Y: YjsModuleLike,
  existingUpdates: ReadonlyArray<Uint8Array>,
  nextMarkdown: string,
  opts?: { snapshot?: Uint8Array | null; origin?: string }
): Uint8Array {
  const doc = new Y.Doc() as YDocLike;
  try {
    if (opts?.snapshot && opts.snapshot.byteLength > 0) {
      try { Y.applyUpdate(doc, opts.snapshot); } catch { /* ignore */ }
    }
    for (const upd of existingUpdates ?? []) {
      if (!upd || upd.byteLength === 0) continue;
      try { Y.applyUpdate(doc, upd); } catch { /* ignore */ }
    }
    const beforeState = Y.encodeStateVector(doc);
    doc.transact(() => {
      const frag = doc.getXmlFragment('content');
      if (frag.length > 0) frag.delete(0, frag.length);
      const nextBlocks = buildAcademicXmlBlocks(Y, nextMarkdown);
      frag.insert(0, nextBlocks.length > 0 ? nextBlocks : [new Y.XmlElement('paragraph') as YXmlElementLike]);
    }, opts?.origin ?? 'markdown-sync');
    return Y.encodeStateAsUpdate(doc, beforeState);
  } finally {
    doc.destroy();
  }
}

export function compactAcademicYjsUpdates(
  Y: YjsModuleLike,
  snapshot: Uint8Array | null | undefined,
  updates: ReadonlyArray<Uint8Array>
): Uint8Array | null {
  const valid: Uint8Array[] = [];
  if (snapshot && snapshot.byteLength > 0) valid.push(snapshot);
  for (const upd of updates ?? []) {
    if (upd && upd.byteLength > 0) valid.push(upd);
  }
  if (valid.length === 0) return null;
  if (valid.length === 1) return valid[0]!;

  if (typeof Y.mergeUpdates === 'function') {
    try { return Y.mergeUpdates(valid); } catch { /* fallback to Doc merge */ }
  }
  const doc = new Y.Doc() as YDocLike;
  try {
    let applied = false;
    for (const upd of valid) {
      try { Y.applyUpdate(doc, upd); applied = true; } catch { /* skip bad chunk */ }
    }
    return applied ? Y.encodeStateAsUpdate(doc) : null;
  } finally {
    doc.destroy();
  }
}

export interface BoundAcademicYjsCodec {
  reconcileYjsUpdatesToMarkdown: (updates: ReadonlyArray<Uint8Array>, snapshot?: Uint8Array | null) => ReconciledYjsDocument | null;
  buildMarkdownYjsUpdate: (existingUpdates: ReadonlyArray<Uint8Array>, nextMarkdown: string, opts?: { snapshot?: Uint8Array | null; origin?: string }) => Uint8Array;
  compactYjsUpdates: (snapshot: Uint8Array | null | undefined, updates: ReadonlyArray<Uint8Array>) => Uint8Array | null;
  serializeXmlFragment: (fragment: YXmlFragmentLike) => string;
  buildXmlBlocks: (markdown: string) => YXmlElementLike[];
}

export function createAcademicYjsCodec(Y: YjsModuleLike): BoundAcademicYjsCodec {
  return {
    reconcileYjsUpdatesToMarkdown: (updates, snapshot) => reconcileAcademicYjsToMarkdown(Y, updates, snapshot),
    buildMarkdownYjsUpdate: (existingUpdates, nextMarkdown, opts) => buildAcademicMarkdownYjsUpdate(Y, existingUpdates, nextMarkdown, opts),
    compactYjsUpdates: (snapshot, updates) => compactAcademicYjsUpdates(Y, snapshot, updates),
    serializeXmlFragment: (fragment) => serializeAcademicXmlFragment(Y, fragment),
    buildXmlBlocks: (markdown) => buildAcademicXmlBlocks(Y, markdown)
  };
}

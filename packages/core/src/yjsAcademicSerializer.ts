/**
 * ProseMirror Yjs `XmlFragment('content')` -> Markdown serializer & structural Yjs types (`v0.6.0`).
 */

export interface ReconciledYjsDocument {
  contentMd: string;
  plainText: string;
  title: string;
}

export interface YDeltaOpLike {
  insert?: unknown;
  attributes?: Record<string, unknown>;
}

export interface YXmlTextLike {
  toDelta(): YDeltaOpLike[];
  applyDelta(delta: Array<{ insert: string; attributes?: Record<string, unknown> }>): void;
  toString(): string;
}

export interface YXmlElementLike {
  readonly nodeName: string;
  readonly length: number;
  getAttribute(name: string): unknown;
  setAttribute(name: string, value: string): void;
  insert(index: number, content: ReadonlyArray<YXmlElementLike | YXmlTextLike>): void;
  delete(index: number, length: number): void;
  toArray(): unknown[];
}

export interface YXmlFragmentLike {
  readonly length: number;
  insert(index: number, content: ReadonlyArray<YXmlElementLike | YXmlTextLike>): void;
  delete(index: number, length: number): void;
  toArray(): unknown[];
}

export interface YDocLike {
  getXmlFragment(name: string): YXmlFragmentLike;
  transact(fn: () => void, origin?: unknown): void;
  destroy(): void;
}

export interface YjsModuleLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Doc: new () => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  XmlElement: new (nodeName?: string) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  XmlText: new (text?: string) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  applyUpdate(doc: any, update: Uint8Array, transactionOrigin?: unknown): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  encodeStateVector(doc: any): Uint8Array;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  encodeStateAsUpdate(doc: any, encodedTargetStateVector?: Uint8Array): Uint8Array;
  mergeUpdates?: (updates: Uint8Array[]) => Uint8Array;
}

export type TableAlign = 'left' | 'center' | 'right' | null;

const CALLOUT_TYPES = new Set(['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']);

export function normalizeAcademicCalloutType(raw: unknown): string {
  const upper = String(raw ?? 'NOTE').trim().toUpperCase();
  return CALLOUT_TYPES.has(upper) ? upper : 'NOTE';
}

function normalizeTableAlign(raw: unknown): TableAlign {
  const lower = String(raw ?? '').trim().toLowerCase();
  return lower === 'left' || lower === 'center' || lower === 'right' ? lower : null;
}

function isXmlText(Y: YjsModuleLike, node: unknown): node is YXmlTextLike {
  return (
    node instanceof Y.XmlText ||
    Boolean(
      node &&
        typeof node === 'object' &&
        typeof (node as YXmlTextLike).toDelta === 'function' &&
        !('nodeName' in node)
    )
  );
}

function isXmlElement(Y: YjsModuleLike, node: unknown): node is YXmlElementLike {
  return (
    node instanceof Y.XmlElement ||
    Boolean(
      node &&
        typeof node === 'object' &&
        typeof (node as YXmlElementLike).nodeName === 'string' &&
        typeof (node as YXmlElementLike).toArray === 'function'
    )
  );
}

function serializeXmlTextNode(node: YXmlTextLike): string {
  let out = '';
  for (const op of node.toDelta()) {
    if (typeof op.insert !== 'string') continue;
    let chunk = op.insert;
    const attrs = op.attributes ?? {};
    if (attrs.code) {
      const fence = chunk.includes('`') ? '``' : '`';
      const pad = chunk.startsWith('`') || chunk.endsWith('`') ? ' ' : '';
      chunk = `${fence}${pad}${chunk}${pad}${fence}`;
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

function serializeImageElement(el: YXmlElementLike): string {
  const src = String(el.getAttribute('data-markdown-src') ?? el.getAttribute('src') ?? '').trim();
  if (!src) return '';
  const alt = String(el.getAttribute('alt') ?? '').replace(/\]/g, '\\]');
  const rawTitle = el.getAttribute('title');
  const title = rawTitle !== null && rawTitle !== undefined ? String(rawTitle).trim() : '';
  return title ? `![${alt}](${src} "${title.replace(/"/g, '\\"')}")` : `![${alt}](${src})`;
}

function serializeTransclusionElement(el: YXmlElementLike): string {
  const raw = String(
    el.getAttribute('raw') ?? el.getAttribute('target') ?? el.getAttribute('src') ?? ''
  ).trim();
  if (!raw) return '';
  if (raw.startsWith('![[') && raw.endsWith(']]')) return raw;
  const inner = raw.replace(/^!?\[\[/, '').replace(/\]\]$/, '').trim();
  return inner ? `![[${inner}]]` : '';
}

function serializeInlineChildren(Y: YjsModuleLike, el: YXmlElementLike): string {
  const parts: string[] = [];
  for (const child of el.toArray()) {
    if (isXmlText(Y, child)) {
      parts.push(serializeXmlTextNode(child));
    } else if (isXmlElement(Y, child)) {
      const name = child.nodeName;
      if (name === 'hardBreak') parts.push('\n');
      else if (name === 'inlineMath') {
        const latex = String(child.getAttribute('latex') ?? '').trim();
        if (latex) parts.push(`$${latex}$`);
      } else if (name === 'image' || name === 'cureImage') {
        const imgMd = serializeImageElement(child);
        if (imgMd) parts.push(imgMd);
      } else if (name === 'transclusion' || name === 'transclusionBlock') {
        const trMd = serializeTransclusionElement(child);
        if (trMd) parts.push(trMd);
      } else {
        parts.push(serializeInlineChildren(Y, child));
      }
    }
  }
  return parts.join('');
}

function serializeTableElement(Y: YjsModuleLike, tableNode: YXmlElementLike): string {
  const rows: Array<Array<{ text: string; align: TableAlign }>> = [];
  for (const rowChild of tableNode.toArray()) {
    if (!isXmlElement(Y, rowChild)) continue;
    if (rowChild.nodeName !== 'tableRow' && rowChild.nodeName !== 'cureTableRow') continue;
    const rowCells: Array<{ text: string; align: TableAlign }> = [];
    for (const cellChild of rowChild.toArray()) {
      if (!isXmlElement(Y, cellChild)) continue;
      if (!['tableHeader', 'tableCell', 'cureTableHeader', 'cureTableCell'].includes(cellChild.nodeName)) {
        continue;
      }
      const align = normalizeTableAlign(cellChild.getAttribute('align'));
      const cellText = serializeInlineChildren(Y, cellChild).replace(/\r?\n+/g, ' ').trim();
      rowCells.push({ text: cellText.replace(/(?<!\\)\|/g, '\\|'), align });
    }
    if (rowCells.length > 0) rows.push(rowCells);
  }
  if (rows.length === 0) return '';
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  const aligns: TableAlign[] = Array.from(
    { length: colCount },
    (_, c) => rows[0]?.[c]?.align ?? rows[1]?.[c]?.align ?? null
  );
  const headerCells = Array.from({ length: colCount }, (_, c) => rows[0]?.[c]?.text ?? '');
  const dividerCells = aligns.map((a) =>
    a === 'left' ? ':---' : a === 'center' ? ':---:' : a === 'right' ? '---:' : '---'
  );
  const lines = [`| ${headerCells.join(' | ')} |`, `| ${dividerCells.join(' | ')} |`];
  for (let r = 1; r < rows.length; r++) {
    lines.push(`| ${Array.from({ length: colCount }, (_, c) => rows[r]?.[c]?.text ?? '').join(' | ')} |`);
  }
  return lines.join('\n');
}

function serializeXmlBlock(Y: YjsModuleLike, node: unknown, depth = 0): string {
  if (isXmlText(Y, node)) return serializeXmlTextNode(node);
  if (!isXmlElement(Y, node)) return '';

  const name = node.nodeName;
  const indent = '  '.repeat(depth);

  if (name === 'heading') {
    const rawLevel = Number(node.getAttribute('level') ?? 2);
    const level = Math.max(1, Math.min(6, Number.isFinite(rawLevel) ? rawLevel : 2));
    return `${'#'.repeat(level)} ${serializeInlineChildren(Y, node).trim()}`.trimEnd();
  }
  if (name === 'paragraph') return serializeInlineChildren(Y, node);
  if (name === 'image' || name === 'cureImage') return serializeImageElement(node);
  if (name === 'transclusion' || name === 'transclusionBlock') return serializeTransclusionElement(node);
  if (name === 'blockMath') {
    const latex = String(node.getAttribute('latex') ?? '').trim();
    return latex ? `$$\n${latex}\n$$` : '';
  }
  if (name === 'callout') {
    const kind = normalizeAcademicCalloutType(node.getAttribute('calloutType') ?? node.getAttribute('kind'));
    const title = String(node.getAttribute('title') ?? '').trim();
    const header = `> [!${kind}]${title ? ` ${title}` : ''}`;
    const inner = node.toArray().map((c) => serializeXmlBlock(Y, c, depth)).filter((s) => s.trim().length > 0).join('\n\n');
    if (!inner) return header;
    return `${header}\n${inner.split('\n').map((l) => (l.trim().length > 0 ? `> ${l}` : '>')).join('\n')}`;
  }
  if (name === 'table' || name === 'cureTable') return serializeTableElement(Y, node);
  if (name === 'blockquote') {
    const inner = node.toArray().map((c) => serializeXmlBlock(Y, c, depth)).filter((s) => s.length > 0).join('\n\n');
    return inner.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n');
  }
  if (name === 'codeBlock') {
    const lang = String(node.getAttribute('language') ?? '').trim();
    const code = serializeInlineChildren(Y, node);
    const fence = code.includes('```') ? '~~~~' : '```';
    return `${fence}${lang}\n${code}\n${fence}`;
  }
  if (name === 'horizontalRule') return '---';
  if (name === 'bulletList' || name === 'orderedList' || name === 'taskList') {
    const lines: string[] = [];
    node.toArray().forEach((item, idx) => {
      if (!isXmlElement(Y, item)) return;
      const checked: unknown = item.getAttribute('checked');
      const marker =
        name === 'orderedList'
          ? `${idx + 1}. `
          : name === 'taskList'
            ? checked === true || checked === 'true'
              ? '- [x] '
              : '- [ ] '
            : '- ';
      const itemBlocks = item.toArray().map((child) =>
        isXmlElement(Y, child) && ['bulletList', 'orderedList', 'taskList'].includes(child.nodeName)
          ? serializeXmlBlock(Y, child, depth + 1)
          : serializeXmlBlock(Y, child, depth)
      );
      lines.push(`${indent}${marker}${itemBlocks[0] ?? ''}`);
      for (const extra of itemBlocks.slice(1).filter(Boolean)) lines.push(extra);
    });
    return lines.join('\n');
  }
  return serializeInlineChildren(Y, node);
}

export function serializeAcademicXmlFragment(Y: YjsModuleLike, fragment: YXmlFragmentLike): string {
  if (!fragment || fragment.length === 0) return '';
  return fragment
    .toArray()
    .map((node) => serializeXmlBlock(Y, node, 0))
    .filter((s) => s.trim().length > 0)
    .join('\n\n')
    .trim();
}

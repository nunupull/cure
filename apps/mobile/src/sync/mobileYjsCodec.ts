/**
 * Browser-native Yjs CRDT <-> Markdown helpers for Cure Mobile Cloud Sync.
 * Keeps mobile Yjs documents 100% wire-compatible with Cure Desktop's TipTap XmlFragment `content`.
 */

import * as Y from 'yjs';
import { base64ToBytes, bytesToBase64 } from '@cure/sync-protocol';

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

function serializeInlineChildren(el: Y.XmlElement): string {
  return el
    .toArray()
    .map((child) => {
      if (child instanceof Y.XmlText) return serializeXmlText(child);
      if (child instanceof Y.XmlElement) {
        return child.nodeName === 'hardBreak' ? '\n' : serializeInlineChildren(child);
      }
      return '';
    })
    .join('');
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

function appendInlineMd(target: Y.XmlElement, text: string): void {
  const ops: Array<{ insert: string; attributes?: Record<string, unknown> }> = [];
  const tokenRe = /(`[^`\n]+`|==[^=\n]+==|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g;
  let cursor = 0;
  const push = (str: string, attrs?: Record<string, unknown>) => {
    if (!str) return;
    ops.push(attrs ? { insert: str, attributes: attrs } : { insert: str });
  };
  for (const m of text.matchAll(tokenRe)) {
    const idx = m.index ?? 0;
    if (idx > cursor) push(text.slice(cursor, idx));
    const raw = m[0];
    if (raw.startsWith('`')) push(raw.slice(1, -1), { code: {} });
    else if (raw.startsWith('==')) push(raw.slice(2, -2), { highlight: {} });
    else if (raw.startsWith('**')) push(raw.slice(2, -2), { bold: {} });
    else if (raw.startsWith('~~')) push(raw.slice(2, -2), { strike: {} });
    else if (raw.startsWith('*')) push(raw.slice(1, -1), { italic: {} });
    cursor = idx + raw.length;
  }
  if (cursor < text.length) push(text.slice(cursor));
  if (ops.length > 0) {
    const t = new Y.XmlText();
    t.applyDelta(ops);
    target.insert(0, [t]);
  }
}

function buildBlocks(md: string): Y.XmlElement[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: Y.XmlElement[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = /^```([\w-]*)\s*$/.exec(line.trim());
    if (fence) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const el = new Y.XmlElement('codeBlock');
      if (fence[1]) el.setAttribute('language', fence[1]);
      el.insert(0, [new Y.XmlText(codeLines.join('\n'))]);
      out.push(el);
      continue;
    }
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(line.trim())) {
      out.push(new Y.XmlElement('horizontalRule'));
      i += 1;
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const el = new Y.XmlElement('heading');
      el.setAttribute('level', h[1]!.length as unknown as string);
      appendInlineMd(el, h[2]!.trim());
      out.push(el);
      i += 1;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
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
    const para: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !/^(#{1,6}\s+|```|\s*>\s?|\s*[-*+]\s+|\s*\d+\.\s+|(?:---+|\*\*\*+|___+)\s*$)/.test(lines[i]!)
    ) {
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

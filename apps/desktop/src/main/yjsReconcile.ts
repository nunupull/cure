/**
 * Reconciles persisted Yjs CRDT updates (Tiptap ProseMirror XmlFragment `content`)
 * into deterministic Markdown, plain text, and fallback title in the main process,
 * preventing concurrent multi-device edits from being clobbered by LWW `contentMd` fields.
 */

import * as Y from 'yjs';
import { markdownToPlainText } from '@cure/core';

export interface ReconciledYjsDocument {
  contentMd: string;
  plainText: string;
  title: string;
}

interface DeltaOp {
  insert?: unknown;
  attributes?: Record<string, unknown>;
}

function serializeXmlText(node: Y.XmlText): string {
  const delta = node.toDelta() as DeltaOp[];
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
  const parts: string[] = [];
  for (const child of el.toArray()) {
    if (child instanceof Y.XmlText) {
      parts.push(serializeXmlText(child));
    } else if (child instanceof Y.XmlElement) {
      if (child.nodeName === 'hardBreak') {
        parts.push('\n');
      } else {
        parts.push(serializeInlineChildren(child));
      }
    }
  }
  return parts.join('');
}

function serializeBlock(node: unknown, listDepth = 0): string {
  if (node instanceof Y.XmlText) {
    return serializeXmlText(node);
  }
  if (!(node instanceof Y.XmlElement)) {
    return '';
  }

  const name = node.nodeName;
  const indent = '  '.repeat(listDepth);

  if (name === 'heading') {
    const rawLevel = Number(node.getAttribute('level') ?? 2);
    const level = Math.max(1, Math.min(6, Number.isFinite(rawLevel) ? rawLevel : 2));
    return `${'#'.repeat(level)} ${serializeInlineChildren(node).trim()}`.trimEnd();
  }

  if (name === 'paragraph') {
    return serializeInlineChildren(node);
  }

  if (name === 'blockquote') {
    const inner = node
      .toArray()
      .map((c) => serializeBlock(c, listDepth))
      .filter((s) => s.length > 0)
      .join('\n\n');
    return inner
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
  }

  if (name === 'codeBlock') {
    const lang = String(node.getAttribute('language') ?? '').trim();
    const code = serializeInlineChildren(node);
    return `\`\`\`${lang}\n${code}\n\`\`\``;
  }

  if (name === 'horizontalRule') {
    return '---';
  }

  if (name === 'bulletList' || name === 'orderedList' || name === 'taskList') {
    const items = node.toArray();
    const lines: string[] = [];
    items.forEach((item, idx) => {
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
      const itemBlocks = item.toArray().map((child) => {
        if (
          child instanceof Y.XmlElement &&
          (child.nodeName === 'bulletList' ||
            child.nodeName === 'orderedList' ||
            child.nodeName === 'taskList')
        ) {
          return serializeBlock(child, listDepth + 1);
        }
        return serializeBlock(child, listDepth);
      });
      const first = itemBlocks[0] ?? '';
      const rest = itemBlocks.slice(1).filter(Boolean);
      lines.push(`${indent}${marker}${first}`);
      for (const extra of rest) {
        lines.push(extra);
      }
    });
    return lines.join('\n');
  }

  return serializeInlineChildren(node);
}

export function reconcileYjsUpdatesToMarkdown(
  updates: ReadonlyArray<Uint8Array>
): ReconciledYjsDocument | null {
  if (!updates || updates.length === 0) return null;
  const doc = new Y.Doc();
  try {
    let appliedAny = false;
    for (const upd of updates) {
      if (!upd || upd.byteLength === 0) continue;
      try {
        Y.applyUpdate(doc, upd);
        appliedAny = true;
      } catch {
        // Ignore single malformed update delta
      }
    }
    if (!appliedAny) return null;

    const frag = doc.getXmlFragment('content');
    if (frag.length === 0) return null;

    const blocks = frag
      .toArray()
      .map((node) => serializeBlock(node, 0))
      .filter((s) => s.trim().length > 0);
    if (blocks.length === 0) return null;

    const contentMd = blocks.join('\n\n').trim();
    if (!contentMd) return null;

    const plainText = markdownToPlainText(contentMd);
    const firstLine = (contentMd.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '')
      .replace(/^#+\s*/, '')
      .replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
      .trim()
      .slice(0, 120);

    return {
      contentMd,
      plainText,
      title: firstLine || '未命名卡片'
    };
  } finally {
    doc.destroy();
  }
}

function appendInlineMarkdown(target: Y.XmlElement, text: string): void {
  const ops: Array<{ insert: string; attributes?: Record<string, unknown> }> = [];
  const tokenRe = /(`[^`\n]+`|==[^=\n]+==|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*)/g;
  let cursor = 0;
  const push = (str: string, attrs?: Record<string, unknown>) => {
    if (!str) return;
    ops.push(attrs ? { insert: str, attributes: attrs } : { insert: str });
  };
  for (const match of text.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      push(text.slice(cursor, idx));
    }
    const raw = match[0];
    if (raw.startsWith('`') && raw.endsWith('`')) {
      push(raw.slice(1, -1), { code: {} });
    } else if (raw.startsWith('==') && raw.endsWith('==')) {
      push(raw.slice(2, -2), { highlight: {} });
    } else if (raw.startsWith('**') && raw.endsWith('**')) {
      push(raw.slice(2, -2), { bold: {} });
    } else if (raw.startsWith('~~') && raw.endsWith('~~')) {
      push(raw.slice(2, -2), { strike: {} });
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      push(raw.slice(1, -1), { italic: {} });
    }
    cursor = idx + raw.length;
  }
  if (cursor < text.length) {
    push(text.slice(cursor));
  }
  if (ops.length > 0) {
    const xmlText = new Y.XmlText();
    xmlText.applyDelta(ops);
    target.insert(0, [xmlText]);
  }
}

function buildXmlBlocksFromMarkdown(md: string): Y.XmlElement[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const blocks: Y.XmlElement[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = /^```([\w-]*)\s*$/.exec(line.trim());
    if (fence) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeEl = new Y.XmlElement('codeBlock');
      if (fence[1]) codeEl.setAttribute('language', fence[1]);
      codeEl.insert(0, [new Y.XmlText(codeLines.join('\n'))]);
      blocks.push(codeEl);
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(line.trim())) {
      blocks.push(new Y.XmlElement('horizontalRule'));
      i += 1;
      continue;
    }

    // ATX heading
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const hEl = new Y.XmlElement('heading');
      hEl.setAttribute('level', heading[1]!.length as unknown as string);
      appendInlineMarkdown(hEl, heading[2]!.trim());
      blocks.push(hEl);
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const bq = new Y.XmlElement('blockquote');
      const inner = buildXmlBlocksFromMarkdown(quoteLines.join('\n'));
      if (inner.length > 0) bq.insert(0, inner);
      blocks.push(bq);
      continue;
    }

    // Task list
    if (/^\s*[-*+]\s+\[[ xX]\]\s+/.test(line)) {
      const list = new Y.XmlElement('taskList');
      const items: Y.XmlElement[] = [];
      while (i < lines.length && /^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[i]!)) {
        const m = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(lines[i]!)!;
        const item = new Y.XmlElement('taskItem');
        item.setAttribute('checked', (m[1]!.toLowerCase() === 'x') as unknown as string);
        const p = new Y.XmlElement('paragraph');
        appendInlineMarkdown(p, m[2]!);
        item.insert(0, [p]);
        items.push(item);
        i += 1;
      }
      if (items.length > 0) list.insert(0, items);
      blocks.push(list);
      continue;
    }

    // Bullet list
    if (/^\s*[-*+]\s+/.test(line)) {
      const list = new Y.XmlElement('bulletList');
      const items: Y.XmlElement[] = [];
      while (
        i < lines.length &&
        /^\s*[-*+]\s+/.test(lines[i]!) &&
        !/^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[i]!)
      ) {
        const text = lines[i]!.replace(/^\s*[-*+]\s+/, '');
        const item = new Y.XmlElement('listItem');
        const p = new Y.XmlElement('paragraph');
        appendInlineMarkdown(p, text);
        item.insert(0, [p]);
        items.push(item);
        i += 1;
      }
      if (items.length > 0) list.insert(0, items);
      blocks.push(list);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const list = new Y.XmlElement('orderedList');
      const items: Y.XmlElement[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        const text = lines[i]!.replace(/^\s*\d+\.\s+/, '');
        const item = new Y.XmlElement('listItem');
        const p = new Y.XmlElement('paragraph');
        appendInlineMarkdown(p, text);
        item.insert(0, [p]);
        items.push(item);
        i += 1;
      }
      if (items.length > 0) list.insert(0, items);
      blocks.push(list);
      continue;
    }

    // Paragraph (join contiguous plain lines)
    const paraLines: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !/^(#{1,6}\s+|```|\s*>\s?|\s*[-*+]\s+|\s*\d+\.\s+|(?:---+|\*\*\*+|___+)\s*$)/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    const p = new Y.XmlElement('paragraph');
    appendInlineMarkdown(p, paraLines.join('\n'));
    blocks.push(p);
  }

  return blocks;
}

/**
 * Generates an incremental Yjs CRDT update representing `nextMarkdown` on top of `existingUpdates`.
 * Preserves existing client clock causality so open desktop TipTap editors receive live updates
 * in-place via `Y.applyUpdate` instead of losing their Y.Doc binding or overwriting edits.
 */
export function buildMarkdownYjsUpdate(
  existingUpdates: ReadonlyArray<Uint8Array>,
  nextMarkdown: string
): Uint8Array {
  const doc = new Y.Doc();
  try {
    for (const upd of existingUpdates) {
      if (!upd || upd.byteLength === 0) continue;
      try {
        Y.applyUpdate(doc, upd);
      } catch {
        // ignore malformed historical chunk
      }
    }
    const beforeState = Y.encodeStateVector(doc);
    doc.transact(() => {
      const frag = doc.getXmlFragment('content');
      if (frag.length > 0) {
        frag.delete(0, frag.length);
      }
      const nextBlocks = buildXmlBlocksFromMarkdown(nextMarkdown);
      if (nextBlocks.length > 0) {
        frag.insert(0, nextBlocks);
      } else {
        frag.insert(0, [new Y.XmlElement('paragraph')]);
      }
    }, 'mobile-sync');
    return Y.encodeStateAsUpdate(doc, beforeState);
  } finally {
    doc.destroy();
  }
}

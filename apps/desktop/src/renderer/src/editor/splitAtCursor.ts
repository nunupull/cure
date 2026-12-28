/**
 * Lossless ProseMirror AST card splitter & causal Yjs persistence orchestrator for `Ctrl/Cmd + Shift + Enter`.
 * Eliminates raw Markdown ratio slicing and prevents CRDT ghost resurrection or `<360ms` undo data loss.
 */
import { extractTitleFromMarkdown, markdownToPlainText } from '@cure/core';
import type { Editor } from '@tiptap/core';
import { DOMSerializer, type Fragment, type Node as PMNode, type Schema } from '@tiptap/pm/model';
import { parseHTML } from 'linkedom';
import * as Y from 'yjs';
import { htmlToMarkdown } from './markdownCodec';

const INDIVISIBLE_TOP_BLOCKS = new Set(['table', 'codeBlock', 'blockMath', 'transclusion']);
const INLINE_PROTECTED_SPAN_PATTERNS: readonly RegExp[] = [
  /!?\[\[[^\[\]\n]+\]\]/g,
  /\[@[^\[\]\n]+\]/g,
  /!?\[[^\[\]\n]*\]\([^)\n]+\)/g
];

export function snapSplitOffsetOutsideInlineTokens(parentText: string, offset: number): number {
  if (!parentText || offset <= 0 || offset >= parentText.length) return offset;
  for (const pat of INLINE_PROTECTED_SPAN_PATTERNS) {
    const re = new RegExp(pat.source, pat.flags);
    for (const m of parentText.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (offset > start && offset < end) return offset - start <= end - offset ? start : end;
    }
  }
  return offset;
}

export function resolveSafeProseMirrorSplitPos(doc: PMNode, rawPos: number): number {
  const clamped = Math.max(0, Math.min(doc.content.size, rawPos));
  const $pos = doc.resolve(clamped);
  if ($pos.depth >= 1) {
    for (let d = 1; d <= $pos.depth; d++) {
      if (INDIVISIBLE_TOP_BLOCKS.has($pos.node(d).type.name)) {
        return clamped <= $pos.start(1) + 1 ? $pos.before(1) : $pos.after(1);
      }
    }
  }
  if ($pos.parent.isTextblock) {
    const linear = $pos.parent.textBetween(0, $pos.parent.content.size, '\n', '\ufffc');
    const snapped = snapSplitOffsetOutsideInlineTokens(linear, $pos.parentOffset);
    if (snapped !== $pos.parentOffset) {
      return Math.max(0, Math.min(doc.content.size, clamped + (snapped - $pos.parentOffset)));
    }
  }
  return clamped;
}

let cachedFallbackDoc: Document | null = null;
function getSerializationDocument(explicitDoc?: Document): Document {
  if (explicitDoc) return explicitDoc;
  if (typeof document !== 'undefined') return document;
  if (!cachedFallbackDoc) {
    cachedFallbackDoc = parseHTML('<!DOCTYPE html><html><body></body></html>').document as unknown as Document;
  }
  return cachedFallbackDoc;
}

export function serializeFragmentToMarkdown(schema: Schema, fragment: Fragment, domDocument?: Document): string {
  if (fragment.size === 0) return '';
  const docDom = getSerializationDocument(domDocument);
  const wrap = docDom.createElement('div');
  wrap.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(fragment, { document: docDom }));
  return htmlToMarkdown(wrap.innerHTML);
}

export interface SplitMarkdownResult {
  beforeMd: string;
  afterMd: string;
  splitPos: number;
}

export function splitProseMirrorDocAtPos(doc: PMNode, rawPos: number, domDocument?: Document): SplitMarkdownResult | null {
  const splitPos = resolveSafeProseMirrorSplitPos(doc, rawPos);
  if (splitPos <= 0 || splitPos >= doc.content.size) return null;
  const beforeMd = serializeFragmentToMarkdown(doc.type.schema, doc.cut(0, splitPos).content, domDocument).trim();
  const afterMd = serializeFragmentToMarkdown(doc.type.schema, doc.cut(splitPos, doc.content.size).content, domDocument).trim();
  return beforeMd && afterMd ? { beforeMd, afterMd, splitPos } : null;
}

export function splitEditorAtSelection(editor: Editor): SplitMarkdownResult | null {
  return splitProseMirrorDocAtPos(editor.state.doc, editor.state.selection.from);
}

export function runCausalYjsCardSplit(params: {
  doc: Y.Doc;
  hasBinaryHistory: boolean;
  markHasBinaryHistory: () => void;
  beforeMd: string;
  afterMd: string;
  flushPendingPreSplitEdits: () => void;
  applyBeforeContentToDoc: () => void;
  onSplitPlacement: (beforeMd: string, afterMd: string) => void;
  persistBeforeLeafAndYjs: (beforeMd: string, plainText: string, title: string, yjsUpdate: Uint8Array) => void;
}): Uint8Array {
  params.flushPendingPreSplitEdits();
  params.onSplitPlacement(params.beforeMd, params.afterMd);

  const beforeVector = Y.encodeStateVector(params.doc);
  const captured: Uint8Array[] = [];
  const onUpdate = (u: Uint8Array): void => {
    if (u.byteLength > 0) captured.push(u);
  };
  params.doc.on('update', onUpdate);
  try {
    params.applyBeforeContentToDoc();
  } finally {
    params.doc.off('update', onUpdate);
  }

  let truncationUpdate: Uint8Array;
  if (!params.hasBinaryHistory) {
    params.markHasBinaryHistory();
    truncationUpdate = Y.encodeStateAsUpdate(params.doc);
  } else if (captured.length > 0) {
    truncationUpdate = captured.length === 1 ? captured[0]! : Y.mergeUpdates(captured);
  } else {
    truncationUpdate = Y.encodeStateAsUpdate(params.doc, beforeVector);
  }

  params.persistBeforeLeafAndYjs(
    params.beforeMd,
    markdownToPlainText(params.beforeMd),
    extractTitleFromMarkdown(params.beforeMd),
    truncationUpdate
  );
  return truncationUpdate;
}

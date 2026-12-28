/**
 * Reconciles persisted Yjs CRDT updates (TipTap ProseMirror `XmlFragment('content')`)
 * into deterministic Markdown, plain text, and fallback title in the main process,
 * preserving 1:1 academic nodes (`table`, `image`, `inlineMath`, `blockMath`, `callout`,
 * `transclusion`), `[[wikilink]]`, and `[@citekey, p. N]` across background sync, LAN QR,
 * folder imports, leaf revision restores, and local AI bridge writes.
 */

import * as Y from 'yjs';
import {
  createAcademicYjsCodec,
  type ReconciledYjsDocument,
  type YXmlElementLike,
  type YXmlFragmentLike
} from '@cure/core';

export type { ReconciledYjsDocument };

const academicCodec = createAcademicYjsCodec(Y);

export function reconcileYjsUpdatesToMarkdown(
  updates: ReadonlyArray<Uint8Array>,
  snapshot?: Uint8Array | null
): ReconciledYjsDocument | null {
  return academicCodec.reconcileYjsUpdatesToMarkdown(updates, snapshot);
}

export function buildMarkdownYjsUpdate(
  existingUpdates: ReadonlyArray<Uint8Array>,
  nextMarkdown: string,
  opts?: { snapshot?: Uint8Array | null; origin?: string }
): Uint8Array {
  return academicCodec.buildMarkdownYjsUpdate(existingUpdates, nextMarkdown, {
    snapshot: opts?.snapshot,
    origin: opts?.origin ?? 'mobile-sync'
  });
}

export function compactYjsUpdates(
  snapshot: Uint8Array | null | undefined,
  updates: ReadonlyArray<Uint8Array>
): Uint8Array | null {
  return academicCodec.compactYjsUpdates(snapshot, updates);
}

export function serializeXmlFragment(fragment: YXmlFragmentLike): string {
  return academicCodec.serializeXmlFragment(fragment);
}

export function buildXmlBlocks(markdown: string): YXmlElementLike[] {
  return academicCodec.buildXmlBlocks(markdown);
}

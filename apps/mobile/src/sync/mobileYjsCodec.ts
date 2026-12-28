/**
 * Browser-native lossless Yjs CRDT <-> Markdown codec & bounded snapshot compactor
 * for Cure Mobile Sync (`v0.6.0`–`v0.7.0`), backed directly by `@cure/core`'s shared
 * `createAcademicYjsCodec(Y)` for 100% 1:1 ProseMirror `XmlFragment('content')` parity
 * with Windows Desktop, Folder Importer & CLI.
 */

import * as Y from 'yjs';
import { createAcademicYjsCodec } from '@cure/core';
import { base64ToBytes, bytesToBase64 } from '@cure/sync-protocol';

const academicCodec = createAcademicYjsCodec(Y);

export const MOBILE_YJS_COMPACT_THRESHOLD = 64;

function decodeBase64UpdateList(b64List: ReadonlyArray<string>): Uint8Array[] {
  const updates: Uint8Array[] = [];
  for (const b64 of b64List) {
    try {
      updates.push(base64ToBytes(b64));
    } catch {
      // ignore corrupted chunk
    }
  }
  return updates;
}

export function reconcileBase64YjsToMarkdown(b64List: ReadonlyArray<string>): string | null {
  if (!b64List.length) return null;
  const updates = decodeBase64UpdateList(b64List);
  if (updates.length === 0) return null;
  const res = academicCodec.reconcileYjsUpdatesToMarkdown(updates);
  return res?.contentMd || null;
}

export function buildBase64YjsUpdateFromMarkdown(
  existingB64: ReadonlyArray<string>,
  nextMarkdown: string
): string {
  const existingUpdates = decodeBase64UpdateList(existingB64);
  const delta = academicCodec.buildMarkdownYjsUpdate(existingUpdates, nextMarkdown, {
    origin: 'mobile-cloud'
  });
  return bytesToBase64(delta);
}

/**
 * Compacts unbounded per-leaf Yjs update arrays (`> 64` chunks) into a single lossless
 * state-as-update snapshot so IndexedDB `vault_snapshot` stays `O(1)` over months of editing.
 */
export function compactBase64YjsUpdatesIfNeeded(
  b64List: ReadonlyArray<string>,
  threshold = MOBILE_YJS_COMPACT_THRESHOLD
): string[] {
  if (b64List.length <= threshold) return [...b64List];
  const updates = decodeBase64UpdateList(b64List);
  if (updates.length === 0) return [];
  const compacted = academicCodec.compactYjsUpdates(null, updates);
  return compacted ? [bytesToBase64(compacted)] : [...b64List];
}

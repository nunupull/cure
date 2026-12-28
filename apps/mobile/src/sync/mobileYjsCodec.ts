/**
 * Browser-native lossless Yjs CRDT <-> Markdown codec for Cure Mobile Sync (`v0.6.0`),
 * backed directly by `@cure/core`'s shared `createAcademicYjsCodec(Y)` for 100% 1:1
 * ProseMirror `XmlFragment('content')` parity with Windows Desktop, Folder Importer & CLI.
 */

import * as Y from 'yjs';
import { createAcademicYjsCodec } from '@cure/core';
import { base64ToBytes, bytesToBase64 } from '@cure/sync-protocol';

const academicCodec = createAcademicYjsCodec(Y);

export function reconcileBase64YjsToMarkdown(b64List: ReadonlyArray<string>): string | null {
  if (!b64List.length) return null;
  const updates: Uint8Array[] = [];
  for (const b64 of b64List) {
    try {
      updates.push(base64ToBytes(b64));
    } catch {
      // ignore corrupted chunk
    }
  }
  if (updates.length === 0) return null;
  const res = academicCodec.reconcileYjsUpdatesToMarkdown(updates);
  return res?.contentMd || null;
}

export function buildBase64YjsUpdateFromMarkdown(
  existingB64: ReadonlyArray<string>,
  nextMarkdown: string
): string {
  const existingUpdates: Uint8Array[] = [];
  for (const b64 of existingB64) {
    try {
      existingUpdates.push(base64ToBytes(b64));
    } catch {
      // ignore corrupted chunk
    }
  }
  const delta = academicCodec.buildMarkdownYjsUpdate(existingUpdates, nextMarkdown, {
    origin: 'mobile-cloud'
  });
  return bytesToBase64(delta);
}

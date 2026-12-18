/**
 * Single in-memory Y.Doc per leafId.
 *
 * All mounted ProseMirror/Tiptap views of the same Leaf (Desk card, Manuscript stream,
 * Split pane) bind to the exact same Y.Doc — giving 0ms bidirectional sync while
 * preserving each view's independent caret, selection, and local undo stack.
 */

import * as Y from 'yjs';

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export { base64ToUint8, uint8ToBase64 };

interface ManagedDoc {
  doc: Y.Doc;
  hasBinaryHistory: boolean;
  seededFromMarkdown: boolean;
  pendingUpdates: Uint8Array[];
}

class YDocHub {
  private readonly docs = new Map<string, ManagedDoc>();

  hydrateFromSnapshot(
    yjsStates: Record<string, string>,
    leaves?: ReadonlyArray<{ id: string; contentMd: string }>
  ): void {
    for (const entry of this.docs.values()) {
      entry.doc.destroy();
    }
    this.docs.clear();

    const nonEmptyLeaves = new Set(
      (leaves ?? []).filter((l) => l.contentMd.trim().length > 0).map((l) => l.id)
    );

    for (const [leafId, jsonList] of Object.entries(yjsStates)) {
      try {
        const list = JSON.parse(jsonList) as string[];
        if (!Array.isArray(list) || list.length === 0) continue;
        const doc = new Y.Doc();
        for (const b64 of list) {
          Y.applyUpdate(doc, base64ToUint8(b64), 'hydration');
        }
        // Guard against legacy/orphaned incremental deltas missing the initial Markdown seed:
        // if the Yjs fragment is still empty while persisted Markdown is non-empty, discard the
        // incomplete binary history so CureEditor cleanly re-seeds from contentMd.
        if (doc.getXmlFragment('content').length === 0 && nonEmptyLeaves.has(leafId)) {
          doc.destroy();
          continue;
        }
        this.docs.set(leafId, {
          doc,
          hasBinaryHistory: true,
          seededFromMarkdown: true,
          pendingUpdates: []
        });
      } catch {
        // Fallback to markdown seeding if a legacy entry cannot be decoded
      }
    }
  }

  getOrCreate(leafId: string): ManagedDoc {
    let entry = this.docs.get(leafId);
    if (!entry) {
      entry = {
        doc: new Y.Doc(),
        hasBinaryHistory: false,
        seededFromMarkdown: false,
        pendingUpdates: []
      };
      this.docs.set(leafId, entry);
    }
    return entry;
  }

  needsMarkdownSeed(leafId: string): boolean {
    const entry = this.getOrCreate(leafId);
    if (entry.seededFromMarkdown || entry.hasBinaryHistory) return false;
    const frag = entry.doc.getXmlFragment('content');
    return frag.length === 0;
  }

  markSeeded(leafId: string): void {
    const entry = this.getOrCreate(leafId);
    entry.seededFromMarkdown = true;
  }

  markHasBinaryHistory(leafId: string): void {
    const entry = this.getOrCreate(leafId);
    entry.hasBinaryHistory = true;
    entry.seededFromMarkdown = true;
  }

  encodeFullState(leafId: string): string {
    const entry = this.getOrCreate(leafId);
    return uint8ToBase64(Y.encodeStateAsUpdate(entry.doc));
  }

  applyRemoteUpdate(leafId: string, b64: string): void {
    const entry = this.getOrCreate(leafId);
    Y.applyUpdate(entry.doc, base64ToUint8(b64), 'remote-sync');
    entry.hasBinaryHistory = true;
    entry.seededFromMarkdown = true;
  }

  destroyLeaf(leafId: string): void {
    const entry = this.docs.get(leafId);
    if (entry) {
      entry.doc.destroy();
      this.docs.delete(leafId);
    }
  }

  /**
   * Update the first block's text inside a leaf's Y.Doc (e.g. when renamed from Mindmap).
   * Returns a base64 full-state snapshot if binary history was already initialized, or null
   * if the leaf has not yet been seeded into Yjs (so updating contentMd alone is sufficient).
   */
  replaceFirstBlockText(leafId: string, nextTitle: string): string | null {
    const entry = this.docs.get(leafId);
    if (!entry || (!entry.hasBinaryHistory && !entry.seededFromMarkdown)) {
      return null;
    }
    const frag = entry.doc.getXmlFragment('content');
    entry.doc.transact(() => {
      if (frag.length === 0) {
        const heading = new Y.XmlElement('heading');
        heading.setAttribute('level', 2 as unknown as string);
        heading.insert(0, [new Y.XmlText(nextTitle)]);
        frag.insert(0, [heading]);
        return;
      }
      const first = frag.get(0);
      if (first instanceof Y.XmlElement) {
        if (first.length > 0) first.delete(0, first.length);
        first.insert(0, [new Y.XmlText(nextTitle)]);
      } else {
        const heading = new Y.XmlElement('heading');
        heading.insert(0, [new Y.XmlText(nextTitle)]);
        frag.insert(0, [heading]);
      }
    }, 'mindmap-rename');
    entry.hasBinaryHistory = true;
    entry.seededFromMarkdown = true;
    return uint8ToBase64(Y.encodeStateAsUpdate(entry.doc));
  }
}

export const ydocHub = new YDocHub();

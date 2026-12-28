/**
 * Single in-memory Y.Doc per leafId, with deferred `yjs` loading.
 *
 * Raw base64 Yjs update lists loaded from SQLite are staged as lightweight strings until a
 * leaf is actually opened for editing (e.g. `CureEditor` passes its `Y` module synchronously)
 * or receives a remote Yjs sync op — keeping `yjs` + `lib0` completely out of the initial
 * startup bundle and avoiding constructing hundreds of Y.Doc instances for resting cards.
 */

import type * as YTypes from 'yjs';

type YModule = typeof YTypes;

let yMod: YModule | null = null;
let yModPromise: Promise<YModule> | null = null;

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
  doc: YTypes.Doc;
  hasBinaryHistory: boolean;
  seededFromMarkdown: boolean;
  pendingUpdates: Uint8Array[];
  undoManager?: YTypes.UndoManager;
  destroyRealUndoManager?: () => void;
  disposed?: boolean;
}

class YDocHub {
  private readonly docs = new Map<string, ManagedDoc>();
  private readonly rawStates = new Map<string, { jsonList: string; hasNonEmptyMd: boolean }>();
  private epoch = 0;
  private readonly epochListeners = new Set<() => void>();

  getEpoch = (): number => this.epoch;

  subscribeEpoch = (listener: () => void): (() => void) => {
    this.epochListeners.add(listener);
    return () => this.epochListeners.delete(listener);
  };

  attachYjs(mod: YModule): void {
    yMod = mod;
  }

  private requireYjs(mod?: YModule): YModule {
    if (mod) yMod = mod;
    if (!yMod) {
      throw new Error('Yjs module has not been loaded yet');
    }
    return yMod;
  }

  async loadYjs(): Promise<YModule> {
    if (yMod) return yMod;
    if (!yModPromise) {
      yModPromise = import('yjs').then((m) => {
        yMod = m;
        return m;
      });
    }
    return yModPromise;
  }

  hydrateFromSnapshot(
    yjsStates: Record<string, string>,
    leaves?: ReadonlyArray<{ id: string; contentMd: string }>
  ): void {
    for (const entry of this.docs.values()) {
      entry.disposed = true;
      entry.destroyRealUndoManager?.();
      entry.doc.destroy();
    }
    this.docs.clear();
    this.rawStates.clear();
    this.mergeLeafStates(yjsStates, leaves);
    this.epoch += 1;
    for (const listener of this.epochListeners) listener();
  }

  /**
   * Non-destructive refresh used after remote sync pull or external vault changes.
   * Preserves every live mounted Y.Doc (merging updates idempotently via 'remote-sync')
   * so active editors never lose their Y.Doc binding or silently drop subsequent typing.
   */
  syncFromSnapshot(
    yjsStates: Record<string, string>,
    leaves?: ReadonlyArray<{ id: string; contentMd: string; deletedAtHlc?: string | null }>
  ): void {
    const nonEmptyLeaves = new Set<string>();
    for (const l of leaves ?? []) {
      if (l.deletedAtHlc) {
        this.destroyLeaf(l.id);
      } else if (l.contentMd.trim().length > 0) {
        nonEmptyLeaves.add(l.id);
      }
    }
    for (const [leafId, jsonList] of Object.entries(yjsStates)) {
      const live = this.docs.get(leafId);
      if (live && yMod) {
        try {
          const list = JSON.parse(jsonList) as string[];
          if (Array.isArray(list) && list.length > 0) {
            for (const b64 of list) {
              yMod.applyUpdate(live.doc, base64ToUint8(b64), 'remote-sync');
            }
            live.hasBinaryHistory = true;
            live.seededFromMarkdown = true;
          }
        } catch {
          // keep live doc intact
        }
        continue;
      }
      this.rawStates.set(leafId, { jsonList, hasNonEmptyMd: nonEmptyLeaves.has(leafId) });
    }
  }

  mergeLeafStates(
    yjsStates: Record<string, string>,
    leaves?: ReadonlyArray<{ id: string; contentMd: string }>
  ): void {
    const nonEmptyLeaves = new Set(
      (leaves ?? []).filter((l) => l.contentMd.trim().length > 0).map((l) => l.id)
    );
    for (const [leafId, jsonList] of Object.entries(yjsStates)) {
      if (this.docs.has(leafId) || this.rawStates.has(leafId)) continue;
      this.rawStates.set(leafId, { jsonList, hasNonEmptyMd: nonEmptyLeaves.has(leafId) });
    }
  }

  getOrCreate(leafId: string, mod?: YModule): ManagedDoc {
    let entry = this.docs.get(leafId);
    if (entry) return entry;

    const Y = this.requireYjs(mod);
    const staged = this.rawStates.get(leafId);
    if (staged) {
      this.rawStates.delete(leafId);
      try {
        const list = JSON.parse(staged.jsonList) as string[];
        if (Array.isArray(list) && list.length > 0) {
          const doc = new Y.Doc();
          for (const b64 of list) {
            Y.applyUpdate(doc, base64ToUint8(b64), 'hydration');
          }
          if (doc.getXmlFragment('content').length === 0 && staged.hasNonEmptyMd) {
            doc.destroy();
          } else {
            entry = {
              doc,
              hasBinaryHistory: true,
              seededFromMarkdown: true,
              pendingUpdates: []
            };
            this.docs.set(leafId, entry);
            return entry;
          }
        }
      } catch {
        // Fallback to clean markdown seeding
      }
    }

    entry = {
      doc: new Y.Doc(),
      hasBinaryHistory: false,
      seededFromMarkdown: false,
      pendingUpdates: []
    };
    this.docs.set(leafId, entry);
    return entry;
  }

  hasLoadedDoc(leafId: string): boolean {
    return this.docs.has(leafId);
  }

  needsMarkdownSeed(leafId: string, mod?: YModule): boolean {
    const entry = this.getOrCreate(leafId, mod);
    if (entry.seededFromMarkdown || entry.hasBinaryHistory) return false;
    const frag = entry.doc.getXmlFragment('content');
    return frag.length === 0;
  }

  markSeeded(leafId: string, mod?: YModule): void {
    const entry = this.getOrCreate(leafId, mod);
    entry.seededFromMarkdown = true;
  }

  markHasBinaryHistory(leafId: string, mod?: YModule): void {
    const entry = this.getOrCreate(leafId, mod);
    entry.hasBinaryHistory = true;
    entry.seededFromMarkdown = true;
  }

  encodeFullState(leafId: string, mod?: YModule): string {
    const Y = this.requireYjs(mod);
    const entry = this.getOrCreate(leafId, Y);
    return uint8ToBase64(Y.encodeStateAsUpdate(entry.doc));
  }

  encodeLoadedStateIfPresent(leafId: string): string | null {
    const entry = this.docs.get(leafId);
    if (!entry || !yMod) return null;
    return uint8ToBase64(yMod.encodeStateAsUpdate(entry.doc));
  }

  applyRemoteUpdate(leafId: string, b64: string): void {
    const entry = this.docs.get(leafId);
    if (entry && yMod) {
      yMod.applyUpdate(entry.doc, base64ToUint8(b64), 'remote-sync');
      entry.hasBinaryHistory = true;
      entry.seededFromMarkdown = true;
      return;
    }
    const staged = this.rawStates.get(leafId);
    if (staged) {
      try {
        const list = JSON.parse(staged.jsonList) as string[];
        list.push(b64);
        staged.jsonList = JSON.stringify(list);
        return;
      } catch {
        // replace below
      }
    }
    this.rawStates.set(leafId, { jsonList: JSON.stringify([b64]), hasNonEmptyMd: false });
  }

  acquireUndoManager(
    leafId: string,
    create: (doc: YTypes.Doc) => YTypes.UndoManager,
    mod?: YModule
  ): YTypes.UndoManager {
    const entry = this.getOrCreate(leafId, mod);
    if (!entry.undoManager) {
      const real = create(entry.doc);
      entry.undoManager = real;
      entry.destroyRealUndoManager = () => real.destroy();
    }
    const real = entry.undoManager;
    const viewListeners: Array<[string, (...args: unknown[]) => void]> = [];
    const emitter = real as unknown as {
      on: (ev: string, fn: (...args: unknown[]) => void) => unknown;
      off: (ev: string, fn: (...args: unknown[]) => void) => unknown;
    };
    return new Proxy(real, {
      get(target, prop) {
        if (prop === 'restore') return undefined;
        if (prop === 'on') {
          return (ev: string, fn: (...args: unknown[]) => void) => {
            viewListeners.push([ev, fn]);
            return emitter.on(ev, fn);
          };
        }
        if (prop === 'off') {
          return (ev: string, fn: (...args: unknown[]) => void) => emitter.off(ev, fn);
        }
        if (prop === 'destroy') {
          return () => {
            target.stopCapturing();
            for (const [ev, fn] of viewListeners.splice(0)) emitter.off(ev, fn);
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
      set(target, prop, value) {
        if (prop === 'restore') return true;
        return Reflect.set(target, prop, value, target);
      }
    });
  }

  clearUndoHistory(leafId: string): void {
    const mgr = this.docs.get(leafId)?.undoManager;
    if (mgr) {
      mgr.clear();
      mgr.stopCapturing();
    }
  }

  destroyLeaf(leafId: string): void {
    this.rawStates.delete(leafId);
    const entry = this.docs.get(leafId);
    if (entry) {
      entry.disposed = true;
      entry.destroyRealUndoManager?.();
      entry.doc.destroy();
      this.docs.delete(leafId);
    }
  }

  /**
   * Update the first block's text inside a leaf's loaded Y.Doc (e.g. when renamed from Mindmap).
   * Returns a base64 full-state snapshot if binary history was already initialized, or null
   * if the leaf has not yet been seeded into Yjs (so updating contentMd alone is sufficient).
   */
  replaceFirstBlockText(leafId: string, nextTitle: string): string | null {
    const entry = this.docs.get(leafId);
    if (!entry || !yMod || (!entry.hasBinaryHistory && !entry.seededFromMarkdown)) {
      return null;
    }
    const Y = yMod;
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

  /**
   * Async variant of `replaceFirstBlockText` that also hydrates staged `rawStates`
   * (e.g. leaves with existing Yjs history renamed in Mindmap before being opened in an editor).
   */
  async replaceFirstBlockTextAsync(leafId: string, nextTitle: string): Promise<string | null> {
    if (this.docs.has(leafId)) {
      return this.replaceFirstBlockText(leafId, nextTitle);
    }
    if (!this.rawStates.has(leafId)) {
      return null;
    }
    const Y = await this.loadYjs();
    this.getOrCreate(leafId, Y);
    return this.replaceFirstBlockText(leafId, nextTitle);
  }
}

export const ydocHub = new YDocHub();

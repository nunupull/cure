import { useEffect, useId, useRef } from 'react';
import type { Editor } from '@tiptap/react';
import { TextSelection } from '@tiptap/pm/state';
import * as Y from 'yjs';
import { extractTitleFromMarkdown, markdownToPlainText } from '@cure/core';
import { uint8ToBase64, ydocHub } from '../store/ydocHub';
import { registerEditorFlush } from './editorFlushRegistry';
import { htmlToMarkdown, markdownToHtml } from './markdownCodec';

export type EditorInitialCaret =
  | { kind: 'start'; nonce?: number }
  | { kind: 'end'; nonce?: number }
  | { kind: 'coords'; clientX: number; clientY: number; nonce?: number };

export function applyEditorInitialCaret(editor: Editor, caret: EditorInitialCaret): void {
  if (editor.isDestroyed) return;
  if (caret.kind === 'coords') {
    try {
      const hit = editor.view.posAtCoords({ left: caret.clientX, top: caret.clientY });
      if (hit && hit.pos >= 0 && hit.pos <= editor.state.doc.content.size) {
        const sel = TextSelection.near(editor.state.doc.resolve(hit.pos));
        editor.view.dispatch(editor.state.tr.setSelection(sel));
        editor.view.focus();
        return;
      }
    } catch {
      // fallback below
    }
    editor.commands.focus('end');
    return;
  }
  editor.commands.focus(caret.kind);
  try {
    const pos = caret.kind === 'start' ? 1 : Math.max(1, editor.state.doc.content.size - 1);
    const domAt = editor.view.domAtPos(Math.min(pos, editor.state.doc.content.size));
    const el =
      domAt.node instanceof HTMLElement ? domAt.node : domAt.node.parentElement;
    el?.scrollIntoView?.({ block: 'nearest' });
  } catch {
    // ignore in headless/non-layout environments
  }
}

export interface UseCureEditorPersistenceParams {
  leafId: string;
  editor: Editor | null;
  managed: ReturnType<typeof ydocHub.getOrCreate>;
  sourceMode: boolean;
  seedingRef: React.MutableRefObject<boolean>;
  flushPendingNowRef: React.MutableRefObject<() => void>;
  onCompositionEndFlushRef: React.MutableRefObject<() => void>;
  setSourceDraft: (md: string) => void;
  updateLeafContentCache: (
    leafId: string,
    contentMd: string,
    plainText: string,
    title: string,
    yjsBase64?: string
  ) => void;
}

export function useCureEditorPersistence({
  leafId,
  editor,
  managed,
  sourceMode,
  seedingRef,
  flushPendingNowRef,
  onCompositionEndFlushRef,
  setSourceDraft,
  updateLeafContentCache
}: UseCureEditorPersistenceParams): {
  handleSourceChange: (nextMd: string) => void;
} {
  const instanceId = useId();
  const saveTimerRef = useRef<number | null>(null);
  const idleHandleRef = useRef<number | null>(null);
  const sourceTimerRef = useRef<number | null>(null);
  const pendingSourceMdRef = useRef<string | null>(null);
  const pendingUpdatesRef = useRef<Uint8Array[]>([]);
  const deferredDuringImeRef = useRef(false);

  const flushSourceEditRef = useRef<() => void>(() => {});
  flushSourceEditRef.current = () => {
    const nextMd = pendingSourceMdRef.current;
    if (managed.disposed) {
      pendingSourceMdRef.current = null;
      if (sourceTimerRef.current !== null) {
        window.clearTimeout(sourceTimerRef.current);
        sourceTimerRef.current = null;
      }
      return;
    }
    if (nextMd === null || !editor) return;
    pendingSourceMdRef.current = null;
    if (sourceTimerRef.current !== null) {
      window.clearTimeout(sourceTimerRef.current);
      sourceTimerRef.current = null;
    }
    seedingRef.current = true;
    try {
      editor.commands.setContent(markdownToHtml(nextMd), { emitUpdate: false });
    } finally {
      seedingRef.current = false;
    }
    const plain = markdownToPlainText(nextMd);
    const fullState = ydocHub.encodeFullState(leafId);
    ydocHub.markHasBinaryHistory(leafId);
    updateLeafContentCache(leafId, nextMd, plain, extractTitleFromMarkdown(nextMd), fullState);
  };

  useEffect(() => {
    const flush = (forceEvenIfComposing = false): void => {
      if (managed.disposed || pendingUpdatesRef.current.length === 0 || !editor) return;
      if (!forceEvenIfComposing && editor.view?.composing) {
        deferredDuringImeRef.current = true;
        return;
      }
      deferredDuringImeRef.current = false;
      const isFirstBinarySave = !managed.hasBinaryHistory;
      const merged = isFirstBinarySave
        ? Y.encodeStateAsUpdate(managed.doc)
        : Y.mergeUpdates(pendingUpdatesRef.current);
      pendingUpdatesRef.current = [];
      if (isFirstBinarySave) ydocHub.markHasBinaryHistory(leafId);
      const md = htmlToMarkdown(editor.getHTML());
      const plain = markdownToPlainText(md);
      const title = extractTitleFromMarkdown(md);
      setSourceDraft(md);
      updateLeafContentCache(leafId, md, plain, title, uint8ToBase64(merged));
    };

    const cancelScheduled = (): void => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (idleHandleRef.current !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleHandleRef.current);
        idleHandleRef.current = null;
      }
    };

    const scheduleDebouncedFlush = (): void => {
      cancelScheduled();
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        if (typeof window.requestIdleCallback === 'function') {
          idleHandleRef.current = window.requestIdleCallback(
            () => {
              idleHandleRef.current = null;
              flush(false);
            },
            { timeout: 600 }
          );
        } else {
          flush(false);
        }
      }, 360);
    };

    flushPendingNowRef.current = () => {
      cancelScheduled();
      flush(true);
    };

    onCompositionEndFlushRef.current = () => {
      if (deferredDuringImeRef.current || pendingUpdatesRef.current.length > 0) {
        deferredDuringImeRef.current = false;
        scheduleDebouncedFlush();
      }
    };

    const onDocUpdate = (update: Uint8Array, origin: unknown): void => {
      if (
        seedingRef.current ||
        origin === 'hydration' ||
        origin === 'remote-sync' ||
        origin === 'mindmap-rename' ||
        origin === 'inspector-wikilink'
      ) {
        return;
      }
      pendingUpdatesRef.current.push(update);
      if (editor?.view?.composing) {
        deferredDuringImeRef.current = true;
        cancelScheduled();
        return;
      }
      scheduleDebouncedFlush();
    };

    managed.doc.on('update', onDocUpdate);
    const unregisterFlush = registerEditorFlush(`cure-editor:${leafId}:${instanceId}`, () => {
      flushPendingNowRef.current();
      flushSourceEditRef.current();
    });

    return () => {
      unregisterFlush();
      managed.doc.off('update', onDocUpdate);
      const hadPending =
        saveTimerRef.current !== null ||
        idleHandleRef.current !== null ||
        deferredDuringImeRef.current;
      cancelScheduled();
      if (managed.disposed) {
        pendingUpdatesRef.current = [];
        return;
      }
      if (hadPending || pendingUpdatesRef.current.length > 0) flush(true);
    };
  }, [
    managed,
    managed.doc,
    editor,
    leafId,
    instanceId,
    flushPendingNowRef,
    onCompositionEndFlushRef,
    setSourceDraft,
    updateLeafContentCache
  ]);

  useEffect(() => {
    if (sourceMode && editor) setSourceDraft(htmlToMarkdown(editor.getHTML()));
    return () => {
      if (sourceMode && pendingSourceMdRef.current !== null) flushSourceEditRef.current();
    };
  }, [sourceMode, editor, setSourceDraft]);

  useEffect(
    () => () => {
      if (sourceTimerRef.current !== null || pendingSourceMdRef.current !== null) {
        flushSourceEditRef.current();
      }
    },
    [leafId]
  );

  const handleSourceChange = (nextMd: string): void => {
    setSourceDraft(nextMd);
    if (!editor) return;
    pendingSourceMdRef.current = nextMd;
    if (sourceTimerRef.current !== null) window.clearTimeout(sourceTimerRef.current);
    sourceTimerRef.current = window.setTimeout(() => {
      sourceTimerRef.current = null;
      flushSourceEditRef.current();
    }, 220);
  };

  return { handleSourceChange };
}

import { Suspense, lazy, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import Collaboration from '@tiptap/extension-collaboration';
import Placeholder from '@tiptap/extension-placeholder';
import Typography from '@tiptap/extension-typography';
import * as Y from 'yjs';
import { Bold, Code, Highlighter, Italic, Strikethrough } from 'lucide-react';
import { extractTitleFromMarkdown, markdownToPlainText } from '@cure/core';
import { uint8ToBase64, ydocHub } from '../store/ydocHub';
import { useVaultStore } from '../store/vaultStore';
import './editorAcademic.css';
import { WikiLinkDecorationExtension, createCureEditorSchemaExtensions } from './academicExtensions';
import {
  EditorAutocompleteMenu, buildCitationSuggestions, buildSlashSuggestions, buildTagSuggestions,
  buildWikiLinkSuggestions, detectAutocompleteTrigger, type AutocompleteMenuState, type AutocompleteSuggestionItem
} from './EditorAutocompleteMenu';
import { htmlToMarkdown, markdownToHtml } from './markdownCodec';
import { runCausalYjsCardSplit, splitEditorAtSelection } from './splitAtCursor';

const MarkdownSourceEditor = lazy(() =>
  import('./MarkdownSourceEditor').then((m) => ({ default: m.MarkdownSourceEditor }))
);

export interface CureEditorProps {
  leafId: string;
  variant: 'card' | 'manuscript' | 'aside';
  autoFocus?: boolean;
  sourceMode?: boolean;
  placeholder?: string;
  onFocus?: () => void;
  onBlur?: () => void;
  onNavigatePrev?: () => void;
  onNavigateNext?: () => void;
  onSplitAtCursor?: (beforeMd: string, afterMd: string) => void;
}

export function CureEditor({
  leafId,
  variant,
  autoFocus = false,
  sourceMode = false,
  placeholder = '写点什么，输入 / 唤出命令…',
  onFocus,
  onBlur,
  onNavigatePrev,
  onNavigateNext,
  onSplitAtCursor
}: CureEditorProps) {
  const leaf = useVaultStore((s) => s.leaves.get(leafId));
  const updateLeafContentCache = useVaultStore((s) => s.updateLeafContentCache);
  const hubEpoch = useSyncExternalStore(ydocHub.subscribeEpoch, ydocHub.getEpoch);
  const managed = useMemo(() => {
    ydocHub.attachYjs(Y);
    return ydocHub.getOrCreate(leafId, Y);
  }, [leafId, hubEpoch]);

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const idleHandleRef = useRef<number | null>(null);
  const sourceTimerRef = useRef<number | null>(null);
  const pendingSourceMdRef = useRef<string | null>(null);
  const pendingUpdatesRef = useRef<Uint8Array[]>([]);
  const flushPendingNowRef = useRef<() => void>(() => {});
  const seedingRef = useRef(false);
  const [autoState, setAutoState] = useState<AutocompleteMenuState | null>(null);
  const [bubblePos, setBubblePos] = useState<{ top: number; left: number } | null>(null);
  const [sourceDraft, setSourceDraft] = useState(leaf?.contentMd ?? '');
  const leavesSize = useVaultStore((s) => (autoState ? s.leaves.size : 0));

  useEffect(() => {
    if (
      (autoState?.kind === 'wikilink' || autoState?.kind === 'transclusion' || autoState?.kind === 'tag') &&
      !useVaultStore.getState().allLeavesLoaded
    ) {
      void useVaultStore.getState().ensureAllLeavesLoaded();
    }
  }, [autoState?.kind]);

  const suggestions = useMemo<AutocompleteSuggestionItem[]>(() => {
    if (!autoState) return [];
    if (autoState.kind === 'slash') return buildSlashSuggestions(autoState.query);
    const state = useVaultStore.getState();
    if (autoState.kind === 'wikilink' || autoState.kind === 'transclusion') {
      return buildWikiLinkSuggestions(
        state.leaves.values(),
        autoState.query,
        leafId,
        9,
        autoState.kind === 'transclusion'
      );
    }
    if (autoState.kind === 'citation') {
      return buildCitationSuggestions(state.sources.values(), autoState.query);
    }
    return buildTagSuggestions(state.leaves.values(), autoState.query);
  }, [autoState, leafId, leavesSize]);

  const keydownStateRef = useRef<{
    autoState: AutocompleteMenuState | null;
    suggestions: AutocompleteSuggestionItem[];
    editor: Editor | null;
    onNavigatePrev?: () => void;
    onNavigateNext?: () => void;
    onSplitAtCursor?: (beforeMd: string, afterMd: string) => void;
  }>({
    autoState: null,
    suggestions: [],
    editor: null,
    onNavigatePrev,
    onNavigateNext,
    onSplitAtCursor
  });

  const syncAutocompleteFromEditor = (ed: Editor): void => {
    if (!ed.isFocused || !wrapperRef.current || !ed.state.selection.empty) {
      setAutoState(null);
      return;
    }
    const { $from } = ed.state.selection;
    if (
      $from.parent.type.name === 'codeBlock' ||
      $from.marks().some((m) => m.type.name === 'code')
    ) {
      setAutoState(null);
      return;
    }
    const rawBefore = $from.parent.textBetween(0, $from.parentOffset, '\n', '\ufffc');
    const lineBefore = rawBefore.split('\n').pop() ?? '';
    const match = detectAutocompleteTrigger(lineBefore);
    if (!match) {
      setAutoState(null);
      return;
    }
    try {
      const wrapRect = wrapperRef.current.getBoundingClientRect();
      const coords = ed.view.coordsAtPos($from.pos);
      setAutoState((prev) => ({
        ...match,
        index: prev && prev.kind === match.kind && prev.query === match.query ? prev.index : 0,
        top: coords.bottom - wrapRect.top + 6,
        left: Math.max(0, Math.min(Math.max(0, wrapRect.width - 268), coords.left - wrapRect.left))
      }));
    } catch {
      setAutoState(null);
    }
  };

  const editor = useEditor(
    {
      immediatelyRender: false,
      extensions: [
        ...createCureEditorSchemaExtensions({ currentLeafId: leafId }),
        Collaboration.configure({ document: managed.doc, field: 'content' }),
        Placeholder.configure({ placeholder }),
        Typography,
        WikiLinkDecorationExtension
      ],
      editorProps: {
        attributes: {
          class:
            variant === 'card'
              ? 'cure-prose cure-prose--card'
              : variant === 'aside'
                ? 'cure-prose cure-prose--aside'
                : 'cure-prose',
          spellcheck: 'false'
        },
        handleKeyDown: (view, event) => {
          const {
            autoState: curAuto,
            suggestions: curItems,
            editor: curEditor,
            onNavigatePrev: navPrev,
            onNavigateNext: navNext,
            onSplitAtCursor: splitAtCursor
          } = keydownStateRef.current;

          if (curAuto && curItems.length > 0) {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setAutoState((s) => (s ? { ...s, index: (s.index + 1) % curItems.length } : null));
              return true;
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault();
              setAutoState((s) =>
                s ? { ...s, index: (s.index - 1 + curItems.length) % curItems.length } : null
              );
              return true;
            }
            if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing) {
              event.preventDefault();
              const chosen = curItems[curAuto.index] ?? curItems[0];
              if (chosen && curEditor) chosen.apply(curEditor, curAuto);
              setAutoState(null);
              return true;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              setAutoState(null);
              return true;
            }
          }

          if (variant === 'manuscript' && !event.isComposing) {
            const { selection, doc } = view.state;
            if (
              (event.metaKey || event.ctrlKey) &&
              event.shiftKey &&
              event.key === 'Enter' &&
              splitAtCursor &&
              curEditor
            ) {
              event.preventDefault();
              const split = splitEditorAtSelection(curEditor);
              if (split) {
                runCausalYjsCardSplit({
                  doc: managed.doc, hasBinaryHistory: managed.hasBinaryHistory,
                  markHasBinaryHistory: () => ydocHub.markHasBinaryHistory(leafId),
                  beforeMd: split.beforeMd, afterMd: split.afterMd,
                  flushPendingPreSplitEdits: () => flushPendingNowRef.current(),
                  applyBeforeContentToDoc: () => {
                    seedingRef.current = true;
                    try { curEditor.commands.setContent(markdownToHtml(split.beforeMd), { emitUpdate: false }); }
                    finally { seedingRef.current = false; }
                  },
                  onSplitPlacement: splitAtCursor,
                  persistBeforeLeafAndYjs: (md, plain, title, upd) => {
                    setSourceDraft(md);
                    updateLeafContentCache(leafId, md, plain, title, uint8ToBase64(upd));
                  }
                });
              }
              return true;
            }
            if (event.key === 'ArrowUp' && !event.shiftKey && selection.empty && navPrev) {
              if (view.endOfTextblock('up') && selection.$from.start(1) <= 1) {
                event.preventDefault();
                navPrev();
                return true;
              }
            }
            if (event.key === 'ArrowDown' && !event.shiftKey && selection.empty && navNext) {
              if (view.endOfTextblock('down') && selection.$from.pos >= doc.content.size - 2) {
                event.preventDefault();
                navNext();
                return true;
              }
            }
          }
          return false;
        }
      },
      onFocus: () => onFocus?.(),
      onBlur: () => {
        setTimeout(() => {
          setBubblePos(null);
          setAutoState(null);
        }, 140);
        onBlur?.();
      },
      onSelectionUpdate: ({ editor: ed }) => {
        const { from, to, empty } = ed.state.selection;
        if (empty || !ed.isFocused || !wrapperRef.current) {
          setBubblePos(null);
          return;
        }
        try {
          const wrapRect = wrapperRef.current.getBoundingClientRect();
          const startCoords = ed.view.coordsAtPos(from);
          const endCoords = ed.view.coordsAtPos(to);
          const midX = (startCoords.left + endCoords.left) / 2 - wrapRect.left;
          const topY = Math.min(startCoords.top, endCoords.top) - wrapRect.top - 42;
          setBubblePos({
            left: Math.max(12, Math.min(wrapRect.width - 12, midX)),
            top: Math.max(-44, topY)
          });
        } catch {
          setBubblePos(null);
        }
      },
      onUpdate: ({ editor: ed }) => syncAutocompleteFromEditor(ed)
    },
    [leafId, managed.doc, variant]
  );

  keydownStateRef.current = {
    autoState,
    suggestions,
    editor,
    onNavigatePrev,
    onNavigateNext,
    onSplitAtCursor
  };

  useEffect(() => {
    if (!editor || !leaf || managed.disposed) return;
    if (ydocHub.needsMarkdownSeed(leafId)) {
      ydocHub.markSeeded(leafId);
      if (leaf.contentMd.trim()) {
        seedingRef.current = true;
        try {
          editor.commands.setContent(markdownToHtml(leaf.contentMd), { emitUpdate: false });
        } finally {
          seedingRef.current = false;
        }
      }
    }
  }, [editor, leafId, leaf?.id, managed]);

  useEffect(() => {
    if (editor && autoFocus && !sourceMode) editor.commands.focus('end');
  }, [editor, autoFocus, sourceMode]);

  useEffect(() => {
    const flush = (): void => {
      if (managed.disposed || pendingUpdatesRef.current.length === 0 || !editor) return;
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
    flushPendingNowRef.current = () => {
      cancelScheduled();
      flush();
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
      cancelScheduled();
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        if (typeof window.requestIdleCallback === 'function') {
          idleHandleRef.current = window.requestIdleCallback(
            () => {
              idleHandleRef.current = null;
              flush();
            },
            { timeout: 600 }
          );
        } else {
          flush();
        }
      }, 360);
    };

    managed.doc.on('update', onDocUpdate);
    return () => {
      managed.doc.off('update', onDocUpdate);
      const hadPending = saveTimerRef.current !== null || idleHandleRef.current !== null;
      cancelScheduled();
      if (managed.disposed) {
        pendingUpdatesRef.current = [];
        return;
      }
      if (hadPending || pendingUpdatesRef.current.length > 0) flush();
    };
  }, [managed, managed.doc, editor, leafId, updateLeafContentCache]);

  const flushSourceEditRef = useRef<() => void>(() => {});
  flushSourceEditRef.current = () => {
    const nextMd = pendingSourceMdRef.current;
    if (managed.disposed) {
      pendingSourceMdRef.current = null;
      if (sourceTimerRef.current !== null) { window.clearTimeout(sourceTimerRef.current); sourceTimerRef.current = null; }
      return;
    }
    if (nextMd === null || !editor) return;
    pendingSourceMdRef.current = null;
    if (sourceTimerRef.current !== null) { window.clearTimeout(sourceTimerRef.current); sourceTimerRef.current = null; }
    seedingRef.current = true;
    try { editor.commands.setContent(markdownToHtml(nextMd), { emitUpdate: false }); }
    finally { seedingRef.current = false; }
    const plain = markdownToPlainText(nextMd), fullState = ydocHub.encodeFullState(leafId);
    ydocHub.markHasBinaryHistory(leafId);
    updateLeafContentCache(leafId, nextMd, plain, extractTitleFromMarkdown(nextMd), fullState);
  };

  useEffect(() => {
    if (sourceMode && editor) setSourceDraft(htmlToMarkdown(editor.getHTML()));
    return () => { if (sourceMode && pendingSourceMdRef.current !== null) flushSourceEditRef.current(); };
  }, [sourceMode, editor]);

  useEffect(() => () => {
    if (sourceTimerRef.current !== null || pendingSourceMdRef.current !== null) flushSourceEditRef.current();
  }, [leafId]);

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

  if (sourceMode) {
    return (
      <Suspense fallback={<div className="py-2 font-mono text-[12px] text-ink-faint">载入源码编辑器…</div>}>
        <MarkdownSourceEditor value={sourceDraft} onChange={handleSourceChange} autoFocus={autoFocus} />
      </Suspense>
    );
  }

  return (
    <div ref={wrapperRef} className="relative w-full">
      {bubblePos && editor && (
        <div
          className="cure-elevated cure-pop-in absolute flex -translate-x-1/2 items-center gap-0.5 rounded-[var(--radius-sm)] px-1 py-1"
          style={{ top: bubblePos.top, left: bubblePos.left, zIndex: 'var(--z-popover)' }}
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <BubbleBtn active={editor.isActive('bold')} title="加粗" onClick={() => editor.chain().focus().toggleBold().run()}>
            <Bold size={13.5} strokeWidth={1.65} />
          </BubbleBtn>
          <BubbleBtn active={editor.isActive('italic')} title="斜体" onClick={() => editor.chain().focus().toggleItalic().run()}>
            <Italic size={13.5} strokeWidth={1.65} />
          </BubbleBtn>
          <BubbleBtn active={editor.isActive('strike')} title="删除线" onClick={() => editor.chain().focus().toggleStrike().run()}>
            <Strikethrough size={13.5} strokeWidth={1.65} />
          </BubbleBtn>
          <BubbleBtn active={editor.isActive('code')} title="行内代码" onClick={() => editor.chain().focus().toggleCode().run()}>
            <Code size={13.5} strokeWidth={1.65} />
          </BubbleBtn>
          <BubbleBtn active={editor.isActive('highlight')} title="高亮" onClick={() => editor.chain().focus().toggleHighlight().run()}>
            <Highlighter size={13.5} strokeWidth={1.65} />
          </BubbleBtn>
        </div>
      )}

      {autoState && editor && (
        <EditorAutocompleteMenu
          state={autoState}
          items={suggestions}
          editor={editor}
          onClose={() => setAutoState(null)}
        />
      )}

      <EditorContent editor={editor} />
    </div>
  );
}

function BubbleBtn({
  active, title, onClick, children
}: {
  active: boolean; title: string; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <button
      type="button" title={title} aria-label={title} onClick={onClick}
      className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)]"
      style={{
        color: active ? 'var(--accent-seal)' : 'var(--ink-primary)',
        backgroundColor: active ? 'var(--accent-seal-soft)' : undefined
      }}
    >
      {children}
    </button>
  );
}

import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import Collaboration from '@tiptap/extension-collaboration';
import { defaultDeleteFilter, defaultProtectedNodes, ySyncPluginKey } from '@tiptap/y-tiptap';
import Placeholder from '@tiptap/extension-placeholder';
import Typography from '@tiptap/extension-typography';
import * as Y from 'yjs';
import { Bold, Code, Highlighter, Italic, Strikethrough } from 'lucide-react';
import { uint8ToBase64, ydocHub } from '../store/ydocHub';
import { useVaultStore } from '../store/vaultStore';
import './editorAcademic.css';
import { WikiLinkDecorationExtension, createCureEditorSchemaExtensions } from './academicExtensions';
import {
  EditorAutocompleteMenu,
  buildCitationSuggestions,
  buildSlashSuggestions,
  buildTagSuggestions,
  buildWikiLinkSuggestions,
  detectAutocompleteTrigger,
  getAutocompleteOptionDomId,
  type AutocompleteMenuState,
  type AutocompleteSuggestionItem
} from './EditorAutocompleteMenu';
import {
  applyEditorInitialCaret,
  useCureEditorPersistence,
  type EditorInitialCaret
} from './editorCaretAndPersistence';
import { isImeComposingEvent, recordViewCompositionEnd } from './imeGuard';
import { markdownToHtml } from './markdownCodec';
import { runCausalYjsCardSplit, splitEditorAtSelection } from './splitAtCursor';
import { syncCitationTooltipIndex } from './transclusionAndCitationBridge';

export type { EditorInitialCaret };

const MarkdownSourceEditor = lazy(() =>
  import('./MarkdownSourceEditor').then((m) => ({ default: m.MarkdownSourceEditor }))
);

export interface CureEditorProps {
  leafId: string;
  variant: 'card' | 'manuscript' | 'aside';
  autoFocus?: boolean;
  initialCaret?: EditorInitialCaret | null;
  onInitialCaretConsumed?: () => void;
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
  initialCaret = null,
  onInitialCaretConsumed,
  sourceMode = false,
  placeholder = '写点什么，输入 / 唤出命令…',
  onFocus,
  onBlur,
  onNavigatePrev,
  onNavigateNext,
  onSplitAtCursor
}: CureEditorProps) {
  const reactId = useId().replace(/:/g, '');
  const listboxId = `cure-ac-${reactId}`;
  const leaf = useVaultStore((s) => s.leaves.get(leafId));
  const updateLeafContentCache = useVaultStore((s) => s.updateLeafContentCache);
  const hubEpoch = useSyncExternalStore(ydocHub.subscribeEpoch, ydocHub.getEpoch);
  const managed = useMemo(() => {
    ydocHub.attachYjs(Y);
    return ydocHub.getOrCreate(leafId, Y);
  }, [leafId, hubEpoch]);
  const undoManager = useMemo(
    () =>
      ydocHub.acquireUndoManager(
        leafId,
        (doc) =>
          new Y.UndoManager(doc.getXmlFragment('content'), {
            trackedOrigins: new Set([ySyncPluginKey]),
            deleteFilter: (item) => defaultDeleteFilter(item, defaultProtectedNodes),
            captureTransaction: (tr) => tr.meta.get('addToHistory') !== false
          }),
        Y
      ),
    [leafId, managed.doc]
  );

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const editorInstanceRef = useRef<Editor | null>(null);
  const flushPendingNowRef = useRef<() => void>(() => {});
  const onCompositionEndFlushRef = useRef<() => void>(() => {});
  const seedingRef = useRef(false);
  const [autoState, setAutoState] = useState<AutocompleteMenuState | null>(null);
  const [bubblePos, setBubblePos] = useState<{ top: number; left: number } | null>(null);
  const [sourceDraft, setSourceDraft] = useState(leaf?.contentMd ?? '');
  const leavesSize = useVaultStore((s) => (autoState ? s.leaves.size : 0));
  const sourcesSize = useVaultStore((s) => s.sources.size);

  useEffect(() => {
    syncCitationTooltipIndex(useVaultStore.getState().sources.values());
  }, [sourcesSize]);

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
    const match = detectAutocompleteTrigger(lineBefore, {
      isComposing: Boolean(ed.view?.composing)
    });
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
        Collaboration.configure({
          document: managed.doc,
          field: 'content',
          yUndoOptions: { undoManager }
        }),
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
        handleDOMEvents: {
          compositionend: (view) => {
            recordViewCompositionEnd(view);
            onCompositionEndFlushRef.current();
            queueMicrotask(() => {
              const ed = editorInstanceRef.current;
              if (ed && !ed.isDestroyed) syncAutocompleteFromEditor(ed);
            });
            return false;
          }
        },
        handleKeyDown: (view, event) => {
          if (isImeComposingEvent(view, event)) return false;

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
            if (event.key === 'Enter' || event.key === 'Tab') {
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

          if (variant === 'manuscript') {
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
                  doc: managed.doc,
                  hasBinaryHistory: managed.hasBinaryHistory,
                  markHasBinaryHistory: () => ydocHub.markHasBinaryHistory(leafId),
                  beforeMd: split.beforeMd,
                  afterMd: split.afterMd,
                  flushPendingPreSplitEdits: () => flushPendingNowRef.current(),
                  applyBeforeContentToDoc: () => {
                    seedingRef.current = true;
                    try {
                      curEditor.commands.setContent(markdownToHtml(split.beforeMd), {
                        emitUpdate: false
                      });
                    } finally {
                      seedingRef.current = false;
                    }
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

  editorInstanceRef.current = editor;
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
          ydocHub.clearUndoHistory(leafId);
        }
      }
    }
  }, [editor, leafId, leaf?.id, managed]);

  useEffect(() => {
    if (!editor || sourceMode) return;
    if (initialCaret) {
      applyEditorInitialCaret(editor, initialCaret);
      onInitialCaretConsumed?.();
      return;
    }
    if (autoFocus) editor.commands.focus('end');
  }, [editor, autoFocus, initialCaret, onInitialCaretConsumed, sourceMode]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const dom = editor.view?.dom;
    if (!dom) return;
    if (autoState && suggestions.length > 0) {
      const clampedIdx = Math.max(0, Math.min(suggestions.length - 1, autoState.index));
      dom.setAttribute('aria-expanded', 'true');
      dom.setAttribute('aria-controls', listboxId);
      dom.setAttribute('aria-activedescendant', getAutocompleteOptionDomId(listboxId, clampedIdx));
    } else {
      dom.removeAttribute('aria-expanded');
      dom.removeAttribute('aria-controls');
      dom.removeAttribute('aria-activedescendant');
    }
  }, [editor, autoState, suggestions.length, listboxId]);

  const { handleSourceChange } = useCureEditorPersistence({
    leafId,
    editor,
    managed,
    sourceMode,
    seedingRef,
    flushPendingNowRef,
    onCompositionEndFlushRef,
    setSourceDraft,
    updateLeafContentCache
  });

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
          listboxId={listboxId}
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

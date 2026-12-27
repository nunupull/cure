import { Suspense, lazy, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import Placeholder from '@tiptap/extension-placeholder';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import Highlight from '@tiptap/extension-highlight';
import Typography from '@tiptap/extension-typography';
import * as Y from 'yjs';
import {
  Bold,
  CheckSquare,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Highlighter,
  Italic,
  List,
  ListOrdered,
  Minus,
  Quote,
  Strikethrough
} from 'lucide-react';
import { extractTitleFromMarkdown, markdownToPlainText } from '@cure/core';
import { uint8ToBase64, ydocHub } from '../store/ydocHub';
import { useVaultStore } from '../store/vaultStore';
import { htmlToMarkdown, markdownToHtml } from './markdownCodec';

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

interface SlashItem {
  id: string;
  label: string;
  keywords: string;
  icon: typeof Heading1;
  run: (editor: NonNullable<ReturnType<typeof useEditor>>) => void;
}

const SLASH_ITEMS: SlashItem[] = [
  { id: 'h1', label: '一级标题', keywords: 'h1 heading 标题', icon: Heading1, run: (e) => e.chain().focus().toggleHeading({ level: 1 }).run() },
  { id: 'h2', label: '二级标题', keywords: 'h2 heading 标题', icon: Heading2, run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run() },
  { id: 'h3', label: '三级标题', keywords: 'h3 heading 标题', icon: Heading3, run: (e) => e.chain().focus().toggleHeading({ level: 3 }).run() },
  { id: 'bullet', label: '无序列表', keywords: 'ul bullet list 列表', icon: List, run: (e) => e.chain().focus().toggleBulletList().run() },
  { id: 'ordered', label: '有序列表', keywords: 'ol ordered list 编号', icon: ListOrdered, run: (e) => e.chain().focus().toggleOrderedList().run() },
  { id: 'task', label: '待办清单', keywords: 'todo task check 待办', icon: CheckSquare, run: (e) => e.chain().focus().toggleTaskList().run() },
  { id: 'quote', label: '引用块', keywords: 'quote blockquote 引用', icon: Quote, run: (e) => e.chain().focus().toggleBlockquote().run() },
  { id: 'code', label: '代码块', keywords: 'code pre 代码', icon: Code, run: (e) => e.chain().focus().toggleCodeBlock().run() },
  { id: 'hr', label: '分隔线', keywords: 'hr divider 分隔', icon: Minus, run: (e) => e.chain().focus().setHorizontalRule().run() }
];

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
  const [slashState, setSlashState] = useState<{ query: string; index: number; top: number; left: number } | null>(null);
  const [bubblePos, setBubblePos] = useState<{ top: number; left: number } | null>(null);
  const [sourceDraft, setSourceDraft] = useState(leaf?.contentMd ?? '');

  const filteredSlash = useMemo(() => {
    if (!slashState) return [];
    const q = slashState.query.toLowerCase();
    if (!q) return SLASH_ITEMS;
    return SLASH_ITEMS.filter(
      (item) => item.label.toLowerCase().includes(q) || item.keywords.toLowerCase().includes(q)
    );
  }, [slashState]);

  const keydownStateRef = useRef<{
    slashState: { query: string; index: number; top: number; left: number } | null;
    filteredSlash: typeof SLASH_ITEMS;
    editor: Editor | null;
    onNavigatePrev?: () => void;
    onNavigateNext?: () => void;
    onSplitAtCursor?: (beforeMd: string, afterMd: string) => void;
  }>({
    slashState: null,
    filteredSlash: [],
    editor: null,
    onNavigatePrev,
    onNavigateNext,
    onSplitAtCursor
  });

  const editor = useEditor(
    {
      immediatelyRender: false,
      extensions: [
        StarterKit.configure({
          undoRedo: false,
          heading: { levels: [1, 2, 3, 4] }
        }),
        Collaboration.configure({
          document: managed.doc,
          field: 'content'
        }),
        Placeholder.configure({ placeholder }),
        TaskList,
        TaskItem.configure({ nested: true }),
        Highlight.configure({ multicolor: true }),
        Typography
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
            slashState: curSlash,
            filteredSlash: curFiltered,
            editor: curEditor,
            onNavigatePrev: navPrev,
            onNavigateNext: navNext,
            onSplitAtCursor: splitAtCursor
          } = keydownStateRef.current;

          if (curSlash && curFiltered.length > 0) {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setSlashState((s) => (s ? { ...s, index: (s.index + 1) % curFiltered.length } : null));
              return true;
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault();
              setSlashState((s) =>
                s ? { ...s, index: (s.index - 1 + curFiltered.length) % curFiltered.length } : null
              );
              return true;
            }
            if (event.key === 'Enter' && !event.isComposing) {
              event.preventDefault();
              const chosen = curFiltered[curSlash.index] ?? curFiltered[0];
              if (chosen && curEditor) {
                const { from } = view.state.selection;
                const deleteFrom = Math.max(0, from - curSlash.query.length - 1);
                curEditor.chain().focus().deleteRange({ from: deleteFrom, to: from }).run();
                chosen.run(curEditor);
              }
              setSlashState(null);
              return true;
            }
            if (event.key === 'Escape') {
              setSlashState(null);
              return true;
            }
          }

          // Cross-leaf keyboard seam navigation in Manuscript view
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
              const fullMd = htmlToMarkdown(curEditor.getHTML());
              const ratio = selection.from / Math.max(1, doc.content.size);
              const splitPos = Math.round(fullMd.length * ratio);
              const before = fullMd.slice(0, splitPos).trim();
              const after = fullMd.slice(splitPos).trim();
              if (before && after) {
                curEditor.commands.setContent(markdownToHtml(before), { emitUpdate: true });
                splitAtCursor(before, after);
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
      onFocus: () => {
        onFocus?.();
      },
      onBlur: () => {
        setTimeout(() => {
          setBubblePos(null);
          setSlashState(null);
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
      onUpdate: ({ editor: ed }) => {
        const { $from } = ed.state.selection;
        const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
        const m = /(?:^|\s)\/([a-zA-Z0-9\u4e00-\u9fff]*)$/.exec(textBefore);
        if (m && ed.isFocused && wrapperRef.current) {
          const wrapRect = wrapperRef.current.getBoundingClientRect();
          const coords = ed.view.coordsAtPos($from.pos);
          setSlashState({
            query: m[1] ?? '',
            index: 0,
            top: coords.bottom - wrapRect.top + 6,
            left: Math.max(0, coords.left - wrapRect.left)
          });
        } else {
          setSlashState(null);
        }
      }
    },
    [leafId, managed.doc, variant]
  );

  keydownStateRef.current = {
    slashState,
    filteredSlash,
    editor,
    onNavigatePrev,
    onNavigateNext,
    onSplitAtCursor
  };

  // Seed initial Y.Doc fragment from persisted Markdown exactly once when no binary history exists
  useEffect(() => {
    if (!editor || !leaf || managed.disposed) return;
    if (ydocHub.needsMarkdownSeed(leafId)) {
      ydocHub.markSeeded(leafId);
      if (leaf.contentMd.trim()) {
        editor.commands.setContent(markdownToHtml(leaf.contentMd), { emitUpdate: false });
      }
    }
  }, [editor, leafId, leaf?.id, managed]);

  // Auto-focus when requested
  useEffect(() => {
    if (editor && autoFocus && !sourceMode) {
      editor.commands.focus('end');
    }
  }, [editor, autoFocus, sourceMode]);

  // Observe Y.Doc updates and persist merged binary deltas with 320ms debounce
  useEffect(() => {
    const flush = (): void => {
      if (managed.disposed || pendingUpdatesRef.current.length === 0 || !editor) return;
      // On the very first binary save after seeding from Markdown, persist the complete Y.Doc state
      // (seed + user edit) so reloading or syncing never receives an orphaned delta missing its base.
      const isFirstBinarySave = !managed.hasBinaryHistory;
      const merged = isFirstBinarySave
        ? Y.encodeStateAsUpdate(managed.doc)
        : Y.mergeUpdates(pendingUpdatesRef.current);
      pendingUpdatesRef.current = [];
      if (isFirstBinarySave) ydocHub.markHasBinaryHistory(leafId);
      const html = editor.getHTML();
      const md = htmlToMarkdown(html);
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

    const onDocUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === 'hydration' || origin === 'remote-sync') return;
      // Only the focused instance persists when multiple views (Desk + Manuscript) share the same Y.Doc
      if (editor && !editor.isFocused) return;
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
      if (hadPending || pendingUpdatesRef.current.length > 0) {
        flush();
      }
    };
  }, [managed, managed.doc, editor, leafId, updateLeafContentCache]);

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
    editor.commands.setContent(markdownToHtml(nextMd), { emitUpdate: false });
    const plain = markdownToPlainText(nextMd);
    const fullState = ydocHub.encodeFullState(leafId);
    ydocHub.markHasBinaryHistory(leafId);
    updateLeafContentCache(
      leafId,
      nextMd,
      plain,
      extractTitleFromMarkdown(nextMd),
      fullState
    );
  };

  // Sync draft when toggling into Markdown source mode; flush pending source edits when leaving source mode
  useEffect(() => {
    if (sourceMode && editor) {
      setSourceDraft(htmlToMarkdown(editor.getHTML()));
    }
    return () => {
      if (sourceMode && pendingSourceMdRef.current !== null) {
        flushSourceEditRef.current();
      }
    };
  }, [sourceMode, editor]);

  // Flush pending source edits on unmount so rapid date switches or tab closes never drop typing
  useEffect(() => {
    return () => {
      if (sourceTimerRef.current !== null || pendingSourceMdRef.current !== null) {
        flushSourceEditRef.current();
      }
    };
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
            <Bold size={13.5} strokeWidth={1.8} />
          </BubbleBtn>
          <BubbleBtn active={editor.isActive('italic')} title="斜体" onClick={() => editor.chain().focus().toggleItalic().run()}>
            <Italic size={13.5} strokeWidth={1.8} />
          </BubbleBtn>
          <BubbleBtn active={editor.isActive('strike')} title="删除线" onClick={() => editor.chain().focus().toggleStrike().run()}>
            <Strikethrough size={13.5} strokeWidth={1.8} />
          </BubbleBtn>
          <BubbleBtn active={editor.isActive('code')} title="行内代码" onClick={() => editor.chain().focus().toggleCode().run()}>
            <Code size={13.5} strokeWidth={1.8} />
          </BubbleBtn>
          <BubbleBtn active={editor.isActive('highlight')} title="高亮" onClick={() => editor.chain().focus().toggleHighlight().run()}>
            <Highlighter size={13.5} strokeWidth={1.8} />
          </BubbleBtn>
        </div>
      )}

      {slashState && filteredSlash.length > 0 && editor && (
        <div
          className="cure-elevated cure-pop-in absolute w-44 rounded-[var(--radius-md)] py-1"
          style={{ top: slashState.top, left: slashState.left, zIndex: 'var(--z-popover)' }}
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {filteredSlash.map((item, idx) => {
            const Icon = item.icon;
            const active = idx === slashState.index;
            return (
              <button
                key={item.id}
                type="button"
                className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[13px] text-ink"
                style={{ backgroundColor: active ? 'var(--wash-hover)' : 'transparent' }}
                onClick={() => {
                  const { from } = editor.state.selection;
                  const deleteFrom = Math.max(0, from - slashState.query.length - 1);
                  editor.chain().focus().deleteRange({ from: deleteFrom, to: from }).run();
                  item.run(editor);
                  setSlashState(null);
                }}
              >
                <Icon size={14} strokeWidth={1.6} className="text-ink-muted" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      )}

      <EditorContent editor={editor} />
    </div>
  );
}

function BubbleBtn({
  active,
  title,
  onClick,
  children
}: {
  active: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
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

import { useEffect, useMemo, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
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
import { MarkdownSourceEditor } from './MarkdownSourceEditor';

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
  const managed = useMemo(() => ydocHub.getOrCreate(leafId), [leafId]);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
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
          if (slashState && filteredSlash.length > 0) {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setSlashState((s) => (s ? { ...s, index: (s.index + 1) % filteredSlash.length } : null));
              return true;
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault();
              setSlashState((s) =>
                s ? { ...s, index: (s.index - 1 + filteredSlash.length) % filteredSlash.length } : null
              );
              return true;
            }
            if (event.key === 'Enter' && !event.isComposing) {
              event.preventDefault();
              const chosen = filteredSlash[slashState.index] ?? filteredSlash[0];
              if (chosen && editor) {
                const { from } = view.state.selection;
                const deleteFrom = Math.max(0, from - slashState.query.length - 1);
                editor.chain().focus().deleteRange({ from: deleteFrom, to: from }).run();
                chosen.run(editor);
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
            if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key === 'Enter' && onSplitAtCursor && editor) {
              event.preventDefault();
              const fullMd = htmlToMarkdown(editor.getHTML());
              const ratio = selection.from / Math.max(1, doc.content.size);
              const splitPos = Math.round(fullMd.length * ratio);
              const before = fullMd.slice(0, splitPos).trim();
              const after = fullMd.slice(splitPos).trim();
              if (before && after) {
                editor.commands.setContent(markdownToHtml(before), { emitUpdate: true });
                onSplitAtCursor(before, after);
              }
              return true;
            }
            if (event.key === 'ArrowUp' && !event.shiftKey && selection.empty && onNavigatePrev) {
              if (view.endOfTextblock('up') && selection.$from.start(1) <= 1) {
                event.preventDefault();
                onNavigatePrev();
                return true;
              }
            }
            if (event.key === 'ArrowDown' && !event.shiftKey && selection.empty && onNavigateNext) {
              if (view.endOfTextblock('down') && selection.$from.pos >= doc.content.size - 2) {
                event.preventDefault();
                onNavigateNext();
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

  // Seed initial Y.Doc fragment from persisted Markdown exactly once when no binary history exists
  useEffect(() => {
    if (!editor || !leaf) return;
    if (ydocHub.needsMarkdownSeed(leafId)) {
      ydocHub.markSeeded(leafId);
      if (leaf.contentMd.trim()) {
        editor.commands.setContent(markdownToHtml(leaf.contentMd), { emitUpdate: false });
      }
    }
  }, [editor, leafId, leaf?.id]);

  // Auto-focus when requested
  useEffect(() => {
    if (editor && autoFocus && !sourceMode) {
      editor.commands.focus('end');
    }
  }, [editor, autoFocus, sourceMode]);

  // Observe Y.Doc updates and persist merged binary deltas with 320ms debounce
  useEffect(() => {
    const flush = (): void => {
      if (pendingUpdatesRef.current.length === 0 || !editor) return;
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

    const onDocUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === 'hydration' || origin === 'remote-sync') return;
      // Only the focused instance persists when multiple views (Desk + Manuscript) share the same Y.Doc
      if (editor && !editor.isFocused) return;
      pendingUpdatesRef.current.push(update);
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        flush();
      }, 320);
    };

    managed.doc.on('update', onDocUpdate);
    return () => {
      managed.doc.off('update', onDocUpdate);
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        flush();
      }
    };
  }, [managed.doc, editor, leafId, updateLeafContentCache]);

  // Sync draft when toggling into Markdown source mode
  useEffect(() => {
    if (sourceMode && editor) {
      setSourceDraft(htmlToMarkdown(editor.getHTML()));
    }
  }, [sourceMode, editor]);

  const handleSourceChange = (nextMd: string): void => {
    setSourceDraft(nextMd);
    if (!editor) return;
    editor.commands.setContent(markdownToHtml(nextMd), { emitUpdate: true });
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

  if (sourceMode) {
    return (
      <MarkdownSourceEditor value={sourceDraft} onChange={handleSourceChange} autoFocus={autoFocus} />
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
          <BubbleBtn active={editor.isActive('highlight')} title="藤黄高亮" onClick={() => editor.chain().focus().toggleHighlight().run()}>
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

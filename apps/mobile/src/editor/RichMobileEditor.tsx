import { useEffect, useMemo, useRef, useState } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Highlight from '@tiptap/extension-highlight';
import Placeholder from '@tiptap/extension-placeholder';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import Typography from '@tiptap/extension-typography';
import { AnimatePresence, motion } from 'motion/react';
import {
  Bold,
  CheckSquare,
  ChevronDown,
  Code,
  Hash,
  Heading2,
  Heading3,
  Highlighter,
  Link2,
  List,
  ListOrdered,
  Quote,
  Redo2,
  Search,
  Undo2
} from 'lucide-react';
import type { Leaf } from '@cure/core';
import { haptic } from '../utils/haptic';
import { htmlToMarkdown, markdownToHtml } from './markdownCodec';

export interface RichMobileEditorProps {
  initialMarkdown: string;
  resetKey: string;
  placeholder?: string;
  autoFocus?: boolean;
  compact?: boolean;
  onChangeMarkdown: (md: string) => void;
  onEditorReady?: (editor: Editor | null) => void;
}

export function RichMobileEditor({
  initialMarkdown,
  resetKey,
  placeholder = '直接写想法…',
  autoFocus = false,
  compact = false,
  onChangeMarkdown,
  onEditorReady
}: RichMobileEditorProps) {
  const onChangeRef = useRef(onChangeMarkdown);
  onChangeRef.current = onChangeMarkdown;
  const loadedKeyRef = useRef<string>('');

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] }
      }),
      Highlight,
      TaskList,
      TaskItem.configure({ nested: true }),
      Typography,
      Placeholder.configure({
        placeholder
      })
    ],
    content: markdownToHtml(initialMarkdown),
    editorProps: {
      attributes: {
        class: `cure-mobile-prose cure-mobile-wysiwyg focus:outline-none ${
          compact ? 'min-h-[116px]' : 'min-h-[320px]'
        }`,
        spellcheck: 'false'
      }
    },
    onUpdate: ({ editor: ed }) => {
      onChangeRef.current(htmlToMarkdown(ed.getHTML()));
    }
  });

  useEffect(() => {
    onEditorReady?.(editor ?? null);
    return () => onEditorReady?.(null);
  }, [editor, onEditorReady]);

  useEffect(() => {
    if (!editor) return;
    if (loadedKeyRef.current !== resetKey) {
      loadedKeyRef.current = resetKey;
      editor.commands.setContent(markdownToHtml(initialMarkdown), { emitUpdate: false });
      if (autoFocus) {
        window.setTimeout(() => {
          editor.commands.focus('end');
        }, 160);
      }
    }
  }, [editor, resetKey, initialMarkdown, autoFocus]);

  return <EditorContent editor={editor} />;
}

interface MobileFormatBarProps {
  editor: Editor | null;
  leaves: Leaf[];
  currentLeafId?: string | null;
  compact?: boolean;
  onDismissKeyboard?: () => void;
}

export function MobileFormatBar({
  editor,
  leaves,
  currentLeafId,
  compact = false,
  onDismissKeyboard
}: MobileFormatBarProps) {
  const [, setTick] = useState(0);
  const [tray, setTray] = useState<'none' | 'link' | 'tag'>('none');
  const [query, setQuery] = useState('');
  const [newTag, setNewTag] = useState('');

  useEffect(() => {
    if (!editor) return;
    const refresh = () => setTick((t) => t + 1);
    editor.on('selectionUpdate', refresh);
    editor.on('transaction', refresh);
    return () => {
      editor.off('selectionUpdate', refresh);
      editor.off('transaction', refresh);
    };
  }, [editor]);

  const linkCandidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return leaves
      .filter((l) => l.id !== currentLeafId && l.title.trim().length > 0)
      .filter((l) => !q || l.title.toLowerCase().includes(q))
      .slice(0, 14);
  }, [leaves, currentLeafId, query]);

  const existingTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const l of leaves) {
      for (const t of l.tags) {
        counts.set(t, (counts.get(t) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([tag]) => tag)
      .slice(0, 16);
  }, [leaves]);

  const keepFocus = (e: React.MouseEvent | React.PointerEvent) => {
    e.preventDefault();
  };

  const runCmd = (fn: (ed: Editor) => void) => {
    if (!editor) return;
    haptic(6);
    fn(editor);
  };

  const cycleHeading = (ed: Editor) => {
    if (ed.isActive('heading', { level: 2 })) {
      ed.chain().focus().toggleHeading({ level: 3 }).run();
    } else if (ed.isActive('heading', { level: 3 })) {
      ed.chain().focus().setParagraph().run();
    } else {
      ed.chain().focus().toggleHeading({ level: 2 }).run();
    }
  };

  const insertWikilink = (title: string) => {
    if (!editor) return;
    haptic(8);
    editor.chain().focus().insertContent(`[[${title}]] `).run();
    setTray('none');
    setQuery('');
  };

  const insertTag = (raw: string) => {
    const clean = raw.replace(/^#+/, '').trim();
    if (!editor || !clean) return;
    haptic(8);
    editor.chain().focus().insertContent(`#${clean} `).run();
    setNewTag('');
    setTray('none');
  };

  const isH2 = editor?.isActive('heading', { level: 2 }) ?? false;
  const isH3 = editor?.isActive('heading', { level: 3 }) ?? false;
  const isHeading = isH2 || isH3 || (editor?.isActive('heading', { level: 1 }) ?? false);
  const isBold = editor?.isActive('bold') ?? false;
  const isHighlight = editor?.isActive('highlight') ?? false;
  const isTask = editor?.isActive('taskList') ?? false;
  const isBullet = editor?.isActive('bulletList') ?? false;
  const isOrdered = editor?.isActive('orderedList') ?? false;
  const isQuote = editor?.isActive('blockquote') ?? false;
  const isCode = editor?.isActive('code') ?? false;
  const canUndo = editor?.can().undo() ?? false;
  const canRedo = editor?.can().redo() ?? false;

  const buttons = compact
    ? [
        {
          id: 'heading',
          label: isH3 ? '小标题' : '标题',
          icon: isH3 ? Heading3 : Heading2,
          active: isHeading,
          run: cycleHeading
        },
        {
          id: 'bold',
          label: '加粗',
          icon: Bold,
          active: isBold,
          run: (ed: Editor) => ed.chain().focus().toggleBold().run()
        },
        {
          id: 'highlight',
          label: '高亮',
          icon: Highlighter,
          active: isHighlight,
          run: (ed: Editor) => ed.chain().focus().toggleHighlight().run()
        },
        {
          id: 'task',
          label: '待办',
          icon: CheckSquare,
          active: isTask,
          run: (ed: Editor) => ed.chain().focus().toggleTaskList().run()
        },
        {
          id: 'bullet',
          label: '列表',
          icon: List,
          active: isBullet,
          run: (ed: Editor) => ed.chain().focus().toggleBulletList().run()
        },
        {
          id: 'quote',
          label: '引用',
          icon: Quote,
          active: isQuote,
          run: (ed: Editor) => ed.chain().focus().toggleBlockquote().run()
        }
      ]
    : [
        {
          id: 'heading',
          label: isH3 ? '小标题' : '标题',
          icon: isH3 ? Heading3 : Heading2,
          active: isHeading,
          run: cycleHeading
        },
        {
          id: 'bold',
          label: '加粗',
          icon: Bold,
          active: isBold,
          run: (ed: Editor) => ed.chain().focus().toggleBold().run()
        },
        {
          id: 'highlight',
          label: '高亮',
          icon: Highlighter,
          active: isHighlight,
          run: (ed: Editor) => ed.chain().focus().toggleHighlight().run()
        },
        {
          id: 'task',
          label: '待办',
          icon: CheckSquare,
          active: isTask,
          run: (ed: Editor) => ed.chain().focus().toggleTaskList().run()
        },
        {
          id: 'bullet',
          label: '列表',
          icon: List,
          active: isBullet,
          run: (ed: Editor) => ed.chain().focus().toggleBulletList().run()
        },
        {
          id: 'ordered',
          label: '编号',
          icon: ListOrdered,
          active: isOrdered,
          run: (ed: Editor) => ed.chain().focus().toggleOrderedList().run()
        },
        {
          id: 'quote',
          label: '引用',
          icon: Quote,
          active: isQuote,
          run: (ed: Editor) => ed.chain().focus().toggleBlockquote().run()
        },
        {
          id: 'code',
          label: '代码',
          icon: Code,
          active: isCode,
          run: (ed: Editor) => ed.chain().focus().toggleCode().run()
        }
      ];

  return (
    <div style={{ backgroundColor: 'var(--surface-shell)' }} className="border-t border-[var(--hairline)]">
      {/* Expandable inline picker tray above keyboard — zero symbol typing for [[links]] & #tags */}
      <AnimatePresence>
        {tray !== 'none' && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.16 }}
            style={{ backgroundColor: 'var(--surface-elevated)' }}
            className="overflow-hidden border-b border-[var(--hairline)]"
          >
            {tray === 'link' ? (
              <div className="space-y-2 px-3 py-2.5">
                <div className="flex items-center gap-2 rounded-[10px] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5">
                  <Search size={13.5} className="shrink-0 text-ink-faint" />
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索要关联的卡片…"
                    className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-faint focus:outline-none"
                  />
                </div>
                <div className="cure-no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5">
                  {linkCandidates.length === 0 ? (
                    <span className="py-1 text-[12px] text-ink-faint">没有可关联的卡片</span>
                  ) : (
                    linkCandidates.map((l) => (
                      <button
                        key={l.id}
                        type="button"
                        onMouseDown={keepFocus}
                        onClick={() => insertWikilink(l.title)}
                        className="shrink-0 rounded-full bg-[var(--accent-indigo-soft)] px-3 py-1 text-[12.5px] font-medium text-[var(--accent-indigo)] active:scale-95"
                      >
                        {l.title}
                      </button>
                    ))
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-2 px-3 py-2.5">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    insertTag(newTag);
                  }}
                  className="flex items-center gap-2 rounded-[10px] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5"
                >
                  <Hash size={13.5} className="shrink-0 text-ink-faint" />
                  <input
                    value={newTag}
                    onChange={(e) => setNewTag(e.target.value)}
                    placeholder="输入新标签后点添加…"
                    className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-faint focus:outline-none"
                  />
                  {newTag.trim() && (
                    <button
                      type="submit"
                      className="rounded-full bg-[var(--accent-seal)] px-2.5 py-0.5 text-[11.5px] font-semibold text-[var(--ink-on-seal)]"
                    >
                      添加
                    </button>
                  )}
                </form>
                {existingTags.length > 0 && (
                  <div className="cure-no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5">
                    {existingTags.map((t) => (
                      <button
                        key={t}
                        type="button"
                        onMouseDown={keepFocus}
                        onClick={() => insertTag(t)}
                        className="shrink-0 rounded-full bg-sunken px-2.5 py-1 text-[12px] text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
                      >
                        #{t}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main docked touch rail */}
      <div className="flex items-center gap-1 px-2 py-1.5">
        <div className="cure-no-scrollbar flex flex-1 items-center gap-1 overflow-x-auto">
          {buttons.map((b) => {
            const Icon = b.icon;
            return (
              <button
                key={b.id}
                type="button"
                aria-label={b.label}
                aria-pressed={b.active}
                onMouseDown={keepFocus}
                onClick={() => runCmd(b.run)}
                className="flex h-9 shrink-0 items-center justify-center gap-1 rounded-[10px] px-2.5 text-[12.5px] font-medium transition-colors"
                style={{
                  backgroundColor: b.active ? 'var(--accent-seal-soft)' : 'transparent',
                  color: b.active ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                }}
              >
                <Icon size={16.5} />
                {!compact && <span className="whitespace-nowrap">{b.label}</span>}
              </button>
            );
          })}

          {!compact && (
            <>
              <div className="mx-0.5 h-4 w-px shrink-0 bg-[var(--hairline)]" />

              <button
                type="button"
                aria-label="关联卡片"
                aria-pressed={tray === 'link'}
                onMouseDown={keepFocus}
                onClick={() => {
                  haptic(6);
                  setTray((prev) => (prev === 'link' ? 'none' : 'link'));
                }}
                className="flex h-9 shrink-0 items-center gap-1 rounded-[10px] px-2.5 text-[12.5px] font-medium transition-colors"
                style={{
                  backgroundColor: tray === 'link' ? 'var(--accent-indigo-soft)' : 'transparent',
                  color: tray === 'link' ? 'var(--accent-indigo)' : 'var(--ink-secondary)'
                }}
              >
                <Link2 size={16} />
                <span className="whitespace-nowrap">关联</span>
              </button>

              <button
                type="button"
                aria-label="插入标签"
                aria-pressed={tray === 'tag'}
                onMouseDown={keepFocus}
                onClick={() => {
                  haptic(6);
                  setTray((prev) => (prev === 'tag' ? 'none' : 'tag'));
                }}
                className="flex h-9 shrink-0 items-center gap-1 rounded-[10px] px-2.5 text-[12.5px] font-medium transition-colors"
                style={{
                  backgroundColor: tray === 'tag' ? 'var(--accent-seal-soft)' : 'transparent',
                  color: tray === 'tag' ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                }}
              >
                <Hash size={15.5} />
                <span className="whitespace-nowrap">标签</span>
              </button>

              <div className="mx-0.5 h-4 w-px shrink-0 bg-[var(--hairline)]" />

              <button
                type="button"
                aria-label="撤销"
                disabled={!canUndo}
                onMouseDown={keepFocus}
                onClick={() => runCmd((ed) => ed.chain().focus().undo().run())}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary disabled:opacity-30"
              >
                <Undo2 size={16} />
              </button>
              <button
                type="button"
                aria-label="重做"
                disabled={!canRedo}
                onMouseDown={keepFocus}
                onClick={() => runCmd((ed) => ed.chain().focus().redo().run())}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary disabled:opacity-30"
              >
                <Redo2 size={16} />
              </button>
            </>
          )}
        </div>

        {onDismissKeyboard && !compact && (
          <button
            type="button"
            aria-label="收起键盘"
            onClick={() => {
              editor?.commands.blur();
              onDismissKeyboard();
            }}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border-l border-[var(--hairline)] pl-1 text-ink-muted"
          >
            <ChevronDown size={18} />
          </button>
        )}
      </div>
    </div>
  );
}

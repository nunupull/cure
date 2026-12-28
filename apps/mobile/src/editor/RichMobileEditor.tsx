import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Highlight from '@tiptap/extension-highlight';
import Placeholder from '@tiptap/extension-placeholder';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import Typography from '@tiptap/extension-typography';
import { AnimatePresence, motion } from 'motion/react';
import {
  Bold, CheckSquare, ChevronDown, Code, Hash, Heading2, Heading3,
  Highlighter, Link2, List, ListOrdered, Quote, Redo2, Search, Undo2
} from 'lucide-react';
import type { Leaf } from '@cure/core';
import { haptic } from '../utils/haptic';
import { sharedMobileRelationCache } from '../utils/mobileRelationIndex';
import { registerMobileNestedBackHandler } from '../utils/useAndroidBackButton';
import { htmlToMarkdown, markdownToHtml } from './markdownCodec';
import { MobileAcademicExtensions } from './mobileAcademicExtensions';
import { MobileInlineAutocomplete } from './MobileInlineAutocomplete';

export function isLiveEditor(ed: Editor | null | undefined): ed is Editor {
  return Boolean(ed && !ed.isDestroyed);
}

export interface RichMobileEditorProps {
  initialMarkdown: string;
  resetKey: string;
  placeholder?: string;
  autoFocus?: boolean;
  compact?: boolean;
  onChangeMarkdown: (md: string) => void;
  onLiveDraftPresence?: (hasText: boolean) => void;
  onEditorReady?: (editor: Editor | null) => void;
}

export function RichMobileEditor({
  initialMarkdown,
  resetKey,
  placeholder = '直接写想法…',
  autoFocus = false,
  compact = false,
  onChangeMarkdown,
  onLiveDraftPresence,
  onEditorReady
}: RichMobileEditorProps) {
  const onChangeRef = useRef(onChangeMarkdown);
  onChangeRef.current = onChangeMarkdown;
  const onPresenceRef = useRef(onLiveDraftPresence);
  onPresenceRef.current = onLiveDraftPresence;
  const loadedKeyRef = useRef<string>('');

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] }
      }),
      Highlight,
      TaskList,
      TaskItem.configure({ nested: true }),
      Typography,
      ...MobileAcademicExtensions,
      Placeholder.configure({
        placeholder
      })
    ],
    [placeholder]
  );

  const editorProps = useMemo(
    () => ({
      attributes: {
        class: `cure-mobile-prose cure-mobile-wysiwyg focus:outline-none ${
          compact ? 'min-h-[116px]' : 'min-h-[320px]'
        }`,
        spellcheck: 'false'
      }
    }),
    [compact]
  );

  const initialHtml = useMemo(() => markdownToHtml(initialMarkdown), [resetKey]);

  const handleUpdate = useCallback(({ editor: ed }: { editor: Editor }) => {
    if (ed.isDestroyed) return;
    onPresenceRef.current?.(Boolean((ed.view?.dom?.textContent ?? '').trim()));
    if (!ed.view?.composing) {
      onChangeRef.current(htmlToMarkdown(ed.getHTML()));
    }
  }, []);

  const editor = useEditor({
    immediatelyRender: false,
    extensions,
    content: initialHtml,
    editorProps,
    onUpdate: handleUpdate
  });

  // Flush Markdown serialization cleanly once CJK Pinyin IME composition commits, and notify live pre-edit presence
  useEffect(() => {
    if (!isLiveEditor(editor)) return;
    const dom = editor.view?.dom;
    if (!dom) return;
    const onLiveInput = () => {
      if (isLiveEditor(editor)) {
        onPresenceRef.current?.(Boolean((dom.textContent ?? '').trim()));
      }
    };
    const onCompEnd = () => {
      if (isLiveEditor(editor)) {
        const md = htmlToMarkdown(editor.getHTML());
        onPresenceRef.current?.(Boolean(md.trim()));
        onChangeRef.current(md);
      }
    };
    dom.addEventListener('input', onLiveInput);
    dom.addEventListener('compositionupdate', onLiveInput);
    dom.addEventListener('compositionend', onCompEnd);
    return () => {
      dom.removeEventListener('input', onLiveInput);
      dom.removeEventListener('compositionupdate', onLiveInput);
      dom.removeEventListener('compositionend', onCompEnd);
    };
  }, [editor]);

  useEffect(() => {
    onEditorReady?.(isLiveEditor(editor) ? editor : null);
    return () => onEditorReady?.(null);
  }, [editor, onEditorReady]);

  useEffect(() => {
    if (!isLiveEditor(editor)) return;
    let focusTimer: number | null = null;
    if (loadedKeyRef.current !== resetKey) {
      loadedKeyRef.current = resetKey;
      editor.commands.setContent(markdownToHtml(initialMarkdown), { emitUpdate: false });
      if (autoFocus) {
        focusTimer = window.setTimeout(() => {
          if (isLiveEditor(editor)) {
            editor.commands.focus('end');
          }
        }, 160);
      }
    }
    return () => {
      if (focusTimer !== null) window.clearTimeout(focusTimer);
    };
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
  const liveEditor = isLiveEditor(editor) ? editor : null;
  const [, setTick] = useState(0);
  const [tray, setTray] = useState<'none' | 'link' | 'tag'>('none');
  const [query, setQuery] = useState('');
  const [newTag, setNewTag] = useState('');

  useEffect(() => {
    if (!liveEditor) return;
    const refresh = () => setTick((t) => t + 1);
    liveEditor.on('selectionUpdate', refresh);
    liveEditor.on('transaction', refresh);
    return () => {
      liveEditor.off('selectionUpdate', refresh);
      liveEditor.off('transaction', refresh);
    };
  }, [liveEditor]);

  useEffect(() => {
    if (tray === 'none') return;
    return registerMobileNestedBackHandler(() => {
      setTray('none');
      return true;
    });
  }, [tray]);

  const linkCandidates = useMemo(() => {
    if (tray !== 'link') return [];
    const q = query.trim().toLowerCase();
    return leaves
      .filter((l) => l.deletedAtHlc === null && l.id !== currentLeafId && l.title.trim().length > 0)
      .filter((l) => !q || l.title.toLowerCase().includes(q))
      .slice(0, 14);
  }, [tray, leaves, currentLeafId, query]);

  const existingTags = useMemo(
    () => (tray === 'tag' ? sharedMobileRelationCache.sync(leaves).topTags.slice(0, 18) : []),
    [tray, leaves]
  );

  const keepFocus = (e: React.MouseEvent | React.PointerEvent) => {
    e.preventDefault();
  };

  const runCmd = (fn: (ed: Editor) => void) => {
    if (!liveEditor) return;
    haptic(6);
    fn(liveEditor);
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
    if (!liveEditor) return;
    haptic(8);
    liveEditor.chain().focus().insertContent(`[[${title}]] `).run();
    setTray('none');
    setQuery('');
  };

  const insertTag = (raw: string) => {
    const clean = raw.replace(/^#+/, '').trim();
    if (!liveEditor || !clean) return;
    haptic(8);
    liveEditor.chain().focus().insertContent(`#${clean} `).run();
    setNewTag('');
    setTray('none');
  };

  const isH2 = liveEditor?.isActive('heading', { level: 2 }) ?? false;
  const isH3 = liveEditor?.isActive('heading', { level: 3 }) ?? false;
  const isHeading = isH2 || isH3 || (liveEditor?.isActive('heading', { level: 1 }) ?? false);
  const isBold = liveEditor?.isActive('bold') ?? false;
  const isHighlight = liveEditor?.isActive('highlight') ?? false;
  const isTask = liveEditor?.isActive('taskList') ?? false;
  const isBullet = liveEditor?.isActive('bulletList') ?? false;
  const isOrdered = liveEditor?.isActive('orderedList') ?? false;
  const isQuote = liveEditor?.isActive('blockquote') ?? false;
  const isCode = liveEditor?.isActive('code') ?? false;
  const canUndo = liveEditor?.can().undo() ?? false;
  const canRedo = liveEditor?.can().redo() ?? false;

  const baseButtons = [
    { id: 'heading', label: isH3 ? '小标题' : '标题', icon: isH3 ? Heading3 : Heading2, active: isHeading, run: cycleHeading },
    { id: 'bold', label: '加粗', icon: Bold, active: isBold, run: (ed: Editor) => ed.chain().focus().toggleBold().run() },
    { id: 'highlight', label: '高亮', icon: Highlighter, active: isHighlight, run: (ed: Editor) => ed.chain().focus().toggleHighlight().run() },
    { id: 'task', label: '待办', icon: CheckSquare, active: isTask, run: (ed: Editor) => ed.chain().focus().toggleTaskList().run() },
    { id: 'bullet', label: '列表', icon: List, active: isBullet, run: (ed: Editor) => ed.chain().focus().toggleBulletList().run() }
  ];
  const buttons = compact
    ? [
        ...baseButtons,
        { id: 'quote', label: '引用', icon: Quote, active: isQuote, run: (ed: Editor) => ed.chain().focus().toggleBlockquote().run() }
      ]
    : [
        ...baseButtons,
        { id: 'ordered', label: '编号', icon: ListOrdered, active: isOrdered, run: (ed: Editor) => ed.chain().focus().toggleOrderedList().run() },
        { id: 'quote', label: '引用', icon: Quote, active: isQuote, run: (ed: Editor) => ed.chain().focus().toggleBlockquote().run() },
        { id: 'code', label: '代码', icon: Code, active: isCode, run: (ed: Editor) => ed.chain().focus().toggleCode().run() }
      ];

  return (
    <div style={{ backgroundColor: 'var(--surface-shell)' }} className="border-t border-[var(--hairline)]">
      <MobileInlineAutocomplete editor={editor} leaves={leaves} currentLeafId={currentLeafId} />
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
                        onPointerDown={keepFocus}
                        onMouseDown={keepFocus}
                        onClick={() => insertWikilink(l.title)}
                        className="min-h-[44px] shrink-0 rounded-full bg-[var(--accent-indigo-soft)] px-3.5 text-[12.5px] font-medium text-[var(--accent-indigo)] active:scale-95"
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
                      className="min-h-[44px] rounded-full bg-[var(--accent-seal)] px-3.5 text-[12px] font-semibold text-[var(--ink-on-seal)]"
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
                        onPointerDown={keepFocus}
                        onMouseDown={keepFocus}
                        onClick={() => insertTag(t)}
                        className="min-h-[44px] shrink-0 rounded-full bg-sunken px-3 text-[12px] text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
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
                onPointerDown={keepFocus}
                onMouseDown={keepFocus}
                onClick={() => runCmd(b.run)}
                className="flex h-11 min-w-[44px] shrink-0 items-center justify-center gap-1 rounded-[10px] px-2.5 text-[12.5px] font-medium transition-colors"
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
                onPointerDown={keepFocus}
                onMouseDown={keepFocus}
                onClick={() => {
                  haptic(6);
                  setTray((prev) => (prev === 'link' ? 'none' : 'link'));
                }}
                className="flex h-11 shrink-0 items-center gap-1 rounded-[10px] px-2.5 text-[12.5px] font-medium transition-colors"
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
                onPointerDown={keepFocus}
                onMouseDown={keepFocus}
                onClick={() => {
                  haptic(6);
                  setTray((prev) => (prev === 'tag' ? 'none' : 'tag'));
                }}
                className="flex h-11 shrink-0 items-center gap-1 rounded-[10px] px-2.5 text-[12.5px] font-medium transition-colors"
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
                onPointerDown={keepFocus}
                onMouseDown={keepFocus}
                onClick={() => runCmd((ed) => ed.chain().focus().undo().run())}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary disabled:opacity-30"
              >
                <Undo2 size={16} />
              </button>
              <button
                type="button"
                aria-label="重做"
                disabled={!canRedo}
                onPointerDown={keepFocus}
                onMouseDown={keepFocus}
                onClick={() => runCmd((ed) => ed.chain().focus().redo().run())}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] text-ink-secondary disabled:opacity-30"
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
              liveEditor?.commands.blur();
              onDismissKeyboard();
            }}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[10px] border-l border-[var(--hairline)] pl-1 text-ink-muted"
          >
            <ChevronDown size={18} />
          </button>
        )}
      </div>
    </div>
  );
}

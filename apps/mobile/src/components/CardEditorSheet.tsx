import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type { Editor } from '@tiptap/react';
import { Check, X } from 'lucide-react';
import { useMobileStore } from '../store/mobileStore';
import { htmlToMarkdown } from '../editor/markdownCodec';
import { MobileFormatBar, RichMobileEditor } from '../editor/RichMobileEditor';

export function CardEditorSheet() {
  const editingLeafId = useMobileStore((s) => s.editingLeafId);
  const setEditingLeafId = useMobileStore((s) => s.setEditingLeafId);
  const leaves = useMobileStore((s) => s.leaves);
  const updateLeaf = useMobileStore((s) => s.updateLeaf);

  const leaf = editingLeafId ? leaves.find((l) => l.id === editingLeafId) ?? null : null;
  const [draft, setDraft] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [viewportBox, setViewportBox] = useState<{ top: number; height: number } | null>(null);
  const openCountRef = useRef(0);
  const autoSaveTimerRef = useRef<number | null>(null);
  const lastSavedMdRef = useRef<string>('');

  useEffect(() => {
    if (leaf) {
      openCountRef.current += 1;
      setDraft(leaf.contentMd);
      lastSavedMdRef.current = leaf.contentMd;
      setSaveState('idle');
    }
    return () => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [leaf?.id]);

  // Keep the editor sheet & touch format rail docked flush above the mobile virtual keyboard
  useEffect(() => {
    if (!leaf) {
      setViewportBox(null);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;
    const syncViewport = () => {
      setViewportBox({
        top: Math.max(0, Math.round(vv.offsetTop)),
        height: Math.round(vv.height)
      });
    };
    syncViewport();
    vv.addEventListener('resize', syncViewport);
    vv.addEventListener('scroll', syncViewport);
    return () => {
      vv.removeEventListener('resize', syncViewport);
      vv.removeEventListener('scroll', syncViewport);
    };
  }, [leaf]);

  const scheduleAutoSave = (nextMd: string) => {
    setDraft(nextMd);
    if (!leaf || nextMd === lastSavedMdRef.current) return;
    setSaveState('saving');
    if (autoSaveTimerRef.current !== null) window.clearTimeout(autoSaveTimerRef.current);
    const targetLeafId = leaf.id;
    autoSaveTimerRef.current = window.setTimeout(() => {
      lastSavedMdRef.current = nextMd;
      void updateLeaf(targetLeafId, nextMd).then(() => setSaveState('saved'));
    }, 900);
  };

  const handleSave = async (): Promise<void> => {
    if (!leaf) return;
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    setSaveState('saving');
    try {
      const latestMd = editor ? htmlToMarkdown(editor.getHTML()) : draft;
      if (latestMd !== lastSavedMdRef.current) {
        lastSavedMdRef.current = latestMd;
        await updateLeaf(leaf.id, latestMd);
      }
      setEditingLeafId(null);
    } finally {
      setSaveState('saved');
    }
  };

  return (
    <AnimatePresence>
      {leaf && (
        <motion.div
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ type: 'spring', stiffness: 360, damping: 34 }}
          style={{
            backgroundColor: 'var(--surface-paper)',
            ...(viewportBox
              ? { top: viewportBox.top, height: viewportBox.height, bottom: 'auto' }
              : {})
          }}
          className="cure-safe-top cure-safe-bottom fixed inset-x-0 top-0 bottom-0 z-50 flex flex-col"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 py-3">
            <button
              type="button"
              aria-label="取消编辑"
              onClick={() => setEditingLeafId(null)}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-sunken text-ink-secondary"
            >
              <X size={16} />
            </button>
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="max-w-[165px] truncate text-[13.5px] font-semibold text-ink-secondary">
                {leaf.title || '编辑卡片'}
              </span>
              {saveState !== 'idle' && (
                <span className="shrink-0 rounded-full bg-sunken px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                  {saveState === 'saving' ? '保存中' : '已保存'}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-seal)] px-3.5 py-1.5 text-[13px] font-semibold text-[var(--ink-on-seal)] active:scale-95"
            >
              <Check size={14} />
              完成
            </button>
          </div>

          <div
            className="cure-no-scrollbar flex-1 overflow-y-auto px-5 py-4"
            onClick={() => {
              if (editor && !editor.isFocused) {
                editor.commands.focus('end');
              }
            }}
          >
            <RichMobileEditor
              initialMarkdown={leaf.contentMd}
              resetKey={`${leaf.id}-${openCountRef.current}`}
              placeholder="直接书写内容，点下方栏一键切换标题、高亮或待办…"
              autoFocus
              onChangeMarkdown={scheduleAutoSave}
              onEditorReady={setEditor}
            />
          </div>

          <div className="shrink-0">
            <MobileFormatBar
              editor={editor}
              leaves={leaves}
              currentLeafId={leaf.id}
              onDismissKeyboard={() => {
                (document.activeElement as HTMLElement | null)?.blur?.();
              }}
            />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

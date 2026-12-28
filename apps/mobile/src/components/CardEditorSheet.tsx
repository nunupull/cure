import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type { Editor } from '@tiptap/react';
import { Check, X } from 'lucide-react';
import { offlineVaultCache } from '../sync/offlineVaultCache';
import { useMobileStore } from '../store/mobileStore';
import { getOrCreateDeviceId } from '../store/mobileTransport';
import { htmlToMarkdown, markdownToHtml } from '../editor/markdownCodec';
import { MobileFormatBar, RichMobileEditor } from '../editor/RichMobileEditor';
import { registerPendingEditorFlush } from '../utils/editorLifecycleFlush';
import { useViewportProfile } from '../utils/useViewportProfile';

export const EDITOR_REVISION_CHECKPOINT_INTERVAL_MS = 60_000;

export function CardEditorSheet() {
  const editingLeafId = useMobileStore((s) => s.editingLeafId);
  const setEditingLeafId = useMobileStore((s) => s.setEditingLeafId);
  const leaves = useMobileStore((s) => s.leaves);
  const updateLeaf = useMobileStore((s) => s.updateLeaf);
  const showBanner = useMobileStore((s) => s.showBanner);

  const { isCompactLandscape } = useViewportProfile();
  const leaf = editingLeafId ? leaves.find((l) => l.id === editingLeafId) ?? null : null;
  const [draft, setDraft] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [editor, setEditor] = useState<Editor | null>(null);
  const [viewportBox, setViewportBox] = useState<{ top: number; height: number } | null>(null);

  const openCountRef = useRef(0);
  const autoSaveTimerRef = useRef<number | null>(null);
  const lastSavedMdRef = useRef<string>('');
  const latestDraftRef = useRef<string>('');
  const lastCheckpointAtRef = useRef<number>(0);
  const sessionEditedRef = useRef<boolean>(false);
  const editorInstanceRef = useRef<Editor | null>(null);
  editorInstanceRef.current = editor;

  // Session open: capture 1 baseline revision snapshot so 900ms typing pauses never flood 30-rev cap
  useEffect(() => {
    if (leaf) {
      openCountRef.current += 1;
      setDraft(leaf.contentMd);
      latestDraftRef.current = leaf.contentMd;
      lastSavedMdRef.current = leaf.contentMd;
      lastCheckpointAtRef.current = Date.now();
      sessionEditedRef.current = false;
      setSaveState('idle');
      if (leaf.contentMd.trim()) {
        void offlineVaultCache.recordRevision({
          leafId: leaf.id,
          title: leaf.title,
          contentMd: leaf.contentMd,
          source: 'edit',
          deviceId: getOrCreateDeviceId()
        });
      }
    }
    return () => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [leaf?.id]);

  // Guard concurrent inbound remote sync while CardEditorSheet is open on the same card
  useEffect(() => {
    if (!leaf) return;
    if (leaf.contentMd === lastSavedMdRef.current || leaf.contentMd === latestDraftRef.current) {
      return;
    }
    const ed = editorInstanceRef.current;
    if (!sessionEditedRef.current) {
      lastSavedMdRef.current = leaf.contentMd;
      latestDraftRef.current = leaf.contentMd;
      setDraft(leaf.contentMd);
      if (ed && !ed.isDestroyed) {
        ed.commands.setContent(markdownToHtml(leaf.contentMd), { emitUpdate: false });
      }
      return;
    }
    // User has unsaved local typing while remote diverged: preserve remote snapshot as `'sync-conflict'`
    lastSavedMdRef.current = leaf.contentMd;
    void offlineVaultCache.recordRevision({
      leafId: leaf.id,
      title: leaf.title,
      contentMd: leaf.contentMd,
      source: 'sync-conflict',
      deviceId: 'remote-concurrent'
    });
    showBanner({ message: '收到远端并发更新，已存入「历史版本」冲突备份' });
  }, [leaf?.id, leaf?.contentMd, showBanner]);

  // Flush any pending 900ms auto-save + checkpoint revision immediately on Android backgrounding
  useEffect(() => {
    if (!leaf) return;
    const targetLeafId = leaf.id;
    return registerPendingEditorFlush(() => {
      if (autoSaveTimerRef.current !== null) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      const ed = editorInstanceRef.current;
      const latestMd = ed && !ed.isDestroyed ? htmlToMarkdown(ed.getHTML()) : latestDraftRef.current;
      if (latestMd !== lastSavedMdRef.current) {
        lastSavedMdRef.current = latestMd;
        void updateLeaf(targetLeafId, latestMd, { recordRevision: true });
      } else if (sessionEditedRef.current && latestMd.trim()) {
        void offlineVaultCache.recordRevision({
          leafId: targetLeafId,
          title: leaf.title,
          contentMd: latestMd,
          source: 'edit',
          deviceId: getOrCreateDeviceId()
        });
      }
    });
  }, [leaf?.id, leaf?.title, updateLeaf]);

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
    latestDraftRef.current = nextMd;
    if (!leaf || nextMd === lastSavedMdRef.current) return;
    sessionEditedRef.current = true;
    setSaveState('saving');
    if (autoSaveTimerRef.current !== null) window.clearTimeout(autoSaveTimerRef.current);
    const targetLeafId = leaf.id;
    autoSaveTimerRef.current = window.setTimeout(() => {
      autoSaveTimerRef.current = null;
      lastSavedMdRef.current = nextMd;
      const now = Date.now();
      const checkpointDue = now - lastCheckpointAtRef.current >= EDITOR_REVISION_CHECKPOINT_INTERVAL_MS;
      if (checkpointDue) lastCheckpointAtRef.current = now;
      void updateLeaf(targetLeafId, nextMd, { recordRevision: checkpointDue }).then(() =>
        setSaveState('saved')
      );
    }, 900);
  };

  const finalizeClose = async (): Promise<void> => {
    if (!leaf) return;
    if (autoSaveTimerRef.current !== null) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    setSaveState('saving');
    try {
      const latestMd = editor && !editor.isDestroyed ? htmlToMarkdown(editor.getHTML()) : draft;
      if (latestMd !== lastSavedMdRef.current) {
        lastSavedMdRef.current = latestMd;
        await updateLeaf(leaf.id, latestMd, { recordRevision: true });
      } else if (sessionEditedRef.current && latestMd.trim()) {
        await offlineVaultCache.recordRevision({
          leafId: leaf.id,
          title: leaf.title,
          contentMd: latestMd,
          source: 'edit',
          deviceId: getOrCreateDeviceId()
        });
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
          role="dialog"
          aria-modal="true"
          aria-label={leaf.title ? `编辑卡片 · ${leaf.title}` : '编辑卡片'}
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
          <div
            className={`flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 ${
              isCompactLandscape ? 'py-1.5' : 'py-2.5'
            }`}
          >
            <button
              type="button"
              aria-label="关闭编辑"
              onClick={() => void finalizeClose()}
              className="flex h-11 w-11 items-center justify-center rounded-full bg-sunken text-ink-secondary"
            >
              <X size={16} />
            </button>
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="max-w-[165px] truncate text-[13.5px] font-semibold text-ink-secondary">
                {leaf.title || '编辑卡片'}
              </span>
              {saveState !== 'idle' && (
                <span className="shrink-0 rounded-full bg-sunken px-1.5 py-0.5 text-[12px] text-ink-muted">
                  {saveState === 'saving' ? '保存中' : '已保存'}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => void finalizeClose()}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-full bg-[var(--accent-seal)] px-4 text-[13px] font-semibold text-[var(--ink-on-seal)] active:scale-95"
            >
              <Check size={14} />
              完成
            </button>
          </div>

          <div
            className="cure-no-scrollbar flex-1 overflow-y-auto px-5 py-4"
            onClick={() => {
              if (editor && !editor.isDestroyed && !editor.isFocused) {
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

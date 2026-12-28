import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type { Editor } from '@tiptap/react';
import { CalendarDays, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useMobileStore } from '../store/mobileStore';
import { htmlToMarkdown } from '../editor/markdownCodec';
import { MobileFormatBar, RichMobileEditor } from '../editor/RichMobileEditor';
import { todayIsoDate } from '../sync/mobileMutations';
import { registerPendingEditorFlush } from '../utils/editorLifecycleFlush';
import { haptic } from '../utils/haptic';

function shiftIsoDate(iso: string, deltaDays: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y!, (m ?? 1) - 1, (d ?? 1) + deltaDays);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function formatDateHeading(iso: string): string {
  const today = todayIsoDate();
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y!, (m ?? 1) - 1, d ?? 1);
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][dt.getDay()] ?? '';
  if (iso === today) return `今天 · ${m}月${d}日 ${weekday}`;
  return `${m}月${d}日 ${weekday}`;
}

export function JournalSheet() {
  const open = useMobileStore((s) => s.journalOpen);
  const setOpen = useMobileStore((s) => s.setJournalOpen);
  const leaves = useMobileStore((s) => s.leaves);
  const placements = useMobileStore((s) => s.placements);
  const ensureDailyJournal = useMobileStore((s) => s.ensureDailyJournal);
  const updateLeaf = useMobileStore((s) => s.updateLeaf);
  const jumpToPlacement = useMobileStore((s) => s.jumpToPlacement);

  const [dateIso, setDateIso] = useState(() => todayIsoDate());
  const [editor, setEditor] = useState<Editor | null>(null);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [viewportBox, setViewportBox] = useState<{ top: number; height: number } | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const dirtyMdRef = useRef<string | null>(null);
  const activeLeafIdRef = useRef<string | null>(null);

  const leaf = useMemo(
    () => leaves.find((l) => l.daybookDate === dateIso) ?? null,
    [leaves, dateIso]
  );

  // Cards created or modified on this day
  const dayCards = useMemo(() => {
    const [y, m, d] = dateIso.split('-').map(Number);
    const start = new Date(y!, (m ?? 1) - 1, d ?? 1, 0, 0, 0, 0).getTime();
    const end = start + 86_400_000;
    return leaves
      .filter((l) => !l.daybookDate && l.updatedAt >= start && l.updatedAt < end)
      .slice(0, 8);
  }, [leaves, dateIso]);

  const flushSave = async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const targetId = activeLeafIdRef.current;
    const pending = dirtyMdRef.current;
    if (!targetId || pending === null) return;
    dirtyMdRef.current = null;
    setSaveState('saving');
    await updateLeaf(targetId, pending);
    setSaveState('saved');
  };

  useEffect(() => {
    if (!open) return;
    void ensureDailyJournal(dateIso);
  }, [open, dateIso, ensureDailyJournal]);

  useEffect(() => {
    activeLeafIdRef.current = leaf?.id ?? null;
    setSaveState('idle');
  }, [leaf?.id]);

  useEffect(() => {
    if (!open) return;
    return registerPendingEditorFlush(() => {
      if (editor && !editor.isDestroyed && activeLeafIdRef.current) {
        const latest = htmlToMarkdown(editor.getHTML());
        if (dirtyMdRef.current !== null) dirtyMdRef.current = latest;
      }
      void flushSave();
    });
  }, [open, editor]);

  useEffect(() => {
    if (!open) {
      setViewportBox(null);
      return;
    }
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => {
      setViewportBox({
        top: Math.max(0, Math.round(vv.offsetTop)),
        height: Math.round(vv.height)
      });
    };
    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
    };
  }, [open]);

  const handleClose = async () => {
    await flushSave();
    setOpen(false);
  };

  const switchDate = async (delta: number) => {
    haptic(6);
    await flushSave();
    setDateIso((cur) => shiftIsoDate(cur, delta));
  };

  const scheduleAutoSave = (md: string) => {
    if (!leaf) return;
    dirtyMdRef.current = md;
    activeLeafIdRef.current = leaf.id;
    setSaveState('saving');
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      void flushSave();
    }, 800);
  };

  const today = todayIsoDate();

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label="每日日记"
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ type: 'spring', stiffness: 360, damping: 34 }}
          style={{
            backgroundColor: 'var(--surface-paper)',
            ...(viewportBox ? { top: viewportBox.top, height: viewportBox.height, bottom: 'auto' } : {})
          }}
          className="cure-safe-top cure-safe-bottom fixed inset-x-0 top-0 bottom-0 z-50 flex flex-col"
        >
          {/* Journal Topbar */}
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 py-2">
            <div className="flex items-center gap-1.5">
              <CalendarDays size={16} style={{ color: 'var(--accent-seal)' }} />
              <span className="text-[14.5px] font-semibold text-ink">日记</span>
              {saveState !== 'idle' && (
                <span className="rounded-full bg-sunken px-2 py-0.5 text-[12px] text-ink-muted">
                  {saveState === 'saving' ? '保存中…' : '已保存'}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="前一天"
                onClick={() => void switchDate(-1)}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-sunken text-ink-secondary"
              >
                <ChevronLeft size={16} />
              </button>
              <button
                type="button"
                onClick={async () => {
                  if (dateIso !== today) {
                    await flushSave();
                    setDateIso(today);
                  }
                }}
                className="min-h-[44px] rounded-full bg-sunken px-3 text-[12px] font-medium text-ink"
              >
                {formatDateHeading(dateIso)}
              </button>
              <button
                type="button"
                aria-label="后一天"
                onClick={() => void switchDate(1)}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-sunken text-ink-secondary"
              >
                <ChevronRight size={16} />
              </button>
              <button
                type="button"
                aria-label="关闭日记"
                onClick={() => void handleClose()}
                className="ml-1 flex h-11 w-11 items-center justify-center rounded-full bg-sunken text-ink-muted"
              >
                <X size={15} />
              </button>
            </div>
          </div>

          {/* WYSIWYG Daily Journal Body */}
          <div className="cure-no-scrollbar flex-1 overflow-y-auto px-5 py-4">
            {leaf ? (
              <RichMobileEditor
                initialMarkdown={leaf.contentMd}
                resetKey={`journal-${leaf.id}`}
                placeholder="记下今天的想法、摘录或待办…"
                autoFocus={false}
                onChangeMarkdown={scheduleAutoSave}
                onEditorReady={setEditor}
              />
            ) : (
              <div className="py-8 text-[14px] text-ink-faint">正在打开今日日记…</div>
            )}

            {dayCards.length > 0 && (
              <div className="mt-6 border-t border-[var(--hairline)] pt-4">
                <div className="mb-2 text-[12px] font-medium text-ink-muted">
                  当日更新的卡片 · {dayCards.length}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {dayCards.map((c) => {
                    const p = placements.find((x) => x.leafId === c.id);
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={async () => {
                          await flushSave();
                          setOpen(false);
                          if (p) jumpToPlacement(p.id);
                        }}
                        className="max-w-full truncate rounded-full bg-sunken px-3 py-1 text-[12px] text-ink-secondary ring-1 ring-[var(--hairline)]"
                      >
                        {c.title || '未命名卡片'}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="shrink-0">
            <MobileFormatBar
              editor={editor}
              leaves={leaves}
              currentLeafId={leaf?.id}
              onDismissKeyboard={() => {
                if (editor && !editor.isDestroyed && leaf) {
                  dirtyMdRef.current = htmlToMarkdown(editor.getHTML());
                  void flushSave();
                }
                (document.activeElement as HTMLElement | null)?.blur?.();
              }}
            />
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

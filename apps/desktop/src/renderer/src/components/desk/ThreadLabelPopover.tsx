import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { Check, RotateCcw, Trash2, X } from 'lucide-react';
import { ACADEMIC_THREAD_RELATIONS } from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';

interface ThreadLabelEditorState {
  target: {
    threadId: string;
    clientX: number;
    clientY: number;
  } | null;
  open: (threadId: string, clientX: number, clientY: number) => void;
  close: () => void;
}

export const useThreadLabelEditorStore = create<ThreadLabelEditorState>((set) => ({
  target: null,
  open: (threadId, clientX, clientY) => set({ target: { threadId, clientX, clientY } }),
  close: () => set({ target: null })
}));

export function openThreadLabelEditor(threadId: string, clientX: number, clientY: number): void {
  useUiStore.getState().selectThread(threadId);
  useThreadLabelEditorStore.getState().open(threadId, clientX, clientY);
}

export function ThreadLabelPopover() {
  const target = useThreadLabelEditorStore((s) => s.target);
  const close = useThreadLabelEditorStore((s) => s.close);
  const thread = useVaultStore((s) => (target ? s.threads.get(target.threadId) ?? null : null));
  const updateThread = useVaultStore((s) => s.updateThread);
  const removeThread = useVaultStore((s) => s.removeThread);

  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!thread) return;
    setDraft(thread.label);
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [target?.threadId, thread]);

  if (!target || !thread) return null;

  const commit = (nextLabel = draft): void => {
    updateThread(thread.id, { label: nextLabel.trim() });
    close();
  };

  const viewW = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewH = typeof window !== 'undefined' ? window.innerHeight : 800;
  const left = Math.max(12, Math.min(viewW - 296, Math.round(target.clientX - 140)));
  const top = Math.max(12, Math.min(viewH - 168, Math.round(target.clientY + 12)));

  return (
    <div
      data-mm-ui="true"
      className="fixed inset-0"
      style={{ zIndex: 'var(--z-popover)' }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) commit();
      }}
    >
      <div
        role="dialog"
        aria-label="编辑连线关系标签"
        className="cure-elevated cure-pop-in fixed w-[284px] rounded-[var(--radius-md)] p-2.5 text-[12.5px] text-ink"
        style={{ left, top, boxShadow: 'var(--shadow-float)' }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-1.5">
          <input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="输入连线关系说明…"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                commit();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                close();
              }
            }}
            className="h-7 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 text-[12.5px] text-ink placeholder:text-ink-faint focus-visible:border-[var(--accent-seal)] focus-visible:outline-none"
          />
          <button
            type="button"
            title="保存标签"
            aria-label="保存标签"
            onClick={() => commit()}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] bg-[var(--accent-seal)] text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)]"
          >
            <Check size={13.5} />
          </button>
          <button
            type="button"
            title="关闭"
            aria-label="关闭"
            onClick={close}
            className="cure-wash flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-ink-muted"
          >
            <X size={13.5} />
          </button>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-1">
          {ACADEMIC_THREAD_RELATIONS.map((rel) => {
            const active = draft.trim() === rel;
            return (
              <button
                key={rel}
                type="button"
                onClick={() => {
                  const next = active ? '' : rel;
                  setDraft(next);
                  commit(next);
                }}
                className="rounded-full border px-2.5 py-0.5 text-[12px] font-medium transition-colors"
                style={{
                  borderColor: active ? 'var(--accent-seal)' : 'var(--hairline-strong)',
                  backgroundColor: active ? 'var(--accent-seal-soft)' : 'var(--surface-paper)',
                  color: active ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                }}
              >
                {rel}
              </button>
            );
          })}
        </div>

        <div className="mt-2 flex items-center justify-between border-t border-[var(--hairline)] pt-2 text-[12px]">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => updateThread(thread.id, { kind: 'spine' })}
              className="rounded-[var(--radius-xs)] px-2 py-0.5 font-medium"
              style={{
                backgroundColor: thread.kind === 'spine' ? 'var(--accent-seal-soft)' : 'transparent',
                color: thread.kind === 'spine' ? 'var(--accent-seal)' : 'var(--ink-muted)'
              }}
            >
              顺序实线
            </button>
            <button
              type="button"
              onClick={() => updateThread(thread.id, { kind: 'reference' })}
              className="rounded-[var(--radius-xs)] px-2 py-0.5 font-medium"
              style={{
                backgroundColor:
                  thread.kind === 'reference' ? 'var(--accent-indigo-soft)' : 'transparent',
                color: thread.kind === 'reference' ? 'var(--accent-indigo)' : 'var(--ink-muted)'
              }}
            >
              参考虚线
            </button>
          </div>

          <div className="flex items-center gap-1">
            {thread.controlPoints.length > 0 && (
              <button
                type="button"
                title="恢复默认弧度"
                onClick={() => updateThread(thread.id, { controlPoints: [] })}
                className="cure-wash inline-flex items-center gap-0.5 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-ink-muted"
              >
                <RotateCcw size={12} />
                <span>复位</span>
              </button>
            )}
            <button
              type="button"
              title="删除此连线"
              aria-label="删除此连线"
              onClick={() => {
                removeThread(thread.id);
                useUiStore.getState().selectThread(null);
                close();
              }}
              className="cure-wash rounded-[var(--radius-xs)] p-1 text-ink-muted hover:text-[var(--sem-danger)]"
            >
              <Trash2 size={13} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

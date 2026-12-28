import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useDrag } from '@use-gesture/react';
import { Edit3, MessageSquarePlus, Send, X } from 'lucide-react';
import type { Leaf, Placement } from '@cure/core';
import { useVisualViewportBox } from '../utils/useVisualViewportBox';
import { MarkdownBody } from './MarkdownBody';

interface MarginAsideDrawerProps {
  open: boolean;
  anchorTitle: string;
  asides: Array<{ placement: Placement; leaf: Leaf }>;
  onClose: () => void;
  onEditAside: (leafId: string) => void;
  onQuickAddAside: (text: string) => Promise<void>;
}

export function MarginAsideDrawer({
  open,
  anchorTitle,
  asides,
  onClose,
  onEditAside,
  onQuickAddAside
}: MarginAsideDrawerProps) {
  const [dragX, setDragX] = useState(0);
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const vvBox = useVisualViewportBox(open);

  const bindDismiss = useDrag(
    ({ movement: [mx], velocity: [vx], last }) => {
      if (mx < 0) {
        setDragX(0);
        return;
      }
      setDragX(mx);
      if (last) {
        if (mx > 84 || vx > 0.45) {
          setDragX(0);
          onClose();
        } else {
          setDragX(0);
        }
      }
    },
    { axis: 'x', filterTaps: true }
  );

  const handleSubmit = async (): Promise<void> => {
    const clean = draft.trim();
    if (!clean || submitting) return;
    setSubmitting(true);
    try {
      await onQuickAddAside(clean);
      setDraft('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          style={
            vvBox
              ? { top: vvBox.top, height: vvBox.height, bottom: 'auto' }
              : undefined
          }
          className="fixed inset-0 z-40 flex justify-end bg-[var(--surface-scrim)] backdrop-blur-[2px]"
          onClick={onClose}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={`旁注纸签 · ${anchorTitle}`}
            initial={{ x: 380 }}
            animate={{ x: dragX }}
            exit={{ x: 380 }}
            transition={{ type: 'spring', stiffness: 360, damping: 34 }}
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--surface-elevated)' }}
            className="cure-safe-top cure-safe-bottom relative flex h-full w-[86vw] max-w-[360px] flex-col border-l border-[var(--hairline-strong)] shadow-[var(--shadow-modal)]"
          >
            <div {...bindDismiss()} style={{ touchAction: 'pan-y' }} className="flex h-full flex-col">
            {/* Left drag handle indicator */}
            <div
              aria-hidden="true"
              className="absolute top-1/2 left-1.5 h-12 w-1 -translate-y-1/2 rounded-full bg-[var(--accent-seal)]/45"
            />

            <div className="flex items-center justify-between border-b border-[var(--hairline)] px-4 py-3.5">
              <div className="min-w-0 pr-2">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--accent-seal)]">
                  <span>旁注纸签</span>
                  <span className="cure-tabular rounded-full bg-[var(--accent-seal-soft)] px-1.5 py-0.2">
                    {asides.length}
                  </span>
                </div>
                <div className="mt-0.5 truncate text-[13px] font-medium text-ink-secondary">
                  {anchorTitle}
                </div>
              </div>
              <button
                type="button"
                aria-label="收起旁注"
                onClick={onClose}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-sunken text-ink-muted"
              >
                <X size={15} />
              </button>
            </div>

            <div className="cure-no-scrollbar flex-1 space-y-3 overflow-y-auto px-4 py-4">
              {asides.map(({ placement, leaf }) => (
                <div
                  key={placement.id}
                  data-tint="camellia"
                  className="cure-paper-card relative rounded-[14px] px-4 py-3"
                >
                  <div
                    aria-hidden="true"
                    className="absolute top-3 bottom-3 left-0 w-[2.5px] rounded-r-full"
                    style={{ backgroundColor: 'var(--accent-seal)' }}
                  />
                  <MarkdownBody leaf={leaf} variant="aside" />
                  <div className="mt-2.5 flex justify-end">
                    <button
                      type="button"
                      onClick={() => onEditAside(leaf.id)}
                      className="inline-flex min-h-[44px] items-center gap-1 rounded-full bg-sunken/80 px-3 text-[12px] text-ink-secondary"
                    >
                      <Edit3 size={12} />
                      编辑
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* Inline quick-append another aside card */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSubmit();
              }}
              className="border-t border-[var(--hairline)] p-3"
              style={{ backgroundColor: 'var(--surface-shell)' }}
            >
              <div className="flex items-center gap-2 rounded-[14px] border border-[var(--hairline-strong)] bg-paper py-1 pr-1.5 pl-3">
                <MessageSquarePlus size={15} className="shrink-0 text-[var(--accent-seal)]" />
                <input
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="顺手再挂一条旁注…"
                  className="min-h-[44px] min-w-0 flex-1 bg-transparent text-[14px] text-ink placeholder:text-ink-faint focus:outline-none"
                />
                <button
                  type="submit"
                  aria-label="发送旁注"
                  disabled={!draft.trim() || submitting}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent-seal)] text-[var(--ink-on-seal)] disabled:opacity-35"
                >
                  <Send size={14} />
                </button>
              </div>
            </form>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

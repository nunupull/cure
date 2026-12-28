import { AnimatePresence, motion } from 'motion/react';
import { BookmarkPlus, Highlighter, MessageSquarePlus } from 'lucide-react';
import type { HighlightColor } from '@cure/core';
import { MOBILE_HIGHLIGHT_COLORS } from './MobilePdfAnnotationsDrawer';
import type { MobilePdfSelectedQuote } from './MobilePdfPageSlot';

export function MobileReaderSelectionBar({
  selectedQuote,
  canHighlightPdf,
  highlightColor,
  noteInput,
  extracting,
  onChangeColor,
  onChangeNote,
  onSubmitHighlight,
  onSubmitExcerpt
}: {
  selectedQuote: MobilePdfSelectedQuote | null;
  canHighlightPdf: boolean;
  highlightColor: HighlightColor;
  noteInput: string;
  extracting: boolean;
  onChangeColor: (color: HighlightColor) => void;
  onChangeNote: (note: string) => void;
  onSubmitHighlight: () => void;
  onSubmitExcerpt: (role: 'body' | 'aside') => void;
}) {
  return (
    <AnimatePresence>
      {selectedQuote && (
        <motion.div
          initial={{ y: 40, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 40, opacity: 0 }}
          className="cure-safe-bottom shrink-0 border-t border-[var(--hairline)] px-4 py-3"
          style={{ backgroundColor: 'var(--surface-elevated)' }}
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="min-w-0 truncate text-[12.5px] text-ink-secondary">
              第 {selectedQuote.page} 页 · “{selectedQuote.text}”
            </div>
            {canHighlightPdf && (
              <div className="flex shrink-0 items-center gap-1">
                {MOBILE_HIGHLIGHT_COLORS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    aria-label={`高亮颜色：${c.label}`}
                    onClick={() => onChangeColor(c.id)}
                    className="flex h-11 w-11 items-center justify-center rounded-full"
                    style={{
                      boxShadow: highlightColor === c.id ? `0 0 0 1.5px ${c.hex}` : undefined
                    }}
                  >
                    <span className="h-3.5 w-3.5 rounded-full" style={{ backgroundColor: c.hex }} />
                  </button>
                ))}
              </div>
            )}
          </div>

          {canHighlightPdf && (
            <input
              value={noteInput}
              onChange={(e) => onChangeNote(e.target.value)}
              placeholder="可选：随手补充一句批注…"
              className="mb-2 min-h-[44px] w-full rounded-[10px] border border-[var(--hairline-strong)] bg-paper px-3 text-[13px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
            />
          )}

          <div className={canHighlightPdf ? 'grid grid-cols-3 gap-2' : 'grid grid-cols-2 gap-2.5'}>
            {canHighlightPdf && (
              <button
                type="button"
                disabled={extracting}
                onClick={onSubmitHighlight}
                className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-2.5 text-[13px] font-semibold text-ink active:scale-95"
              >
                <Highlighter size={14} style={{ color: 'var(--accent-seal)' }} />
                <span>高亮批注</span>
              </button>
            )}
            <button
              type="button"
              disabled={extracting}
              onClick={() => onSubmitExcerpt('body')}
              className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[12px] bg-[var(--accent-seal)] px-2.5 text-[13px] font-semibold text-[var(--ink-on-seal)] active:scale-95"
            >
              <BookmarkPlus size={14.5} />
              <span>{extracting ? '处理中…' : '摘录到白板'}</span>
            </button>
            <button
              type="button"
              disabled={extracting}
              onClick={() => onSubmitExcerpt('aside')}
              className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-2.5 text-[13px] font-semibold text-ink active:scale-95"
            >
              <MessageSquarePlus size={14.5} />
              <span>抽为旁注</span>
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

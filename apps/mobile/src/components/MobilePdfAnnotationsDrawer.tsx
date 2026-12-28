import { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  BookmarkPlus,
  Check,
  Crop,
  Highlighter,
  MapPin,
  Pencil,
  Trash2,
  X
} from 'lucide-react';
import type { Annotation, HighlightColor } from '@cure/core';
import { useOfflineBlobUrl } from '../utils/useOfflineBlobUrl';

export const MOBILE_HIGHLIGHT_COLORS: ReadonlyArray<{
  id: HighlightColor;
  label: string;
  hex: string;
}> = [
  { id: 'amber', label: '琥珀黄', hex: '#eab308' },
  { id: 'moss', label: '松石绿', hex: '#10b981' },
  { id: 'lake', label: '湖水青', hex: '#0ea5e9' },
  { id: 'rose', label: '胭脂红', hex: '#f43f5e' },
  { id: 'plum', label: '藤萝紫', hex: '#8b5cf6' }
];

const COLOR_SWATCH: Record<string, string> = {
  ...Object.fromEntries(MOBILE_HIGHLIGHT_COLORS.map((c) => [c.id, c.hex])),
  emerald: '#10b981',
  sky: '#0ea5e9',
  violet: '#8b5cf6',
  vermilion: '#b93a2c'
};

const INLINE_BLOB_RE = /cure-blob:\/\/vault\/([a-f0-9]{64})/i;

function extractAnnotationFigureBlobId(ann: Annotation): string | null {
  const mQuote = INLINE_BLOB_RE.exec(ann.quote || '');
  if (mQuote) return mQuote[1]!.toLowerCase();
  const mNote = INLINE_BLOB_RE.exec(ann.note || '');
  return mNote ? mNote[1]!.toLowerCase() : null;
}

function stripBlobMarkdownTokens(raw: string): string {
  return raw
    .replace(/!\[[^\]]*\]\(cure-blob:\/\/vault\/[a-f0-9]{64}\)/gi, '')
    .trim();
}

function AnnotationCardItem({
  annotation,
  onJump,
  onExcerpt,
  onUpdateAnnotation,
  onDeleteAnnotation
}: {
  annotation: Annotation;
  onJump: () => void;
  onExcerpt: () => void;
  onUpdateAnnotation?: (patch: { color?: HighlightColor; note?: string }) => void;
  onDeleteAnnotation?: () => void;
}) {
  const figureBlobId = useMemo(() => extractAnnotationFigureBlobId(annotation), [annotation]);
  const figureUrl = useOfflineBlobUrl(figureBlobId ?? '', {
    mime: 'image/png',
    enabled: Boolean(figureBlobId)
  });
  const cleanQuote = useMemo(() => stripBlobMarkdownTokens(annotation.quote || ''), [annotation.quote]);
  const cleanNote = useMemo(() => stripBlobMarkdownTokens(annotation.note || ''), [annotation.note]);
  const swatch = COLOR_SWATCH[annotation.color] ?? COLOR_SWATCH.amber;
  const isArea = annotation.kind === 'pdf_area' || Boolean(figureBlobId);

  const [editingNote, setEditingNote] = useState(false);
  const [noteDraft, setNoteDraft] = useState(cleanNote);

  const saveNote = () => {
    onUpdateAnnotation?.({ note: noteDraft.trim() });
    setEditingNote(false);
  };

  return (
    <div className="rounded-[14px] border border-[var(--hairline)] bg-paper p-3 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-label={`跳转到第 ${annotation.page || 1} 页批注`}
          onClick={onJump}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-sunken px-3 text-[12px] font-semibold text-ink-secondary active:scale-95"
        >
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: swatch }}
          />
          {isArea ? <Crop size={12} /> : <Highlighter size={12} />}
          <span className="cure-tabular">第 {annotation.page || 1} 页</span>
          <MapPin size={11.5} className="text-ink-muted" />
        </button>

        <div className="flex items-center gap-1.5">
          {onUpdateAnnotation && (
            <button
              type="button"
              aria-label="写批注"
              onClick={() => {
                setNoteDraft(cleanNote);
                setEditingNote((v) => !v);
              }}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-full bg-sunken px-3 text-[12px] font-medium text-ink-secondary active:scale-95"
            >
              <Pencil size={12} />
              <span>{cleanNote ? '编辑批注' : '写批注'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onExcerpt}
            className="inline-flex min-h-[44px] items-center gap-1 rounded-full bg-[var(--accent-seal-soft)] px-3 text-[12px] font-semibold text-[var(--accent-seal)] active:scale-95"
          >
            <BookmarkPlus size={12.5} />
            <span>摘录</span>
          </button>
          {onDeleteAnnotation && (
            <button
              type="button"
              aria-label="删除批注"
              onClick={onDeleteAnnotation}
              className="flex h-11 w-11 items-center justify-center rounded-full bg-sunken text-ink-muted active:text-[var(--sem-danger)]"
            >
              <Trash2 size={13.5} />
            </button>
          )}
        </div>
      </div>

      {onUpdateAnnotation && (
        <div className="mt-2 flex items-center gap-1.5">
          {MOBILE_HIGHLIGHT_COLORS.map((c) => {
            const active = annotation.color === c.id;
            return (
              <button
                key={c.id}
                type="button"
                aria-label={`切换批注颜色为${c.label}`}
                onClick={() => onUpdateAnnotation({ color: c.id })}
                className="flex h-11 w-11 items-center justify-center rounded-full"
                style={{
                  backgroundColor: active ? 'var(--surface-sunken)' : 'transparent',
                  boxShadow: active ? `0 0 0 1.5px ${c.hex}` : undefined
                }}
              >
                <span
                  className="h-4 w-4 rounded-full"
                  style={{ backgroundColor: c.hex }}
                />
              </button>
            );
          })}
        </div>
      )}

      {figureBlobId && (
        <button
          type="button"
          onClick={onJump}
          className="mt-2.5 block w-full overflow-hidden rounded-[10px] bg-sunken/70 ring-1 ring-[var(--hairline)]"
        >
          {figureUrl ? (
            <img
              src={figureUrl}
              alt={`第 ${annotation.page} 页框选图表`}
              loading="lazy"
              className="max-h-[210px] w-full bg-white object-contain"
            />
          ) : (
            <div className="py-6 text-center text-[12.5px] text-ink-muted">
              正在加载框选图表快照…
            </div>
          )}
        </button>
      )}

      {cleanQuote && (
        <button
          type="button"
          onClick={onJump}
          className="mt-2 block w-full border-l-2 pl-2.5 text-left text-[13.5px] leading-relaxed text-ink"
          style={{ borderColor: swatch }}
        >
          {cleanQuote}
        </button>
      )}

      {editingNote ? (
        <div className="mt-2.5 space-y-2">
          <textarea
            rows={2}
            autoFocus
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            placeholder="补充你的批注或质疑…"
            className="w-full rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/70 px-3 py-2 text-[13px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditingNote(false)}
              className="min-h-[44px] rounded-[10px] bg-sunken px-3.5 text-[12.5px] font-medium text-ink-secondary"
            >
              取消
            </button>
            <button
              type="button"
              onClick={saveNote}
              className="inline-flex min-h-[44px] items-center gap-1 rounded-[10px] bg-[var(--accent-seal)] px-4 text-[12.5px] font-semibold text-[var(--ink-on-seal)]"
            >
              <Check size={13} />
              保存
            </button>
          </div>
        </div>
      ) : (
        cleanNote && (
          <div className="mt-2 rounded-[9px] bg-sunken/75 px-2.5 py-1.5 text-[12.5px] text-ink-secondary">
            {cleanNote}
          </div>
        )
      )}
    </div>
  );
}

export function MobilePdfAnnotationsDrawer({
  open,
  annotations,
  onClose,
  onJumpToAnnotation,
  onExcerptAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation
}: {
  open: boolean;
  annotations: Annotation[];
  onClose: () => void;
  onJumpToAnnotation: (ann: Annotation) => void;
  onExcerptAnnotation: (ann: Annotation) => void;
  onUpdateAnnotation?: (id: string, patch: { color?: HighlightColor; note?: string }) => void;
  onDeleteAnnotation?: (id: string) => void;
}) {
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-50 flex flex-col justify-end bg-[var(--surface-scrim)] backdrop-blur-[2px]"
          onClick={onClose}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="批注与框选图表"
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%' }}
            transition={{ type: 'spring', stiffness: 360, damping: 34 }}
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--surface-shell)' }}
            className="cure-safe-bottom flex max-h-[78vh] w-full flex-col rounded-t-[22px] border-t border-[var(--hairline-strong)] md:mx-auto md:max-w-[560px]"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 py-3">
              <div className="flex items-center gap-2">
                <Highlighter size={16} style={{ color: 'var(--accent-seal)' }} />
                <span className="text-[14.5px] font-semibold text-ink">批注与框选图表</span>
                <span className="cure-tabular rounded-full bg-sunken px-2 py-0.5 text-[12px] font-medium text-ink-muted">
                  {annotations.length}
                </span>
              </div>
              <button
                type="button"
                aria-label="关闭批注列表"
                onClick={onClose}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-paper text-ink-secondary ring-1 ring-[var(--hairline)]"
              >
                <X size={16} />
              </button>
            </div>

            <div className="cure-no-scrollbar flex-1 space-y-2.5 overflow-y-auto px-4 py-3.5">
              {annotations.length === 0 ? (
                <div className="py-12 text-center text-[13.5px] text-ink-muted">
                  长按选中 PDF 句子后点「高亮批注」，即可跨端同步彩色高亮与笔记
                </div>
              ) : (
                annotations.map((ann) => (
                  <AnnotationCardItem
                    key={ann.id}
                    annotation={ann}
                    onJump={() => onJumpToAnnotation(ann)}
                    onExcerpt={() => onExcerptAnnotation(ann)}
                    onUpdateAnnotation={
                      onUpdateAnnotation ? (patch) => onUpdateAnnotation(ann.id, patch) : undefined
                    }
                    onDeleteAnnotation={
                      onDeleteAnnotation ? () => onDeleteAnnotation(ann.id) : undefined
                    }
                  />
                ))
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

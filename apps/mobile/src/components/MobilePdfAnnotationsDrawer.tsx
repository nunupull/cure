import { useMemo } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { BookmarkPlus, Crop, Highlighter, MapPin, X } from 'lucide-react';
import type { Annotation } from '@cure/core';
import { useOfflineBlobUrl } from '../utils/useOfflineBlobUrl';

const COLOR_SWATCH: Record<string, string> = {
  amber: '#eab308',
  emerald: '#10b981',
  sky: '#0ea5e9',
  rose: '#f43f5e',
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
  onExcerpt
}: {
  annotation: Annotation;
  onJump: () => void;
  onExcerpt: () => void;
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

  return (
    <div className="rounded-[14px] border border-[var(--hairline)] bg-paper p-3 shadow-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onJump}
          className="inline-flex min-h-[34px] items-center gap-1.5 rounded-full bg-sunken px-2.5 text-[12px] font-semibold text-ink-secondary active:scale-95"
        >
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: swatch }}
          />
          {isArea ? <Crop size={12} /> : <Highlighter size={12} />}
          <span className="cure-tabular">第 {annotation.page || 1} 页</span>
          <MapPin size={11.5} className="text-ink-muted" />
        </button>

        <button
          type="button"
          onClick={onExcerpt}
          className="inline-flex min-h-[34px] items-center gap-1 rounded-full bg-[var(--accent-seal-soft)] px-2.5 text-[12px] font-semibold text-[var(--accent-seal)] active:scale-95"
        >
          <BookmarkPlus size={12.5} />
          <span>摘录到白板</span>
        </button>
      </div>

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
              className="max-h-[210px] w-full object-contain bg-white"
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

      {cleanNote && (
        <div className="mt-2 rounded-[9px] bg-sunken/75 px-2.5 py-1.5 text-[12.5px] text-ink-secondary">
          {cleanNote}
        </div>
      )}
    </div>
  );
}

export function MobilePdfAnnotationsDrawer({
  open,
  annotations,
  onClose,
  onJumpToAnnotation,
  onExcerptAnnotation
}: {
  open: boolean;
  annotations: Annotation[];
  onClose: () => void;
  onJumpToAnnotation: (ann: Annotation) => void;
  onExcerptAnnotation: (ann: Annotation) => void;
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
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%' }}
            transition={{ type: 'spring', stiffness: 360, damping: 34 }}
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--surface-shell)' }}
            className="cure-safe-bottom flex max-h-[76vh] flex-col rounded-t-[22px] border-t border-[var(--hairline-strong)]"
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
                className="flex h-10 w-10 items-center justify-center rounded-full bg-paper text-ink-secondary ring-1 ring-[var(--hairline)]"
              >
                <X size={16} />
              </button>
            </div>

            <div className="cure-no-scrollbar flex-1 space-y-2.5 overflow-y-auto px-4 py-3.5">
              {annotations.length === 0 ? (
                <div className="py-12 text-center text-[13.5px] text-ink-muted">
                  当前文献暂无同步的高亮批注或图表截选
                </div>
              ) : (
                annotations.map((ann) => (
                  <AnnotationCardItem
                    key={ann.id}
                    annotation={ann}
                    onJump={() => onJumpToAnnotation(ann)}
                    onExcerpt={() => onExcerptAnnotation(ann)}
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

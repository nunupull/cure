import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import 'pdfjs-dist/web/pdf_viewer.css';
import pdfWorkerSource from 'pdfjs-dist/build/pdf.worker.min.mjs?raw';
import {
  BookmarkPlus,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ListTree,
  Loader2,
  Minus,
  Plus
} from 'lucide-react';
import type { Annotation } from '@cure/core';
import { registerMobileNestedBackHandler } from '../utils/useAndroidBackButton';
import {
  MobilePdfOutlineDrawer,
  resolveMobilePdfOutline,
  type MobilePdfOutlineItem
} from './MobilePdfOutlineDrawer';
import {
  clampMobilePdfDpr,
  MobilePdfPageSlot,
  type MobilePdfSelectedQuote
} from './MobilePdfPageSlot';

export { clampMobilePdfDpr, type MobilePdfSelectedQuote };

let workerConfigured = false;
function ensurePdfWorkerConfigured(): void {
  if (workerConfigured) return;
  workerConfigured = true;
  try {
    const blobUrl = URL.createObjectURL(
      new Blob([pdfWorkerSource], { type: 'text/javascript' })
    );
    pdfjsLib.GlobalWorkerOptions.workerSrc = blobUrl;
  } catch {
    // Fallback to PDF.js internal fake worker if Blob Worker creation is restricted
  }
}

// Strict 3-page (current - 1, current, current + 1) canvas LRU window (max 3 bitmaps in RAM/GPU).
export function computeThreePageLruWindow(currentPage: number, numPages: number): Set<number> {
  const out = new Set<number>();
  if (numPages <= 0) return out;
  const clamped = Math.max(1, Math.min(numPages, Math.floor(currentPage) || 1));
  if (clamped > 1) out.add(clamped - 1);
  out.add(clamped);
  if (clamped < numPages) out.add(clamped + 1);
  return out;
}

export function clampPdfPinchZoom(rawZoom: number): number {
  if (!Number.isFinite(rawZoom) || rawZoom <= 0) return 1;
  return Math.max(0.75, Math.min(3, Math.round(rawZoom * 100) / 100));
}

export interface MobilePdfViewerProps {
  pdfBytes: Uint8Array;
  title: string;
  initialPage?: number;
  offlineCached?: boolean;
  annotations?: Annotation[];
  jumpRequest?: { page: number; annotationId?: string; nonce: number } | null;
  onQuoteSelected: (quote: MobilePdfSelectedQuote | null) => void;
  onQuickExcerptPage: (page: number) => void;
}

export default function MobilePdfViewer({
  pdfBytes,
  title,
  initialPage = 1,
  offlineCached = true,
  annotations = [],
  jumpRequest = null,
  onQuoteSelected,
  onQuickExcerptPage
}: MobilePdfViewerProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const pinchStateRef = useRef<{ startDist: number; baseZoom: number } | null>(null);
  const pinchCommitTimerRef = useRef<number | null>(null);
  const pendingZoomRef = useRef<number | null>(null);
  const currentPageRef = useRef<number>(Math.max(1, initialPage));

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(Math.max(1, initialPage));
  currentPageRef.current = currentPage;

  const [outlineItems, setOutlineItems] = useState<MobilePdfOutlineItem[]>([]);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [scrubPage, setScrubPage] = useState<number | null>(null);
  const [zoomFactor, setZoomFactor] = useState(1);
  const [livePinchScale, setLivePinchScale] = useState(1);
  const [flashedAnnId, setFlashedAnnId] = useState<string | null>(null);
  const [baseFitWidth, setBaseFitWidth] = useState(() =>
    typeof window !== 'undefined' ? Math.max(280, Math.min(760, window.innerWidth - 24)) : 360
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!outlineOpen) return;
    return registerMobileNestedBackHandler(() => {
      setOutlineOpen(false);
      return true;
    });
  }, [outlineOpen]);

  useEffect(() => {
    ensurePdfWorkerConfigured();
    let lastMeasuredWidth = 0;
    const updateWidthAndReanchor = () => {
      const el = scrollRef.current;
      const w = el?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 384);
      const nextFit = Math.max(260, Math.min(760, w - 24));
      const changedSignificantly = lastMeasuredWidth > 0 && Math.abs(nextFit - lastMeasuredWidth) >= 20;
      lastMeasuredWidth = nextFit;
      setBaseFitWidth(nextFit);
      if (changedSignificantly) {
        const anchorPage = currentPageRef.current;
        window.requestAnimationFrame(() => {
          pageRefs.current.get(anchorPage)?.scrollIntoView({ behavior: 'auto', block: 'start' });
        });
      }
    };
    updateWidthAndReanchor();
    window.addEventListener('resize', updateWidthAndReanchor);
    const ro =
      typeof ResizeObserver !== 'undefined' && scrollRef.current
        ? new ResizeObserver(updateWidthAndReanchor)
        : null;
    if (ro && scrollRef.current) ro.observe(scrollRef.current);
    return () => {
      window.removeEventListener('resize', updateWidthAndReanchor);
      ro?.disconnect();
      if (pinchCommitTimerRef.current !== null) window.clearTimeout(pinchCommitTimerRef.current);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    setLoading(true);
    setError(null);
    setPdfDoc(null);
    setOutlineItems([]);
    setOutlineOpen(false);

    (async () => {
      try {
        const transferableCopy = pdfBytes.slice();
        loadingTask = pdfjsLib.getDocument({ data: transferableCopy });
        const doc = await loadingTask.promise;
        if (cancelled) {
          void loadingTask.destroy();
          return;
        }
        const startPage = Math.max(1, Math.min(doc.numPages, initialPage || 1));
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setCurrentPage(startPage);
        setLoading(false);
        void resolveMobilePdfOutline(doc).then((items) => {
          if (!cancelled) setOutlineItems(items);
        });
        if (startPage > 1) {
          window.setTimeout(() => {
            pageRefs.current.get(startPage)?.scrollIntoView({ behavior: 'auto', block: 'start' });
          }, 60);
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'PDF 解析失败，文件可能已损坏');
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      void loadingTask?.destroy();
    };
  }, [pdfBytes, initialPage]);

  const activeWindow = useMemo(
    () => computeThreePageLruWindow(currentPage, numPages),
    [currentPage, numPages]
  );

  const annotationsByPage = useMemo(() => {
    const map = new Map<number, Annotation[]>();
    for (const ann of annotations) {
      if (ann.deletedAtHlc || ann.page < 1) continue;
      const list = map.get(ann.page) ?? [];
      list.push(ann);
      map.set(ann.page, list);
    }
    return map;
  }, [annotations]);

  const jumpToPage = useCallback(
    (target: number, instant = false) => {
      if (numPages <= 0) return;
      const clamped = Math.max(1, Math.min(numPages, target));
      setCurrentPage(clamped);
      pageRefs.current
        .get(clamped)
        ?.scrollIntoView({ behavior: instant ? 'auto' : 'smooth', block: 'start' });
    },
    [numPages]
  );

  useEffect(() => {
    if (!jumpRequest || numPages <= 0) return;
    jumpToPage(jumpRequest.page, true);
    if (jumpRequest.annotationId) {
      setFlashedAnnId(jumpRequest.annotationId);
      const timer = window.setTimeout(() => setFlashedAnnId(null), 1800);
      return () => window.clearTimeout(timer);
    }
  }, [jumpRequest, numPages, jumpToPage]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || numPages === 0) return;
    const io = new IntersectionObserver(
      (entries) => {
        const best = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (best) {
          const p = Number((best.target as HTMLElement).dataset.readerPage);
          if (p >= 1 && p <= numPages) setCurrentPage(p);
        }
      },
      { root, threshold: [0.25, 0.55, 0.8] }
    );
    for (const el of pageRefs.current.values()) io.observe(el);
    return () => io.disconnect();
  }, [pdfDoc, numPages]);

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 2) return;
    if (pinchCommitTimerRef.current !== null) {
      window.clearTimeout(pinchCommitTimerRef.current);
      pinchCommitTimerRef.current = null;
    }
    const dx = e.touches[0]!.clientX - e.touches[1]!.clientX;
    const dy = e.touches[0]!.clientY - e.touches[1]!.clientY;
    const dist = Math.hypot(dx, dy);
    if (dist > 12) {
      pinchStateRef.current = {
        startDist: dist,
        baseZoom: clampPdfPinchZoom(zoomFactor * livePinchScale)
      };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const st = pinchStateRef.current;
    if (!st || e.touches.length !== 2) return;
    const dx = e.touches[0]!.clientX - e.touches[1]!.clientX;
    const dy = e.touches[0]!.clientY - e.touches[1]!.clientY;
    const dist = Math.hypot(dx, dy);
    if (dist <= 4) return;
    const desiredZoom = clampPdfPinchZoom((st.baseZoom * dist) / st.startDist);
    pendingZoomRef.current = desiredZoom;
    setLivePinchScale(desiredZoom / zoomFactor);
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!pinchStateRef.current || e.touches.length >= 2) return;
    pinchStateRef.current = null;
    const committed = pendingZoomRef.current;
    pendingZoomRef.current = null;
    if (committed === null) return;
    if (pinchCommitTimerRef.current !== null) window.clearTimeout(pinchCommitTimerRef.current);
    pinchCommitTimerRef.current = window.setTimeout(() => {
      pinchCommitTimerRef.current = null;
      setLivePinchScale(1);
      setZoomFactor(committed);
    }, 160);
  };

  const effectiveDisplayZoom = clampPdfPinchZoom(zoomFactor * livePinchScale);
  const targetPageWidth = Math.round(baseFitWidth * zoomFactor);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-sunken/70">
      <div
        style={{ backgroundColor: 'var(--surface-shell)' }}
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] px-3 py-1.5"
      >
        <div className="flex items-center gap-1">
          {outlineItems.length > 0 && (
            <button
              type="button"
              aria-label="打开章节目录"
              onClick={() => setOutlineOpen(true)}
              className="inline-flex h-11 items-center gap-1 rounded-[12px] bg-paper px-2.5 text-[12.5px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)] active:bg-sunken"
            >
              <ListTree size={16} style={{ color: 'var(--accent-indigo)' }} />
              <span>目录</span>
            </button>
          )}
          <button
            type="button"
            aria-label="上一页"
            disabled={currentPage <= 1}
            onClick={() => jumpToPage(currentPage - 1)}
            className="flex h-11 w-11 items-center justify-center rounded-[12px] bg-paper text-ink-secondary ring-1 ring-[var(--hairline)] active:bg-sunken disabled:opacity-35"
          >
            <ChevronLeft size={18} />
          </button>
          <div className="cure-tabular min-w-[68px] px-1 text-center text-[13px] font-semibold text-ink">
            {scrubPage ?? currentPage} / {numPages || '—'}
          </div>
          <button
            type="button"
            aria-label="下一页"
            disabled={numPages === 0 || currentPage >= numPages}
            onClick={() => jumpToPage(currentPage + 1)}
            className="flex h-11 w-11 items-center justify-center rounded-[12px] bg-paper text-ink-secondary ring-1 ring-[var(--hairline)] active:bg-sunken disabled:opacity-35"
          >
            <ChevronRight size={18} />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {offlineCached && (
            <span
              className="hidden items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium sm:inline-flex"
              style={{ backgroundColor: 'var(--sem-success-soft)', color: 'var(--sem-success)' }}
            >
              <CheckCircle2 size={12} />
              离线可读
            </span>
          )}
          <button
            type="button"
            aria-label="缩小页面"
            disabled={effectiveDisplayZoom <= 0.75}
            onClick={() => {
              setLivePinchScale(1);
              setZoomFactor((z) => clampPdfPinchZoom(z - 0.25));
            }}
            className="flex h-11 w-11 items-center justify-center rounded-[12px] bg-paper text-ink-secondary ring-1 ring-[var(--hairline)] active:bg-sunken disabled:opacity-35"
          >
            <Minus size={16} />
          </button>
          <button
            type="button"
            onClick={() => {
              setLivePinchScale(1);
              setZoomFactor(1);
            }}
            className="cure-tabular flex h-11 min-w-[54px] items-center justify-center rounded-[12px] bg-paper px-2 text-[12.5px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)]"
          >
            {Math.round(effectiveDisplayZoom * 100)}%
          </button>
          <button
            type="button"
            aria-label="放大页面"
            disabled={effectiveDisplayZoom >= 3}
            onClick={() => {
              setLivePinchScale(1);
              setZoomFactor((z) => clampPdfPinchZoom(z + 0.25));
            }}
            className="flex h-11 w-11 items-center justify-center rounded-[12px] bg-paper text-ink-secondary ring-1 ring-[var(--hairline)] active:bg-sunken disabled:opacity-35"
          >
            <Plus size={16} />
          </button>
          <button
            type="button"
            onClick={() => onQuickExcerptPage(currentPage)}
            className="inline-flex h-11 items-center gap-1.5 rounded-[12px] bg-[var(--accent-seal-soft)] px-3 text-[12.5px] font-semibold text-[var(--accent-seal)] active:scale-95"
          >
            <BookmarkPlus size={15} />
            <span>摘录到白板</span>
          </button>
        </div>
      </div>

      {numPages > 3 && (
        <div
          style={{ backgroundColor: 'var(--surface-shell)' }}
          className="flex shrink-0 items-center gap-3 border-b border-[var(--hairline)] px-4 py-1.5"
        >
          <span className="cure-tabular shrink-0 text-[12px] font-medium text-ink-muted">1</span>
          <input
            type="range"
            aria-label="拖动快速翻页"
            min={1}
            max={numPages}
            value={scrubPage ?? currentPage}
            onChange={(e) => setScrubPage(Number(e.target.value))}
            onMouseUp={() => {
              if (scrubPage !== null) {
                jumpToPage(scrubPage, true);
                setScrubPage(null);
              }
            }}
            onTouchEnd={() => {
              if (scrubPage !== null) {
                jumpToPage(scrubPage, true);
                setScrubPage(null);
              }
            }}
            className="h-6 flex-1 accent-[var(--accent-seal)]"
          />
          <span className="cure-tabular shrink-0 text-[12px] font-medium text-ink-muted">
            {numPages}
          </span>
        </div>
      )}

      <div
        ref={scrollRef}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        className="flex-1 overflow-auto px-3 py-4 select-text"
        aria-label={title}
      >
        {loading && (
          <div className="flex h-56 flex-col items-center justify-center gap-2.5 text-ink-muted">
            <Loader2 size={20} className="animate-spin" />
            <span className="text-[13.5px]">正在离线排版 PDF 页面…</span>
          </div>
        )}
        {error && (
          <div className="mx-auto mt-10 max-w-[360px] rounded-[16px] border border-[var(--hairline)] bg-paper p-5 text-center text-[13.5px] text-[var(--sem-danger)]">
            {error}
          </div>
        )}

        {pdfDoc && numPages > 0 && (
          <div
            style={
              livePinchScale !== 1
                ? {
                    transform: `scale(${livePinchScale})`,
                    transformOrigin: 'top center',
                    willChange: 'transform'
                  }
                : undefined
            }
            className="mx-auto flex w-max min-w-full flex-col items-center gap-4 pb-12"
          >
            {Array.from({ length: numPages }, (_, idx) => idx + 1).map((pageNum) => (
              <MobilePdfPageSlot
                key={pageNum}
                refCb={(el) => {
                  if (el) pageRefs.current.set(pageNum, el);
                  else pageRefs.current.delete(pageNum);
                }}
                pdfDoc={pdfDoc}
                pageNum={pageNum}
                targetWidth={targetPageWidth}
                zoomFactor={zoomFactor}
                shouldRender={activeWindow.has(pageNum)}
                pageAnnotations={annotationsByPage.get(pageNum) ?? []}
                flashedAnnId={flashedAnnId}
                onQuoteSelected={onQuoteSelected}
              />
            ))}
          </div>
        )}
      </div>

      <MobilePdfOutlineDrawer
        open={outlineOpen}
        items={outlineItems}
        currentPage={currentPage}
        onClose={() => setOutlineOpen(false)}
        onSelectPage={(pg) => jumpToPage(pg, true)}
      />
    </div>
  );
}

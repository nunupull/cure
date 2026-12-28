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
  Loader2,
  Minus,
  Plus
} from 'lucide-react';
import { extractSmartPdfQuoteFromPage } from '../utils/mobilePdfSelection';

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

// Cap mobile devicePixelRatio <= 2 for crisp rendering with bounded bitmap memory.
export function clampMobilePdfDpr(rawDpr: number): number {
  if (!Number.isFinite(rawDpr) || rawDpr <= 0) return 1;
  return Math.min(2, rawDpr);
}

export interface MobilePdfViewerProps {
  pdfBytes: Uint8Array;
  title: string;
  initialPage?: number;
  offlineCached?: boolean;
  onQuoteSelected: (quote: { text: string; page: number } | null) => void;
  onQuickExcerptPage: (page: number) => void;
}

export default function MobilePdfViewer({
  pdfBytes,
  title,
  initialPage = 1,
  offlineCached = true,
  onQuoteSelected,
  onQuickExcerptPage
}: MobilePdfViewerProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(Math.max(1, initialPage));
  const [zoomFactor, setZoomFactor] = useState(1);
  const [baseFitWidth, setBaseFitWidth] = useState(() =>
    typeof window !== 'undefined' ? Math.max(280, Math.min(680, window.innerWidth - 24)) : 360
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    ensurePdfWorkerConfigured();
    const updateWidth = () => {
      const el = scrollRef.current;
      const w = el?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 384);
      setBaseFitWidth(Math.max(260, Math.min(720, w - 24)));
    };
    updateWidth();
    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;

    setLoading(true);
    setError(null);
    setPdfDoc(null);

    (async () => {
      try {
        // Slice buffer so PDF.js Web Worker transfer never detaches our cached Uint8Array
        const transferableCopy = pdfBytes.slice();
        loadingTask = pdfjsLib.getDocument({
          data: transferableCopy
        });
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

  const jumpToPage = useCallback(
    (target: number) => {
      if (numPages <= 0) return;
      const clamped = Math.max(1, Math.min(numPages, target));
      setCurrentPage(clamped);
      const el = pageRefs.current.get(clamped);
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    [numPages]
  );

  // Track active page while scrolling so the 3-page [current-1, current, current+1] LRU window slides smoothly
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
          if (p >= 1 && p <= numPages) {
            setCurrentPage(p);
          }
        }
      },
      { root, threshold: [0.25, 0.55, 0.8] }
    );
    for (const el of pageRefs.current.values()) {
      io.observe(el);
    }
    return () => io.disconnect();
  }, [pdfDoc, numPages]);

  const targetPageWidth = Math.round(baseFitWidth * zoomFactor);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-sunken/70">
      {/* Touch-friendly PDF navigation & excerpt bar (>= 44px hit targets, >= 12px font) */}
      <div
        style={{ backgroundColor: 'var(--surface-shell)' }}
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] px-3 py-1.5"
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="上一页"
            disabled={currentPage <= 1}
            onClick={() => jumpToPage(currentPage - 1)}
            className="flex h-11 w-11 items-center justify-center rounded-[12px] bg-paper text-ink-secondary ring-1 ring-[var(--hairline)] active:bg-sunken disabled:opacity-35"
          >
            <ChevronLeft size={18} />
          </button>
          <div className="cure-tabular min-w-[78px] px-2 text-center text-[13px] font-semibold text-ink">
            {currentPage} / {numPages || '—'}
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
            disabled={zoomFactor <= 0.85}
            onClick={() => setZoomFactor((z) => Math.max(0.85, Math.round((z - 0.25) * 100) / 100))}
            className="flex h-11 w-11 items-center justify-center rounded-[12px] bg-paper text-ink-secondary ring-1 ring-[var(--hairline)] active:bg-sunken disabled:opacity-35"
          >
            <Minus size={16} />
          </button>
          <button
            type="button"
            onClick={() => setZoomFactor(1)}
            className="cure-tabular flex h-11 min-w-[52px] items-center justify-center rounded-[12px] bg-paper px-2 text-[12.5px] font-medium text-ink-secondary ring-1 ring-[var(--hairline)]"
          >
            {Math.round(zoomFactor * 100)}%
          </button>
          <button
            type="button"
            aria-label="放大页面"
            disabled={zoomFactor >= 2.25}
            onClick={() => setZoomFactor((z) => Math.min(2.25, Math.round((z + 0.25) * 100) / 100))}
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

      {/* Scrollable PDF canvas stream */}
      <div
        ref={scrollRef}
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
          <div className="mx-auto flex w-max min-w-full flex-col items-center gap-4 pb-12">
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
                shouldRender={activeWindow.has(pageNum)}
                onQuoteSelected={onQuoteSelected}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function MobilePdfPageSlot({
  refCb,
  pdfDoc,
  pageNum,
  targetWidth,
  shouldRender,
  onQuoteSelected
}: {
  refCb: (el: HTMLDivElement | null) => void;
  pdfDoc: PDFDocumentProxy;
  pageNum: number;
  targetWidth: number;
  shouldRender: boolean;
  onQuoteSelected: (quote: { text: string; page: number } | null) => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const [boxSize, setBoxSize] = useState(() => ({
    width: targetWidth,
    height: Math.round(targetWidth * 1.414)
  }));

  useEffect(() => {
    setBoxSize((prev) => {
      if (prev.width === targetWidth || prev.width <= 0) return prev;
      const ratio = prev.height / prev.width;
      return { width: targetWidth, height: Math.round(targetWidth * ratio) };
    });
  }, [targetWidth]);

  useEffect(() => {
    if (!shouldRender) return;
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let textLayer: pdfjsLib.TextLayer | null = null;
    let activePage: pdfjsLib.PDFPageProxy | null = null;

    (async () => {
      try {
        const page = await pdfDoc.getPage(pageNum);
        activePage = page;
        if (cancelled) return;

        const unscaled = page.getViewport({ scale: 1 });
        const scale = targetWidth / Math.max(1, unscaled.width);
        const viewport = page.getViewport({ scale });
        const cssW = Math.round(viewport.width);
        const cssH = Math.round(viewport.height);
        setBoxSize({ width: cssW, height: cssH });

        const canvas = canvasRef.current;
        if (canvas) {
          const dpr = clampMobilePdfDpr(
            typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
          );
          canvas.width = Math.floor(viewport.width * dpr);
          canvas.height = Math.floor(viewport.height * dpr);
          canvas.style.width = `${cssW}px`;
          canvas.style.height = `${cssH}px`;
          const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
          renderTask = page.render({ canvas, viewport, transform });
          await renderTask.promise;
        }
        if (cancelled) return;

        const tlEl = textLayerRef.current;
        if (tlEl) {
          tlEl.replaceChildren();
          tlEl.style.setProperty('--scale-factor', String(scale));
          tlEl.style.setProperty('--total-scale-factor', String(scale));
          tlEl.style.setProperty('--scale-round-x', '1px');
          tlEl.style.setProperty('--scale-round-y', '1px');
          const textContent = await page.getTextContent();
          if (cancelled) return;
          const hasText = textContent.items.some(
            (it) => 'str' in it && String(it.str).trim().length > 0
          );
          if (hasText) {
            textLayer = new pdfjsLib.TextLayer({
              textContentSource: textContent,
              container: tlEl,
              viewport
            });
            await textLayer.render();
          }
        }
      } catch {
        // Ignore cancelled render tasks during fast page jumps
      }
    })();

    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      textLayerRef.current?.replaceChildren();
      try {
        activePage?.cleanup();
      } catch {
        // ignore if document closed
      }
    };
  }, [pdfDoc, pageNum, targetWidth, shouldRender]);

  const checkSelection = () => {
    const pageEl = wrapRef.current;
    const smart = pageEl ? extractSmartPdfQuoteFromPage(pageEl) : null;
    if (smart && smart.length >= 2) {
      onQuoteSelected({ text: smart.slice(0, 1200), page: pageNum });
      return;
    }
    const sel = window.getSelection();
    const raw = sel?.toString().replace(/\s+/g, ' ').trim() ?? '';
    if (raw.length >= 2) {
      onQuoteSelected({ text: raw.slice(0, 1200), page: pageNum });
    }
  };

  return (
    <div
      ref={(el) => {
        wrapRef.current = el;
        refCb(el);
      }}
      data-reader-page={pageNum}
      onMouseUp={checkSelection}
      onTouchEnd={() => window.setTimeout(checkSelection, 80)}
      style={{ width: boxSize.width, height: boxSize.height }}
      className="relative overflow-hidden rounded-[8px] bg-white shadow-sm ring-1 ring-black/10"
    >
      {shouldRender ? (
        <>
          <canvas ref={canvasRef} className="block" />
          <div
            ref={textLayerRef}
            className="textLayer absolute inset-0"
            style={{ zIndex: 2 }}
          />
        </>
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-white/80 text-[12.5px] text-neutral-500">
          第 {pageNum} 页
        </div>
      )}
      <div className="cure-tabular pointer-events-none absolute right-2 bottom-1.5 rounded bg-black/55 px-2 py-0.5 text-[12px] text-white">
        {pageNum}
      </div>
    </div>
  );
}

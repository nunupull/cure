import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import 'pdfjs-dist/web/pdf_viewer.css';
import {
  ChevronLeft,
  ChevronRight,
  Highlighter,
  Loader2,
  Minus,
  Plus,
  RotateCw,
  SquareDashedMousePointer
} from 'lucide-react';
import {
  HIGHLIGHT_COLOR_LIST,
  rotateNormalizedRect,
  unrotateNormalizedRect,
  type Annotation,
  type HighlightColor,
  type NormalizedRect,
  type PageRotation,
  type Source
} from '@cure/core';
import { desktopApi } from '../../store/api';
import { syncController } from '../../store/syncClient';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

export interface PdfReaderProps {
  source: Source;
  annotations: Annotation[];
  activeAnnotationId: string | null;
  jumpToPageRequest: { page: number; nonce: number } | null;
  onPageCountResolved: (count: number) => void;
  onCreateHighlight: (payload: {
    kind: 'pdf_text' | 'pdf_area';
    page: number;
    rotation: PageRotation;
    rects: NormalizedRect[];
    quote: string;
    color: HighlightColor;
  }) => void;
  onSelectAnnotation: (id: string) => void;
}

const HL_VAR: Record<HighlightColor, string> = {
  amber: 'var(--hl-amber)',
  rose: 'var(--hl-rose)',
  moss: 'var(--hl-moss)',
  lake: 'var(--hl-lake)',
  plum: 'var(--hl-plum)'
};

export default function PdfReader({
  source,
  annotations,
  activeAnnotationId,
  jumpToPageRequest,
  onPageCountResolved,
  onCreateHighlight,
  onSelectAnnotation
}: PdfReaderProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [numPages, setNumPages] = useState(source.pageCount || 0);
  const [currentPage, setCurrentPage] = useState(1);
  const [scale, setScale] = useState(1.25);
  const [rotation, setRotation] = useState<PageRotation>(0);
  const [mode, setMode] = useState<'text' | 'area'>('text');
  const [activeColor, setActiveColor] = useState<HighlightColor>('amber');
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1, 2]));
  const [pendingSelection, setPendingSelection] = useState<{
    page: number;
    quote: string;
    rects: NormalizedRect[];
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let loadedDoc: PDFDocumentProxy | null = null;

    setLoading(true);
    setError(null);
    setPdfDoc(null);

    (async () => {
      try {
        if (!source.blobId) throw new Error('该 PDF 缺少附件标识');
        const url = await desktopApi.resolveBlobUrl(source.blobId, 'application/pdf');
        if (!url) throw new Error('本地未找到此 PDF 文件');
        loadingTask = pdfjsLib.getDocument({
          url,
          // True RFC 7233 206 Range streaming so large PDFs open immediately
          disableAutoFetch: true,
          disableStream: false,
          rangeChunkSize: 65536
        });
        loadedDoc = await loadingTask.promise;
        if (cancelled) {
          void loadingTask.destroy();
          return;
        }
        setPdfDoc(loadedDoc);
        setNumPages(loadedDoc.numPages);
        setCurrentPage(1);
        setVisiblePages(new Set([1, 2, 3].filter((n) => n <= loadedDoc!.numPages)));
        if (loadedDoc.numPages !== source.pageCount) {
          onPageCountResolved(loadedDoc.numPages);
        }
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'PDF 加载失败');
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      void loadingTask?.destroy();
    };
  }, [source.id, source.blobId, reloadNonce]);

  const scrollToPage = useCallback((pageNum: number) => {
    const clamped = Math.max(1, Math.min(numPages || 1, pageNum));
    setCurrentPage(clamped);
    setVisiblePages((prev) => {
      const next = new Set(prev);
      next.add(clamped);
      if (clamped > 1) next.add(clamped - 1);
      if (clamped < numPages) next.add(clamped + 1);
      return next;
    });
    const el = pageRefs.current.get(clamped);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [numPages]);

  useEffect(() => {
    if (!jumpToPageRequest || !pdfDoc) return;
    scrollToPage(jumpToPageRequest.page);
  }, [jumpToPageRequest, pdfDoc, scrollToPage]);

  // Track visible pages via IntersectionObserver to keep memory bounded
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || numPages === 0) return;
    const io = new IntersectionObserver(
      (entries) => {
        setVisiblePages((prev) => {
          const next = new Set(prev);
          let changed = false;
          for (const entry of entries) {
            const p = Number((entry.target as HTMLElement).dataset.pdfPage);
            if (!p) continue;
            if (entry.isIntersecting) {
              if (!next.has(p)) {
                next.add(p);
                changed = true;
              }
            }
          }
          // Keep at most 14 mounted page canvases around the current viewport
          if (next.size > 14) {
            const sorted = [...next].sort((a, b) => Math.abs(a - currentPage) - Math.abs(b - currentPage));
            return new Set(sorted.slice(0, 12));
          }
          return changed ? next : prev;
        });

        const topVisible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (topVisible) {
          const p = Number((topVisible.target as HTMLElement).dataset.pdfPage);
          if (p) setCurrentPage(p);
        }
      },
      { root, rootMargin: '420px 0px' }
    );
    for (const el of pageRefs.current.values()) io.observe(el);
    return () => io.disconnect();
  }, [numPages, currentPage]);

  const annsByPage = useMemo(() => {
    const m = new Map<number, Annotation[]>();
    for (const a of annotations) {
      const arr = m.get(a.page) ?? [];
      arr.push(a);
      m.set(a.page, arr);
    }
    return m;
  }, [annotations]);

  const handleTextMouseUp = (pageNum: number, pageEl: HTMLDivElement): void => {
    if (mode !== 'text') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setPendingSelection(null);
      return;
    }
    const quote = sel.toString().replace(/\s+/g, ' ').trim();
    if (!quote) {
      setPendingSelection(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!pageEl.contains(range.commonAncestorContainer)) return;
    const pRect = pageEl.getBoundingClientRect();
    const rawRects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
    if (rawRects.length === 0) return;
    const canonicalRects = rawRects.map((r) =>
      unrotateNormalizedRect(
        {
          x: (r.left - pRect.left) / pRect.width,
          y: (r.top - pRect.top) / pRect.height,
          width: r.width / pRect.width,
          height: r.height / pRect.height
        },
        rotation
      )
    );
    const first = rawRects[0]!;
    setPendingSelection({
      page: pageNum,
      quote,
      rects: canonicalRects,
      x: Math.max(120, Math.min(window.innerWidth - 120, first.left + first.width / 2)),
      y: Math.max(60, first.top - 42)
    });
  };

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-sunken/70">
      {/* Toolbar */}
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-[var(--hairline)] bg-paper/95 px-3 py-1.5 text-[12px] whitespace-nowrap text-ink-secondary">
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label="上一页"
            disabled={currentPage <= 1}
            onClick={() => scrollToPage(currentPage - 1)}
            className="cure-wash shrink-0 rounded p-1 disabled:opacity-35"
          >
            <ChevronLeft size={14} />
          </button>
          <span className="cure-tabular shrink-0 px-1 whitespace-nowrap">
            {currentPage} / {numPages || '—'}
          </span>
          <button
            type="button"
            aria-label="下一页"
            disabled={currentPage >= numPages}
            onClick={() => scrollToPage(currentPage + 1)}
            className="cure-wash shrink-0 rounded p-1 disabled:opacity-35"
          >
            <ChevronRight size={14} />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-pressed={mode === 'text'}
            title="划词高亮模式"
            onClick={() => setMode('text')}
            className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 whitespace-nowrap"
            style={{
              backgroundColor: mode === 'text' ? 'var(--accent-seal-soft)' : undefined,
              color: mode === 'text' ? 'var(--accent-seal)' : undefined
            }}
          >
            <Highlighter size={13} />
            <span>划词</span>
          </button>
          <button
            type="button"
            aria-pressed={mode === 'area'}
            title="框选区域高亮模式"
            onClick={() => {
              setMode('area');
              setPendingSelection(null);
            }}
            className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 whitespace-nowrap"
            style={{
              backgroundColor: mode === 'area' ? 'var(--accent-seal-soft)' : undefined,
              color: mode === 'area' ? 'var(--accent-seal)' : undefined
            }}
          >
            <SquareDashedMousePointer size={13} />
            <span>框选</span>
          </button>
          <div className="mx-1 h-3.5 w-px shrink-0 bg-[var(--hairline-strong)]" />
          <div className="flex shrink-0 items-center gap-1.5" role="group" aria-label="默认高亮颜色">
            {HIGHLIGHT_COLOR_LIST.map((c) => (
              <button
                key={c.id}
                type="button"
                aria-label={c.label}
                aria-pressed={activeColor === c.id}
                onClick={() => setActiveColor(c.id)}
                className="h-4 w-4 shrink-0 rounded-full transition-transform"
                style={{
                  backgroundColor: `var(${c.cssVar})`,
                  boxShadow: activeColor === c.id ? '0 0 0 2px var(--ink-primary)' : 'inset 0 0 0 1px var(--hairline-strong)'
                }}
              />
            ))}
          </div>
        </div>

        <div className="cure-tabular flex shrink-0 items-center gap-0.5 whitespace-nowrap">
          <button
            type="button"
            aria-label="顺时针旋转 90 度"
            onClick={() => setRotation((r) => (((r + 90) % 360) as PageRotation))}
            className="cure-wash rounded p-1"
          >
            <RotateCw size={13.5} />
          </button>
          <button
            type="button"
            aria-label="缩小"
            onClick={() => setScale((s) => Math.max(0.6, Math.round((s - 0.15) * 100) / 100))}
            className="cure-wash rounded p-1"
          >
            <Minus size={13.5} />
          </button>
          <span className="min-w-[42px] text-center">{Math.round(scale * 100)}%</span>
          <button
            type="button"
            aria-label="放大"
            onClick={() => setScale((s) => Math.min(2.6, Math.round((s + 0.15) * 100) / 100))}
            className="cure-wash rounded p-1"
          >
            <Plus size={13.5} />
          </button>
        </div>
      </div>

      {/* Pages viewport */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-auto px-6 py-6"
        onScroll={() => {
          if (pendingSelection) setPendingSelection(null);
        }}
      >
        {loading && (
          <div className="flex h-64 flex-col items-center justify-center gap-2 text-ink-muted">
            <Loader2 size={20} className="animate-spin" />
            <span className="text-[13px]">正在按需流式加载 PDF（206 Range）…</span>
          </div>
        )}
        {error && (
          <div className="mx-auto mt-12 flex max-w-md flex-col items-center gap-3 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-paper p-6 text-center text-[13px] text-[var(--sem-danger)]">
            <div>{error}</div>
            {syncController.getSession() && (
              <button
                type="button"
                onClick={async () => {
                  setLoading(true);
                  setError(null);
                  await syncController.syncNow();
                  setReloadNonce((n) => n + 1);
                }}
                className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)]"
              >
                同步并重新加载 PDF 附件
              </button>
            )}
          </div>
        )}
        {pdfDoc && (
          <div className="flex w-max min-w-full flex-col gap-5">
            {Array.from({ length: numPages }, (_, i) => i + 1).map((pageNum) => (
              <PdfPageCanvas
                key={pageNum}
                refCb={(el) => {
                  if (el) pageRefs.current.set(pageNum, el);
                  else pageRefs.current.delete(pageNum);
                }}
                pdfDoc={pdfDoc}
                pageNum={pageNum}
                scale={scale}
                rotation={rotation}
                shouldRender={visiblePages.has(pageNum)}
                mode={mode}
                annotations={annsByPage.get(pageNum) ?? []}
                activeAnnotationId={activeAnnotationId}
                onTextMouseUp={handleTextMouseUp}
                onAreaSelect={(rect) => {
                  const canonical = unrotateNormalizedRect(rect, rotation);
                  onCreateHighlight({
                    kind: 'pdf_area',
                    page: pageNum,
                    rotation,
                    rects: [canonical],
                    quote: '',
                    color: activeColor
                  });
                }}
                onSelectAnnotation={onSelectAnnotation}
              />
            ))}
          </div>
        )}
      </div>

      {/* Floating text-highlight color picker */}
      {pendingSelection && (
        <div
          className="cure-elevated cure-pop-in fixed flex -translate-x-1/2 items-center gap-1.5 rounded-full px-2.5 py-1.5"
          style={{ left: pendingSelection.x, top: pendingSelection.y, zIndex: 'var(--z-popover)' }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {HIGHLIGHT_COLOR_LIST.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-label={`以${c.label}高亮`}
              onClick={() => {
                onCreateHighlight({
                  kind: 'pdf_text',
                  page: pendingSelection.page,
                  rotation,
                  rects: pendingSelection.rects,
                  quote: pendingSelection.quote,
                  color: c.id
                });
                setActiveColor(c.id);
                setPendingSelection(null);
                window.getSelection()?.removeAllRanges();
              }}
              className="h-5 w-5 rounded-full transition-transform hover:scale-110"
              style={{
                backgroundColor: `var(${c.cssVar})`,
                boxShadow: 'inset 0 0 0 1px var(--hairline-strong)'
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function PdfPageCanvas({
  refCb,
  pdfDoc,
  pageNum,
  scale,
  rotation,
  shouldRender,
  mode,
  annotations,
  activeAnnotationId,
  onTextMouseUp,
  onAreaSelect,
  onSelectAnnotation
}: {
  refCb: (el: HTMLDivElement | null) => void;
  pdfDoc: PDFDocumentProxy;
  pageNum: number;
  scale: number;
  rotation: PageRotation;
  shouldRender: boolean;
  mode: 'text' | 'area';
  annotations: Annotation[];
  activeAnnotationId: string | null;
  onTextMouseUp: (pageNum: number, el: HTMLDivElement) => void;
  onAreaSelect: (rect: NormalizedRect) => void;
  onSelectAnnotation: (id: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: Math.round(595 * scale), height: Math.round(842 * scale) });
  const [draftBox, setDraftBox] = useState<NormalizedRect | null>(null);
  const draftBoxRef = useRef<NormalizedRect | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!shouldRender) return;
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let textLayer: pdfjsLib.TextLayer | null = null;

    (async () => {
      try {
        const page = await pdfDoc.getPage(pageNum);
        if (cancelled) return;
        const viewport = page.getViewport({ scale, rotation });
        setSize({ width: Math.round(viewport.width), height: Math.round(viewport.height) });

        const canvas = canvasRef.current;
        if (canvas) {
          const dpr = Math.min(2, window.devicePixelRatio || 1);
          canvas.width = Math.floor(viewport.width * dpr);
          canvas.height = Math.floor(viewport.height * dpr);
          canvas.style.width = `${viewport.width}px`;
          canvas.style.height = `${viewport.height}px`;
          const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
          renderTask = page.render({ canvas, viewport, transform });
          await renderTask.promise;
        }
        if (cancelled) return;

        const tlEl = textLayerRef.current;
        if (tlEl) {
          tlEl.innerHTML = '';
          tlEl.style.setProperty('--scale-factor', String(scale));
          const textContent = await page.getTextContent();
          if (cancelled) return;
          textLayer = new pdfjsLib.TextLayer({
            textContentSource: textContent,
            container: tlEl,
            viewport
          });
          await textLayer.render();
        }
      } catch {
        // Ignore cancelled renders during rapid zoom/scroll
      }
    })();

    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
    };
  }, [pdfDoc, pageNum, scale, rotation, shouldRender]);

  return (
    <div
      ref={(el) => {
        wrapRef.current = el;
        refCb(el);
      }}
      data-pdf-page={pageNum}
      className={`relative mx-auto overflow-hidden bg-white shadow-md ${mode === 'area' ? 'cursor-crosshair select-none' : ''}`}
      style={{ width: size.width, height: size.height }}
      onMouseUp={() => {
        if (wrapRef.current) onTextMouseUp(pageNum, wrapRef.current);
      }}
      onPointerDown={(e) => {
        if (mode !== 'area' || e.button !== 0 || !wrapRef.current) return;
        const r = wrapRef.current.getBoundingClientRect();
        dragStartRef.current = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
        draftBoxRef.current = null;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const start = dragStartRef.current;
        if (!start || !wrapRef.current) return;
        const r = wrapRef.current.getBoundingClientRect();
        const cx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
        const cy = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
        const nextBox: NormalizedRect = {
          x: Math.min(start.x, cx),
          y: Math.min(start.y, cy),
          width: Math.abs(cx - start.x),
          height: Math.abs(cy - start.y)
        };
        draftBoxRef.current = nextBox;
        setDraftBox(nextBox);
      }}
      onPointerUp={() => {
        const finalBox = draftBoxRef.current;
        dragStartRef.current = null;
        draftBoxRef.current = null;
        setDraftBox(null);
        if (finalBox && finalBox.width > 0.015 && finalBox.height > 0.01) {
          onAreaSelect(finalBox);
        }
      }}
      onPointerCancel={() => {
        dragStartRef.current = null;
        draftBoxRef.current = null;
        setDraftBox(null);
      }}
    >
      {shouldRender && <canvas ref={canvasRef} className="block" />}

      {/* Rendered highlight overlays (rotated into current viewport orientation) */}
      <div className="pointer-events-none absolute inset-0" style={{ zIndex: 2 }}>
        {annotations.map((ann) => {
          const isActive = ann.id === activeAnnotationId;
          const baseColor = HL_VAR[ann.color] ?? 'var(--hl-amber)';
          return ann.rects.map((raw, idx) => {
            const rect = rotateNormalizedRect(raw, rotation);
            return (
              <div
                key={`${ann.id}-${idx}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectAnnotation(ann.id);
                }}
                className="pointer-events-auto absolute cursor-pointer rounded-[2px] transition-all"
                style={{
                  left: `${rect.x * 100}%`,
                  top: `${rect.y * 100}%`,
                  width: `${rect.width * 100}%`,
                  height: `${rect.height * 100}%`,
                  backgroundColor: `color-mix(in oklch, ${baseColor} ${isActive ? '46%' : '28%'}, transparent)`,
                  boxShadow:
                    ann.kind === 'pdf_area' || isActive
                      ? `inset 0 0 0 ${isActive ? '2px' : '1.5px'} ${isActive ? 'var(--accent-seal)' : baseColor}`
                      : undefined
                }}
              />
            );
          });
        })}
        {draftBox && (
          <div
            className="absolute border-2 border-dashed border-[var(--accent-seal)] bg-[var(--accent-seal-soft)]"
            style={{
              left: `${draftBox.x * 100}%`,
              top: `${draftBox.y * 100}%`,
              width: `${draftBox.width * 100}%`,
              height: `${draftBox.height * 100}%`
            }}
          />
        )}
      </div>

      {/* PDF.js interactive text selection layer */}
      {shouldRender && (
        <div
          ref={textLayerRef}
          className="textLayer absolute inset-0"
          style={{ zIndex: 3, pointerEvents: mode === 'area' ? 'none' : 'auto' }}
        />
      )}
    </div>
  );
}

import { memo, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { ArrowUpRight } from 'lucide-react';
import {
  rotateNormalizedRect,
  type Annotation,
  type HighlightColor,
  type NormalizedRect,
  type PageRotation
} from '@cure/core';
import { desktopApi, isElectronEnv } from '../../store/api';
import type { OcrWordBoxPayload } from '../../../../shared/ipc';
import { cropCanvasRegionToPngBytes } from './pdfAreaSnip';
import {
  encodeCanvasToPngPayload,
  type PdfPageExcerptCardRef,
  type PdfUnscaledPageSize
} from './pdfBlobTransport';

const HL_VAR: Record<HighlightColor, string> = {
  amber: 'var(--hl-amber)',
  rose: 'var(--hl-rose)',
  moss: 'var(--hl-moss)',
  lake: 'var(--hl-lake)',
  plum: 'var(--hl-plum)'
};

export type PageExcerptCardRef = PdfPageExcerptCardRef;

export interface PdfAreaSelectPayload {
  viewportRect: NormalizedRect;
  pngBytes: Uint8Array | null;
  ocrWords: ReadonlyArray<OcrWordBoxPayload>;
}

export interface PdfPageCanvasProps {
  refCb: (pageNum: number, el: HTMLDivElement | null) => void;
  sourceId: string;
  pdfDoc: PDFDocumentProxy;
  pageNum: number;
  scale: number;
  rotation: PageRotation;
  expectedSize: { width: number; height: number };
  shouldRender: boolean;
  mode: 'text' | 'area';
  annotations?: ReadonlyArray<Annotation>;
  activeAnnotationId: string | null;
  flashAnnotationId?: string | null;
  pageExcerptCards?: ReadonlyArray<PageExcerptCardRef>;
  onPageUnrotatedSizeResolved?: (pageNum: number, size: PdfUnscaledPageSize) => void;
  onTextMouseUp: (pageNum: number, el: HTMLDivElement) => void;
  onAreaSelect: (pageNum: number, payload: PdfAreaSelectPayload) => void;
  onSelectAnnotation: (id: string) => void;
  onJumpToLeaf?: (leafId: string) => void;
}

const EMPTY_ANNOTATIONS: ReadonlyArray<Annotation> = [];
const EMPTY_EXCERPTS: ReadonlyArray<PageExcerptCardRef> = [];

function PdfPageCanvasInner({
  refCb,
  sourceId,
  pdfDoc,
  pageNum,
  scale,
  rotation,
  expectedSize,
  shouldRender,
  mode,
  annotations = EMPTY_ANNOTATIONS,
  activeAnnotationId,
  flashAnnotationId = null,
  pageExcerptCards = EMPTY_EXCERPTS,
  onPageUnrotatedSizeResolved,
  onTextMouseUp,
  onAreaSelect,
  onSelectAnnotation,
  onJumpToLeaf
}: PdfPageCanvasProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const [renderedBox, setRenderedBox] = useState<{
    scale: number;
    rotation: PageRotation;
    width: number;
    height: number;
  } | null>(null);
  const [draftBox, setDraftBox] = useState<NormalizedRect | null>(null);
  const [ocrWords, setOcrWords] = useState<OcrWordBoxPayload[]>([]);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [citationsOpen, setCitationsOpen] = useState(false);
  const draftBoxRef = useRef<NormalizedRect | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);

  const size =
    renderedBox && renderedBox.scale === scale && renderedBox.rotation === rotation
      ? { width: renderedBox.width, height: renderedBox.height }
      : expectedSize;

  useEffect(() => {
    if (!shouldRender) return;
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let textLayer: pdfjsLib.TextLayer | null = null;
    let pageRef: pdfjsLib.PDFPageProxy | null = null;

    (async () => {
      try {
        const page = await pdfDoc.getPage(pageNum);
        pageRef = page;
        if (cancelled) return;
        const unrotatedVp = page.getViewport({ scale: 1, rotation: 0 });
        onPageUnrotatedSizeResolved?.(pageNum, { width: unrotatedVp.width, height: unrotatedVp.height });
        const viewport = page.getViewport({ scale, rotation });
        setRenderedBox({
          scale,
          rotation,
          width: Math.round(viewport.width),
          height: Math.round(viewport.height)
        });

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
          tlEl.style.setProperty('--total-scale-factor', String(scale));
          tlEl.style.setProperty('--scale-round-x', '1px');
          tlEl.style.setProperty('--scale-round-y', '1px');
          const textContent = await page.getTextContent();
          if (cancelled) return;
          const hasEmbeddedText = textContent.items.some(
            (it) => 'str' in it && String(it.str).trim().length > 0
          );
          if (hasEmbeddedText) {
            setOcrWords([]);
            setOcrBusy(false);
            textLayer = new pdfjsLib.TextLayer({
              textContentSource: textContent,
              container: tlEl,
              viewport
            });
            await textLayer.render();
          } else {
            const cached = await desktopApi.getPdfPageOcr(sourceId, pageNum).catch(() => null);
            if (cancelled) return;
            if (cached && cached.ok) {
              setOcrWords(cached.words);
              setOcrBusy(false);
            } else if (isElectronEnv && canvas && rotation === 0) {
              setOcrBusy(true);
              try {
                const payload = await encodeCanvasToPngPayload(canvas);
                if (cancelled) return;
                const res = await desktopApi.runPdfPageOcr({
                  sourceId,
                  page: pageNum,
                  ...payload
                });
                if (!cancelled && res.ok) setOcrWords(res.words);
              } finally {
                if (!cancelled) setOcrBusy(false);
              }
            }
          }
        }
      } catch {
        // Ignore cancelled renders during rapid zoom/scroll
      }
    })();

    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
      const canvas = canvasRef.current;
      if (canvas) { canvas.width = 0; canvas.height = 0; }
      const tlEl = textLayerRef.current;
      if (tlEl) tlEl.innerHTML = '';
      try { pageRef?.cleanup(); } catch {}
    };
  }, [sourceId, pdfDoc, pageNum, scale, rotation, shouldRender]);

  useEffect(() => {
    if (!shouldRender || !flashAnnotationId || !wrapRef.current) return;
    if (!annotations.some((a) => a.id === flashAnnotationId)) return;
    const target = wrapRef.current.querySelector<HTMLElement>(`[data-ann-rect="${flashAnnotationId}-0"]`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
  }, [shouldRender, flashAnnotationId, annotations]);

  return (
    <div
      ref={(el) => { wrapRef.current = el; refCb(pageNum, el); }}
      data-pdf-page={pageNum}
      className={`relative mx-auto overflow-hidden bg-white shadow-md ${mode === 'area' ? 'cursor-crosshair select-none' : ''}`}
      style={{ width: size.width, height: size.height }}
      onMouseUp={() => { if (wrapRef.current) onTextMouseUp(pageNum, wrapRef.current); }}
      onClick={(e) => {
        if (citationsOpen) setCitationsOpen(false);
        if (mode !== 'text' || !wrapRef.current || annotations.length === 0) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        const r = wrapRef.current.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return;
        const nx = (e.clientX - r.left) / r.width;
        const ny = (e.clientY - r.top) / r.height;
        const hit = annotations.find((ann) =>
          ann.rects.some((raw) => {
            const box = rotateNormalizedRect(raw, rotation);
            return nx >= box.x && nx <= box.x + box.width && ny >= box.y && ny <= box.y + box.height;
          })
        );
        if (hit) onSelectAnnotation(hit.id);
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
          x: Math.min(start.x, cx), y: Math.min(start.y, cy),
          width: Math.abs(cx - start.x), height: Math.abs(cy - start.y)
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
          const wordsSnap = ocrWords;
          void cropCanvasRegionToPngBytes(canvasRef.current, finalBox).then((pngBytes) => {
            onAreaSelect(pageNum, { viewportRect: finalBox, pngBytes, ocrWords: wordsSnap });
          });
        }
      }}
      onPointerCancel={() => {
        dragStartRef.current = null;
        draftBoxRef.current = null;
        setDraftBox(null);
      }}
    >
      {shouldRender && <canvas ref={canvasRef} className="block" />}

      <div className="pointer-events-none absolute inset-0" style={{ zIndex: 2 }}>
        {annotations.map((ann) => {
          const isActive = ann.id === activeAnnotationId;
          const isFlashing = ann.id === flashAnnotationId;
          const baseColor = HL_VAR[ann.color] ?? 'var(--hl-amber)';
          return ann.rects.map((raw, idx) => {
            const rect = rotateNormalizedRect(raw, rotation);
            return (
              <div
                key={`${ann.id}-${idx}`}
                data-ann-rect={`${ann.id}-${idx}`}
                onClick={(e) => { e.stopPropagation(); onSelectAnnotation(ann.id); }}
                className={`pointer-events-auto absolute cursor-pointer rounded-[2px] transition-all ${isFlashing ? 'animate-pulse' : ''}`}
                style={{
                  left: `${rect.x * 100}%`, top: `${rect.y * 100}%`,
                  width: `${rect.width * 100}%`, height: `${rect.height * 100}%`,
                  backgroundColor: `color-mix(in oklch, ${baseColor} ${isFlashing ? '52%' : isActive ? '46%' : '28%'}, transparent)`,
                  boxShadow: isFlashing
                    ? 'inset 0 0 0 2.5px var(--accent-seal), 0 0 0 5px color-mix(in oklch, var(--accent-seal) 30%, transparent)'
                    : ann.kind === 'pdf_area' || isActive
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
              left: `${draftBox.x * 100}%`, top: `${draftBox.y * 100}%`,
              width: `${draftBox.width * 100}%`, height: `${draftBox.height * 100}%`
            }}
          />
        )}
      </div>

      {shouldRender && (
        <div
          ref={textLayerRef}
          className="textLayer absolute inset-0"
          style={{ zIndex: 3, pointerEvents: mode === 'area' || ocrWords.length > 0 ? 'none' : 'auto' }}
        />
      )}

      {shouldRender && ocrWords.length > 0 && (
        <div
          data-testid={`pdf-ocr-layer-${pageNum}`}
          className="cure-ocr-layer absolute inset-0"
          style={{ zIndex: 4, pointerEvents: mode === 'area' ? 'none' : 'auto' }}
        >
          {ocrWords.map((w, idx) => {
            const box = rotateNormalizedRect({ x: w.x, y: w.y, width: w.width, height: w.height }, rotation);
            const fontPx = Math.max(12, box.height * size.height * 0.92);
            const next = ocrWords[idx + 1];
            const needsSpace =
              next && next.line === w.line && /^[A-Za-z0-9]$/.test(w.text.slice(-1)) && /^[A-Za-z0-9]$/.test(next.text[0] ?? '');
            return (
              <span
                key={idx}
                style={{
                  position: 'absolute', left: `${box.x * 100}%`, top: `${box.y * 100}%`,
                  width: `${Math.max(box.width * 100, 0.5)}%`, height: `${Math.max(box.height * 100, 0.5)}%`,
                  fontSize: `${fontPx}px`
                }}
              >
                {needsSpace ? `${w.text} ` : w.text}
                {next && next.line !== w.line ? '\n' : ''}
              </span>
            );
          })}
        </div>
      )}

      {pageExcerptCards.length > 0 && onJumpToLeaf && (
        <div
          data-testid={`pdf-page-citations-${pageNum}`}
          className="absolute top-2.5 right-2.5 flex flex-col items-end"
          style={{ zIndex: 6 }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => {
              if (pageExcerptCards.length === 1) onJumpToLeaf(pageExcerptCards[0]!.leafId);
              else setCitationsOpen((v) => !v);
            }}
            className="cure-elevated cure-tabular inline-flex items-center gap-1 rounded-full border border-[var(--hairline-strong)] bg-paper/92 px-2.5 py-0.5 text-[12px] font-medium text-ink backdrop-blur-xs"
            title={
              pageExcerptCards.length === 1
                ? `前往白板卡片：${pageExcerptCards[0]!.title}`
                : '查看本页摘录的白板卡片'
            }
          >
            <span>已摘录 {pageExcerptCards.length} 张卡片</span>
            <ArrowUpRight size={12} strokeWidth={1.65} className="text-[var(--accent-seal)]" />
          </button>

          {citationsOpen && pageExcerptCards.length > 1 && (
            <div className="cure-elevated mt-1.5 flex w-56 flex-col gap-1 rounded-[var(--radius-sm)] border border-[var(--hairline-strong)] bg-paper p-1.5 text-[12px]">
              {pageExcerptCards.map((card) => (
                <button
                  key={card.leafId}
                  type="button"
                  onClick={() => {
                    setCitationsOpen(false);
                    onJumpToLeaf(card.leafId);
                  }}
                  className="cure-wash flex items-center justify-between gap-1.5 rounded-[var(--radius-xs)] px-2 py-1 text-left text-ink"
                >
                  <span className="min-w-0 flex-1 truncate">{card.title}</span>
                  <ArrowUpRight size={12} strokeWidth={1.65} className="shrink-0 text-[var(--accent-indigo)]" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {ocrBusy && (
        <div
          className="pointer-events-none absolute right-2 bottom-2 rounded-full bg-paper/90 px-2 py-0.5 text-[12px] text-ink-muted shadow-sm"
          style={{ zIndex: 5 }}
        >
          识别文字中…
        </div>
      )}
    </div>
  );
}

export const PdfPageCanvas = memo(PdfPageCanvasInner);

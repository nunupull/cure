import { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { rotateNormalizedRect, type Annotation, type NormalizedRect } from '@cure/core';
import { extractPdfSelectionAnchorFromPage } from '../utils/mobilePdfSelection';

const HIGHLIGHT_FILL: Record<string, string> = {
  amber: 'rgba(234, 179, 8, 0.28)',
  moss: 'rgba(16, 185, 129, 0.26)',
  lake: 'rgba(14, 165, 233, 0.26)',
  rose: 'rgba(244, 63, 94, 0.26)',
  plum: 'rgba(139, 92, 246, 0.26)',
  emerald: 'rgba(16, 185, 129, 0.26)',
  sky: 'rgba(14, 165, 233, 0.26)',
  violet: 'rgba(139, 92, 246, 0.26)',
  vermilion: 'rgba(185, 58, 44, 0.26)'
};

export interface MobilePdfSelectedQuote {
  text: string;
  page: number;
  rotation?: 0 | 90 | 180 | 270;
  rects?: NormalizedRect[];
  anchorPrefix?: string;
  anchorSuffix?: string;
  sortKey?: string;
}

export function computeAnnotationRotationDelta(
  pageRotation: number,
  annotationRotation = 0
): 0 | 90 | 180 | 270 {
  const delta = (((pageRotation - annotationRotation) % 360) + 360) % 360;
  if (delta === 90 || delta === 180 || delta === 270) return delta;
  return 0;
}

// Cap baseline DPR <= 2, escalating up to <= 3 when pinch-zoomed in for crisp academic formulas/figures.
export function clampMobilePdfDpr(rawDpr: number, zoomFactor = 1): number {
  if (!Number.isFinite(rawDpr) || rawDpr <= 0) return 1;
  if (zoomFactor > 1.08) {
    const boosted = Math.max(rawDpr, rawDpr * Math.min(1.5, zoomFactor));
    return Math.min(3, boosted);
  }
  return Math.min(2, rawDpr);
}

export function MobilePdfPageSlot({
  refCb,
  pdfDoc,
  pageNum,
  targetWidth,
  zoomFactor,
  shouldRender,
  pageAnnotations,
  flashedAnnId,
  onQuoteSelected
}: {
  refCb: (el: HTMLDivElement | null) => void;
  pdfDoc: PDFDocumentProxy;
  pageNum: number;
  targetWidth: number;
  zoomFactor: number;
  shouldRender: boolean;
  pageAnnotations: Annotation[];
  flashedAnnId: string | null;
  onQuoteSelected: (quote: MobilePdfSelectedQuote | null) => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const [pageRotation, setPageRotation] = useState<0 | 90 | 180 | 270>(0);
  const [boxSize, setBoxSize] = useState(() => ({
    width: targetWidth,
    height: Math.round(targetWidth * 1.414)
  }));

  useEffect(() => {
    setBoxSize((prev) => {
      if (prev.width === targetWidth || prev.width <= 0) return prev;
      return { width: targetWidth, height: Math.round(targetWidth * (prev.height / prev.width)) };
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

        const normRot = computeAnnotationRotationDelta(page.rotate ?? 0, 0);
        setPageRotation(normRot);

        const unscaled = page.getViewport({ scale: 1 });
        const scale = targetWidth / Math.max(1, unscaled.width);
        const viewport = page.getViewport({ scale });
        const cssW = Math.round(viewport.width);
        const cssH = Math.round(viewport.height);
        setBoxSize({ width: cssW, height: cssH });

        const canvas = canvasRef.current;
        if (canvas) {
          const dpr = clampMobilePdfDpr(
            typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
            zoomFactor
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
          if (textContent.items.some((it) => 'str' in it && String(it.str).trim().length > 0)) {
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
      } catch {}
    };
  }, [pdfDoc, pageNum, targetWidth, zoomFactor, shouldRender]);

  const checkSelection = () => {
    const pageEl = wrapRef.current;
    const anchor = pageEl ? extractPdfSelectionAnchorFromPage(pageEl, pageNum) : null;
    if (anchor && anchor.text.length >= 2) {
      onQuoteSelected({
        text: anchor.text,
        page: pageNum,
        rotation: pageRotation,
        rects: anchor.rects,
        anchorPrefix: anchor.anchorPrefix,
        anchorSuffix: anchor.anchorSuffix,
        sortKey: anchor.sortKey
      });
      return;
    }
    const raw = window.getSelection()?.toString().replace(/\s+/g, ' ').trim() ?? '';
    if (raw.length >= 2) {
      onQuoteSelected({ text: raw.slice(0, 1200), page: pageNum, rotation: pageRotation });
    }
  };

  return (
    <div
      ref={(el) => {
        wrapRef.current = el;
        refCb(el);
      }}
      data-reader-page={pageNum}
      data-reader-rotation={pageRotation}
      onMouseUp={checkSelection}
      onTouchEnd={() => window.setTimeout(checkSelection, 80)}
      style={{ width: boxSize.width, height: boxSize.height }}
      className="relative overflow-hidden rounded-[8px] bg-white shadow-sm ring-1 ring-black/10"
    >
      {shouldRender ? (
        <>
          <canvas ref={canvasRef} className="block" />
          {pageAnnotations.length > 0 && (
            <div className="pointer-events-none absolute inset-0" style={{ zIndex: 1 }}>
              {pageAnnotations.flatMap((ann) => {
                const rotDelta = computeAnnotationRotationDelta(pageRotation, ann.rotation || 0);
                return ann.rects.map((rawRect, idx) => {
                  const r = rotateNormalizedRect(rawRect, rotDelta);
                  const flashed = ann.id === flashedAnnId;
                  return (
                    <div
                      key={`${ann.id}-${idx}`}
                      style={{
                        left: `${r.x * 100}%`,
                        top: `${r.y * 100}%`,
                        width: `${r.width * 100}%`,
                        height: `${r.height * 100}%`,
                        backgroundColor: HIGHLIGHT_FILL[ann.color] ?? HIGHLIGHT_FILL.amber,
                        boxShadow: flashed ? '0 0 0 2px #b93a2c' : undefined
                      }}
                      className="absolute rounded-[2px] transition-shadow"
                    />
                  );
                });
              })}
            </div>
          )}
          <div ref={textLayerRef} className="textLayer absolute inset-0" style={{ zIndex: 2 }} />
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

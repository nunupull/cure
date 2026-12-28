import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import 'pdfjs-dist/web/pdf_viewer.css';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  unrotateNormalizedRect,
  type Annotation, type HighlightColor, type NormalizedRect, type PageRotation, type Source
} from '@cure/core';
import { desktopApi } from '../../store/api';
import { syncController } from '../../store/syncClient';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';
import { PdfOutlinePanel } from './PdfOutlinePanel';
import { PdfPageCanvas, type PdfAreaSelectPayload } from './PdfPageCanvas';
import {
  PdfLoadErrorCard,
  PdfMissingAttachmentCard,
  PdfSelectionColorPopover,
  type PdfPendingTextSelection
} from './PdfReaderStatusViews';
import { PdfReaderToolbar, type PdfPageLayout, type PdfZoomPreset } from './PdfReaderToolbar';
import { extractIntersectingOcrCaption, formatPdfAreaSnipQuote } from './pdfAreaSnip';
import {
  DEFAULT_PDF_UNROTATED_PAGE_SIZE,
  classifyPdfLoadError,
  computeVirtualizedPdfWindow,
  groupPdfAnnotationsAndExcerpts,
  openPdfDocumentFromUrl,
  schedulePdfFullTextIndex,
  type PdfMissingReason,
  type PdfUnscaledPageSize
} from './pdfBlobTransport';
import { resolvePdfPageTextSelection } from './pdfColumnSelection';
import pdfWorkerSource from 'pdfjs-dist/build/pdf.worker.min.mjs?raw';

const pdfWorkerBlobUrl = URL.createObjectURL(new Blob([pdfWorkerSource], { type: 'text/javascript' }));
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerBlobUrl;

export interface PdfReaderProps {
  source: Source; annotations: Annotation[]; activeAnnotationId: string | null;
  flashAnnotationId?: string | null; jumpToPageRequest: { page: number; annotationId?: string; nonce: number } | null;
  onPageCountResolved: (count: number) => void;
  onCreateHighlight: (payload: {
    kind: 'pdf_text' | 'pdf_area'; page: number; rotation: PageRotation;
    rects: NormalizedRect[]; quote: string; color: HighlightColor;
  }) => void;
  onSelectAnnotation: (id: string) => void; onJumpToLeaf?: (leafId: string) => void;
}

export default function PdfReader({
  source, annotations, activeAnnotationId, flashAnnotationId = null, jumpToPageRequest,
  onPageCountResolved, onCreateHighlight, onSelectAnnotation, onJumpToLeaf
}: PdfReaderProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [missingReason, setMissingReason] = useState<PdfMissingReason | null>(null);
  const [syncPullBusy, setSyncPullBusy] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [numPages, setNumPages] = useState(source.pageCount || 0);
  const [currentPage, setCurrentPage] = useState(1);
  const currentPageRef = useRef(1);
  currentPageRef.current = currentPage;
  const [scale, setScale] = useState(1.25);
  const [zoomPreset, setZoomPreset] = useState<PdfZoomPreset>('manual');
  const [pageLayout, setPageLayout] = useState<PdfPageLayout>('continuous');
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [baseUnrotatedSize, setBaseUnrotatedSize] = useState<PdfUnscaledPageSize | null>(null);
  const [unrotatedSizes, setUnrotatedSizes] = useState<Map<number, PdfUnscaledPageSize>>(() => new Map());
  const [containerBox, setContainerBox] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [rotation, setRotation] = useState<PageRotation>(0);
  const [mode, setMode] = useState<'text' | 'area'>('text');
  const [activeColor, setActiveColor] = useState<HighlightColor>('amber');
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1, 2]));
  const lastInteractionAtRef = useRef(0);
  const [pendingSelection, setPendingSelection] = useState<PdfPendingTextSelection | null>(null);

  const leaves = useVaultStore((s) => s.leaves);
  const hasSyncTarget = useSyncExternalStore(syncController.subscribe, syncController.hasActiveTarget);
  const syncState = useSyncExternalStore(syncController.subscribe, syncController.getState);

  useEffect(() => {
    if (!missingReason || !source.blobId || !syncState.lastSyncedAt) return;
    let cancelled = false;
    void desktopApi.hasLocalBlob(source.blobId).then((present) => {
      if (!cancelled && present) setReloadNonce((n) => n + 1);
    });
    return () => { cancelled = true; };
  }, [missingReason, source.blobId, syncState.lastSyncedAt]);

  useEffect(() => {
    let cancelled = false;
    let disposeTransport: (() => void) | null = null;
    let activeDoc: PDFDocumentProxy | null = null;
    setLoading(true); setError(null); setMissingReason(null); setPdfDoc(null);
    setUnrotatedSizes(new Map()); setBaseUnrotatedSize(null);

    (async () => {
      try {
        if (!source.blobId) throw new Error('该 PDF 文献缺少附件标识');
        const url = await desktopApi.resolveBlobUrl(source.blobId, 'application/pdf');
        const handle = await openPdfDocumentFromUrl({ blobId: source.blobId, url });
        disposeTransport = handle.dispose;
        const loadedDoc = await handle.task.promise;
        if (cancelled) {
          void (loadedDoc as PDFDocumentProxy & { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
          handle.dispose();
          return;
        }
        activeDoc = loadedDoc;
        const firstPage = await loadedDoc.getPage(1).catch(() => null);
        if (firstPage) {
          const vp0 = firstPage.getViewport({ scale: 1, rotation: 0 });
          const sz = { width: vp0.width, height: vp0.height };
          if (!cancelled) {
            setBaseUnrotatedSize(sz);
            setUnrotatedSizes(new Map([[1, sz]]));
          }
          try { firstPage.cleanup(); } catch {}
        }
        if (cancelled) {
          void (loadedDoc as PDFDocumentProxy & { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
          handle.dispose();
          return;
        }
        setPdfDoc(loadedDoc);
        setNumPages(loadedDoc.numPages);
        setCurrentPage(1);
        setVisiblePages(new Set([1, 2, 3].filter((n) => n <= loadedDoc.numPages)));
        if (loadedDoc.numPages !== source.pageCount) onPageCountResolved(loadedDoc.numPages);
        setLoading(false);
      } catch (err) {
        if (cancelled) return;
        const classified = classifyPdfLoadError(err);
        if (classified.isMissingBlob) { setMissingReason(classified.missingReason ?? 'missing-local'); setError(null); }
        else { setMissingReason(null); setError(classified.userMessage); }
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      if (activeDoc) {
        void activeDoc.cleanup().catch(() => {});
        void (activeDoc as PDFDocumentProxy & { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
      }
      disposeTransport?.();
    };
  }, [source.id, source.blobId, reloadNonce]);

  useEffect(() => {
    if (!pdfDoc || pdfDoc.numPages <= 0) return;
    return schedulePdfFullTextIndex(source.id, pdfDoc, desktopApi, {
      settleMs: 1500,
      isUserBusy: () => Date.now() - lastInteractionAtRef.current < 600
    });
  }, [pdfDoc, source.id]);

  const handlePageUnrotatedSizeResolved = useCallback((pageNum: number, sz: PdfUnscaledPageSize) => {
    setUnrotatedSizes((prev) => {
      const cur = prev.get(pageNum);
      if (cur && Math.abs(cur.width - sz.width) < 0.5 && Math.abs(cur.height - sz.height) < 0.5) {
        return prev;
      }
      const next = new Map(prev);
      next.set(pageNum, sz);
      return next;
    });
  }, []);

  const registerPageEl = useCallback((pageNum: number, el: HTMLDivElement | null) => {
    if (el) pageRefs.current.set(pageNum, el);
    else pageRefs.current.delete(pageNum);
  }, []);

  const basePageSize = useMemo(() => {
    const raw = unrotatedSizes.get(currentPage) ?? baseUnrotatedSize;
    if (!raw) return null;
    return rotation === 90 || rotation === 270
      ? { width: raw.height, height: raw.width }
      : raw;
  }, [unrotatedSizes, currentPage, baseUnrotatedSize, rotation]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = (): void => setContainerBox({ width: el.clientWidth, height: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [outlineOpen]);

  useEffect(() => {
    if (zoomPreset === 'manual' || !basePageSize || containerBox.width <= 64 || containerBox.height <= 64) return;
    const availW = Math.max(200, containerBox.width - 56);
    const availH = Math.max(200, containerBox.height - 56);
    const raw =
      zoomPreset === 'fit-width'
        ? availW / Math.max(1, basePageSize.width)
        : Math.min(availW / Math.max(1, basePageSize.width), availH / Math.max(1, basePageSize.height));
    const clamped = Math.max(0.5, Math.min(2.8, Math.round(raw * 100) / 100));
    setScale((cur) => (Math.abs(cur - clamped) >= 0.01 ? clamped : cur));
  }, [zoomPreset, basePageSize, containerBox.width, containerBox.height]);

  const handleSyncPullAttachment = async (): Promise<void> => {
    if (!source.blobId || syncPullBusy) return;
    if (!syncController.hasActiveTarget()) { useUiStore.getState().setSettingsOpen(true); return; }
    setSyncPullBusy(true);
    try {
      await syncController.syncNow();
      if (await desktopApi.hasLocalBlob(source.blobId)) {
        toast.success('已同步拉取 PDF 附件');
        setReloadNonce((n) => n + 1);
      } else {
        toast.error('同步已执行，但远端暂未找到该 PDF 原文件，请确认上传设备已完成同步');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '拉取 PDF 附件失败');
    } finally { setSyncPullBusy(false); }
  };

  const virtualWindow = useMemo(
    () =>
      computeVirtualizedPdfWindow({
        numPages,
        currentPage,
        pageLayout,
        radius: 12,
        unrotatedSizes,
        fallbackUnrotated: baseUnrotatedSize ?? DEFAULT_PDF_UNROTATED_PAGE_SIZE,
        scale,
        rotation,
        gapPx: 20
      }),
    [numPages, currentPage, pageLayout, unrotatedSizes, baseUnrotatedSize, scale, rotation]
  );

  const scrollToPage = useCallback((pageNum: number) => {
    lastInteractionAtRef.current = Date.now();
    const clamped = Math.max(1, Math.min(numPages || 1, pageNum));
    currentPageRef.current = clamped;
    setCurrentPage(clamped);
    setPendingSelection(null);
    setVisiblePages((prev) => {
      const next = new Set(prev);
      next.add(clamped);
      if (clamped > 1) next.add(clamped - 1);
      if (clamped < numPages) next.add(clamped + 1);
      return next;
    });
    if (pageLayout === 'single') {
      scrollRef.current?.scrollTo({ top: 0, behavior: 'auto' });
    } else {
      const mountedEl = pageRefs.current.get(clamped);
      if (mountedEl) {
        mountedEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else {
        scrollRef.current?.scrollTo({ top: virtualWindow.getPageScrollOffset(clamped, 24), behavior: 'auto' });
      }
    }
  }, [numPages, pageLayout, virtualWindow]);

  useEffect(() => {
    if (!jumpToPageRequest || !pdfDoc) return;
    scrollToPage(jumpToPageRequest.page);
  }, [jumpToPageRequest, pdfDoc, scrollToPage]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || numPages === 0 || pageLayout === 'single') return;
    const io = new IntersectionObserver(
      (entries) => {
        const topVisible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (topVisible) {
          const p = Number((topVisible.target as HTMLElement).dataset.pdfPage);
          if (p) { currentPageRef.current = p; setCurrentPage(p); }
        }
        const anchor = currentPageRef.current;
        setVisiblePages((prev) => {
          const next = new Set(prev);
          let changed = false;
          for (const entry of entries) {
            const p = Number((entry.target as HTMLElement).dataset.pdfPage);
            if (p && entry.isIntersecting && !next.has(p)) { next.add(p); changed = true; }
          }
          if (next.size > 7) {
            const sorted = [...next].sort((a, b) => Math.abs(a - anchor) - Math.abs(b - anchor));
            const trimmed = new Set(sorted.slice(0, 7));
            if (trimmed.size === prev.size && [...trimmed].every((p) => prev.has(p))) return prev;
            return trimmed;
          }
          return changed ? next : prev;
        });
      },
      { root, rootMargin: '360px 0px' }
    );
    for (const el of pageRefs.current.values()) io.observe(el);
    return () => io.disconnect();
  }, [pdfDoc, numPages, pageLayout, virtualWindow.startPage, virtualWindow.endPage]);

  const { annsByPage, excerptCardsByPage } = useMemo(
    () => groupPdfAnnotationsAndExcerpts(annotations, leaves, source.id),
    [annotations, leaves, source.id]
  );

  const handleTextMouseUp = useCallback((pageNum: number, pageEl: HTMLDivElement): void => {
    if (mode !== 'text') return;
    setPendingSelection(resolvePdfPageTextSelection(pageNum, pageEl, rotation));
  }, [mode, rotation]);

  const handleAreaSelect = useCallback((pageNum: number, payload: PdfAreaSelectPayload): void => {
    void (async () => {
      const canonical = unrotateNormalizedRect(payload.viewportRect, rotation);
      let words = payload.ocrWords;
      if (words.length === 0) {
        const cached = await desktopApi.getPdfPageOcr(source.id, pageNum).catch(() => null);
        if (cached?.ok && cached.words.length > 0) words = cached.words;
      }
      const ocrCaption = extractIntersectingOcrCaption(words, canonical);
      let quote = ocrCaption;
      if (payload.pngBytes && payload.pngBytes.byteLength > 0) {
        try {
          const meta = await desktopApi.writeBlobBytes({ filename: `pdf-snip-p${pageNum}.png`, mime: 'image/png', bytes: payload.pngBytes });
          quote = formatPdfAreaSnipQuote({ pageNum, blobId: meta.blobId, ocrCaption });
        } catch (err) { toast.error(err instanceof Error ? err.message : '保存图表截图失败'); }
      }
      onCreateHighlight({ kind: 'pdf_area', page: pageNum, rotation, rects: [canonical], quote, color: activeColor });
    })();
  }, [rotation, source.id, onCreateHighlight, activeColor]);

  const handleJumpCard = useCallback((leafId: string): void => {
    if (onJumpToLeaf) onJumpToLeaf(leafId);
    else void useVaultStore.getState().jumpToLeafLocation(leafId);
  }, [onJumpToLeaf]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.altKey || e.ctrlKey || e.metaKey || numPages <= 0) return;
    const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || (e.target as HTMLElement | null)?.isContentEditable) return;
    const hasTextSel = Boolean(window.getSelection() && !window.getSelection()!.isCollapsed);
    if (e.key === 'PageDown' || (e.key === 'ArrowRight' && !hasTextSel)) {
      e.preventDefault(); scrollToPage(currentPage + 1);
    } else if (e.key === 'PageUp' || (e.key === 'ArrowLeft' && !hasTextSel)) {
      e.preventDefault(); scrollToPage(currentPage - 1);
    } else if (e.key === 'Home') {
      e.preventDefault(); scrollToPage(1);
    } else if (e.key === 'End') {
      e.preventDefault(); scrollToPage(numPages);
    }
  };

  return (
    <div
      tabIndex={0}
      aria-label={`PDF 阅读器：${source.title}`}
      onKeyDown={handleKeyDown}
      className="relative flex h-full w-full flex-col overflow-hidden bg-sunken/70 focus-visible:outline-none"
    >
      <PdfReaderToolbar
        currentPage={currentPage}
        numPages={numPages}
        scale={scale}
        zoomPreset={zoomPreset}
        pageLayout={pageLayout}
        outlineOpen={outlineOpen}
        mode={mode}
        activeColor={activeColor}
        onToggleOutline={() => setOutlineOpen((v) => !v)}
        onGoToPage={scrollToPage}
        onSetMode={(m) => { setMode(m); if (m === 'area') setPendingSelection(null); }}
        onSetActiveColor={setActiveColor}
        onTogglePageLayout={() => setPageLayout((l) => (l === 'single' ? 'continuous' : 'single'))}
        onSelectZoomPreset={(p) => { lastInteractionAtRef.current = Date.now(); setZoomPreset((cur) => (cur === p ? 'manual' : p)); }}
        onStepScale={(delta) => {
          lastInteractionAtRef.current = Date.now();
          setZoomPreset('manual');
          setScale((s) => Math.max(0.5, Math.min(2.8, Math.round((s + delta) * 100) / 100)));
        }}
        onRotate={() => { lastInteractionAtRef.current = Date.now(); setRotation((r) => (((r + 90) % 360) as PageRotation)); }}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {outlineOpen && pdfDoc && (
          <PdfOutlinePanel
            pdfDoc={pdfDoc}
            currentPage={currentPage}
            onSelectPage={scrollToPage}
            onClose={() => setOutlineOpen(false)}
          />
        )}

        <div
          ref={scrollRef}
          className="flex-1 overflow-auto px-6 py-6"
          onScroll={(e) => {
            lastInteractionAtRef.current = Date.now();
            if (pendingSelection) setPendingSelection(null);
            if (pageLayout === 'continuous' && numPages > 25) {
              const target = virtualWindow.findPageAtScrollOffset(e.currentTarget.scrollTop + 56, 24);
              if (target < virtualWindow.startPage + 2 || target > virtualWindow.endPage - 2) {
                currentPageRef.current = target;
                setCurrentPage(target);
                setVisiblePages(new Set([target - 1, target, target + 1].filter((n) => n >= 1 && n <= numPages)));
              }
            }
          }}
        >
          {loading && (
            <div className="flex h-64 flex-col items-center justify-center gap-2 text-ink-muted">
              <Loader2 size={20} strokeWidth={1.65} className="animate-spin" />
              <span className="text-[13px]">正在加载 PDF…</span>
            </div>
          )}

          {!loading && missingReason && (
            <PdfMissingAttachmentCard
              hasSyncTarget={hasSyncTarget}
              syncPullBusy={syncPullBusy}
              onSyncPull={() => void handleSyncPullAttachment()}
              onOpenSettings={() => useUiStore.getState().setSettingsOpen(true)}
              onRetry={() => setReloadNonce((n) => n + 1)}
            />
          )}

          {!loading && error && !missingReason && (
            <PdfLoadErrorCard error={error} onRetry={() => setReloadNonce((n) => n + 1)} />
          )}

          {pdfDoc && (
            <div className="flex w-max min-w-full flex-col gap-5">
              {virtualWindow.topSpacerPx > 0 && (
                <div aria-hidden="true" style={{ height: virtualWindow.topSpacerPx }} />
              )}
              {virtualWindow.pages.map((pageNum) => (
                <PdfPageCanvas
                  key={`${source.id}-${pageNum}`}
                  refCb={registerPageEl}
                  sourceId={source.id} pdfDoc={pdfDoc} pageNum={pageNum}
                  scale={scale} rotation={rotation}
                  expectedSize={virtualWindow.pageSizesByNum.get(pageNum) ?? { width: Math.round(595 * scale), height: Math.round(842 * scale) }}
                  shouldRender={pageLayout === 'single' || visiblePages.has(pageNum)} mode={mode}
                  annotations={annsByPage.get(pageNum)}
                  activeAnnotationId={activeAnnotationId} flashAnnotationId={flashAnnotationId}
                  pageExcerptCards={excerptCardsByPage.get(pageNum)}
                  onPageUnrotatedSizeResolved={handlePageUnrotatedSizeResolved}
                  onTextMouseUp={handleTextMouseUp}
                  onAreaSelect={handleAreaSelect}
                  onSelectAnnotation={onSelectAnnotation} onJumpToLeaf={handleJumpCard}
                />
              ))}
              {virtualWindow.bottomSpacerPx > 0 && (
                <div aria-hidden="true" style={{ height: virtualWindow.bottomSpacerPx }} />
              )}
            </div>
          )}
        </div>
      </div>

      {pendingSelection && (
        <PdfSelectionColorPopover
          selection={pendingSelection}
          onPickColor={(color) => {
            onCreateHighlight({
              kind: 'pdf_text',
              page: pendingSelection.page,
              rotation,
              rects: pendingSelection.rects,
              quote: pendingSelection.quote,
              color
            });
            setActiveColor(color);
            setPendingSelection(null);
            window.getSelection()?.removeAllRanges();
          }}
        />
      )}
    </div>
  );
}

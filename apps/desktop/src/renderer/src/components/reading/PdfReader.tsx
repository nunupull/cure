import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import 'pdfjs-dist/web/pdf_viewer.css';
import { CloudDownload, Loader2, RefreshCw, Settings } from 'lucide-react';
import { toast } from 'sonner';
import {
  HIGHLIGHT_COLOR_LIST, unrotateNormalizedRect,
  type Annotation, type HighlightColor, type NormalizedRect, type PageRotation, type Source
} from '@cure/core';
import { desktopApi } from '../../store/api';
import { syncController } from '../../store/syncClient';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';
import { PdfOutlinePanel } from './PdfOutlinePanel';
import { PdfPageCanvas, type PageExcerptCardRef, type PdfAreaSelectPayload } from './PdfPageCanvas';
import { PdfReaderToolbar, type PdfPageLayout, type PdfZoomPreset } from './PdfReaderToolbar';
import { extractIntersectingOcrCaption, formatPdfAreaSnipQuote } from './pdfAreaSnip';
import {
  classifyPdfLoadError, openPdfDocumentFromUrl, schedulePdfFullTextIndex, type PdfMissingReason
} from './pdfBlobTransport';
import { extractPdfSelectionFromDom } from './pdfColumnSelection';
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
  const [basePageSize, setBasePageSize] = useState<{ width: number; height: number } | null>(null);
  const [containerBox, setContainerBox] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [rotation, setRotation] = useState<PageRotation>(0);
  const [mode, setMode] = useState<'text' | 'area'>('text');
  const [activeColor, setActiveColor] = useState<HighlightColor>('amber');
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1, 2]));
  const [pendingSelection, setPendingSelection] = useState<{
    page: number; quote: string; rects: NormalizedRect[]; x: number; y: number;
  } | null>(null);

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
    setLoading(true); setError(null); setMissingReason(null); setPdfDoc(null);

    (async () => {
      try {
        if (!source.blobId) throw new Error('该 PDF 文献缺少附件标识');
        const url = await desktopApi.resolveBlobUrl(source.blobId, 'application/pdf');
        const handle = await openPdfDocumentFromUrl({ blobId: source.blobId, url });
        disposeTransport = handle.dispose;
        const loadedDoc = await handle.task.promise;
        if (cancelled) { handle.dispose(); return; }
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

    return () => { cancelled = true; disposeTransport?.(); };
  }, [source.id, source.blobId, reloadNonce]);

  useEffect(() => {
    if (!pdfDoc || pdfDoc.numPages <= 0) return;
    return schedulePdfFullTextIndex(source.id, pdfDoc, desktopApi);
  }, [pdfDoc, source.id]);

  useEffect(() => {
    if (!pdfDoc || pdfDoc.numPages <= 0) { setBasePageSize(null); return; }
    let cancelled = false;
    const target = Math.max(1, Math.min(pdfDoc.numPages, currentPage));
    void pdfDoc.getPage(target).then((page) => {
      if (cancelled) return;
      const vp = page.getViewport({ scale: 1, rotation });
      setBasePageSize({ width: vp.width, height: vp.height });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [pdfDoc, currentPage, rotation]);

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

  const scrollToPage = useCallback((pageNum: number) => {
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
      pageRefs.current.get(clamped)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [numPages, pageLayout]);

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
  }, [pdfDoc, numPages, pageLayout]);

  const annsByPage = useMemo(() => {
    const m = new Map<number, Annotation[]>();
    for (const a of annotations) {
      const arr = m.get(a.page) ?? [];
      arr.push(a);
      m.set(a.page, arr);
    }
    return m;
  }, [annotations]);

  const excerptCardsByPage = useMemo(() => {
    const byPage = new Map<number, PageExcerptCardRef[]>();
    const seenByPage = new Map<number, Set<string>>();
    const pushCard = (page: number, leafId: string): void => {
      if (page <= 0) return;
      const leaf = leaves.get(leafId);
      if (!leaf || leaf.deletedAtHlc !== null) return;
      let seen = seenByPage.get(page);
      if (!seen) { seen = new Set(); seenByPage.set(page, seen); }
      if (seen.has(leafId)) return;
      seen.add(leafId);
      const arr = byPage.get(page) ?? [];
      arr.push({ leafId: leaf.id, title: leaf.title || '未命名卡片' });
      byPage.set(page, arr);
    };
    for (const ann of annotations) if (ann.leafId && ann.page > 0) pushCard(ann.page, ann.leafId);
    for (const leaf of leaves.values()) {
      if (leaf.deletedAtHlc === null && leaf.sourceId === source.id && typeof leaf.sourcePage === 'number') {
        pushCard(leaf.sourcePage, leaf.id);
      }
    }
    return byPage;
  }, [annotations, leaves, source.id]);

  const handleTextMouseUp = (pageNum: number, pageEl: HTMLDivElement): void => {
    if (mode !== 'text') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) { setPendingSelection(null); return; }
    const range = sel.getRangeAt(0);
    if (!pageEl.contains(range.commonAncestorContainer)) return;
    const pRect = pageEl.getBoundingClientRect();
    if (pRect.width <= 0 || pRect.height <= 0) return;

    const smart = extractPdfSelectionFromDom(range, pageEl);
    const quote = smart?.quote ?? sel.toString().replace(/\s+/g, ' ').trim();
    if (!quote) { setPendingSelection(null); return; }

    let canonicalRects: NormalizedRect[];
    let firstClientLeft: number, firstClientWidth: number, firstClientTop: number;

    if (smart && smart.spanRects.length > 0) {
      canonicalRects = smart.spanRects.map((b) =>
        unrotateNormalizedRect(
          { x: b.left / pRect.width, y: b.top / pRect.height, width: b.width / pRect.width, height: b.height / pRect.height },
          rotation
        )
      );
      const f = smart.spanRects[0]!;
      firstClientLeft = pRect.left + f.left; firstClientWidth = f.width; firstClientTop = pRect.top + f.top;
    } else {
      const rawRects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
      if (rawRects.length === 0) return;
      canonicalRects = rawRects.map((r) =>
        unrotateNormalizedRect(
          { x: (r.left - pRect.left) / pRect.width, y: (r.top - pRect.top) / pRect.height, width: r.width / pRect.width, height: r.height / pRect.height },
          rotation
        )
      );
      const f = rawRects[0]!;
      firstClientLeft = f.left; firstClientWidth = f.width; firstClientTop = f.top;
    }

    setPendingSelection({
      page: pageNum, quote, rects: canonicalRects,
      x: Math.max(120, Math.min(window.innerWidth - 120, firstClientLeft + firstClientWidth / 2)),
      y: Math.max(60, firstClientTop - 42)
    });
  };

  const handleAreaSelect = async (pageNum: number, payload: PdfAreaSelectPayload): Promise<void> => {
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
  };

  const handleJumpCard = (leafId: string): void => {
    if (onJumpToLeaf) onJumpToLeaf(leafId);
    else void useVaultStore.getState().jumpToLeafLocation(leafId);
  };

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

  const renderedPages = pageLayout === 'single' ? [currentPage] : Array.from({ length: numPages }, (_, i) => i + 1);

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
        onSelectZoomPreset={(p) => setZoomPreset((cur) => (cur === p ? 'manual' : p))}
        onStepScale={(delta) => {
          setZoomPreset('manual');
          setScale((s) => Math.max(0.5, Math.min(2.8, Math.round((s + delta) * 100) / 100)));
        }}
        onRotate={() => setRotation((r) => (((r + 90) % 360) as PageRotation))}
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

        <div ref={scrollRef} className="flex-1 overflow-auto px-6 py-6" onScroll={() => { if (pendingSelection) setPendingSelection(null); }}>
          {loading && (
            <div className="flex h-64 flex-col items-center justify-center gap-2 text-ink-muted">
              <Loader2 size={20} strokeWidth={1.65} className="animate-spin" />
              <span className="text-[13px]">正在加载 PDF…</span>
            </div>
          )}

          {!loading && missingReason && (
            <div
              data-testid="pdf-missing-blob-prompt"
              className="mx-auto mt-14 max-w-md rounded-[var(--radius-lg)] border border-[var(--hairline-strong)] bg-paper p-6 text-center shadow-sm"
            >
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-[var(--accent-seal-soft)] text-[var(--accent-seal)]">
                <CloudDownload size={20} strokeWidth={1.65} />
              </div>
              <h3 className="mt-3 text-[15px] font-semibold text-ink">该 PDF 附件尚未下载到本机，点击立即同步拉取附件</h3>
              <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">
                {hasSyncTarget
                  ? '文献标题与笔记批注已同步到本机，点击下方按钮即可立即从同步端拉取对应的 PDF 原文件。'
                  : '本机附件目录中尚未存有此 PDF 原文件。若该文献来自其他设备，请先连接同步服务或 WebDAV 网盘拉取附件。'}
              </p>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                {hasSyncTarget ? (
                  <button
                    type="button" disabled={syncPullBusy} onClick={() => void handleSyncPullAttachment()}
                    className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-4 py-2 text-[13px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
                  >
                    {syncPullBusy ? <Loader2 size={14} strokeWidth={1.65} className="animate-spin" /> : <CloudDownload size={14} strokeWidth={1.65} />}
                    {syncPullBusy ? '正在同步拉取附件…' : '立即同步拉取附件'}
                  </button>
                ) : (
                  <button
                    type="button" onClick={() => useUiStore.getState().setSettingsOpen(true)}
                    className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-4 py-2 text-[13px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)]"
                  >
                    <Settings size={14} strokeWidth={1.65} />打开同步设置
                  </button>
                )}
                <button
                  type="button" disabled={syncPullBusy} onClick={() => setReloadNonce((n) => n + 1)}
                  className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline-strong)] bg-paper px-3.5 py-2 text-[13px] font-medium text-ink disabled:opacity-50"
                >
                  <RefreshCw size={13.5} strokeWidth={1.65} />重试加载
                </button>
              </div>
            </div>
          )}

          {!loading && error && !missingReason && (
            <div className="mx-auto mt-12 max-w-md rounded-[var(--radius-md)] border border-[var(--hairline)] bg-paper p-6 text-center text-[13px]">
              <p className="font-medium text-[var(--sem-danger)]">{error}</p>
              <button
                type="button" onClick={() => setReloadNonce((n) => n + 1)}
                className="cure-wash mt-4 inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline-strong)] bg-paper px-3.5 py-1.5 text-[12.5px] font-medium text-ink"
              >
                <RefreshCw size={13} strokeWidth={1.65} />重试加载
              </button>
            </div>
          )}

          {pdfDoc && (
            <div className="flex w-max min-w-full flex-col gap-5">
              {renderedPages.map((pageNum) => (
                <PdfPageCanvas
                  key={`${source.id}-${pageNum}`}
                  refCb={(el) => { if (el) pageRefs.current.set(pageNum, el); else pageRefs.current.delete(pageNum); }}
                  sourceId={source.id} pdfDoc={pdfDoc} pageNum={pageNum}
                  scale={scale} rotation={rotation}
                  shouldRender={pageLayout === 'single' || visiblePages.has(pageNum)} mode={mode}
                  annotations={annsByPage.get(pageNum) ?? []}
                  activeAnnotationId={activeAnnotationId} flashAnnotationId={flashAnnotationId}
                  pageExcerptCards={excerptCardsByPage.get(pageNum)}
                  onTextMouseUp={handleTextMouseUp}
                  onAreaSelect={(payload) => void handleAreaSelect(pageNum, payload)}
                  onSelectAnnotation={onSelectAnnotation} onJumpToLeaf={handleJumpCard}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {pendingSelection && (
        <div
          className="cure-elevated cure-pop-in fixed flex -translate-x-1/2 items-center gap-1.5 rounded-full px-2.5 py-1.5"
          style={{ left: pendingSelection.x, top: pendingSelection.y, zIndex: 'var(--z-popover)' }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {HIGHLIGHT_COLOR_LIST.map((c) => (
            <button
              key={c.id} type="button" aria-label={`以${c.label}高亮`}
              onClick={() => {
                onCreateHighlight({
                  kind: 'pdf_text', page: pendingSelection.page, rotation,
                  rects: pendingSelection.rects, quote: pendingSelection.quote, color: c.id
                });
                setActiveColor(c.id); setPendingSelection(null); window.getSelection()?.removeAllRanges();
              }}
              className="h-5 w-5 rounded-full transition-transform hover:scale-110"
              style={{ backgroundColor: `var(${c.cssVar})`, boxShadow: 'inset 0 0 0 1px var(--hairline-strong)' }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

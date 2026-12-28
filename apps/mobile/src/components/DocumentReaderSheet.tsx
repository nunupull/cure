import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { Loader2 } from 'lucide-react';
import {
  buildBibSummaryMarkdown,
  extractSourceBibMeta,
  parseLeafAssetData,
  type Annotation,
  type HighlightColor
} from '@cure/core';
import { useMobileStore } from '../store/mobileStore';
import { mobileFetch, resolveLanEndpointUrl } from '../utils/mobileHttp';
import { extractPdfSelectionAnchorFromPage } from '../utils/mobilePdfSelection';
import { haptic } from '../utils/haptic';
import { registerMobileNestedBackHandler } from '../utils/useAndroidBackButton';
import { renderMobileMarkdownHtml } from './MarkdownBody';
import {
  MobileDocumentFallbackBody,
  MobileDocumentReaderHeader,
  type MobileReaderPreviewData
} from './MobileDocumentFallbackBody';
import { MobilePdfAnnotationsDrawer } from './MobilePdfAnnotationsDrawer';
import type { MobilePdfSelectedQuote } from './MobilePdfPageSlot';
import { MobileReaderSelectionBar } from './MobileReaderSelectionBar';

const LazyMobilePdfViewer = lazy(() => import('./MobilePdfViewer'));

export function DocumentReaderSheet({ inlineSplit = false }: { inlineSplit?: boolean } = {}) {
  const readingLeafId = useMobileStore((s) => s.readingLeafId);
  const readingSourceTarget = useMobileStore((s) => s.readingSourceTarget);
  const closeDocumentReader = useMobileStore((s) => s.closeDocumentReader);
  const leaves = useMobileStore((s) => s.leaves);
  const placements = useMobileStore((s) => s.placements);
  const sources = useMobileStore((s) => s.sources);
  const annotations = useMobileStore((s) => s.annotations);
  const connectionMode = useMobileStore((s) => s.connectionMode);
  const token = useMobileStore((s) => s.token);
  const lanServerUrl = useMobileStore((s) => s.lanServerUrl);
  const resolveBlobUrl = useMobileStore((s) => s.resolveBlobUrl);
  const ensureBlobCachedOffline = useMobileStore((s) => s.ensureBlobCachedOffline);
  const captureCard = useMobileStore((s) => s.captureCard);
  const createPdfAnnotation = useMobileStore((s) => s.createPdfAnnotation);
  const updatePdfAnnotation = useMobileStore((s) => s.updatePdfAnnotation);
  const deletePdfAnnotation = useMobileStore((s) => s.deletePdfAnnotation);

  const directSource = readingSourceTarget ? sources.find((s) => s.id === readingSourceTarget.sourceId) ?? null : null;
  const leaf = readingLeafId
    ? leaves.find((l) => l.id === readingLeafId) ?? null
    : directSource ? leaves.find((l) => l.sourceId === directSource.id && !l.deletedAtHlc) ?? null : null;
  const isOpen = Boolean(leaf || directSource);
  const placement = leaf ? placements.find((p) => p.leafId === leaf.id) ?? null : null;
  const asset = leaf?.kind === 'asset' ? parseLeafAssetData(leaf.widgetData) : null;
  const linkedSource = directSource ?? (leaf?.sourceId ? sources.find((s) => s.id === leaf.sourceId) ?? null : null);
  const initialReaderPage = readingSourceTarget?.page ?? leaf?.sourcePage ?? 1;

  const targetBlobId = asset?.blobId ?? linkedSource?.blobId ?? null;
  const docTitle = linkedSource?.title || leaf?.title || asset?.filename || '文档阅读';
  const isPdfDoc = Boolean(
    asset?.assetType === 'pdf' ||
      linkedSource?.kind === 'pdf' ||
      asset?.mime === 'application/pdf' ||
      /\.pdf$/i.test(asset?.filename ?? linkedSource?.title ?? '')
  );

  const [loading, setLoading] = useState(false);
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [pdfFetchError, setPdfFetchError] = useState<string | null>(null);
  const [preview, setPreview] = useState<MobileReaderPreviewData | null>(null);
  const [selectedQuote, setSelectedQuote] = useState<MobilePdfSelectedQuote | null>(null);
  const [highlightColor, setHighlightColor] = useState<HighlightColor>('amber');
  const [noteInput, setNoteInput] = useState('');
  const [extracting, setExtracting] = useState(false);
  const [annotationsOpen, setAnnotationsOpen] = useState(false);
  const [jumpRequest, setJumpRequest] = useState<{
    page: number;
    annotationId?: string;
    nonce: number;
  } | null>(null);

  const activeSourceId = preview?.sourceId ?? linkedSource?.id ?? leaf?.sourceId ?? null;
  const docAnnotations = useMemo(
    () =>
      activeSourceId
        ? annotations.filter((a) => a.sourceId === activeSourceId && !a.deletedAtHlc)
        : [],
    [annotations, activeSourceId]
  );

  useEffect(() => {
    if (!annotationsOpen) return;
    return registerMobileNestedBackHandler(() => {
      setAnnotationsOpen(false);
      return true;
    });
  }, [annotationsOpen]);

  const loadDocument = useCallback(async () => {
    if (!leaf && !linkedSource) return;
    setLoading(true);
    setPdfFetchError(null);
    try {
      if (isPdfDoc && targetBlobId) {
        try {
          const cached = await ensureBlobCachedOffline(targetBlobId, {
            mime: 'application/pdf',
            filename: asset?.filename || `${docTitle}.pdf`
          });
          if (cached && cached.bytes.byteLength > 0) {
            setPdfBytes(cached.bytes);
            setPreview({
              title: docTitle,
              formatLabel: 'PDF',
              sourceId: linkedSource?.id ?? null,
              blobId: targetBlobId,
              url: asset?.url ?? linkedSource?.url ?? null,
              pages: []
            });
            return;
          }
          setPdfFetchError('该 PDF 附件尚未离线缓存到手机，连接同步服务或电脑局域网后可拉取保存');
        } catch (err) {
          setPdfFetchError(
            err instanceof Error ? err.message : 'PDF 附件拉取或 SHA-256 校验未完成'
          );
        }
      }

      if (linkedSource) {
        const cleanHtml = (linkedSource.contentHtml || '')
          .replace(/<!--\s*cure-bib:[\s\S]*?-->/g, '')
          .trim();
        const fullMd = (linkedSource.contentMd || '').trim();
        if (fullMd || cleanHtml || (linkedSource.contentHtml || '').includes('cure-bib:')) {
          const bibSummaryHtml =
            !fullMd && !cleanHtml
              ? renderMobileMarkdownHtml(buildBibSummaryMarkdown(extractSourceBibMeta(linkedSource)))
              : '';
          setPreview({
            title: docTitle,
            formatLabel: asset?.formatLabel || linkedSource.kind.toUpperCase(),
            sourceId: linkedSource.id,
            blobId: targetBlobId,
            url: asset?.url ?? linkedSource.url ?? null,
            pages: [],
            html: fullMd ? renderMobileMarkdownHtml(fullMd) : cleanHtml || bibSummaryHtml
          });
          return;
        }
      }

      if (connectionMode === 'lan' && leaf) {
        const previewUrl = resolveLanEndpointUrl(
          lanServerUrl,
          `/api/mobile/preview?leafId=${encodeURIComponent(leaf.id)}`
        );
        const res = await mobileFetch(previewUrl, {
          headers: token ? { Authorization: `Bearer ${token}` } : {}
        });
        if (res.ok) {
          const data = (await res.json()) as MobileReaderPreviewData;
          setPreview(data);
          return;
        }
      }

      const fallbackText = linkedSource?.excerpt || leaf?.plainText || '';
      setPreview({
        title: docTitle,
        formatLabel: asset?.formatLabel || linkedSource?.kind?.toUpperCase() || '文档',
        sourceId: linkedSource?.id ?? null,
        blobId: targetBlobId,
        url: asset?.url ?? linkedSource?.url ?? null,
        pages: fallbackText ? [{ page: initialReaderPage, text: fallbackText }] : []
      });
    } finally {
      setLoading(false);
    }
  }, [leaf?.id, linkedSource?.id, isPdfDoc, targetBlobId, docTitle, initialReaderPage, connectionMode, lanServerUrl, token, ensureBlobCachedOffline]);

  useEffect(() => {
    if (!isOpen) {
      setPdfBytes(null); setPdfFetchError(null); setPreview(null);
      setSelectedQuote(null); setNoteInput(''); setAnnotationsOpen(false); setJumpRequest(null);
      return;
    }
    void loadDocument();
  }, [isOpen, leaf?.id, linkedSource?.id, loadDocument]);

  useEffect(() => {
    if (!readingSourceTarget?.page || !pdfBytes) return;
    setJumpRequest({ page: Math.max(1, readingSourceTarget.page), nonce: Date.now() });
  }, [readingSourceTarget?.sourceId, readingSourceTarget?.page, pdfBytes]);

  useEffect(() => {
    if (!isOpen) return;
    const onSel = () => {
      const sel = window.getSelection();
      const text = sel?.toString().replace(/\s+/g, ' ').trim() ?? '';
      if (text.length < 2) {
        setSelectedQuote(null);
        return;
      }
      const anchorEl =
        sel?.anchorNode instanceof HTMLElement
          ? sel.anchorNode
          : sel?.anchorNode?.parentElement ?? null;
      const pageEl = anchorEl?.closest<HTMLElement>('[data-reader-page]');
      if (!pageEl) return;
      const page = Number(pageEl.dataset.readerPage ?? 1) || 1;
      const rot = Number(pageEl.dataset.readerRotation ?? 0);
      const rotation = rot === 90 || rot === 180 || rot === 270 ? rot : 0;
      const anchor = extractPdfSelectionAnchorFromPage(pageEl, page);
      setSelectedQuote({
        text: (anchor?.text ?? text).slice(0, 1200),
        page,
        rotation,
        rects: anchor?.rects,
        anchorPrefix: anchor?.anchorPrefix,
        anchorSuffix: anchor?.anchorSuffix,
        sortKey: anchor?.sortKey
      });
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, [isOpen]);

  const submitHighlightAnnotation = async () => {
    if (!selectedQuote || !activeSourceId || extracting) return;
    setExtracting(true);
    haptic(10);
    try {
      await createPdfAnnotation({
        sourceId: activeSourceId,
        page: selectedQuote.page,
        rotation: selectedQuote.rotation,
        rects: selectedQuote.rects ?? [],
        quote: selectedQuote.text,
        note: noteInput.trim(),
        color: highlightColor,
        anchorPrefix: selectedQuote.anchorPrefix,
        anchorSuffix: selectedQuote.anchorSuffix,
        sortKey: selectedQuote.sortKey
      });
      window.getSelection()?.removeAllRanges();
      setSelectedQuote(null);
      setNoteInput('');
    } finally {
      setExtracting(false);
    }
  };

  const submitExcerpt = async (role: 'body' | 'aside', pageOverride?: number) => {
    if (extracting) return;
    const activeTitle = preview?.title || docTitle;
    const page = pageOverride ?? selectedQuote?.page ?? initialReaderPage;
    const quoteText = selectedQuote?.text?.trim();
    const extraNote = noteInput.trim();
    const contentMd = quoteText
      ? `> ${quoteText}${extraNote ? `\n\n${extraNote}` : ''}\n\n— 摘自《${activeTitle}》 第 ${page} 页`
      : `## 《${activeTitle}》 第 ${page} 页摘录\n\n在此补充本页批注与要点。`;

    setExtracting(true);
    haptic(12);
    try {
      await captureCard({
        contentMd,
        flowRole: role,
        attachToPlacementId: role === 'aside' ? (placement?.id ?? null) : null,
        sourceId: activeSourceId,
        sourcePage: page
      });
      window.getSelection()?.removeAllRanges();
      setSelectedQuote(null);
      setNoteInput('');
    } finally {
      setExtracting(false);
    }
  };

  const excerptSyncedAnnotation = async (ann: Annotation) => {
    const activeTitle = preview?.title || docTitle;
    const page = ann.page || 1;
    const parts: string[] = [];
    if (ann.quote.trim()) {
      parts.push(ann.quote.includes('cure-blob://vault/') ? ann.quote.trim() : `> ${ann.quote.trim()}`);
    }
    if (ann.note.trim()) parts.push(ann.note.trim());
    parts.push(`— 摘自《${activeTitle}》 第 ${page} 页`);
    haptic(12);
    await captureCard({ contentMd: parts.join('\n\n'), flowRole: 'body', sourceId: activeSourceId, sourcePage: page });
    setAnnotationsOpen(false);
  };

  const openFileUrl =
    !pdfBytes && preview?.blobId && (connectionMode === 'lan' || connectionMode === 'cloud')
      ? resolveBlobUrl(preview.blobId)
      : preview?.url ?? null;

  if (!isOpen) return null;

  const readerBody = (
    <div
      role={inlineSplit ? 'region' : 'dialog'}
      aria-modal={inlineSplit ? undefined : 'true'}
      aria-label={preview?.title || docTitle}
      style={{ backgroundColor: 'var(--surface-paper)' }}
      className={
        inlineSplit
          ? 'flex h-full w-full flex-col overflow-hidden'
          : 'cure-safe-top cure-safe-bottom fixed inset-0 z-50 flex flex-col'
      }
    >
      <MobileDocumentReaderHeader
        title={preview?.title || docTitle}
        formatLabel={preview?.formatLabel || '文档'}
        isPdfDoc={isPdfDoc}
        hasOfflinePdf={Boolean(pdfBytes)}
        showAnnotationsButton={Boolean(
          docAnnotations.length > 0 || (isPdfDoc && activeSourceId)
        )}
        annotationCount={docAnnotations.length}
        openFileUrl={openFileUrl}
        onOpenAnnotations={() => setAnnotationsOpen(true)}
        onClose={closeDocumentReader}
      />

      {pdfBytes ? (
        <div className="min-h-0 flex-1">
          <Suspense
            fallback={
              <div className="flex h-56 flex-col items-center justify-center gap-2 text-ink-muted">
                <Loader2 size={20} className="animate-spin" />
                <span className="text-[13.5px]">正在启动离线 PDF 引擎…</span>
              </div>
            }
          >
            <LazyMobilePdfViewer
              pdfBytes={pdfBytes}
              title={preview?.title || docTitle}
              initialPage={initialReaderPage}
              offlineCached
              annotations={docAnnotations}
              jumpRequest={jumpRequest}
              onQuoteSelected={setSelectedQuote}
              onQuickExcerptPage={(pg) => void submitExcerpt('body', pg)}
            />
          </Suspense>
        </div>
      ) : (
        <MobileDocumentFallbackBody
          loading={loading}
          pdfFetchError={pdfFetchError}
          preview={preview}
          openFileUrl={openFileUrl}
          onRetryDownload={() => void loadDocument()}
        />
      )}

      <MobileReaderSelectionBar
        selectedQuote={selectedQuote}
        canHighlightPdf={Boolean(isPdfDoc && activeSourceId)}
        highlightColor={highlightColor}
        noteInput={noteInput}
        extracting={extracting}
        onChangeColor={setHighlightColor}
        onChangeNote={setNoteInput}
        onSubmitHighlight={() => void submitHighlightAnnotation()}
        onSubmitExcerpt={(role) => void submitExcerpt(role)}
      />

      <MobilePdfAnnotationsDrawer
        open={annotationsOpen}
        annotations={docAnnotations}
        onClose={() => setAnnotationsOpen(false)}
        onJumpToAnnotation={(ann) => {
          setAnnotationsOpen(false);
          setJumpRequest({
            page: Math.max(1, ann.page || 1),
            annotationId: ann.id,
            nonce: Date.now()
          });
        }}
        onExcerptAnnotation={(ann) => void excerptSyncedAnnotation(ann)}
        onUpdateAnnotation={(id, patch) => void updatePdfAnnotation(id, patch)}
        onDeleteAnnotation={(id) => void deletePdfAnnotation(id)}
      />
    </div>
  );

  if (inlineSplit) return readerBody;

  return (
    <motion.div
      initial={{ y: '100%' }}
      animate={{ y: 0 }}
      exit={{ y: '100%' }}
      transition={{ type: 'spring', stiffness: 360, damping: 34 }}
      className="fixed inset-0 z-50"
    >
      {readerBody}
    </motion.div>
  );
}

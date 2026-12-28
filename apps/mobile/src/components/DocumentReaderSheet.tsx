import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import DOMPurify from 'dompurify';
import {
  BookmarkPlus,
  BookOpen,
  CheckCircle2,
  Download,
  ExternalLink,
  Highlighter,
  Loader2,
  MessageSquarePlus,
  X
} from 'lucide-react';
import {
  buildBibSummaryMarkdown,
  extractSourceBibMeta,
  parseLeafAssetData,
  type Annotation
} from '@cure/core';
import { useMobileStore } from '../store/mobileStore';
import { mobileFetch, resolveLanEndpointUrl } from '../utils/mobileHttp';
import { extractSmartPdfQuoteFromPage } from '../utils/mobilePdfSelection';
import { haptic } from '../utils/haptic';
import { renderMobileMarkdownHtml } from './MarkdownBody';
import { MobilePdfAnnotationsDrawer } from './MobilePdfAnnotationsDrawer';

const LazyMobilePdfViewer = lazy(() => import('./MobilePdfViewer'));

interface PreviewPage {
  page: number;
  text: string;
}

interface PreviewData {
  title: string;
  formatLabel: string;
  sourceId: string | null;
  blobId: string | null;
  url: string | null;
  pages: PreviewPage[];
  html?: string;
}

export function DocumentReaderSheet() {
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
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [selectedQuote, setSelectedQuote] = useState<{ text: string; page: number } | null>(null);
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

  const loadDocument = useCallback(async () => {
    if (!leaf && !linkedSource) return;
    setLoading(true);
    setPdfFetchError(null);
    try {
      // 1. Offline-first PDF binary cache (IndexedDB SHA-256 verified -> renders 100% offline!)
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

      // 2. Full offline Source body (`contentMd` / `contentHtml` / `<!--cure-bib:...-->` literature summary)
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

      // 3. Non-PDF or uncached fallback: LAN preview endpoint
      if (connectionMode === 'lan' && leaf) {
        const previewUrl = resolveLanEndpointUrl(
          lanServerUrl,
          `/api/mobile/preview?leafId=${encodeURIComponent(leaf.id)}`
        );
        const res = await mobileFetch(previewUrl, {
          headers: token ? { Authorization: `Bearer ${token}` } : {}
        });
        if (res.ok) {
          const data = (await res.json()) as PreviewData;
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
      setSelectedQuote(null); setAnnotationsOpen(false); setJumpRequest(null);
      return;
    }
    void loadDocument();
  }, [isOpen, leaf?.id, linkedSource?.id, loadDocument]);

  useEffect(() => {
    if (!readingSourceTarget?.page || !pdfBytes) return;
    setJumpRequest({ page: Math.max(1, readingSourceTarget.page), nonce: Date.now() });
  }, [readingSourceTarget?.sourceId, readingSourceTarget?.page, pdfBytes]);

  // Detect highlighted sentence inside the mobile reader for 1-tap whiteboard excerpt / marginalia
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
      const smart = extractSmartPdfQuoteFromPage(pageEl);
      setSelectedQuote({ text: (smart ?? text).slice(0, 1200), page });
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, [isOpen]);

  const submitExcerpt = async (role: 'body' | 'aside', pageOverride?: number) => {
    if (extracting) return;
    const activeTitle = preview?.title || docTitle;
    const page = pageOverride ?? selectedQuote?.page ?? initialReaderPage;
    const quoteText = selectedQuote?.text?.trim();
    const contentMd = quoteText
      ? `> ${quoteText}\n\n— 摘自《${activeTitle}》 第 ${page} 页`
      : `## 《${activeTitle}》 第 ${page} 页摘录\n\n在此补充本页批注与要点。`;

    setExtracting(true);
    haptic(12);
    try {
      await captureCard({
        contentMd,
        flowRole: role,
        attachToPlacementId: role === 'aside' ? (placement?.id ?? null) : null,
        sourceId: preview?.sourceId ?? linkedSource?.id ?? null,
        sourcePage: page
      });
      window.getSelection()?.removeAllRanges();
      setSelectedQuote(null);
    } finally {
      setExtracting(false);
    }
  };

  const excerptSyncedAnnotation = async (ann: Annotation) => {
    const activeTitle = preview?.title || docTitle;
    const page = ann.page || 1;
    const parts: string[] = [];
    if (ann.quote.trim()) {
      parts.push(
        ann.quote.includes('cure-blob://vault/')
          ? ann.quote.trim()
          : `> ${ann.quote.trim()}`
      );
    }
    if (ann.note.trim()) parts.push(ann.note.trim());
    parts.push(`— 摘自《${activeTitle}》 第 ${page} 页`);
    haptic(12);
    await captureCard({
      contentMd: parts.join('\n\n'),
      flowRole: 'body',
      sourceId: activeSourceId,
      sourcePage: page
    });
    setAnnotationsOpen(false);
  };

  const openFileUrl =
    !pdfBytes && preview?.blobId && (connectionMode === 'lan' || connectionMode === 'cloud')
      ? resolveBlobUrl(preview.blobId)
      : preview?.url ?? null;

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ type: 'spring', stiffness: 360, damping: 34 }}
          style={{ backgroundColor: 'var(--surface-paper)' }}
          className="cure-safe-top cure-safe-bottom fixed inset-0 z-50 flex flex-col"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2.5 pr-2">
              <BookOpen size={17} className="shrink-0" style={{ color: 'var(--accent-indigo)' }} />
              <div className="min-w-0">
                <div className="truncate text-[14.5px] font-semibold text-ink">
                  {preview?.title || docTitle}
                </div>
                <div className="flex items-center gap-1.5 text-[12px] text-ink-muted">
                  <span>{isPdfDoc ? 'PDF 文献' : preview?.formatLabel || '文档'}</span>
                  {pdfBytes && (
                    <span
                      className="inline-flex items-center gap-1 font-medium"
                      style={{ color: 'var(--sem-success)' }}
                    >
                      <CheckCircle2 size={11.5} />
                      已离线缓存
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {docAnnotations.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    haptic(8);
                    setAnnotationsOpen(true);
                  }}
                  className="inline-flex h-11 items-center gap-1 rounded-[12px] bg-[var(--accent-seal-soft)] px-3 text-[12.5px] font-semibold text-[var(--accent-seal)] active:scale-95"
                >
                  <Highlighter size={14} />
                  <span className="cure-tabular">批注 {docAnnotations.length}</span>
                </button>
              )}
              {openFileUrl && (
                <a
                  href={openFileUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-11 items-center gap-1 rounded-[12px] bg-sunken px-3 text-[12.5px] font-medium text-ink-secondary"
                >
                  <ExternalLink size={13.5} />
                  原文件
                </a>
              )}
              <button
                type="button"
                aria-label="关闭阅读器"
                onClick={closeDocumentReader}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-sunken text-ink-muted active:bg-paper"
              >
                <X size={17} />
              </button>
            </div>
          </div>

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
            <div className="cure-no-scrollbar flex-1 overflow-y-auto px-5 py-5 select-text">
              {loading ? (
                <div className="space-y-3 py-4">
                  <div className="h-4 w-3/4 animate-pulse rounded bg-sunken" />
                  <div className="h-4 w-full animate-pulse rounded bg-sunken" />
                  <div className="h-4 w-5/6 animate-pulse rounded bg-sunken" />
                </div>
              ) : (
                <>
                  {pdfFetchError && (
                    <div className="mb-5 rounded-[16px] border border-[var(--hairline-strong)] bg-sunken/75 p-4">
                      <div className="text-[13.5px] font-medium text-ink">{pdfFetchError}</div>
                      <button
                        type="button"
                        onClick={() => void loadDocument()}
                        className="mt-3 inline-flex min-h-[44px] items-center gap-1.5 rounded-[12px] bg-[var(--accent-seal)] px-4 text-[13px] font-semibold text-[var(--ink-on-seal)] active:scale-95"
                      >
                        <Download size={14.5} />
                        立即拉取并离线缓存
                      </button>
                    </div>
                  )}

                  {preview?.html ? (
                    <article
                      data-reader-page="1"
                      className="cure-mobile-prose"
                      dangerouslySetInnerHTML={{
                        __html: DOMPurify.sanitize(preview.html)
                      }}
                    />
                  ) : preview && preview.pages.length > 0 ? (
                    <div className="space-y-6">
                      {preview.pages.map((pg) => (
                        <section key={pg.page} data-reader-page={pg.page} className="space-y-2">
                          {preview.pages.length > 1 && (
                            <div className="flex items-center gap-2 text-[12px] font-medium text-ink-faint">
                              <span>第 {pg.page} 页</span>
                              <span className="h-px flex-1 bg-[var(--hairline)]" />
                            </div>
                          )}
                          <div className="cure-mobile-prose whitespace-pre-wrap">{pg.text}</div>
                        </section>
                      ))}
                    </div>
                  ) : (
                    !pdfFetchError && (
                      <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
                        <div className="text-[14px] text-ink-secondary">
                          该文件暂无已缓存的离线页面
                        </div>
                        {openFileUrl && (
                          <a
                            href={openFileUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-full bg-[var(--accent-seal)] px-4 text-[13px] font-semibold text-[var(--ink-on-seal)]"
                          >
                            <ExternalLink size={14} />
                            打开原文件
                          </a>
                        )}
                      </div>
                    )
                  )}
                </>
              )}
            </div>
          )}

          {/* Floating Selection Excerpt Bar: both "摘录到白板" (body) and "抽为旁注" (aside) */}
          <AnimatePresence>
            {selectedQuote && (
              <motion.div
                initial={{ y: 40, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                exit={{ y: 40, opacity: 0 }}
                className="cure-safe-bottom shrink-0 border-t border-[var(--hairline)] px-4 py-3"
                style={{ backgroundColor: 'var(--surface-elevated)' }}
              >
                <div className="mb-2 truncate text-[12.5px] text-ink-secondary">
                  第 {selectedQuote.page} 页 · “{selectedQuote.text}”
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={extracting}
                    onClick={() => void submitExcerpt('body')}
                    className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[12px] bg-[var(--accent-seal)] px-3 text-[13.5px] font-semibold text-[var(--ink-on-seal)] active:scale-95"
                  >
                    <BookmarkPlus size={15} />
                    {extracting ? '摘录中…' : '摘录到白板'}
                  </button>
                  <button
                    type="button"
                    disabled={extracting}
                    onClick={() => void submitExcerpt('aside')}
                    className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3 text-[13.5px] font-semibold text-ink active:scale-95"
                  >
                    <MessageSquarePlus size={15} />
                    抽为旁注
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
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
          />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

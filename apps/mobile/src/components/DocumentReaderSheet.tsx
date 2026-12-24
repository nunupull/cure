import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import DOMPurify from 'dompurify';
import { BookOpen, ExternalLink, MessageSquarePlus, X } from 'lucide-react';
import { parseLeafAssetData } from '@cure/core';
import { useMobileStore } from '../store/mobileStore';
import { haptic } from '../utils/haptic';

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
  const setReadingLeafId = useMobileStore((s) => s.setReadingLeafId);
  const leaves = useMobileStore((s) => s.leaves);
  const placements = useMobileStore((s) => s.placements);
  const sources = useMobileStore((s) => s.sources);
  const connectionMode = useMobileStore((s) => s.connectionMode);
  const token = useMobileStore((s) => s.token);
  const resolveBlobUrl = useMobileStore((s) => s.resolveBlobUrl);
  const captureCard = useMobileStore((s) => s.captureCard);

  const leaf = readingLeafId ? leaves.find((l) => l.id === readingLeafId) ?? null : null;
  const placement = leaf ? placements.find((p) => p.leafId === leaf.id) ?? null : null;
  const asset = leaf?.kind === 'asset' ? parseLeafAssetData(leaf.widgetData) : null;
  const linkedSource = leaf?.sourceId ? sources.find((s) => s.id === leaf.sourceId) ?? null : null;

  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [selectedQuote, setSelectedQuote] = useState<{ text: string; page: number } | null>(null);
  const [extracting, setExtracting] = useState(false);

  useEffect(() => {
    if (!leaf) {
      setPreview(null);
      setSelectedQuote(null);
      return;
    }

    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        if (connectionMode === 'lan') {
          const res = await fetch(
            `/api/mobile/preview?leafId=${encodeURIComponent(leaf.id)}`,
            {
              headers: token ? { Authorization: `Bearer ${token}` } : {}
            }
          );
          if (res.ok) {
            const data = (await res.json()) as PreviewData;
            if (!cancelled) {
              setPreview(data);
              return;
            }
          }
        }
        // Fallback for Cloud / Offline mode: show linked source excerpt or leaf text + direct file open
        if (!cancelled) {
          const fallbackText = linkedSource?.excerpt || leaf.plainText || '';
          setPreview({
            title: linkedSource?.title || leaf.title || asset?.filename || '文档阅读',
            formatLabel: asset?.formatLabel || linkedSource?.kind?.toUpperCase() || '文档',
            sourceId: linkedSource?.id ?? null,
            blobId: asset?.blobId ?? linkedSource?.blobId ?? null,
            url: asset?.url ?? linkedSource?.url ?? null,
            pages: fallbackText ? [{ page: leaf.sourcePage ?? 1, text: fallbackText }] : []
          });
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [leaf?.id, connectionMode, token]);

  // Detect highlighted sentence inside the mobile reader for 1-tap "抽为旁注"
  useEffect(() => {
    if (!leaf) return;
    const onSel = () => {
      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? '';
      if (text.length < 3) {
        setSelectedQuote(null);
        return;
      }
      const anchorEl =
        sel?.anchorNode instanceof HTMLElement
          ? sel.anchorNode
          : sel?.anchorNode?.parentElement ?? null;
      const pageEl = anchorEl?.closest<HTMLElement>('[data-reader-page]');
      const page = Number(pageEl?.dataset.readerPage ?? 1) || 1;
      setSelectedQuote({ text: text.slice(0, 600), page });
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, [leaf?.id]);

  const handleExtractQuote = async () => {
    if (!selectedQuote || !preview || extracting) return;
    setExtracting(true);
    haptic(12);
    try {
      const cite = preview.pages.length > 1
        ? `— 摘自《${preview.title}》 第 ${selectedQuote.page} 页`
        : `— 摘自《${preview.title}》`;
      const contentMd = `> ${selectedQuote.text}\n\n${cite}`;
      await captureCard({
        contentMd,
        flowRole: 'aside',
        attachToPlacementId: placement?.id ?? null,
        sourceId: preview.sourceId,
        sourcePage: selectedQuote.page
      });
      window.getSelection()?.removeAllRanges();
      setSelectedQuote(null);
    } finally {
      setExtracting(false);
    }
  };

  const openFileUrl = preview?.blobId
    ? resolveBlobUrl(preview.blobId)
    : preview?.url ?? null;

  return (
    <AnimatePresence>
      {leaf && (
        <motion.div
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ type: 'spring', stiffness: 360, damping: 34 }}
          style={{ backgroundColor: 'var(--surface-paper)' }}
          className="cure-safe-top cure-safe-bottom fixed inset-0 z-50 flex flex-col"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 py-3">
            <div className="flex min-w-0 items-center gap-2 pr-2">
              <BookOpen size={16} className="shrink-0" style={{ color: 'var(--accent-indigo)' }} />
              <div className="min-w-0">
                <div className="truncate text-[14px] font-semibold text-ink">
                  {preview?.title || leaf.title || '文档阅读'}
                </div>
                {preview?.formatLabel && (
                  <div className="text-[12px] text-ink-muted">
                    {preview.formatLabel}
                    {preview.pages.length > 0 ? ` · ${preview.pages.length} 页正文` : ''}
                  </div>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {openFileUrl && (
                <a
                  href={openFileUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-8 items-center gap-1 rounded-full bg-sunken px-2.5 text-[12px] font-medium text-ink-secondary"
                >
                  <ExternalLink size={12.5} />
                  原文件
                </a>
              )}
              <button
                type="button"
                aria-label="关闭阅读器"
                onClick={() => setReadingLeafId(null)}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-sunken text-ink-muted"
              >
                <X size={15} />
              </button>
            </div>
          </div>

          <div className="cure-no-scrollbar flex-1 overflow-y-auto px-5 py-5 select-text">
            {loading ? (
              <div className="space-y-3 py-4">
                <div className="h-4 w-3/4 animate-pulse rounded bg-sunken" />
                <div className="h-4 w-full animate-pulse rounded bg-sunken" />
                <div className="h-4 w-5/6 animate-pulse rounded bg-sunken" />
              </div>
            ) : preview?.html ? (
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
              <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
                <div className="text-[14px] text-ink-secondary">
                  该文件暂无已提取的流式文本层
                </div>
                {openFileUrl && (
                  <a
                    href={openFileUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-seal)] px-4 py-2 text-[13px] font-semibold text-[var(--ink-on-seal)]"
                  >
                    <ExternalLink size={14} />
                    用系统浏览器打开原文件
                  </a>
                )}
              </div>
            )}
          </div>

          {/* Floating "Select Sentence -> Extract Marginalia" bar */}
          <AnimatePresence>
            {selectedQuote && (
              <motion.div
                initial={{ y: 40, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                exit={{ y: 40, opacity: 0 }}
                className="cure-safe-bottom shrink-0 border-t border-[var(--hairline)] px-4 py-3"
                style={{ backgroundColor: 'var(--surface-elevated)' }}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0 flex-1 truncate text-[12.5px] text-ink-secondary">
                    “{selectedQuote.text}”
                  </div>
                  <button
                    type="button"
                    disabled={extracting}
                    onClick={() => void handleExtractQuote()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--accent-seal)] px-4 py-2 text-[13px] font-semibold text-[var(--ink-on-seal)] shadow-sm active:scale-95"
                  >
                    <MessageSquarePlus size={14} />
                    {extracting ? '摘录中…' : '抽为旁注'}
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

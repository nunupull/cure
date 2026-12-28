/**
 * Header chrome and non-PDF fallback document body for `DocumentReaderSheet`.
 */

import DOMPurify from 'dompurify';
import {
  BookOpen,
  CheckCircle2,
  Download,
  ExternalLink,
  Highlighter,
  X
} from 'lucide-react';
import { haptic } from '../utils/haptic';
import { MobileAppearanceTrigger } from './MobileAppearancePopover';

export interface MobileReaderPreviewPage {
  page: number;
  text: string;
}

export interface MobileReaderPreviewData {
  title: string;
  formatLabel: string;
  sourceId: string | null;
  blobId: string | null;
  url: string | null;
  pages: MobileReaderPreviewPage[];
  html?: string;
}

export function MobileDocumentReaderHeader({
  title,
  formatLabel,
  isPdfDoc,
  hasOfflinePdf,
  showAnnotationsButton,
  annotationCount,
  openFileUrl,
  onOpenAnnotations,
  onClose
}: {
  title: string;
  formatLabel: string;
  isPdfDoc: boolean;
  hasOfflinePdf: boolean;
  showAnnotationsButton: boolean;
  annotationCount: number;
  openFileUrl: string | null;
  onOpenAnnotations: () => void;
  onClose: () => void;
}) {
  return (
    <div className="flex shrink-0 items-center justify-between border-b border-[var(--hairline)] px-4 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5 pr-2">
        <BookOpen
          size={17}
          strokeWidth={1.65}
          className="shrink-0"
          style={{ color: 'var(--accent-indigo)' }}
        />
        <div className="min-w-0">
          <div className="truncate text-[14.5px] font-semibold text-ink">
            {title}
          </div>
          <div className="flex items-center gap-1.5 text-[12px] text-ink-muted">
            <span>{isPdfDoc ? 'PDF 文献' : formatLabel || '文档'}</span>
            {hasOfflinePdf && (
              <span
                className="inline-flex items-center gap-1 font-medium"
                style={{ color: 'var(--sem-success)' }}
              >
                <CheckCircle2 size={12} strokeWidth={1.65} />
                已离线缓存
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <MobileAppearanceTrigger />
        {showAnnotationsButton && (
          <button
            type="button"
            onClick={() => {
              haptic(8);
              onOpenAnnotations();
            }}
            className="inline-flex h-11 items-center gap-1 rounded-[12px] bg-[var(--accent-seal-soft)] px-3 text-[12.5px] font-semibold text-[var(--accent-seal)] active:scale-95"
          >
            <Highlighter size={14} strokeWidth={1.65} />
            <span className="cure-tabular">批注 {annotationCount}</span>
          </button>
        )}
        {openFileUrl && (
          <a
            href={openFileUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-11 items-center gap-1 rounded-[12px] bg-sunken px-3 text-[12.5px] font-medium text-ink-secondary"
          >
            <ExternalLink size={13.5} strokeWidth={1.65} />
            原文件
          </a>
        )}
        <button
          type="button"
          aria-label="关闭阅读器"
          onClick={onClose}
          className="flex h-11 w-11 items-center justify-center rounded-full bg-sunken text-ink-muted active:bg-paper"
        >
          <X size={17} strokeWidth={1.65} />
        </button>
      </div>
    </div>
  );
}

export function MobileDocumentFallbackBody({
  loading,
  pdfFetchError,
  preview,
  openFileUrl,
  onRetryDownload
}: {
  loading: boolean;
  pdfFetchError: string | null;
  preview: MobileReaderPreviewData | null;
  openFileUrl: string | null;
  onRetryDownload: () => void;
}) {
  return (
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
              <div className="text-[13.5px] font-medium text-ink">
                {pdfFetchError}
              </div>
              <button
                type="button"
                onClick={onRetryDownload}
                className="mt-3 inline-flex min-h-[44px] items-center gap-1.5 rounded-[8px] bg-[var(--accent-seal)] px-4 text-[13px] font-semibold text-[var(--ink-on-seal)] active:scale-95"
              >
                <Download size={14.5} strokeWidth={1.65} />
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
                <section
                  key={pg.page}
                  data-reader-page={pg.page}
                  className="space-y-2"
                >
                  {preview.pages.length > 1 && (
                    <div className="flex items-center gap-2 text-[12px] font-medium text-ink-faint cure-tabular">
                      <span>第 {pg.page} 页</span>
                      <span className="h-px flex-1 bg-[var(--hairline)]" />
                    </div>
                  )}
                  <div className="cure-mobile-prose whitespace-pre-wrap">
                    {pg.text}
                  </div>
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
                    <ExternalLink size={14} strokeWidth={1.65} />
                    打开原文件
                  </a>
                )}
              </div>
            )
          )}
        </>
      )}
    </div>
  );
}

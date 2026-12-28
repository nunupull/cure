import { CloudDownload, Loader2, RefreshCw, Settings } from 'lucide-react';
import {
  HIGHLIGHT_COLOR_LIST,
  type HighlightColor,
  type NormalizedRect
} from '@cure/core';

export interface PdfPendingTextSelection {
  page: number;
  quote: string;
  rects: NormalizedRect[];
  x: number;
  y: number;
}

export function PdfMissingAttachmentCard({
  hasSyncTarget,
  syncPullBusy,
  onSyncPull,
  onOpenSettings,
  onRetry
}: {
  hasSyncTarget: boolean;
  syncPullBusy: boolean;
  onSyncPull: () => void;
  onOpenSettings: () => void;
  onRetry: () => void;
}) {
  return (
    <div
      data-testid="pdf-missing-blob-prompt"
      className="mx-auto mt-14 max-w-md rounded-[var(--radius-lg)] border border-[var(--hairline-strong)] bg-paper p-6 text-center shadow-sm"
    >
      <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-[var(--accent-seal-soft)] text-[var(--accent-seal)]">
        <CloudDownload size={20} strokeWidth={1.65} />
      </div>
      <h3 className="mt-3 text-[15px] font-semibold text-ink">
        该 PDF 附件尚未下载到本机，点击立即同步拉取附件
      </h3>
      <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">
        {hasSyncTarget
          ? '文献标题与笔记批注已同步到本机，点击下方按钮即可立即从同步端拉取对应的 PDF 原文件。'
          : '本机附件目录中尚未存有此 PDF 原文件。若该文献来自其他设备，请先连接同步服务或 WebDAV 网盘拉取附件。'}
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
        {hasSyncTarget ? (
          <button
            type="button"
            disabled={syncPullBusy}
            onClick={onSyncPull}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-4 py-2 text-[13px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
          >
            {syncPullBusy ? (
              <Loader2 size={14} strokeWidth={1.65} className="animate-spin" />
            ) : (
              <CloudDownload size={14} strokeWidth={1.65} />
            )}
            {syncPullBusy ? '正在同步拉取附件…' : '立即同步拉取附件'}
          </button>
        ) : (
          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-4 py-2 text-[13px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)]"
          >
            <Settings size={14} strokeWidth={1.65} />
            打开同步设置
          </button>
        )}
        <button
          type="button"
          disabled={syncPullBusy}
          onClick={onRetry}
          className="cure-wash inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline-strong)] bg-paper px-3.5 py-2 text-[13px] font-medium text-ink disabled:opacity-50"
        >
          <RefreshCw size={13.5} strokeWidth={1.65} />
          重试加载
        </button>
      </div>
    </div>
  );
}

export function PdfLoadErrorCard({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div className="mx-auto mt-12 max-w-md rounded-[var(--radius-md)] border border-[var(--hairline)] bg-paper p-6 text-center text-[13px]">
      <p className="font-medium text-[var(--sem-danger)]">{error}</p>
      <button
        type="button"
        onClick={onRetry}
        className="cure-wash mt-4 inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline-strong)] bg-paper px-3.5 py-1.5 text-[12.5px] font-medium text-ink"
      >
        <RefreshCw size={13} strokeWidth={1.65} />
        重试加载
      </button>
    </div>
  );
}

export function PdfSelectionColorPopover({
  selection,
  onPickColor
}: {
  selection: PdfPendingTextSelection;
  onPickColor: (color: HighlightColor) => void;
}) {
  return (
    <div
      className="cure-elevated cure-pop-in fixed flex -translate-x-1/2 items-center gap-1.5 rounded-full px-2.5 py-1.5"
      style={{ left: selection.x, top: selection.y, zIndex: 'var(--z-popover)' }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {HIGHLIGHT_COLOR_LIST.map((c) => (
        <button
          key={c.id}
          type="button"
          aria-label={`以${c.label}高亮`}
          onClick={() => onPickColor(c.id)}
          className="h-5 w-5 rounded-full transition-transform hover:scale-110"
          style={{
            backgroundColor: `var(${c.cssVar})`,
            boxShadow: 'inset 0 0 0 1px var(--hairline-strong)'
          }}
        />
      ))}
    </div>
  );
}

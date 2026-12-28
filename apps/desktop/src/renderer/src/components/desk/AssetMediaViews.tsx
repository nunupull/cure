import { useState, type ReactNode } from 'react';
import {
  BookOpen,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  File,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Globe,
  Loader2,
  Play,
  Presentation
} from 'lucide-react';
import { parseVideoEmbedUrl, type LeafAssetData } from '@cure/core';
import { isElectronEnv } from '../../store/api';

export interface AssetStructuredViewProps {
  asset: LeafAssetData;
  title: string;
  badge: string;
  sizeText: string;
  sourceId: string | null;
  clippingUrl: boolean;
  captionBlock: ReactNode;
  stopLeftPointer: (e: React.PointerEvent) => void;
  onOpenSource: (sourceId: string) => void;
  onOpenExternal: () => Promise<void>;
  onExportBlob: () => Promise<void>;
  onClipBookmark: () => Promise<void>;
}

export function AssetStructuredView({
  asset,
  title,
  badge,
  sizeText,
  sourceId,
  clippingUrl,
  captionBlock,
  stopLeftPointer,
  onOpenSource,
  onOpenExternal,
  onExportBlob,
  onClipBookmark
}: AssetStructuredViewProps) {
  const [codeExpanded, setCodeExpanded] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [embedPlaying, setEmbedPlaying] = useState(false);

  if (asset.assetType === 'pdf' || asset.assetType === 'document') {
    const DocIcon =
      badge === 'XLSX' || badge === 'CSV' || badge === 'TSV'
        ? FileSpreadsheet
        : badge === 'PPTX'
          ? Presentation
          : FileText;
    return (
      <div
        onDoubleClick={(e) => {
          e.stopPropagation();
          if (sourceId) onOpenSource(sourceId);
          else if (isElectronEnv && asset.blobId) void onOpenExternal();
        }}
      >
        <div className="flex items-start gap-2.5">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[8px]"
            style={{
              backgroundColor:
                asset.assetType === 'pdf' ? 'var(--accent-seal-soft)' : 'var(--accent-indigo-soft)',
              color: asset.assetType === 'pdf' ? 'var(--accent-seal)' : 'var(--accent-indigo)'
            }}
          >
            <DocIcon size={17} strokeWidth={1.65} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="line-clamp-2 text-[13.5px] leading-snug font-semibold text-ink" title={title}>
              {title}
            </div>
            <div className="cure-tabular mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-ink-faint">
              <span className="ui-protocol-badge">{badge}</span>
              {sizeText && <span>{sizeText}</span>}
              {asset.pageCount && asset.pageCount > 0 ? <span>· {asset.pageCount} 页/节</span> : null}
            </div>
          </div>
        </div>

        {asset.previewText && (
          <p className="mt-2.5 line-clamp-5 rounded-[8px] bg-sunken/55 px-2.5 py-2 text-[12px] leading-relaxed text-ink-secondary">
            {asset.previewText}
          </p>
        )}

        <div
          className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[12px]"
          onPointerDown={stopLeftPointer}
        >
          {sourceId && (
            <button
              type="button"
              onClick={() => onOpenSource(sourceId)}
              className="inline-flex items-center gap-1 rounded-[4px] bg-[var(--accent-seal-soft)] px-2.5 py-1 font-medium text-[var(--accent-seal)] hover:opacity-90"
            >
              <BookOpen size={12} strokeWidth={1.65} />
              在书摘打开
            </button>
          )}
          {isElectronEnv && asset.blobId && (
            <button
              type="button"
              onClick={() => void onOpenExternal()}
              className="cure-wash inline-flex items-center gap-1 rounded-[4px] border border-[var(--hairline-strong)] px-2 py-1 text-ink-secondary"
            >
              <ExternalLink size={12} strokeWidth={1.65} />
              系统打开
            </button>
          )}
          {asset.blobId && (
            <button
              type="button"
              onClick={() => void onExportBlob()}
              className="cure-wash inline-flex items-center gap-1 rounded-[4px] border border-[var(--hairline)] px-2 py-1 text-ink-muted"
              title="另存为文件"
            >
              <Download size={12} strokeWidth={1.65} />
              导出
            </button>
          )}
        </div>
        {captionBlock}
      </div>
    );
  }

  if (asset.assetType === 'code') {
    const snippet = asset.previewText || '';
    const lines = snippet.split(/\r?\n/);
    const visibleCode = codeExpanded ? snippet : lines.slice(0, 14).join('\n');
    return (
      <div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Code2 size={14} strokeWidth={1.65} className="shrink-0 text-[var(--accent-indigo)]" />
            <span className="truncate text-[13px] font-semibold text-ink" title={title}>
              {title}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1" onPointerDown={stopLeftPointer}>
            <span className="ui-protocol-badge">{(asset.language || badge).toUpperCase()}</span>
            <button
              type="button"
              title="复制内容"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(snippet);
                  setCopiedCode(true);
                  setTimeout(() => setCopiedCode(false), 1200);
                } catch {}
              }}
              className="cure-wash rounded-[4px] p-1 text-ink-muted"
            >
              {copiedCode ? <Check size={12} strokeWidth={1.65} /> : <Copy size={12} strokeWidth={1.65} />}
            </button>
            {asset.blobId && (
              <button
                type="button"
                title="导出原文件"
                onClick={() => void onExportBlob()}
                className="cure-wash rounded-[4px] p-1 text-ink-muted"
              >
                <Download size={12} strokeWidth={1.65} />
              </button>
            )}
          </div>
        </div>

        <pre
          onPointerDown={stopLeftPointer}
          className={`mt-2 overflow-x-auto rounded-[8px] bg-sunken/80 p-2.5 font-mono text-[12px] leading-relaxed text-ink select-text ${
            codeExpanded ? 'max-h-72 overflow-y-auto' : 'max-h-48 overflow-hidden'
          }`}
        >
          <code>{visibleCode || '（空文件）'}</code>
        </pre>
        {lines.length > 14 && (
          <button
            type="button"
            onPointerDown={stopLeftPointer}
            onClick={() => setCodeExpanded((v) => !v)}
            className="cure-tabular mt-1 text-[12px] text-[var(--accent-indigo)] hover:underline"
          >
            {codeExpanded ? '收起代码' : `展开预览（共 ${lines.length} 行）`}
          </button>
        )}
        {captionBlock}
      </div>
    );
  }

  if (asset.assetType === 'bookmark') {
    const videoEmbed = parseVideoEmbedUrl(asset.url);
    let host = asset.url || '';
    try {
      if (asset.url) host = new URL(asset.url).hostname;
    } catch {}
    return (
      <div
        onDoubleClick={(e) => {
          e.stopPropagation();
          if (videoEmbed && videoEmbed.provider !== 'direct') {
            setEmbedPlaying(true);
          } else if (sourceId) {
            onOpenSource(sourceId);
          } else if (asset.url && /^https?:\/\//i.test(asset.url)) {
            window.open(asset.url, '_blank', 'noopener');
          }
        }}
      >
        {videoEmbed && (
          <div
            className="mb-2.5 overflow-hidden rounded-[8px] bg-black/90"
            onPointerDown={stopLeftPointer}
          >
            {videoEmbed.provider === 'direct' ? (
              <video
                src={videoEmbed.embedUrl}
                controls
                preload="metadata"
                className="block max-h-[320px] w-full"
              />
            ) : embedPlaying ? (
              <div className="relative aspect-video w-full">
                <iframe
                  src={videoEmbed.embedUrl}
                  title={title}
                  className="h-full w-full border-0"
                  allow="autoplay; fullscreen; picture-in-picture"
                  allowFullScreen
                  referrerPolicy="strict-origin-when-cross-origin"
                />
                <button
                  type="button"
                  title="收起播放器"
                  onClick={() => setEmbedPlaying(false)}
                  className="absolute top-1.5 right-1.5 rounded-[4px] bg-black/70 px-1.5 py-0.5 text-[12px] text-white/90 hover:bg-black"
                >
                  收起
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setEmbedPlaying(true)}
                className="group/play flex aspect-video w-full flex-col items-center justify-center gap-2 bg-gradient-to-b from-black/75 to-black/90 px-4 text-center text-white/90 transition-colors hover:from-black/65"
              >
                <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--accent-seal)] text-[var(--ink-on-seal)] shadow-md transition-transform group-hover/play:scale-105">
                  <Play size={18} strokeWidth={1.65} className="translate-x-0.5 fill-current" />
                </span>
                <span className="text-[12px] font-medium">点击播放 {videoEmbed.label} 视频</span>
              </button>
            )}
          </div>
        )}

        <div className="flex items-start gap-2.5">
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px]"
            style={{
              backgroundColor: videoEmbed ? 'var(--accent-seal-soft)' : 'var(--accent-indigo-soft)',
              color: videoEmbed ? 'var(--accent-seal)' : 'var(--accent-indigo)'
            }}
          >
            {videoEmbed ? <FileVideo size={15} strokeWidth={1.65} /> : <Globe size={15} strokeWidth={1.65} />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="line-clamp-2 text-[13.5px] leading-snug font-semibold text-ink">{title}</div>
            <div className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-[12px] text-ink-faint">
              {videoEmbed && <span className="ui-protocol-badge">{videoEmbed.label}</span>}
              <span className="truncate">{host}</span>
            </div>
          </div>
        </div>
        {asset.previewText && !videoEmbed && (
          <p className="mt-2 line-clamp-3 text-[12px] leading-relaxed text-ink-secondary">{asset.previewText}</p>
        )}
        <div
          className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[12px]"
          onPointerDown={stopLeftPointer}
        >
          {asset.url && /^https?:\/\//i.test(asset.url) && (
            <a
              href={asset.url}
              target="_blank"
              rel="noreferrer"
              className="cure-wash inline-flex items-center gap-1 rounded-[4px] border border-[var(--hairline-strong)] px-2 py-1 text-ink"
            >
              <ExternalLink size={12} strokeWidth={1.65} />
              打开原网页
            </a>
          )}
          {sourceId ? (
            <button
              type="button"
              onClick={() => onOpenSource(sourceId)}
              className="inline-flex items-center gap-1 rounded-[4px] bg-[var(--accent-seal-soft)] px-2.5 py-1 font-medium text-[var(--accent-seal)]"
            >
              <BookOpen size={12} strokeWidth={1.65} />
              在书摘打开
            </button>
          ) : (
            isElectronEnv &&
            asset.url &&
            videoEmbed?.provider !== 'direct' && (
              <button
                type="button"
                disabled={clippingUrl}
                onClick={() => void onClipBookmark()}
                className="cure-wash inline-flex items-center gap-1 rounded-[4px] border border-[var(--hairline)] px-2 py-1 text-ink-secondary disabled:opacity-50"
              >
                {clippingUrl ? (
                  <Loader2 size={12} strokeWidth={1.65} className="animate-spin" />
                ) : (
                  <BookOpen size={12} strokeWidth={1.65} />
                )}
                {clippingUrl ? '剪藏中…' : '剪藏进书摘'}
              </button>
            )
          )}
        </div>
        {captionBlock}
      </div>
    );
  }

  return (
    <div
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (isElectronEnv && asset.blobId) void onOpenExternal();
      }}
    >
      <div className="flex items-start gap-2.5">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[8px] bg-sunken text-ink-secondary">
          <File size={17} strokeWidth={1.65} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 text-[13px] leading-snug font-semibold text-ink" title={title}>
            {title}
          </div>
          <div className="cure-tabular mt-1 flex items-center gap-1.5 text-[12px] text-ink-faint">
            <span className="ui-protocol-badge">{badge}</span>
            {sizeText && <span>{sizeText}</span>}
          </div>
        </div>
      </div>
      {asset.blobId && (
        <div
          className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[12px]"
          onPointerDown={stopLeftPointer}
        >
          {isElectronEnv && (
            <button
              type="button"
              onClick={() => void onOpenExternal()}
              className="cure-wash inline-flex items-center gap-1 rounded-[4px] border border-[var(--hairline-strong)] px-2 py-1 text-ink-secondary"
            >
              <ExternalLink size={12} strokeWidth={1.65} />
              系统打开
            </button>
          )}
          <button
            type="button"
            onClick={() => void onExportBlob()}
            className="cure-wash inline-flex items-center gap-1 rounded-[4px] border border-[var(--hairline)] px-2 py-1 text-ink-muted"
          >
            <Download size={12} strokeWidth={1.65} />
            另存为
          </button>
        </div>
      )}
      {captionBlock}
    </div>
  );
}

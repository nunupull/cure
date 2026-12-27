import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BookOpen,
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  File,
  FileAudio,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Globe,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Play,
  Presentation,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  formatFileSize,
  parseLeafAssetData,
  parseVideoEmbedUrl,
  type Leaf,
  type LeafAssetData
} from '@cure/core';
import { desktopApi, isElectronEnv } from '../../store/api';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';
import { SubDeskPortalCard } from './SubDeskPortalCard';

function buildAssetMarkdown(title: string, asset: LeafAssetData, caption: string): string {
  const parts: string[] = [`## ${title}`];
  if (asset.assetType === 'bookmark' && asset.url) {
    parts.push(`[${title}](${asset.url})`);
  } else if (asset.filename) {
    parts.push(`> 附件：${asset.filename}${asset.size ? `（${formatFileSize(asset.size)}）` : ''}`);
  }
  if (caption.trim()) {
    parts.push(caption.trim());
  } else if (asset.previewText && asset.assetType !== 'code') {
    parts.push(asset.previewText.slice(0, 320));
  }
  return parts.join('\n\n');
}

function buildAssetPlainText(
  title: string,
  asset: LeafAssetData,
  caption: string,
  ocrText: string
): string {
  return [title, asset.filename ?? '', asset.url ?? '', caption, asset.previewText ?? '', ocrText]
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n');
}

export function AssetCard({ leaf, compact }: { leaf: Leaf; compact: boolean }) {
  const asset = parseLeafAssetData(leaf.widgetData);
  const updateAssetLeaf = useVaultStore((s) => s.updateAssetLeaf);
  const createSource = useVaultStore((s) => s.createSource);
  const openSource = useUiStore((s) => s.openSource);

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [editingCaption, setEditingCaption] = useState(false);
  const [captionDraft, setCaptionDraft] = useState(asset?.caption ?? '');
  const [codeExpanded, setCodeExpanded] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [clippingUrl, setClippingUrl] = useState(false);
  const [embedPlaying, setEmbedPlaying] = useState(false);

  const ocrText = typeof leaf.widgetData.ocrText === 'string' ? leaf.widgetData.ocrText : '';
  const rawSourceId = asset?.sourceId ?? leaf.sourceId ?? null;
  const linkedSource = useVaultStore((s) => (rawSourceId ? s.sources.get(rawSourceId) ?? null : null));
  const sourceId = linkedSource?.id ?? null;

  const stopLeftPointer = (e: React.PointerEvent): void => {
    if (e.button === 0 && useUiStore.getState().tool !== 'grab') {
      e.stopPropagation();
    }
  };

  useEffect(() => {
    setCaptionDraft(asset?.caption ?? '');
  }, [asset?.caption]);

  useEffect(() => {
    let cancelled = false;
    if (!asset?.blobId || (asset.assetType !== 'image' && asset.assetType !== 'video' && asset.assetType !== 'audio')) {
      setBlobUrl(null);
      return;
    }
    void desktopApi
      .resolveBlobUrl(asset.blobId, asset.mime || 'application/octet-stream')
      .then((url) => {
        if (!cancelled) setBlobUrl(url);
      })
      .catch(() => {
        if (!cancelled) setBlobUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [asset?.blobId, asset?.mime, asset?.assetType]);

  useEffect(() => {
    if (!lightboxOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setLightboxOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxOpen]);

  if (!asset) {
    return (
      <div className="py-2 text-[12.5px] text-ink-muted">
        {leaf.title || '附件卡片'}
      </div>
    );
  }

  if (asset.assetType === 'subdesk') {
    return <SubDeskPortalCard leaf={leaf} compact={compact} />;
  }

  const title = leaf.title || asset.filename || asset.url || '未命名文件';
  const badge = asset.formatLabel || asset.ext?.replace(/^\./, '').toUpperCase() || 'FILE';
  const sizeText = typeof asset.size === 'number' && asset.size > 0 ? formatFileSize(asset.size) : '';

  const commitCaption = (raw: string): void => {
    const nextCap = raw.trim();
    setEditingCaption(false);
    if (nextCap === (asset.caption ?? '')) return;
    const nextAsset: LeafAssetData = { ...asset, caption: nextCap };
    updateAssetLeaf(leaf.id, {
      widgetData: { caption: nextCap },
      contentMd: buildAssetMarkdown(title, nextAsset, nextCap),
      plainText: buildAssetPlainText(title, nextAsset, nextCap, ocrText)
    });
  };

  const handleOpenExternal = async (): Promise<void> => {
    if (!asset.blobId) return;
    const res = await desktopApi.openBlobExternal({
      blobId: asset.blobId,
      filename: asset.filename || title
    });
    if (!res.ok) {
      toast.error(res.error || '无法调用系统应用打开该文件');
    }
  };

  const handleExportBlob = async (): Promise<void> => {
    if (!asset.blobId) return;
    const res = await desktopApi.exportBlobFile({
      blobId: asset.blobId,
      filename: asset.filename || title
    });
    if (res.saved) {
      toast.success(`已导出 ${asset.filename || title}`);
    }
  };

  const handleClipBookmark = async (): Promise<void> => {
    if (!asset.url || clippingUrl) return;
    setClippingUrl(true);
    try {
      const clipped = await desktopApi.clipWebUrl(asset.url);
      const src = createSource({
        kind: 'web',
        title: clipped.title,
        url: clipped.url,
        contentHtml: clipped.contentHtml,
        contentMd: clipped.contentMd,
        excerpt: clipped.excerpt,
        author: clipped.author,
        siteName: clipped.siteName
      });
      const nextAsset: LeafAssetData = {
        ...asset,
        sourceId: src.id,
        previewText: clipped.excerpt || asset.previewText
      };
      updateAssetLeaf(leaf.id, {
        title: clipped.title || title,
        sourceId: src.id,
        widgetData: { sourceId: src.id, previewText: nextAsset.previewText ?? '' },
        contentMd: buildAssetMarkdown(clipped.title || title, nextAsset, asset.caption ?? ''),
        plainText: buildAssetPlainText(clipped.title || title, nextAsset, asset.caption ?? '', ocrText)
      });
      toast.success(`已剪藏《${src.title}》进书摘`);
      openSource(src.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '离线剪藏失败');
    } finally {
      setClippingUrl(false);
    }
  };

  if (compact) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 py-3 text-center">
        <span className="rounded bg-sunken px-2 py-0.5 font-mono text-[12px] font-semibold text-ink-secondary">
          {badge}
        </span>
        <span className="line-clamp-3 text-[15px] font-semibold text-ink">{title}</span>
      </div>
    );
  }

  const captionBlock = (
    <div
      className="mt-2 border-t border-[var(--hairline)] pt-1.5"
      onPointerDown={stopLeftPointer}
    >
      {editingCaption ? (
        <textarea
          autoFocus
          rows={2}
          value={captionDraft}
          onChange={(e) => setCaptionDraft(e.target.value)}
          onBlur={() => commitCaption(captionDraft)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setCaptionDraft(asset.caption ?? '');
              setEditingCaption(false);
            } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              commitCaption(captionDraft);
            }
          }}
          placeholder="写一句说明或笔记（Ctrl+Enter 保存）…"
          className="w-full resize-none rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-1 text-[12px] text-ink focus:outline-none"
        />
      ) : (
        <button
          type="button"
          onClick={() => setEditingCaption(true)}
          className="block w-full text-left text-[12px] leading-relaxed text-ink-muted hover:text-ink"
        >
          {asset.caption ? (
            <span className="whitespace-pre-wrap text-ink-secondary">{asset.caption}</span>
          ) : (
            <span className="text-ink-faint">+ 添加说明…</span>
          )}
        </button>
      )}
    </div>
  );

  // 1. Image card
  if (asset.assetType === 'image') {
    return (
      <div>
        <div
          className="group/img relative overflow-hidden rounded-[var(--radius-sm)] bg-sunken/40"
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (blobUrl) setLightboxOpen(true);
          }}
        >
          {blobUrl ? (
            <img
              src={blobUrl}
              alt={title}
              loading="lazy"
              draggable={false}
              className="block max-h-[420px] w-full object-contain"
            />
          ) : (
            <div className="flex h-36 items-center justify-center gap-2 text-[12px] text-ink-faint">
              <ImageIcon size={16} />
              <span>图片载入中…</span>
            </div>
          )}
          {blobUrl && (
            <div
              className="absolute top-1.5 right-1.5 flex items-center gap-1 opacity-0 transition-opacity group-hover/img:opacity-100"
              onPointerDown={stopLeftPointer}
            >
              <button
                type="button"
                title="放大查看"
                onClick={() => setLightboxOpen(true)}
                className="rounded bg-paper/90 p-1 text-ink shadow-sm hover:bg-paper"
              >
                <Maximize2 size={12} />
              </button>
              <button
                type="button"
                title="导出原图"
                onClick={() => void handleExportBlob()}
                className="rounded bg-paper/90 p-1 text-ink shadow-sm hover:bg-paper"
              >
                <Download size={12} />
              </button>
            </div>
          )}
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-2 text-[12px] text-ink-faint">
          <span className="truncate" title={title}>
            {title}
          </span>
          <span className="cure-tabular shrink-0">
            {ocrText ? '可搜文字 · ' : ''}
            {sizeText}
          </span>
        </div>
        {captionBlock}

        {lightboxOpen &&
          blobUrl &&
          createPortal(
            <div
              className="fixed inset-0 flex items-center justify-center bg-black/80 p-6"
              style={{ zIndex: 'var(--z-modal)' }}
              onPointerDown={(e) => {
                e.stopPropagation();
                if (e.target === e.currentTarget) setLightboxOpen(false);
              }}
            >
              <button
                type="button"
                aria-label="关闭大图"
                onClick={() => setLightboxOpen(false)}
                className="fixed top-4 right-4 rounded-full bg-black/60 p-2 text-white hover:bg-black/80"
              >
                <X size={18} />
              </button>
              <img
                src={blobUrl}
                alt={title}
                className="max-h-[90vh] max-w-[92vw] rounded-[var(--radius-sm)] object-contain shadow-2xl"
              />
            </div>,
            document.body
          )}
      </div>
    );
  }

  // 2. Video card (206 Range streaming)
  if (asset.assetType === 'video') {
    return (
      <div>
        <div
          className="overflow-hidden rounded-[var(--radius-sm)] bg-black/90"
          onPointerDown={stopLeftPointer}
        >
          {blobUrl ? (
            <video
              src={blobUrl}
              controls
              preload="metadata"
              className="block max-h-[340px] w-full"
            />
          ) : (
            <div className="flex h-32 items-center justify-center gap-2 text-[12px] text-white/70">
              <FileVideo size={16} />
              <span>视频载入中…</span>
            </div>
          )}
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-2 text-[12px] text-ink-muted">
          <span className="truncate font-medium text-ink" title={title}>
            {title}
          </span>
          <div className="flex shrink-0 items-center gap-1.5" onPointerDown={stopLeftPointer}>
            {sizeText && <span className="cure-tabular text-[12px] text-ink-faint">{sizeText}</span>}
            {isElectronEnv && asset.blobId && (
              <button
                type="button"
                title="用系统播放器打开"
                onClick={() => void handleOpenExternal()}
                className="cure-wash rounded p-0.5 text-ink-muted hover:text-ink"
              >
                <ExternalLink size={12} />
              </button>
            )}
          </div>
        </div>
        {captionBlock}
      </div>
    );
  }

  // 3. Audio card (206 Range streaming)
  if (asset.assetType === 'audio') {
    return (
      <div>
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]">
            <FileAudio size={16} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold text-ink" title={title}>
              {title}
            </div>
            <div className="cure-tabular text-[12px] text-ink-faint">
              {badge}
              {sizeText ? ` · ${sizeText}` : ''}
            </div>
          </div>
        </div>
        <div className="mt-2.5" onPointerDown={stopLeftPointer}>
          {blobUrl ? (
            <audio src={blobUrl} controls preload="metadata" className="h-9 w-full" />
          ) : (
            <div className="py-2 text-[12px] text-ink-faint">音频载入中…</div>
          )}
        </div>
        {captionBlock}
      </div>
    );
  }

  // 4. PDF & Document card (Word / EPUB / PPTX / XLSX / CSV / HTML / RTF / TXT)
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
          if (sourceId) openSource(sourceId);
          else if (isElectronEnv && asset.blobId) void handleOpenExternal();
        }}
      >
        <div className="flex items-start gap-2.5">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-sm)]"
            style={{
              backgroundColor:
                asset.assetType === 'pdf' ? 'var(--accent-seal-soft)' : 'var(--accent-indigo-soft)',
              color: asset.assetType === 'pdf' ? 'var(--accent-seal)' : 'var(--accent-indigo)'
            }}
          >
            <DocIcon size={17} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="line-clamp-2 text-[13.5px] leading-snug font-semibold text-ink" title={title}>
              {title}
            </div>
            <div className="cure-tabular mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-ink-faint">
              <span className="rounded bg-sunken px-1.5 py-0.2 font-mono text-[12px] font-medium text-ink-secondary">
                {badge}
              </span>
              {sizeText && <span>{sizeText}</span>}
              {asset.pageCount && asset.pageCount > 0 ? <span>· {asset.pageCount} 页/节</span> : null}
            </div>
          </div>
        </div>

        {asset.previewText && (
          <p className="mt-2.5 line-clamp-5 rounded-[var(--radius-xs)] bg-sunken/55 px-2.5 py-2 text-[12px] leading-relaxed text-ink-secondary">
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
              onClick={() => openSource(sourceId)}
              className="inline-flex items-center gap-1 rounded-[var(--radius-xs)] bg-[var(--accent-seal-soft)] px-2.5 py-1 font-medium text-[var(--accent-seal)] hover:opacity-90"
            >
              <BookOpen size={12} />
              在书摘打开
            </button>
          )}
          {isElectronEnv && asset.blobId && (
            <button
              type="button"
              onClick={() => void handleOpenExternal()}
              className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-1 text-ink-secondary"
            >
              <ExternalLink size={11.5} />
              系统打开
            </button>
          )}
          {asset.blobId && (
            <button
              type="button"
              onClick={() => void handleExportBlob()}
              className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] px-2 py-1 text-ink-muted"
              title="另存为文件"
            >
              <Download size={11.5} />
              导出
            </button>
          )}
        </div>
        {captionBlock}
      </div>
    );
  }

  // 5. Code & structured data card
  if (asset.assetType === 'code') {
    const snippet = asset.previewText || '';
    const lines = snippet.split(/\r?\n/);
    const visibleCode = codeExpanded ? snippet : lines.slice(0, 14).join('\n');
    return (
      <div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Code2 size={14} className="shrink-0 text-[var(--accent-indigo)]" />
            <span className="truncate text-[13px] font-semibold text-ink" title={title}>
              {title}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1" onPointerDown={stopLeftPointer}>
            <span className="rounded bg-sunken px-1.5 py-0.2 font-mono text-[12px] text-ink-secondary">
              {(asset.language || badge).toUpperCase()}
            </span>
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
              className="cure-wash rounded p-1 text-ink-muted"
            >
              {copiedCode ? <Check size={12} /> : <Copy size={12} />}
            </button>
            {asset.blobId && (
              <button
                type="button"
                title="导出原文件"
                onClick={() => void handleExportBlob()}
                className="cure-wash rounded p-1 text-ink-muted"
              >
                <Download size={12} />
              </button>
            )}
          </div>
        </div>

        <pre
          onPointerDown={stopLeftPointer}
          className={`mt-2 overflow-x-auto rounded-[var(--radius-xs)] bg-sunken/80 p-2.5 font-mono text-[12px] leading-relaxed text-ink select-text ${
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
            className="mt-1 text-[12px] text-[var(--accent-indigo)] hover:underline"
          >
            {codeExpanded ? '收起代码' : `展开预览（共 ${lines.length} 行）`}
          </button>
        )}
        {captionBlock}
      </div>
    );
  }

  // 6. Bookmark / Video Web Link card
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
            openSource(sourceId);
          } else if (asset.url && /^https?:\/\//i.test(asset.url)) {
            window.open(asset.url, '_blank', 'noopener');
          }
        }}
      >
        {videoEmbed && (
          <div
            className="mb-2.5 overflow-hidden rounded-[var(--radius-sm)] bg-black/90"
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
                  className="absolute top-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[12px] text-white/90 hover:bg-black"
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
                <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--accent-seal)] text-white shadow-md transition-transform group-hover/play:scale-105">
                  <Play size={18} className="translate-x-0.5 fill-current" />
                </span>
                <span className="text-[12px] font-medium">
                  点击播放 {videoEmbed.label} 视频
                </span>
              </button>
            )}
          </div>
        )}

        <div className="flex items-start gap-2.5">
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-sm)]"
            style={{
              backgroundColor: videoEmbed ? 'var(--accent-seal-soft)' : 'var(--accent-indigo-soft)',
              color: videoEmbed ? 'var(--accent-seal)' : 'var(--accent-indigo)'
            }}
          >
            {videoEmbed ? <FileVideo size={15} /> : <Globe size={15} />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="line-clamp-2 text-[13.5px] leading-snug font-semibold text-ink">{title}</div>
            <div className="flex items-center gap-1.5 truncate font-mono text-[12px] text-ink-faint">
              {videoEmbed && (
                <span className="rounded bg-sunken px-1 py-0.2 font-sans text-[12px] text-ink-secondary">
                  {videoEmbed.label}
                </span>
              )}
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
              className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-1 text-ink"
            >
              <ExternalLink size={11.5} />
              打开原网页
            </a>
          )}
          {sourceId ? (
            <button
              type="button"
              onClick={() => openSource(sourceId)}
              className="inline-flex items-center gap-1 rounded-[var(--radius-xs)] bg-[var(--accent-seal-soft)] px-2.5 py-1 font-medium text-[var(--accent-seal)]"
            >
              <BookOpen size={12} />
              在书摘打开
            </button>
          ) : (
            isElectronEnv &&
            asset.url &&
            videoEmbed?.provider !== 'direct' && (
              <button
                type="button"
                disabled={clippingUrl}
                onClick={() => void handleClipBookmark()}
                className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] px-2 py-1 text-ink-secondary disabled:opacity-50"
              >
                {clippingUrl ? <Loader2 size={11.5} className="animate-spin" /> : <BookOpen size={11.5} />}
                {clippingUrl ? '剪藏中…' : '剪藏进书摘'}
              </button>
            )
          )}
        </div>
        {captionBlock}
      </div>
    );
  }

  // 7. Arbitrary binary attachment card (ANY file on disk!)
  return (
    <div
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (isElectronEnv && asset.blobId) void handleOpenExternal();
      }}
    >
      <div className="flex items-start gap-2.5">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-sunken text-ink-secondary">
          <File size={17} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 text-[13px] leading-snug font-semibold text-ink" title={title}>
            {title}
          </div>
          <div className="cure-tabular mt-0.5 flex items-center gap-1.5 text-[12px] text-ink-faint">
            <span className="rounded bg-sunken px-1.5 py-0.2 font-mono text-[12px] font-medium text-ink-secondary">
              {badge}
            </span>
            {sizeText && <span>{sizeText}</span>}
          </div>
        </div>
      </div>
      <div
        className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[12px]"
        onPointerDown={stopLeftPointer}
      >
        {isElectronEnv && asset.blobId && (
          <button
            type="button"
            onClick={() => void handleOpenExternal()}
            className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2.5 py-1 font-medium text-ink"
          >
            <ExternalLink size={11.5} />
            系统打开
          </button>
        )}
        {asset.blobId && (
          <button
            type="button"
            onClick={() => void handleExportBlob()}
            className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] px-2 py-1 text-ink-secondary"
          >
            <Download size={11.5} />
            导出保存
          </button>
        )}
      </div>
      {captionBlock}
    </div>
  );
}

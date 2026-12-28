import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Download,
  ExternalLink,
  FileAudio,
  FileVideo,
  Image as ImageIcon,
  Maximize2,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  formatFileSize,
  parseLeafAssetData,
  type Leaf,
  type LeafAssetData
} from '@cure/core';
import { desktopApi, isElectronEnv } from '../../store/api';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';
import { AssetStructuredView } from './AssetMediaViews';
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
  const [clippingUrl, setClippingUrl] = useState(false);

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
    return <div className="py-2 text-[12.5px] text-ink-muted">{leaf.title || '附件卡片'}</div>;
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
        <span className="ui-protocol-badge">{badge}</span>
        <span className="line-clamp-3 text-[15px] font-semibold text-ink">{title}</span>
      </div>
    );
  }

  const captionBlock = (
    <div className="mt-2 border-t border-[var(--hairline)] pt-1.5" onPointerDown={stopLeftPointer}>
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
          className="w-full resize-none rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2 py-1 text-[12px] text-ink focus:outline-none"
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

  if (asset.assetType === 'image') {
    return (
      <div>
        <div
          className="group/img relative overflow-hidden rounded-[8px] bg-sunken/40"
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
              <ImageIcon size={16} strokeWidth={1.65} />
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
                className="rounded-[4px] bg-paper/90 p-1 text-ink shadow-sm hover:bg-paper"
              >
                <Maximize2 size={12} strokeWidth={1.65} />
              </button>
              <button
                type="button"
                title="导出原图"
                onClick={() => void handleExportBlob()}
                className="rounded-[4px] bg-paper/90 p-1 text-ink shadow-sm hover:bg-paper"
              >
                <Download size={12} strokeWidth={1.65} />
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
                <X size={18} strokeWidth={1.65} />
              </button>
              <img
                src={blobUrl}
                alt={title}
                className="max-h-[90vh] max-w-[92vw] rounded-[8px] object-contain shadow-2xl"
              />
            </div>,
            document.body
          )}
      </div>
    );
  }

  if (asset.assetType === 'video') {
    return (
      <div>
        <div className="overflow-hidden rounded-[8px] bg-black/90" onPointerDown={stopLeftPointer}>
          {blobUrl ? (
            <video src={blobUrl} controls preload="metadata" className="block max-h-[340px] w-full" />
          ) : (
            <div className="flex h-32 items-center justify-center gap-2 text-[12px] text-white/70">
              <FileVideo size={16} strokeWidth={1.65} />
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
                className="cure-wash rounded-[4px] p-0.5 text-ink-muted hover:text-ink"
              >
                <ExternalLink size={12} strokeWidth={1.65} />
              </button>
            )}
          </div>
        </div>
        {captionBlock}
      </div>
    );
  }

  if (asset.assetType === 'audio') {
    return (
      <div>
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]">
            <FileAudio size={16} strokeWidth={1.65} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold text-ink" title={title}>
              {title}
            </div>
            <div className="cure-tabular mt-0.5 flex items-center gap-1.5 text-[12px] text-ink-faint">
              <span className="ui-protocol-badge">{badge}</span>
              {sizeText && <span>{sizeText}</span>}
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

  return (
    <AssetStructuredView
      asset={asset}
      title={title}
      badge={badge}
      sizeText={sizeText}
      sourceId={sourceId}
      clippingUrl={clippingUrl}
      captionBlock={captionBlock}
      stopLeftPointer={stopLeftPointer}
      onOpenSource={openSource}
      onOpenExternal={handleOpenExternal}
      onExportBlob={handleExportBlob}
      onClipBookmark={handleClipBookmark}
    />
  );
}

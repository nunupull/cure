import { useMemo } from 'react';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { BookOpen, ExternalLink, FileText, Film, Music, Paperclip } from 'lucide-react';
import {
  formatFileSize,
  parseLeafAssetData,
  parseVideoEmbedUrl,
  type Leaf
} from '@cure/core';
import { useMobileStore } from '../store/mobileStore';
import { useOfflineBlobUrl } from '../utils/useOfflineBlobUrl';

import { haptic } from '../utils/haptic';

function renderMarkdownHtml(md: string): string {
  const withMark = md.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');
  const withWiki = withMark.replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_m, target: string, alias?: string) => {
    const cleanTarget = target.trim();
    const label = (alias ?? cleanTarget).trim();
    const escAttr = cleanTarget.replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    const escLabel = label.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return `<span class="cure-wikilink" data-wikilink="${escAttr}">${escLabel}</span>`;
  });
  let taskIdx = 0;
  const raw = (marked.parse(withWiki, { async: false, breaks: true, gfm: true }) as string)
    .replace(/<ul>(\s*<li>\s*<input[^>]*type="checkbox")/g, '<ul class="cure-task-list">$1')
    .replace(
      /<li>\s*<input([^>]*)type="checkbox"([^>]*)>\s*([\s\S]*?)<\/li>/g,
      (_m, a: string, b: string, inner: string) => {
        const checked = /checked/i.test(a) || /checked/i.test(b);
        const idx = taskIdx++;
        return `<li class="cure-task-item" data-checked="${checked}"><input type="checkbox" data-task-index="${idx}" ${
          checked ? 'checked' : ''
        } aria-label="切换待办状态" /><span>${inner}</span></li>`;
      }
    );
  return DOMPurify.sanitize(raw, {
    ADD_ATTR: ['data-wikilink', 'data-task-index', 'data-checked', 'target', 'rel']
  });
}

export function MarkdownBody({
  leaf,
  variant = 'card',
  onWikilinkClick,
  onToggleTask
}: {
  leaf: Leaf;
  variant?: 'card' | 'aside';
  onWikilinkClick?: (targetTitle: string) => void;
  onToggleTask?: (taskIndex: number) => void;
}) {
  const resolveBlobUrl = useMobileStore((s) => s.resolveBlobUrl);
  const connectionMode = useMobileStore((s) => s.connectionMode);
  const setLightboxImage = useMobileStore((s) => s.setLightboxImage);
  const setReadingLeafId = useMobileStore((s) => s.setReadingLeafId);

  const asset = useMemo(
    () => (leaf.kind === 'asset' ? parseLeafAssetData(leaf.widgetData) : null),
    [leaf.kind, leaf.widgetData]
  );
  const offlineImageUrl = useOfflineBlobUrl(
    asset?.assetType === 'image' && asset.blobId ? asset.blobId : '',
    {
      mime: asset?.mime,
      filename: asset?.filename,
      enabled: asset?.assetType === 'image' && Boolean(asset?.blobId)
    }
  );
  const html = useMemo(() => renderMarkdownHtml(leaf.contentMd || ''), [leaf.contentMd]);

  if (leaf.kind === 'asset' && asset) {
    const category = asset.assetType;
    const blobId = asset.blobId ?? '';
    const filename = asset.filename ?? leaf.title ?? '附件';
    const size = asset.size ?? 0;
    const url = asset.url ?? '';
    const formatLabel = asset.formatLabel ?? '';
    const embed = url ? parseVideoEmbedUrl(url) : null;

    const canStreamBlob = Boolean(blobId && (connectionMode === 'lan' || connectionMode === 'cloud'));

    if (category === 'image' && (offlineImageUrl || canStreamBlob)) {
      const src = offlineImageUrl ?? resolveBlobUrl(blobId);
      return (
        <div className="space-y-2">
          <img
            src={src}
            alt={leaf.title || filename}
            loading="lazy"
            onClick={(e) => {
              e.stopPropagation();
              setLightboxImage({ src, title: leaf.title || filename, leafId: leaf.id });
            }}
            className="max-h-[300px] w-full cursor-zoom-in rounded-[10px] object-cover ring-1 ring-[var(--hairline)]"
          />
          {leaf.title && leaf.title !== filename && (
            <div className="text-[13px] font-medium text-ink-secondary">{leaf.title}</div>
          )}
        </div>
      );
    }

    if (category === 'audio' && canStreamBlob) {
      return (
        <div className="space-y-2 rounded-[10px] border border-[var(--hairline)] bg-sunken/60 p-3" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center gap-2 text-[13.5px] font-semibold text-ink">
            <Music size={15} style={{ color: 'var(--accent-seal)' }} />
            <span className="truncate">{leaf.title || filename}</span>
          </div>
          <audio controls preload="metadata" src={resolveBlobUrl(blobId)} className="w-full" />
        </div>
      );
    }

    if (embed && embed.provider !== 'direct') {
      return (
        <div className="space-y-2">
          <div className="aspect-video w-full overflow-hidden rounded-[10px] bg-black/80 ring-1 ring-[var(--hairline)]">
            <iframe
              src={embed.embedUrl}
              title={leaf.title || '视频卡片'}
              className="h-full w-full border-0"
              referrerPolicy="strict-origin-when-cross-origin"
              allowFullScreen
            />
          </div>
          <div className="truncate text-[13px] font-medium text-ink">{leaf.title}</div>
        </div>
      );
    }

    if (category === 'video' && canStreamBlob) {
      return (
        <div className="space-y-2" onClick={(e) => e.stopPropagation()}>
          <video
            controls
            playsInline
            preload="metadata"
            src={resolveBlobUrl(blobId)}
            className="max-h-[260px] w-full rounded-[10px] bg-black ring-1 ring-[var(--hairline)]"
          />
          <div className="truncate text-[13px] font-medium text-ink">{leaf.title || filename}</div>
        </div>
      );
    }

    const Icon =
      category === 'video'
        ? Film
        : category === 'audio'
          ? Music
          : category === 'pdf' || category === 'document'
            ? FileText
            : Paperclip;

    const canRead = category === 'pdf' || category === 'document' || category === 'bookmark' || category === 'code' || Boolean(leaf.sourceId);

    return (
      <div
        onClick={(e) => {
          if (canRead) {
            e.stopPropagation();
            setReadingLeafId(leaf.id);
          }
        }}
        className="flex items-center gap-3 rounded-[10px] border border-[var(--hairline)] bg-sunken/60 p-3 active:bg-sunken"
      >
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-paper text-[var(--accent-seal)] ring-1 ring-[var(--hairline)]">
          <Icon size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold text-ink">{leaf.title || filename}</div>
          <div className="mt-0.5 flex items-center gap-2 text-[12px] text-ink-muted">
            {formatLabel && <span>{formatLabel}</span>}
            {size > 0 && <span>{formatFileSize(size)}</span>}
            {url && <span className="truncate">{url.replace(/^https?:\/\//, '')}</span>}
          </div>
        </div>
        {canRead ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--accent-indigo-soft)] px-2.5 py-1 text-[12px] font-medium text-[var(--accent-indigo)]">
            <BookOpen size={12} />
            阅读
          </span>
        ) : url ? (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-paper text-ink-secondary ring-1 ring-[var(--hairline)]"
          >
            <ExternalLink size={14} />
          </a>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={`cure-mobile-prose ${variant === 'aside' ? 'cure-mobile-prose--aside' : ''}`}
      onClick={(e) => {
        const el = e.target as HTMLElement | null;
        const checkbox = el?.closest<HTMLInputElement>('input[data-task-index]');
        if (checkbox && onToggleTask) {
          e.stopPropagation();
          const idx = Number(checkbox.dataset.taskIndex);
          if (Number.isFinite(idx)) {
            haptic(8);
            onToggleTask(idx);
          }
          return;
        }
        const target = el?.closest<HTMLElement>('[data-wikilink]');
        if (target?.dataset.wikilink && onWikilinkClick) {
          e.stopPropagation();
          onWikilinkClick(target.dataset.wikilink);
        }
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

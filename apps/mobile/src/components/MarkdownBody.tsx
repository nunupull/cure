import { useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { BookOpen, ExternalLink, FileText, Film, Music, Paperclip } from 'lucide-react';
import {
  buildSourceBibliographyIndex,
  expandMarkdownTransclusions,
  extractInlineCitations,
  extractSubDeskTargetId,
  formatFileSize,
  parseLeafAssetData,
  parseVideoEmbedUrl,
  type Leaf
} from '@cure/core';
import { offlineVaultCache } from '../sync/offlineVaultCache';
import { useMobileStore } from '../store/mobileStore';
import { haptic } from '../utils/haptic';
import {
  ensureKatexLoaded,
  getLoadedKatex,
  hasMathDelimiters,
  replaceMathWithKatexHtml,
  subscribeKatexReady
} from '../utils/lazyKatex';
import { useOfflineBlobUrl } from '../utils/useOfflineBlobUrl';
import { MobileAudioPlayer } from './MobileAudioPlayer';
import { MobileSubDeskCard } from './MobileSubDeskCard';

const CALLOUT_LABELS: Record<string, string> = {
  note: '提示',
  tip: '建议',
  important: '要点',
  warning: '注意',
  caution: '警示'
};

function replaceCitationsWithChips(md: string): string {
  if (!md.includes('@')) return md;
  const clusters = extractInlineCitations(md);
  if (clusters.length === 0) return md;
  let out = md;
  for (let i = clusters.length - 1; i >= 0; i--) {
    const cl = clusters[i]!;
    const chips = cl.items
      .map((it) => {
        const pageMatch = /(?:p\.?|pp\.?|页|第)\s*(\d+)/i.exec(it.locator ?? '') ?? /^(\d+)$/.exec(it.locator ?? '');
        const pageAttr = pageMatch ? ` data-cite-page="${pageMatch[1]}"` : '';
        const escKey = it.citekey.replaceAll('"', '&quot;').replaceAll('<', '&lt;');
        const label = `@${it.citekey}${it.locator ? `, ${it.locator}` : ''}`
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;');
        return `<span class="cure-citation-chip" data-citekey="${escKey}"${pageAttr}>${label}</span>`;
      })
      .join(' ');
    out = `${out.slice(0, cl.index)}${chips}${out.slice(cl.index + cl.length)}`;
  }
  return out;
}

const EMPTY_LEAVES: Leaf[] = [];

export function renderMobileMarkdownHtml(
  md: string,
  katexMod = getLoadedKatex(),
  transclusionCtx?: { leaves: ReadonlyArray<Leaf>; currentLeafId?: string | null }
): string {
  const expandedMd =
    transclusionCtx && md.includes('![[')
      ? expandMarkdownTransclusions(md, transclusionCtx.leaves, {
          currentLeafId: transclusionCtx.currentLeafId ?? null,
          shiftHeadings: 1
        })
      : md;
  const withInlineBlobs = expandedMd.replace(
    /!\[([^\]]*)\]\(cure-blob:\/\/vault\/([a-f0-9]{64})\)/gi,
    (_m, alt: string, sha: string) => {
      const escAlt = alt.replaceAll('"', '&quot;').replaceAll('<', '&lt;');
      return `<img data-cure-blob="${sha.toLowerCase()}" alt="${escAlt}" class="my-2 max-h-[280px] w-full rounded-[10px] object-cover ring-1 ring-[var(--hairline)]" />`;
    }
  );
  const withMath = replaceMathWithKatexHtml(withInlineBlobs, katexMod);
  const withMark = withMath.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');
  const withCitations = replaceCitationsWithChips(withMark);
  const withWiki = withCitations.replace(
    /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g,
    (_m, target: string, alias?: string) => {
      const cleanTarget = target.trim();
      const label = (alias ?? cleanTarget).trim();
      const escAttr = cleanTarget.replaceAll('"', '&quot;').replaceAll('<', '&lt;');
      const escLabel = label.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      return `<span class="cure-wikilink" data-wikilink="${escAttr}">${escLabel}</span>`;
    }
  );
  let taskIdx = 0;
  const raw = (marked.parse(withWiki, { async: false, breaks: true, gfm: true }) as string)
    .replace(
      /<blockquote>\s*<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:<br\s*\/?>|\s*)([\s\S]*?)<\/blockquote>/gi,
      (_m, kindRaw: string, bodyHtml: string) => {
        const kind = kindRaw.toLowerCase();
        const label = CALLOUT_LABELS[kind] ?? '提示';
        return `<div class="cure-callout" data-callout="${kind}"><div class="cure-callout-title">${label}</div><p>${bodyHtml}</div>`;
      }
    )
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
  if (typeof DOMPurify?.sanitize === 'function') {
    return DOMPurify.sanitize(raw, {
      ADD_TAGS: ['span', 'div', 'svg', 'path', 'line', 'rect', 'g'],
      ADD_ATTR: [
        'data-wikilink',
        'data-citekey',
        'data-cite-page',
        'data-task-index',
        'data-checked',
        'data-cure-blob',
        'data-callout',
        'target',
        'rel',
        'style',
        'aria-hidden',
        'viewBox',
        'd',
        'preserveAspectRatio'
      ]
    });
  }
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\son\w+\s*=\s*"[^"]*"/gi, '')
    .replace(/javascript:/gi, '');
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
  const ensureBlobCachedOffline = useMobileStore((s) => s.ensureBlobCachedOffline);
  const connectionMode = useMobileStore((s) => s.connectionMode);
  const setLightboxImage = useMobileStore((s) => s.setLightboxImage);
  const setReadingLeafId = useMobileStore((s) => s.setReadingLeafId);
  const hasTransclusion = Boolean(leaf.contentMd?.includes('![['));
  const vaultLeaves = useMobileStore((s) => (hasTransclusion ? s.leaves : EMPTY_LEAVES));

  const proseRef = useRef<HTMLDivElement | null>(null);
  const [katexTick, setKatexTick] = useState(0);

  const subDeskTargetId = useMemo(() => extractSubDeskTargetId(leaf), [leaf]);
  const asset = useMemo(
    () => (leaf.kind === 'asset' && !subDeskTargetId ? parseLeafAssetData(leaf.widgetData) : null),
    [leaf.kind, leaf.widgetData, subDeskTargetId]
  );

  const needsOfflineMediaUrl = Boolean(
    asset?.blobId &&
      (asset.assetType === 'image' || asset.assetType === 'audio' || asset.assetType === 'video')
  );
  const offlineMediaUrl = useOfflineBlobUrl(needsOfflineMediaUrl ? asset?.blobId ?? '' : '', {
    mime: asset?.mime,
    filename: asset?.filename,
    enabled: needsOfflineMediaUrl
  });

  const expandedMarkdown = useMemo(
    () =>
      hasTransclusion
        ? expandMarkdownTransclusions(leaf.contentMd || '', vaultLeaves, {
            currentLeafId: leaf.id,
            shiftHeadings: 1
          })
        : leaf.contentMd || '',
    [hasTransclusion, leaf.contentMd, leaf.id, vaultLeaves]
  );

  const mdNeedsMath = useMemo(() => hasMathDelimiters(expandedMarkdown), [expandedMarkdown]);
  useEffect(() => {
    if (!mdNeedsMath || getLoadedKatex()) return;
    const unsub = subscribeKatexReady(() => setKatexTick((n) => n + 1));
    void ensureKatexLoaded();
    return unsub;
  }, [mdNeedsMath]);

  const html = useMemo(
    () => renderMobileMarkdownHtml(expandedMarkdown, getLoadedKatex()),
    [expandedMarkdown, katexTick]
  );

  // Hydrate inline `![alt](cure-blob://vault/<sha256>)` images (including inside transcluded cards) via IndexedDB CAS Object URLs
  useEffect(() => {
    const root = proseRef.current;
    if (!root || !html.includes('data-cure-blob=')) return;
    const imgs = [...root.querySelectorAll<HTMLImageElement>('img[data-cure-blob]')];
    if (imgs.length === 0) return;

    let cancelled = false;
    const allocatedUrls: string[] = [];

    for (const img of imgs) {
      const blobId = (img.dataset.cureBlob ?? '').trim().toLowerCase();
      if (!blobId) continue;
      void (async () => {
        try {
          const local = await offlineVaultCache.getBlob(blobId);
          const rec = local ?? (await ensureBlobCachedOffline(blobId, { mime: 'image/png' }));
          if (!rec || cancelled) return;
          const copy = new Uint8Array(rec.bytes.byteLength);
          copy.set(rec.bytes);
          const objUrl = URL.createObjectURL(new Blob([copy], { type: rec.mime || 'image/png' }));
          allocatedUrls.push(objUrl);
          img.src = objUrl;
        } catch {
          // leave unloaded placeholder cleanly if offline & uncached
        }
      })();
    }

    return () => {
      cancelled = true;
      for (const u of allocatedUrls) URL.revokeObjectURL(u);
    };
  }, [html, leaf.contentMd, connectionMode, ensureBlobCachedOffline]);

  if (subDeskTargetId) {
    const caption =
      typeof leaf.widgetData?.caption === 'string' ? leaf.widgetData.caption : undefined;
    return (
      <MobileSubDeskCard
        targetDeskId={subDeskTargetId}
        fallbackTitle={leaf.title}
        caption={caption}
      />
    );
  }

  if (leaf.kind === 'asset' && asset) {
    const category = asset.assetType;
    const blobId = asset.blobId ?? '';
    const filename = asset.filename ?? leaf.title ?? '附件';
    const size = asset.size ?? 0;
    const url = asset.url ?? '';
    const formatLabel = asset.formatLabel ?? '';
    const embed = url ? parseVideoEmbedUrl(url) : null;
    const canStreamUnencryptedLanOrCloud = Boolean(
      blobId && connectionMode === 'lan'
    );
    const mediaSrc = offlineMediaUrl ?? (canStreamUnencryptedLanOrCloud ? resolveBlobUrl(blobId) : null);

    if (category === 'image' && mediaSrc) {
      return (
        <div className="space-y-2">
          <img
            src={mediaSrc}
            alt={leaf.title || filename}
            loading="lazy"
            onClick={(e) => {
              e.stopPropagation();
              setLightboxImage({ src: mediaSrc, title: leaf.title || filename, leafId: leaf.id });
            }}
            className="max-h-[300px] w-full cursor-zoom-in rounded-[10px] object-cover ring-1 ring-[var(--hairline)]"
          />
          {leaf.title && leaf.title !== filename && (
            <div className="text-[13px] font-medium text-ink-secondary">{leaf.title}</div>
          )}
        </div>
      );
    }

    if (category === 'audio' && mediaSrc) {
      const fallbackDur =
        typeof leaf.widgetData?.durationSec === 'number' ? leaf.widgetData.durationSec : undefined;
      return (
        <MobileAudioPlayer
          src={mediaSrc}
          title={leaf.title || filename}
          fallbackDurationSec={fallbackDur}
        />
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

    if (category === 'video' && mediaSrc) {
      return (
        <div className="space-y-2" onClick={(e) => e.stopPropagation()}>
          <video
            controls
            playsInline
            preload="metadata"
            src={mediaSrc}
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

    const canRead =
      category === 'pdf' ||
      category === 'document' ||
      category === 'bookmark' ||
      category === 'code' ||
      Boolean(leaf.sourceId);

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
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-paper text-ink-secondary ring-1 ring-[var(--hairline)]"
          >
            <ExternalLink size={14} />
          </a>
        ) : null}
      </div>
    );
  }

  return (
    <div
      ref={proseRef}
      className={`cure-mobile-prose ${variant === 'aside' ? 'cure-mobile-prose--aside' : ''}`}
      onClick={(e) => {
        const el = e.target as HTMLElement | null;
        const inlineImg = el?.closest<HTMLImageElement>('img[data-cure-blob]');
        if (inlineImg?.src) {
          e.stopPropagation();
          setLightboxImage({
            src: inlineImg.src,
            title: inlineImg.alt || leaf.title || '图片',
            leafId: leaf.id
          });
          return;
        }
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
        const citeChip = el?.closest<HTMLElement>('[data-citekey]');
        if (citeChip?.dataset.citekey) {
          e.stopPropagation();
          const state = useMobileStore.getState();
          const bibHit = buildSourceBibliographyIndex(state.sources).get(
            citeChip.dataset.citekey.toLowerCase()
          );
          if (bibHit) {
            haptic(8);
            const pg = citeChip.dataset.citePage ? Number(citeChip.dataset.citePage) : null;
            state.openSourceReader(bibHit.source.id, Number.isFinite(pg) ? pg : null);
          } else {
            state.showBanner({ message: `未找到题录 @${citeChip.dataset.citekey}` });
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

import { useEffect, useMemo, useRef } from 'react';
import { useVaultStore } from '../store/vaultStore';
import './editorAcademic.css';
import { containsMathSyntax, useKatexReady } from './katexRenderer';
import { markdownToHtml } from './markdownCodec';
import { navigateToCitation } from './transclusionAndCitationBridge';
import { isElectronRuntime, navigateToWikiLink, resolveBrowserBlobUrl } from './wikiLinkUtils';

/**
 * Zero-EditorView static preview for resting Desk cards.
 * Eliminates `getSelection()` reflows and ProseMirror plugin overhead when hundreds
 * of cards live on the same Desk. Renders offline KaTeX math, GFM tables, GFM callouts,
 * live `![[卡片#小节]]` transclusions, `[@citekey, p. N]` citations, inline `cure-blob://`
 * figures, and clickable `[[卡片#小节|别名]]` WikiLinks safely.
 */
interface StaticLeafViewProps {
  markdown: string;
  variant?: 'card' | 'aside' | 'large';
  leafId?: string;
}

export function StaticLeafView({ markdown, variant = 'card', leafId }: StaticLeafViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const hasMath = useMemo(
    () => variant !== 'large' && containsMathSyntax(markdown),
    [markdown, variant]
  );
  const hasTransclusion = variant !== 'large' && markdown.includes('![[');
  const katexReady = useKatexReady(hasMath);

  useEffect(() => {
    if (hasTransclusion && !useVaultStore.getState().allLeavesLoaded) {
      void useVaultStore.getState().ensureAllLeavesLoaded();
    }
  }, [hasTransclusion]);

  // Zero cross-card subscription cost unless this specific card actually uses `![[...]]` transclusion
  const transclusionEpoch = useVaultStore((s) => {
    if (!hasTransclusion) return 0;
    let sum = s.leaves.size;
    for (const l of s.leaves.values()) {
      if (l.deletedAtHlc === null) sum = (sum + l.updatedAt) % 1_000_000_007;
    }
    return sum;
  });

  const html = useMemo(() => {
    const trimmed = markdown.trim();
    if (!trimmed) return '';
    if (variant === 'large') {
      const firstLine = trimmed.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
      return firstLine.replace(/^#{1,6}\s+/, '').replace(/[*_`~]/g, '');
    }
    const raw = markdownToHtml(trimmed, {
      renderStaticEnhancements: true,
      transclusionContext: hasTransclusion
        ? {
            leaves: useVaultStore.getState().leaves,
            currentLeafId: leafId ?? null,
            ancestorLeafIds: leafId ? new Set([leafId]) : undefined,
            depth: 0,
            maxDepth: 3
          }
        : undefined
    });
    return raw
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/href\s*=\s*"[^"]*"/gi, 'data-static-link="true"');
  }, [markdown, variant, katexReady, hasTransclusion, transclusionEpoch, leafId]);

  useEffect(() => {
    if (isElectronRuntime() || !html || !containerRef.current) return;
    const imgs = containerRef.current.querySelectorAll<HTMLImageElement>('img[data-cure-blob-id]');
    if (imgs.length === 0) return;
    let cancelled = false;
    imgs.forEach((img) => {
      const blobId = img.getAttribute('data-cure-blob-id');
      const mime = img.getAttribute('data-cure-blob-mime') || 'image/png';
      if (!blobId) return;
      void resolveBrowserBlobUrl(blobId, mime).then((url) => {
        if (!cancelled && url) img.src = url;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [html]);

  if (variant === 'large') {
    return (
      <div
        className="flex h-full w-full items-center justify-center p-4 text-center font-semibold leading-snug text-ink"
        style={{ fontSize: 32, fontFamily: 'var(--font-heading, var(--font-reading))' }}
      >
        <span className="line-clamp-4">{html || '未命名卡片'}</span>
      </div>
    );
  }

  if (!html) {
    return (
      <div className="cure-prose cure-prose--card text-ink-faint select-none">
        双击开始书写…
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={
        variant === 'aside'
          ? 'cure-prose cure-prose--aside pointer-events-none select-none'
          : 'cure-prose cure-prose--card pointer-events-none select-none'
      }
      onPointerDown={(e) => {
        const t = e.target as HTMLElement | null;
        if (t?.closest('[data-wikilink]') || t?.closest('[data-citekey]')) {
          e.stopPropagation();
        }
      }}
      onClick={(e) => {
        const t = e.target as HTMLElement | null;
        const citeEl = t?.closest<HTMLElement>('[data-citekey]');
        if (citeEl?.dataset.citekey) {
          e.stopPropagation();
          void navigateToCitation(citeEl.dataset.citekey, citeEl.dataset.citeLocator);
          return;
        }
        const el = t?.closest<HTMLElement>('[data-wikilink]');
        if (!el) return;
        e.stopPropagation();
        const target = el.dataset.wikilink;
        if (target) void navigateToWikiLink(target);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const t = e.target as HTMLElement | null;
        const citeEl = t?.closest<HTMLElement>('[data-citekey]');
        if (citeEl?.dataset.citekey) {
          e.preventDefault();
          e.stopPropagation();
          void navigateToCitation(citeEl.dataset.citekey, citeEl.dataset.citeLocator);
          return;
        }
        const el = t?.closest<HTMLElement>('[data-wikilink]');
        if (!el) return;
        e.preventDefault();
        e.stopPropagation();
        const target = el.dataset.wikilink;
        if (target) void navigateToWikiLink(target);
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

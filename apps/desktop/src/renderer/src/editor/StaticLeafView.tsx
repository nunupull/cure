import { useEffect, useMemo, useRef } from 'react';
import { useVaultStore } from '../store/vaultStore';
import './editorAcademic.css';
import { containsMathSyntax, useKatexReady } from './katexRenderer';
import { markdownToHtml } from './markdownCodec';
import { navigateToCitation } from './transclusionAndCitationBridge';
import { isElectronRuntime, navigateToWikiLink, resolveBrowserBlobUrl } from './wikiLinkUtils';

/**
 * Zero-EditorView static preview for resting Desk cards and resting Manuscript sections/asides.
 * Eliminates `getSelection()` reflows, ProseMirror plugin overhead, and eager `Y.Doc` hydration
 * when hundreds of cards live on the same Desk or Continuous Manuscript.
 */
export interface StaticLeafViewProps {
  markdown: string;
  variant?: 'card' | 'aside' | 'manuscript' | 'large';
  leafId?: string;
  placeholder?: string;
  interactive?: boolean;
  onActivateEdit?: (coords?: { clientX: number; clientY: number }) => void;
}

export function StaticLeafView({
  markdown,
  variant = 'card',
  leafId,
  placeholder,
  interactive = false,
  onActivateEdit
}: StaticLeafViewProps) {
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

  const proseVariantClass =
    variant === 'aside'
      ? 'cure-prose cure-prose--aside'
      : variant === 'manuscript'
        ? 'cure-prose'
        : 'cure-prose cure-prose--card';

  const isClickableStream = interactive || variant === 'manuscript';

  if (!html) {
    return (
      <div
        role={isClickableStream && onActivateEdit ? 'textbox' : undefined}
        tabIndex={isClickableStream && onActivateEdit ? 0 : undefined}
        aria-label={placeholder ?? '空白段落，点击开始书写'}
        onClick={(e) => {
          if (onActivateEdit) onActivateEdit({ clientX: e.clientX, clientY: e.clientY });
        }}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && onActivateEdit) {
            e.preventDefault();
            onActivateEdit();
          }
        }}
        className={`${proseVariantClass} ${isClickableStream ? 'cursor-text' : 'select-none'} text-ink-faint`}
      >
        {placeholder ?? (isClickableStream ? '点击开始书写…' : '双击开始书写…')}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      tabIndex={isClickableStream && onActivateEdit ? 0 : undefined}
      className={
        isClickableStream
          ? `${proseVariantClass} cursor-text`
          : `${proseVariantClass} pointer-events-none select-none`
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
        if (el?.dataset.wikilink) {
          e.stopPropagation();
          void navigateToWikiLink(el.dataset.wikilink);
          return;
        }
        if (onActivateEdit) {
          const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
          if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
          onActivateEdit({ clientX: e.clientX, clientY: e.clientY });
        }
      }}
      onKeyDown={(e) => {
        const t = e.target as HTMLElement | null;
        if (e.key === 'Enter' || e.key === ' ') {
          const citeEl = t?.closest<HTMLElement>('[data-citekey]');
          if (citeEl?.dataset.citekey) {
            e.preventDefault();
            e.stopPropagation();
            void navigateToCitation(citeEl.dataset.citekey, citeEl.dataset.citeLocator);
            return;
          }
          const el = t?.closest<HTMLElement>('[data-wikilink]');
          if (el?.dataset.wikilink) {
            e.preventDefault();
            e.stopPropagation();
            void navigateToWikiLink(el.dataset.wikilink);
            return;
          }
          if (e.key === 'Enter' && onActivateEdit) {
            e.preventDefault();
            onActivateEdit();
          }
        }
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

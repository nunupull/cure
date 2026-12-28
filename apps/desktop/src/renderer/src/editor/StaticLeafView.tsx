import { useEffect, useMemo, useRef } from 'react';
import { extractTransclusionTokens, parseWikiLinkTarget } from '@cure/core';
import { useVaultStore } from '../store/vaultStore';
import { getSyncedVaultRelationIndex } from '../store/vault/vaultRuntime';
import './editorAcademic.css';
import { containsMathSyntax, useKatexReady } from './katexRenderer';
import { markdownToHtml } from './markdownCodec';
import {
  navigateToCitation,
  normalizeTransclusionRaw,
  syncCitationTooltipIndex
} from './transclusionAndCitationBridge';
import {
  escapeHtmlAttr,
  isElectronRuntime,
  navigateToWikiLink,
  resolveBrowserBlobUrl
} from './wikiLinkUtils';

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
  const hasCitation = variant !== 'large' && markdown.includes('@');
  const katexReady = useKatexReady(hasMath);
  const directTransclusionTargets = useMemo(
    () => (hasTransclusion ? extractTransclusionTokens(markdown).map((t) => t.title.trim()) : []),
    [hasTransclusion, markdown]
  );

  useEffect(() => {
    if (hasTransclusion && !useVaultStore.getState().allLeavesLoaded) {
      void useVaultStore.getState().ensureAllLeavesLoaded();
    }
  }, [hasTransclusion]);

  // O(k) targeted revision signature over only the transcluded leaf DAG (maxDepth <= 3), never O(10,000)
  const transclusionSig = useVaultStore((s) => {
    if (!hasTransclusion || directTransclusionTargets.length === 0) return '';
    const idx = getSyncedVaultRelationIndex(s.leaves);
    const queue: Array<{ key: string; depth: number }> = directTransclusionTargets.map((key) => ({
      key,
      depth: 1
    }));
    const seen = new Set<string>();
    const stamps: string[] = [];
    while (queue.length > 0 && stamps.length < 16) {
      const cur = queue.shift()!;
      const target = !cur.key
        ? (leafId ? s.leaves.get(leafId) : undefined)
        : (s.leaves.get(cur.key) ?? idx.resolveTitle(cur.key));
      if (!target || target.deletedAtHlc !== null || seen.has(target.id)) continue;
      seen.add(target.id);
      stamps.push(`${target.id}:${target.updatedAt}`);
      if (cur.depth < 3 && target.contentMd.includes('![[')) {
        for (const sub of extractTransclusionTokens(target.contentMd)) {
          queue.push({ key: sub.title.trim(), depth: cur.depth + 1 });
        }
      }
    }
    return stamps.join('|');
  });

  const sourcesCount = useVaultStore((s) => (hasCitation ? s.sources.size : 0));

  const html = useMemo(() => {
    const trimmed = markdown.trim();
    if (!trimmed) return '';
    if (variant === 'large') {
      const firstLine = trimmed.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
      return firstLine.replace(/^#{1,6}\s+/, '').replace(/[*_`~]/g, '');
    }
    if (hasCitation) {
      syncCitationTooltipIndex(useVaultStore.getState().sources.values());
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
      .replace(/href\s*=\s*"([^"]*)"/gi, (_m, rawHref: string) => {
        const decoded = rawHref.replaceAll('&amp;', '&').trim();
        if (/^(?:https?:|mailto:)/i.test(decoded)) {
          const safe = escapeHtmlAttr(decoded);
          return `data-external-href="${safe}" role="link" tabindex="0" class="cure-external-link" title="${safe}"`;
        }
        return 'data-static-link="true"';
      });
  }, [markdown, variant, katexReady, hasTransclusion, transclusionSig, hasCitation, sourcesCount, leafId]);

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
        onClick={() => {
          if (onActivateEdit) onActivateEdit();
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
        if (
          t?.closest('[data-wikilink]') ||
          t?.closest('[data-citekey]') ||
          t?.closest('[data-external-href]') ||
          t?.closest('[data-edit-host]')
        ) {
          e.stopPropagation();
        }
      }}
      onClick={(e) => {
        const t = e.target as HTMLElement | null;
        if (t?.closest('[data-edit-host]')) {
          e.stopPropagation();
          onActivateEdit?.();
          return;
        }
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
        const extEl = t?.closest<HTMLElement>('[data-external-href]');
        if (extEl?.dataset.externalHref) {
          e.stopPropagation();
          window.open(extEl.dataset.externalHref, '_blank', 'noopener,noreferrer');
          return;
        }
        const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
        if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
        const transBox = t?.closest<HTMLElement>('.cure-transclusion[data-cure-transclusion]');
        if (transBox) {
          const rawTrans = normalizeTransclusionRaw(transBox.dataset.cureTransclusion ?? '');
          const parts = parseWikiLinkTarget(rawTrans);
          const jumpTarget = parts.section ? `${parts.title}#${parts.section}` : parts.title;
          if (jumpTarget) {
            e.stopPropagation();
            void navigateToWikiLink(jumpTarget);
            return;
          }
        }
        if (onActivateEdit) {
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
          const extEl = t?.closest<HTMLElement>('[data-external-href]');
          if (extEl?.dataset.externalHref) {
            e.preventDefault();
            e.stopPropagation();
            window.open(extEl.dataset.externalHref, '_blank', 'noopener,noreferrer');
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

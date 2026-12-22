import { useMemo } from 'react';
import { marked } from 'marked';
import { toast } from 'sonner';
import { useUiStore } from '../store/uiStore';
import { useVaultStore } from '../store/vaultStore';
import { desktopApi } from '../store/api';

/**
 * Zero-EditorView static preview for resting Desk cards.
 * Eliminates `getSelection()` reflows and ProseMirror plugin overhead when hundreds
 * of cards live on the same Desk. Strips dangerous links/attributes cleanly while
 * allowing single-click jump on `[[wikilink]]` targets.
 */
interface StaticLeafViewProps {
  markdown: string;
  variant?: 'card' | 'aside' | 'large';
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function injectWikiLinks(md: string): string {
  // Split out fenced code blocks and inline code spans so literal `[[...]]` in code stays untouched
  const segments = md.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      return seg.replace(/\[\[([^\[\]\n]+)\]\]/g, (_match, inner: string) => {
        const [rawTarget, rawAlias] = inner.split('|');
        const target = (rawTarget ?? '').trim();
        if (!target) return _match;
        const label = (rawAlias ?? rawTarget ?? '').trim() || target;
        const safeTarget = escapeHtmlAttr(target);
        const safeLabel = escapeHtmlAttr(label);
        return `<span class="cure-wikilink" data-wikilink="${safeTarget}" role="link" tabindex="0" title="跳转至卡片：${safeTarget}">${safeLabel}</span>`;
      });
    })
    .join('');
}

async function jumpToWikiLink(target: string): Promise<void> {
  const needle = target.trim().toLowerCase();
  if (!needle) return;
  const vs = useVaultStore.getState();
  const ui = useUiStore.getState();
  let matched = [...vs.leaves.values()].find((l) => l.title.trim().toLowerCase() === needle);
  if (!matched) {
    const hits = await desktopApi.searchLeaves(target.trim(), 10).catch(() => []);
    const exact = hits.find((h) => h.title.trim().toLowerCase() === needle);
    if (exact) {
      await vs.jumpToLeafLocation(exact.leafId);
      return;
    }
  }
  if (!matched) {
    toast(`未找到卡片「${target}」`, {
      action: ui.activeDeskId
        ? {
            label: '新建',
            onClick: () => {
              const deskId = useUiStore.getState().activeDeskId;
              if (!deskId) return;
              const { placement } = vs.createLeafOnDesk(deskId, {
                initialMd: `## ${target}\n\n`,
                focus: true
              });
              ui.selectSinglePlacement(placement.id);
              ui.requestScrollToPlacement(placement.id);
            }
          }
        : undefined
    });
    return;
  }

  await vs.jumpToLeafLocation(matched.id);
}

export function StaticLeafView({ markdown, variant = 'card' }: StaticLeafViewProps) {
  const html = useMemo(() => {
    const trimmed = markdown.trim();
    if (!trimmed) return '';
    if (variant === 'large') {
      const firstLine = trimmed.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
      const plain = firstLine.replace(/^#{1,6}\s+/, '').replace(/[*_`~]/g, '');
      return plain;
    }
    const withLinks = injectWikiLinks(trimmed);
    const withMark = withLinks.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');
    const raw = marked.parse(withMark, { async: false, gfm: true, breaks: true }) as string;
    // Strip dangerous protocols / scripts defensively (in addition to strict CSP)
    return raw
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/href\s*=\s*"[^"]*"/gi, 'data-static-link="true"');
  }, [markdown, variant]);

  if (variant === 'large') {
    return (
      <div
        className="flex h-full w-full items-center justify-center p-4 text-center font-semibold leading-snug text-ink"
        style={{ fontSize: 32, fontFamily: 'var(--font-reading)' }}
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
      className={
        variant === 'aside'
          ? 'cure-prose cure-prose--aside pointer-events-none select-none'
          : 'cure-prose cure-prose--card pointer-events-none select-none'
      }
      onPointerDown={(e) => {
        if ((e.target as HTMLElement | null)?.closest('[data-wikilink]')) {
          e.stopPropagation();
        }
      }}
      onClick={(e) => {
        const el = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-wikilink]');
        if (!el) return;
        e.stopPropagation();
        const target = el.dataset.wikilink;
        if (target) jumpToWikiLink(target);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const el = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-wikilink]');
        if (!el) return;
        e.preventDefault();
        e.stopPropagation();
        const target = el.dataset.wikilink;
        if (target) jumpToWikiLink(target);
      }}
      // Sanitized HTML rendered under strict CSP
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

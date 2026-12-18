import { useMemo } from 'react';
import { marked } from 'marked';

/**
 * Zero-EditorView static preview for resting Desk cards.
 * Eliminates `getSelection()` reflows and ProseMirror plugin overhead when hundreds
 * of cards live on the same Desk. Strips links/interactive attributes cleanly.
 */
interface StaticLeafViewProps {
  markdown: string;
  variant?: 'card' | 'aside' | 'large';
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
    const withMark = trimmed.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');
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
      // Sanitized HTML rendered under strict CSP
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

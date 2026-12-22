import { useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { Download, ExternalLink, FileText, Globe } from 'lucide-react';
import { toast } from 'sonner';
import {
  HIGHLIGHT_COLOR_LIST,
  getSourceKindBadge,
  type Annotation,
  type HighlightColor,
  type Source
} from '@cure/core';
import { desktopApi, isElectronEnv } from '../../store/api';

const HL_VAR: Record<HighlightColor, string> = {
  amber: 'var(--hl-amber)',
  rose: 'var(--hl-rose)',
  moss: 'var(--hl-moss)',
  lake: 'var(--hl-lake)',
  plum: 'var(--hl-plum)'
};

function collectTextSegments(root: HTMLElement): {
  segments: Array<{ node: Text; start: number; end: number }>;
  full: string;
} {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: Array<{ node: Text; start: number; end: number }> = [];
  let full = '';
  let cur: Node | null;
  while ((cur = walker.nextNode())) {
    const text = cur.nodeValue ?? '';
    if (!text) continue;
    segments.push({ node: cur as Text, start: full.length, end: full.length + text.length });
    full += text;
  }
  return { segments, full };
}

function getBoundaryTextOffset(root: HTMLElement, container: Node, offset: number): number {
  const probe = document.createRange();
  probe.setStart(root, 0);
  probe.setEnd(container, offset);
  return (probe.cloneContents().textContent ?? '').length;
}

function applyQuoteHighlights(
  root: HTMLElement,
  annotations: Annotation[],
  activeId: string | null,
  onSelect: (id: string) => void
): void {
  // Unwrap previous marks first
  for (const old of [...root.querySelectorAll('mark[data-cure-ann]')]) {
    const parent = old.parentNode;
    if (!parent) continue;
    while (old.firstChild) parent.insertBefore(old.firstChild, old);
    parent.removeChild(old);
    parent.normalize();
  }

  for (const ann of annotations) {
    const rawNeedle = ann.quote.trim();
    if (rawNeedle.length < 2) continue;

    // Collect text nodes and their offsets inside concatenated textContent
    const { segments, full } = collectTextSegments(root);
    const candidates = rawNeedle.includes('\n')
      ? [rawNeedle, rawNeedle.replace(/\r?\n+/g, '')]
      : [rawNeedle];

    let matchStart = -1;
    let matchedLen = 0;
    for (const needle of candidates) {
      if (needle.length < 2) continue;
      if (ann.anchorPrefix && ann.anchorSuffix) {
        const withBoth = `${ann.anchorPrefix}${needle}${ann.anchorSuffix}`;
        const bIdx = full.indexOf(withBoth);
        if (bIdx !== -1) {
          matchStart = bIdx + ann.anchorPrefix.length;
          matchedLen = needle.length;
          break;
        }
      }
      if (ann.anchorPrefix) {
        const withPrefix = `${ann.anchorPrefix}${needle}`;
        const pIdx = full.indexOf(withPrefix);
        if (pIdx !== -1) {
          matchStart = pIdx + ann.anchorPrefix.length;
          matchedLen = needle.length;
          break;
        }
      }
      if (ann.anchorSuffix) {
        const withSuffix = `${needle}${ann.anchorSuffix}`;
        const sIdx = full.indexOf(withSuffix);
        if (sIdx !== -1) {
          matchStart = sIdx;
          matchedLen = needle.length;
          break;
        }
      }
      const idx = full.indexOf(needle);
      if (idx !== -1) {
        matchStart = idx;
        matchedLen = needle.length;
        break;
      }
    }
    if (matchStart === -1 || matchedLen === 0) continue;
    const matchEnd = matchStart + matchedLen;
    const isActive = ann.id === activeId;
    const cssColor = HL_VAR[ann.color] ?? 'var(--hl-amber)';

    // Wrap overlapping text node slices in reverse order so offsets stay valid
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i]!;
      const overlapStart = Math.max(seg.start, matchStart);
      const overlapEnd = Math.min(seg.end, matchEnd);
      if (overlapStart >= overlapEnd) continue;
      const localStart = overlapStart - seg.start;
      const localEnd = overlapEnd - seg.start;
      const range = document.createRange();
      range.setStart(seg.node, localStart);
      range.setEnd(seg.node, localEnd);
      const mark = document.createElement('mark');
      mark.dataset.cureAnn = ann.id;
      mark.style.backgroundColor = `color-mix(in oklch, ${cssColor} ${isActive ? '48%' : '30%'}, transparent)`;
      mark.style.color = 'inherit';
      mark.style.borderRadius = '2px';
      mark.style.cursor = 'pointer';
      if (isActive) {
        mark.style.boxShadow = '0 0 0 2px var(--accent-seal)';
      }
      mark.addEventListener('click', (e) => {
        e.stopPropagation();
        onSelect(ann.id);
      });
      try {
        range.surroundContents(mark);
      } catch {
        // Ignore split failures across exotic DOM boundaries
      }
    }
  }
}

export function WebArticleReader({
  source,
  annotations,
  activeAnnotationId,
  onCreateHighlight,
  onSelectAnnotation
}: {
  source: Source;
  annotations: Annotation[];
  activeAnnotationId: string | null;
  onCreateHighlight: (payload: {
    quote: string;
    anchorPrefix: string;
    anchorSuffix: string;
    color: HighlightColor;
  }) => void;
  onSelectAnnotation: (id: string) => void;
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [pending, setPending] = useState<{
    quote: string;
    anchorPrefix: string;
    anchorSuffix: string;
    x: number;
    y: number;
  } | null>(null);

  const safeHtml = useMemo(() => {
    const raw =
      source.contentHtml.trim() ||
      (marked.parse(source.contentMd || '', { async: false }) as string);
    return DOMPurify.sanitize(raw, {
      FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input'],
      FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'style']
    });
  }, [source.id, source.contentHtml, source.contentMd]);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    el.innerHTML = safeHtml;
    applyQuoteHighlights(el, annotations, activeAnnotationId, onSelectAnnotation);
    if (activeAnnotationId) {
      const target = el.querySelector<HTMLElement>(`mark[data-cure-ann="${CSS.escape(activeAnnotationId)}"]`);
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [safeHtml, annotations, activeAnnotationId, onSelectAnnotation]);

  const handleMouseUp = (): void => {
    const el = bodyRef.current;
    const sel = window.getSelection();
    if (!el || !sel || sel.isCollapsed) {
      setPending(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!el.contains(range.commonAncestorContainer)) return;
    const { full } = collectTextSegments(el);
    let rawStart = getBoundaryTextOffset(el, range.startContainer, range.startOffset);
    let rawEnd = getBoundaryTextOffset(el, range.endContainer, range.endOffset);
    if (rawEnd < rawStart) {
      const tmp = rawStart;
      rawStart = rawEnd;
      rawEnd = tmp;
    }
    const rawSlice = full.slice(rawStart, rawEnd);
    const quote = rawSlice.trim();
    if (quote.length < 2) {
      setPending(null);
      return;
    }
    const leadTrim = rawSlice.length - rawSlice.trimStart().length;
    const start = rawStart + leadTrim;
    const end = start + quote.length;
    const anchorPrefix = start > 0 ? full.slice(Math.max(0, start - 24), start) : '';
    const anchorSuffix = full.slice(end, end + 24);
    const rect = range.getBoundingClientRect();
    setPending({
      quote,
      anchorPrefix,
      anchorSuffix,
      x: Math.max(120, Math.min(window.innerWidth - 120, rect.left + rect.width / 2)),
      y: Math.max(60, rect.top - 42)
    });
  };

  const isWide = source.kind === 'spreadsheet';
  const badge = getSourceKindBadge(source.kind, source.title);

  const handleOpenOriginal = async (): Promise<void> => {
    if (!source.blobId) return;
    const res = await desktopApi.openBlobExternal({
      blobId: source.blobId,
      filename: source.siteName || source.title
    });
    if (!res.ok) toast.error(res.error || '无法调用系统应用打开原文件');
  };

  const handleExportOriginal = async (): Promise<void> => {
    if (!source.blobId) return;
    const res = await desktopApi.exportBlobFile({
      blobId: source.blobId,
      filename: source.siteName || source.title
    });
    if (res.saved) toast.success('已导出原文件');
  };

  return (
    <div className="cure-manuscript-scroll relative h-full w-full bg-paper">
      <article className={`mx-auto w-full px-8 pt-10 pb-28 ${isWide ? 'max-w-[960px]' : 'max-w-[700px]'}`}>
        <header className="mb-8 border-b border-[var(--hairline)] pb-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-muted">
              {source.kind === 'web' ? <Globe size={13} /> : <FileText size={13} />}
              <span className="rounded bg-sunken px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-ink-secondary">
                {badge}
              </span>
              <span>{source.siteName || (source.kind === 'web' ? '网页剪藏' : '本地文档')}</span>
              {source.author && <span>· {source.author}</span>}
              {source.pageCount > 1 && <span className="cure-tabular">· {source.pageCount} 页/节</span>}
              {source.url && /^https?:\/\//i.test(source.url) && !source.url.includes('offline.local') && !source.url.includes('local.document') && (
                <a
                  href={source.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-0.5 text-[var(--accent-indigo)] hover:underline"
                >
                  原网页
                  <ExternalLink size={11} />
                </a>
              )}
            </div>
            {source.blobId && (
              <div className="flex items-center gap-1.5 text-[11.5px]">
                {isElectronEnv && (
                  <button
                    type="button"
                    onClick={() => void handleOpenOriginal()}
                    className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-0.5 text-ink-secondary"
                  >
                    <ExternalLink size={11.5} />
                    系统打开原文件
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleExportOriginal()}
                  className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] px-2 py-0.5 text-ink-muted"
                >
                  <Download size={11.5} />
                  导出原文件
                </button>
              </div>
            )}
          </div>
          <h1
            className="mt-2 text-[28px] leading-tight font-semibold tracking-tight text-ink"
            style={{ fontFamily: 'var(--font-reading)' }}
          >
            {source.title}
          </h1>
          <p className="mt-2 text-[12px] text-ink-faint">
            提示：拖动鼠标选中任意段落即可离线划线高亮，并在右侧一键加入白板作为旁注或正文卡片。
          </p>
        </header>

        <div
          ref={bodyRef}
          onMouseUp={handleMouseUp}
          className="cure-prose [&_img]:my-4 [&_img]:max-w-full [&_img]:rounded-[var(--radius-sm)]"
        />
      </article>

      {pending && (
        <div
          className="cure-elevated cure-pop-in fixed flex -translate-x-1/2 items-center gap-1.5 rounded-full px-2.5 py-1.5"
          style={{ left: pending.x, top: pending.y, zIndex: 'var(--z-popover)' }}
          onMouseDown={(e) => e.preventDefault()}
        >
          {HIGHLIGHT_COLOR_LIST.map((c) => (
            <button
              key={c.id}
              type="button"
              aria-label={`以${c.label}高亮`}
              onClick={() => {
                onCreateHighlight({
                  quote: pending.quote,
                  anchorPrefix: pending.anchorPrefix,
                  anchorSuffix: pending.anchorSuffix,
                  color: c.id
                });
                setPending(null);
                window.getSelection()?.removeAllRanges();
              }}
              className="h-5 w-5 rounded-full transition-transform hover:scale-110"
              style={{
                backgroundColor: `var(${c.cssVar})`,
                boxShadow: 'inset 0 0 0 1px var(--hairline-strong)'
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

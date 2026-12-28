/**
 * Lossless Mobile TipTap Academic Schema Extensions (`v0.5.0`):
 * - `MobileTableExtensions` (`table` / `tableRow` / `tableHeader[align]` / `tableCell[align]`)
 * - `MobileImageExtension` (preserves `data-markdown-src="cure-blob://vault/<sha256>"` while hydrating IndexedDB `blob:` URLs)
 * - `MobileInlineMathExtension` & `MobileBlockMathExtension` (lazy KaTeX preview + tap-to-edit LaTeX)
 * - `MobileCalloutExtension` (tappable plain-Chinese type cycler + title input)
 * - `MobileTransclusionExtension` (non-destructive `![[卡片#小节]]` live reference pill)
 */

import { useEffect, useState } from 'react';
import { Node, mergeAttributes } from '@tiptap/core';
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps
} from '@tiptap/react';
import { offlineVaultCache } from '../sync/offlineVaultCache';
import { useMobileStore } from '../store/mobileStore';
import {
  ensureKatexLoaded,
  getLoadedKatex,
  subscribeKatexReady
} from '../utils/lazyKatex';
import {
  MOBILE_CALLOUT_LABELS,
  MOBILE_CALLOUT_ORDER,
  normalizeMobileCalloutKind,
  sanitizeMobileImageSrc,
  type MobileCalloutKind
} from './markdownCodec';

/* ---------- 1. GFM Table Extensions ---------- */

function parseCellAlign(el: HTMLElement): 'left' | 'center' | 'right' | null {
  const raw =
    el.getAttribute('data-align') ??
    el.getAttribute('align') ??
    /text-align:\s*(left|center|right)/i.exec(el.getAttribute('style') ?? '')?.[1] ??
    null;
  const lower = raw?.toLowerCase();
  return lower === 'left' || lower === 'center' || lower === 'right' ? lower : null;
}

const cellAlignAttr = {
  align: {
    default: null as 'left' | 'center' | 'right' | null,
    parseHTML: (el: HTMLElement) => parseCellAlign(el),
    renderHTML: (attrs: Record<string, unknown>) => {
      const a = attrs.align as string | null;
      return a ? { 'data-align': a, style: `text-align: ${a}` } : {};
    }
  }
};

export const MobileTable = Node.create({
  name: 'table',
  group: 'block',
  content: 'tableRow+',
  isolating: true,
  parseHTML: () => [{ tag: 'table' }],
  renderHTML: ({ HTMLAttributes }) => ['table', mergeAttributes(HTMLAttributes), ['tbody', 0]]
});

export const MobileTableRow = Node.create({
  name: 'tableRow',
  content: '(tableHeader | tableCell)+',
  parseHTML: () => [{ tag: 'tr' }],
  renderHTML: ({ HTMLAttributes }) => ['tr', mergeAttributes(HTMLAttributes), 0]
});

export const MobileTableHeader = Node.create({
  name: 'tableHeader',
  content: 'inline*',
  isolating: true,
  addAttributes: () => cellAlignAttr,
  parseHTML: () => [{ tag: 'th' }],
  renderHTML: ({ HTMLAttributes }) => ['th', mergeAttributes(HTMLAttributes), 0]
});

export const MobileTableCell = Node.create({
  name: 'tableCell',
  content: 'inline*',
  isolating: true,
  addAttributes: () => cellAlignAttr,
  parseHTML: () => [{ tag: 'td' }],
  renderHTML: ({ HTMLAttributes }) => ['td', mergeAttributes(HTMLAttributes), 0]
});

/* ---------- 2. Lossless `cure-blob://` Image Extension ---------- */

function MobileImageView({ node, selected }: NodeViewProps) {
  const rawSrc = String(node.attrs.src ?? '');
  const alt = String(node.attrs.alt ?? '');
  const title = node.attrs.title ? String(node.attrs.title) : undefined;
  const ensureBlobCachedOffline = useMobileStore((s) => s.ensureBlobCachedOffline);
  const [displayUrl, setDisplayUrl] = useState<string>(() =>
    /^cure-blob:\/\//i.test(rawSrc) ? '' : rawSrc
  );

  useEffect(() => {
    const m = /^cure-blob:\/\/vault\/([a-f0-9]{64})$/i.exec(rawSrc.trim());
    if (!m) {
      setDisplayUrl(rawSrc);
      return;
    }
    const blobId = m[1]!.toLowerCase();
    let cancelled = false;
    let objUrl: string | null = null;
    void (async () => {
      try {
        const local = await offlineVaultCache.getBlob(blobId);
        const rec = local ?? (await ensureBlobCachedOffline(blobId, { mime: 'image/png' }));
        if (!rec || cancelled) return;
        const copy = new Uint8Array(rec.bytes.byteLength);
        copy.set(rec.bytes);
        objUrl = URL.createObjectURL(new Blob([copy], { type: rec.mime || 'image/png' }));
        setDisplayUrl(objUrl);
      } catch {
        // keep placeholder cleanly when offline and uncached
      }
    })();
    return () => {
      cancelled = true;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [rawSrc, ensureBlobCachedOffline]);

  return (
    <NodeViewWrapper as="span" contentEditable={false} className="my-1.5 inline-block max-w-full">
      {displayUrl ? (
        <img
          src={displayUrl}
          alt={alt}
          title={title}
          data-markdown-src={rawSrc}
          className="max-h-[240px] rounded-[10px] object-cover ring-1 ring-[var(--hairline)]"
          style={selected ? { boxShadow: '0 0 0 2px var(--accent-seal)' } : undefined}
        />
      ) : (
        <span className="inline-flex items-center rounded-[8px] bg-sunken px-2.5 py-1 text-[12px] text-ink-muted ring-1 ring-[var(--hairline)]">
          图片附件 · {alt || rawSrc.slice(-12)}
        </span>
      )}
    </NodeViewWrapper>
  );
}

export const MobileImageExtension = Node.create({
  name: 'image',
  group: 'inline',
  inline: true,
  draggable: true,
  selectable: true,
  addAttributes() {
    return {
      src: {
        default: '',
        parseHTML: (el) =>
          (el as HTMLElement).getAttribute('data-markdown-src') ||
          (el as HTMLElement).getAttribute('src') ||
          ''
      },
      alt: {
        default: '',
        parseHTML: (el) => (el as HTMLElement).getAttribute('alt') ?? ''
      },
      title: {
        default: null,
        parseHTML: (el) => (el as HTMLElement).getAttribute('title') || null
      }
    };
  },
  parseHTML() {
    return [
      {
        tag: 'img[src]',
        getAttrs: (el) => {
          const dom = el as HTMLElement;
          const raw = dom.getAttribute('data-markdown-src') || dom.getAttribute('src') || '';
          return sanitizeMobileImageSrc(raw) ? {} : false;
        }
      }
    ];
  },
  renderHTML({ node }) {
    const safe = sanitizeMobileImageSrc(String(node.attrs.src ?? ''));
    if (!safe) return ['span', ''];
    const attrs: Record<string, string> = {
      src: safe,
      'data-markdown-src': safe,
      alt: String(node.attrs.alt ?? '')
    };
    if (node.attrs.title) attrs.title = String(node.attrs.title);
    return ['img', attrs];
  },
  addNodeView() {
    return ReactNodeViewRenderer(MobileImageView);
  }
});

/* ---------- 3. Inline & Block KaTeX Math Extensions ---------- */

function useRenderedMathHtml(latex: string, displayMode: boolean): string {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (getLoadedKatex()) return;
    const unsub = subscribeKatexReady(() => setTick((n) => n + 1));
    void ensureKatexLoaded();
    return unsub;
  }, []);
  const mod = getLoadedKatex();
  if (!mod || !latex.trim()) return '';
  try {
    return mod.renderToString(latex, { displayMode, throwOnError: false, output: 'html' });
  } catch {
    return '';
  }
}

function MobileInlineMathView({ node, updateAttributes }: NodeViewProps) {
  const latex = String(node.attrs.latex ?? '');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(latex);
  const html = useRenderedMathHtml(latex, false);

  if (editing) {
    return (
      <NodeViewWrapper as="span" className="inline-flex items-center">
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => {
            updateAttributes({ latex: draft.trim() || latex });
            setEditing(false);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              updateAttributes({ latex: draft.trim() || latex });
              setEditing(false);
            }
          }}
          className="rounded border border-[var(--accent-indigo)] bg-sunken px-1.5 py-0.5 font-mono text-[12.5px] text-ink outline-none"
        />
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      onClick={(e: React.MouseEvent) => {
        e.stopPropagation();
        setDraft(latex);
        setEditing(true);
      }}
      className="cure-math-inline rounded px-1 py-0.5 active:bg-sunken"
    >
      {html ? (
        <span dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <span className="font-mono text-[13px]">${latex}$</span>
      )}
    </NodeViewWrapper>
  );
}

function MobileBlockMathView({ node, updateAttributes }: NodeViewProps) {
  const latex = String(node.attrs.latex ?? '');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(latex);
  const html = useRenderedMathHtml(latex, true);

  return (
    <NodeViewWrapper contentEditable={false} className="cure-math-block my-2">
      <div
        onClick={() => {
          setDraft(latex);
          setEditing((v) => !v);
        }}
      >
        {html ? (
          <div dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <pre className="font-mono text-[13px]">{latex}</pre>
        )}
      </div>
      {editing && (
        <div className="mt-2 space-y-1.5 border-t border-[var(--hairline)] pt-2">
          <textarea
            autoFocus
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
            className="w-full rounded-[8px] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 font-mono text-[13px] text-ink outline-none"
          />
          <button
            type="button"
            onClick={() => {
              updateAttributes({ latex: draft.trim() || latex });
              setEditing(false);
            }}
            className="rounded-full bg-[var(--accent-indigo-soft)] px-3 py-1 text-[12px] font-semibold text-[var(--accent-indigo)]"
          >
            完成公式
          </button>
        </div>
      )}
    </NodeViewWrapper>
  );
}

export const MobileInlineMathExtension = Node.create({
  name: 'inlineMath',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({
    latex: {
      default: '',
      parseHTML: (el) => (el as HTMLElement).getAttribute('data-latex') ?? el.textContent ?? ''
    }
  }),
  parseHTML: () => [{ tag: 'span[data-cure-math="inline"]' }],
  renderHTML: ({ node }) => {
    const latex = String(node.attrs.latex ?? '');
    return ['span', { 'data-cure-math': 'inline', 'data-latex': latex }, latex];
  },
  addNodeView: () => ReactNodeViewRenderer(MobileInlineMathView)
});

export const MobileBlockMathExtension = Node.create({
  name: 'blockMath',
  group: 'block',
  atom: true,
  selectable: true,
  addAttributes: () => ({
    latex: {
      default: '',
      parseHTML: (el) => (el as HTMLElement).getAttribute('data-latex') ?? el.textContent ?? ''
    }
  }),
  parseHTML: () => [{ tag: 'div[data-cure-math="block"]' }],
  renderHTML: ({ node }) => {
    const latex = String(node.attrs.latex ?? '');
    return ['div', { 'data-cure-math': 'block', 'data-latex': latex }, latex];
  },
  addNodeView: () => ReactNodeViewRenderer(MobileBlockMathView)
});

/* ---------- 4. GFM Callout & Live Transclusion Extensions ---------- */

function MobileCalloutView({ node, updateAttributes }: NodeViewProps) {
  const kind = normalizeMobileCalloutKind(String(node.attrs.calloutType ?? 'NOTE'));
  const title = String(node.attrs.title ?? '');
  const cycleKind = () => {
    const idx = MOBILE_CALLOUT_ORDER.indexOf(kind);
    const next: MobileCalloutKind =
      MOBILE_CALLOUT_ORDER[(idx + 1) % MOBILE_CALLOUT_ORDER.length] ?? 'NOTE';
    updateAttributes({ calloutType: next });
  };

  return (
    <NodeViewWrapper className="cure-callout" data-callout={kind.toLowerCase()}>
      <div
        contentEditable={false}
        onPointerDown={(e) => e.stopPropagation()}
        className="mb-1 flex items-center gap-2"
      >
        <button
          type="button"
          onClick={cycleKind}
          className="cure-callout-title rounded-full bg-paper/80 px-2 py-0.5 text-[12px]"
        >
          {MOBILE_CALLOUT_LABELS[kind]}
        </button>
        <input
          type="text"
          value={title}
          placeholder="可选标题…"
          onChange={(e) => updateAttributes({ title: e.target.value })}
          onKeyDown={(e) => e.stopPropagation()}
          className="min-w-0 flex-1 bg-transparent text-[13px] font-semibold text-ink outline-none placeholder:font-normal placeholder:text-ink-faint"
        />
      </div>
      <NodeViewContent />
    </NodeViewWrapper>
  );
}

export const MobileCalloutExtension = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes: () => ({
    calloutType: {
      default: 'NOTE',
      parseHTML: (el) => normalizeMobileCalloutKind((el as HTMLElement).getAttribute('data-callout'))
    },
    title: {
      default: '',
      parseHTML: (el) => (el as HTMLElement).getAttribute('data-callout-title') ?? ''
    }
  }),
  parseHTML: () => [{ tag: 'div[data-callout]' }],
  renderHTML: ({ node, HTMLAttributes }) => {
    const kind = normalizeMobileCalloutKind(String(node.attrs.calloutType ?? 'NOTE'));
    const title = String(node.attrs.title ?? '');
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: 'cure-callout',
        'data-callout': kind,
        'data-callout-title': title
      }),
      0
    ];
  },
  addNodeView: () => ReactNodeViewRenderer(MobileCalloutView)
});

function MobileTransclusionView({ node }: NodeViewProps) {
  const target = String(node.attrs.target ?? '');
  return (
    <NodeViewWrapper
      contentEditable={false}
      className="my-2 rounded-[10px] border-l-[3px] border-[var(--accent-indigo)] bg-[var(--accent-indigo-soft)] px-3 py-2 text-[13px] font-medium text-[var(--accent-indigo)]"
    >
      嵌入引用 · [[{target}]]
    </NodeViewWrapper>
  );
}

export const MobileTransclusionExtension = Node.create({
  name: 'transclusionBlock',
  group: 'block',
  atom: true,
  selectable: true,
  addAttributes: () => ({
    target: {
      default: '',
      parseHTML: (el) => (el as HTMLElement).getAttribute('data-cure-transclusion') ?? ''
    }
  }),
  parseHTML: () => [{ tag: 'div[data-cure-transclusion]' }],
  renderHTML: ({ node }) => {
    const target = String(node.attrs.target ?? '');
    return ['div', { 'data-cure-transclusion': target }, `![[${target}]]`];
  },
  addNodeView: () => ReactNodeViewRenderer(MobileTransclusionView)
});

export const MobileAcademicExtensions = [
  MobileTable,
  MobileTableRow,
  MobileTableHeader,
  MobileTableCell,
  MobileImageExtension,
  MobileInlineMathExtension,
  MobileBlockMathExtension,
  MobileCalloutExtension,
  MobileTransclusionExtension
];

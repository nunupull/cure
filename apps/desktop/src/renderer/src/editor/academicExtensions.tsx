import { useEffect, useState } from 'react';
import { Extension, Node, mergeAttributes, type AnyExtension } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import Highlight from '@tiptap/extension-highlight';
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps
} from '@tiptap/react';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { extractInlineCitations } from '@cure/core';
import {
  CALLOUT_LABELS,
  CALLOUT_ORDER,
  normalizeCalloutKind,
  type CalloutKind
} from './markdownCodec';
import { BlockMathExtension, InlineMathExtension } from './mathExtensions';
import { recordViewCompositionEnd } from './imeGuard';
import { CureTableExtensions } from './tableExtension';
import {
  locateCitationClusterItemSpans,
  navigateToCitation,
  resolveCitationTooltip
} from './transclusionAndCitationBridge';
import { TransclusionBlockExtension } from './transclusionExtension';
import {
  isElectronRuntime,
  navigateToWikiLink,
  parseEditorWikiLink,
  resolveBrowserBlobUrl,
  resolveInitialDisplayImageSrc,
  sanitizeEditorImageSrc
} from './wikiLinkUtils';

export { BlockMathExtension, InlineMathExtension, TransclusionBlockExtension };

/* ---------- 1. GFM Callout Block (`> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]`) ---------- */

function CalloutNodeView({ node, updateAttributes }: NodeViewProps) {
  const kind = normalizeCalloutKind(String(node.attrs.calloutType ?? 'NOTE'));
  const title = String(node.attrs.title ?? '');

  const cycleKind = (): void => {
    const idx = CALLOUT_ORDER.indexOf(kind);
    const next: CalloutKind = CALLOUT_ORDER[(idx + 1) % CALLOUT_ORDER.length] ?? 'NOTE';
    updateAttributes({ calloutType: next });
  };

  return (
    <NodeViewWrapper className="cure-callout" data-callout={kind}>
      <div
        contentEditable={false}
        className="cure-callout-header"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          title="点击切换提示块类型"
          onClick={cycleKind}
          className="cure-callout-badge cursor-pointer transition-opacity hover:opacity-85"
        >
          {CALLOUT_LABELS[kind]}
        </button>
        <input
          type="text"
          value={title}
          placeholder="可选标题…"
          onChange={(e) => updateAttributes({ title: e.target.value })}
          onKeyDown={(e) => e.stopPropagation()}
          className="cure-callout-title min-w-0 flex-1 bg-transparent outline-none placeholder:font-normal placeholder:text-ink-faint"
        />
      </div>
      <NodeViewContent className="cure-callout-body" />
    </NodeViewWrapper>
  );
}

export const CalloutExtension = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,

  addAttributes() {
    return {
      calloutType: {
        default: 'NOTE',
        parseHTML: (el) => normalizeCalloutKind((el as HTMLElement).getAttribute('data-callout'))
      },
      title: {
        default: '',
        parseHTML: (el) => (el as HTMLElement).getAttribute('data-callout-title') ?? ''
      }
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-callout]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const kind = normalizeCalloutKind(String(node.attrs.calloutType ?? 'NOTE'));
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

  addNodeView() {
    return ReactNodeViewRenderer(CalloutNodeView);
  }
});

/* ---------- 2. Inline & `cure-blob://` Image Node (`![alt](cure-blob://...)`) ---------- */

function CureImageNodeView({ node, selected }: NodeViewProps) {
  const rawSrc = String(node.attrs.src ?? '');
  const alt = String(node.attrs.alt ?? '');
  const title = node.attrs.title ? String(node.attrs.title) : undefined;
  const initial = resolveInitialDisplayImageSrc(rawSrc);
  const [resolvedUrl, setResolvedUrl] = useState<string>(initial.displaySrc);

  useEffect(() => {
    const next = resolveInitialDisplayImageSrc(rawSrc);
    setResolvedUrl(next.displaySrc);
    if (isElectronRuntime() || !next.blobId) return;
    let cancelled = false;
    void resolveBrowserBlobUrl(next.blobId, next.mime).then((url) => {
      if (!cancelled && url) setResolvedUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [rawSrc]);

  return (
    <NodeViewWrapper as="span" contentEditable={false} className="cure-inline-figure-wrap inline-block max-w-full">
      <img
        src={resolvedUrl}
        alt={alt}
        title={title}
        data-markdown-src={rawSrc}
        className="cure-inline-figure"
        style={selected ? { boxShadow: '0 0 0 2px var(--accent-indigo)' } : undefined}
      />
    </NodeViewWrapper>
  );
}

export const CureImageExtension = Node.create({
  name: 'image',
  group: 'inline',
  inline: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      src: {
        default: '',
        parseHTML: (el) => {
          const dom = el as HTMLElement;
          return dom.getAttribute('data-markdown-src') || dom.getAttribute('src') || '';
        }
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
          return sanitizeEditorImageSrc(raw) ? {} : false;
        }
      }
    ];
  },

  renderHTML({ node }) {
    const safe = sanitizeEditorImageSrc(String(node.attrs.src ?? ''));
    if (!safe) return ['span', ''];
    const res = resolveInitialDisplayImageSrc(safe);
    const attrs: Record<string, string> = {
      class: 'cure-inline-figure',
      src: res.displaySrc,
      'data-markdown-src': safe,
      alt: String(node.attrs.alt ?? '')
    };
    if (node.attrs.title) {
      attrs.title = String(node.attrs.title);
    }
    return ['img', attrs];
  },

  addNodeView() {
    return ReactNodeViewRenderer(CureImageNodeView);
  }
});

/* ---------- 3. Editable WikiLink (`[[卡片#小节]]`) & Citation (`[@citekey, p. 12]`) Decorations ---------- */

const wikiLinkPluginKey = new PluginKey<DecorationSet>('cureWikiLinkDecorations');

function createJumpIconSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '11');
  svg.setAttribute('height', '11');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.65');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M5 11L11 5M6 5h5v5');
  svg.appendChild(path);
  return svg;
}

function buildWikiLinkDecorations(doc: Parameters<typeof DecorationSet.create>[0]): DecorationSet {
  const decos: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === 'codeBlock') return false;
    if (!node.isText || !node.text) return;
    if (node.marks.some((m) => m.type.name === 'code')) return;

    const wikiRe = /(!?)\[\[([^\[\]\n]+)\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = wikiRe.exec(node.text)) !== null) {
      const parsed = parseEditorWikiLink(m[2] ?? '');
      if (!parsed) continue;
      const isEmbed = m[1] === '!';
      const from = pos + m.index;
      const to = from + m[0].length;
      const attrs: Record<string, string> = {
        class: 'cure-wikilink cure-wikilink--editable',
        'data-wikilink': parsed.rawTarget,
        title: `${isEmbed ? '嵌入' : '双链'}：按住 Ctrl 点击或点右侧按钮跳转至 ${parsed.rawTarget}`
      };
      if (parsed.section) attrs['data-wikilink-section'] = parsed.section;
      decos.push(Decoration.inline(from, to, attrs));
      const target = parsed.rawTarget;
      decos.push(
        Decoration.widget(
          to,
          () => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'cure-wikilink-jump';
            btn.dataset.wikilink = target;
            btn.title = `跳转至：${target}`;
            btn.setAttribute('aria-label', `跳转至：${target}`);
            btn.tabIndex = -1;
            btn.appendChild(createJumpIconSvg());
            return btn;
          },
          { side: -1, stopEvent: () => true }
        )
      );
    }

    if (node.text.includes('@')) {
      for (const cl of extractInlineCitations(node.text)) {
        for (const sp of locateCitationClusterItemSpans(cl)) {
          const from = pos + cl.index + sp.relStart;
          const to = pos + cl.index + sp.relEnd;
          if (to <= from) continue;
          const attrs: Record<string, string> = {
            class: 'cure-citation-chip cure-citation-chip--editable',
            'data-citekey': sp.item.citekey,
            title: `按住 Ctrl 点击${resolveCitationTooltip(sp.item.citekey, sp.item.locator)}`
          };
          if (sp.item.locator) attrs['data-cite-locator'] = sp.item.locator;
          decos.push(Decoration.inline(from, to, attrs));
        }
      }
    }
  });
  return DecorationSet.create(doc, decos);
}

export const WikiLinkDecorationExtension = Extension.create({
  name: 'wikiLinkDecoration',

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: wikiLinkPluginKey,
        state: {
          init: (_, state) => buildWikiLinkDecorations(state.doc),
          apply: (tr, prev) => (tr.docChanged ? buildWikiLinkDecorations(tr.doc) : prev)
        },
        props: {
          decorations(state) {
            return wikiLinkPluginKey.getState(state);
          },
          handleDOMEvents: {
            mousedown: (_view, event) => {
              const targetEl = event.target as HTMLElement | null;
              const jumpBtn = targetEl?.closest<HTMLElement>('.cure-wikilink-jump');
              if (jumpBtn?.dataset.wikilink) {
                event.preventDefault();
                event.stopPropagation();
                void navigateToWikiLink(jumpBtn.dataset.wikilink);
                return true;
              }
              if ((event.metaKey || event.ctrlKey) && event.button === 0) {
                const citeEl = targetEl?.closest<HTMLElement>('[data-citekey]');
                if (citeEl?.dataset.citekey) {
                  event.preventDefault();
                  event.stopPropagation();
                  void navigateToCitation(citeEl.dataset.citekey, citeEl.dataset.citeLocator);
                  return true;
                }
                const linkEl = targetEl?.closest<HTMLElement>('[data-wikilink]');
                if (linkEl?.dataset.wikilink) {
                  event.preventDefault();
                  event.stopPropagation();
                  void navigateToWikiLink(linkEl.dataset.wikilink);
                  return true;
                }
              }
              return false;
            }
          }
        }
      })
    ];
  }
});

export const ImeCompositionTrackerExtension = Extension.create({
  name: 'imeCompositionTracker',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            compositionend: (view) => {
              recordViewCompositionEnd(view);
              return false;
            }
          }
        }
      })
    ];
  }
});

/**
 * Shared schema-bearing extension set used by both `CureEditor` and lossless round-trip Vitest tests.
 */
export function createCureEditorSchemaExtensions(opts?: {
  currentLeafId?: string | null;
}): AnyExtension[] {
  return [
    ImeCompositionTrackerExtension,
    StarterKit.configure({
      undoRedo: false,
      heading: { levels: [1, 2, 3, 4] }
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Highlight.configure({ multicolor: true }),
    ...CureTableExtensions,
    InlineMathExtension,
    BlockMathExtension,
    CalloutExtension,
    CureImageExtension,
    TransclusionBlockExtension.configure({
      currentLeafId: opts?.currentLeafId ?? null
    })
  ];
}

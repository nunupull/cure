import { useEffect, useMemo, useRef, useState } from 'react';
import { InputRule, Node, mergeAttributes } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { parseWikiLinkTarget, resolveSingleTransclusion } from '@cure/core';
import { useVaultStore } from '../store/vaultStore';
import { containsMathSyntax, useKatexReady } from './katexRenderer';
import { isReactImeComposing } from './imeGuard';
import { markdownToHtml } from './markdownCodec';
import { navigateToCitation, normalizeTransclusionRaw } from './transclusionAndCitationBridge';
import { navigateToWikiLink } from './wikiLinkUtils';

export interface TransclusionExtensionOptions {
  currentLeafId: string | null;
}

function TransclusionNodeView({ node, selected, updateAttributes, editor, getPos, extension }: NodeViewProps) {
  const currentLeafId =
    (extension.options as TransclusionExtensionOptions | undefined)?.currentLeafId ?? null;
  const raw = normalizeTransclusionRaw(String(node.attrs.raw ?? ''));
  const parts = useMemo(() => parseWikiLinkTarget(raw), [raw]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(raw);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Subscribe only to the resolved target card's state string so unrelated cards never trigger re-renders
  const targetRevisionKey = useVaultStore((s) => {
    const titleLower = parts.title.trim().toLowerCase();
    for (const l of s.leaves.values()) {
      if (l.deletedAtHlc !== null) continue;
      if (
        (!parts.title && currentLeafId && l.id === currentLeafId) ||
        l.id === parts.title ||
        l.title.trim().toLowerCase() === titleLower
      ) {
        return `${l.id}:${l.updatedAt}:${l.title}:${l.contentMd.length}`;
      }
    }
    return '';
  });

  const allLeavesLoaded = useVaultStore((s) => s.allLeavesLoaded);
  const resolution = useMemo(() => {
    const leaves = useVaultStore.getState().leaves;
    const ancestorSet = new Set<string>();
    if (currentLeafId) {
      ancestorSet.add(currentLeafId);
      if (!parts.section) ancestorSet.add(`${currentLeafId}#`);
    }
    return resolveSingleTransclusion(`![[${raw}]]`, leaves, {
      ancestorLeafIds: ancestorSet,
      currentLeafId,
      includeSectionHeading: true
    });
  }, [raw, currentLeafId, parts.section, targetRevisionKey, allLeavesLoaded]);

  useEffect(() => {
    if (
      !allLeavesLoaded &&
      (resolution.status === 'missing_leaf' ||
        (resolution.status === 'ok' && resolution.markdown.includes('![[')))
    ) {
      void useVaultStore.getState().ensureAllLeavesLoaded();
    }
  }, [allLeavesLoaded, resolution, raw]);

  const hasMath = resolution.status === 'ok' && containsMathSyntax(resolution.markdown);
  const katexReady = useKatexReady(hasMath);

  const previewHtml = useMemo(() => {
    if (resolution.status !== 'ok') return '';
    if (!resolution.markdown.trim()) {
      return '<p class="text-ink-faint">（源卡片暂无正文）</p>';
    }
    const leaves = useVaultStore.getState().leaves;
    const ancestors = new Set<string>();
    if (currentLeafId) ancestors.add(currentLeafId);
    if (resolution.leaf) {
      ancestors.add(resolution.leaf.id);
      ancestors.add(`${resolution.leaf.id}#${resolution.parts.sectionSlug ?? ''}`);
    }
    return markdownToHtml(resolution.markdown, {
      renderStaticEnhancements: true,
      transclusionContext: {
        leaves,
        ancestorLeafIds: ancestors,
        currentLeafId: resolution.leaf?.id ?? null,
        depth: 1,
        maxDepth: 3
      }
    });
  }, [resolution, currentLeafId, katexReady, allLeavesLoaded]);

  useEffect(() => {
    if (!editing) setDraft(raw);
  }, [raw, editing]);

  useEffect(() => {
    if (editing) {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [editing]);

  const commit = (nextVal: string, focusAfter: boolean): void => {
    const clean = normalizeTransclusionRaw(nextVal);
    if (clean) updateAttributes({ raw: clean });
    setEditing(false);
    if (focusAfter && typeof getPos === 'function') {
      const pos = getPos();
      if (typeof pos === 'number') editor.commands.focus(pos + node.nodeSize);
    }
  };

  const rawTarget = parts.section ? `${parts.title}#${parts.section}` : parts.title;
  const headerLabel =
    parts.alias ||
    (parts.title && parts.section
      ? `${parts.title} · #${parts.section}`
      : parts.title || (parts.section ? `#${parts.section}` : raw || '未指定卡片'));

  return (
    <NodeViewWrapper
      contentEditable={false}
      data-cure-transclusion={raw}
      className={`cure-transclusion ${selected ? 'cure-transclusion--selected' : ''} ${
        resolution.status === 'cycle' ? 'cure-transclusion--cycle' : ''
      }`}
    >
      <div className="cure-transclusion-header" onPointerDown={(e) => e.stopPropagation()}>
        <span className="cure-transclusion-badge">
          {resolution.status === 'cycle' ? '循环嵌入已拦截' : '嵌入'}
        </span>
        {editing ? (
          <input
            ref={inputRef}
            type="text"
            value={draft}
            placeholder="卡片标题#小节…"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => commit(draft, false)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (isReactImeComposing(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                commit(draft, true);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setDraft(raw);
                setEditing(false);
                editor.commands.focus();
              }
            }}
            className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--accent-indigo)] bg-paper px-1.5 py-0.5 text-[12.5px] text-ink outline-none"
          />
        ) : (
          <button
            type="button"
            data-wikilink={rawTarget}
            title={`跳转至源卡片：${rawTarget}`}
            onClick={(e) => {
              e.stopPropagation();
              if (rawTarget) void navigateToWikiLink(rawTarget);
            }}
            className="cure-wikilink cure-transclusion-link truncate text-left"
          >
            {headerLabel}
          </button>
        )}

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setEditing((v) => !v);
          }}
          className="cure-wash ml-auto shrink-0 rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[12px] text-ink-muted"
        >
          {editing ? '完成' : '修改目标'}
        </button>
      </div>

      {resolution.status === 'cycle' ? (
        <div className="py-1 text-[12.5px] text-ink-muted">
          检测到循环引用（{headerLabel}），已自动终止递归展开。
        </div>
      ) : resolution.status === 'missing_leaf' ? (
        <div className="py-1 text-[12.5px] text-ink-muted">
          未找到嵌入卡片「{parts.title || raw}」（点击上方标题可一键新建）
        </div>
      ) : resolution.status === 'missing_section' ? (
        <div className="py-1 text-[12.5px] text-ink-muted">
          卡片「{resolution.leaf?.title ?? parts.title}」中未找到小节「#{parts.section}」
        </div>
      ) : (
        <div
          className="cure-transclusion-body"
          onClick={(e) => {
            const target = e.target as HTMLElement | null;
            const citeEl = target?.closest<HTMLElement>('[data-citekey]');
            if (citeEl?.dataset.citekey) {
              e.stopPropagation();
              void navigateToCitation(citeEl.dataset.citekey, citeEl.dataset.citeLocator);
              return;
            }
            const linkEl = target?.closest<HTMLElement>('[data-wikilink]');
            if (linkEl?.dataset.wikilink) {
              e.stopPropagation();
              void navigateToWikiLink(linkEl.dataset.wikilink);
            }
          }}
          dangerouslySetInnerHTML={{ __html: previewHtml }}
        />
      )}
    </NodeViewWrapper>
  );
}

export const TransclusionBlockExtension = Node.create<TransclusionExtensionOptions>({
  name: 'transclusion',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { currentLeafId: null };
  },

  addAttributes() {
    return {
      raw: {
        default: '',
        parseHTML: (el) => {
          const dom = el as HTMLElement;
          return normalizeTransclusionRaw(
            dom.getAttribute('data-cure-transclusion') || dom.textContent || ''
          );
        }
      }
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-cure-transclusion]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const raw = normalizeTransclusionRaw(String(node.attrs.raw ?? ''));
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: 'cure-transclusion',
        'data-cure-transclusion': raw
      }),
      `![[${raw}]]`
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(TransclusionNodeView);
  },

  addInputRules() {
    return [
      new InputRule({
        find: /^!\[\[([^\[\]\n]+)\]\]$/,
        handler: ({ state, range, match }) => {
          const raw = normalizeTransclusionRaw(match[1] ?? '');
          if (!raw) return null;
          state.tr.replaceWith(range.from, range.to, this.type.create({ raw }));
        }
      })
    ];
  }
});

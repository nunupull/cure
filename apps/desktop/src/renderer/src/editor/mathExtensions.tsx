import { useEffect, useRef, useState } from 'react';
import { InputRule, Node } from '@tiptap/core';
import {
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps
} from '@tiptap/react';
import { renderMathWithFallback, useKatexReady } from './katexRenderer';
import { isReactImeComposing } from './imeGuard';

/* ---------- 1. Inline KaTeX Math Node (`$...$`) ---------- */

function InlineMathView({ node, selected, updateAttributes, editor, getPos }: NodeViewProps) {
  useKatexReady(true);
  const latex = String(node.attrs.latex ?? '');
  const [editing, setEditing] = useState<boolean>(() => Boolean(node.attrs.autoEdit) || !latex);
  const [draft, setDraft] = useState(latex);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!editing) setDraft(latex);
  }, [latex, editing]);

  useEffect(() => {
    if (editing) {
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [editing]);

  const commit = (nextRaw: string, moveCaretAfter: boolean): void => {
    const clean = nextRaw.trim();
    updateAttributes({ latex: clean || 'x', autoEdit: false });
    setEditing(false);
    if (moveCaretAfter && typeof getPos === 'function') {
      const pos = getPos();
      if (typeof pos === 'number') {
        editor.commands.focus(pos + node.nodeSize);
      }
    }
  };

  if (editing) {
    return (
      <NodeViewWrapper as="span" className="inline-flex items-center align-baseline">
        <input
          ref={inputRef}
          type="text"
          value={draft}
          placeholder="输入 LaTeX 公式…"
          onChange={(e) => setDraft(e.target.value)}
          onPointerDown={(e) => e.stopPropagation()}
          onBlur={() => commit(draft, false)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (isReactImeComposing(e)) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              commit(draft, true);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setDraft(latex);
              updateAttributes({ autoEdit: false });
              setEditing(false);
              editor.commands.focus();
            }
          }}
          className="rounded-[var(--radius-xs)] border border-[var(--accent-indigo)] bg-sunken px-1.5 py-0.5 font-mono text-[12.5px] text-ink outline-none"
          style={{ width: `${Math.max(10, draft.length + 3)}ch`, maxWidth: '320px' }}
        />
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      title="点击编辑公式"
      onClick={(e: React.MouseEvent) => {
        e.stopPropagation();
        setEditing(true);
      }}
      className={`cure-math-inline cure-math-inline--editable ${
        selected ? 'cure-math-inline--selected' : ''
      }`}
      dangerouslySetInnerHTML={{ __html: renderMathWithFallback(latex, false) }}
    />
  );
}

export const InlineMathExtension = Node.create({
  name: 'inlineMath',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (el) => (el as HTMLElement).getAttribute('data-latex') ?? el.textContent ?? ''
      },
      autoEdit: { default: false, rendered: false }
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-cure-math="inline"]' }];
  },

  renderHTML({ node }) {
    const latex = String(node.attrs.latex ?? '');
    return ['span', { 'data-cure-math': 'inline', 'data-latex': latex }, latex];
  },

  addNodeView() {
    return ReactNodeViewRenderer(InlineMathView);
  },

  addInputRules() {
    return [
      new InputRule({
        find: /(?<!\\|\$)\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s|\\)\$$/,
        handler: ({ state, range, match }) => {
          const body = (match[1] ?? '').trim();
          if (!body) return null;
          if (/^\d[\d,.]*\s+[A-Za-z]{2,}/.test(body) && !/[=+\-*/^_\\<>{}]/.test(body)) {
            return null;
          }
          const $from = state.doc.resolve(range.from);
          if ($from.parent.type.name === 'codeBlock') return null;
          if ($from.marks().some((m) => m.type.name === 'code')) return null;
          state.tr.replaceWith(range.from, range.to, this.type.create({ latex: body }));
        }
      })
    ];
  }
});

/* ---------- 2. Display Block KaTeX Math Node (`$$...$$`) ---------- */

function BlockMathView({ node, selected, updateAttributes, editor, getPos }: NodeViewProps) {
  useKatexReady(true);
  const latex = String(node.attrs.latex ?? '');
  const [editing, setEditing] = useState<boolean>(() => Boolean(node.attrs.autoEdit) || !latex);
  const [draft, setDraft] = useState(latex);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!editing) setDraft(latex);
  }, [latex, editing]);

  useEffect(() => {
    if (editing) {
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    }
  }, [editing]);

  const commit = (nextRaw: string, focusAfter: boolean): void => {
    const clean = nextRaw.trim() || 'E = mc^2';
    updateAttributes({ latex: clean, autoEdit: false });
    setEditing(false);
    if (focusAfter && typeof getPos === 'function') {
      const pos = getPos();
      if (typeof pos === 'number') {
        editor.commands.focus(pos + node.nodeSize);
      }
    }
  };

  return (
    <NodeViewWrapper
      contentEditable={false}
      onClick={() => {
        if (!editing) setEditing(true);
      }}
      className={`cure-math-block cure-math-block--editable ${
        selected || editing ? 'cure-math-block--selected' : ''
      }`}
    >
      <div
        dangerouslySetInnerHTML={{
          __html: renderMathWithFallback(editing ? draft : latex, true)
        }}
      />
      {editing && (
        <div
          className="mt-2 flex flex-col gap-1.5 border-t border-[var(--hairline)] pt-2 text-left"
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <textarea
            ref={textareaRef}
            rows={2}
            value={draft}
            placeholder="输入多行 LaTeX 公式（Ctrl+Enter 完成）…"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => commit(draft, false)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (isReactImeComposing(e)) return;
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                commit(draft, true);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setDraft(latex);
                updateAttributes({ autoEdit: false });
                setEditing(false);
                editor.commands.focus();
              }
            }}
            className="w-full resize-y rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 font-mono text-[13px] text-ink outline-none focus:border-[var(--accent-indigo)]"
          />
          <div className="flex items-center justify-between text-[12px] text-ink-muted">
            <span>支持 LaTeX 数学语法</span>
            <button
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                commit(draft, true);
              }}
              className="cure-wash rounded-[var(--radius-xs)] px-2 py-0.5 font-medium text-[var(--accent-indigo)]"
            >
              完成
            </button>
          </div>
        </div>
      )}
    </NodeViewWrapper>
  );
}

export const BlockMathExtension = Node.create({
  name: 'blockMath',
  group: 'block',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (el) => (el as HTMLElement).getAttribute('data-latex') ?? el.textContent ?? ''
      },
      autoEdit: { default: false, rendered: false }
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-cure-math="block"]' }];
  },

  renderHTML({ node }) {
    const latex = String(node.attrs.latex ?? '');
    return ['div', { 'data-cure-math': 'block', 'data-latex': latex }, latex];
  },

  addNodeView() {
    return ReactNodeViewRenderer(BlockMathView);
  },

  addInputRules() {
    return [
      new InputRule({
        find: /^\$\$(.+?)\$\$$/,
        handler: ({ state, range, match }) => {
          const body = (match[1] ?? '').trim();
          if (!body) return null;
          state.tr.replaceWith(range.from, range.to, this.type.create({ latex: body }));
        }
      })
    ];
  }
});

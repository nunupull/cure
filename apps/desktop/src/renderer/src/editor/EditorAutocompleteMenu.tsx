import { useEffect, useRef } from 'react';
import type { Editor } from '@tiptap/core';
import {
  CheckSquare, Code, FileSymlink, Heading1, Heading2, Heading3,
  Info, List, ListOrdered, Minus, Quote, Sigma, Table as TableIcon, type LucideIcon
} from 'lucide-react';
import {
  fuzzyScore,
  type AutocompleteMenuState,
  type AutocompleteSuggestionItem
} from './autocompleteEngine';
import { getAcademicCardTemplates, insertAcademicCardTemplate } from './cardTemplates';
import { insertDefaultTable } from './tableExtension';

export {
  buildCitationSuggestions, buildTagSuggestions, buildWikiLinkSuggestions,
  detectAutocompleteTrigger, fuzzyScore, normalizeImeQuery,
  type AutocompleteMenuState, type AutocompleteSuggestionItem,
  type AutocompleteTriggerKind, type AutocompleteTriggerMatch, type DetectAutocompleteOptions
} from './autocompleteEngine';

export interface SlashCommandDef {
  id: string;
  label: string;
  keywords: string;
  badge?: string;
  icon: LucideIcon;
  run: (editor: Editor) => void;
}

export const SLASH_ITEMS: readonly SlashCommandDef[] = [
  { id: 'h1', label: '一级标题', keywords: 'h1 heading 标题', icon: Heading1, run: (e) => e.chain().focus().toggleHeading({ level: 1 }).run() },
  { id: 'h2', label: '二级标题', keywords: 'h2 heading 标题', icon: Heading2, run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run() },
  { id: 'h3', label: '三级标题', keywords: 'h3 heading 标题', icon: Heading3, run: (e) => e.chain().focus().toggleHeading({ level: 3 }).run() },
  { id: 'bullet', label: '无序列表', keywords: 'ul bullet list 列表', icon: List, run: (e) => e.chain().focus().toggleBulletList().run() },
  { id: 'ordered', label: '有序列表', keywords: 'ol ordered list 编号', icon: ListOrdered, run: (e) => e.chain().focus().toggleOrderedList().run() },
  { id: 'task', label: '待办清单', keywords: 'todo task check 待办', icon: CheckSquare, run: (e) => e.chain().focus().toggleTaskList().run() },
  {
    id: 'math', label: '公式', keywords: 'math formula latex katex equation 公式 数学', icon: Sigma,
    run: (e) => {
      const type = e.state.selection.$from.parent.textContent.trim().length > 0 ? 'inlineMath' : 'blockMath';
      e.chain().focus().insertContent({ type, attrs: { latex: '', autoEdit: true } }).run();
    }
  },
  { id: 'table', label: '表格', keywords: 'table grid gfm 表格', icon: TableIcon, run: (e) => insertDefaultTable(e, 3, 3) },
  {
    id: 'callout', label: '提示块', keywords: 'callout note tip warning important admonition 提示块 标注 说明 注意', icon: Info,
    run: (e) => e.chain().focus().insertContent({ type: 'callout', attrs: { calloutType: 'NOTE', title: '' }, content: [{ type: 'paragraph' }] }).run()
  },
  { id: 'transclusion', label: '嵌入卡片', keywords: 'embed transclude transclusion 嵌入 引用卡片', icon: FileSymlink, run: (e) => e.chain().focus().insertContent('![[').run() },
  { id: 'quote', label: '引用块', keywords: 'quote blockquote 引用', icon: Quote, run: (e) => e.chain().focus().toggleBlockquote().run() },
  { id: 'code', label: '代码块', keywords: 'code pre 代码', icon: Code, run: (e) => e.chain().focus().toggleCodeBlock().run() },
  { id: 'hr', label: '分隔线', keywords: 'hr divider 分隔', icon: Minus, run: (e) => e.chain().focus().setHorizontalRule().run() }
];

export function buildSlashSuggestions(rawQuery: string): AutocompleteSuggestionItem[] {
  const q = rawQuery.replace(/'+/g, '').trim().toLowerCase();
  const qCompact = q.replace(/\s+/g, '');
  const templateCommands: SlashCommandDef[] = getAcademicCardTemplates().map((tpl) => ({
    id: tpl.id,
    label: tpl.label,
    keywords: `${tpl.keywords} moban template`,
    badge: '模板',
    icon: tpl.icon,
    run: (e) => insertAcademicCardTemplate(e, tpl.contentMd)
  }));
  const allCommands = [...SLASH_ITEMS, ...templateCommands];
  return allCommands
    .filter((item) => {
      if (!qCompact) return true;
      const hay = `${item.label} ${item.keywords}`.toLowerCase();
      return hay.includes(q) || hay.includes(qCompact) || fuzzyScore(item.label, rawQuery) >= 240;
    })
    .map((item) => ({
      id: `slash:${item.id}`,
      kind: 'slash',
      label: item.label,
      badge: item.badge,
      icon: item.icon,
      apply: (ed, tr) => {
        const { from } = ed.state.selection;
        ed.chain().focus().deleteRange({ from: Math.max(0, from - tr.replaceLength), to: from }).run();
        item.run(ed);
      }
    }));
}

export function getAutocompleteOptionDomId(listboxId: string, index: number): string {
  return `${listboxId}-opt-${index}`;
}

const MENU_HEADER_LABELS = {
  slash: '插入块与卡片模板',
  wikilink: '关联卡片与小节（输入 # 选小节）',
  transclusion: '实时嵌入卡片或小节（输入 # 选小节）',
  tag: '层级标签',
  citation: '引用文献（@引用键）'
} as const;

export function EditorAutocompleteMenu({
  listboxId = 'cure-editor-ac',
  state,
  items,
  editor,
  onClose
}: {
  listboxId?: string;
  state: AutocompleteMenuState;
  items: readonly AutocompleteSuggestionItem[];
  editor: Editor;
  onClose: () => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = listRef.current;
    if (!container || items.length === 0) return;
    const clampedIdx = Math.max(0, Math.min(items.length - 1, state.index));
    const activeEl = container.querySelector<HTMLElement>(`[data-ac-index="${clampedIdx}"]`);
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }, [state.index, state.kind, items.length]);

  if (items.length === 0) return null;

  return (
    <div
      ref={listRef}
      id={listboxId}
      role="listbox"
      aria-label={MENU_HEADER_LABELS[state.kind]}
      className="cure-elevated cure-pop-in absolute max-h-64 w-72 min-w-[260px] overflow-y-auto rounded-[var(--radius-md)] p-1"
      style={{ top: state.top, left: state.left, zIndex: 'var(--z-popover)' }}
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => e.preventDefault()}
    >
      <div className="mb-0.5 border-b border-[var(--hairline)] px-2 py-1 text-[12px] font-medium text-ink-muted">
        {MENU_HEADER_LABELS[state.kind]}
      </div>
      {items.map((item, idx) => {
        const Icon = item.icon;
        const active = idx === state.index;
        return (
          <button
            key={item.id}
            id={getAutocompleteOptionDomId(listboxId, idx)}
            data-ac-index={idx}
            type="button"
            role="option"
            aria-selected={active}
            className="flex w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-left text-[13px] text-ink"
            style={{ backgroundColor: active ? 'var(--wash-hover)' : 'transparent' }}
            onClick={() => {
              item.apply(editor, state);
              onClose();
            }}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Icon size={13.5} strokeWidth={1.65} className="shrink-0 text-ink-muted" />
              <span className="truncate">{item.label}</span>
              {item.detail && <span className="truncate text-[12px] text-ink-muted">· {item.detail}</span>}
            </span>
            {item.badge && (
              <span className="cure-tabular shrink-0 rounded-[var(--radius-xs)] bg-sunken px-1.5 py-0.5 text-[12px] text-ink-muted tabular-nums">
                {item.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

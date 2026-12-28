import type { Editor } from '@tiptap/core';
import {
  buildTagHierarchy,
  flattenTagHierarchy,
  getMergedLeafTags,
  isSubDeskPortalLeaf,
  normalizeTag,
  type Leaf
} from '@cure/core';
import {
  CheckSquare,
  Code,
  FileText,
  Hash,
  Heading1,
  Heading2,
  Heading3,
  Info,
  List,
  ListOrdered,
  Minus,
  Quote,
  Sigma,
  Table as TableIcon
} from 'lucide-react';
import { insertDefaultTable } from './tableExtension';
import { extractMarkdownHeadings } from './wikiLinkUtils';

export type AutocompleteTriggerKind = 'slash' | 'wikilink' | 'tag';

export interface AutocompleteTriggerMatch {
  kind: AutocompleteTriggerKind;
  query: string;
  replaceLength: number;
}

export interface AutocompleteMenuState extends AutocompleteTriggerMatch {
  index: number;
  top: number;
  left: number;
}

export interface AutocompleteSuggestionItem {
  id: string;
  kind: AutocompleteTriggerKind;
  label: string;
  detail?: string;
  badge?: string;
  icon: typeof Heading1;
  apply: (editor: Editor, trigger: AutocompleteTriggerMatch) => void;
}

export interface SlashCommandDef {
  id: string;
  label: string;
  keywords: string;
  icon: typeof Heading1;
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
    id: 'math',
    label: '公式',
    keywords: 'math formula latex katex equation 公式 数学',
    icon: Sigma,
    run: (e) => {
      const { $from } = e.state.selection;
      const lineHasText = $from.parent.textContent.trim().length > 0;
      const type = lineHasText ? 'inlineMath' : 'blockMath';
      e.chain().focus().insertContent({ type, attrs: { latex: '', autoEdit: true } }).run();
    }
  },
  { id: 'table', label: '表格', keywords: 'table grid gfm 表格', icon: TableIcon, run: (e) => insertDefaultTable(e, 3, 3) },
  {
    id: 'callout',
    label: '提示块',
    keywords: 'callout note tip warning important admonition 提示块 标注 说明 注意',
    icon: Info,
    run: (e) =>
      e.chain().focus().insertContent({
        type: 'callout',
        attrs: { calloutType: 'NOTE', title: '' },
        content: [{ type: 'paragraph' }]
      }).run()
  },
  { id: 'quote', label: '引用块', keywords: 'quote blockquote 引用', icon: Quote, run: (e) => e.chain().focus().toggleBlockquote().run() },
  { id: 'code', label: '代码块', keywords: 'code pre 代码', icon: Code, run: (e) => e.chain().focus().toggleCodeBlock().run() },
  { id: 'hr', label: '分隔线', keywords: 'hr divider 分隔', icon: Minus, run: (e) => e.chain().focus().setHorizontalRule().run() }
];

export function fuzzyScore(candidate: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 50;
  const c = candidate.toLowerCase();
  if (c === q) return 1000;
  if (c.startsWith(q)) return 750 - Math.min(80, c.length - q.length);
  const segIdx = c.indexOf(`/${q}`);
  if (segIdx !== -1) return 660 - segIdx;
  const subIdx = c.indexOf(q);
  if (subIdx !== -1) return 520 - Math.min(120, subIdx * 2);
  let qi = 0;
  for (let i = 0; i < c.length && qi < q.length; i++) {
    if (c[i] === q[qi]) qi += 1;
  }
  return qi === q.length ? 240 - Math.min(100, c.length) : -1;
}

export function detectAutocompleteTrigger(textBefore: string): AutocompleteTriggerMatch | null {
  if (!textBefore) return null;

  const wikiMatch = /\[\[([^\[\]\n]*)$/.exec(textBefore);
  if (wikiMatch) {
    return { kind: 'wikilink', query: wikiMatch[1] ?? '', replaceLength: wikiMatch[0].length };
  }

  const slashMatch = /(?:^|\s)(\/([a-zA-Z0-9\u4e00-\u9fff]*))$/.exec(textBefore);
  if (slashMatch) {
    return { kind: 'slash', query: slashMatch[2] ?? '', replaceLength: slashMatch[1]!.length };
  }

  const midLineTag = /[\s(（[【，。；：](#([\p{L}\p{N}_\-\/\u4e00-\u9fff]{0,48}))$/u.exec(textBefore);
  const startLineTag = /^(#([\p{L}\p{N}_\-\/\u4e00-\u9fff]{1,48}))$/u.exec(textBefore);
  const tagMatch = midLineTag ?? startLineTag;
  if (tagMatch) {
    const rawTag = tagMatch[2] ?? '';
    if (rawTag && /^\d+$/.test(rawTag)) return null;
    return { kind: 'tag', query: rawTag, replaceLength: tagMatch[1]!.length };
  }

  return null;
}

function replaceTriggerWithText(
  editor: Editor,
  trigger: AutocompleteTriggerMatch,
  replacement: string,
  consumeClosingBrackets = false
): void {
  const { selection } = editor.state;
  const from = selection.from;
  const deleteFrom = Math.max(0, from - trigger.replaceLength);
  let deleteTo = from;
  if (consumeClosingBrackets) {
    const after = selection.$from.parent.textBetween(
      selection.$from.parentOffset,
      Math.min(selection.$from.parent.content.size, selection.$from.parentOffset + 2),
      undefined,
      '\ufffc'
    );
    if (after.startsWith(']]')) deleteTo += 2;
    else if (after.startsWith(']')) deleteTo += 1;
  }
  editor.chain().focus().insertContentAt({ from: deleteFrom, to: deleteTo }, replacement).run();
}

export function buildWikiLinkSuggestions(
  leaves: Iterable<Leaf>,
  rawQuery: string,
  currentLeafId?: string,
  limit = 9
): AutocompleteSuggestionItem[] {
  const active = [...leaves].filter(
    (l) =>
      l.deletedAtHlc === null &&
      l.id !== currentLeafId &&
      !l.id.startsWith('bench-leaf-') &&
      !isSubDeskPortalLeaf(l)
  );
  const hashIdx = rawQuery.indexOf('#');

  if (hashIdx >= 0) {
    const cardFilter = rawQuery.slice(0, hashIdx).trim();
    const secFilter = rawQuery.slice(hashIdx + 1).trim();
    const scored: Array<{ score: number; updatedAt: number; item: AutocompleteSuggestionItem }> = [];
    for (const leaf of active) {
      const title = leaf.title.trim() || '未命名卡片';
      const cardScore = cardFilter ? fuzzyScore(title, cardFilter) : 100;
      if (cardScore < 0) continue;
      for (const h of extractMarkdownHeadings(leaf.contentMd)) {
        const secScore = fuzzyScore(h.text, secFilter);
        if (secScore < 0) continue;
        const target = `${title}#${h.text}`;
        scored.push({
          score: cardScore + secScore * 2,
          updatedAt: leaf.updatedAt,
          item: {
            id: `sec:${leaf.id}:${h.level}:${h.text}`,
            kind: 'wikilink',
            label: `# ${h.text}`,
            detail: title,
            badge: `H${h.level}`,
            icon: FileText,
            apply: (ed, tr) => replaceTriggerWithText(ed, tr, `[[${target}]]`, true)
          }
        });
      }
    }
    scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    return scored.slice(0, limit).map((s) => s.item);
  }

  const cleanQ = rawQuery.trim();
  const cardRanked: Array<{ score: number; updatedAt: number; item: AutocompleteSuggestionItem }> = [];
  const headingRanked: Array<{ score: number; updatedAt: number; item: AutocompleteSuggestionItem }> = [];
  let hasExact = false;

  for (const leaf of active) {
    const title = leaf.title.trim() || '未命名卡片';
    if (cleanQ && title.toLowerCase() === cleanQ.toLowerCase()) hasExact = true;
    const headings = extractMarkdownHeadings(leaf.contentMd);
    const sc = fuzzyScore(title, cleanQ);
    if (sc >= 0) {
      cardRanked.push({
        score: sc,
        updatedAt: leaf.updatedAt,
        item: {
          id: `card:${leaf.id}`,
          kind: 'wikilink',
          label: title,
          badge: headings.length > 0 ? `#${headings.length}节` : undefined,
          icon: FileText,
          apply: (ed, tr) => replaceTriggerWithText(ed, tr, `[[${title}]]`, true)
        }
      });
    }
    if (cleanQ.length >= 1) {
      for (const h of headings) {
        const hs = fuzzyScore(h.text, cleanQ);
        if (hs >= 240) {
          const target = `${title}#${h.text}`;
          headingRanked.push({
            score: hs - 40,
            updatedAt: leaf.updatedAt,
            item: {
              id: `sec:${leaf.id}:${h.level}:${h.text}`,
              kind: 'wikilink',
              label: `${title} · #${h.text}`,
              badge: `H${h.level}`,
              icon: FileText,
              apply: (ed, tr) => replaceTriggerWithText(ed, tr, `[[${target}]]`, true)
            }
          });
        }
      }
    }
  }

  cardRanked.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  headingRanked.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  const merged = [...cardRanked.slice(0, 6), ...headingRanked.slice(0, 3)]
    .slice(0, limit)
    .map((s) => s.item);

  if (cleanQ && !hasExact) {
    merged.push({
      id: `create-ref:${cleanQ}`,
      kind: 'wikilink',
      label: `引用「${cleanQ}」`,
      badge: '双链',
      icon: FileText,
      apply: (ed, tr) => replaceTriggerWithText(ed, tr, `[[${cleanQ}]]`, true)
    });
  }
  return merged;
}

export function buildTagSuggestions(
  leaves: Iterable<Leaf>,
  rawQuery: string,
  limit = 8
): AutocompleteSuggestionItem[] {
  const tagLists: string[][] = [];
  for (const leaf of leaves) {
    if (leaf.deletedAtHlc !== null || leaf.id.startsWith('bench-leaf-')) continue;
    tagLists.push(getMergedLeafTags(leaf));
  }
  const flat = flattenTagHierarchy(buildTagHierarchy(tagLists));
  const cleanQ = normalizeTag(rawQuery);
  const scored: Array<{ score: number; count: number; item: AutocompleteSuggestionItem }> = [];
  let hasExact = false;

  for (const node of flat) {
    if (cleanQ && node.tag.toLowerCase() === cleanQ.toLowerCase()) hasExact = true;
    const sc = fuzzyScore(node.tag, cleanQ);
    if (sc < 0) continue;
    scored.push({
      score: sc,
      count: node.totalCount,
      item: {
        id: `tag:${node.tag}`,
        kind: 'tag',
        label: `#${node.tag}`,
        badge: `${node.totalCount}`,
        icon: Hash,
        apply: (ed, tr) => replaceTriggerWithText(ed, tr, `#${node.tag} `)
      }
    });
  }

  scored.sort((a, b) => b.score - a.score || b.count - a.count);
  const out = scored.slice(0, limit).map((s) => s.item);
  if (cleanQ && !/^\d+$/.test(cleanQ) && !hasExact) {
    out.push({
      id: `new-tag:${cleanQ}`,
      kind: 'tag',
      label: `#${cleanQ}`,
      badge: '新标签',
      icon: Hash,
      apply: (ed, tr) => replaceTriggerWithText(ed, tr, `#${cleanQ} `)
    });
  }
  return out;
}

export function buildSlashSuggestions(rawQuery: string): AutocompleteSuggestionItem[] {
  const q = rawQuery.trim().toLowerCase();
  return SLASH_ITEMS.filter(
    (item) => !q || item.label.toLowerCase().includes(q) || item.keywords.toLowerCase().includes(q)
  ).map((item) => ({
    id: `slash:${item.id}`,
    kind: 'slash',
    label: item.label,
    icon: item.icon,
    apply: (ed, tr) => {
      const { from } = ed.state.selection;
      const deleteFrom = Math.max(0, from - tr.replaceLength);
      ed.chain().focus().deleteRange({ from: deleteFrom, to: from }).run();
      item.run(ed);
    }
  }));
}

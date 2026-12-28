import type { Editor } from '@tiptap/core';
import {
  buildSourceBibliographyIndex,
  buildTagHierarchy,
  flattenTagHierarchy,
  getMergedLeafTags,
  isSubDeskPortalLeaf,
  normalizeTag,
  type Leaf,
  type Source
} from '@cure/core';
import {
  BookOpen,
  FileSymlink,
  FileText,
  Hash,
  type LucideIcon
} from 'lucide-react';
import { extractMarkdownHeadings } from './wikiLinkUtils';

export type AutocompleteTriggerKind = 'slash' | 'wikilink' | 'transclusion' | 'tag' | 'citation';

export interface AutocompleteTriggerMatch {
  kind: AutocompleteTriggerKind;
  query: string;
  replaceLength: number;
  hasLeadingBracket?: boolean;
  inCitationCluster?: boolean;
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
  icon: LucideIcon;
  apply: (editor: Editor, trigger: AutocompleteTriggerMatch) => void;
}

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

  const transMatch = /!\[\[([^\[\]\n]*)$/.exec(textBefore);
  if (transMatch) {
    return { kind: 'transclusion', query: transMatch[1] ?? '', replaceLength: transMatch[0].length };
  }

  const wikiMatch = /(?<!\!)\[\[([^\[\]\n]*)$/.exec(textBefore);
  if (wikiMatch) {
    return { kind: 'wikilink', query: wikiMatch[1] ?? '', replaceLength: wikiMatch[0].length };
  }

  const multiCiteMatch = /\[[^\[\]\n]*[;；][ \t]*(@([A-Za-z0-9_.:-\u4e00-\u9fff]{0,48}))$/u.exec(
    textBefore
  );
  if (multiCiteMatch) {
    return {
      kind: 'citation',
      query: multiCiteMatch[2] ?? '',
      replaceLength: multiCiteMatch[1]!.length,
      hasLeadingBracket: false,
      inCitationCluster: true
    };
  }

  const bracketCiteMatch = /(?<!\[)(\[@([A-Za-z0-9_.:-\u4e00-\u9fff]{0,48}))$/u.exec(textBefore);
  if (bracketCiteMatch) {
    return {
      kind: 'citation',
      query: bracketCiteMatch[2] ?? '',
      replaceLength: bracketCiteMatch[1]!.length,
      hasLeadingBracket: true
    };
  }

  const bareCiteMatch = /(?<![A-Za-z0-9._%+\-\[])(@([A-Za-z0-9_.:-\u4e00-\u9fff]{0,48}))$/u.exec(
    textBefore
  );
  if (bareCiteMatch) {
    return {
      kind: 'citation',
      query: bareCiteMatch[2] ?? '',
      replaceLength: bareCiteMatch[1]!.length,
      hasLeadingBracket: false
    };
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

export function replaceTriggerWithText(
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

function applyWikiOrTransclusionTarget(
  editor: Editor,
  trigger: AutocompleteTriggerMatch,
  target: string,
  isTransclusion: boolean
): void {
  if (!isTransclusion) {
    replaceTriggerWithText(editor, trigger, `[[${target}]]`, true);
    return;
  }
  const { selection } = editor.state;
  const parent = selection.$from.parent;
  const after = parent.textBetween(
    selection.$from.parentOffset,
    Math.min(parent.content.size, selection.$from.parentOffset + 2),
    undefined,
    '\ufffc'
  );
  const closeLen = after.startsWith(']]') ? 2 : after.startsWith(']') ? 1 : 0;
  const remainingText = (
    parent.textBetween(0, Math.max(0, selection.$from.parentOffset - trigger.replaceLength)) +
    parent.textBetween(Math.min(parent.content.size, selection.$from.parentOffset + closeLen), parent.content.size)
  ).trim();

  if (parent.type.name === 'paragraph' && remainingText.length === 0) {
    const blockFrom = selection.$from.before(selection.$from.depth);
    const blockTo = selection.$from.after(selection.$from.depth);
    editor
      .chain()
      .focus()
      .insertContentAt({ from: blockFrom, to: blockTo }, [
        { type: 'transclusion', attrs: { raw: target } },
        { type: 'paragraph' }
      ])
      .run();
    return;
  }
  replaceTriggerWithText(editor, trigger, `![[${target}]]`, true);
}

export function buildWikiLinkSuggestions(
  leaves: Iterable<Leaf>,
  rawQuery: string,
  currentLeafId?: string,
  limit = 9,
  isTransclusion = false
): AutocompleteSuggestionItem[] {
  const kind: AutocompleteTriggerKind = isTransclusion ? 'transclusion' : 'wikilink';
  const itemIcon = isTransclusion ? FileSymlink : FileText;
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
            kind,
            label: `# ${h.text}`,
            detail: title,
            badge: isTransclusion ? `嵌入 H${h.level}` : `H${h.level}`,
            icon: itemIcon,
            apply: (ed, tr) => applyWikiOrTransclusionTarget(ed, tr, target, isTransclusion)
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
          kind,
          label: title,
          badge: isTransclusion ? '嵌入整卡' : headings.length > 0 ? `#${headings.length}节` : undefined,
          icon: itemIcon,
          apply: (ed, tr) => applyWikiOrTransclusionTarget(ed, tr, title, isTransclusion)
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
              kind,
              label: `${title} · #${h.text}`,
              badge: isTransclusion ? `嵌入 H${h.level}` : `H${h.level}`,
              icon: itemIcon,
              apply: (ed, tr) => applyWikiOrTransclusionTarget(ed, tr, target, isTransclusion)
            }
          });
        }
      }
    }
  }

  cardRanked.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  headingRanked.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  const merged = [...cardRanked.slice(0, 6), ...headingRanked.slice(0, 3)].slice(0, limit).map((s) => s.item);

  if (cleanQ && !hasExact) {
    merged.push({
      id: `create-ref:${cleanQ}`,
      kind,
      label: isTransclusion ? `嵌入「${cleanQ}」` : `引用「${cleanQ}」`,
      badge: isTransclusion ? '嵌入' : '双链',
      icon: itemIcon,
      apply: (ed, tr) => applyWikiOrTransclusionTarget(ed, tr, cleanQ, isTransclusion)
    });
  }
  return merged;
}

export function buildCitationSuggestions(
  sources: Iterable<Source>,
  rawQuery: string,
  limit = 8
): AutocompleteSuggestionItem[] {
  const index = buildSourceBibliographyIndex(sources);
  const cleanQ = rawQuery.trim();
  const scored: Array<{ score: number; updatedAt: number; item: AutocompleteSuggestionItem }> = [];

  for (const { source, meta } of index.values()) {
    const sc = Math.max(
      fuzzyScore(meta.citekey, cleanQ),
      fuzzyScore(meta.title, cleanQ),
      meta.authorText ? fuzzyScore(meta.authorText, cleanQ) : -1,
      meta.year ? fuzzyScore(meta.year, cleanQ) : -1,
      meta.containerTitle ? fuzzyScore(meta.containerTitle, cleanQ) : -1
    );
    if (sc < 0) continue;
    const authorYear = [meta.authors[0]?.family || meta.authorText, meta.year].filter(Boolean).join(' ');
    scored.push({
      score: sc,
      updatedAt: source.updatedAt,
      item: {
        id: `cite:${source.id}:${meta.citekey}`,
        kind: 'citation',
        label: meta.title,
        detail: authorYear || undefined,
        badge: `@${meta.citekey}`,
        icon: BookOpen,
        apply: (ed, tr) =>
          tr.inCitationCluster
            ? replaceTriggerWithText(ed, tr, `@${meta.citekey}`, false)
            : replaceTriggerWithText(ed, tr, `[@${meta.citekey}]`, Boolean(tr.hasLeadingBracket))
      }
    });
  }

  scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  return scored.slice(0, limit).map((s) => s.item);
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

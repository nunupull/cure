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
import { BookOpen, FileSymlink, FileText, Hash, type LucideIcon } from 'lucide-react';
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

export interface DetectAutocompleteOptions {
  /** When true (active CJK IME pre-edit), single intra-syllable spaces in Windows Pinyin do not close `/`, `#`, or `@`. */
  isComposing?: boolean;
}

export function normalizeImeQuery(raw: string): string {
  return raw.replace(/'+/g, '').trim();
}

export function prepareFuzzyQueryVariants(query: string): readonly string[] {
  const qRaw = query.trim().toLowerCase();
  if (!qRaw) return [];
  const deApostrophe = qRaw.includes("'") ? qRaw.replace(/'+/g, '') : qRaw;
  const compact = /\s/.test(deApostrophe) ? deApostrophe.replace(/\s+/g, '') : deApostrophe;
  if (compact !== deApostrophe && deApostrophe !== qRaw) return [qRaw, deApostrophe, compact];
  if (compact !== qRaw) return [qRaw, compact];
  return [qRaw];
}

export function scoreLowerCandidate(candidateLower: string, variants: readonly string[]): number {
  if (variants.length === 0) return 50;
  let best = -1;
  for (let v = 0; v < variants.length; v++) {
    const q = variants[v]!;
    if (!q) continue;
    let score = -1;
    if (candidateLower === q) score = 1000;
    else if (candidateLower.startsWith(q)) {
      score = 750 - Math.min(80, candidateLower.length - q.length);
    } else {
      const segIdx = candidateLower.indexOf(`/${q}`);
      if (segIdx !== -1) score = 660 - segIdx;
      else {
        const subIdx = candidateLower.indexOf(q);
        if (subIdx !== -1) score = 520 - Math.min(120, subIdx * 2);
        else {
          let qi = 0;
          for (let i = 0; i < candidateLower.length && qi < q.length; i++) {
            if (candidateLower.charCodeAt(i) === q.charCodeAt(qi)) qi += 1;
          }
          if (qi === q.length) score = 240 - Math.min(100, candidateLower.length);
        }
      }
    }
    if (score > best) best = score;
  }
  return best;
}

export function fuzzyScore(candidate: string, query: string): number {
  const variants = prepareFuzzyQueryVariants(query);
  if (variants.length === 0) return 50;
  return scoreLowerCandidate(candidate.toLowerCase(), variants);
}

export function detectAutocompleteTrigger(
  textBefore: string,
  opts?: DetectAutocompleteOptions
): AutocompleteTriggerMatch | null {
  if (!textBefore) return null;
  const composing = opts?.isComposing === true;

  const transMatch = /[!！](?:\[\[|【【)([^\[\]【】\n]*)$/.exec(textBefore);
  if (transMatch) {
    return {
      kind: 'transclusion',
      query: transMatch[1] ?? '',
      replaceLength: transMatch[0].length
    };
  }

  const wikiMatch = /(?<![!！])(?:\[\[|【【)([^\[\]【】\n]*)$/.exec(textBefore);
  if (wikiMatch) {
    return {
      kind: 'wikilink',
      query: wikiMatch[1] ?? '',
      replaceLength: wikiMatch[0].length
    };
  }

  const citeTailRe = composing
    ? "[A-Za-z0-9_.:'\\-\\u4e00-\\u9fff]+(?: [A-Za-z0-9_.:'\\-\\u4e00-\\u9fff]+){0,5}|"
    : "[A-Za-z0-9_.:'\\-\\u4e00-\\u9fff]{0,48}";

  const multiCiteMatch = new RegExp(
    `[\\[【][^\\[\\]【】\\n]*[;；][ \\t]*([@＠](${citeTailRe}))$`,
    'u'
  ).exec(textBefore);
  if (multiCiteMatch) {
    return {
      kind: 'citation',
      query: multiCiteMatch[2] ?? '',
      replaceLength: multiCiteMatch[1]!.length,
      hasLeadingBracket: false,
      inCitationCluster: true
    };
  }

  const bracketCiteMatch = new RegExp(`(?<![\\[【])([\\[【][@＠](${citeTailRe}))$`, 'u').exec(
    textBefore
  );
  if (bracketCiteMatch) {
    return {
      kind: 'citation',
      query: bracketCiteMatch[2] ?? '',
      replaceLength: bracketCiteMatch[1]!.length,
      hasLeadingBracket: true
    };
  }

  const bareCiteMatch = new RegExp(`(?<![A-Za-z0-9._%+\\-\\[【])([@＠](${citeTailRe}))$`, 'u').exec(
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

  const slashTailRe = composing
    ? "[a-zA-Z0-9'\\u4e00-\\u9fff]+(?: [a-zA-Z0-9'\\u4e00-\\u9fff]+){0,4}|"
    : "[a-zA-Z0-9'\\u4e00-\\u9fff]*";
  const slashMatch = new RegExp(`(?:^|\\s)([/／](${slashTailRe}))$`, 'u').exec(textBefore);
  if (slashMatch) {
    return { kind: 'slash', query: slashMatch[2] ?? '', replaceLength: slashMatch[1]!.length };
  }

  const tagBody = composing
    ? "[\\p{L}\\p{N}_'\\-\\/\\u4e00-\\u9fff]+(?: [\\p{L}\\p{N}_'\\-\\/\\u4e00-\\u9fff]+){0,4}|"
    : "[\\p{L}\\p{N}_'\\-\\/\\u4e00-\\u9fff]{0,48}";
  const startTagBody = composing
    ? "[\\p{L}\\p{N}_'\\-\\/\\u4e00-\\u9fff]+(?: [\\p{L}\\p{N}_'\\-\\/\\u4e00-\\u9fff]+){0,4}"
    : "[\\p{L}\\p{N}_'\\-\\/\\u4e00-\\u9fff]{1,48}";
  const midLineTag = new RegExp(`[\\s(（\\[【，。；：]([#＃](${tagBody}))$`, 'u').exec(textBefore);
  const startLineTag = new RegExp(`^([#＃](${startTagBody}))$`, 'u').exec(textBefore);
  const tagMatch = midLineTag ?? startLineTag;
  if (tagMatch) {
    const rawTag = tagMatch[2] ?? '';
    if (rawTag && /^\d+$/.test(rawTag)) return null;
    return { kind: 'tag', query: rawTag, replaceLength: tagMatch[1]!.length };
  }

  return null;
}

function measureClosingBracketSpan(after: string): number {
  if (after.startsWith(']]') || after.startsWith('】】')) return 2;
  if (after.startsWith(']') || after.startsWith('】')) return 1;
  return 0;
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
    deleteTo += measureClosingBracketSpan(after);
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
  const closeLen = measureClosingBracketSpan(after);
  const remainingText = (
    parent.textBetween(0, Math.max(0, selection.$from.parentOffset - trigger.replaceLength)) +
    parent.textBetween(
      Math.min(parent.content.size, selection.$from.parentOffset + closeLen),
      parent.content.size
    )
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

/* ---------- Incremental Zero-Alloc Caches for 10,000-Leaf Sub-5ms Keystrokes ---------- */

type ExtractedHeadingItem = ReturnType<typeof extractMarkdownHeadings>[number];
type FlattenedTagItem = ReturnType<typeof flattenTagHierarchy>[number];

interface PrecomputedHeading extends ExtractedHeadingItem {
  textLower: string;
}

interface CachedLeafMeta {
  updatedAt: number;
  contentRef: string;
  tagsRef: readonly string[];
  title: string;
  titleLower: string;
  isPortal: boolean;
  headings: readonly PrecomputedHeading[];
  mergedTags: string[];
}

const leafMetaCache = new Map<string, CachedLeafMeta>();

function getCachedLeafMeta(leaf: Leaf): CachedLeafMeta {
  const hit = leafMetaCache.get(leaf.id);
  if (
    hit &&
    hit.updatedAt === leaf.updatedAt &&
    hit.contentRef === leaf.contentMd &&
    hit.tagsRef === leaf.tags
  ) {
    return hit;
  }
  const title = leaf.title.trim() || '未命名卡片';
  const rawHeadings = extractMarkdownHeadings(leaf.contentMd);
  const next: CachedLeafMeta = {
    updatedAt: leaf.updatedAt,
    contentRef: leaf.contentMd,
    tagsRef: leaf.tags,
    title,
    titleLower: title.toLowerCase(),
    isPortal: isSubDeskPortalLeaf(leaf),
    headings: rawHeadings.map((h) => ({ ...h, textLower: h.text.toLowerCase() })),
    mergedTags: getMergedLeafTags(leaf)
  };
  if (leafMetaCache.size > 25_000) leafMetaCache.clear();
  leafMetaCache.set(leaf.id, next);
  return next;
}

let cachedTagCount = -1;
let cachedTagSum = -1;
let cachedFlattenedTags: ReadonlyArray<{ node: FlattenedTagItem; tagLower: string }> | null = null;

function getCachedFlattenedTags(
  leaves: Iterable<Leaf>
): ReadonlyArray<{ node: FlattenedTagItem; tagLower: string }> {
  const activeLeaves: Leaf[] = [];
  let rollingHash = 17;
  for (const leaf of leaves) {
    if (leaf.deletedAtHlc !== null || leaf.id.startsWith('bench-leaf-')) continue;
    activeLeaves.push(leaf);
    rollingHash = (Math.imul(rollingHash, 31) + (leaf.updatedAt | 0) + leaf.contentMd.length) | 0;
  }
  if (
    cachedFlattenedTags &&
    cachedTagCount === activeLeaves.length &&
    cachedTagSum === rollingHash
  ) {
    return cachedFlattenedTags;
  }
  const tagLists = activeLeaves.map((l) => getCachedLeafMeta(l).mergedTags);
  const flat = flattenTagHierarchy(buildTagHierarchy(tagLists));
  cachedTagCount = activeLeaves.length;
  cachedTagSum = rollingHash;
  cachedFlattenedTags = flat.map((node) => ({ node, tagLower: node.tag.toLowerCase() }));
  return cachedFlattenedTags;
}

interface CachedBibRow {
  source: Source;
  citekey: string;
  citekeyLower: string;
  title: string;
  titleLower: string;
  authorLower: string;
  yearLower: string;
  containerLower: string;
  authorYear: string | undefined;
}

let cachedBibCount = -1;
let cachedBibHash = -1;
let cachedBibRows: readonly CachedBibRow[] | null = null;

function getCachedBibRows(sources: readonly Source[]): readonly CachedBibRow[] {
  let hash = 23;
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i]!;
    hash = (Math.imul(hash, 31) + (s.updatedAt | 0) + s.title.length) | 0;
  }
  if (cachedBibRows && cachedBibCount === sources.length && cachedBibHash === hash) {
    return cachedBibRows;
  }
  const index = buildSourceBibliographyIndex(sources);
  const rows: CachedBibRow[] = [];
  for (const { source, meta } of index.values()) {
    const authorYear = [meta.authors[0]?.family || meta.authorText, meta.year]
      .filter(Boolean)
      .join(' ');
    rows.push({
      source,
      citekey: meta.citekey,
      citekeyLower: meta.citekey.toLowerCase(),
      title: meta.title,
      titleLower: meta.title.toLowerCase(),
      authorLower: meta.authorText ? meta.authorText.toLowerCase() : '',
      yearLower: meta.year ? meta.year.toLowerCase() : '',
      containerLower: meta.containerTitle ? meta.containerTitle.toLowerCase() : '',
      authorYear: authorYear || undefined
    });
  }
  cachedBibCount = sources.length;
  cachedBibHash = hash;
  cachedBibRows = rows;
  return rows;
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
  const active: Array<{ leaf: Leaf; meta: CachedLeafMeta }> = [];
  for (const l of leaves) {
    if (l.deletedAtHlc !== null || l.id === currentLeafId || l.id.startsWith('bench-leaf-')) {
      continue;
    }
    const meta = getCachedLeafMeta(l);
    if (!meta.isPortal) active.push({ leaf: l, meta });
  }

  const normalizedSectionSep = rawQuery.replace(/＃/g, '#');
  const hashIdx = normalizedSectionSep.indexOf('#');

  if (hashIdx >= 0) {
    const cardFilter = normalizedSectionSep.slice(0, hashIdx).trim();
    const secFilter = normalizedSectionSep.slice(hashIdx + 1).trim();
    const cardVariants = prepareFuzzyQueryVariants(cardFilter);
    const secVariants = prepareFuzzyQueryVariants(secFilter);
    const scored: Array<{ score: number; updatedAt: number; item: AutocompleteSuggestionItem }> = [];
    for (let i = 0; i < active.length; i++) {
      const { leaf, meta } = active[i]!;
      const cardScore = cardVariants.length > 0 ? scoreLowerCandidate(meta.titleLower, cardVariants) : 100;
      if (cardScore < 0) continue;
      for (let j = 0; j < meta.headings.length; j++) {
        const h = meta.headings[j]!;
        const secScore = scoreLowerCandidate(h.textLower, secVariants);
        if (secScore < 0) continue;
        const target = `${meta.title}#${h.text}`;
        scored.push({
          score: cardScore + secScore * 2,
          updatedAt: leaf.updatedAt,
          item: {
            id: `sec:${leaf.id}:${h.level}:${h.text}`,
            kind,
            label: `# ${h.text}`,
            detail: meta.title,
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

  const cleanQ = normalizeImeQuery(rawQuery);
  const cleanQLower = cleanQ.toLowerCase();
  const qVariants = prepareFuzzyQueryVariants(rawQuery);
  const cardRanked: Array<{ score: number; updatedAt: number; item: AutocompleteSuggestionItem }> = [];
  const headingRanked: Array<{ score: number; updatedAt: number; item: AutocompleteSuggestionItem }> = [];
  let hasExact = false;

  for (let i = 0; i < active.length; i++) {
    const { leaf, meta } = active[i]!;
    if (cleanQLower && meta.titleLower === cleanQLower) hasExact = true;
    const sc = scoreLowerCandidate(meta.titleLower, qVariants);
    if (sc >= 0) {
      cardRanked.push({
        score: sc,
        updatedAt: leaf.updatedAt,
        item: {
          id: `card:${leaf.id}`,
          kind,
          label: meta.title,
          badge: isTransclusion
            ? '嵌入整卡'
            : meta.headings.length > 0
              ? `#${meta.headings.length}节`
              : undefined,
          icon: itemIcon,
          apply: (ed, tr) => applyWikiOrTransclusionTarget(ed, tr, meta.title, isTransclusion)
        }
      });
    }
    if (cleanQ.length >= 1) {
      for (let j = 0; j < meta.headings.length; j++) {
        const h = meta.headings[j]!;
        const hs = scoreLowerCandidate(h.textLower, qVariants);
        if (hs >= 240) {
          const target = `${meta.title}#${h.text}`;
          headingRanked.push({
            score: hs - 40,
            updatedAt: leaf.updatedAt,
            item: {
              id: `sec:${leaf.id}:${h.level}:${h.text}`,
              kind,
              label: `${meta.title} · #${h.text}`,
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
  const merged = [...cardRanked.slice(0, 6), ...headingRanked.slice(0, 3)]
    .slice(0, limit)
    .map((s) => s.item);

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
  const sourceList = Array.isArray(sources) ? sources : [...sources];
  const rows = getCachedBibRows(sourceList);
  const qVariants = prepareFuzzyQueryVariants(rawQuery);
  const scored: Array<{ score: number; updatedAt: number; item: AutocompleteSuggestionItem }> = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const sc = Math.max(
      scoreLowerCandidate(row.citekeyLower, qVariants),
      scoreLowerCandidate(row.titleLower, qVariants),
      row.authorLower ? scoreLowerCandidate(row.authorLower, qVariants) : -1,
      row.yearLower ? scoreLowerCandidate(row.yearLower, qVariants) : -1,
      row.containerLower ? scoreLowerCandidate(row.containerLower, qVariants) : -1
    );
    if (sc < 0) continue;
    scored.push({
      score: sc,
      updatedAt: row.source.updatedAt,
      item: {
        id: `cite:${row.source.id}:${row.citekey}`,
        kind: 'citation',
        label: row.title,
        detail: row.authorYear,
        badge: `@${row.citekey}`,
        icon: BookOpen,
        apply: (ed, tr) =>
          tr.inCitationCluster
            ? replaceTriggerWithText(ed, tr, `@${row.citekey}`, false)
            : replaceTriggerWithText(ed, tr, `[@${row.citekey}]`, Boolean(tr.hasLeadingBracket))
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
  const flat = getCachedFlattenedTags(leaves);
  const cleanQ = normalizeTag(normalizeImeQuery(rawQuery).replace(/\s+/g, ''));
  const cleanQLower = cleanQ.toLowerCase();
  const qVariants = prepareFuzzyQueryVariants(rawQuery);
  const scored: Array<{ score: number; count: number; item: AutocompleteSuggestionItem }> = [];
  let hasExact = false;

  for (let i = 0; i < flat.length; i++) {
    const { node, tagLower } = flat[i]!;
    if (cleanQLower && tagLower === cleanQLower) hasExact = true;
    const sc = scoreLowerCandidate(tagLower, qVariants);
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

/**
 * Knowledge-graph, hierarchical `#parent/child` tags, unlinked mentions, & calendar helpers:
 * - Wiki-link extraction (`[[Target]]` / `[[Target|Alias]]`)
 * - Hierarchical inline `#tag` & `#parent/child` extraction (skipping code, URLs, ATX `# ` markers, and hex colors)
 * - Hierarchical tag tree builder & prefix matcher (`#parent` matches `#parent` and `#parent/*`)
 * - Bidirectional backlinks index + unlinked mentions detector & safe linker
 * - Local-timezone Daybook date formatting & Monday-first calendar grid
 */

import type { Leaf } from './types';
import { isSubDeskPortalLeaf } from './subdesk';
import { parseWikiLinkTarget } from './wikilink';

function stripCode(md: string): string {
  return md
    .replace(/(?:`{3,}|~{3,})[\s\S]*?(?:`{3,}|~{3,})/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));
}

export interface ParsedWikiLink {
  raw: string;
  target: string;
  section: string | null;
  alias: string | null;
  index: number;
  isTransclusion?: boolean;
}

const WIKI_LINK_TOKEN_RE = /(!?)\[\[([^[\]\n]+)\]\]/g;

export function extractWikiLinks(contentMd: string): ParsedWikiLink[] {
  const masked = stripCode(contentMd);
  const out: ParsedWikiLink[] = [];
  WIKI_LINK_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WIKI_LINK_TOKEN_RE.exec(masked)) !== null) {
    const isTransclusion = m[1] === '!';
    const raw = contentMd.slice(m.index, m.index + m[0].length);
    const parts = parseWikiLinkTarget(m[2] ?? '');
    if (!parts.title) continue;
    out.push({
      raw,
      target: parts.title,
      section: parts.section,
      alias: parts.alias,
      index: m.index,
      isTransclusion
    });
  }
  return out;
}

export function normalizeTag(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, '')
    .replace(/\s+/g, '-')
    .replace(/[，。；：、！？,.!?;:()（）[\]{}"'<>]/g, '')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .slice(0, 64);
}

const INLINE_TAG_RE = /(?:^|[\s(（[【，。；：])#([\p{L}\p{N}_\-\/\u4e00-\u9fff]{1,56})/gu;
const PURE_HEX_COLOR_RE = /^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function extractInlineTags(contentMd: string): string[] {
  if (!contentMd) return [];
  const masked = stripCode(contentMd)
    // Skip URLs so `https://example.com#anchor` is never parsed as a tag
    .replace(/https?:\/\/\S+/g, ' ')
    // Strip only leading ATX heading `# ` markers so `# Heading` is not a tag,
    // while inline tags inside headings (`## 访谈 #课题/样本A`) ARE extracted!
    .replace(/^(\s*)#{1,6}\s+/gm, '$1');

  const seen = new Set<string>();
  INLINE_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_TAG_RE.exec(masked)) !== null) {
    const raw = m[1] ?? '';
    if (/^\d+$/.test(raw) || PURE_HEX_COLOR_RE.test(raw)) continue;
    const clean = normalizeTag(raw);
    // Reject pure numeric segments or empty segments
    if (!clean || /^\d+$/.test(clean)) continue;
    seen.add(clean);
  }
  return [...seen];
}

export function getMergedLeafTags(
  leaf: Pick<Leaf, 'tags' | 'contentMd'> & { title?: string }
): string[] {
  const seen = new Set<string>();
  for (const t of leaf.tags) {
    const clean = normalizeTag(t);
    if (clean) seen.add(clean);
  }
  if (leaf.title) {
    for (const t of extractInlineTags(leaf.title)) {
      seen.add(t);
    }
  }
  for (const t of extractInlineTags(leaf.contentMd)) {
    seen.add(t);
  }
  return [...seen];
}

/* ---------- Hierarchical Tags (`#父标签/子标签`) ---------- */

/**
 * Returns every ancestor prefix plus the full tag itself.
 * Example: `"课题/方法/定量"` -> `["课题", "课题/方法", "课题/方法/定量"]`.
 */
export function getTagAncestors(rawTag: string): string[] {
  const clean = normalizeTag(rawTag);
  if (!clean) return [];
  const parts = clean.split('/').filter(Boolean);
  const out: string[] = [];
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    out.push(acc);
  }
  return out;
}

/**
 * Checks whether a card's tag list matches `filterTag` (exact match OR hierarchical prefix `#filterTag/...`).
 * Never false-matches sibling prefixes (`"课题"` matches `"课题/子项"`, NOT `"课题组"`).
 */
export function matchesTagFilter(leafTags: readonly string[], filterTag: string): boolean {
  const target = normalizeTag(filterTag);
  if (!target) return true;
  const prefix = `${target}/`;
  for (const raw of leafTags) {
    const clean = normalizeTag(raw);
    if (clean === target || clean.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export interface TagHierarchyNode {
  tag: string;
  name: string;
  parentTag: string | null;
  depth: number;
  exactCount: number;
  totalCount: number;
  children: TagHierarchyNode[];
}

export function buildTagHierarchy(
  tagListsByItem: Iterable<readonly string[]>
): TagHierarchyNode[] {
  const exactCounts = new Map<string, number>();
  const totalCounts = new Map<string, number>();

  for (const rawList of tagListsByItem) {
    const exactSeenForCard = new Set<string>();
    const ancestorSeenForCard = new Set<string>();
    for (const raw of rawList) {
      const clean = normalizeTag(raw);
      if (!clean) continue;
      exactSeenForCard.add(clean);
      for (const anc of getTagAncestors(clean)) {
        ancestorSeenForCard.add(anc);
      }
    }
    for (const exact of exactSeenForCard) {
      exactCounts.set(exact, (exactCounts.get(exact) ?? 0) + 1);
    }
    for (const anc of ancestorSeenForCard) {
      totalCounts.set(anc, (totalCounts.get(anc) ?? 0) + 1);
    }
  }

  const nodeMap = new Map<string, TagHierarchyNode>();
  for (const [tag, totalCount] of totalCounts) {
    const parts = tag.split('/');
    const name = parts[parts.length - 1]!;
    const parentTag = parts.length > 1 ? parts.slice(0, -1).join('/') : null;
    nodeMap.set(tag, {
      tag,
      name,
      parentTag,
      depth: parts.length - 1,
      exactCount: exactCounts.get(tag) ?? 0,
      totalCount,
      children: []
    });
  }

  const roots: TagHierarchyNode[] = [];
  for (const node of nodeMap.values()) {
    if (node.parentTag && nodeMap.has(node.parentTag)) {
      nodeMap.get(node.parentTag)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortTree = (list: TagHierarchyNode[]): void => {
    list.sort((a, b) => b.totalCount - a.totalCount || a.tag.localeCompare(b.tag));
    for (const n of list) {
      if (n.children.length > 0) sortTree(n.children);
    }
  };
  sortTree(roots);
  return roots;
}

export function flattenTagHierarchy(nodes: readonly TagHierarchyNode[]): TagHierarchyNode[] {
  const out: TagHierarchyNode[] = [];
  const visit = (list: readonly TagHierarchyNode[]): void => {
    for (const n of list) {
      out.push(n);
      if (n.children.length > 0) visit(n.children);
    }
  };
  visit(nodes);
  return out;
}

/* ---------- Backlinks & Unlinked Mentions ---------- */

export interface BacklinkEntry {
  sourceLeafId: string;
  sourceTitle: string;
  snippet: string;
  isTransclusion?: boolean;
  section?: string | null;
}

export interface OutgoingLinkEntry {
  target: string;
  alias: string | null;
  resolvedLeafId: string | null;
  isTransclusion?: boolean;
  section?: string | null;
}

export interface LeafGraphIndex {
  incoming: Map<string, BacklinkEntry[]>;
  outgoing: Map<string, OutgoingLinkEntry[]>;
  incomingTransclusions: Map<string, BacklinkEntry[]>;
}

export function makeBacklinkSnippet(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 32);
  const end = Math.min(text.length, index + length + 48);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return prefix + text.slice(start, end).replace(/\s+/g, ' ').trim() + suffix;
}

export function buildBacklinksIndex(leaves: Iterable<Leaf>): LeafGraphIndex {
  const list = [...leaves].filter((l) => l.deletedAtHlc === null);
  const byTitleLower = new Map<string, string>();
  const byId = new Set<string>();
  for (const l of list) {
    byId.add(l.id);
    const key = l.title.trim().toLowerCase();
    if (key && !byTitleLower.has(key)) {
      byTitleLower.set(key, l.id);
    }
  }

  const incoming = new Map<string, BacklinkEntry[]>();
  const outgoing = new Map<string, OutgoingLinkEntry[]>();
  const incomingTransclusions = new Map<string, BacklinkEntry[]>();

  for (const l of list) {
    const links = extractWikiLinks(l.contentMd);
    if (links.length === 0) continue;
    const outList: OutgoingLinkEntry[] = [];
    const seenOut = new Set<string>();
    for (const lk of links) {
      const resolved = byId.has(lk.target)
        ? lk.target
        : (byTitleLower.get(lk.target.toLowerCase()) ?? null);
      const outKey = `${lk.isTransclusion ? '!' : ''}${lk.target.toLowerCase()}#${lk.section ?? ''}|${resolved ?? ''}`;
      if (!seenOut.has(outKey)) {
        seenOut.add(outKey);
        outList.push({
          target: lk.target,
          alias: lk.alias,
          resolvedLeafId: resolved,
          isTransclusion: Boolean(lk.isTransclusion),
          section: lk.section
        });
      }
      if (resolved && resolved !== l.id) {
        const entry: BacklinkEntry = {
          sourceLeafId: l.id,
          sourceTitle: l.title || '未命名卡片',
          snippet: makeBacklinkSnippet(l.contentMd, lk.index, lk.raw.length),
          isTransclusion: Boolean(lk.isTransclusion),
          section: lk.section
        };
        const arr = incoming.get(resolved) ?? [];
        arr.push(entry);
        incoming.set(resolved, arr);
        if (lk.isTransclusion) {
          const tArr = incomingTransclusions.get(resolved) ?? [];
          tArr.push(entry);
          incomingTransclusions.set(resolved, tArr);
        }
      }
    }
    if (outList.length > 0) outgoing.set(l.id, outList);
  }

  return { incoming, outgoing, incomingTransclusions };
}

const DEFAULT_PLACEHOLDER_TITLES = new Set([
  '未命名卡片',
  '未命名白板',
  '未命名子白板',
  '未命名笔记',
  '新卡片',
  '新子白板',
  '未入板速记'
]);

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g;
const LATIN_ALNUM_RE = /[A-Za-z0-9]/g;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_]/;

/**
 * Requires `>= 2` CJK characters OR `>= 4` Latin/alphanumeric characters,
 * rejecting empty or generic placeholder card names so short tokens never spam mentions.
 */
export function isEligibleMentionTitle(rawTitle: string): boolean {
  const trimmed = rawTitle.trim();
  if (!trimmed || DEFAULT_PLACEHOLDER_TITLES.has(trimmed)) return false;
  const cjkCount = (trimmed.match(CJK_CHAR_RE) ?? []).length;
  if (cjkCount >= 2) return true;
  const latinCount = (trimmed.match(LATIN_ALNUM_RE) ?? []).length;
  return latinCount >= 4;
}

/**
 * Masks fenced code blocks, inline code, existing `[[...]]` wiki-links,
 * Markdown link/image URLs `[label](url)`, and bare `http(s)://` URLs with equal-length NUL chars
 * so indices align 1:1 with `contentMd`.
 */
function maskProtectedMentionZones(contentMd: string): string {
  return contentMd
    .replace(/(?:`{3,}|~{3,})[\s\S]*?(?:`{3,}|~{3,})/g, (m) => '\0'.repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => '\0'.repeat(m.length))
    .replace(/\[\[[^\]\n]+\]\]/g, (m) => '\0'.repeat(m.length))
    .replace(/!?\[[^\]]*\]\([^)\n]+\)/g, (m) => '\0'.repeat(m.length))
    .replace(/https?:\/\/\S+/g, (m) => '\0'.repeat(m.length));
}

export function findUnlinkedTitleSpans(
  contentMd: string,
  targetTitle: string
): Array<{ index: number; length: number }> {
  const needle = targetTitle.trim();
  if (!isEligibleMentionTitle(needle) || !contentMd) return [];

  const maskedLower = maskProtectedMentionZones(contentMd).toLowerCase();
  const needleLower = needle.toLowerCase();
  const checkStartWordBoundary = ASCII_WORD_CHAR_RE.test(needle[0]!);
  const checkEndWordBoundary = ASCII_WORD_CHAR_RE.test(needle[needle.length - 1]!);

  const spans: Array<{ index: number; length: number }> = [];
  let cursor = 0;
  while (cursor <= maskedLower.length - needleLower.length) {
    const idx = maskedLower.indexOf(needleLower, cursor);
    if (idx === -1) break;
    const end = idx + needleLower.length;

    let boundaryOk = true;
    if (checkStartWordBoundary && idx > 0 && ASCII_WORD_CHAR_RE.test(contentMd[idx - 1]!)) {
      boundaryOk = false;
    }
    if (
      boundaryOk &&
      checkEndWordBoundary &&
      end < contentMd.length &&
      ASCII_WORD_CHAR_RE.test(contentMd[end]!)
    ) {
      boundaryOk = false;
    }

    if (boundaryOk) {
      spans.push({ index: idx, length: needle.length });
      cursor = end;
    } else {
      cursor = idx + 1;
    }
  }
  return spans;
}

export interface UnlinkedMentionEntry {
  sourceLeafId: string;
  sourceTitle: string;
  matchIndex: number;
  matchLength: number;
  matchedText: string;
  occurrenceCount: number;
  snippet: string;
}

export function findUnlinkedMentions(
  targetLeaf: Pick<Leaf, 'id' | 'title' | 'deletedAtHlc'>,
  allLeaves: Iterable<Leaf>
): UnlinkedMentionEntry[] {
  if (targetLeaf.deletedAtHlc !== null) return [];
  const cleanTitle = targetLeaf.title.trim();
  if (!isEligibleMentionTitle(cleanTitle)) return [];

  const results: Array<UnlinkedMentionEntry & { updatedAt: number }> = [];
  for (const candidate of allLeaves) {
    if (
      candidate.id === targetLeaf.id ||
      candidate.deletedAtHlc !== null ||
      candidate.id.startsWith('bench-leaf-') ||
      isSubDeskPortalLeaf(candidate)
    ) {
      continue;
    }
    const spans = findUnlinkedTitleSpans(candidate.contentMd, cleanTitle);
    if (spans.length === 0) continue;
    const first = spans[0]!;
    results.push({
      sourceLeafId: candidate.id,
      sourceTitle: candidate.title || '未命名卡片',
      matchIndex: first.index,
      matchLength: first.length,
      matchedText: candidate.contentMd.slice(first.index, first.index + first.length),
      occurrenceCount: spans.length,
      snippet: makeBacklinkSnippet(candidate.contentMd, first.index, first.length),
      updatedAt: candidate.updatedAt
    });
  }

  results.sort(
    (a, b) => b.updatedAt - a.updatedAt || a.sourceLeafId.localeCompare(b.sourceLeafId)
  );
  return results.map(({ updatedAt: _unused, ...entry }) => entry);
}

/**
 * Safely wraps unlinked plain-text mention(s) of `targetTitle` inside `sourceContentMd`
 * into `[[targetTitle]]` without touching existing `[[...]]` links, code blocks, or URLs.
 */
export function linkUnlinkedMentionInMarkdown(
  sourceContentMd: string,
  targetTitle: string,
  opts?: { allOccurrences?: boolean }
): { contentMd: string; replacedCount: number } {
  const cleanTarget = targetTitle.trim();
  const spans = findUnlinkedTitleSpans(sourceContentMd, cleanTarget);
  if (spans.length === 0) {
    return { contentMd: sourceContentMd, replacedCount: 0 };
  }
  const toReplace = opts?.allOccurrences ? spans : [spans[0]!];
  let out = sourceContentMd;
  for (let i = toReplace.length - 1; i >= 0; i--) {
    const sp = toReplace[i]!;
    out = `${out.slice(0, sp.index)}[[${cleanTarget}]]${out.slice(sp.index + sp.length)}`;
  }
  return { contentMd: out, replacedCount: toReplace.length };
}

/* ---------- Daybook Date Helpers ---------- */

export function formatDaybookDate(input: Date | number = new Date()): string {
  const d = typeof input === 'number' ? new Date(input) : input;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseDaybookDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map((n) => Number.parseInt(n, 10));
  return new Date(y || 2026, (m || 1) - 1, d || 1);
}

export interface CalendarCell {
  iso: string;
  day: number;
  inMonth: boolean;
}

/** Monday-first 6×7 calendar matrix for `monthIndex` (0 = January). */
export function getMonthCalendarGrid(year: number, monthIndex: number): CalendarCell[] {
  const first = new Date(year, monthIndex, 1);
  const weekday = (first.getDay() + 6) % 7; // Mon=0 .. Sun=6
  const start = new Date(year, monthIndex, 1 - weekday);
  const cells: CalendarCell[] = [];
  for (let i = 0; i < 42; i++) {
    const cur = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    cells.push({
      iso: formatDaybookDate(cur),
      day: cur.getDate(),
      inMonth: cur.getMonth() === monthIndex
    });
  }
  return cells;
}

export function countCjkAndLatin(text: string): { cjk: number; latin: number } {
  const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) ?? []).length;
  return { cjk, latin };
}

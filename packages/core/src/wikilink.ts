/**
 * WikiLink `[[卡片#小节|别名]]` target parser, ATX H1–H3 Markdown heading extractor,
 * deterministic Unicode/CJK heading slugifier, and section-aware Leaf resolver.
 */

import type { VaultRelationIndex } from './relationIndex';
import type { Leaf } from './types';

export interface WikiLinkTargetParts {
  /** Card title (or Leaf ID) before `#` and `|`. Empty string when linking to `#本卡小节`. */
  title: string;
  /** Optional `#小节` heading anchor text (trimmed, without leading `#`). */
  section: string | null;
  /** Normalized slug of `section` for resilient heading matching. */
  sectionSlug: string | null;
  /** Optional display alias after `|`. */
  alias: string | null;
}

export interface MarkdownHeadingEntry {
  level: 1 | 2 | 3 | 4 | 5 | 6;
  /** Clean human-readable heading title with inline Markdown syntax stripped. */
  text: string;
  /** Deterministic CJK/Unicode-preserving slug for `#小节` anchor resolution. */
  slug: string;
  /** 1-based line number in `contentMd`. */
  line: number;
  /** Character offset in `contentMd` where this heading starts. */
  offset: number;
}

function stripInlineHeadingDecorations(raw: string): string {
  return raw
    .replace(/\[\[([^[\]|\n]+?)(?:\|([^[\]\n]+?))?\]\]/g, (_m, target: string, alias?: string) =>
      (alias ?? target).trim()
    )
    .replace(/!\[([^\]]*)\]\([^)\n]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|\*|_|~~|==)/g, '')
    .replace(/\s+#+\s*$/, '')
    .trim();
}

export function slugifyMarkdownHeading(rawHeading: string): string {
  const clean = stripInlineHeadingDecorations(rawHeading.replace(/^\s*#{1,6}\s+/, ''))
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\p{L}\p{N}\-\u4e00-\u9fff]/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean;
}

/**
 * Parses any WikiLink inner string or full `[[...]]` token:
 * - `"研究方法"` -> `{ title: "研究方法", section: null, sectionSlug: null, alias: null }`
 * - `"研究方法#样本筛选"` -> `{ title: "研究方法", section: "样本筛选", sectionSlug: "样本筛选", alias: null }`
 * - `"研究方法#样本筛选|详见筛选标准"` -> `{ title: "研究方法", section: "样本筛选", sectionSlug: "样本筛选", alias: "详见筛选标准" }`
 */
export function parseWikiLinkTarget(rawInput: string): WikiLinkTargetParts {
  let inner = String(rawInput ?? '').trim();
  if (inner.startsWith('[[') && inner.endsWith(']]')) {
    inner = inner.slice(2, -2).trim();
  }
  const pipeIdx = inner.indexOf('|');
  const targetAndSection = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
  const rawAlias = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : '';
  const alias = rawAlias.length > 0 ? rawAlias : null;

  const hashIdx = targetAndSection.indexOf('#');
  if (hashIdx === -1) {
    return {
      title: targetAndSection,
      section: null,
      sectionSlug: null,
      alias
    };
  }

  const title = targetAndSection.slice(0, hashIdx).trim();
  const rawSection = targetAndSection.slice(hashIdx + 1).replace(/^#+/, '').trim();
  const section = rawSection.length > 0 ? rawSection : null;
  return {
    title,
    section,
    sectionSlug: section ? slugifyMarkdownHeading(section) || section.toLowerCase() : null,
    alias
  };
}

/**
 * Extracts ATX headings (`#` through `maxLevel`, default H1–H3) while skipping fenced code blocks.
 */
export function extractMarkdownHeadings(
  contentMd: string,
  maxLevel: 1 | 2 | 3 | 4 | 5 | 6 = 3
): MarkdownHeadingEntry[] {
  if (!contentMd) return [];
  const out: MarkdownHeadingEntry[] = [];
  const lines = contentMd.split(/\r?\n/);
  let inFence: string | null = null;
  let offset = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineBreakLen =
      contentMd[offset + line.length] === '\r' && contentMd[offset + line.length + 1] === '\n' ? 2 : 1;
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
      offset += line.length + lineBreakLen;
      continue;
    }
    if (!inFence) {
      const m = /^\s*(#{1,6})\s+(.+?)\s*$/.exec(line);
      if (m) {
        const level = m[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
        if (level <= maxLevel) {
          const text = stripInlineHeadingDecorations(m[2]!);
          if (text) {
            out.push({
              level,
              text,
              slug: slugifyMarkdownHeading(text) || text.toLowerCase(),
              line: i + 1,
              offset
            });
          }
        }
      }
    }
    offset += line.length + lineBreakLen;
  }
  return out;
}

export function matchHeadingInMarkdown(
  contentMd: string,
  sectionQuery: string
): MarkdownHeadingEntry | null {
  const cleanQuery = sectionQuery.replace(/^#+/, '').trim();
  if (!cleanQuery || !contentMd) return null;
  const headings = extractMarkdownHeadings(contentMd, 6);
  if (headings.length === 0) return null;

  const queryLower = cleanQuery.toLowerCase();
  const querySlug = slugifyMarkdownHeading(cleanQuery);

  return (
    headings.find((h) => h.text === cleanQuery) ??
    headings.find((h) => h.text.toLowerCase() === queryLower) ??
    (querySlug ? headings.find((h) => h.slug === querySlug) : undefined) ??
    headings.find((h) => h.text.toLowerCase().includes(queryLower)) ??
    null
  );
}

/**
 * Extracts a concise plain/markdown preview snippet starting at `matchedHeading` (if specified)
 * or from the card body, suitable for WikiLink peek cards.
 */
export function extractWikiLinkSectionPreview(
  leaf: Pick<Leaf, 'title' | 'contentMd' | 'plainText'>,
  matchedHeading: MarkdownHeadingEntry | null,
  maxChars = 220
): string {
  if (matchedHeading && leaf.contentMd) {
    const afterHeading = leaf.contentMd.slice(matchedHeading.offset);
    const lines = afterHeading.split(/\r?\n/);
    const collected: string[] = [];
    for (let i = 1; i < lines.length; i++) {
      const ln = lines[i]!;
      const headingMatch = /^\s*(#{1,6})\s+/.exec(ln);
      if (headingMatch && headingMatch[1]!.length <= matchedHeading.level) break;
      const trimmed = ln.trim();
      if (!trimmed || /^(`{3,}|~{3,})/.test(trimmed)) continue;
      collected.push(
        trimmed
          .replace(/^>\s*/, '')
          .replace(/^[-*+]\s+(\[[ xX]\]\s+)?/, '')
          .replace(/\[\[([^[\]|\n]+?)(?:\|([^[\]\n]+?))?\]\]/g, (_m, t: string, a?: string) => (a ?? t).trim())
          .replace(/(\*\*|__|\*|_|~~|==|`)/g, '')
      );
      if (collected.join(' ').length >= maxChars) break;
    }
    const text = collected.join(' ').trim();
    if (text) return text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}…` : text;
  }

  const base = (leaf.plainText || leaf.contentMd || '').trim();
  if (!base) return '';
  const lines = base
    .split(/\r?\n/)
    .map((l) => l.replace(/^#{1,6}\s+/, '').trim())
    .filter((l) => Boolean(l) && l !== leaf.title.trim());
  const joined = (lines.length > 0 ? lines.join(' ') : base).replace(/\s+/g, ' ').trim();
  return joined.length > maxChars ? `${joined.slice(0, maxChars).trimEnd()}…` : joined;
}

export function resolveWikiLinkLeaf(
  leaves: Iterable<Leaf>,
  rawInput: string,
  opts?: {
    currentLeafId?: string | null;
    relationIndex?: Pick<VaultRelationIndex, 'resolveTitle'> | null;
  }
): {
  leaf: Leaf | null;
  parts: WikiLinkTargetParts;
  matchedHeading: MarkdownHeadingEntry | null;
} {
  const parts = parseWikiLinkTarget(rawInput);
  let matchedLeaf: Leaf | null = null;

  if (opts?.relationIndex) {
    if (!parts.title && parts.section && opts.currentLeafId) {
      matchedLeaf = opts.relationIndex.resolveTitle(opts.currentLeafId) ?? null;
    } else if (parts.title) {
      matchedLeaf = opts.relationIndex.resolveTitle(parts.title) ?? null;
    }
  } else if (!parts.title && parts.section && opts?.currentLeafId) {
    for (const l of leaves) {
      if (l.deletedAtHlc === null && l.id === opts.currentLeafId) {
        matchedLeaf = l;
        break;
      }
    }
  } else if (parts.title) {
    const titleLower = parts.title.toLowerCase();
    let byId: Leaf | null = null;
    let exactTitle: Leaf | null = null;
    let lowerTitle: Leaf | null = null;
    for (const l of leaves) {
      if (l.deletedAtHlc !== null) continue;
      if (l.id === parts.title) {
        byId = l;
        break;
      }
      const trimmed = l.title.trim();
      if (!exactTitle && trimmed === parts.title) {
        exactTitle = l;
      }
      if (!lowerTitle && trimmed.toLowerCase() === titleLower) {
        lowerTitle = l;
      }
    }
    matchedLeaf = byId ?? exactTitle ?? lowerTitle;
  }

  const matchedHeading =
    matchedLeaf && parts.section ? matchHeadingInMarkdown(matchedLeaf.contentMd, parts.section) : null;

  return { leaf: matchedLeaf, parts, matchedHeading };
}

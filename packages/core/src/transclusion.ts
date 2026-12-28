/**
 * Live Card & `#小节` Transclusion (`![[卡片]]` / `![[卡片#小节|别名]]`) slice extractor
 * and cycle-safe recursive Markdown expander (`maxDepth: 3`, branch-scoped ancestor DAG guard).
 */

import { shiftMarkdownHeadings } from './markdown';
import type { Leaf } from './types';
import {
  matchHeadingInMarkdown,
  parseWikiLinkTarget,
  resolveWikiLinkLeaf,
  type MarkdownHeadingEntry,
  type WikiLinkTargetParts
} from './wikilink';

function maskCodeSpans(md: string): string {
  return md
    .replace(/(?:`{3,}|~{3,})[\s\S]*?(?:`{3,}|~{3,})/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));
}

function toLeafIterable(leaves: Iterable<Leaf> | ReadonlyMap<string, Leaf>): Iterable<Leaf> {
  if ('values' in leaves && typeof (leaves as ReadonlyMap<string, Leaf>).get === 'function') {
    return (leaves as ReadonlyMap<string, Leaf>).values();
  }
  return leaves as Iterable<Leaf>;
}

export interface ParsedTransclusionToken {
  raw: string;
  inner: string;
  title: string;
  section: string | null;
  sectionSlug: string | null;
  alias: string | null;
  index: number;
  isStandaloneLine: boolean;
}

const TRANSCLUSION_RE = /!\[\[([^[\]\n]+)\]\]/g;

export function extractTransclusionTokens(contentMd: string): ParsedTransclusionToken[] {
  if (!contentMd || !contentMd.includes('![[')) return [];
  const masked = maskCodeSpans(contentMd);
  const out: ParsedTransclusionToken[] = [];
  TRANSCLUSION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TRANSCLUSION_RE.exec(masked)) !== null) {
    const raw = contentMd.slice(m.index, m.index + m[0].length);
    const inner = raw.slice(3, -2).trim();
    const parts = parseWikiLinkTarget(inner);
    if (!parts.title && !parts.section) continue;

    const lineStart = contentMd.lastIndexOf('\n', m.index - 1) + 1;
    const nextNl = contentMd.indexOf('\n', m.index + raw.length);
    const lineEnd = nextNl === -1 ? contentMd.length : nextNl;
    const fullLine = contentMd.slice(lineStart, lineEnd).trim();

    out.push({
      raw,
      inner,
      title: parts.title,
      section: parts.section,
      sectionSlug: parts.sectionSlug,
      alias: parts.alias,
      index: m.index,
      isStandaloneLine: fullLine === raw
    });
  }
  return out;
}

export interface ExtractedMarkdownSection {
  found: boolean;
  matchedHeading: MarkdownHeadingEntry | null;
  markdown: string;
}

/**
 * Extracts either the entire `contentMd` (when `sectionQuery` is empty/null) or the exact
 * ATX heading section matching `sectionQuery` up to the next heading of equal or higher level,
 * ignoring headings inside fenced code blocks.
 */
export function extractMarkdownSectionSlice(
  contentMd: string,
  sectionQuery?: string | null,
  opts?: { includeHeading?: boolean }
): ExtractedMarkdownSection {
  const normalized = String(contentMd ?? '').replace(/\r\n?/g, '\n');
  const cleanSection = sectionQuery?.replace(/^#+/, '').trim() ?? '';
  if (!cleanSection) {
    return {
      found: true,
      matchedHeading: null,
      markdown: normalized.trim()
    };
  }

  const matched = matchHeadingInMarkdown(normalized, cleanSection);
  if (!matched) {
    return {
      found: false,
      matchedHeading: null,
      markdown: ''
    };
  }

  const includeHeading = opts?.includeHeading !== false;
  const lines = normalized.split('\n');
  const startIdx = Math.max(0, matched.line - 1);
  const collected: string[] = includeHeading ? [lines[startIdx]!] : [];

  let inFence: string | null = null;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
      collected.push(line);
      continue;
    }
    if (!inFence) {
      const headingMatch = /^\s*(#{1,6})\s+/.exec(line);
      if (headingMatch && headingMatch[1]!.length <= matched.level) {
        break;
      }
    }
    collected.push(line);
  }

  return {
    found: true,
    matchedHeading: matched,
    markdown: collected.join('\n').trim()
  };
}

export type TransclusionResolutionStatus =
  | 'ok'
  | 'missing_leaf'
  | 'missing_section'
  | 'cycle'
  | 'max_depth';

export interface ResolvedTransclusion {
  status: TransclusionResolutionStatus;
  leaf: Leaf | null;
  parts: WikiLinkTargetParts;
  matchedHeading: MarkdownHeadingEntry | null;
  markdown: string;
}

export function resolveSingleTransclusion(
  rawTargetOrToken: string,
  leaves: Iterable<Leaf> | ReadonlyMap<string, Leaf>,
  opts?: {
    ancestorLeafIds?: ReadonlySet<string>;
    currentLeafId?: string | null;
    includeSectionHeading?: boolean;
  }
): ResolvedTransclusion {
  const cleaned = rawTargetOrToken.trim().startsWith('![[')
    ? rawTargetOrToken.trim().slice(1)
    : rawTargetOrToken.trim();
  const { leaf, parts, matchedHeading } = resolveWikiLinkLeaf(toLeafIterable(leaves), cleaned, {
    currentLeafId: opts?.currentLeafId
  });

  if (!leaf) {
    return { status: 'missing_leaf', leaf: null, parts, matchedHeading: null, markdown: '' };
  }

  const targetKey = `${leaf.id}#${parts.sectionSlug ?? ''}`;
  if (opts?.ancestorLeafIds && (opts.ancestorLeafIds.has(leaf.id) && (!parts.section || leaf.id !== opts.currentLeafId) || opts.ancestorLeafIds.has(targetKey))) {
    return { status: 'cycle', leaf, parts, matchedHeading, markdown: '' };
  }

  if (parts.section) {
    const slice = extractMarkdownSectionSlice(leaf.contentMd, parts.section, {
      includeHeading: opts?.includeSectionHeading
    });
    if (!slice.found) {
      return { status: 'missing_section', leaf, parts, matchedHeading: null, markdown: '' };
    }
    return {
      status: 'ok',
      leaf,
      parts,
      matchedHeading: slice.matchedHeading,
      markdown: slice.markdown
    };
  }

  return {
    status: 'ok',
    leaf,
    parts,
    matchedHeading: null,
    markdown: leaf.contentMd.replace(/\r\n?/g, '\n').trim()
  };
}

export interface ExpandTransclusionsOptions {
  maxDepth?: number;
  shiftHeadings?: number;
  ancestorLeafIds?: ReadonlySet<string>;
  currentLeafId?: string | null;
  includeSectionHeading?: boolean;
  formatFallback?: (
    parts: WikiLinkTargetParts,
    reason: Exclude<TransclusionResolutionStatus, 'ok'>
  ) => string;
}

function defaultFormatFallback(
  parts: WikiLinkTargetParts,
  reason: Exclude<TransclusionResolutionStatus, 'ok'>
): string {
  const label =
    parts.alias || (parts.section ? `${parts.title || '当前卡片'}#${parts.section}` : parts.title);
  if (reason === 'cycle') return `> [已跳过循环嵌入：${label}]`;
  if (reason === 'max_depth') return `> [嵌套嵌入达到上限：${label}]`;
  if (reason === 'missing_section') return `> [未找到嵌入小节：${label}]`;
  return `> [未找到嵌入卡片：${label}]`;
}

/**
 * Recursively expands `![[卡片]]` & `![[卡片#小节|别名]]` outside code fences/inline code.
 * Branch-scoped `ancestorKeys` stops `A -> B -> A` cycles while allowing diamond DAG reuse (`A -> B -> D` and `A -> C -> D`).
 */
export function expandMarkdownTransclusions(
  md: string,
  leaves: Iterable<Leaf> | ReadonlyMap<string, Leaf>,
  options: ExpandTransclusionsOptions = {}
): string {
  if (!md || !md.includes('![[')) return md;
  const maxDepth = options.maxDepth ?? 3;
  const baseShift = options.shiftHeadings ?? 0;
  const includeSectionHeading = options.includeSectionHeading !== false;
  const formatFallback = options.formatFallback ?? defaultFormatFallback;
  const leafList = [...toLeafIterable(leaves)].filter((l) => l.deletedAtHlc === null);

  const rootAncestors = new Set<string>(options.ancestorLeafIds ?? []);
  if (options.currentLeafId) {
    rootAncestors.add(options.currentLeafId);
    rootAncestors.add(`${options.currentLeafId}#`);
  }

  const expandAtDepth = (
    inputMd: string,
    depth: number,
    ancestors: ReadonlySet<string>,
    currentLeafId: string | null,
    headingShift: number
  ): string => {
    if (!inputMd.includes('![[')) return inputMd;
    const tokens = extractTransclusionTokens(inputMd);
    if (tokens.length === 0) return inputMd;

    let out = inputMd;
    for (let i = tokens.length - 1; i >= 0; i--) {
      const tok = tokens[i]!;
      const parts = parseWikiLinkTarget(tok.inner);

      if (depth >= maxDepth) {
        const fb = formatFallback(parts, 'max_depth');
        out = `${out.slice(0, tok.index)}${fb}${out.slice(tok.index + tok.raw.length)}`;
        continue;
      }

      const res = resolveSingleTransclusion(tok.raw, leafList, {
        ancestorLeafIds: ancestors,
        currentLeafId,
        includeSectionHeading
      });

      if (res.status !== 'ok' || !res.leaf) {
        const reason = res.status === 'ok' ? 'missing_leaf' : res.status;
        const fb = formatFallback(res.parts, reason);
        out = `${out.slice(0, tok.index)}${fb}${out.slice(tok.index + tok.raw.length)}`;
        continue;
      }

      const nextAncestors = new Set(ancestors);
      nextAncestors.add(res.leaf.id);
      nextAncestors.add(`${res.leaf.id}#${res.parts.sectionSlug ?? ''}`);

      let expandedBody = expandAtDepth(
        res.markdown,
        depth + 1,
        nextAncestors,
        res.leaf.id,
        0
      );
      if (headingShift > 0) {
        expandedBody = shiftMarkdownHeadings(expandedBody, headingShift);
      }

      const replacement = tok.isStandaloneLine
        ? expandedBody
        : expandedBody.replace(/\r?\n+/g, ' ').trim();
      out = `${out.slice(0, tok.index)}${replacement}${out.slice(tok.index + tok.raw.length)}`;
    }
    return out;
  };

  return expandAtDepth(md, 0, rootAncestors, options.currentLeafId ?? null, baseShift);
}

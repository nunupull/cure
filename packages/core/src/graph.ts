/**
 * Knowledge-graph & calendar helpers:
 * - Wiki-link extraction (`[[Target]]` / `[[Target|Alias]]`)
 * - Inline `#tag` extraction (skipping code fences, inline code, URLs, and headings)
 * - Bidirectional backlinks index with context snippets
 * - Local-timezone Daybook date formatting & Monday-first calendar grid
 */

import type { Leaf } from './types';

function stripCode(md: string): string {
  return md.replace(/```[\s\S]*?```/g, (m) => ' '.repeat(m.length)).replace(/`[^`\n]+`/g, (m) => ' '.repeat(m.length));
}

export interface ParsedWikiLink {
  raw: string;
  target: string;
  alias: string | null;
  index: number;
}

const WIKI_LINK_RE = /\[\[([^[\]|#\n]+?)(?:#[^[\]|\n]*)?(?:\|([^[\]\n]+?))?\]\]/g;

export function extractWikiLinks(contentMd: string): ParsedWikiLink[] {
  const masked = stripCode(contentMd);
  const out: ParsedWikiLink[] = [];
  WIKI_LINK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WIKI_LINK_RE.exec(masked)) !== null) {
    const target = (m[1] ?? '').trim();
    if (!target) continue;
    const alias = m[2] ? m[2].trim() : null;
    out.push({
      raw: contentMd.slice(m.index, m.index + m[0].length),
      target,
      alias: alias || null,
      index: m.index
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
    .slice(0, 48);
}

const INLINE_TAG_RE = /(?:^|[\s(（[【，。；：])#([\p{L}\p{N}_\-\/\u4e00-\u9fff]{1,40})/gu;

export function extractInlineTags(contentMd: string): string[] {
  const masked = stripCode(contentMd)
    // Skip URLs so `https://example.com#anchor` is never parsed as a tag
    .replace(/https?:\/\/\S+/g, '')
    // Skip ATX headings (`# Title`, `## Subtitle`)
    .replace(/^#{1,6}\s+.*$/gm, '');
  const seen = new Set<string>();
  INLINE_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_TAG_RE.exec(masked)) !== null) {
    const raw = m[1] ?? '';
    // Ignore pure-numeric tokens like `#123` or hex colors `#fff`
    if (/^\d+$/.test(raw) || /^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(raw)) continue;
    const clean = normalizeTag(raw);
    if (clean) seen.add(clean);
  }
  return [...seen];
}

export function getMergedLeafTags(leaf: Pick<Leaf, 'tags' | 'contentMd'>): string[] {
  const seen = new Set<string>();
  for (const t of leaf.tags) {
    const clean = normalizeTag(t);
    if (clean) seen.add(clean);
  }
  for (const t of extractInlineTags(leaf.contentMd)) {
    seen.add(t);
  }
  return [...seen];
}

export interface BacklinkEntry {
  sourceLeafId: string;
  sourceTitle: string;
  snippet: string;
}

export interface OutgoingLinkEntry {
  target: string;
  alias: string | null;
  resolvedLeafId: string | null;
}

export interface LeafGraphIndex {
  incoming: Map<string, BacklinkEntry[]>;
  outgoing: Map<string, OutgoingLinkEntry[]>;
}

function makeSnippet(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 36);
  const end = Math.min(text.length, index + length + 56);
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

  for (const l of list) {
    const links = extractWikiLinks(l.contentMd);
    if (links.length === 0) continue;
    const outList: OutgoingLinkEntry[] = [];
    const seenOut = new Set<string>();
    for (const lk of links) {
      const resolved = byId.has(lk.target)
        ? lk.target
        : (byTitleLower.get(lk.target.toLowerCase()) ?? null);
      const outKey = `${lk.target.toLowerCase()}|${resolved ?? ''}`;
      if (!seenOut.has(outKey)) {
        seenOut.add(outKey);
        outList.push({ target: lk.target, alias: lk.alias, resolvedLeafId: resolved });
      }
      if (resolved && resolved !== l.id) {
        const arr = incoming.get(resolved) ?? [];
        arr.push({
          sourceLeafId: l.id,
          sourceTitle: l.title || '未命名卡片',
          snippet: makeSnippet(l.contentMd, lk.index, lk.raw.length)
        });
        incoming.set(resolved, arr);
      }
    }
    if (outList.length > 0) outgoing.set(l.id, outList);
  }

  return { incoming, outgoing };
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

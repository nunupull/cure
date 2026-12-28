import {
  getMergedLeafTags,
  matchesTagFilter,
  normalizeTag,
  type Leaf,
  type Placement,
  type SearchHit,
  type Source,
  type VaultRelationIndex
} from '@cure/core';
import type { SourceSearchHit } from '../../../../shared/ipc';

function hasNoActivePlacements(
  leafId: string,
  placementIdsByLeaf: ReadonlyMap<string, ReadonlySet<string>>,
  placements: ReadonlyMap<string, Placement>
): boolean {
  const ids = placementIdsByLeaf.get(leafId);
  if (!ids || ids.size === 0) return true;
  for (const pid of ids) {
    const p = placements.get(pid);
    if (p && p.deletedAtHlc === null) return false;
  }
  return true;
}

export interface SearchQueryFacets {
  textQuery: string;
  tagFilters: string[];
  onlyPdf: boolean;
  onlyUnplaced: boolean;
  hasFacets: boolean;
}

export interface HighlightedSnippetSegment {
  text: string;
  highlighted: boolean;
}

export function parseSearchQueryFacets(rawQuery: string): SearchQueryFacets {
  const tagFilters: string[] = [];
  const seenTags = new Set<string>();
  let onlyPdf = false;
  let onlyUnplaced = false;

  const remainingTokens: string[] = [];
  for (const rawToken of String(rawQuery ?? '').trim().split(/\s+/)) {
    if (!rawToken) continue;
    const lower = rawToken.toLowerCase();
    if (lower === 'is:pdf' || lower === 'type:pdf') {
      onlyPdf = true;
      continue;
    }
    if (lower === 'is:unplaced' || lower === 'in:unplaced') {
      onlyUnplaced = true;
      continue;
    }
    if (rawToken.startsWith('#') && rawToken.length > 1) {
      const normalized = normalizeTag(rawToken.slice(1));
      if (normalized) {
        const key = normalized.toLowerCase();
        if (!seenTags.has(key)) {
          seenTags.add(key);
          tagFilters.push(normalized);
        }
        continue;
      }
    }
    remainingTokens.push(rawToken);
  }

  return {
    textQuery: remainingTokens.join(' ').trim(),
    tagFilters,
    onlyPdf,
    onlyUnplaced,
    hasFacets: tagFilters.length > 0 || onlyPdf || onlyUnplaced
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function tokenizeHighlightedSnippet(
  snippet: string,
  fallbackQuery = ''
): HighlightedSnippetSegment[] {
  const raw = String(snippet ?? '');
  if (!raw) return [];

  if (raw.includes('[[') && raw.includes(']]')) {
    const out: HighlightedSnippetSegment[] = [];
    const re = /\[\[([\s\S]*?)\]\]/g;
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      if (m.index > lastIdx) {
        const plain = raw.slice(lastIdx, m.index).replaceAll('[[', '').replaceAll(']]', '');
        if (plain) out.push({ text: plain, highlighted: false });
      }
      const marked = m[1]!.replaceAll('[[', '').replaceAll(']]', '');
      if (marked) out.push({ text: marked, highlighted: true });
      lastIdx = m.index + m[0].length;
    }
    if (lastIdx < raw.length) {
      const tail = raw.slice(lastIdx).replaceAll('[[', '').replaceAll(']]', '');
      if (tail) out.push({ text: tail, highlighted: false });
    }
    if (out.length > 0) return out;
  }

  const clean = raw.replaceAll('[[', '').replaceAll(']]', '');
  const terms = fallbackQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .sort((a, b) => b.length - a.length);
  if (terms.length === 0) return [{ text: clean, highlighted: false }];

  const pattern = new RegExp(`(${terms.map(escapeRegExp).join('|')})`, 'gi');
  const parts = clean.split(pattern);
  const out: HighlightedSnippetSegment[] = [];
  const lowerTerms = new Set(terms.map((t) => t.toLowerCase()));
  for (const part of parts) {
    if (!part) continue;
    out.push({ text: part, highlighted: lowerTerms.has(part.toLowerCase()) });
  }
  return out.length > 0 ? out : [{ text: clean, highlighted: false }];
}

export function filterPaletteSearchResults(params: {
  facets: SearchQueryFacets;
  ftsLeafHits: SearchHit[];
  ftsSourceHits: SourceSearchHit[];
  leaves: ReadonlyMap<string, Leaf>;
  sources: ReadonlyMap<string, Source>;
  placements: ReadonlyMap<string, Placement>;
  placementIdsByLeaf: ReadonlyMap<string, ReadonlySet<string>>;
  scope: 'global' | 'desk';
  activeDeskId: string | null;
  relationIndex?: VaultRelationIndex | null;
}): { leafHits: SearchHit[]; sourceHits: SourceSearchHit[] } {
  const {
    facets,
    ftsLeafHits,
    ftsSourceHits,
    leaves,
    sources,
    placements,
    placementIdsByLeaf,
    scope,
    activeDeskId,
    relationIndex
  } = params;

  const getTags = (leaf: Leaf): readonly string[] =>
    relationIndex ? relationIndex.getLeafTags(leaf) : getMergedLeafTags(leaf);

  const matchesLeafFacets = (leafId: string): boolean => {
    const leaf = leaves.get(leafId);
    if (scope === 'desk' && activeDeskId) {
      const pIds = placementIdsByLeaf.get(leafId);
      if (!pIds) return false;
      let onDesk = false;
      for (const pid of pIds) {
        const pl = placements.get(pid);
        if (pl && pl.deletedAtHlc === null && pl.deskId === activeDeskId) {
          onDesk = true;
          break;
        }
      }
      if (!onDesk) return false;
    }
    if (facets.onlyUnplaced && !hasNoActivePlacements(leafId, placementIdsByLeaf, placements)) {
      return false;
    }
    if (facets.onlyPdf) {
      const src = leaf?.sourceId ? sources.get(leaf.sourceId) : null;
      const isPdfCard =
        src?.kind === 'pdf' ||
        (leaf ? getTags(leaf).some((t) => t.toLowerCase() === 'pdf') : false);
      if (!isPdfCard) return false;
    }
    if (facets.tagFilters.length > 0) {
      if (!leaf) return false;
      const leafTags = getTags(leaf);
      for (const tf of facets.tagFilters) {
        if (!matchesTagFilter(leafTags, tf)) return false;
      }
    }
    return true;
  };

  let leafHits: SearchHit[] = [];
  if (facets.textQuery) {
    leafHits = ftsLeafHits.filter((h) => matchesLeafFacets(h.leafId)).slice(0, 24);
  } else if (facets.hasFacets) {
    leafHits = [...leaves.values()]
      .filter((l) => l.deletedAtHlc === null && matchesLeafFacets(l.id))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 24)
      .map((l) => ({
        leafId: l.id,
        title: l.title || '未命名卡片',
        snippet: l.plainText.slice(0, 96),
        rank: l.updatedAt
      }));
  }

  let sourceHits: SourceSearchHit[] = [];
  const cardOnlyFilter = facets.onlyUnplaced || facets.tagFilters.length > 0;
  if (scope === 'global' && !cardOnlyFilter) {
    if (facets.textQuery) {
      sourceHits = facets.onlyPdf
        ? ftsSourceHits.filter((sh) => {
            const src = sources.get(sh.sourceId);
            return !src || src.kind === 'pdf' || sh.page > 0;
          })
        : ftsSourceHits;
    } else if (facets.onlyPdf) {
      sourceHits = [...sources.values()]
        .filter((s) => s.deletedAtHlc === null && s.kind === 'pdf')
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 16)
        .map((s) => ({
          sourceId: s.id,
          kind: s.kind,
          page: 0,
          title: s.title,
          snippet: s.author ? `${s.author}${s.pageCount ? ` · ${s.pageCount} 页` : ''}` : s.excerpt,
          rank: s.updatedAt
        }));
    }
  }

  return { leafHits, sourceHits };
}

/**
 * Incremental per-leaf `(id, updatedAt, contentMd.length)` relation, tag, heading,
 * and lowercase title lookup index for Cure Mobile (`O(1)` per unchanged leaf at `2,000+` cards).
 */

import {
  buildBacklinksIndex,
  buildTagHierarchy,
  extractMarkdownHeadings,
  flattenTagHierarchy,
  getMergedLeafTags,
  type Leaf,
  type MarkdownHeadingEntry
} from '@cure/core';

type BacklinksIndex = ReturnType<typeof buildBacklinksIndex>;
type FlattenedTagNode = ReturnType<typeof flattenTagHierarchy>[number];

interface CachedLeafParsedEntry {
  updatedAt: number;
  mdLen: number;
  tagsKey: string;
  tags: string[];
  headings: MarkdownHeadingEntry[];
  titleLower: string;
}

export interface MobileRelationSnapshot {
  backlinks: BacklinksIndex;
  tagsByLeafId: Map<string, string[]>;
  flatTagNodes: FlattenedTagNode[];
  topTags: string[];
  getHeadings: (leaf: Leaf) => MarkdownHeadingEntry[];
  resolveTitle: (rawTitle: string) => Leaf | undefined;
}

export class MobileVaultRelationCache {
  private perLeaf = new Map<string, CachedLeafParsedEntry>();
  private lastLeavesRef: ReadonlyArray<Leaf> | null = null;
  private lastSnapshot: MobileRelationSnapshot | null = null;

  sync(leaves: ReadonlyArray<Leaf>): MobileRelationSnapshot {
    if (this.lastLeavesRef === leaves && this.lastSnapshot) {
      return this.lastSnapshot;
    }

    const seenIds = new Set<string>();
    const tagsByLeafId = new Map<string, string[]>();
    const leafByTitleLower = new Map<string, Leaf>();
    const tagCounts = new Map<string, number>();

    for (const leaf of leaves) {
      if (leaf.deletedAtHlc !== null) continue;
      seenIds.add(leaf.id);
      const entry = this.ensureEntry(leaf);
      tagsByLeafId.set(leaf.id, entry.tags);
      if (entry.titleLower && !leafByTitleLower.has(entry.titleLower)) {
        leafByTitleLower.set(entry.titleLower, leaf);
      }
      for (const t of entry.tags) {
        tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
      }
    }

    for (const cachedId of this.perLeaf.keys()) {
      if (!seenIds.has(cachedId)) this.perLeaf.delete(cachedId);
    }

    const backlinks = buildBacklinksIndex(leaves);
    const flatTagNodes = flattenTagHierarchy(buildTagHierarchy(tagsByLeafId.values()));
    const topTags = [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([t]) => t)
      .slice(0, 24);

    const snapshot: MobileRelationSnapshot = {
      backlinks,
      tagsByLeafId,
      flatTagNodes,
      topTags,
      getHeadings: (leaf: Leaf) => this.ensureEntry(leaf).headings,
      resolveTitle: (rawTitle: string) => {
        const clean = rawTitle.split('#', 1)[0]?.trim().toLowerCase() ?? '';
        return clean ? leafByTitleLower.get(clean) : undefined;
      }
    };

    this.lastLeavesRef = leaves;
    this.lastSnapshot = snapshot;
    return snapshot;
  }

  private ensureEntry(leaf: Leaf): CachedLeafParsedEntry {
    const mdLen = leaf.contentMd?.length ?? 0;
    const tagsKey = Array.isArray(leaf.tags) ? leaf.tags.join('\u0001') : '';
    const cached = this.perLeaf.get(leaf.id);
    if (
      cached &&
      cached.updatedAt === leaf.updatedAt &&
      cached.mdLen === mdLen &&
      cached.tagsKey === tagsKey
    ) {
      return cached;
    }
    const next: CachedLeafParsedEntry = {
      updatedAt: leaf.updatedAt,
      mdLen,
      tagsKey,
      tags: getMergedLeafTags(leaf),
      headings: extractMarkdownHeadings(leaf.contentMd || '', 3),
      titleLower: (leaf.title || '').trim().toLowerCase()
    };
    this.perLeaf.set(leaf.id, next);
    return next;
  }
}

export const sharedMobileRelationCache = new MobileVaultRelationCache();

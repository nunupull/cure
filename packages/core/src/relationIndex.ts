/**
 * Incremental per-leaf relation, tag, heading, citation, and backlink index (`v0.9.0`).
 *
 * Eliminates `O(N)` full-vault Markdown regex passes on every editor save, inspector open,
 * autocomplete keystroke, ledger projection, and knowledge-graph filter toggle across `10,000+` cards.
 */

import { extractInlineCitations } from './bibliography';

type InlineCitationCluster = ReturnType<typeof extractInlineCitations>[number];
import { countMixedText } from './flow';
import {
  extractWikiLinks,
  findUnlinkedTitleSpans,
  getMergedLeafTags,
  getTagAncestors,
  isEligibleMentionTitle,
  makeBacklinkSnippet,
  type BacklinkEntry,
  type LeafGraphIndex,
  type OutgoingLinkEntry,
  type ParsedWikiLink,
  type UnlinkedMentionEntry
} from './graph';
import { extractSubDeskTargetId } from './subdesk';
import type { Leaf } from './types';
import { extractMarkdownHeadings, type MarkdownHeadingEntry } from './wikilink';

interface CachedLinkToken {
  link: ParsedWikiLink;
  snippet: string;
}

interface CachedLeafEntry {
  leaf: Leaf;
  title: string;
  titleTrimmed: string;
  titleLower: string;
  contentMd: string;
  plainText: string;
  rawTags: readonly string[];
  kind: Leaf['kind'];
  widgetData: Leaf['widgetData'];
  isBench: boolean;
  subDeskTargetId: string | null;
  isPortal: boolean;
  mergedTags: string[];
  tagPaths: string[];
  headingEntries: MarkdownHeadingEntry[];
  headingTexts: string[];
  linkTokens: CachedLinkToken[];
  inlineCitations: InlineCitationCluster[] | null;
  wordCounts: { cjk: number; latinWords: number } | null;
  contentLower: string | null;
}

const EMPTY_BACKLINKS: readonly BacklinkEntry[] = Object.freeze([]);
const EMPTY_OUTGOING: readonly OutgoingLinkEntry[] = Object.freeze([]);
const EMPTY_HEADINGS: readonly MarkdownHeadingEntry[] = Object.freeze([]);

function shallowTagsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function linkTokensEqual(a: readonly CachedLinkToken[], b: readonly CachedLinkToken[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.snippet !== y.snippet ||
      x.link.target !== y.link.target ||
      x.link.section !== y.link.section ||
      x.link.alias !== y.link.alias ||
      Boolean(x.link.isTransclusion) !== Boolean(y.link.isTransclusion)
    ) {
      return false;
    }
  }
  return true;
}

function computeTagPaths(mergedTags: readonly string[]): string[] {
  if (mergedTags.length === 0) return [];
  const seen = new Set<string>();
  for (const t of mergedTags) {
    for (const anc of getTagAncestors(t)) seen.add(anc);
  }
  return [...seen];
}

function buildLinkTokens(contentMd: string): CachedLinkToken[] {
  if (!contentMd || !contentMd.includes('[[')) return [];
  const links = extractWikiLinks(contentMd);
  if (links.length === 0) return [];
  return links.map((link) => ({
    link,
    snippet: makeBacklinkSnippet(contentMd, link.index, link.raw.length)
  }));
}

export class VaultRelationIndex {
  private entries = new Map<string, CachedLeafEntry>();
  private entriesWithLinks = new Set<string>();
  private byTitleExact = new Map<string, string>();
  private byTitleLower = new Map<string, string>();

  private incoming = new Map<string, BacklinkEntry[]>();
  private outgoing = new Map<string, OutgoingLinkEntry[]>();
  private incomingTransclusions = new Map<string, BacklinkEntry[]>();
  private outgoingTargetsBySource = new Map<string, Set<string>>();

  private tagPathRefCounts = new Map<string, number>();
  private sortedTagsCache: string[] | null = [];

  private lastSyncedMapRef: ReadonlyMap<string, Leaf> | null = null;
  private revision = 0;
  private graphRevision = 0;

  /**
   * Fast-path when syncing directly from Zustand's immutable `Map<string, Leaf>`.
   * Skips iteration completely if the `Map` reference has not changed since last sync.
   */
  syncLeavesMap(leavesMap: ReadonlyMap<string, Leaf>): void {
    if (this.lastSyncedMapRef === leavesMap) return;
    this.syncLeaves(leavesMap.values());
    this.lastSyncedMapRef = leavesMap;
  }

  syncLeaves(leaves: Iterable<Leaf>): void {
    this.lastSyncedMapRef = null;
    const prevEntries = this.entries;
    const nextEntries = new Map<string, CachedLeafEntry>();

    let orderOrDirectoryChanged = false;
    let anyLeafMutated = false;
    const dirtyLinkSourceIds: string[] = [];
    const prevIter = prevEntries.keys();

    for (const leaf of leaves) {
      if (leaf.deletedAtHlc !== null) continue;
      const prevKey = prevIter.next();
      if (prevKey.done || prevKey.value !== leaf.id) {
        orderOrDirectoryChanged = true;
      }

      const prev = prevEntries.get(leaf.id);
      if (prev && prev.leaf === leaf) {
        nextEntries.set(leaf.id, prev);
        continue;
      }

      anyLeafMutated = true;
      const titleChanged = !prev || prev.title !== leaf.title;
      const contentChanged = !prev || prev.contentMd !== leaf.contentMd;
      const plainChanged = !prev || prev.plainText !== leaf.plainText;
      const tagsChanged = !prev || !shallowTagsEqual(prev.rawTags, leaf.tags);
      const assetChanged =
        !prev || prev.kind !== leaf.kind || prev.widgetData !== leaf.widgetData;

      const titleTrimmed = titleChanged ? leaf.title.trim() : prev.titleTrimmed;
      const titleLower = titleChanged ? titleTrimmed.toLowerCase() : prev.titleLower;
      if (!prev || prev.titleTrimmed !== titleTrimmed) {
        orderOrDirectoryChanged = true;
      }

      const subDeskTargetId = assetChanged
        ? extractSubDeskTargetId(leaf)
        : prev.subDeskTargetId;
      const isPortal = subDeskTargetId !== null;
      const isBench = prev ? prev.isBench : leaf.id.startsWith('bench-leaf-');

      const mergedTags =
        !prev || contentChanged || titleChanged || tagsChanged
          ? getMergedLeafTags(leaf)
          : prev.mergedTags;
      const tagPaths =
        !prev || mergedTags !== prev.mergedTags ? computeTagPaths(mergedTags) : prev.tagPaths;

      if (!isBench) {
        if (prev && prev.tagPaths !== tagPaths) {
          this.adjustTagCounts(prev.tagPaths, -1);
          this.adjustTagCounts(tagPaths, 1);
        } else if (!prev) {
          this.adjustTagCounts(tagPaths, 1);
        }
      }

      const headingEntries = contentChanged
        ? leaf.contentMd.includes('#')
          ? extractMarkdownHeadings(leaf.contentMd, 3)
          : []
        : prev.headingEntries;
      const headingTexts =
        contentChanged ? headingEntries.map((h) => h.text) : prev.headingTexts;

      const linkTokens = contentChanged ? buildLinkTokens(leaf.contentMd) : prev.linkTokens;
      const linksActuallyChanged = !prev || !linkTokensEqual(prev.linkTokens, linkTokens);

      if (linkTokens.length > 0) this.entriesWithLinks.add(leaf.id);
      else this.entriesWithLinks.delete(leaf.id);

      if (linksActuallyChanged) {
        dirtyLinkSourceIds.push(leaf.id);
      }

      nextEntries.set(leaf.id, {
        leaf,
        title: leaf.title,
        titleTrimmed,
        titleLower,
        contentMd: leaf.contentMd,
        plainText: leaf.plainText,
        rawTags: leaf.tags,
        kind: leaf.kind,
        widgetData: leaf.widgetData,
        isBench,
        subDeskTargetId,
        isPortal,
        mergedTags,
        tagPaths,
        headingEntries,
        headingTexts,
        linkTokens,
        inlineCitations: contentChanged ? null : prev.inlineCitations,
        wordCounts: plainChanged && contentChanged ? null : prev.wordCounts,
        contentLower: contentChanged ? null : prev.contentLower
      });
    }

    if (!prevIter.next().done || nextEntries.size !== prevEntries.size) {
      orderOrDirectoryChanged = true;
    }

    if (prevEntries.size !== nextEntries.size || orderOrDirectoryChanged) {
      for (const [oldId, oldEntry] of prevEntries) {
        if (!nextEntries.has(oldId)) {
          anyLeafMutated = true;
          this.entriesWithLinks.delete(oldId);
          if (!oldEntry.isBench) {
            this.adjustTagCounts(oldEntry.tagPaths, -1);
          }
        }
      }
    }

    this.entries = nextEntries;
    if (!anyLeafMutated && !orderOrDirectoryChanged) return;

    this.revision += 1;

    if (orderOrDirectoryChanged) {
      this.rebuildDirectoryAndBacklinks();
      this.graphRevision += 1;
    } else if (dirtyLinkSourceIds.length > 0) {
      for (const sourceId of dirtyLinkSourceIds) {
        this.detachSourceLinks(sourceId);
        const entry = this.entries.get(sourceId);
        if (entry && entry.linkTokens.length > 0) {
          this.attachSourceLinks(entry);
        }
      }
      this.graphRevision += 1;
    }
  }

  private adjustTagCounts(tagPaths: readonly string[], delta: 1 | -1): void {
    for (const tag of tagPaths) {
      const next = (this.tagPathRefCounts.get(tag) ?? 0) + delta;
      if (next <= 0) {
        this.tagPathRefCounts.delete(tag);
        this.sortedTagsCache = null;
      } else {
        if (next === 1 && delta === 1) this.sortedTagsCache = null;
        this.tagPathRefCounts.set(tag, next);
      }
    }
  }

  private rebuildDirectoryAndBacklinks(): void {
    this.byTitleExact.clear();
    this.byTitleLower.clear();
    for (const entry of this.entries.values()) {
      if (entry.titleTrimmed && !this.byTitleExact.has(entry.titleTrimmed)) {
        this.byTitleExact.set(entry.titleTrimmed, entry.leaf.id);
      }
      if (entry.titleLower && !this.byTitleLower.has(entry.titleLower)) {
        this.byTitleLower.set(entry.titleLower, entry.leaf.id);
      }
    }

    this.incoming.clear();
    this.outgoing.clear();
    this.incomingTransclusions.clear();
    this.outgoingTargetsBySource.clear();

    for (const sourceId of this.entriesWithLinks) {
      const entry = this.entries.get(sourceId);
      if (entry && entry.linkTokens.length > 0) {
        this.attachSourceLinks(entry);
      }
    }
  }

  private detachSourceLinks(sourceId: string): void {
    this.outgoing.delete(sourceId);
    const oldTargets = this.outgoingTargetsBySource.get(sourceId);
    if (!oldTargets) return;
    for (const targetId of oldTargets) {
      const inc = this.incoming.get(targetId);
      if (inc) {
        const filtered = inc.filter((b) => b.sourceLeafId !== sourceId);
        if (filtered.length > 0) this.incoming.set(targetId, filtered);
        else this.incoming.delete(targetId);
      }
      const trans = this.incomingTransclusions.get(targetId);
      if (trans) {
        const filtered = trans.filter((b) => b.sourceLeafId !== sourceId);
        if (filtered.length > 0) this.incomingTransclusions.set(targetId, filtered);
        else this.incomingTransclusions.delete(targetId);
      }
    }
    this.outgoingTargetsBySource.delete(sourceId);
  }

  private attachSourceLinks(entry: CachedLeafEntry): void {
    const sourceId = entry.leaf.id;
    const outList: OutgoingLinkEntry[] = [];
    const seenOut = new Set<string>();
    const targets = new Set<string>();

    for (const { link: lk, snippet } of entry.linkTokens) {
      const targetLower = lk.target.toLowerCase();
      const resolved = this.entries.has(lk.target)
        ? lk.target
        : (this.byTitleLower.get(targetLower) ?? null);
      const outKey = `${lk.isTransclusion ? '!' : ''}${targetLower}#${lk.section ?? ''}|${resolved ?? ''}`;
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
      if (resolved && resolved !== sourceId) {
        targets.add(resolved);
        const backEntry: BacklinkEntry = {
          sourceLeafId: sourceId,
          sourceTitle: entry.title || '未命名卡片',
          snippet,
          isTransclusion: Boolean(lk.isTransclusion),
          section: lk.section
        };
        const inc = this.incoming.get(resolved);
        if (inc) inc.push(backEntry);
        else this.incoming.set(resolved, [backEntry]);

        if (lk.isTransclusion) {
          const trans = this.incomingTransclusions.get(resolved);
          if (trans) trans.push(backEntry);
          else this.incomingTransclusions.set(resolved, [backEntry]);
        }
      }
    }

    if (outList.length > 0) this.outgoing.set(sourceId, outList);
    if (targets.size > 0) this.outgoingTargetsBySource.set(sourceId, targets);
  }

  getBacklinks(leafId: string): {
    incoming: readonly BacklinkEntry[];
    outgoing: readonly OutgoingLinkEntry[];
    incomingTransclusions: readonly BacklinkEntry[];
  } {
    return {
      incoming: this.incoming.get(leafId) ?? EMPTY_BACKLINKS,
      outgoing: this.outgoing.get(leafId) ?? EMPTY_OUTGOING,
      incomingTransclusions: this.incomingTransclusions.get(leafId) ?? EMPTY_BACKLINKS
    };
  }

  getBacklinksIndex(): LeafGraphIndex {
    return {
      incoming: this.incoming,
      outgoing: this.outgoing,
      incomingTransclusions: this.incomingTransclusions
    };
  }

  resolveTitle(title: string): Leaf | undefined {
    const trimmed = title.trim();
    if (!trimmed) return undefined;
    const byId = this.entries.get(trimmed);
    if (byId) return byId.leaf;
    const exactId = this.byTitleExact.get(trimmed);
    if (exactId) return this.entries.get(exactId)?.leaf;
    const lowerId = this.byTitleLower.get(trimmed.toLowerCase());
    if (lowerId) return this.entries.get(lowerId)?.leaf;
    return undefined;
  }

  getAllTags(): string[] {
    if (!this.sortedTagsCache) {
      this.sortedTagsCache = [...this.tagPathRefCounts.keys()].sort((a, b) =>
        a.localeCompare(b)
      );
    }
    return this.sortedTagsCache;
  }

  getLeafHeadings(leafId: string): string[] {
    const entry = this.entries.get(leafId);
    return entry ? entry.headingTexts : [];
  }

  getLeafHeadingEntries(leafId: string): readonly MarkdownHeadingEntry[] {
    return this.entries.get(leafId)?.headingEntries ?? EMPTY_HEADINGS;
  }

  getLeafTags(leaf: Leaf): readonly string[] {
    const entry = this.entries.get(leaf.id);
    if (entry && entry.leaf === leaf) return entry.mergedTags;
    return getMergedLeafTags(leaf);
  }

  getLeafCitations(leaf: Leaf): readonly InlineCitationCluster[] {
    const entry = this.entries.get(leaf.id);
    if (entry && entry.leaf === leaf) {
      if (!entry.inlineCitations) {
        entry.inlineCitations = leaf.contentMd.includes('@')
          ? extractInlineCitations(leaf.contentMd)
          : [];
      }
      return entry.inlineCitations;
    }
    return leaf.contentMd.includes('@') ? extractInlineCitations(leaf.contentMd) : [];
  }

  getLeafWordCounts(leaf: Leaf): { cjk: number; latinWords: number } {
    const entry = this.entries.get(leaf.id);
    if (entry && entry.leaf === leaf) {
      if (!entry.wordCounts) {
        entry.wordCounts = countMixedText(leaf.plainText);
      }
      return entry.wordCounts;
    }
    return countMixedText(leaf.plainText);
  }

  getSubDeskTargetId(leaf: Leaf): string | null {
    const entry = this.entries.get(leaf.id);
    if (entry && entry.leaf === leaf) return entry.subDeskTargetId;
    return extractSubDeskTargetId(leaf);
  }

  isPortalLeaf(leaf: Leaf): boolean {
    return this.getSubDeskTargetId(leaf) !== null;
  }

  findUnlinkedMentions(
    targetLeaf: Pick<Leaf, 'id' | 'title' | 'deletedAtHlc'>
  ): UnlinkedMentionEntry[] {
    if (targetLeaf.deletedAtHlc !== null) return [];
    const cleanTitle = targetLeaf.title.trim();
    if (!isEligibleMentionTitle(cleanTitle)) return [];
    const needleLower = cleanTitle.toLowerCase();

    const results: Array<UnlinkedMentionEntry & { updatedAt: number }> = [];
    for (const entry of this.entries.values()) {
      if (entry.leaf.id === targetLeaf.id || entry.isBench || entry.isPortal) continue;
      if (!entry.contentMd) continue;
      if (entry.contentLower === null) {
        entry.contentLower = entry.contentMd.toLowerCase();
      }
      if (!entry.contentLower.includes(needleLower)) continue;

      const spans = findUnlinkedTitleSpans(entry.contentMd, cleanTitle);
      if (spans.length === 0) continue;
      const first = spans[0]!;
      results.push({
        sourceLeafId: entry.leaf.id,
        sourceTitle: entry.title || '未命名卡片',
        matchIndex: first.index,
        matchLength: first.length,
        matchedText: entry.contentMd.slice(first.index, first.index + first.length),
        occurrenceCount: spans.length,
        snippet: makeBacklinkSnippet(entry.contentMd, first.index, first.length),
        updatedAt: entry.leaf.updatedAt
      });
    }

    results.sort(
      (a, b) => b.updatedAt - a.updatedAt || a.sourceLeafId.localeCompare(b.sourceLeafId)
    );
    return results.map(({ updatedAt: _unused, ...item }) => item);
  }

  getRevision(): number {
    return this.revision;
  }

  getGraphRevision(): number {
    return this.graphRevision;
  }
}

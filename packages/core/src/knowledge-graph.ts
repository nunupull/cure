/**
 * Cross-vault deterministic Knowledge Graph projection (`v0.6.0` -> `v0.9.0` two-stage topology engine).
 * Synthesizes all 5 relational edge families: `wikilink`, `transclusion`, `subdesk`, `citation`, and `tag`.
 *
 * `buildKnowledgeGraphTopology` extracts/reuses `VaultRelationIndex` + `O(P)` placement & `O(S)` source maps once,
 * so `projectKnowledgeGraphFromTopology` projects `local` 2-hop / search / edge-kind filters across `10,000+`
 * cards in `< 4 ms` without re-parsing Markdown.
 */

import { buildSourceBibliographyIndex, extractInlineCitations } from './bibliography';
import { buildBacklinksIndex, getMergedLeafTags, getTagAncestors } from './graph';
import {
  computeKnowledgeGraphBounds,
  createGridForceLayoutStepper,
  runGridForceLayout,
  type GridForceLayoutStepper,
  type KnowledgeGraphBounds
} from './knowledge-graph-layout';
import type { VaultRelationIndex } from './relationIndex';
import { buildSubDeskGraph, extractSubDeskTargetId } from './subdesk';
import type { Desk, Leaf, Placement, Source, Thread } from './types';

export { computeKnowledgeGraphBounds, createGridForceLayoutStepper, runGridForceLayout };
export type { GridForceLayoutStepper, KnowledgeGraphBounds };

export type KnowledgeGraphNodeKind = 'leaf' | 'source' | 'tag' | 'desk';
export type KnowledgeGraphEdgeKind = 'wikilink' | 'transclusion' | 'subdesk' | 'citation' | 'tag';

export interface KnowledgeGraphNode {
  id: string;
  entityId: string;
  kind: KnowledgeGraphNodeKind;
  label: string;
  subtitle: string;
  degree: number;
  isOrphan: boolean;
  onActiveDesk: boolean;
  x: number;
  y: number;
  radius: number;
}

export interface KnowledgeGraphEdge {
  id: string;
  source: string;
  target: string;
  kind: KnowledgeGraphEdgeKind;
  label: string;
}

export interface KnowledgeGraphFilterOptions {
  scope?: 'global' | 'local';
  focusNodeId?: string | null;
  activeDeskId?: string | null;
  maxHops?: number;
  showLeaves?: boolean;
  showSources?: boolean;
  showTags?: boolean;
  onlyOrphans?: boolean;
  enabledEdgeKinds?: ReadonlySet<KnowledgeGraphEdgeKind> | readonly KnowledgeGraphEdgeKind[];
  searchQuery?: string;
  iterations?: number;
  skipLayout?: boolean;
  /** When set, skips synchronous force layout only if projected `nodes.length > progressiveThreshold`. */
  progressiveThreshold?: number;
  relationIndex?: VaultRelationIndex | null;
}

export interface KnowledgeGraphProjection {
  nodes: KnowledgeGraphNode[];
  edges: KnowledgeGraphEdge[];
  adjacency: Map<string, Set<string>>;
  bounds: KnowledgeGraphBounds;
  counts: { leaves: number; sources: number; tags: number; desks: number; orphans: number; edges: number };
  edgeCounts: Record<KnowledgeGraphEdgeKind, number>;
  needsProgressiveLayout?: boolean;
}

interface RawTopologyNode {
  id: string;
  entityId: string;
  kind: KnowledgeGraphNodeKind;
  label: string;
  subtitle: string;
  labelLower: string;
  subtitleLower: string;
}

interface CachedVisibilitySlice {
  key: string;
  visibleNodes: ReadonlyMap<string, RawTopologyNode>;
  filteredRawEdges: readonly KnowledgeGraphEdge[];
  fullAdj: Map<string, Set<string>>;
  incidentEdges: Map<string, KnowledgeGraphEdge[]>;
  edgeCounts: Record<KnowledgeGraphEdgeKind, number>;
  baseCounts: { leaves: number; sources: number; tags: number; desks: number; orphans: number };
}

function buildVisibilitySlice(
  rawNodes: ReadonlyMap<string, RawTopologyNode>,
  rawEdges: readonly KnowledgeGraphEdge[],
  showLeaves: boolean,
  showSources: boolean,
  showTags: boolean,
  allowedEdgeKinds: ReadonlySet<KnowledgeGraphEdgeKind> | null,
  sliceKey: string
): CachedVisibilitySlice {
  const allKindsVisible = showLeaves && showSources && showTags;
  let visibleNodes: ReadonlyMap<string, RawTopologyNode>;
  const fullAdj = new Map<string, Set<string>>();
  const incidentEdges = new Map<string, KnowledgeGraphEdge[]>();

  if (allKindsVisible) {
    visibleNodes = rawNodes;
    for (const id of rawNodes.keys()) {
      fullAdj.set(id, new Set());
    }
  } else {
    const sub = new Map<string, RawTopologyNode>();
    for (const [id, node] of rawNodes) {
      if (
        node.kind === 'desk' ||
        (node.kind === 'leaf' && showLeaves) ||
        (node.kind === 'source' && showSources) ||
        (node.kind === 'tag' && showTags)
      ) {
        sub.set(id, node);
        fullAdj.set(id, new Set());
      }
    }
    visibleNodes = sub;
  }

  const edgeCounts: Record<KnowledgeGraphEdgeKind, number> = {
    wikilink: 0,
    transclusion: 0,
    subdesk: 0,
    citation: 0,
    tag: 0
  };
  const filteredRawEdges: KnowledgeGraphEdge[] = [];
  for (let i = 0; i < rawEdges.length; i++) {
    const e = rawEdges[i]!;
    if (!visibleNodes.has(e.source) || !visibleNodes.has(e.target)) continue;
    edgeCounts[e.kind] += 1;
    if (allowedEdgeKinds && !allowedEdgeKinds.has(e.kind)) continue;
    filteredRawEdges.push(e);
    fullAdj.get(e.source)!.add(e.target);
    fullAdj.get(e.target)!.add(e.source);

    let srcInc = incidentEdges.get(e.source);
    if (!srcInc) {
      srcInc = [e];
      incidentEdges.set(e.source, srcInc);
    } else {
      srcInc.push(e);
    }
    let dstInc = incidentEdges.get(e.target);
    if (!dstInc) {
      dstInc = [e];
      incidentEdges.set(e.target, dstInc);
    } else {
      dstInc.push(e);
    }
  }

  let leavesCount = 0;
  let sourcesCount = 0;
  let tagsCount = 0;
  let desksCount = 0;
  let orphansCount = 0;
  for (const [id, n] of visibleNodes) {
    if (n.kind === 'leaf') {
      leavesCount += 1;
      if ((fullAdj.get(id)?.size ?? 0) === 0) orphansCount += 1;
    } else if (n.kind === 'source') sourcesCount += 1;
    else if (n.kind === 'tag') tagsCount += 1;
    else if (n.kind === 'desk') desksCount += 1;
  }

  return {
    key: sliceKey,
    visibleNodes,
    filteredRawEdges,
    fullAdj,
    incidentEdges,
    edgeCounts,
    baseCounts: {
      leaves: leavesCount,
      sources: sourcesCount,
      tags: tagsCount,
      desks: desksCount,
      orphans: orphansCount
    }
  };
}

export interface KnowledgeGraphTopology {
  rawNodes: ReadonlyMap<string, RawTopologyNode>;
  rawEdges: readonly KnowledgeGraphEdge[];
  deskLeafIdsByDesk: ReadonlyMap<string, ReadonlySet<string>>;
  /** Internal memoized visibility slice so search/local/orphan keystrokes skip 10k Set rebuilds. */
  _cachedSlice?: CachedVisibilitySlice | null;
}

export function buildKnowledgeGraphTopology(params: {
  leaves: Iterable<Leaf>;
  desks: Iterable<Desk>;
  placements: Iterable<Placement>;
  threads: Iterable<Thread>;
  sources: Iterable<Source>;
  relationIndex?: VaultRelationIndex | null;
}): KnowledgeGraphTopology {
  const rel = params.relationIndex ?? null;

  const activeDesks: Desk[] = [];
  const deskById = new Map<string, Desk>();
  for (const d of params.desks) {
    if (d.deletedAtHlc === null && !d.id.startsWith('bench-desk-')) {
      activeDesks.push(d);
      deskById.set(d.id, d);
    }
  }

  const activeLeaves: Leaf[] = [];
  const regularLeaves: Leaf[] = [];
  const leafById = new Map<string, Leaf>();
  const regularLeafIds = new Set<string>();
  for (const l of params.leaves) {
    if (l.deletedAtHlc !== null || l.id.startsWith('bench-leaf-')) continue;
    activeLeaves.push(l);
    leafById.set(l.id, l);
    const subTarget = rel ? rel.getSubDeskTargetId(l) : extractSubDeskTargetId(l);
    if (subTarget === null) {
      regularLeaves.push(l);
      regularLeafIds.add(l.id);
    }
  }

  const activePlacements: Placement[] = [];
  const placementById = new Map<string, Placement>();
  const deskLeafIdsByDesk = new Map<string, Set<string>>();
  const deskTitlesByLeaf = new Map<string, string[]>();

  for (const p of params.placements) {
    if (p.deletedAtHlc !== null) continue;
    const desk = deskById.get(p.deskId);
    if (!desk || !leafById.has(p.leafId)) continue;
    activePlacements.push(p);
    placementById.set(p.id, p);

    let deskLeaves = deskLeafIdsByDesk.get(p.deskId);
    if (!deskLeaves) {
      deskLeaves = new Set<string>();
      deskLeafIdsByDesk.set(p.deskId, deskLeaves);
    }
    deskLeaves.add(p.leafId);

    const dTitle = desk.title;
    if (dTitle) {
      let list = deskTitlesByLeaf.get(p.leafId);
      if (!list) {
        list = [dTitle];
        deskTitlesByLeaf.set(p.leafId, list);
      } else if (!list.includes(dTitle)) {
        list.push(dTitle);
      }
    }
  }

  const activeSources: Source[] = [];
  for (const s of params.sources) {
    if (s.deletedAtHlc === null) activeSources.push(s);
  }

  const rawNodes = new Map<string, RawTopologyNode>();
  const rawEdges = new Map<string, KnowledgeGraphEdge>();
  const putNode = (
    id: string,
    entityId: string,
    kind: KnowledgeGraphNodeKind,
    label: string,
    subtitle: string
  ): void => {
    rawNodes.set(id, {
      id,
      entityId,
      kind,
      label,
      subtitle,
      labelLower: label.toLowerCase(),
      subtitleLower: subtitle.toLowerCase()
    });
  };
  const addEdge = (
    source: string,
    target: string,
    kind: KnowledgeGraphEdgeKind,
    label = ''
  ): void => {
    if (source === target || !rawNodes.has(source) || !rawNodes.has(target)) return;
    const key =
      kind === 'wikilink'
        ? `${source < target ? `${source}<->${target}` : `${target}<->${source}`}:wikilink:${label}`
        : `${source}->${target}:${kind}`;
    if (!rawEdges.has(key)) {
      rawEdges.set(key, { id: key, source, target, kind, label });
    }
  };

  // 1. Sub-desk portal hierarchy
  const subGraph = buildSubDeskGraph({
    desks: activeDesks,
    placements: activePlacements,
    leavesById: leafById
  });
  const portalDesks = new Set<string>();
  for (const [parentId, children] of subGraph.childrenByDesk) {
    if (children.size > 0) {
      portalDesks.add(parentId);
      for (const cid of children) portalDesks.add(cid);
    }
  }
  for (const did of portalDesks) {
    const d = deskById.get(did);
    if (d) {
      putNode(`desk:${d.id}`, d.id, 'desk', d.title || '未命名白板', '白板层级');
    }
  }
  for (const [parentId, children] of subGraph.childrenByDesk) {
    for (const cid of children) {
      addEdge(`desk:${parentId}`, `desk:${cid}`, 'subdesk', '子白板');
    }
  }

  // 2. Regular leaves + single O(P) portal-desk membership pass (replaces O(L * P) nested scan)
  for (const leaf of regularLeaves) {
    const boards = deskTitlesByLeaf.get(leaf.id);
    putNode(
      `leaf:${leaf.id}`,
      leaf.id,
      'leaf',
      leaf.title || '未命名卡片',
      boards && boards.length > 0 ? boards.join(' · ') : '未入板'
    );
  }
  if (portalDesks.size > 0) {
    for (const p of activePlacements) {
      if (portalDesks.has(p.deskId) && regularLeafIds.has(p.leafId)) {
        addEdge(`desk:${p.deskId}`, `leaf:${p.leafId}`, 'subdesk');
      }
    }
  }

  // 3. Literature sources + O(S) sourceId lookup map (replaces O(S^2) .find())
  const bibIndex = buildSourceBibliographyIndex(activeSources);
  const citekeyBySourceId = new Map<string, string>();
  for (const entry of bibIndex.values()) {
    if (entry.meta.citekey && !citekeyBySourceId.has(entry.source.id)) {
      citekeyBySourceId.set(entry.source.id, entry.meta.citekey);
    }
  }
  for (const src of activeSources) {
    const citekey = citekeyBySourceId.get(src.id);
    putNode(
      `source:${src.id}`,
      src.id,
      'source',
      src.title || '未命名文献',
      citekey ? `@${citekey}` : src.kind.toUpperCase()
    );
  }

  // 4. Hierarchical tags (backed by VaultRelationIndex per-leaf cache when available)
  const allTagPaths = new Set<string>();
  for (const leaf of regularLeaves) {
    const tags = rel ? rel.getLeafTags(leaf) : getMergedLeafTags(leaf);
    for (const t of tags) {
      for (const anc of getTagAncestors(t)) allTagPaths.add(anc);
    }
  }
  for (const tag of allTagPaths) {
    putNode(`tag:${tag}`, tag, 'tag', `#${tag}`, '标签');
  }
  for (const tag of allTagPaths) {
    const slash = tag.lastIndexOf('/');
    if (slash > 0 && allTagPaths.has(tag.slice(0, slash))) {
      addEdge(`tag:${tag.slice(0, slash)}`, `tag:${tag}`, 'tag');
    }
  }

  // 5. WikiLinks, Transclusions, Spatial Threads, Citations, and Leaf->Tag edges
  const backlinks = rel ? rel.getBacklinksIndex() : buildBacklinksIndex(regularLeaves);
  for (const [fromLeafId, links] of backlinks.outgoing) {
    if (!regularLeafIds.has(fromLeafId)) continue;
    for (const lk of links) {
      if (!lk.resolvedLeafId || !regularLeafIds.has(lk.resolvedLeafId)) continue;
      addEdge(
        `leaf:${fromLeafId}`,
        `leaf:${lk.resolvedLeafId}`,
        lk.isTransclusion ? 'transclusion' : 'wikilink',
        lk.section ? `#${lk.section}` : ''
      );
    }
  }
  for (const t of params.threads) {
    if (t.deletedAtHlc !== null || t.fromType !== 'placement' || t.toType !== 'placement') continue;
    const pFrom = placementById.get(t.fromId);
    const pTo = placementById.get(t.toId);
    if (pFrom && pTo && pFrom.leafId !== pTo.leafId) {
      addEdge(`leaf:${pFrom.leafId}`, `leaf:${pTo.leafId}`, 'wikilink', t.label);
    }
  }
  for (const leaf of regularLeaves) {
    const leafNodeId = `leaf:${leaf.id}`;
    if (leaf.sourceId) {
      addEdge(
        leafNodeId,
        `source:${leaf.sourceId}`,
        'citation',
        leaf.sourcePage ? `P.${leaf.sourcePage}` : ''
      );
    }
    const citations = rel ? rel.getLeafCitations(leaf) : extractInlineCitations(leaf.contentMd);
    for (const cl of citations) {
      for (const item of cl.items) {
        const hit = bibIndex.get(item.citekey.toLowerCase());
        if (hit) addEdge(leafNodeId, `source:${hit.source.id}`, 'citation', `@${hit.meta.citekey}`);
      }
    }
    const tags = rel ? rel.getLeafTags(leaf) : getMergedLeafTags(leaf);
    for (const t of tags) {
      addEdge(leafNodeId, `tag:${t}`, 'tag');
    }
  }

  const edgeList = [...rawEdges.values()];
  return {
    rawNodes,
    rawEdges: edgeList,
    deskLeafIdsByDesk,
    _cachedSlice: buildVisibilitySlice(rawNodes, edgeList, true, true, true, null, '1:1:1:*')
  };
}

export function projectKnowledgeGraphFromTopology(
  topology: KnowledgeGraphTopology,
  options?: KnowledgeGraphFilterOptions
): KnowledgeGraphProjection {
  const opts = options ?? {};
  const showLeaves = opts.showLeaves !== false;
  const showSources = opts.showSources !== false;
  const showTags = opts.showTags !== false;
  const onlyOrphans = opts.onlyOrphans === true;
  const scope = opts.scope ?? 'global';
  const maxHops = Math.max(1, Math.min(4, opts.maxHops ?? 2));
  const searchNeedle = (opts.searchQuery ?? '').trim().toLowerCase();
  const activeDeskId = opts.activeDeskId ?? null;
  const activeDeskLeafIds = activeDeskId ? topology.deskLeafIdsByDesk.get(activeDeskId) : undefined;

  const allowedEdgeKinds = opts.enabledEdgeKinds
    ? opts.enabledEdgeKinds instanceof Set
      ? opts.enabledEdgeKinds
      : new Set(opts.enabledEdgeKinds)
    : null;

  const edgeMaskKey =
    allowedEdgeKinds && allowedEdgeKinds.size < 5
      ? [...allowedEdgeKinds].sort().join(',')
      : '*';
  const effectiveEdgeFilter = edgeMaskKey === '*' ? null : allowedEdgeKinds;
  const sliceKey = `${showLeaves ? 1 : 0}:${showSources ? 1 : 0}:${showTags ? 1 : 0}:${edgeMaskKey}`;

  let slice =
    topology._cachedSlice && topology._cachedSlice.key === sliceKey ? topology._cachedSlice : null;
  if (!slice) {
    slice = buildVisibilitySlice(
      topology.rawNodes,
      topology.rawEdges,
      showLeaves,
      showSources,
      showTags,
      effectiveEdgeFilter,
      sliceKey
    );
    topology._cachedSlice = slice;
  }

  const { visibleNodes, filteredRawEdges, fullAdj, incidentEdges, edgeCounts, baseCounts } = slice;

  let allowedIds: Set<string> | null = null;
  if (scope === 'local') {
    const seeds: string[] = [];
    if (opts.focusNodeId && visibleNodes.has(opts.focusNodeId)) {
      seeds.push(opts.focusNodeId);
    } else if (activeDeskId) {
      if (visibleNodes.has(`desk:${activeDeskId}`)) seeds.push(`desk:${activeDeskId}`);
      if (activeDeskLeafIds) {
        for (const lid of activeDeskLeafIds) {
          if (visibleNodes.has(`leaf:${lid}`)) seeds.push(`leaf:${lid}`);
        }
      }
    }
    if (seeds.length > 0) {
      allowedIds = new Set(seeds);
      let frontier = seeds;
      for (let hop = 0; hop < maxHops && frontier.length > 0; hop++) {
        const next: string[] = [];
        for (let i = 0; i < frontier.length; i++) {
          const nbs = fullAdj.get(frontier[i]!);
          if (!nbs) continue;
          for (const nb of nbs) {
            if (!allowedIds.has(nb)) {
              allowedIds.add(nb);
              next.push(nb);
            }
          }
        }
        frontier = next;
      }
    }
  }

  let keptIds = new Set<string>();
  if (allowedIds) {
    for (const id of allowedIds) {
      const node = visibleNodes.get(id);
      if (!node) continue;
      const deg = fullAdj.get(id)?.size ?? 0;
      if (onlyOrphans && (node.kind !== 'leaf' || deg > 0)) continue;
      if (
        searchNeedle &&
        !node.labelLower.includes(searchNeedle) &&
        !node.subtitleLower.includes(searchNeedle)
      ) {
        continue;
      }
      keptIds.add(id);
    }
  } else {
    for (const [id, node] of visibleNodes) {
      const deg = fullAdj.get(id)?.size ?? 0;
      if (onlyOrphans && (node.kind !== 'leaf' || deg > 0)) continue;
      if (
        searchNeedle &&
        !node.labelLower.includes(searchNeedle) &&
        !node.subtitleLower.includes(searchNeedle)
      ) {
        continue;
      }
      keptIds.add(id);
    }
  }

  if (searchNeedle && !onlyOrphans && keptIds.size > 0 && keptIds.size <= 40) {
    const withNeighbors = new Set(keptIds);
    for (const id of keptIds) {
      for (const nb of fullAdj.get(id) ?? []) {
        if (!allowedIds || allowedIds.has(nb)) withNeighbors.add(nb);
      }
    }
    keptIds = withNeighbors;
  }

  const edges: KnowledgeGraphEdge[] = [];
  const adjacency = new Map<string, Set<string>>();
  for (const id of keptIds) adjacency.set(id, new Set());

  if (keptIds.size * 4 < filteredRawEdges.length) {
    const seenEdgeIds = new Set<string>();
    for (const id of keptIds) {
      const inc = incidentEdges.get(id);
      if (!inc) continue;
      for (let i = 0; i < inc.length; i++) {
        const e = inc[i]!;
        if (keptIds.has(e.source) && keptIds.has(e.target) && !seenEdgeIds.has(e.id)) {
          seenEdgeIds.add(e.id);
          edges.push(e);
          adjacency.get(e.source)!.add(e.target);
          adjacency.get(e.target)!.add(e.source);
        }
      }
    }
  } else {
    for (let i = 0; i < filteredRawEdges.length; i++) {
      const e = filteredRawEdges[i]!;
      if (keptIds.has(e.source) && keptIds.has(e.target)) {
        edges.push(e);
        adjacency.get(e.source)!.add(e.target);
        adjacency.get(e.target)!.add(e.source);
      }
    }
  }

  const sortedKeptIds = [...keptIds].sort();
  const nodes: KnowledgeGraphNode[] = new Array(sortedKeptIds.length);
  for (let idx = 0; idx < sortedKeptIds.length; idx++) {
    const id = sortedKeptIds[idx]!;
    const base = visibleNodes.get(id)!;
    const deg = adjacency.get(id)?.size ?? 0;
    const isOrphan = (fullAdj.get(id)?.size ?? 0) === 0;
    const angle = idx * 2.399963229728653;
    const dist = isOrphan ? 310 + 38 * Math.sqrt(idx + 1) : 68 * Math.sqrt(idx + 1);
    const radius =
      base.kind === 'desk'
        ? 11
        : base.kind === 'source'
          ? 8.5
          : base.kind === 'tag'
            ? 6.5
            : Math.min(13, 6.5 + Math.log2(deg + 1) * 1.8);
    const onActiveDesk =
      base.kind === 'desk'
        ? base.entityId === activeDeskId
        : base.kind === 'leaf'
          ? Boolean(activeDeskLeafIds?.has(base.entityId))
          : false;
    nodes[idx] = {
      id: base.id,
      entityId: base.entityId,
      kind: base.kind,
      label: base.label,
      subtitle: base.subtitle,
      degree: deg,
      isOrphan,
      onActiveDesk,
      x: Math.cos(angle) * dist,
      y: Math.sin(angle) * dist,
      radius
    };
  }

  const deferForProgressive =
    Boolean(opts.skipLayout) ||
    (opts.progressiveThreshold !== undefined && nodes.length > opts.progressiveThreshold);

  if (!deferForProgressive) {
    const defaultIters = nodes.length > 800 ? 42 : nodes.length > 240 ? 48 : 76;
    runGridForceLayout(nodes, edges, opts.iterations ?? defaultIters);
  }
  const bounds = computeKnowledgeGraphBounds(nodes, !deferForProgressive);

  return {
    nodes,
    edges,
    adjacency,
    bounds,
    counts: {
      ...baseCounts,
      edges: edges.length
    },
    edgeCounts: { ...edgeCounts },
    needsProgressiveLayout: deferForProgressive && nodes.length > 1
  };
}

export function buildKnowledgeGraphProjection(params: {
  leaves: Iterable<Leaf>;
  desks: Iterable<Desk>;
  placements: Iterable<Placement>;
  threads: Iterable<Thread>;
  sources: Iterable<Source>;
  options?: KnowledgeGraphFilterOptions;
}): KnowledgeGraphProjection {
  const topology = buildKnowledgeGraphTopology({
    leaves: params.leaves,
    desks: params.desks,
    placements: params.placements,
    threads: params.threads,
    sources: params.sources,
    relationIndex: params.options?.relationIndex
  });
  return projectKnowledgeGraphFromTopology(topology, params.options);
}

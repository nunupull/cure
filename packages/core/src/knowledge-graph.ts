/**
 * Cross-vault deterministic Knowledge Graph projection (`v0.6.0`).
 * Synthesizes all 5 relational edge families: `wikilink`, `transclusion`, `subdesk`, `citation`, and `tag`.
 */

import { buildSourceBibliographyIndex, extractInlineCitations } from './bibliography';
import { buildBacklinksIndex, getMergedLeafTags, getTagAncestors } from './graph';
import { runGridForceLayout } from './knowledge-graph-layout';
import { buildSubDeskGraph, extractSubDeskTargetId } from './subdesk';
import type { Desk, Leaf, Placement, Source, Thread } from './types';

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
}

export interface KnowledgeGraphProjection {
  nodes: KnowledgeGraphNode[];
  edges: KnowledgeGraphEdge[];
  adjacency: Map<string, Set<string>>;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  counts: { leaves: number; sources: number; tags: number; desks: number; orphans: number; edges: number };
  edgeCounts: Record<KnowledgeGraphEdgeKind, number>;
}

export function buildKnowledgeGraphProjection(params: {
  leaves: Iterable<Leaf>;
  desks: Iterable<Desk>;
  placements: Iterable<Placement>;
  threads: Iterable<Thread>;
  sources: Iterable<Source>;
  options?: KnowledgeGraphFilterOptions;
}): KnowledgeGraphProjection {
  const opts = params.options ?? {};
  const showLeaves = opts.showLeaves !== false;
  const showSources = opts.showSources !== false;
  const showTags = opts.showTags !== false;
  const onlyOrphans = opts.onlyOrphans === true;
  const scope = opts.scope ?? 'global';
  const maxHops = Math.max(1, Math.min(4, opts.maxHops ?? 2));
  const searchNeedle = (opts.searchQuery ?? '').trim().toLowerCase();

  const activeDesks = [...params.desks].filter((d) => d.deletedAtHlc === null && !d.id.startsWith('bench-desk-'));
  const deskById = new Map(activeDesks.map((d) => [d.id, d]));
  const activeLeaves = [...params.leaves].filter((l) => l.deletedAtHlc === null && !l.id.startsWith('bench-leaf-'));
  const leafById = new Map(activeLeaves.map((l) => [l.id, l]));
  const activePlacements = [...params.placements].filter(
    (p) => p.deletedAtHlc === null && deskById.has(p.deskId) && leafById.has(p.leafId)
  );
  const placementById = new Map(activePlacements.map((p) => [p.id, p]));
  const activeSources = [...params.sources].filter((s) => s.deletedAtHlc === null);

  const activeDeskLeafIds = new Set<string>();
  const deskTitlesByLeaf = new Map<string, string[]>();
  for (const p of activePlacements) {
    if (opts.activeDeskId && p.deskId === opts.activeDeskId) activeDeskLeafIds.add(p.leafId);
    const dTitle = deskById.get(p.deskId)?.title;
    if (dTitle) {
      const list = deskTitlesByLeaf.get(p.leafId) ?? [];
      if (!list.includes(dTitle)) list.push(dTitle);
      deskTitlesByLeaf.set(p.leafId, list);
    }
  }

  const rawNodes = new Map<string, Omit<KnowledgeGraphNode, 'degree' | 'isOrphan' | 'x' | 'y' | 'radius'>>();
  const rawEdges = new Map<string, KnowledgeGraphEdge>();
  const addEdge = (source: string, target: string, kind: KnowledgeGraphEdgeKind, label = ''): void => {
    if (source === target || !rawNodes.has(source) || !rawNodes.has(target)) return;
    const key =
      kind === 'wikilink'
        ? `${[source, target].sort().join('<->')}:wikilink:${label}`
        : `${source}->${target}:${kind}`;
    if (!rawEdges.has(key)) rawEdges.set(key, { id: key, source, target, kind, label });
  };

  const subGraph = buildSubDeskGraph({ desks: activeDesks, placements: activePlacements, leavesById: leafById });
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
      rawNodes.set(`desk:${d.id}`, {
        id: `desk:${d.id}`,
        entityId: d.id,
        kind: 'desk',
        label: d.title || '未命名白板',
        subtitle: '白板层级',
        onActiveDesk: d.id === opts.activeDeskId
      });
    }
  }
  for (const [parentId, children] of subGraph.childrenByDesk) {
    for (const cid of children) addEdge(`desk:${parentId}`, `desk:${cid}`, 'subdesk', '子白板');
  }

  const regularLeaves = activeLeaves.filter((l) => extractSubDeskTargetId(l) === null);
  if (showLeaves) {
    for (const leaf of regularLeaves) {
      const boards = deskTitlesByLeaf.get(leaf.id) ?? [];
      rawNodes.set(`leaf:${leaf.id}`, {
        id: `leaf:${leaf.id}`,
        entityId: leaf.id,
        kind: 'leaf',
        label: leaf.title || '未命名卡片',
        subtitle: boards.length > 0 ? boards.join(' · ') : '未入板',
        onActiveDesk: activeDeskLeafIds.has(leaf.id)
      });
      for (const p of activePlacements) {
        if (p.leafId === leaf.id && portalDesks.has(p.deskId)) addEdge(`desk:${p.deskId}`, `leaf:${leaf.id}`, 'subdesk');
      }
    }
  }

  const bibIndex = buildSourceBibliographyIndex(activeSources);
  if (showSources) {
    for (const src of activeSources) {
      const entry = [...bibIndex.values()].find((v) => v.source.id === src.id);
      rawNodes.set(`source:${src.id}`, {
        id: `source:${src.id}`,
        entityId: src.id,
        kind: 'source',
        label: src.title || '未命名文献',
        subtitle: entry?.meta.citekey ? `@${entry.meta.citekey}` : src.kind.toUpperCase(),
        onActiveDesk: false
      });
    }
  }

  if (showTags) {
    const allTagPaths = new Set<string>();
    for (const leaf of regularLeaves) {
      for (const t of getMergedLeafTags(leaf)) {
        for (const anc of getTagAncestors(t)) allTagPaths.add(anc);
      }
    }
    for (const tag of allTagPaths) {
      rawNodes.set(`tag:${tag}`, { id: `tag:${tag}`, entityId: tag, kind: 'tag', label: `#${tag}`, subtitle: '标签', onActiveDesk: false });
    }
    for (const tag of allTagPaths) {
      const slash = tag.lastIndexOf('/');
      if (slash > 0 && allTagPaths.has(tag.slice(0, slash))) addEdge(`tag:${tag.slice(0, slash)}`, `tag:${tag}`, 'tag');
    }
  }

  const backlinks = buildBacklinksIndex(regularLeaves);
  for (const [fromLeafId, links] of backlinks.outgoing) {
    for (const lk of links) {
      if (!lk.resolvedLeafId) continue;
      addEdge(`leaf:${fromLeafId}`, `leaf:${lk.resolvedLeafId}`, lk.isTransclusion ? 'transclusion' : 'wikilink', lk.section ? `#${lk.section}` : '');
    }
  }
  for (const t of params.threads) {
    if (t.deletedAtHlc !== null || t.fromType !== 'placement' || t.toType !== 'placement') continue;
    const pFrom = placementById.get(t.fromId);
    const pTo = placementById.get(t.toId);
    if (pFrom && pTo && pFrom.leafId !== pTo.leafId) addEdge(`leaf:${pFrom.leafId}`, `leaf:${pTo.leafId}`, 'wikilink', t.label);
  }
  for (const leaf of regularLeaves) {
    const leafNodeId = `leaf:${leaf.id}`;
    if (showSources) {
      if (leaf.sourceId) addEdge(leafNodeId, `source:${leaf.sourceId}`, 'citation', leaf.sourcePage ? `P.${leaf.sourcePage}` : '');
      for (const cl of extractInlineCitations(leaf.contentMd)) {
        for (const item of cl.items) {
          const hit = bibIndex.get(item.citekey.toLowerCase());
          if (hit) addEdge(leafNodeId, `source:${hit.source.id}`, 'citation', `@${hit.meta.citekey}`);
        }
      }
    }
    if (showTags) {
      for (const t of getMergedLeafTags(leaf)) addEdge(leafNodeId, `tag:${t}`, 'tag');
    }
  }

  const edgeCounts: Record<KnowledgeGraphEdgeKind, number> = {
    wikilink: 0,
    transclusion: 0,
    subdesk: 0,
    citation: 0,
    tag: 0
  };
  for (const e of rawEdges.values()) edgeCounts[e.kind] += 1;

  const allowedEdgeKinds = opts.enabledEdgeKinds
    ? opts.enabledEdgeKinds instanceof Set
      ? opts.enabledEdgeKinds
      : new Set(opts.enabledEdgeKinds)
    : null;

  const filteredRawEdges = allowedEdgeKinds
    ? [...rawEdges.values()].filter((e) => allowedEdgeKinds.has(e.kind))
    : [...rawEdges.values()];

  const fullAdj = new Map<string, Set<string>>();
  for (const id of rawNodes.keys()) fullAdj.set(id, new Set());
  for (const e of filteredRawEdges) {
    fullAdj.get(e.source)?.add(e.target);
    fullAdj.get(e.target)?.add(e.source);
  }

  let allowedIds: Set<string> | null = null;
  if (scope === 'local') {
    const seeds: string[] = [];
    if (opts.focusNodeId && rawNodes.has(opts.focusNodeId)) seeds.push(opts.focusNodeId);
    else if (opts.activeDeskId) {
      if (rawNodes.has(`desk:${opts.activeDeskId}`)) seeds.push(`desk:${opts.activeDeskId}`);
      for (const lid of activeDeskLeafIds) if (rawNodes.has(`leaf:${lid}`)) seeds.push(`leaf:${lid}`);
    }
    if (seeds.length > 0) {
      allowedIds = new Set(seeds);
      let frontier = [...seeds];
      for (let hop = 0; hop < maxHops && frontier.length > 0; hop++) {
        const next: string[] = [];
        for (const cur of frontier) {
          for (const nb of fullAdj.get(cur) ?? []) {
            if (!allowedIds.has(nb)) { allowedIds.add(nb); next.push(nb); }
          }
        }
        frontier = next;
      }
    }
  }

  let keptIds = new Set<string>();
  for (const [id, node] of rawNodes) {
    if (allowedIds && !allowedIds.has(id)) continue;
    const deg = fullAdj.get(id)?.size ?? 0;
    if (onlyOrphans && (node.kind !== 'leaf' || deg > 0)) continue;
    if (searchNeedle && !node.label.toLowerCase().includes(searchNeedle) && !node.subtitle.toLowerCase().includes(searchNeedle)) continue;
    keptIds.add(id);
  }
  if (searchNeedle && !onlyOrphans && keptIds.size > 0 && keptIds.size <= 40) {
    const withNeighbors = new Set(keptIds);
    for (const id of keptIds) {
      for (const nb of fullAdj.get(id) ?? []) if (!allowedIds || allowedIds.has(nb)) withNeighbors.add(nb);
    }
    keptIds = withNeighbors;
  }

  const edges = filteredRawEdges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target));
  const adjacency = new Map<string, Set<string>>();
  for (const id of keptIds) adjacency.set(id, new Set());
  for (const e of edges) {
    adjacency.get(e.source)?.add(e.target);
    adjacency.get(e.target)?.add(e.source);
  }

  const nodes: KnowledgeGraphNode[] = [...keptIds].sort().map((id, idx) => {
    const base = rawNodes.get(id)!;
    const deg = adjacency.get(id)?.size ?? 0;
    const isOrphan = (fullAdj.get(id)?.size ?? 0) === 0;
    const angle = idx * 2.399963229728653;
    const dist = isOrphan ? 310 + 38 * Math.sqrt(idx + 1) : 68 * Math.sqrt(idx + 1);
    const radius =
      base.kind === 'desk' ? 11 : base.kind === 'source' ? 8.5 : base.kind === 'tag' ? 6.5 : Math.min(13, 6.5 + Math.log2(deg + 1) * 1.8);
    return { ...base, degree: deg, isOrphan, x: Math.cos(angle) * dist, y: Math.sin(angle) * dist, radius };
  });

  runGridForceLayout(nodes, edges, opts.iterations ?? (nodes.length > 800 ? 42 : 76));

  let minX = -240, minY = -180, maxX = 240, maxY = 180;
  if (nodes.length > 0) {
    minX = Infinity; minY = Infinity; maxX = -Infinity; maxY = -Infinity;
    for (const n of nodes) {
      n.x = Math.round(n.x * 10) / 10;
      n.y = Math.round(n.y * 10) / 10;
      if (n.x - 40 < minX) minX = n.x - 40;
      if (n.y - 40 < minY) minY = n.y - 40;
      if (n.x + 40 > maxX) maxX = n.x + 40;
      if (n.y + 40 > maxY) maxY = n.y + 40;
    }
  }

  let leavesCount = 0, sourcesCount = 0, tagsCount = 0, desksCount = 0, orphansCount = 0;
  for (const [id, n] of rawNodes) {
    if (n.kind === 'leaf') { leavesCount += 1; if ((fullAdj.get(id)?.size ?? 0) === 0) orphansCount += 1; }
    else if (n.kind === 'source') sourcesCount += 1;
    else if (n.kind === 'tag') tagsCount += 1;
    else if (n.kind === 'desk') desksCount += 1;
  }

  return {
    nodes,
    edges,
    adjacency,
    bounds: { minX, minY, maxX, maxY },
    counts: { leaves: leavesCount, sources: sourcesCount, tags: tagsCount, desks: desksCount, orphans: orphansCount, edges: edges.length },
    edgeCounts
  };
}

import {
  LEAF_STATUS_LIST,
  buildTagHierarchy,
  countMixedText,
  getLeafDeskAppearances,
  getMergedLeafTags,
  isSubDeskPortalLeaf,
  matchesTagFilter,
  type Desk,
  type FlowRole,
  type Folio,
  type Leaf,
  type LeafDeskAppearance,
  type LeafStatus,
  type Placement,
  type Source,
  type TagHierarchyNode,
  type VaultRelationIndex
} from '@cure/core';

export type LedgerViewMode = 'table' | 'kanban';
export type LedgerGroupBy = 'role' | 'tag' | 'desk' | 'status';
export type LedgerRoleFilter = 'all' | FlowRole | 'unplaced';

export interface LedgerRow {
  leaf: Leaf;
  tags: string[];
  appearances: LeafDeskAppearance[];
  deskNames: string[];
  onActiveDeskPlacement: LeafDeskAppearance | null;
  primaryPlacement: LeafDeskAppearance | null;
  effectiveRole: FlowRole | 'unplaced';
  sourceLabel: string | null;
  wordCount: number;
  wordLabel: string;
}

export const STATUS_META: Record<
  LeafStatus,
  { label: string; dot: string; bg: string; color: string }
> = {
  inbox: {
    label: '收集箱',
    dot: 'var(--sem-warning)',
    bg: 'var(--sem-warning-soft)',
    color: 'var(--sem-warning)'
  },
  note: {
    label: '笔记',
    dot: 'var(--accent-indigo)',
    bg: 'var(--accent-indigo-soft)',
    color: 'var(--accent-indigo)'
  },
  draft: {
    label: '草稿',
    dot: 'var(--accent-seal)',
    bg: 'var(--accent-seal-soft)',
    color: 'var(--accent-seal)'
  },
  done: {
    label: '已完成',
    dot: 'var(--sem-success)',
    bg: 'var(--sem-success-soft)',
    color: 'var(--sem-success)'
  }
};

export const ROLE_META: Record<
  FlowRole | 'unplaced',
  { label: string; dot: string; bg: string; color: string }
> = {
  body: {
    label: '正文',
    dot: 'var(--accent-indigo)',
    bg: 'var(--accent-indigo-soft)',
    color: 'var(--accent-indigo)'
  },
  aside: {
    label: '旁注',
    dot: 'var(--accent-seal)',
    bg: 'var(--accent-seal-soft)',
    color: 'var(--accent-seal)'
  },
  excluded: {
    label: '不入笔记',
    dot: 'var(--ink-muted)',
    bg: 'var(--surface-sunken)',
    color: 'var(--ink-secondary)'
  },
  unplaced: {
    label: '未入板',
    dot: 'var(--sem-warning)',
    bg: 'var(--sem-warning-soft)',
    color: 'var(--sem-warning)'
  }
};

export const FLOW_ROLE_OPTIONS: ReadonlyArray<{ id: FlowRole; label: string }> = [
  { id: 'body', label: '正文' },
  { id: 'aside', label: '旁注' },
  { id: 'excluded', label: '不入笔记' }
];

export function buildLedgerRows(params: {
  leaves: ReadonlyMap<string, Leaf>;
  desks: ReadonlyMap<string, Desk>;
  folios: ReadonlyMap<string, Folio>;
  placements: ReadonlyMap<string, Placement>;
  placementIdsByLeaf?: ReadonlyMap<string, ReadonlySet<string>>;
  sources: ReadonlyMap<string, Source>;
  activeDeskId: string | null;
  relationIndex?: VaultRelationIndex | null;
}): LedgerRow[] {
  const rel = params.relationIndex ?? null;
  let placementsByLeafId: Map<string, Placement[]> | null = null;
  if (!params.placementIdsByLeaf) {
    placementsByLeafId = new Map<string, Placement[]>();
    for (const p of params.placements.values()) {
      if (p.deletedAtHlc !== null) continue;
      const list = placementsByLeafId.get(p.leafId);
      if (list) list.push(p);
      else placementsByLeafId.set(p.leafId, [p]);
    }
  }

  const out: LedgerRow[] = [];

  for (const leaf of params.leaves.values()) {
    if (leaf.deletedAtHlc !== null || leaf.id.startsWith('bench-leaf-')) continue;
    if (rel ? rel.isPortalLeaf(leaf) : isSubDeskPortalLeaf(leaf)) continue;

    let leafPlacements: Placement[] = [];
    if (params.placementIdsByLeaf) {
      const pids = params.placementIdsByLeaf.get(leaf.id);
      if (pids && pids.size > 0) {
        for (const pid of pids) {
          const p = params.placements.get(pid);
          if (p) leafPlacements.push(p);
        }
      }
    } else {
      leafPlacements = placementsByLeafId?.get(leaf.id) ?? [];
    }

    const appearances =
      leafPlacements.length > 0
        ? getLeafDeskAppearances({
            leafId: leaf.id,
            placements: leafPlacements,
            desksById: params.desks,
            foliosById: params.folios
          })
        : [];
    const deskNames: string[] = [];
    for (let i = 0; i < appearances.length; i++) {
      const dt = appearances[i]!.deskTitle;
      if (!deskNames.includes(dt)) deskNames.push(dt);
    }
    const onActiveDeskPlacement =
      (params.activeDeskId
        ? appearances.find((a) => a.deskId === params.activeDeskId)
        : undefined) ?? null;
    const primaryPlacement = onActiveDeskPlacement ?? appearances[0] ?? null;
    const effectiveRole: FlowRole | 'unplaced' = primaryPlacement
      ? primaryPlacement.flowRole
      : 'unplaced';

    const src = leaf.sourceId ? params.sources.get(leaf.sourceId) : undefined;
    const sourceLabel = src
      ? src.kind === 'pdf' && leaf.sourcePage
        ? `${src.title} · P.${leaf.sourcePage}`
        : src.title
      : null;

    const counts = rel ? rel.getLeafWordCounts(leaf) : countMixedText(leaf.plainText);
    const wordCount = counts.cjk + counts.latinWords;
    const wordLabel =
      counts.latinWords > 0 ? `${counts.cjk} 字 · ${counts.latinWords} 词` : `${counts.cjk} 字`;
    const tags = rel ? (rel.getLeafTags(leaf) as string[]) : getMergedLeafTags(leaf);

    out.push({
      leaf,
      tags,
      appearances,
      deskNames,
      onActiveDeskPlacement,
      primaryPlacement,
      effectiveRole,
      sourceLabel,
      wordCount,
      wordLabel
    });
  }

  return out;
}

export function filterLedgerRows(params: {
  rows: readonly LedgerRow[];
  query: string;
  statusFilter: LeafStatus | 'all';
  roleFilter: LedgerRoleFilter;
  deskFilter: string; // 'all' | 'unplaced' | deskId
  tagFilter: string | null;
}): LedgerRow[] {
  const q = params.query.trim().toLowerCase();
  if (
    !q &&
    params.statusFilter === 'all' &&
    params.roleFilter === 'all' &&
    params.deskFilter === 'all' &&
    !params.tagFilter
  ) {
    return [...params.rows];
  }
  return params.rows.filter((r) => {
    if (params.statusFilter !== 'all' && r.leaf.status !== params.statusFilter) return false;
    if (params.roleFilter !== 'all' && r.effectiveRole !== params.roleFilter) return false;
    if (params.deskFilter === 'unplaced' && r.appearances.length > 0) return false;
    if (
      params.deskFilter !== 'all' &&
      params.deskFilter !== 'unplaced' &&
      !r.appearances.some((a) => a.deskId === params.deskFilter)
    ) {
      return false;
    }
    if (params.tagFilter && !matchesTagFilter(r.tags, params.tagFilter)) return false;
    if (!q) return true;
    return (
      r.leaf.title.toLowerCase().includes(q) ||
      r.leaf.plainText.toLowerCase().includes(q) ||
      r.tags.some((t) => t.toLowerCase().includes(q)) ||
      r.deskNames.some((d) => d.toLowerCase().includes(q))
    );
  });
}

export interface KanbanColumnSpec {
  id: string;
  title: string;
  dot: string;
  rows: LedgerRow[];
  groupBy: LedgerGroupBy;
  targetValue: string;
}

export function buildKanbanColumns(params: {
  rows: readonly LedgerRow[];
  groupBy: LedgerGroupBy;
  tagTree: readonly TagHierarchyNode[];
  activeTagFilter: string | null;
  desks: ReadonlyMap<string, Desk>;
}): KanbanColumnSpec[] {
  const sorted = [...params.rows].sort((a, b) => b.leaf.updatedAt - a.leaf.updatedAt);

  if (params.groupBy === 'role') {
    const roles: Array<FlowRole | 'unplaced'> = ['body', 'aside', 'excluded', 'unplaced'];
    return roles.map((role) => ({
      id: `role:${role}`,
      title: ROLE_META[role].label,
      dot: ROLE_META[role].dot,
      rows: sorted.filter((r) => r.effectiveRole === role),
      groupBy: 'role',
      targetValue: role
    }));
  }

  if (params.groupBy === 'desk') {
    const liveDesks = [...params.desks.values()]
      .filter((d) => d.deletedAtHlc === null && !d.id.startsWith('bench-desk-'))
      .sort((a, b) => a.createdAt - b.createdAt);
    const cols: KanbanColumnSpec[] = liveDesks.map((d) => ({
      id: `desk:${d.id}`,
      title: d.title || '未命名白板',
      dot: 'var(--accent-indigo)',
      rows: sorted.filter((r) => r.appearances.some((a) => a.deskId === d.id)),
      groupBy: 'desk',
      targetValue: d.id
    }));
    cols.push({
      id: 'desk:__unplaced__',
      title: '未入板',
      dot: 'var(--sem-warning)',
      rows: sorted.filter((r) => r.appearances.length === 0),
      groupBy: 'desk',
      targetValue: '__unplaced__'
    });
    return cols;
  }

  if (params.groupBy === 'tag') {
    // When filtered to a parent tag that has children, show its sub-tags as columns; otherwise show top-level tags
    let tagNodes: readonly TagHierarchyNode[] = params.tagTree;
    if (params.activeTagFilter) {
      const findNode = (list: readonly TagHierarchyNode[]): TagHierarchyNode | null => {
        for (const n of list) {
          if (n.tag === params.activeTagFilter) return n;
          const found = findNode(n.children);
          if (found) return found;
        }
        return null;
      };
      const matchedNode = findNode(params.tagTree);
      if (matchedNode && matchedNode.children.length > 0) {
        tagNodes = matchedNode.children;
      }
    }
    const cols: KanbanColumnSpec[] = tagNodes.slice(0, 12).map((node) => ({
      id: `tag:${node.tag}`,
      title: `#${node.tag}`,
      dot: 'var(--accent-seal)',
      rows: sorted.filter((r) => matchesTagFilter(r.tags, node.tag)),
      groupBy: 'tag',
      targetValue: node.tag
    }));
    const untagged = sorted.filter((r) => r.tags.length === 0);
    if (untagged.length > 0 || cols.length === 0) {
      cols.push({
        id: 'tag:__untagged__',
        title: '无标签',
        dot: 'var(--ink-faint)',
        rows: untagged,
        groupBy: 'tag',
        targetValue: '__untagged__'
      });
    }
    return cols;
  }

  // Default: status
  return LEAF_STATUS_LIST.map((st) => ({
    id: `status:${st.id}`,
    title: STATUS_META[st.id].label,
    dot: STATUS_META[st.id].dot,
    rows: sorted.filter((r) => r.leaf.status === st.id),
    groupBy: 'status',
    targetValue: st.id
  }));
}

export { buildTagHierarchy };

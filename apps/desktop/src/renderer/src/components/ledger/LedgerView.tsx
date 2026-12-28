import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  computeSmartPlacementPosition,
  type FlowRole,
  type Leaf,
  type LeafDeskAppearance,
  type LeafStatus,
  type Placement,
  type TagHierarchyNode
} from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { getSyncedVaultRelationIndex } from '../../store/vault/vaultRuntime';
import { useVaultStore } from '../../store/vaultStore';
import {
  ensureAllNonBenchDesksLoaded,
  getActiveDeskViewportAnchor
} from '../desk/subDeskActions';
import {
  ROLE_META,
  buildKanbanColumns,
  buildLedgerRows,
  buildTagHierarchy,
  filterLedgerRows,
  type KanbanColumnSpec,
  type LedgerGroupBy,
  type LedgerRoleFilter,
  type LedgerRow,
  type LedgerViewMode
} from './ledgerModel';
import { LedgerFilterBar } from './LedgerFilterBar';
import { LedgerTableView } from './LedgerTableView';
import { LedgerKanbanView } from './LedgerKanbanView';

export function LedgerView() {
  const leaves = useVaultStore((s) => s.leaves);
  const desks = useVaultStore((s) => s.desks);
  const folios = useVaultStore((s) => s.folios);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByDesk = useVaultStore((s) => s.placementIdsByDesk);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const sources = useVaultStore((s) => s.sources);
  const updateLeafMeta = useVaultStore((s) => s.updateLeafMeta);
  const updatePlacement = useVaultStore((s) => s.updatePlacement);
  const createStandaloneLeaf = useVaultStore((s) => s.createStandaloneLeaf);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const placeExistingLeafOnDesk = useVaultStore((s) => s.placeExistingLeafOnDesk);
  const jumpToLeafLocation = useVaultStore((s) => s.jumpToLeafLocation);

  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const openSource = useUiStore((s) => s.openSource);

  useEffect(() => {
    void ensureAllNonBenchDesksLoaded();
  }, [desks.size]);

  const [mode, setMode] = useState<LedgerViewMode>('table');
  const [groupBy, setGroupBy] = useState<LedgerGroupBy>('role');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<LeafStatus | 'all'>('all');
  const [roleFilter, setRoleFilter] = useState<LedgerRoleFilter>('all');
  const [deskFilter, setDeskFilter] = useState<string>('all');
  const [tagFilter, setTagFilter] = useState<string | null>(null);

  const allRows = useMemo(
    () =>
      buildLedgerRows({
        leaves,
        desks,
        folios,
        placements,
        placementIdsByLeaf,
        sources,
        activeDeskId,
        relationIndex: getSyncedVaultRelationIndex(leaves)
      }),
    [leaves, desks, folios, placements, placementIdsByLeaf, sources, activeDeskId]
  );

  const tagTree = useMemo(() => buildTagHierarchy(allRows.map((r) => r.tags)), [allRows]);

  const activeTagSubNodes = useMemo<TagHierarchyNode[]>(() => {
    if (!tagFilter) return [];
    const findNode = (list: readonly TagHierarchyNode[]): TagHierarchyNode | null => {
      for (const n of list) {
        if (n.tag === tagFilter) return n;
        const found = findNode(n.children);
        if (found) return found;
      }
      return null;
    };
    return findNode(tagTree)?.children ?? [];
  }, [tagTree, tagFilter]);

  const filteredRows = useMemo(
    () =>
      filterLedgerRows({
        rows: allRows,
        query,
        statusFilter,
        roleFilter,
        deskFilter,
        tagFilter
      }),
    [allRows, query, statusFilter, roleFilter, deskFilter, tagFilter]
  );

  const kanbanColumns = useMemo(
    () =>
      buildKanbanColumns({
        rows: filteredRows,
        groupBy,
        tagTree,
        activeTagFilter: tagFilter,
        desks
      }),
    [filteredRows, groupBy, tagTree, tagFilter, desks]
  );

  const liveDesks = useMemo(
    () =>
      [...desks.values()]
        .filter((d) => d.deletedAtHlc === null && !d.id.startsWith('bench-desk-'))
        .sort((a, b) => a.createdAt - b.createdAt),
    [desks]
  );
  const activeDesk = activeDeskId ? desks.get(activeDeskId) : undefined;

  const computeNextDeskPos = (targetDeskId: string): { x: number; y: number } => {
    const existing: Placement[] = [];
    for (const pid of placementIdsByDesk.get(targetDeskId) ?? []) {
      const p = placements.get(pid);
      if (p) existing.push(p);
    }
    const anchor = getActiveDeskViewportAnchor(targetDeskId);
    return computeSmartPlacementPosition({
      existingPlacements: existing,
      anchorX: anchor.x,
      anchorY: anchor.y
    });
  };

  const handleJumpToAppearance = (app: LeafDeskAppearance): void => {
    openDesk(app.deskId);
    selectSinglePlacement(app.placementId);
    requestScrollToPlacement(app.placementId);
  };

  const handleJumpToRow = (row: LedgerRow): void => {
    if (row.primaryPlacement) handleJumpToAppearance(row.primaryPlacement);
    else void jumpToLeafLocation(row.leaf.id);
  };

  const handlePlaceOnDesk = (targetDeskId: string, leaf: Leaf, role?: FlowRole): void => {
    const pos = computeNextDeskPos(targetDeskId);
    const placed = placeExistingLeafOnDesk(targetDeskId, leaf.id, pos.x, pos.y);
    if (placed) {
      if (role && role !== 'body') updatePlacement(placed.id, { flowRole: role });
      const targetTitle = desks.get(targetDeskId)?.title ?? '目标白板';
      toast.success(`已将「${leaf.title || '未命名卡片'}」放入白板「${targetTitle}」`, {
        action: {
          label: '打开定位',
          onClick: () => {
            openDesk(targetDeskId);
            selectSinglePlacement(placed.id);
            requestScrollToPlacement(placed.id);
          }
        }
      });
    }
  };

  const handleSwitchRole = (row: LedgerRow, nextRole: FlowRole): void => {
    if (row.primaryPlacement) {
      updatePlacement(
        row.primaryPlacement.placementId,
        { flowRole: nextRole },
        { recordUndo: true, label: '切换笔记角色' }
      );
      toast.success(`已将「${row.leaf.title || '未命名卡片'}」设为${ROLE_META[nextRole].label}`);
    } else if (activeDeskId) {
      handlePlaceOnDesk(activeDeskId, row.leaf, nextRole);
    }
  };

  const handleDropCardToColumn = (leafId: string, col: KanbanColumnSpec): void => {
    const row = allRows.find((r) => r.leaf.id === leafId);
    if (!row) return;
    if (col.groupBy === 'status') {
      updateLeafMeta(leafId, { status: col.targetValue as LeafStatus });
    } else if (col.groupBy === 'role' && col.targetValue !== 'unplaced') {
      handleSwitchRole(row, col.targetValue as FlowRole);
    } else if (col.groupBy === 'tag' && col.targetValue !== '__untagged__') {
      if (!row.tags.includes(col.targetValue)) {
        updateLeafMeta(leafId, { tags: [...row.leaf.tags, col.targetValue] });
      }
    } else if (
      col.groupBy === 'desk' &&
      col.targetValue !== '__unplaced__' &&
      !row.appearances.some((a) => a.deskId === col.targetValue)
    ) {
      handlePlaceOnDesk(col.targetValue, row.leaf);
    }
  };

  const handleCreateInColumn = (col: KanbanColumnSpec): void => {
    if (col.groupBy === 'role' && activeDeskId && col.targetValue !== 'unplaced') {
      const pos = computeNextDeskPos(activeDeskId);
      const created = createLeafOnDesk(activeDeskId, {
        x: pos.x,
        y: pos.y,
        flowRole: col.targetValue as FlowRole,
        tags: tagFilter ? [tagFilter] : [],
        focus: false
      });
      setInspectorLeafId(created.leaf.id);
      toast.success(`已在当前白板新建「${col.title}」卡片`);
      return;
    }
    if (col.groupBy === 'desk' && col.targetValue !== '__unplaced__') {
      const pos = computeNextDeskPos(col.targetValue);
      const created = createLeafOnDesk(col.targetValue, {
        x: pos.x,
        y: pos.y,
        tags: tagFilter ? [tagFilter] : [],
        focus: false
      });
      setInspectorLeafId(created.leaf.id);
      toast.success(`已在「${col.title}」新建卡片`);
      return;
    }
    const created = createStandaloneLeaf({
      title: '未命名卡片',
      status: col.groupBy === 'status' ? (col.targetValue as LeafStatus) : 'note',
      tags:
        col.groupBy === 'tag' && col.targetValue !== '__untagged__'
          ? [col.targetValue]
          : tagFilter
            ? [tagFilter]
            : []
    });
    setInspectorLeafId(created.id);
    toast.success(`已新建卡片（${col.title}）`);
  };

  const handleOpenSource = (leaf: Leaf): void => {
    if (!leaf.sourceId) return;
    openSource(leaf.sourceId, {
      page: leaf.sourcePage ?? undefined,
      annotationId: leaf.sourceAnnotationId ?? undefined
    });
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-paper">
      <LedgerFilterBar
        totalCount={allRows.length}
        filteredCount={filteredRows.length}
        mode={mode}
        onModeChange={setMode}
        groupBy={groupBy}
        onGroupByChange={setGroupBy}
        query={query}
        onQueryChange={setQuery}
        roleFilter={roleFilter}
        onRoleFilterChange={setRoleFilter}
        deskFilter={deskFilter}
        onDeskFilterChange={setDeskFilter}
        liveDesks={liveDesks}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        tagTree={tagTree}
        tagFilter={tagFilter}
        activeTagSubNodes={activeTagSubNodes}
        onTagFilterChange={setTagFilter}
      />

      {mode === 'table' ? (
        <LedgerTableView
          rows={filteredRows}
          activeDeskId={activeDeskId}
          activeDeskTitle={activeDesk?.title ?? null}
          tagFilter={tagFilter}
          onToggleTagFilter={(t) => setTagFilter((prev) => (prev === t ? null : t))}
          onUpdateStatus={(leafId, st) => updateLeafMeta(leafId, { status: st })}
          onSwitchRole={handleSwitchRole}
          onAddTag={(leaf, raw) => updateLeafMeta(leaf.id, { tags: [...leaf.tags, raw] })}
          onRemoveTag={(leaf, tag) => {
            if (!leaf.tags.includes(tag)) {
              toast('该标签提取自卡片标题或正文中的 #标签');
              return;
            }
            updateLeafMeta(leaf.id, { tags: leaf.tags.filter((x) => x !== tag) });
          }}
          onJumpToAppearance={handleJumpToAppearance}
          onJumpToRow={handleJumpToRow}
          onPlaceOnActiveDesk={(leaf, role) =>
            activeDeskId && handlePlaceOnDesk(activeDeskId, leaf, role)
          }
          onInspectLeaf={setInspectorLeafId}
          onOpenSource={handleOpenSource}
        />
      ) : (
        <LedgerKanbanView
          columns={kanbanColumns}
          activeDeskId={activeDeskId}
          activeDeskTitle={activeDesk?.title ?? null}
          onDropCardToColumn={handleDropCardToColumn}
          onCreateInColumn={handleCreateInColumn}
          onSwitchRole={handleSwitchRole}
          onToggleTagFilter={(t) => setTagFilter((prev) => (prev === t ? null : t))}
          onJumpToAppearance={handleJumpToAppearance}
          onJumpToRow={handleJumpToRow}
          onPlaceOnActiveDesk={(leaf, role) =>
            activeDeskId && handlePlaceOnDesk(activeDeskId, leaf, role)
          }
          onInspectLeaf={setInspectorLeafId}
          onOpenSource={handleOpenSource}
        />
      )}
    </div>
  );
}

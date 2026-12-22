import { useEffect, useMemo, useState } from 'react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type SortingState
} from '@tanstack/react-table';
import {
  ArrowUpDown,
  BookOpen,
  Compass,
  KanbanSquare,
  Link2,
  Plus,
  Search,
  Table2,
  Tag,
  X
} from 'lucide-react';
import { toast } from 'sonner';
import {
  LEAF_STATUS_LIST,
  countMixedText,
  getMergedLeafTags,
  type Leaf,
  type LeafStatus
} from '@cure/core';
import { desktopApi } from '../../store/api';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';

interface LedgerRow {
  leaf: Leaf;
  tags: string[];
  deskNames: string[];
  firstPlacementId: string | null;
  sourceLabel: string | null;
  wordCount: number;
  wordLabel: string;
}

const STATUS_META: Record<LeafStatus, { label: string; dot: string; bg: string; color: string }> = {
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

const columnHelper = createColumnHelper<LedgerRow>();

export function LedgerView() {
  const leaves = useVaultStore((s) => s.leaves);
  const desks = useVaultStore((s) => s.desks);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const sources = useVaultStore((s) => s.sources);
  const updateLeafMeta = useVaultStore((s) => s.updateLeafMeta);
  const createStandaloneLeaf = useVaultStore((s) => s.createStandaloneLeaf);
  const placeExistingLeafOnDesk = useVaultStore((s) => s.placeExistingLeafOnDesk);
  const ensureDeskLoaded = useVaultStore((s) => s.ensureDeskLoaded);
  const jumpToLeafLocation = useVaultStore((s) => s.jumpToLeafLocation);

  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const openSource = useUiStore((s) => s.openSource);

  useEffect(() => {
    const ids = [...desks.keys()].filter((id) => !id.startsWith('bench-desk-')).slice(0, 20);
    for (const id of ids) void ensureDeskLoaded(id);
  }, [desks, ensureDeskLoaded]);

  const [mode, setMode] = useState<'table' | 'kanban'>('table');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<LeafStatus | 'all'>('all');
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [sorting, setSorting] = useState<SortingState>([{ id: 'updatedAt', desc: true }]);
  const [addingTagLeafId, setAddingTagLeafId] = useState<string | null>(null);
  const [tagDraft, setTagDraft] = useState('');
  const [draggingLeafId, setDraggingLeafId] = useState<string | null>(null);
  const [dragOverStatus, setDragOverStatus] = useState<LeafStatus | null>(null);

  const allRows = useMemo<LedgerRow[]>(() => {
    const out: LedgerRow[] = [];
    for (const leaf of leaves.values()) {
      const pIds = [...(placementIdsByLeaf.get(leaf.id) ?? [])];
      const deskNames = [
        ...new Set(
          pIds
            .map((pid) => placements.get(pid)?.deskId)
            .map((did) => (did ? desks.get(did)?.title : undefined))
            .filter((x): x is string => Boolean(x))
        )
      ];
      const firstPlacementId =
        pIds.find((pid) => placements.get(pid)?.deskId === activeDeskId) ?? pIds[0] ?? null;
      const src = leaf.sourceId ? sources.get(leaf.sourceId) : undefined;
      const sourceLabel = src
        ? src.kind === 'pdf' && leaf.sourcePage
          ? `${src.title} · P.${leaf.sourcePage}`
          : src.title
        : null;
      const counts = countMixedText(leaf.plainText);
      const wordCount = counts.cjk + counts.latinWords;
      const wordLabel =
        counts.latinWords > 0 ? `${counts.cjk} 字 · ${counts.latinWords} 词` : `${counts.cjk} 字`;
      out.push({
        leaf,
        tags: getMergedLeafTags(leaf),
        deskNames,
        firstPlacementId,
        sourceLabel,
        wordCount,
        wordLabel
      });
    }
    return out;
  }, [leaves, placementIdsByLeaf, placements, desks, activeDeskId, sources]);

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of allRows) {
      for (const t of r.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [allRows]);

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allRows.filter((r) => {
      if (statusFilter !== 'all' && r.leaf.status !== statusFilter) return false;
      if (tagFilter && !r.tags.includes(tagFilter)) return false;
      if (!q) return true;
      const hay = `${r.leaf.title}\n${r.leaf.plainText}\n${r.tags.join(' ')}\n${r.deskNames.join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
  }, [allRows, statusFilter, tagFilter, query]);

  const jumpToRow = (row: LedgerRow): void => {
    void jumpToLeafLocation(row.leaf.id);
  };

  const commitAddTag = (leaf: Leaf): void => {
    const clean = tagDraft.trim();
    if (clean) {
      updateLeafMeta(leaf.id, { tags: [...leaf.tags, clean] });
    }
    setTagDraft('');
    setAddingTagLeafId(null);
  };

  const removeManualTag = (leaf: Leaf, tag: string): void => {
    if (!leaf.tags.includes(tag)) {
      toast('该标签来自正文中的 #行内标签，请在卡片正文修改');
      return;
    }
    updateLeafMeta(leaf.id, { tags: leaf.tags.filter((t) => t !== tag) });
  };

  const columns = useMemo(
    () => [
      columnHelper.accessor((r) => r.leaf.title || '未命名卡片', {
        id: 'title',
        header: '标题',
        cell: (info) => {
          const row = info.row.original;
          return (
            <button
              type="button"
              onClick={() => jumpToRow(row)}
              className="max-w-[260px] truncate text-left font-medium text-ink hover:text-[var(--accent-seal)]"
            >
              {info.getValue()}
            </button>
          );
        }
      }),
      columnHelper.accessor((r) => r.leaf.status, {
        id: 'status',
        header: '状态',
        cell: (info) => {
          const row = info.row.original;
          const meta = STATUS_META[row.leaf.status];
          return (
            <select
              aria-label={`修改 ${row.leaf.title} 状态`}
              value={row.leaf.status}
              onChange={(e) => updateLeafMeta(row.leaf.id, { status: e.target.value as LeafStatus })}
              className="cursor-pointer rounded-full border-none px-2.5 py-0.5 text-[11.5px] font-medium whitespace-nowrap"
              style={{ backgroundColor: meta.bg, color: meta.color }}
            >
              {LEAF_STATUS_LIST.map((st) => (
                <option key={st.id} value={st.id}>
                  {st.label}
                </option>
              ))}
            </select>
          );
        }
      }),
      columnHelper.accessor((r) => r.tags.join(', '), {
        id: 'tags',
        header: '标签',
        enableSorting: false,
        cell: (info) => {
          const row = info.row.original;
          const isAdding = addingTagLeafId === row.leaf.id;
          return (
            <div className="flex flex-wrap items-center gap-1">
              {row.tags.map((t) => (
                <span
                  key={t}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-sunken px-2 py-0.5 text-[11px] whitespace-nowrap text-ink-secondary"
                >
                  <button
                    type="button"
                    onClick={() => setTagFilter((prev) => (prev === t ? null : t))}
                    className="hover:text-ink"
                  >
                    #{t}
                  </button>
                  {row.leaf.tags.includes(t) && (
                    <button
                      type="button"
                      aria-label={`移除标签 ${t}`}
                      onClick={() => removeManualTag(row.leaf, t)}
                      className="text-ink-faint hover:text-ink"
                    >
                      <X size={10} />
                    </button>
                  )}
                </span>
              ))}
              {isAdding ? (
                <input
                  autoFocus
                  value={tagDraft}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onBlur={() => commitAddTag(row.leaf)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitAddTag(row.leaf);
                    if (e.key === 'Escape') {
                      setAddingTagLeafId(null);
                      setTagDraft('');
                    }
                  }}
                  placeholder="标签…"
                  className="w-20 rounded-full border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[11px] text-ink"
                />
              ) : (
                <button
                  type="button"
                  title="添加标签"
                  onClick={() => {
                    setAddingTagLeafId(row.leaf.id);
                    setTagDraft('');
                  }}
                  className="cure-wash rounded-full px-1.5 py-0.5 text-[11px] text-ink-faint hover:text-ink"
                >
                  +
                </button>
              )}
            </div>
          );
        }
      }),
      columnHelper.accessor((r) => r.deskNames.join('、'), {
        id: 'desks',
        header: '所在白板',
        cell: (info) => (
          <span className="block max-w-[160px] truncate text-[12px] whitespace-nowrap text-ink-muted">
            {info.getValue() || '未放入'}
          </span>
        )
      }),
      columnHelper.accessor((r) => r.sourceLabel ?? '', {
        id: 'source',
        header: '来源',
        cell: (info) => {
          const row = info.row.original;
          if (!row.sourceLabel || !row.leaf.sourceId) {
            return <span className="text-[11.5px] text-ink-faint">—</span>;
          }
          return (
            <button
              type="button"
              onClick={() =>
                openSource(row.leaf.sourceId!, {
                  page: row.leaf.sourcePage ?? undefined,
                  annotationId: row.leaf.sourceAnnotationId ?? undefined
                })
              }
              className="inline-flex max-w-[160px] items-center gap-1 truncate rounded bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[11px] text-[var(--accent-indigo)] hover:underline"
            >
              <BookOpen size={11} className="shrink-0" />
              <span className="truncate">{row.sourceLabel}</span>
            </button>
          );
        }
      }),
      columnHelper.accessor((r) => r.wordCount, {
        id: 'words',
        header: '字数',
        cell: (info) => (
          <span className="cure-tabular text-[12px] whitespace-nowrap text-ink-muted">
            {info.row.original.wordLabel}
          </span>
        )
      }),
      columnHelper.accessor((r) => r.leaf.updatedAt, {
        id: 'updatedAt',
        header: '更新时间',
        cell: (info) => (
          <span className="cure-tabular text-[12px] whitespace-nowrap text-ink-muted">
            {new Date(info.getValue()).toLocaleDateString('zh-CN', {
              month: '2-digit',
              day: '2-digit',
              hour: '2-digit',
              minute: '2-digit'
            })}
          </span>
        )
      }),
      columnHelper.display({
        id: 'actions',
        header: '',
        cell: (info) => {
          const row = info.row.original;
          return (
            <div className="flex items-center justify-end gap-0.5">
              <button
                type="button"
                title="查看双向链接与属性"
                onClick={() => setInspectorLeafId(row.leaf.id)}
                className="cure-wash rounded p-1 text-ink-muted"
              >
                <Link2 size={13} />
              </button>
              <button
                type="button"
                title={row.firstPlacementId ? '在白板定位' : '放入当前白板'}
                onClick={() => {
                  if (row.firstPlacementId) {
                    jumpToRow(row);
                    return;
                  }
                  void desktopApi.findLeafDesks(row.leaf.id).then((deskIds) => {
                    if (deskIds.length > 0) {
                      void jumpToLeafLocation(row.leaf.id);
                    } else if (activeDeskId) {
                      placeExistingLeafOnDesk(activeDeskId, row.leaf.id, 140, 140);
                      toast.success('已放入当前白板');
                    }
                  });
                }}
                className="cure-wash rounded p-1 text-ink-muted"
              >
                <Compass size={13} />
              </button>
            </div>
          );
        }
      })
    ],
    [addingTagLeafId, tagDraft, activeDeskId, jumpToLeafLocation, placeExistingLeafOnDesk]
  );

  const table = useReactTable({
    data: filteredRows,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel()
  });

  const handleCreateInStatus = (status: LeafStatus): void => {
    const leaf = createStandaloneLeaf({
      title: '新卡片',
      status,
      tags: tagFilter ? [tagFilter] : []
    });
    setInspectorLeafId(leaf.id);
    toast.success(`已在「${STATUS_META[status].label}」新建卡片`);
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-paper">
      {/* Header & view switcher */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] px-6 py-4">
        <div>
          <h1 className="text-[19px] font-semibold text-ink">表格与看板</h1>
          <p className="cure-tabular text-[12px] text-ink-muted">
            以表格与看板统一管理 {allRows.length} 张卡片的状态、标签与文献来源
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-56">
            <Search
              size={14}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted"
            />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="筛选标题、正文或标签…"
              className="w-full rounded-[var(--radius-sm)] bg-sunken py-1.5 pr-3 pl-8 text-[12.5px] text-ink placeholder:text-ink-faint"
            />
          </div>

          <div
            role="group"
            aria-label="表格视图切换"
            className="flex items-center rounded-[var(--radius-sm)] bg-sunken p-0.5"
          >
            <button
              type="button"
              aria-pressed={mode === 'table'}
              onClick={() => setMode('table')}
              className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 text-[12px] font-medium"
              style={{
                backgroundColor: mode === 'table' ? 'var(--surface-paper)' : 'transparent',
                color: mode === 'table' ? 'var(--ink-primary)' : 'var(--ink-muted)'
              }}
            >
              <Table2 size={13} />
              表格
            </button>
            <button
              type="button"
              aria-pressed={mode === 'kanban'}
              onClick={() => setMode('kanban')}
              className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 text-[12px] font-medium"
              style={{
                backgroundColor: mode === 'kanban' ? 'var(--surface-paper)' : 'transparent',
                color: mode === 'kanban' ? 'var(--ink-primary)' : 'var(--ink-muted)'
              }}
            >
              <KanbanSquare size={13} />
              看板
            </button>
          </div>
        </div>
      </div>

      {/* Status + Tag filter bar */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--hairline)] bg-shell/40 px-6 py-2 text-[12px]">
        <div className="flex items-center gap-1">
          {(['all', ...LEAF_STATUS_LIST.map((s) => s.id)] as const).map((st) => {
            const active = statusFilter === st;
            const label = st === 'all' ? '全部' : STATUS_META[st].label;
            return (
              <button
                key={st}
                type="button"
                aria-pressed={active}
                onClick={() => setStatusFilter(st)}
                className="cure-wash shrink-0 rounded-full px-2.5 py-0.5 font-medium whitespace-nowrap"
                style={{
                  backgroundColor: active ? 'var(--ink-primary)' : 'transparent',
                  color: active ? 'var(--surface-paper)' : 'var(--ink-secondary)'
                }}
              >
                {label}
              </button>
            );
          })}
        </div>

        {allTags.length > 0 && (
          <>
            <div className="mx-1 h-4 w-px bg-[var(--hairline-strong)]" />
            <Tag size={12.5} className="text-ink-faint" />
            <div className="flex flex-wrap items-center gap-1">
              {allTags.slice(0, 14).map(([tag, count]) => {
                const active = tagFilter === tag;
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setTagFilter((prev) => (prev === tag ? null : tag))}
                    className="cure-wash cure-tabular shrink-0 rounded-full px-2 py-0.5 text-[11.5px] whitespace-nowrap"
                    style={{
                      backgroundColor: active ? 'var(--accent-seal-soft)' : 'var(--wash-subtle)',
                      color: active ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                    }}
                  >
                    #{tag} <span className="opacity-65">{count}</span>
                  </button>
                );
              })}
              {tagFilter && (
                <button
                  type="button"
                  onClick={() => setTagFilter(null)}
                  className="ml-1 text-[11.5px] text-ink-muted hover:text-ink"
                >
                  清除筛选
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {/* Main content */}
      {mode === 'table' ? (
        <div className="flex-1 overflow-auto px-5 py-4">
          <table className="w-full min-w-[780px] border-collapse text-left text-[13px]">
            <thead>
              {table.getHeaderGroups().map((hg) => (
                <tr key={hg.id} className="border-b border-[var(--hairline-strong)] text-[11.5px] text-ink-muted">
                  {hg.headers.map((header) => (
                    <th key={header.id} className="px-3 py-2 font-medium whitespace-nowrap">
                      {header.isPlaceholder ? null : header.column.getCanSort() ? (
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          className="inline-flex items-center gap-1 hover:text-ink"
                        >
                          {flexRender(header.column.columnDef.header, header.getContext())}
                          <ArrowUpDown size={11} className="opacity-60" />
                        </button>
                      ) : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </th>
                  ))}
                </tr>
              ))}
            </thead>
            <tbody>
              {table.getRowModel().rows.map((row) => (
                <tr
                  key={row.id}
                  className="border-b border-[var(--hairline)] transition-colors hover:bg-[var(--wash-subtle)]"
                >
                  {row.getVisibleCells().map((cell) => (
                    <td key={cell.id} className="px-3 py-2.5 align-middle">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              ))}
              {table.getRowModel().rows.length === 0 && (
                <tr>
                  <td colSpan={columns.length} className="px-3 py-12 text-center text-[13px] text-ink-faint">
                    没有符合条件的卡片
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="flex flex-1 gap-4 overflow-x-auto bg-canvas/55 p-6">
          {LEAF_STATUS_LIST.map((st) => {
            const meta = STATUS_META[st.id];
            const colRows = filteredRows
              .filter((r) => r.leaf.status === st.id)
              .sort((a, b) => b.leaf.updatedAt - a.leaf.updatedAt);
            const isOver = dragOverStatus === st.id;
            return (
              <div
                key={st.id}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragOverStatus !== st.id) setDragOverStatus(st.id);
                }}
                onDragLeave={() => {
                  if (dragOverStatus === st.id) setDragOverStatus(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const droppedId = e.dataTransfer.getData('text/plain') || draggingLeafId;
                  if (droppedId) updateLeafMeta(droppedId, { status: st.id });
                  setDraggingLeafId(null);
                  setDragOverStatus(null);
                }}
                className="flex w-64 shrink-0 flex-col rounded-[var(--radius-md)] border border-[var(--hairline)] bg-shell/75 p-2.5 transition-colors"
                style={{
                  boxShadow: isOver ? 'inset 0 0 0 2px var(--accent-seal)' : undefined
                }}
              >
                <div className="mb-2.5 flex items-center justify-between px-1.5">
                  <div className="flex items-center gap-2">
                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: meta.dot }} />
                    <span className="text-[13px] font-semibold text-ink">{meta.label}</span>
                    <span className="cure-tabular rounded-full bg-sunken px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                      {colRows.length}
                    </span>
                  </div>
                  <button
                    type="button"
                    aria-label={`在${meta.label}新建卡片`}
                    onClick={() => handleCreateInStatus(st.id)}
                    className="cure-wash rounded p-1 text-ink-muted"
                  >
                    <Plus size={13.5} />
                  </button>
                </div>

                <div className="flex flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
                  {colRows.map((row) => (
                    <div
                      key={row.leaf.id}
                      draggable
                      onDragStart={(e) => {
                        setDraggingLeafId(row.leaf.id);
                        e.dataTransfer.setData('text/plain', row.leaf.id);
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragEnd={() => {
                        setDraggingLeafId(null);
                        setDragOverStatus(null);
                      }}
                      className="cursor-grab rounded-[var(--radius-sm)] bg-paper p-3 transition-shadow active:cursor-grabbing"
                      style={{
                        boxShadow: 'var(--shadow-leaf)',
                        opacity: draggingLeafId === row.leaf.id ? 0.5 : 1
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => jumpToRow(row)}
                        className="block w-full truncate text-left text-[13.5px] font-medium text-ink hover:text-[var(--accent-seal)]"
                      >
                        {row.leaf.title || '未命名卡片'}
                      </button>
                      {row.leaf.plainText && (
                        <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-ink-muted">
                          {row.leaf.plainText}
                        </p>
                      )}
                      {(row.tags.length > 0 || row.sourceLabel) && (
                        <div className="mt-2 flex flex-wrap items-center gap-1">
                          {row.tags.slice(0, 3).map((t) => (
                            <span
                              key={t}
                              className="rounded-full bg-sunken px-1.5 py-0.5 text-[10.5px] text-ink-secondary"
                            >
                              #{t}
                            </span>
                          ))}
                          {row.sourceLabel && row.leaf.sourceId && (
                            <button
                              type="button"
                              onClick={() =>
                                openSource(row.leaf.sourceId!, {
                                  page: row.leaf.sourcePage ?? undefined,
                                  annotationId: row.leaf.sourceAnnotationId ?? undefined
                                })
                              }
                              className="inline-flex max-w-full items-center gap-0.5 truncate rounded bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[10.5px] text-[var(--accent-indigo)]"
                            >
                              <BookOpen size={10} className="shrink-0" />
                              <span className="truncate">{row.sourceLabel}</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                  {colRows.length === 0 && (
                    <div className="rounded-[var(--radius-sm)] border border-dashed border-[var(--hairline)] py-8 text-center text-[11.5px] text-ink-faint">
                      拖入卡片至此列
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

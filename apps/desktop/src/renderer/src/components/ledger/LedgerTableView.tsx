import { useEffect, useMemo, useState } from 'react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type SortingState
} from '@tanstack/react-table';
import { ArrowUpDown, BookOpen, Compass, LayoutDashboard, Link2, Plus, X } from 'lucide-react';
import { LEAF_STATUS_LIST, type FlowRole, type Leaf, type LeafDeskAppearance, type LeafStatus } from '@cure/core';
import {
  FLOW_ROLE_OPTIONS,
  ROLE_META,
  STATUS_META,
  type LedgerRow
} from './ledgerModel';
import { SectorStateRing } from '../ui/SectorStateRing';

const columnHelper = createColumnHelper<LedgerRow>();
const TABLE_PAGE_CHUNK = 120;

export interface LedgerTableViewProps {
  rows: LedgerRow[];
  activeDeskId: string | null;
  activeDeskTitle: string | null;
  tagFilter: string | null;
  onToggleTagFilter: (tag: string) => void;
  onUpdateStatus: (leafId: string, status: LeafStatus) => void;
  onSwitchRole: (row: LedgerRow, nextRole: FlowRole) => void;
  onAddTag: (leaf: Leaf, rawTag: string) => void;
  onRemoveTag: (leaf: Leaf, tag: string) => void;
  onJumpToAppearance: (app: LeafDeskAppearance) => void;
  onJumpToRow: (row: LedgerRow) => void;
  onPlaceOnActiveDesk: (leaf: Leaf, role?: FlowRole) => void;
  onInspectLeaf: (leafId: string) => void;
  onOpenSource: (leaf: Leaf) => void;
}

export function LedgerTableView({
  rows,
  activeDeskId,
  activeDeskTitle,
  tagFilter,
  onToggleTagFilter,
  onUpdateStatus,
  onSwitchRole,
  onAddTag,
  onRemoveTag,
  onJumpToAppearance,
  onJumpToRow,
  onPlaceOnActiveDesk,
  onInspectLeaf,
  onOpenSource
}: LedgerTableViewProps) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'updatedAt', desc: true }]);
  const [addingTagLeafId, setAddingTagLeafId] = useState<string | null>(null);
  const [tagDraft, setTagDraft] = useState('');
  const [visibleCount, setVisibleCount] = useState(TABLE_PAGE_CHUNK);

  useEffect(() => {
    setVisibleCount(TABLE_PAGE_CHUNK);
  }, [rows.length, tagFilter, sorting]);

  const commitAddTag = (leaf: Leaf): void => {
    const clean = tagDraft.trim();
    if (clean) onAddTag(leaf, clean);
    setTagDraft('');
    setAddingTagLeafId(null);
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
              onClick={() => onJumpToRow(row)}
              className="max-w-[240px] truncate text-left font-medium text-ink hover:text-[var(--accent-seal)]"
            >
              {info.getValue()}
            </button>
          );
        }
      }),
      columnHelper.accessor((r) => r.effectiveRole, {
        id: 'role',
        header: '卡片角色',
        cell: (info) => {
          const row = info.row.original;
          const roleMeta = ROLE_META[row.effectiveRole];
          if (row.primaryPlacement) {
            return (
              <select
                aria-label={`修改 ${row.leaf.title} 笔记角色`}
                value={row.primaryPlacement.flowRole}
                onChange={(e) => onSwitchRole(row, e.target.value as FlowRole)}
                className="cursor-pointer rounded-full border-none px-2.5 py-0.5 text-[12px] font-medium whitespace-nowrap"
                style={{ backgroundColor: roleMeta.bg, color: roleMeta.color }}
              >
                {FLOW_ROLE_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            );
          }
          return (
            <span
              className="inline-flex rounded-full px-2.5 py-0.5 text-[12px] font-medium whitespace-nowrap"
              style={{ backgroundColor: roleMeta.bg, color: roleMeta.color }}
            >
              未入板
            </span>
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
            <div className="inline-flex items-center gap-1.5">
              <SectorStateRing status={row.leaf.status} />
              <select
                aria-label={`修改 ${row.leaf.title} 状态`}
                value={row.leaf.status}
                onChange={(e) => onUpdateStatus(row.leaf.id, e.target.value as LeafStatus)}
                className="cursor-pointer rounded-full border-none px-2.5 py-0.5 text-[12px] font-medium whitespace-nowrap"
                style={{ backgroundColor: meta.bg, color: meta.color }}
              >
                {LEAF_STATUS_LIST.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.label}
                  </option>
                ))}
              </select>
            </div>
          );
        }
      }),
      columnHelper.accessor((r) => r.tags.join(', '), {
        id: 'tags',
        header: '层级标签',
        enableSorting: false,
        cell: (info) => {
          const row = info.row.original;
          const isAdding = addingTagLeafId === row.leaf.id;
          return (
            <div className="flex flex-wrap items-center gap-1">
              {row.tags.map((t) => {
                const active = tagFilter === t;
                return (
                  <span
                    key={t}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-0.5 text-[12px] whitespace-nowrap"
                    style={{
                      backgroundColor: active ? 'var(--accent-seal-soft)' : 'var(--surface-sunken)',
                      color: active ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => onToggleTagFilter(t)}
                      className="hover:text-ink"
                    >
                      #{t}
                    </button>
                    {row.leaf.tags.includes(t) && (
                      <button
                        type="button"
                        aria-label={`移除标签 ${t}`}
                        onClick={() => onRemoveTag(row.leaf, t)}
                        className="text-ink-faint hover:text-ink"
                      >
                        <X size={10} strokeWidth={1.65} />
                      </button>
                    )}
                  </span>
                );
              })}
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
                  placeholder="父/子标签…"
                  className="w-24 rounded-full border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] text-ink"
                />
              ) : (
                <button
                  type="button"
                  title="添加标签（支持 #课题/子标签）"
                  onClick={() => {
                    setAddingTagLeafId(row.leaf.id);
                    setTagDraft('');
                  }}
                  className="cure-wash rounded-full px-1.5 py-0.5 text-[12px] text-ink-faint hover:text-ink"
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
        cell: (info) => {
          const row = info.row.original;
          if (row.appearances.length === 0) {
            return <span className="text-[12px] whitespace-nowrap text-ink-faint">未入板</span>;
          }
          return (
            <div className="flex flex-wrap items-center gap-1">
              {row.appearances.map((app) => (
                <button
                  key={app.placementId}
                  type="button"
                  title={`跳转到「${app.deskTitle}」(${app.x}, ${app.y})`}
                  onClick={() => onJumpToAppearance(app)}
                  className="cure-wash inline-flex max-w-[148px] items-center gap-1 rounded-[4px] border border-[var(--hairline)] bg-sunken/70 px-1.5 py-0.5 text-[12px] text-ink-secondary hover:border-[var(--accent-indigo)] hover:text-[var(--accent-indigo)]"
                >
                  <LayoutDashboard size={11} strokeWidth={1.65} className="shrink-0" />
                  <span className="truncate">{app.deskTitle}</span>
                </button>
              ))}
            </div>
          );
        }
      }),
      columnHelper.accessor((r) => r.sourceLabel ?? '', {
        id: 'source',
        header: '来源',
        cell: (info) => {
          const row = info.row.original;
          if (!row.sourceLabel || !row.leaf.sourceId) {
            return <span className="text-[12px] text-ink-faint">—</span>;
          }
          return (
            <button
              type="button"
              onClick={() => onOpenSource(row.leaf)}
              className="inline-flex max-w-[150px] items-center gap-1 truncate rounded-[4px] bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[12px] text-[var(--accent-indigo)] hover:underline"
            >
              <BookOpen size={11} strokeWidth={1.65} className="shrink-0" />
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
        header: '操作',
        cell: (info) => {
          const row = info.row.original;
          return (
            <div className="flex items-center justify-end gap-1 whitespace-nowrap">
              {row.primaryPlacement && (
                <button
                  type="button"
                  title="打开白板并定位到此卡片"
                  onClick={() => onJumpToAppearance(row.primaryPlacement!)}
                  className="cure-wash inline-flex items-center gap-1 rounded-[4px] px-2 py-0.5 text-[12px] text-ink-secondary hover:text-ink"
                >
                  <Compass size={12} strokeWidth={1.65} />
                  <span>打开定位</span>
                </button>
              )}
              {activeDeskId && !row.onActiveDeskPlacement && (
                <button
                  type="button"
                  title={`放入「${activeDeskTitle ?? '当前白板'}」`}
                  onClick={() => onPlaceOnActiveDesk(row.leaf)}
                  className="cure-wash inline-flex items-center gap-0.5 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] font-medium text-ink hover:border-[var(--accent-seal)] hover:text-[var(--accent-seal)]"
                >
                  <Plus size={11.5} strokeWidth={1.65} />
                  <span>放入当前白板</span>
                </button>
              )}
              <button
                type="button"
                title="查看所在白板、反向链接与潜在提及"
                onClick={() => onInspectLeaf(row.leaf.id)}
                className="cure-wash rounded-[4px] p-1 text-ink-muted hover:text-ink"
              >
                <Link2 size={13} strokeWidth={1.65} />
              </button>
            </div>
          );
        }
      })
    ],
    [
      addingTagLeafId,
      tagDraft,
      tagFilter,
      activeDeskId,
      activeDeskTitle,
      onInspectLeaf,
      onJumpToAppearance,
      onJumpToRow,
      onOpenSource,
      onPlaceOnActiveDesk,
      onRemoveTag,
      onSwitchRole,
      onToggleTagFilter,
      onUpdateStatus
    ]
  );

  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel()
  });

  const allSortedRows = table.getRowModel().rows;
  const visibleRows = allSortedRows.slice(0, visibleCount);

  return (
    <div
      className="flex-1 overflow-auto px-5 py-4"
      onScroll={(e) => {
        if (visibleCount >= allSortedRows.length) return;
        const el = e.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 280) {
          setVisibleCount((cur) => Math.min(allSortedRows.length, cur + TABLE_PAGE_CHUNK));
        }
      }}
    >
      <table className="w-full min-w-[860px] border-collapse text-left text-[13px]">
        <thead>
          {table.getHeaderGroups().map((hg) => (
            <tr
              key={hg.id}
              className="border-b border-[var(--hairline-strong)] text-[12px] text-ink-muted"
            >
              {hg.headers.map((header) => (
                <th key={header.id} className="px-3 py-2 font-medium whitespace-nowrap">
                  {header.isPlaceholder ? null : header.column.getCanSort() ? (
                    <button
                      type="button"
                      onClick={header.column.getToggleSortingHandler()}
                      className="inline-flex items-center gap-1 hover:text-ink"
                    >
                      {flexRender(header.column.columnDef.header, header.getContext())}
                      <ArrowUpDown size={11.5} strokeWidth={1.65} className="opacity-60" />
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
          {visibleRows.map((row) => (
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
          {allSortedRows.length === 0 && (
            <tr>
              <td
                colSpan={columns.length}
                className="px-3 py-12 text-center text-[13px] text-ink-faint"
              >
                没有符合筛选条件的卡片
              </td>
            </tr>
          )}
        </tbody>
      </table>
      {visibleCount < allSortedRows.length && (
        <div className="mt-4 flex justify-center pb-2">
          <button
            type="button"
            onClick={() =>
              setVisibleCount((cur) => Math.min(allSortedRows.length, cur + TABLE_PAGE_CHUNK))
            }
            className="cure-wash cure-tabular rounded-[8px] border border-[var(--hairline-strong)] bg-paper px-4 py-1.5 text-[12.5px] font-medium text-ink-secondary hover:text-ink"
          >
            加载更多（已显示 {visibleRows.length} / {allSortedRows.length} 张）
          </button>
        </div>
      )}
    </div>
  );
}

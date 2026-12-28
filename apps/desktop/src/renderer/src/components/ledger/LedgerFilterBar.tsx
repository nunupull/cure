import { ChevronRight, KanbanSquare, Search, Table2, Tag } from 'lucide-react';
import {
  LEAF_STATUS_LIST,
  getTagAncestors,
  type Desk,
  type LeafStatus,
  type TagHierarchyNode
} from '@cure/core';
import {
  STATUS_META,
  type LedgerGroupBy,
  type LedgerRoleFilter,
  type LedgerViewMode
} from './ledgerModel';
import { SectorStateRing } from '../ui/SectorStateRing';

const GROUP_BY_OPTIONS: ReadonlyArray<{ id: LedgerGroupBy; label: string }> = [
  { id: 'role', label: '按角色' },
  { id: 'tag', label: '按标签' },
  { id: 'desk', label: '按白板' },
  { id: 'status', label: '按状态' }
];

const ROLE_FILTER_CHIPS: ReadonlyArray<{ id: LedgerRoleFilter; label: string }> = [
  { id: 'all', label: '全部角色' },
  { id: 'body', label: '正文' },
  { id: 'aside', label: '旁注' },
  { id: 'excluded', label: '不入笔记' },
  { id: 'unplaced', label: '未入板' }
];

export interface LedgerFilterBarProps {
  totalCount: number;
  filteredCount: number;
  mode: LedgerViewMode;
  onModeChange: (mode: LedgerViewMode) => void;
  groupBy: LedgerGroupBy;
  onGroupByChange: (groupBy: LedgerGroupBy) => void;
  query: string;
  onQueryChange: (q: string) => void;
  roleFilter: LedgerRoleFilter;
  onRoleFilterChange: (rf: LedgerRoleFilter) => void;
  deskFilter: string;
  onDeskFilterChange: (df: string) => void;
  liveDesks: Desk[];
  statusFilter: LeafStatus | 'all';
  onStatusFilterChange: (sf: LeafStatus | 'all') => void;
  tagTree: TagHierarchyNode[];
  tagFilter: string | null;
  activeTagSubNodes: TagHierarchyNode[];
  onTagFilterChange: (tag: string | null) => void;
}

export function LedgerFilterBar({
  totalCount,
  filteredCount,
  mode,
  onModeChange,
  groupBy,
  onGroupByChange,
  query,
  onQueryChange,
  roleFilter,
  onRoleFilterChange,
  deskFilter,
  onDeskFilterChange,
  liveDesks,
  statusFilter,
  onStatusFilterChange,
  tagTree,
  tagFilter,
  activeTagSubNodes,
  onTagFilterChange
}: LedgerFilterBarProps) {
  const tagAncestors = tagFilter ? getTagAncestors(tagFilter) : [];

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] px-6 py-3.5">
        <div className="flex items-baseline gap-3">
          <h1 className="text-[19px] font-semibold tracking-tight text-ink">表格台账与分组看板</h1>
          <span className="cure-tabular text-[12.5px] text-ink-muted">
            {filteredCount} / {totalCount} 张卡片
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-56">
            <Search
              size={14}
              strokeWidth={1.65}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-muted"
            />
            <input
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder="搜索标题、正文、标签或白板…"
              className="w-full rounded-[8px] bg-sunken py-1.5 pr-3 pl-8 text-[12.5px] text-ink placeholder:text-ink-faint"
            />
          </div>

          {mode === 'kanban' && (
            <div
              role="group"
              aria-label="看板分组维度"
              className="flex items-center rounded-[8px] bg-sunken p-[3px] text-[12px]"
            >
              {GROUP_BY_OPTIONS.map((opt) => {
                const active = groupBy === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onGroupByChange(opt.id)}
                    className="rounded-[5px] px-2.5 py-1 font-medium transition-colors"
                    style={{
                      backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                      color: active ? 'var(--accent-seal)' : 'var(--ink-muted)',
                      boxShadow: active
                        ? '0 1px 2px color-mix(in oklch, var(--shadow-base) 14%, transparent)'
                        : undefined
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}

          <div
            role="group"
            aria-label="台账视图切换"
            className="flex items-center rounded-[8px] bg-sunken p-[3px]"
          >
            <button
              type="button"
              aria-pressed={mode === 'table'}
              onClick={() => onModeChange('table')}
              className="inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-[12px] font-medium"
              style={{
                backgroundColor: mode === 'table' ? 'var(--surface-paper)' : 'transparent',
                color: mode === 'table' ? 'var(--ink-primary)' : 'var(--ink-muted)',
                boxShadow:
                  mode === 'table'
                    ? '0 1px 2px color-mix(in oklch, var(--shadow-base) 14%, transparent)'
                    : undefined
              }}
            >
              <Table2 size={13} strokeWidth={1.65} />
              表格台账
            </button>
            <button
              type="button"
              aria-pressed={mode === 'kanban'}
              onClick={() => onModeChange('kanban')}
              className="inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-[12px] font-medium"
              style={{
                backgroundColor: mode === 'kanban' ? 'var(--surface-paper)' : 'transparent',
                color: mode === 'kanban' ? 'var(--ink-primary)' : 'var(--ink-muted)',
                boxShadow:
                  mode === 'kanban'
                    ? '0 1px 2px color-mix(in oklch, var(--shadow-base) 14%, transparent)'
                    : undefined
              }}
            >
              <KanbanSquare size={13} strokeWidth={1.65} />
              分组看板
            </button>
          </div>
        </div>
      </div>

      <div className="flex shrink-0 flex-col gap-1.5 border-b border-[var(--hairline)] bg-shell/40 px-6 py-2 text-[12px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {ROLE_FILTER_CHIPS.map((rf) => {
              const active = roleFilter === rf.id;
              return (
                <button
                  key={rf.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onRoleFilterChange(rf.id)}
                  className="cure-wash shrink-0 rounded-full px-2.5 py-0.5 font-medium whitespace-nowrap"
                  style={{
                    backgroundColor: active ? 'var(--ink-primary)' : 'transparent',
                    color: active ? 'var(--surface-paper)' : 'var(--ink-secondary)'
                  }}
                >
                  {rf.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="按所在白板筛选"
              value={deskFilter}
              onChange={(e) => onDeskFilterChange(e.target.value)}
              className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-0.5 text-[12px] text-ink"
            >
              <option value="all">全部白板</option>
              <option value="unplaced">仅未入板</option>
              {liveDesks.map((d) => (
                <option key={d.id} value={d.id}>
                  白板：{d.title}
                </option>
              ))}
            </select>

            <div className="inline-flex items-center gap-1.5">
              {statusFilter !== 'all' && <SectorStateRing status={statusFilter} />}
              <select
                aria-label="按卡片状态筛选"
                value={statusFilter}
                onChange={(e) => onStatusFilterChange(e.target.value as LeafStatus | 'all')}
                className="rounded-[4px] border border-[var(--hairline)] bg-paper px-2 py-0.5 text-[12px] text-ink"
              >
                <option value="all">全部状态</option>
                {LEAF_STATUS_LIST.map((st) => (
                  <option key={st.id} value={st.id}>
                    状态：{STATUS_META[st.id].label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {tagTree.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            <Tag size={12.5} strokeWidth={1.65} className="mr-0.5 shrink-0 text-ink-faint" />
            {tagTree.slice(0, 14).map((node) => {
              const active =
                tagFilter === node.tag || Boolean(tagFilter?.startsWith(`${node.tag}/`));
              return (
                <button
                  key={node.tag}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onTagFilterChange(tagFilter === node.tag ? null : node.tag)}
                  className="cure-wash cure-tabular shrink-0 rounded-full px-2 py-0.5 text-[12px] whitespace-nowrap"
                  style={{
                    backgroundColor: active ? 'var(--accent-seal-soft)' : 'var(--wash-subtle)',
                    color: active ? 'var(--accent-seal)' : 'var(--ink-secondary)'
                  }}
                >
                  #{node.tag} <span className="opacity-70">{node.totalCount}</span>
                </button>
              );
            })}

            {tagFilter && (
              <>
                {tagAncestors.length > 1 && (
                  <span className="ml-1 inline-flex items-center gap-0.5 text-[12px] text-ink-muted">
                    {tagAncestors.map((anc, idx) => (
                      <span key={anc} className="inline-flex items-center gap-0.5">
                        {idx > 0 && <ChevronRight size={11.5} strokeWidth={1.65} />}
                        <button
                          type="button"
                          onClick={() => onTagFilterChange(anc)}
                          className="hover:text-ink hover:underline"
                        >
                          #{anc.split('/').pop()}
                        </button>
                      </span>
                    ))}
                  </span>
                )}
                {activeTagSubNodes.map((sub) => (
                  <button
                    key={sub.tag}
                    type="button"
                    onClick={() => onTagFilterChange(sub.tag)}
                    className="cure-wash cure-tabular inline-flex items-center gap-0.5 rounded-full border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] text-ink-secondary"
                  >
                    <ChevronRight size={11} strokeWidth={1.65} />
                    <span>{sub.name}</span>
                    <span className="opacity-65">{sub.totalCount}</span>
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => onTagFilterChange(null)}
                  className="ml-1 text-[12px] text-ink-muted hover:text-ink"
                >
                  清除标签
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
}

import { useState } from 'react';
import { BookOpen, Compass, LayoutDashboard, Link2, Plus } from 'lucide-react';
import type { FlowRole, Leaf, LeafDeskAppearance, LeafStatus } from '@cure/core';
import { CURE_DRAG_LEAF_MIME } from '../desk/useDeskMediaDrop';
import { SectorStateRing } from '../ui/SectorStateRing';
import {
  FLOW_ROLE_OPTIONS,
  ROLE_META,
  type KanbanColumnSpec,
  type LedgerRow
} from './ledgerModel';

const NEXT_ROLE: Record<FlowRole, FlowRole> = {
  body: 'aside',
  aside: 'excluded',
  excluded: 'body'
};
const KANBAN_COL_CHUNK = 80;

export interface LedgerKanbanViewProps {
  columns: KanbanColumnSpec[];
  activeDeskId: string | null;
  activeDeskTitle: string | null;
  onDropCardToColumn: (leafId: string, col: KanbanColumnSpec) => void;
  onCreateInColumn: (col: KanbanColumnSpec) => void;
  onSwitchRole: (row: LedgerRow, nextRole: FlowRole) => void;
  onToggleTagFilter: (tag: string) => void;
  onJumpToAppearance: (app: LeafDeskAppearance) => void;
  onJumpToRow: (row: LedgerRow) => void;
  onPlaceOnActiveDesk: (leaf: Leaf, role?: FlowRole) => void;
  onInspectLeaf: (leafId: string) => void;
  onOpenSource: (leaf: Leaf) => void;
}

export function LedgerKanbanView({
  columns,
  activeDeskId,
  activeDeskTitle,
  onDropCardToColumn,
  onCreateInColumn,
  onSwitchRole,
  onToggleTagFilter,
  onJumpToAppearance,
  onJumpToRow,
  onPlaceOnActiveDesk,
  onInspectLeaf,
  onOpenSource
}: LedgerKanbanViewProps) {
  const [draggingLeafId, setDraggingLeafId] = useState<string | null>(null);
  const [dragOverColId, setDragOverColId] = useState<string | null>(null);
  const [colLimits, setColLimits] = useState<Record<string, number>>({});

  return (
    <div className="flex flex-1 gap-4 overflow-x-auto bg-canvas/55 p-5">
      {columns.map((col) => {
        const isOver = dragOverColId === col.id;
        const canCreate =
          col.targetValue !== '__unplaced__' &&
          col.targetValue !== '__untagged__';
        const colLimit = colLimits[col.id] ?? KANBAN_COL_CHUNK;
        const visibleColRows = col.rows.slice(0, colLimit);

        return (
          <div
            key={col.id}
            data-kanban-col={col.id}
            onDragOver={(e) => {
              e.preventDefault();
              if (dragOverColId !== col.id) setDragOverColId(col.id);
            }}
            onDragLeave={() => {
              if (dragOverColId === col.id) setDragOverColId(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              const droppedId =
                e.dataTransfer.getData(CURE_DRAG_LEAF_MIME) ||
                e.dataTransfer.getData('text/plain') ||
                draggingLeafId;
              if (droppedId) onDropCardToColumn(droppedId, col);
              setDraggingLeafId(null);
              setDragOverColId(null);
            }}
            className="flex w-72 shrink-0 flex-col rounded-[12px] border border-[var(--hairline)] bg-shell/75 p-2 transition-colors"
            style={{
              boxShadow: isOver ? 'inset 0 0 0 2px var(--accent-seal)' : undefined
            }}
          >
            <div className="mb-2 flex items-center justify-between gap-2 px-1.5">
              <div className="flex min-w-0 items-center gap-2">
                {col.groupBy === 'status' ? (
                  <SectorStateRing status={col.targetValue as LeafStatus} />
                ) : (
                  <span
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: col.dot }}
                  />
                )}
                <span className="truncate text-[13px] font-semibold text-ink">{col.title}</span>
                <span className="cure-tabular shrink-0 rounded-full bg-sunken px-1.5 py-0.5 text-[12px] text-ink-muted">
                  {col.rows.length}
                </span>
              </div>
              {canCreate && (
                <button
                  type="button"
                  title={`在「${col.title}」新建卡片`}
                  aria-label={`在${col.title}新建卡片`}
                  onClick={() => onCreateInColumn(col)}
                  className="cure-wash shrink-0 rounded-[4px] p-1 text-ink-muted hover:text-ink"
                >
                  <Plus size={13.5} strokeWidth={1.65} />
                </button>
              )}
            </div>

            <div
              className="flex flex-1 flex-col gap-2 overflow-y-auto pr-0.5"
              onScroll={(e) => {
                if (colLimit >= col.rows.length) return;
                const el = e.currentTarget;
                if (el.scrollTop + el.clientHeight >= el.scrollHeight - 220) {
                  setColLimits((prev) => ({
                    ...prev,
                    [col.id]: Math.min(col.rows.length, colLimit + KANBAN_COL_CHUNK)
                  }));
                }
              }}
            >
              {visibleColRows.map((row) => {
                const roleMeta = ROLE_META[row.effectiveRole];
                return (
                  <div
                    key={`${col.id}:${row.leaf.id}`}
                    draggable
                    onDragStart={(e) => {
                      setDraggingLeafId(row.leaf.id);
                      e.dataTransfer.setData(CURE_DRAG_LEAF_MIME, row.leaf.id);
                      e.dataTransfer.setData('text/plain', row.leaf.id);
                      e.dataTransfer.effectAllowed = 'copyMove';
                    }}
                    onDragEnd={() => {
                      setDraggingLeafId(null);
                      setDragOverColId(null);
                    }}
                    className="cursor-grab rounded-[8px] bg-paper p-3 transition-shadow active:cursor-grabbing"
                    style={{
                      boxShadow: 'var(--shadow-leaf)',
                      opacity: draggingLeafId === row.leaf.id ? 0.52 : 1
                    }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => onJumpToRow(row)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[13.5px] font-semibold text-ink hover:text-[var(--accent-seal)]"
                      >
                        {col.groupBy !== 'status' && <SectorStateRing status={row.leaf.status} />}
                        <span className="truncate">{row.leaf.title || '未命名卡片'}</span>
                      </button>

                      {/* 1-click inline role switcher on every Kanban card */}
                      {row.primaryPlacement ? (
                        <button
                          type="button"
                          title={`当前角色：${roleMeta.label}（点击切换为${
                            ROLE_META[NEXT_ROLE[row.primaryPlacement.flowRole]].label
                          }）`}
                          onClick={() =>
                            onSwitchRole(row, NEXT_ROLE[row.primaryPlacement!.flowRole])
                          }
                          className="shrink-0 rounded-full px-2 py-0.5 text-[12px] font-medium transition-opacity hover:opacity-85"
                          style={{ backgroundColor: roleMeta.bg, color: roleMeta.color }}
                        >
                          {roleMeta.label}
                        </button>
                      ) : activeDeskId ? (
                        <select
                          aria-label={`将 ${row.leaf.title} 放入当前白板并设为角色`}
                          value=""
                          onChange={(e) => {
                            const chosen = e.target.value as FlowRole;
                            if (chosen) onPlaceOnActiveDesk(row.leaf, chosen);
                          }}
                          className="shrink-0 cursor-pointer rounded-full border-none px-2 py-0.5 text-[12px] font-medium"
                          style={{ backgroundColor: roleMeta.bg, color: roleMeta.color }}
                        >
                          <option value="" disabled>
                            未入板
                          </option>
                          {FLOW_ROLE_OPTIONS.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              放入设为：{opt.label}
                            </option>
                          ))}
                        </select>
                      ) : null}
                    </div>

                    {row.leaf.plainText && (
                      <p className="mt-1.5 line-clamp-2 text-[12px] leading-relaxed text-ink-secondary">
                        {row.leaf.plainText}
                      </p>
                    )}

                    {(row.tags.length > 0 || row.sourceLabel) && (
                      <div className="mt-2 flex flex-wrap items-center gap-1">
                        {row.tags.slice(0, 4).map((t) => (
                          <button
                            key={t}
                            type="button"
                            onClick={() => onToggleTagFilter(t)}
                            className="rounded-full bg-sunken px-1.5 py-0.5 text-[12px] text-ink-secondary hover:text-ink"
                          >
                            #{t}
                          </button>
                        ))}
                        {row.sourceLabel && row.leaf.sourceId && (
                          <button
                            type="button"
                            onClick={() => onOpenSource(row.leaf)}
                            className="inline-flex max-w-full items-center gap-1 truncate rounded-[4px] bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[12px] text-[var(--accent-indigo)]"
                          >
                            <BookOpen size={11} strokeWidth={1.65} className="shrink-0" />
                            <span className="truncate">{row.sourceLabel}</span>
                          </button>
                        )}
                      </div>
                    )}

                    {/* Board appearances & quick actions */}
                    <div className="mt-2.5 flex items-center justify-between gap-1.5 border-t border-[var(--hairline)] pt-2 text-[12px]">
                      <div className="flex min-w-0 flex-wrap items-center gap-1">
                        {row.appearances.slice(0, 2).map((app) => (
                          <button
                            key={app.placementId}
                            type="button"
                            title={`打开并定位到「${app.deskTitle}」`}
                            onClick={() => onJumpToAppearance(app)}
                            className="cure-wash inline-flex max-w-[120px] items-center gap-1 rounded-[4px] bg-sunken/70 px-1.5 py-0.5 text-[12px] text-ink-muted hover:text-ink"
                          >
                            <LayoutDashboard size={11} strokeWidth={1.65} className="shrink-0" />
                            <span className="truncate">{app.deskTitle}</span>
                          </button>
                        ))}
                        {row.appearances.length > 2 && (
                          <span className="cure-tabular text-[12px] text-ink-faint">
                            +{row.appearances.length - 2}
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {row.primaryPlacement && (
                          <button
                            type="button"
                            title="打开白板并定位"
                            onClick={() => onJumpToAppearance(row.primaryPlacement!)}
                            className="cure-wash inline-flex items-center gap-0.5 rounded-[4px] px-1.5 py-0.5 text-[12px] text-ink-secondary hover:text-ink"
                          >
                            <Compass size={11.5} strokeWidth={1.65} />
                            <span>定位</span>
                          </button>
                        )}
                        {activeDeskId && !row.onActiveDeskPlacement && (
                          <button
                            type="button"
                            title={`放入「${activeDeskTitle ?? '当前白板'}」`}
                            onClick={() => onPlaceOnActiveDesk(row.leaf)}
                            className="cure-wash inline-flex items-center gap-0.5 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-1.5 py-0.5 text-[12px] font-medium text-ink hover:border-[var(--accent-seal)] hover:text-[var(--accent-seal)]"
                          >
                            <Plus size={11} strokeWidth={1.65} />
                            <span>入板</span>
                          </button>
                        )}
                        <button
                          type="button"
                          title="查看所在白板、反向链接与潜在提及"
                          onClick={() => onInspectLeaf(row.leaf.id)}
                          className="cure-wash rounded-[4px] p-0.5 text-ink-muted hover:text-ink"
                        >
                          <Link2 size={12.5} strokeWidth={1.65} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}

              {col.rows.length > colLimit && (
                <button
                  type="button"
                  onClick={() =>
                    setColLimits((prev) => ({
                      ...prev,
                      [col.id]: Math.min(col.rows.length, colLimit + KANBAN_COL_CHUNK)
                    }))
                  }
                  className="cure-wash cure-tabular rounded-[8px] border border-[var(--hairline-strong)] bg-paper py-1.5 text-center text-[12px] font-medium text-ink-secondary hover:text-ink"
                >
                  加载更多（剩余 {col.rows.length - colLimit} 张）
                </button>
              )}

              {col.rows.length === 0 && (
                <div className="rounded-[var(--radius-sm)] border border-dashed border-[var(--hairline)] py-8 text-center text-[12px] text-ink-faint">
                  拖入卡片至此列
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

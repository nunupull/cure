import { useMemo, useRef, useState } from 'react';
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Code2,
  Compass,
  FilePlus2,
  GripVertical,
  Link2,
  Plus
} from 'lucide-react';
import { toast } from 'sonner';
import {
  extractSubDeskTargetId,
  formatDaybookDate,
  getMonthCalendarGrid,
  parseDaybookDate,
  type Leaf
} from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { getSyncedVaultRelationIndex } from '../../store/vault/vaultRuntime';
import { useVaultStore } from '../../store/vaultStore';
import { CureEditor } from '../../editor/CureEditor';
import { embedExistingSubDeskPortal } from '../desk/subDeskActions';
import { CURE_DRAG_LEAF_MIME } from '../desk/useDeskMediaDrop';
import { DaybookExtractBar } from './DaybookExtractBar';
import { placeExistingLeafSmartlyOnDesk } from './daybookExtractUtils';

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];

export function DaybookView() {
  const leaves = useVaultStore((s) => s.leaves);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const allLeavesLoaded = useVaultStore((s) => s.allLeavesLoaded);
  const getOrCreateDaybookLeaf = useVaultStore((s) => s.getOrCreateDaybookLeaf);
  const jumpToLeafLocation = useVaultStore((s) => s.jumpToLeafLocation);

  const todayIso = formatDaybookDate(new Date());
  const selectedIso = useUiStore((s) => s.daybookDate) ?? todayIso;
  const setDaybookDate = useUiStore((s) => s.setDaybookDate);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const setTypingFocus = useUiStore((s) => s.setTypingFocus);

  const selectedDateObj = parseDaybookDate(selectedIso);
  const [cursorYear, setCursorYear] = useState(selectedDateObj.getFullYear());
  const [cursorMonth, setCursorMonth] = useState(selectedDateObj.getMonth());
  const [sourceMode, setSourceMode] = useState(false);
  const editorWrapRef = useRef<HTMLDivElement | null>(null);

  const relationIndex = getSyncedVaultRelationIndex(leaves);

  const daybookByDate = useMemo(() => {
    const rel = getSyncedVaultRelationIndex(leaves);
    const map = new Map<string, Leaf>();
    for (const l of leaves.values()) {
      if (l.deletedAtHlc !== null || l.id.startsWith('bench-leaf-') || rel.isPortalLeaf(l)) continue;
      if (l.daybookDate) map.set(l.daybookDate, l);
    }
    return map;
  }, [leaves]);

  const activityDates = useMemo(() => {
    const rel = getSyncedVaultRelationIndex(leaves);
    const set = new Set<string>();
    for (const l of leaves.values()) {
      if (l.deletedAtHlc !== null || l.id.startsWith('bench-leaf-') || rel.isPortalLeaf(l)) continue;
      if (l.daybookDate) {
        if (l.plainText.trim().length > 0) set.add(l.daybookDate);
        continue;
      }
      set.add(formatDaybookDate(l.updatedAt));
      set.add(formatDaybookDate(l.createdAt));
    }
    return set;
  }, [leaves]);

  const currentEntry = daybookByDate.get(selectedIso) ?? null;

  const dailyActivityLeaves = useMemo(() => {
    const rel = getSyncedVaultRelationIndex(leaves);
    const out: Leaf[] = [];
    for (const l of leaves.values()) {
      if (l.deletedAtHlc !== null || l.id.startsWith('bench-leaf-') || rel.isPortalLeaf(l)) continue;
      if (l.daybookDate) continue;
      if (
        formatDaybookDate(l.updatedAt) === selectedIso ||
        formatDaybookDate(l.createdAt) === selectedIso
      ) {
        out.push(l);
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }, [leaves, selectedIso]);

  const grid = useMemo(() => getMonthCalendarGrid(cursorYear, cursorMonth), [cursorYear, cursorMonth]);

  const formattedHeading = useMemo(() => {
    try {
      const datePart = new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric',
        month: 'long',
        day: 'numeric'
      }).format(selectedDateObj);
      const weekdayPart = new Intl.DateTimeFormat('zh-CN', {
        weekday: 'long'
      }).format(selectedDateObj);
      return { datePart, weekdayPart };
    } catch {
      return { datePart: selectedIso, weekdayPart: '' };
    }
  }, [selectedDateObj, selectedIso]);

  const selectDate = (iso: string): void => {
    setDaybookDate(iso);
    const d = parseDaybookDate(iso);
    setCursorYear(d.getFullYear());
    setCursorMonth(d.getMonth());
    setSourceMode(false);
  };

  const shiftMonth = (delta: number): void => {
    const d = new Date(cursorYear, cursorMonth + delta, 1);
    setCursorYear(d.getFullYear());
    setCursorMonth(d.getMonth());
  };

  const jumpToLeaf = (leafId: string): void => {
    void jumpToLeafLocation(leafId);
  };

  const handlePlaceLeafOnDesk = (leafId: string, label: string): void => {
    if (!activeDeskId) return;
    const ui = useUiStore.getState();
    for (const pid of placementIdsByLeaf.get(leafId) ?? []) {
      const existing = placements.get(pid);
      if (existing && existing.deletedAtHlc === null && existing.deskId === activeDeskId) {
        ui.openDesk(activeDeskId);
        ui.selectSinglePlacement(existing.id);
        ui.requestScrollToPlacement(existing.id);
        return;
      }
    }
    const targetLeaf = leaves.get(leafId);
    const portalTargetDeskId = extractSubDeskTargetId(targetLeaf);
    if (portalTargetDeskId) {
      void embedExistingSubDeskPortal({
        hostDeskId: activeDeskId,
        targetDeskId: portalTargetDeskId
      }).then((placed) => {
        if (placed) {
          ui.openDesk(activeDeskId);
          ui.selectSinglePlacement(placed.id);
          ui.requestScrollToPlacement(placed.id);
        }
      });
      return;
    }
    const placed = placeExistingLeafSmartlyOnDesk(activeDeskId, leafId);
    if (placed) {
      toast.success(`已将「${label}」放入当前白板`, {
        action: {
          label: '前往白板',
          onClick: () => {
            useUiStore.getState().openDesk(activeDeskId);
            useUiStore.getState().selectSinglePlacement(placed.id);
            useUiStore.getState().requestScrollToPlacement(placed.id);
          }
        }
      });
    }
  };

  return (
    <div className="flex h-full w-full overflow-hidden bg-paper">
      <aside className="cure-no-print flex w-64 shrink-0 flex-col border-r border-[var(--hairline)] bg-shell/55 px-4 py-4 select-none">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-ink">
            <CalendarDays size={15} strokeWidth={1.65} style={{ color: 'var(--accent-seal)' }} />
            <span className="cure-tabular">
              {cursorYear} 年 {cursorMonth + 1} 月
            </span>
          </div>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              aria-label="上个月"
              onClick={() => shiftMonth(-1)}
              className="cure-wash rounded-[4px] p-1 text-ink-muted"
            >
              <ChevronLeft size={14} strokeWidth={1.65} />
            </button>
            <button
              type="button"
              aria-label="下个月"
              onClick={() => shiftMonth(1)}
              className="cure-wash rounded-[4px] p-1 text-ink-muted"
            >
              <ChevronRight size={14} strokeWidth={1.65} />
            </button>
          </div>
        </div>

        <div className="mb-1 grid grid-cols-7 text-center text-[12px] text-ink-faint">
          {WEEKDAYS.map((w) => (
            <div key={w} className="py-1">
              {w}
            </div>
          ))}
        </div>

        <div className="cure-tabular grid grid-cols-7 gap-0.5 text-[12px]">
          {grid.map((cell) => {
            const isSelected = cell.iso === selectedIso;
            const isToday = cell.iso === todayIso;
            const hasEntry = Boolean(daybookByDate.get(cell.iso)?.plainText.trim());
            const hasActivity = activityDates.has(cell.iso);
            return (
              <button
                key={cell.iso}
                type="button"
                aria-label={cell.iso}
                aria-pressed={isSelected}
                onClick={() => selectDate(cell.iso)}
                className="cure-wash relative flex h-8 flex-col items-center justify-center rounded-[var(--radius-xs)] transition-colors"
                style={{
                  color: isSelected
                    ? 'var(--ink-on-seal)'
                    : !cell.inMonth
                      ? 'var(--ink-faint)'
                      : isToday
                        ? 'var(--accent-seal)'
                        : 'var(--ink-primary)',
                  backgroundColor: isSelected ? 'var(--accent-seal)' : undefined,
                  fontWeight: isSelected || isToday ? 600 : 400
                }}
              >
                <span>{cell.day}</span>
                {(hasEntry || hasActivity) && (
                  <span
                    className="absolute bottom-1 h-1 w-1 rounded-full"
                    style={{
                      backgroundColor: isSelected
                        ? 'var(--ink-on-seal)'
                        : hasEntry
                          ? 'var(--accent-seal)'
                          : 'var(--accent-indigo)'
                    }}
                  />
                )}
              </button>
            );
          })}
        </div>

        {selectedIso !== todayIso && (
          <button
            type="button"
            onClick={() => selectDate(todayIso)}
            className="cure-wash mt-3 w-full rounded-[var(--radius-sm)] border border-[var(--hairline)] py-1.5 text-[12px] font-medium text-ink-secondary"
          >
            回到今天（{todayIso}）
          </button>
        )}

        <div className="mt-5 flex-1 overflow-y-auto border-t border-[var(--hairline)] pt-3">
          <div className="mb-2 text-[12px] font-medium tracking-wider text-ink-muted uppercase">
            近期日记
          </div>
          <div className="flex flex-col gap-0.5">
            {[...daybookByDate.entries()]
              .sort((a, b) => b[0].localeCompare(a[0]))
              .slice(0, 14)
              .map(([iso, leaf]) => (
                <button
                  key={iso}
                  type="button"
                  onClick={() => selectDate(iso)}
                  className="cure-wash flex items-center justify-between gap-2 rounded-[var(--radius-xs)] px-2 py-1.5 text-left text-[12px]"
                  style={{
                    backgroundColor: iso === selectedIso ? 'var(--wash-hover)' : undefined,
                    color: iso === selectedIso ? 'var(--ink-primary)' : 'var(--ink-secondary)'
                  }}
                >
                  <span className="cure-tabular font-medium">{iso}</span>
                  <span className="truncate text-[12px] text-ink-faint">
                    {leaf.plainText.slice(0, 18) || '空白'}
                  </span>
                </button>
              ))}
            {daybookByDate.size === 0 && (
              <p className="px-2 py-1 text-[12px] text-ink-faint">暂无日记记录</p>
            )}
          </div>
        </div>
      </aside>

      <div className="cure-manuscript-scroll flex-1">
        <div className="mx-auto w-full max-w-[740px] px-8 pt-10 pb-28">
          <header className="mb-7 flex items-start justify-between gap-4 border-b border-[var(--hairline)] pb-4">
            <div>
              <div className="cure-tabular text-[12px] font-medium tracking-wide text-ink-muted">
                日记 · {selectedIso}
                {selectedIso === todayIso ? ' · 今天' : ''}
              </div>
              <h1
                className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-[24px] leading-tight font-semibold tracking-tight whitespace-nowrap text-ink"
                style={{ fontFamily: 'var(--font-reading)' }}
              >
                <span>{formattedHeading.datePart}</span>
                {formattedHeading.weekdayPart && (
                  <span className="text-[14.5px] font-normal text-ink-muted">
                    {formattedHeading.weekdayPart}
                  </span>
                )}
              </h1>
            </div>

            {currentEntry && (
              <div className="flex shrink-0 items-center gap-1.5 pt-2">
                <DaybookExtractBar
                  entry={currentEntry}
                  activeDeskId={activeDeskId}
                  editorWrapRef={editorWrapRef}
                />
                <button
                  type="button"
                  title={sourceMode ? '切回富文本' : 'Markdown 源码'}
                  onClick={() => setSourceMode((v) => !v)}
                  className="cure-wash rounded-[4px] p-1.5 text-ink-muted"
                  style={{ color: sourceMode ? 'var(--accent-seal)' : undefined }}
                >
                  <Code2 size={15} strokeWidth={1.65} />
                </button>
                <button
                  type="button"
                  title="查看反向链接与标签"
                  onClick={() => setInspectorLeafId(currentEntry.id)}
                  className="cure-wash rounded-[4px] p-1.5 text-ink-muted"
                >
                  <Link2 size={15} strokeWidth={1.65} />
                </button>
                {activeDeskId && (
                  <button
                    type="button"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(CURE_DRAG_LEAF_MIME, currentEntry.id);
                      e.dataTransfer.setData('text/plain', `[[${currentEntry.title || selectedIso}]]`);
                      e.dataTransfer.effectAllowed = 'copyMove';
                    }}
                    title="放入当前白板（也可直接拖入白板）"
                    onClick={() =>
                      handlePlaceLeafOnDesk(currentEntry.id, `${selectedIso} 日记`)
                    }
                    className="cure-wash inline-flex items-center gap-1 rounded-[4px] border border-[var(--hairline)] px-2 py-1 text-[12px] text-ink-secondary"
                  >
                    <Plus size={12.5} strokeWidth={1.65} />
                    放入白板
                  </button>
                )}
              </div>
            )}
          </header>

          {currentEntry ? (
            <div ref={editorWrapRef} className="min-h-[240px]">
              <CureEditor
                key={currentEntry.id}
                leafId={currentEntry.id}
                variant="manuscript"
                autoFocus
                sourceMode={sourceMode}
                placeholder="记下今天的灵感、摘录与待办（支持 #标签、[[双向链接]] 与 / 斜杠命令）…"
                onFocus={() => setTypingFocus(true)}
                onBlur={() => setTypingFocus(false)}
              />
            </div>
          ) : !allLeavesLoaded ? (
            <div className="rounded-[var(--radius-md)] border border-dashed border-[var(--hairline-strong)] px-6 py-12 text-center">
              <p className="text-[13.5px] text-ink-muted">正在载入日记列表…</p>
            </div>
          ) : (
            <div className="rounded-[var(--radius-md)] border border-dashed border-[var(--hairline-strong)] px-6 py-12 text-center">
              <p className="text-[14.5px] text-ink-secondary">
                {selectedIso === todayIso ? '今天还没有写日记' : `${selectedIso} 尚未创建日记`}
              </p>
              <button
                type="button"
                onClick={() => getOrCreateDaybookLeaf(selectedIso)}
                className="mt-4 inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] bg-[var(--accent-seal)] px-4 py-1.5 text-[13px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)]"
              >
                <FilePlus2 size={14} strokeWidth={1.65} />
                {selectedIso === todayIso ? '开始写今日日记' : '新建该日日记'}
              </button>
            </div>
          )}

          <section className="mt-14 border-t border-[var(--hairline)] pt-6">
            <h2 className="mb-3 text-[12px] font-semibold tracking-wider text-ink-muted uppercase">
              当日动态 · 新建或编辑的卡片（{dailyActivityLeaves.length}）
            </h2>
            {dailyActivityLeaves.length === 0 ? (
              <p className="text-[13px] text-ink-faint">这一天没有其他卡片变动记录。</p>
            ) : (
              <div className="flex flex-col gap-2">
                {dailyActivityLeaves.map((leaf) => {
                  const tags = relationIndex.getLeafTags(leaf);
                  const timeStr = new Date(leaf.updatedAt).toLocaleTimeString('zh-CN', {
                    hour: '2-digit',
                    minute: '2-digit'
                  });
                  return (
                    <div
                      key={leaf.id}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData(CURE_DRAG_LEAF_MIME, leaf.id);
                        e.dataTransfer.setData(
                          'text/plain',
                          `[[${leaf.title || '未命名卡片'}]]`
                        );
                        e.dataTransfer.effectAllowed = 'copyMove';
                      }}
                      className="cure-wash group flex cursor-grab items-center justify-between gap-3 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-shell/35 px-3.5 py-2.5 active:cursor-grabbing"
                    >
                      <GripVertical
                        size={13.5}
                        strokeWidth={1.65}
                        className="shrink-0 text-ink-faint opacity-60 group-hover:opacity-100"
                      />
                      <button
                        type="button"
                        onClick={() => jumpToLeaf(leaf.id)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[13.5px] font-medium text-ink">
                            {leaf.title || '未命名卡片'}
                          </span>
                          <span className="cure-tabular shrink-0 text-[12px] text-ink-faint">
                            {timeStr}
                          </span>
                        </div>
                        <p className="mt-0.5 truncate text-[12px] text-ink-muted">
                          {leaf.plainText || '（空白卡片）'}
                        </p>
                      </button>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {tags.slice(0, 2).map((t) => (
                          <span
                            key={t}
                            className="rounded-full bg-sunken px-2 py-0.5 text-[12px] text-ink-secondary"
                          >
                            #{t}
                          </span>
                        ))}
                        {activeDeskId && (
                          <button
                            type="button"
                            title="放入当前白板"
                            onClick={() =>
                              handlePlaceLeafOnDesk(leaf.id, leaf.title || '未命名卡片')
                            }
                            className="cure-wash rounded-[4px] p-1 text-ink-muted opacity-0 transition-opacity group-hover:opacity-100"
                          >
                            <Plus size={13.5} strokeWidth={1.65} />
                          </button>
                        )}
                        <button
                          type="button"
                          title="定位卡片"
                          onClick={() => jumpToLeaf(leaf.id)}
                          className="cure-wash rounded-[4px] p-1 text-ink-muted"
                        >
                          <Compass size={13.5} strokeWidth={1.65} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { Compass, LayoutDashboard, Link2, Plus, Search, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import {
  computeSmartPlacementPosition,
  extractSubDeskTargetId,
  getLeafDeskAppearances,
  type LibraryFilterMode,
  type LibraryLeafEntry,
  type Placement
} from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { getSyncedVaultRelationIndex } from '../../store/vault/vaultRuntime';
import { useVaultStore } from '../../store/vaultStore';
import {
  embedExistingSubDeskPortal,
  ensureAllNonBenchDesksLoaded,
  getActiveDeskViewportAnchor,
  useSubDeskNavStore
} from '../desk/subDeskActions';
import { CURE_DRAG_LEAF_MIME } from '../desk/useDeskMediaDrop';
import { SECTOR_STATUS_META, SectorStateRing } from '../ui/SectorStateRing';

const LIBRARY_PAGE_CHUNK = 120;

export function LeafLibrary() {
  const leaves = useVaultStore((s) => s.leaves);
  const desks = useVaultStore((s) => s.desks);
  const folios = useVaultStore((s) => s.folios);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByDesk = useVaultStore((s) => s.placementIdsByDesk);
  const placementIdsByLeaf = useVaultStore((s) => s.placementIdsByLeaf);
  const placeExistingLeafOnDesk = useVaultStore((s) => s.placeExistingLeafOnDesk);
  const deleteLeafCompletely = useVaultStore((s) => s.deleteLeafCompletely);
  const createStandaloneLeaf = useVaultStore((s) => s.createStandaloneLeaf);

  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);

  const filterIntent = useSubDeskNavStore((s) => s.libraryFilterIntent);
  const setLibraryFilterIntent = useSubDeskNavStore((s) => s.setLibraryFilterIntent);

  const [mode, setMode] = useState<LibraryFilterMode>('all');
  const [query, setQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(LIBRARY_PAGE_CHUNK);
  const [desksHydrated, setDesksHydrated] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (filterIntent) {
      setMode(filterIntent);
      setLibraryFilterIntent(null);
    }
  }, [filterIntent, setLibraryFilterIntent]);

  useEffect(() => {
    setVisibleCount(LIBRARY_PAGE_CHUNK);
  }, [mode, query]);

  useEffect(() => {
    let cancelled = false;
    void ensureAllNonBenchDesksLoaded().finally(() => {
      if (!cancelled) setDesksHydrated(true);
    });
    return () => {
      cancelled = true;
    };
  }, [desks.size]);

  const { items, counts } = useMemo(() => {
    const rel = getSyncedVaultRelationIndex(leaves);
    const q = query.trim().toLowerCase();
    let countAll = 0;
    let countUnplaced = 0;
    let countMultiBoard = 0;
    const matched: LibraryLeafEntry[] = [];

    for (const leaf of leaves.values()) {
      if (leaf.deletedAtHlc !== null || leaf.id.startsWith('bench-leaf-') || rel.isPortalLeaf(leaf)) {
        continue;
      }
      const pIds = placementIdsByLeaf.get(leaf.id);
      const subset: Placement[] = [];
      if (pIds && pIds.size > 0) {
        for (const pid of pIds) {
          const p = placements.get(pid);
          if (p) subset.push(p);
        }
      }
      const appearances =
        subset.length > 0
          ? getLeafDeskAppearances({
              leafId: leaf.id,
              placements: subset,
              desksById: desks,
              foliosById: folios
            })
          : [];
      const deskIds: string[] = [];
      for (let i = 0; i < appearances.length; i++) {
        const did = appearances[i]!.deskId;
        if (!deskIds.includes(did)) deskIds.push(did);
      }
      const placementCount = appearances.length;
      const isUnplaced = placementCount === 0;
      const isMultiBoard = deskIds.length >= 2 || placementCount >= 2;

      countAll += 1;
      if (isUnplaced) countUnplaced += 1;
      if (isMultiBoard) countMultiBoard += 1;

      if (mode === 'unplaced' && !isUnplaced) continue;
      if (mode === 'multi-board' && !isMultiBoard) continue;
      if (q) {
        const tags = rel.getLeafTags(leaf);
        const hitsQuery =
          leaf.title.toLowerCase().includes(q) ||
          leaf.plainText.toLowerCase().includes(q) ||
          tags.some((t) => t.toLowerCase().includes(q));
        if (!hitsQuery) continue;
      }
      matched.push({ leaf, placementCount, deskIds, appearances });
    }

    matched.sort((a, b) => b.leaf.updatedAt - a.leaf.updatedAt || a.leaf.id.localeCompare(b.leaf.id));
    return {
      items: matched,
      counts: { all: countAll, unplaced: countUnplaced, multiBoard: countMultiBoard }
    };
  }, [leaves, placements, placementIdsByLeaf, desks, folios, mode, query]);

  const activeDesk = activeDeskId ? desks.get(activeDeskId) : undefined;
  const visibleItems = items.slice(0, visibleCount);

  const handlePlaceOnActiveDesk = (
    leafId: string,
    leafTitle: string,
    existingPlacementId: string | null
  ): void => {
    if (!activeDeskId) return;
    if (existingPlacementId) {
      openDesk(activeDeskId);
      selectSinglePlacement(existingPlacementId);
      requestScrollToPlacement(existingPlacementId);
      return;
    }
    const portalTargetDeskId = extractSubDeskTargetId(leaves.get(leafId));
    if (portalTargetDeskId) {
      void embedExistingSubDeskPortal({
        hostDeskId: activeDeskId,
        targetDeskId: portalTargetDeskId
      }).then((placed) => {
        if (placed) {
          openDesk(activeDeskId);
          selectSinglePlacement(placed.id);
          requestScrollToPlacement(placed.id);
        }
      });
      return;
    }
    const existingOnActive: Placement[] = [];
    for (const pid of placementIdsByDesk.get(activeDeskId) ?? []) {
      const p = placements.get(pid);
      if (p) existingOnActive.push(p);
    }
    const anchor = getActiveDeskViewportAnchor(activeDeskId);
    const pos = computeSmartPlacementPosition({
      existingPlacements: existingOnActive,
      anchorX: anchor.x,
      anchorY: anchor.y
    });
    const placed = placeExistingLeafOnDesk(activeDeskId, leafId, pos.x, pos.y);
    if (placed) {
      openDesk(activeDeskId);
      selectSinglePlacement(placed.id);
      requestScrollToPlacement(placed.id);
      toast.success(`已将「${leafTitle || '未命名卡片'}」放入白板「${activeDesk?.title ?? '当前白板'}」`);
    }
  };

  const chips: Array<{ id: LibraryFilterMode; label: string; count: number }> = [
    { id: 'all', label: '全部', count: counts.all },
    { id: 'unplaced', label: '未入板', count: counts.unplaced },
    { id: 'multi-board', label: '多白板复用', count: counts.multiBoard }
  ];

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-paper">
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-4 border-b border-[var(--hairline)] px-8 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-[19px] font-semibold tracking-tight text-ink">卡片库</h1>

          <div
            role="tablist"
            aria-label="卡片筛选"
            className="flex items-center gap-1 rounded-[8px] bg-sunken p-[3px]"
          >
            {chips.map((chip) => {
              const active = mode === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setMode(chip.id)}
                  className="inline-flex items-center gap-1.5 rounded-[5px] px-2.5 py-1 text-[12.5px] font-medium transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                    color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                    boxShadow: active ? '0 1px 2px color-mix(in oklch, var(--shadow-base) 14%, transparent)' : undefined
                  }}
                >
                  <span>{chip.label}</span>
                  <span
                    className="cure-tabular rounded-full px-1.5 py-0.5 text-[12px]"
                    style={{
                      backgroundColor: active ? 'var(--accent-seal-soft)' : 'var(--wash-subtle)',
                      color: active ? 'var(--accent-seal)' : 'var(--ink-muted)'
                    }}
                  >
                    {desksHydrated || chip.id === 'all' ? chip.count : '…'}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative w-64">
            <Search
              size={14.5}
              strokeWidth={1.65}
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-muted"
            />
            <input
              aria-label="搜索卡片库"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索标题、正文或标签…"
              className="w-full rounded-[8px] bg-sunken py-1.5 pr-3 pl-8 text-[13px] text-ink placeholder:text-ink-faint"
            />
          </div>

          <button
            type="button"
            onClick={() => {
              const created = createStandaloneLeaf({ status: 'inbox', title: '未入板速记' });
              setMode('unplaced');
              setInspectorLeafId(created.id);
              toast.success('已新建未入板卡片');
            }}
            className="cure-wash inline-flex items-center gap-1 rounded-[8px] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 text-[12.5px] font-medium text-ink"
          >
            <Plus size={13.5} strokeWidth={1.65} />
            <span>速记入库</span>
          </button>
        </div>
      </div>

      <div
        className="flex-1 overflow-y-auto px-8 py-6"
        onScroll={(e) => {
          if (visibleCount >= items.length) return;
          const el = e.currentTarget;
          if (el.scrollTop + el.clientHeight >= el.scrollHeight - 320) {
            setVisibleCount((cur) => Math.min(items.length, cur + LIBRARY_PAGE_CHUNK));
          }
        }}
      >
        {items.length === 0 ? (
          <div className="mx-auto flex max-w-md flex-col items-center justify-center rounded-[var(--radius-md)] border border-dashed border-[var(--hairline-strong)] px-6 py-14 text-center">
            <p className="text-[14.5px] font-medium text-ink-secondary">
              {mode === 'unplaced'
                ? '当前没有未入板的卡片'
                : mode === 'multi-board'
                  ? '暂无同时放入多个白板的卡片'
                  : '没有匹配的卡片'}
            </p>
          </div>
        ) : (
          <>
            <div className="mx-auto grid max-w-5xl grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {visibleItems.map(({ leaf, appearances }) => {
                const onActivePlacement = activeDeskId
                  ? appearances.find((a) => a.deskId === activeDeskId) ?? null
                  : null;
                return (
                  <div
                    key={leaf.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(CURE_DRAG_LEAF_MIME, leaf.id);
                      e.dataTransfer.setData('text/plain', leaf.title || '未命名卡片');
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    className="group flex flex-col justify-between rounded-[var(--radius-md)] bg-paper p-4 transition-shadow"
                    style={{ boxShadow: 'var(--shadow-leaf)' }}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-start gap-2">
                          <SectorStateRing
                            status={leaf.status}
                            label={SECTOR_STATUS_META[leaf.status].label}
                            className="mt-1"
                          />
                          <h3 className="line-clamp-2 text-[14.5px] leading-snug font-semibold text-ink">
                            {leaf.title || '未命名卡片'}
                          </h3>
                        </div>
                        {appearances.length === 0 && (
                          <span className="shrink-0 rounded-[4px] bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-seal)]">
                            未入板
                          </span>
                        )}
                      </div>
                      <p className="mt-1.5 line-clamp-4 text-[13px] leading-relaxed text-ink-secondary">
                        {leaf.plainText || '（空白卡片）'}
                      </p>
                    </div>

                    <div className="mt-4 border-t border-[var(--hairline)] pt-2.5">
                      <div className="flex flex-wrap items-center gap-1 text-[12px]">
                        <span className="font-medium text-ink-muted">所在白板：</span>
                        {appearances.length === 0 ? (
                          <span className="text-ink-faint">未放入任何白板</span>
                        ) : (
                          appearances.map((app) => (
                            <button
                              key={app.placementId}
                              type="button"
                              title={`跳转到「${app.deskTitle}」(${app.x}, ${app.y})`}
                              onClick={() => {
                                openDesk(app.deskId);
                                selectSinglePlacement(app.placementId);
                                requestScrollToPlacement(app.placementId);
                              }}
                              className="cure-wash inline-flex max-w-[180px] items-center gap-1 rounded-[4px] border border-[var(--hairline)] bg-sunken/70 px-1.5 py-0.5 text-[12px] text-ink-secondary hover:border-[var(--accent-indigo)] hover:text-[var(--accent-indigo)]"
                            >
                              <LayoutDashboard size={11.5} strokeWidth={1.65} className="shrink-0" />
                              <span className="truncate">
                                {app.deskTitle}
                                {app.folioTitle ? ` · ${app.folioTitle}` : ''}
                              </span>
                            </button>
                          ))
                        )}
                      </div>

                      <div className="mt-2.5 flex items-center justify-between gap-2 text-[12px]">
                        {activeDeskId ? (
                          <button
                            type="button"
                            title={
                              onActivePlacement
                                ? `在「${activeDesk?.title ?? '当前白板'}」中定位此卡片`
                                : `将同一张卡片放入「${activeDesk?.title ?? '当前白板'}」，内容实时同步`
                            }
                            className="cure-wash inline-flex items-center gap-1 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2 py-1 font-medium text-ink hover:border-[var(--accent-seal)] hover:text-[var(--accent-seal)]"
                            onClick={() =>
                              handlePlaceOnActiveDesk(
                                leaf.id,
                                leaf.title,
                                onActivePlacement?.placementId ?? null
                              )
                            }
                          >
                            {onActivePlacement ? (
                              <>
                                <Compass size={12} strokeWidth={1.65} />
                                <span>定位当前白板</span>
                              </>
                            ) : (
                              <>
                                <Plus size={12} strokeWidth={1.65} />
                                <span>放入当前白板</span>
                              </>
                            )}
                          </button>
                        ) : (
                          <span />
                        )}

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            title="查看所在白板与反向链接"
                            aria-label="查看所在白板与反向链接"
                            className="cure-wash rounded-[4px] p-1 text-ink-muted hover:text-ink"
                            onClick={() => setInspectorLeafId(leaf.id)}
                          >
                            <Link2 size={13} strokeWidth={1.65} />
                          </button>
                          {confirmDeleteId === leaf.id ? (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => {
                                  setConfirmDeleteId(null);
                                  const restore = deleteLeafCompletely(leaf.id);
                                  toast(`已彻底删除「${leaf.title || '未命名卡片'}」`, {
                                    action: restore
                                      ? {
                                          label: '撤销',
                                          onClick: () => {
                                            restore();
                                            toast.success('已恢复卡片及其白板位置');
                                          }
                                        }
                                      : undefined
                                  });
                                }}
                                className="rounded-[4px] bg-[var(--sem-danger)] px-2 py-0.5 text-[12px] font-medium text-white"
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="cure-wash rounded-[4px] px-1.5 py-0.5 text-[12px] text-ink-muted"
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              title="彻底删除卡片"
                              aria-label="彻底删除卡片"
                              className="cure-wash rounded-[4px] p-1 text-ink-muted hover:text-[var(--sem-danger)]"
                              onClick={() => setConfirmDeleteId(leaf.id)}
                            >
                              <Trash2 size={13} strokeWidth={1.65} />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {visibleCount < items.length && (
              <div className="mx-auto mt-6 flex max-w-5xl justify-center">
                <button
                  type="button"
                  onClick={() =>
                    setVisibleCount((cur) => Math.min(items.length, cur + LIBRARY_PAGE_CHUNK))
                  }
                  className="cure-wash cure-tabular rounded-[8px] border border-[var(--hairline-strong)] bg-paper px-4 py-1.5 text-[12.5px] font-medium text-ink-secondary hover:text-ink"
                >
                  加载更多（已显示 {visibleItems.length} / {items.length} 张）
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

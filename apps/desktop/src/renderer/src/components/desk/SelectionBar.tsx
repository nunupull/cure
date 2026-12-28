import {
  AlignHorizontalJustifyCenter,
  AlignHorizontalSpaceAround,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalSpaceAround,
  ArrowDownToLine,
  ArrowUpToLine,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  FolderPlus,
  LayoutGrid,
  Spline,
  Trash2
} from 'lucide-react';
import {
  LEAF_TINT_LIST,
  alignRects,
  arrangeSelectionTopology,
  distributeRects,
  type LeafTint,
  type Placement,
  type Thread,
  type ThreadRouteStyle
} from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { effectivePlacementHeight, useVaultStore } from '../../store/vaultStore';
import { duplicateSelectedPlacementsOffset } from './deskClipboard';

const TINT_DOT: Record<LeafTint, string> = {
  default: 'var(--surface-paper)',
  ginkgo: 'var(--tint-ginkgo-border)',
  camellia: 'var(--tint-camellia-border)',
  bamboo: 'var(--tint-bamboo-border)',
  celadon: 'var(--tint-celadon-border)',
  wisteria: 'var(--tint-wisteria-border)',
  walnut: 'var(--tint-walnut-border)'
};

export function SelectionBar({ deskId }: { deskId: string }) {
  const selectedP = useUiStore((s) => s.selectedPlacementIds);
  const selectedF = useUiStore((s) => s.selectedFolioIds);
  const selectedThreadId = useUiStore((s) => s.selectedThreadId);
  const clearSelection = useUiStore((s) => s.clearSelection);

  const placements = useVaultStore((s) => s.placements);
  const folios = useVaultStore((s) => s.folios);
  const threads = useVaultStore((s) => s.threads);
  const threadIdsOnDesk = useVaultStore((s) => s.threadIdsByDesk.get(deskId));
  const updatePlacement = useVaultStore((s) => s.updatePlacement);
  const updateFolio = useVaultStore((s) => s.updateFolio);
  const batchMoveObjects = useVaultStore((s) => s.batchMoveObjects);
  const wrapPlacementsInFolio = useVaultStore((s) => s.wrapPlacementsInFolio);
  const bringToFront = useVaultStore((s) => s.bringToFront);
  const sendToBack = useVaultStore((s) => s.sendToBack);
  const removePlacements = useVaultStore((s) => s.removePlacements);
  const removeFolios = useVaultStore((s) => s.removeFolios);
  const updateThread = useVaultStore((s) => s.updateThread);
  const removeThread = useVaultStore((s) => s.removeThread);

  const pList = [...selectedP]
    .map((id) => placements.get(id))
    .filter((x): x is Placement => Boolean(x));
  const fIds = [...selectedF];
  const fList = fIds
    .map((id) => folios.get(id))
    .filter((x): x is NonNullable<typeof x> => Boolean(x));
  const allFoliosCollapsed = fList.length > 0 && fList.every((f) => f.isCollapsed);
  const activeThread = selectedThreadId ? threads.get(selectedThreadId) : undefined;

  if (activeThread) {
    const nextRoute: Record<ThreadRouteStyle, ThreadRouteStyle> = {
      curve: 'elbow',
      elbow: 'straight',
      straight: 'curve'
    };
    const routeLabel: Record<ThreadRouteStyle, string> = {
      curve: '曲线',
      elbow: '折线',
      straight: '直线'
    };
    return (
      <div
        className="cure-elevated cure-pop-in cure-no-print absolute top-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-[12px] p-1 text-[12.5px]"
        style={{ zIndex: 'var(--z-rail)' }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="cure-wash rounded-[8px] px-2.5 py-1 text-ink-secondary"
          onClick={() =>
            updateThread(activeThread.id, {
              kind: activeThread.kind === 'spine' ? 'reference' : 'spine'
            })
          }
        >
          {activeThread.kind === 'spine' ? '顺序线（决定笔记顺序）' : '参考线（仅参考）'}
        </button>
        <button
          type="button"
          className="cure-wash inline-flex items-center gap-1 rounded-[8px] px-2.5 py-1 text-ink-secondary"
          onClick={() =>
            updateThread(activeThread.id, { routeStyle: nextRoute[activeThread.routeStyle] })
          }
        >
          <Spline size={13.5} strokeWidth={1.65} />
          {routeLabel[activeThread.routeStyle]}
        </button>
        <input
          value={activeThread.label}
          placeholder="连线标签…"
          onChange={(e) => updateThread(activeThread.id, { label: e.target.value })}
          className="w-24 rounded-[8px] bg-sunken px-2 py-1 text-[12px] text-ink"
        />
        <button
          type="button"
          title="删除连线"
          className="cure-wash flex h-7 w-7 items-center justify-center rounded-[8px] text-[var(--sem-danger)]"
          onClick={() => {
            removeThread(activeThread.id);
            clearSelection();
          }}
        >
          <Trash2 size={14} strokeWidth={1.65} />
        </button>
      </div>
    );
  }

  if (pList.length === 0 && fIds.length === 0) return null;

  const rects = pList.map((p) => ({
    id: p.id,
    rect: { x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) }
  }));
  const deskThreads = [...(threadIdsOnDesk ?? [])]
    .map((tid) => threads.get(tid))
    .filter((t): t is Thread => Boolean(t));

  return (
    <div
      className="cure-elevated cure-pop-in cure-no-print absolute top-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-[12px] p-1"
      style={{ zIndex: 'var(--z-rail)' }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* 7 Mineral tint dots */}
      <div className="flex items-center gap-1 pl-1.5 pr-1">
        {LEAF_TINT_LIST.map((t) => (
          <button
            key={t.id}
            type="button"
            title={t.label}
            aria-label={`设为${t.label}`}
            className="h-4 w-4 rounded-full transition-transform hover:scale-115"
            style={{
              backgroundColor: TINT_DOT[t.id],
              boxShadow: 'inset 0 0 0 1px var(--hairline-strong)'
            }}
            onClick={() => {
              for (const p of pList) updatePlacement(p.id, { tint: t.id }, { recordUndo: true, label: '更换底色' });
              for (const fid of fIds) updateFolio(fid, { tint: t.id }, { recordUndo: true, label: '更换底色' });
            }}
          />
        ))}
      </div>

      {pList.length >= 2 && (
        <>
          <div className="mx-0.5 h-4 w-px bg-[var(--hairline-strong)]" />
          <BarBtn
            title="左对齐"
            onClick={() => batchMoveObjects({ placements: alignRects(rects, 'left'), folios: [], label: '左对齐' })}
          >
            <AlignStartVertical size={14} strokeWidth={1.65} />
          </BarBtn>
          <BarBtn
            title="水平居中对齐"
            onClick={() => batchMoveObjects({ placements: alignRects(rects, 'center'), folios: [], label: '居中对齐' })}
          >
            <AlignHorizontalJustifyCenter size={14} strokeWidth={1.65} />
          </BarBtn>
          <BarBtn
            title="顶对齐"
            onClick={() => batchMoveObjects({ placements: alignRects(rects, 'top'), folios: [], label: '顶对齐' })}
          >
            <AlignStartHorizontal size={14} strokeWidth={1.65} />
          </BarBtn>
          {pList.length >= 3 && (
            <>
              <BarBtn
                title="水平等距分布"
                onClick={() =>
                  batchMoveObjects({
                    placements: distributeRects(rects, 'x'),
                    folios: [],
                    label: '水平等距分布'
                  })
                }
              >
                <AlignHorizontalSpaceAround size={14} strokeWidth={1.65} />
              </BarBtn>
              <BarBtn
                title="垂直等距分布"
                onClick={() =>
                  batchMoveObjects({
                    placements: distributeRects(rects, 'y'),
                    folios: [],
                    label: '垂直等距分布'
                  })
                }
              >
                <AlignVerticalSpaceAround size={14} strokeWidth={1.65} />
              </BarBtn>
            </>
          )}
          <BarBtn
            title="按顺序线拓扑与网格自动整理"
            onClick={() =>
              batchMoveObjects({
                placements: arrangeSelectionTopology(rects, deskThreads, { gap: 28 }),
                folios: [],
                label: '自动拓扑整理'
              })
            }
          >
            <LayoutGrid size={14} strokeWidth={1.65} />
          </BarBtn>
          <BarBtn
            title="组合为新分组 (Ctrl+G)"
            onClick={() => {
              wrapPlacementsInFolio(deskId, pList.map((p) => p.id), '新分组');
            }}
          >
            <FolderPlus size={14} strokeWidth={1.65} />
          </BarBtn>
        </>
      )}

      {pList.length >= 1 && (
        <>
          <div className="mx-0.5 h-4 w-px bg-[var(--hairline-strong)]" />
          <BarBtn
            title="创建副本 (Ctrl+D)"
            onClick={() => {
              void duplicateSelectedPlacementsOffset(
                deskId,
                pList.map((p) => p.id)
              );
            }}
          >
            <Copy size={13.5} strokeWidth={1.65} />
          </BarBtn>
        </>
      )}

      {fList.length > 0 && (
        <>
          <div className="mx-0.5 h-4 w-px bg-[var(--hairline-strong)]" />
          <BarBtn
            title={allFoliosCollapsed ? '展开选中分组' : '折叠选中分组'}
            onClick={() => {
              const nextCollapsed = !allFoliosCollapsed;
              for (const f of fList) {
                updateFolio(
                  f.id,
                  { isCollapsed: nextCollapsed },
                  { recordUndo: true, label: nextCollapsed ? '折叠分组' : '展开分组' }
                );
              }
              if (nextCollapsed) {
                const collapsedSet = new Set(fList.map((f) => f.id));
                const keptP = pList
                  .filter((p) => !p.folioId || !collapsedSet.has(p.folioId))
                  .map((p) => p.id);
                useUiStore.getState().setSelection(keptP, fIds);
              }
            }}
          >
            {allFoliosCollapsed ? (
              <ChevronsUpDown size={14} strokeWidth={1.65} />
            ) : (
              <ChevronsDownUp size={14} strokeWidth={1.65} />
            )}
          </BarBtn>
        </>
      )}

      <div className="mx-0.5 h-4 w-px bg-[var(--hairline-strong)]" />

      <BarBtn title="置顶" onClick={() => bringToFront(pList.map((p) => p.id), fIds)}>
        <ArrowUpToLine size={14} strokeWidth={1.65} />
      </BarBtn>
      <BarBtn title="置底" onClick={() => sendToBack(pList.map((p) => p.id), fIds)}>
        <ArrowDownToLine size={14} strokeWidth={1.65} />
      </BarBtn>

      <div className="mx-0.5 h-4 w-px bg-[var(--hairline-strong)]" />

      <BarBtn
        title="从白板移除 (Delete)"
        danger
        onClick={() => {
          removePlacements(pList.map((p) => p.id));
          removeFolios(fIds);
          clearSelection();
        }}
      >
        <Trash2 size={14} strokeWidth={1.65} />
      </BarBtn>
    </div>
  );
}

function BarBtn({
  title,
  danger,
  onClick,
  children
}: {
  title: string;
  danger?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
      className="cure-wash flex h-7 w-7 items-center justify-center rounded-[8px]"
      style={{ color: danger ? 'var(--sem-danger)' : 'var(--ink-secondary)' }}
    >
      {children}
    </button>
  );
}

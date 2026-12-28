import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, GripVertical } from 'lucide-react';
import type { ManuscriptProjection } from '@cure/core';
import { isNativeImeComposing, isReactImeComposing } from '../../editor/imeGuard';

export type OutlineDropPosition = 'before' | 'after';

export function resolveOutlineHoverPosition(
  clientY: number,
  rectTop: number,
  rectHeight: number
): OutlineDropPosition {
  return clientY - rectTop < rectHeight / 2 ? 'before' : 'after';
}

/**
 * Computes the exact `targetIndex` expected by `reorderPlacementInManuscript(deskId, placementId, targetIndex)`
 * (which removes `fromIndex` first and inserts into `without` at `clampedIdx`).
 * Returns `null` when dropping adjacent to `fromIndex` would be a no-op.
 */
export function computeOutlineDropTargetIndex(
  fromIndex: number,
  hoverIndex: number,
  position: OutlineDropPosition
): number | null {
  if (fromIndex < 0 || hoverIndex < 0) return null;
  const rawInsert = position === 'before' ? hoverIndex : hoverIndex + 1;
  if (rawInsert === fromIndex || rawInsert === fromIndex + 1) return null;
  return rawInsert > fromIndex ? rawInsert - 1 : rawInsert;
}

export interface ManuscriptOutlineRailProps {
  deskId: string;
  projection: ManuscriptProjection;
  activePlacementId: string | null;
  onSelectPlacement: (placementId: string) => void;
  onHoverLeaf: (leafId: string | null) => void;
  onReorderPlacement: (deskId: string, placementId: string, targetIndex: number) => void;
}

interface DragState {
  placementId: string;
  fromIndex: number;
  startY: number;
  active: boolean;
  hoverPlacementId: string | null;
  hoverIndex: number;
  position: OutlineDropPosition;
}

export function ManuscriptOutlineRail({
  deskId,
  projection,
  activePlacementId,
  onSelectPlacement,
  onHoverLeaf,
  onReorderPlacement
}: ManuscriptOutlineRailProps) {
  const railRef = useRef<HTMLElement | null>(null);
  const pendingFocusPlacementIdRef = useRef<string | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  dragRef.current = dragState;

  useLayoutEffect(() => {
    const focusTargetId = pendingFocusPlacementIdRef.current;
    if (!focusTargetId || !railRef.current) return;
    const btn = railRef.current.querySelector<HTMLButtonElement>(
      `[data-outline-focus-id="${CSS.escape(focusTargetId)}"]`
    );
    if (btn) {
      pendingFocusPlacementIdRef.current = null;
      btn.focus({ preventScroll: true });
      btn.scrollIntoView?.({ block: 'nearest' });
    }
  }, [projection]);

  useEffect(() => {
    if (!dragState) return;

    const onPointerMove = (e: PointerEvent): void => {
      const cur = dragRef.current;
      if (!cur) return;
      const movedEnough = cur.active || Math.abs(e.clientY - cur.startY) >= 5;
      if (!movedEnough) return;

      const el = document.elementFromPoint(e.clientX, e.clientY);
      const row = el?.closest<HTMLElement>('[data-outline-placement-id]');
      if (!row || !railRef.current?.contains(row)) {
        if (!cur.active) setDragState({ ...cur, active: true });
        return;
      }
      const hoverId = row.dataset.outlinePlacementId ?? null;
      const hoverIdx = Number.parseInt(row.dataset.outlineIndex ?? '-1', 10);
      if (!hoverId || hoverIdx < 0) return;
      const rect = row.getBoundingClientRect();
      const position = resolveOutlineHoverPosition(e.clientY, rect.top, rect.height);
      setDragState({
        ...cur,
        active: true,
        hoverPlacementId: hoverId,
        hoverIndex: hoverIdx,
        position
      });
    };

    const finishDrag = (commit: boolean): void => {
      const cur = dragRef.current;
      setDragState(null);
      if (!commit || !cur || !cur.active || !cur.hoverPlacementId) return;
      const targetIdx = computeOutlineDropTargetIndex(cur.fromIndex, cur.hoverIndex, cur.position);
      if (targetIdx !== null) {
        onReorderPlacement(deskId, cur.placementId, targetIdx);
      }
    };

    const onPointerUp = (): void => finishDrag(true);
    const onPointerCancel = (): void => finishDrag(false);
    const onKeyDown = (e: KeyboardEvent): void => {
      if (isNativeImeComposing(e)) return;
      if (e.key === 'Escape' && dragRef.current?.active) {
        e.preventDefault();
        e.stopPropagation();
        finishDrag(false);
      }
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [Boolean(dragState), deskId, onReorderPlacement]);

  const totalCount = projection.flatBody.length;

  return (
    <aside
      ref={railRef}
      aria-label="笔记大纲"
      className="cure-no-print w-56 shrink-0 overflow-y-auto border-r border-[var(--hairline)] bg-shell/60 px-2.5 py-3 select-none"
    >
      <div className="mb-2 flex items-center justify-between gap-2 px-2 text-[12px] font-medium text-ink-muted">
        <span className="tracking-wider uppercase">笔记大纲</span>
        <span className="cure-tabular rounded-[var(--radius-xs)] bg-sunken px-1.5 py-0.5 text-[12px] text-ink-muted tabular-nums">
          {totalCount} 节
        </span>
      </div>
      {projection.chapters.map((chap) => (
        <div key={chap.id} className="mb-3">
          {chap.title && (
            <div className="mb-1 truncate px-2 text-[12px] font-semibold text-ink-secondary">
              {chap.title}
            </div>
          )}
          {chap.items.map((item) => {
            const itemTitle = item.leaf.title || '未命名卡片';
            const isDraggingThis = Boolean(
              dragState?.active && dragState.placementId === item.placement.id
            );
            const isDropTarget = Boolean(
              dragState?.active &&
                dragState.hoverPlacementId === item.placement.id &&
                computeOutlineDropTargetIndex(
                  dragState.fromIndex,
                  dragState.hoverIndex,
                  dragState.position
                ) !== null
            );
            const dropBefore = isDropTarget && dragState?.position === 'before';
            const dropAfter = isDropTarget && dragState?.position === 'after';

            return (
              <div
                key={item.placement.id}
                data-outline-placement-id={item.placement.id}
                data-outline-index={item.index}
                className={`group/out cure-wash relative flex items-center justify-between gap-1 rounded-[var(--radius-xs)] px-1.5 py-1 text-[12.5px] text-ink transition-opacity ${
                  isDraggingThis ? 'opacity-45' : 'opacity-100'
                }`}
                style={{
                  backgroundColor:
                    activePlacementId === item.placement.id ? 'var(--wash-hover)' : undefined
                }}
                onMouseEnter={() => onHoverLeaf(item.leaf.id)}
                onMouseLeave={() => onHoverLeaf(null)}
                onPointerDown={(e) => {
                  if (e.button !== 0 || totalCount <= 1) return;
                  if ((e.target as HTMLElement | null)?.closest('[data-outline-step-btn]')) return;
                  setDragState({
                    placementId: item.placement.id,
                    fromIndex: item.index,
                    startY: e.clientY,
                    active: false,
                    hoverPlacementId: item.placement.id,
                    hoverIndex: item.index,
                    position: 'after'
                  });
                }}
              >
                {dropBefore && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -top-0.5 right-1.5 left-1.5 h-0.5 rounded-full bg-[var(--accent-seal)]"
                  />
                )}
                {dropAfter && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-1.5 -bottom-0.5 left-1.5 h-0.5 rounded-full bg-[var(--accent-seal)]"
                  />
                )}

                <GripVertical
                  size={12}
                  strokeWidth={1.65}
                  aria-hidden="true"
                  className="shrink-0 cursor-grab text-ink-faint opacity-0 transition-opacity group-hover/out:opacity-100 group-focus-within/out:opacity-100"
                />

                <button
                  type="button"
                  data-outline-focus-id={item.placement.id}
                  aria-current={activePlacementId === item.placement.id ? 'true' : undefined}
                  title={`${item.index + 1}. ${itemTitle}（拖拽或按 Alt+上下方向键调序）`}
                  className="min-w-0 flex-1 truncate text-left"
                  onClick={() => {
                    if (dragRef.current?.active) return;
                    onSelectPlacement(item.placement.id);
                  }}
                  onKeyDown={(e) => {
                    if (isReactImeComposing(e)) return;
                    if (e.altKey && e.key === 'ArrowUp' && item.index > 0) {
                      e.preventDefault();
                      pendingFocusPlacementIdRef.current = item.placement.id;
                      onReorderPlacement(deskId, item.placement.id, item.index - 1);
                    } else if (e.altKey && e.key === 'ArrowDown' && item.index < totalCount - 1) {
                      e.preventDefault();
                      pendingFocusPlacementIdRef.current = item.placement.id;
                      onReorderPlacement(deskId, item.placement.id, item.index + 1);
                    }
                  }}
                >
                  <span className="cure-tabular mr-1.5 text-[12px] text-ink-faint tabular-nums">
                    {item.index + 1}.
                  </span>
                  {itemTitle}
                </button>

                <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover/out:opacity-100 group-focus-within/out:opacity-100">
                  <button
                    type="button"
                    data-outline-step-btn="up"
                    disabled={item.index === 0}
                    title="上移此节"
                    aria-label={`上移第 ${item.index + 1} 节：${itemTitle}`}
                    className="rounded p-0.5 text-ink-muted hover:text-ink disabled:opacity-25"
                    onClick={() => onReorderPlacement(deskId, item.placement.id, item.index - 1)}
                  >
                    <ArrowUp size={12} strokeWidth={1.65} />
                  </button>
                  <button
                    type="button"
                    data-outline-step-btn="down"
                    disabled={item.index === totalCount - 1}
                    title="下移此节"
                    aria-label={`下移第 ${item.index + 1} 节：${itemTitle}`}
                    className="rounded p-0.5 text-ink-muted hover:text-ink disabled:opacity-25"
                    onClick={() => onReorderPlacement(deskId, item.placement.id, item.index + 1)}
                  >
                    <ArrowDown size={12} strokeWidth={1.65} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </aside>
  );
}

import { memo, useLayoutEffect, useRef } from 'react';
import { useStore } from 'zustand';
import { routeThread, type Folio, type Placement, type Rect, type Thread } from '@cure/core';
import { activeDragStore, dragMetaStore, inertDragStore } from '../../store/dragStore';
import { effectiveFolioHeight, effectivePlacementHeight } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';

interface ThreadLayerProps {
  threads: Thread[];
  placements: Map<string, Placement>;
  folios: Map<string, Folio>;
  zoom: number;
}

function resolveRect(
  type: 'placement' | 'folio',
  id: string,
  placements: Map<string, Placement>,
  folios: Map<string, Folio>
): Rect | null {
  if (type === 'placement') {
    const p = placements.get(id);
    if (!p) return null;
    // If parent folio is collapsed, anchor gracefully to the collapsed folio header
    if (p.folioId) {
      const f = folios.get(p.folioId);
      if (f?.isCollapsed) {
        return { x: f.x, y: f.y, width: f.width, height: effectiveFolioHeight(f) };
      }
    }
    return { x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) };
  }
  const f = folios.get(id);
  if (!f) return null;
  return { x: f.x, y: f.y, width: f.width, height: effectiveFolioHeight(f) };
}

export const ThreadLayer = memo(function ThreadLayer({
  threads,
  placements,
  folios,
  zoom
}: ThreadLayerProps) {
  const draft = dragMetaStore((s) => s.draftThread);
  const draftFromRect = draft
    ? resolveRect(draft.fromType, draft.fromId, placements, folios)
    : null;
  const draftRouted =
    draft && draftFromRect
      ? routeThread(
          draftFromRect,
          { x: draft.toX - 1, y: draft.toY - 1, width: 2, height: 2 },
          'auto',
          'auto',
          'curve'
        )
      : null;

  return (
    <svg
      className="pointer-events-none absolute top-0 left-0 overflow-visible"
      width={1}
      height={1}
      style={{ zIndex: 92 }}
    >
      {threads.map((t) => (
        <ThreadItem
          key={t.id}
          thread={t}
          placements={placements}
          folios={folios}
          zoom={zoom}
        />
      ))}

      {draftRouted && draft && (
        <g>
          <path
            d={draftRouted.d}
            fill="none"
            stroke={draft.kind === 'spine' ? 'var(--accent-seal)' : 'var(--accent-indigo)'}
            strokeWidth={draft.kind === 'spine' ? 2.4 : 1.8}
            strokeDasharray={draft.kind === 'spine' ? undefined : '6 5'}
            strokeOpacity={0.8}
          />
          {draft.kind === 'spine' && (
            <ArrowHead
              x={draftRouted.end.x}
              y={draftRouted.end.y}
              angle={draftRouted.endAngleDeg}
              color="var(--accent-seal)"
            />
          )}
        </g>
      )}
    </svg>
  );
});

const ThreadItem = memo(function ThreadItem({
  thread,
  placements,
  folios,
  zoom
}: {
  thread: Thread;
  placements: Map<string, Placement>;
  folios: Map<string, Folio>;
  zoom: number;
}) {
  const isSelected = useUiStore((s) => s.selectedThreadId === thread.id);
  const selectThread = useUiStore((s) => s.selectThread);

  const fromMoving = dragMetaStore((s) => s.movingIds.has(thread.fromId));
  const toMoving = dragMetaStore((s) => s.movingIds.has(thread.toId));
  const bothMoving = fromMoving && toMoving;
  const oneMoving = (fromMoving || toMoving) && !bothMoving;

  const gRef = useRef<SVGGElement | null>(null);

  // When BOTH endpoints move together, skip all path recomputation and translate the whole <g>
  useLayoutEffect(() => {
    const el = gRef.current;
    if (!el || !bothMoving) {
      el?.style.removeProperty('translate');
      return;
    }
    const apply = (dx: number, dy: number): void => {
      el.style.translate = `${dx}px ${dy}px`;
    };
    const cur = activeDragStore.getState();
    apply(cur.dx, cur.dy);
    const unsub = activeDragStore.subscribe((st) => apply(st.dx, st.dy));
    return () => {
      unsub();
      el.style.removeProperty('translate');
    };
  }, [bothMoving]);

  // Only subscribe to per-frame delta when EXACTLY ONE endpoint is moving
  const singleDelta = useStore(oneMoving ? activeDragStore : inertDragStore);

  const rawFrom = resolveRect(thread.fromType, thread.fromId, placements, folios);
  const rawTo = resolveRect(thread.toType, thread.toId, placements, folios);
  if (!rawFrom || !rawTo) return null;

  const fromRect =
    fromMoving && oneMoving
      ? { ...rawFrom, x: rawFrom.x + singleDelta.dx, y: rawFrom.y + singleDelta.dy }
      : rawFrom;
  const toRect =
    toMoving && oneMoving
      ? { ...rawTo, x: rawTo.x + singleDelta.dx, y: rawTo.y + singleDelta.dy }
      : rawTo;

  const routed = routeThread(
    fromRect,
    toRect,
    thread.fromSide,
    thread.toSide,
    thread.routeStyle,
    thread.controlPoints
  );

  const isSpine = thread.kind === 'spine';
  const strokeColor = isSelected
    ? 'var(--accent-seal)'
    : isSpine
      ? 'var(--accent-seal)'
      : 'var(--accent-indigo)';
  const hitWidth = Math.max(12, 16 / Math.max(zoom, 0.15));

  return (
    <g ref={gRef}>
      <path
        d={routed.d}
        fill="none"
        stroke="transparent"
        strokeWidth={hitWidth}
        style={{ pointerEvents: 'stroke', cursor: 'pointer' }}
        onPointerDown={(e) => {
          e.stopPropagation();
          selectThread(thread.id);
        }}
      />
      <path
        d={routed.d}
        fill="none"
        stroke={strokeColor}
        strokeWidth={isSelected ? 3 : isSpine ? 2.2 : 1.6}
        strokeDasharray={isSpine ? undefined : '5 5'}
        strokeOpacity={isSelected ? 1 : isSpine ? 0.82 : 0.62}
        strokeLinecap="round"
      />
      {isSpine && (
        <ArrowHead
          x={routed.end.x}
          y={routed.end.y}
          angle={routed.endAngleDeg}
          color={strokeColor}
        />
      )}
      {thread.label && (
        <g transform={`translate(${routed.labelPoint.x}, ${routed.labelPoint.y})`}>
          <rect
            x={-thread.label.length * 6.5 - 8}
            y={-11}
            width={thread.label.length * 13 + 16}
            height={22}
            rx={6}
            fill="var(--surface-paper)"
            stroke="var(--hairline-strong)"
            strokeWidth={1}
          />
          <text
            textAnchor="middle"
            dominantBaseline="central"
            fill="var(--ink-secondary)"
            fontSize={11.5}
            fontFamily="var(--font-ui)"
          >
            {thread.label}
          </text>
        </g>
      )}
    </g>
  );
});

function ArrowHead({ x, y, angle, color }: { x: number; y: number; angle: number; color: string }) {
  return (
    <path
      d="M -9 -4.5 L 0 0 L -9 4.5 Z"
      fill={color}
      transform={`translate(${x}, ${y}) rotate(${angle})`}
    />
  );
}

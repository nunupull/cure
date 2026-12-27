import { memo, useLayoutEffect, useRef } from 'react';
import { useStore } from 'zustand';
import {
  collapsedFolioWidth,
  routeThread,
  type Folio,
  type Placement,
  type Rect,
  type Thread
} from '@cure/core';
import { activeDragStore, dragMetaStore, inertDragStore } from '../../store/dragStore';
import { effectiveFolioHeight, effectivePlacementHeight } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';

interface ThreadLayerProps {
  threads: Thread[];
  placements: Map<string, Placement>;
  folios: Map<string, Folio>;
  zoom: number;
  viewportRect?: Rect | null;
}

interface ResolvedThreadAnchor {
  anchorKey: string;
  rect: Rect;
}

function resolveEndpoint(
  type: 'placement' | 'folio',
  id: string,
  placements: Map<string, Placement>,
  folios: Map<string, Folio>
): ResolvedThreadAnchor | null {
  if (type === 'placement') {
    const p = placements.get(id);
    if (!p) return null;
    // If parent folio is collapsed, anchor gracefully to the collapsed folio header
    if (p.folioId) {
      const f = folios.get(p.folioId);
      if (f?.isCollapsed) {
        return {
          anchorKey: `folio:${f.id}`,
          rect: {
            x: f.x,
            y: f.y,
            width: collapsedFolioWidth(f),
            height: effectiveFolioHeight(f)
          }
        };
      }
    }
    return {
      anchorKey: `placement:${p.id}`,
      rect: { x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) }
    };
  }
  const f = folios.get(id);
  if (!f) return null;
  return {
    anchorKey: `folio:${f.id}`,
    rect: {
      x: f.x,
      y: f.y,
      width: collapsedFolioWidth(f),
      height: effectiveFolioHeight(f)
    }
  };
}

export const ThreadLayer = memo(function ThreadLayer({
  threads,
  placements,
  folios,
  zoom,
  viewportRect
}: ThreadLayerProps) {
  const draft = dragMetaStore((s) => s.draftThread);
  const draftFrom = draft
    ? resolveEndpoint(draft.fromType, draft.fromId, placements, folios)
    : null;
  const draftRouted =
    draft && draftFrom
      ? routeThread(
          draftFrom.rect,
          { x: draft.toX - 1, y: draft.toY - 1, width: 2, height: 2 },
          'auto',
          'auto',
          'curve'
        )
      : null;

  // Quantize hit-stroke width to integer pixels so fine zoom ticks do not invalidate ThreadItem memo
  const hitWidth = Math.round(Math.max(12, 16 / Math.max(zoom, 0.15)));

  return (
    <svg
      className="pointer-events-none absolute top-0 left-0 overflow-visible"
      width={1}
      height={1}
      style={{ zIndex: 92 }}
    >
      {threads.map((t) => {
        const fromAnchor = resolveEndpoint(t.fromType, t.fromId, placements, folios);
        const toAnchor = resolveEndpoint(t.toType, t.toId, placements, folios);
        if (!fromAnchor || !toAnchor || fromAnchor.anchorKey === toAnchor.anchorKey) {
          return null;
        }
        const a = fromAnchor.rect;
        const b = toAnchor.rect;
        if (viewportRect) {
          const minX = Math.min(a.x, b.x);
          const minY = Math.min(a.y, b.y);
          const maxX = Math.max(a.x + a.width, b.x + b.width);
          const maxY = Math.max(a.y + a.height, b.y + b.height);
          if (
            maxX < viewportRect.x ||
            minX > viewportRect.x + viewportRect.width ||
            maxY < viewportRect.y ||
            minY > viewportRect.y + viewportRect.height
          ) {
            return null;
          }
        }
        return (
          <ThreadItem
            key={t.id}
            thread={t}
            fromX={a.x}
            fromY={a.y}
            fromW={a.width}
            fromH={a.height}
            toX={b.x}
            toY={b.y}
            toW={b.width}
            toH={b.height}
            hitWidth={hitWidth}
          />
        );
      })}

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
  fromX,
  fromY,
  fromW,
  fromH,
  toX,
  toY,
  toW,
  toH,
  hitWidth
}: {
  thread: Thread;
  fromX: number;
  fromY: number;
  fromW: number;
  fromH: number;
  toX: number;
  toY: number;
  toW: number;
  toH: number;
  hitWidth: number;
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

  const fromRect: Rect =
    fromMoving && oneMoving
      ? { x: fromX + singleDelta.dx, y: fromY + singleDelta.dy, width: fromW, height: fromH }
      : { x: fromX, y: fromY, width: fromW, height: fromH };
  const toRect: Rect =
    toMoving && oneMoving
      ? { x: toX + singleDelta.dx, y: toY + singleDelta.dy, width: toW, height: toH }
      : { x: toX, y: toY, width: toW, height: toH };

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
        strokeWidth={isSelected ? 2.8 : isSpine ? 2.1 : 1.55}
        strokeDasharray={isSpine ? undefined : '4.5 4.5'}
        strokeOpacity={isSelected ? 1 : isSpine ? 0.88 : 0.68}
        strokeLinecap="round"
      />
      <circle
        cx={routed.start.x}
        cy={routed.start.y}
        r={3}
        fill="var(--surface-paper)"
        stroke={strokeColor}
        strokeWidth={1.7}
        strokeOpacity={isSelected ? 1 : isSpine ? 0.9 : 0.75}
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
            x={-thread.label.length * 6.5 - 9}
            y={-11}
            width={thread.label.length * 13 + 18}
            height={22}
            rx={11}
            fill="var(--surface-elevated)"
            stroke={
              isSpine
                ? 'color-mix(in oklch, var(--accent-seal) 48%, var(--hairline-strong))'
                : 'color-mix(in oklch, var(--accent-indigo) 48%, var(--hairline-strong))'
            }
            strokeWidth={1}
          />
          <text
            textAnchor="middle"
            dominantBaseline="central"
            fill="var(--ink-primary)"
            fontSize={12}
            fontWeight={500}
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
      d="M -9.5 -4.2 L -0.5 0 L -9.5 4.2 L -7.2 0 Z"
      fill={color}
      transform={`translate(${x}, ${y}) rotate(${angle})`}
    />
  );
}

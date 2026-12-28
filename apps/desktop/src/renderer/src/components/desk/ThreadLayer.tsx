import { memo, useLayoutEffect, useRef } from 'react';
import { useStore } from 'zustand';
import {
  collapsedFolioWidth,
  estimateThreadLabelWidth,
  routeThread,
  type Folio,
  type Placement,
  type Rect,
  type Thread
} from '@cure/core';
import { activeDragStore, cameraStore, dragMetaStore, inertDragStore } from '../../store/dragStore';
import {
  effectiveFolioHeight,
  effectivePlacementHeight,
  useVaultStore
} from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';
import { openThreadLabelEditor } from './ThreadLabelPopover';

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
          const pad = t.controlPoints.length > 0 ? 320 : 80;
          const minX = Math.min(a.x, b.x) - pad;
          const minY = Math.min(a.y, b.y) - pad;
          const maxX = Math.max(a.x + a.width, b.x + b.width) + pad;
          const maxY = Math.max(a.y + a.height, b.y + b.height) + pad;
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
  const updateThread = useVaultStore((s) => s.updateThread);

  const fromMoving = dragMetaStore((s) => s.movingIds.has(thread.fromId));
  const toMoving = dragMetaStore((s) => s.movingIds.has(thread.toId));
  const bothMoving = fromMoving && toMoving;
  const oneMoving = (fromMoving || toMoving) && !bothMoving;

  const gRef = useRef<SVGGElement | null>(null);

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
  const pillWidth = thread.label ? estimateThreadLabelWidth(thread.label) : 0;
  const handleYOffset = thread.label ? 18 : 0;

  const startBendDrag = (e: React.PointerEvent<SVGCircleElement>): void => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const basePt = thread.controlPoints[0] ?? routed.labelPoint;

    const onMove = (ev: PointerEvent): void => {
      const zoom = Math.max(0.1, cameraStore.getState().zoom);
      const nextX = Math.round(basePt.x + (ev.clientX - startClientX) / zoom);
      const nextY = Math.round(basePt.y + (ev.clientY - startClientY) / zoom);
      updateThread(thread.id, {
        controlPoints: [{ id: 'cp-mid', x: nextX, y: nextY }]
      });
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('blur', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
  };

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
        onDoubleClick={(e) => {
          e.stopPropagation();
          openThreadLabelEditor(thread.id, e.clientX, e.clientY);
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
        <g
          transform={`translate(${routed.labelPoint.x}, ${routed.labelPoint.y})`}
          style={{ pointerEvents: 'all', cursor: 'pointer' }}
          onPointerDown={(e) => {
            e.stopPropagation();
            selectThread(thread.id);
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            openThreadLabelEditor(thread.id, e.clientX, e.clientY);
          }}
        >
          <rect
            x={-pillWidth / 2}
            y={-11}
            width={pillWidth}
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
      {isSelected && !bothMoving && (
        <circle
          cx={routed.labelPoint.x}
          cy={routed.labelPoint.y + handleYOffset}
          r={5}
          fill="var(--surface-paper)"
          stroke="var(--accent-seal)"
          strokeWidth={1.8}
          style={{ pointerEvents: 'all', cursor: 'grab' }}
          onPointerDown={startBendDrag}
          onDoubleClick={(e) => {
            e.stopPropagation();
            updateThread(thread.id, { controlPoints: [] });
          }}
        >
          <title>拖拽调整连线弯折弧度（双击复位）</title>
        </circle>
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

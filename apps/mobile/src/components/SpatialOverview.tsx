import { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { useGesture } from '@use-gesture/react';
import {
  collapsedFolioWidth, estimateThreadLabelWidth, routeThread,
  type Folio, type Leaf, type Placement, type Thread
} from '@cure/core';
import { Layers, Move, Sparkles } from 'lucide-react';
import { haptic } from '../utils/haptic';

interface SpatialOverviewProps {
  folios: Folio[];
  placements: Placement[];
  threads: Thread[];
  leavesById: Map<string, Leaf>;
  onZoomIntoPlacement: (placementId: string) => void;
  onZoomBackToStream: () => void;
  onAttachAside: (placementId: string, targetPlacementId: string) => Promise<void>;
  onReorderAfter: (placementId: string, afterPlacementId: string, folioId: string | null) => Promise<void>;
  onMoveToFolio: (placementId: string, folioId: string) => Promise<void>;
}

type DropIntent =
  | { kind: 'aside'; targetId: string; label: string }
  | { kind: 'after'; targetId: string; folioId: string | null; label: string }
  | { kind: 'folio'; folioId: string; label: string }
  | null;

export function SpatialOverview({
  folios,
  placements,
  threads,
  leavesById,
  onZoomIntoPlacement,
  onZoomBackToStream,
  onAttachAside,
  onReorderAfter,
  onMoveToFolio
}: SpatialOverviewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  const collapsedFoliosById = useMemo(() => {
    const map = new Map<string, Folio>();
    for (const f of folios) {
      if (f.isCollapsed) map.set(f.id, f);
    }
    return map;
  }, [folios]);

  const memberCountByFolio = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of placements) {
      if (p.folioId) counts.set(p.folioId, (counts.get(p.folioId) ?? 0) + 1);
    }
    return counts;
  }, [placements]);

  const visiblePlacements = useMemo(
    () => placements.filter((p) => !p.folioId || !collapsedFoliosById.has(p.folioId)),
    [placements, collapsedFoliosById]
  );

  const bounds = useMemo(() => {
    const rects = [
      ...folios.map((f) => ({ x: f.x, y: f.y, w: collapsedFolioWidth(f), h: f.isCollapsed ? 68 : f.height })),
      ...visiblePlacements.map((p) => ({ x: p.x, y: p.y, w: p.width, h: p.height > 0 ? p.height : 220 }))
    ];
    if (rects.length === 0) return { minX: 0, minY: 0, width: 1000, height: 700 };
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const r of rects) {
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.w > maxX) maxX = r.x + r.w;
      if (r.y + r.h > maxY) maxY = r.y + r.h;
    }
    return { minX: minX - 48, minY: minY - 48, width: Math.max(480, maxX - minX + 96), height: Math.max(420, maxY - minY + 96) };
  }, [folios, visiblePlacements]);

  const initialScale = useMemo(() => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 390;
    return Math.min(0.62, Math.max(0.24, (vw - 24) / bounds.width));
  }, [bounds.width]);

  const [cam, setCam] = useState(() => ({ x: 12, y: 58, scale: initialScale }));

  // Keep spatial overview centered cleanly whenever bounds/viewport settle
  useEffect(() => {
    const el = containerRef.current;
    const vw = el?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 390);
    const vh = el?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight - 60 : 720);
    const fitScale = Math.min(0.62, Math.max(0.18, Math.min((vw - 24) / bounds.width, (vh - 100) / bounds.height)));
    const cx = Math.round((vw - bounds.width * fitScale) / 2);
    const cy = Math.max(54, Math.round((vh - bounds.height * fitScale) / 2));
    setCam({ x: cx, y: cy, scale: fitScale });
  }, [bounds]);

  // One-finger magnetic card stacking state ("一指叠牌改拓扑")
  const [liftedId, setLiftedId] = useState<string | null>(null);
  const [liftedOffset, setLiftedOffset] = useState({ dx: 0, dy: 0 });
  const [dropIntent, setDropIntent] = useState<DropIntent>(null);
  const holdTimerRef = useRef<number | null>(null);
  const dragOriginRef = useRef<{ clientX: number; clientY: number } | null>(null);

  const placementMap = useMemo(() => new Map(placements.map((p) => [p.id, p])), [placements]);
  const folioMap = useMemo(() => new Map(folios.map((f) => [f.id, f])), [folios]);

  const routedThreads = useMemo(() => {
    const resolveEndpointRect = (
      type: Thread['fromType'],
      id: string
    ): { key: string; rect: { x: number; y: number; width: number; height: number } } | null => {
      if (type === 'folio') {
        const f = folioMap.get(id);
        if (!f) return null;
        return {
          key: `folio:${f.id}`,
          rect: {
            x: f.x - bounds.minX,
            y: f.y - bounds.minY,
            width: collapsedFolioWidth(f),
            height: f.isCollapsed ? 68 : f.height
          }
        };
      }
      const p = placementMap.get(id);
      if (!p) return null;
      if (p.folioId) {
        const cf = collapsedFoliosById.get(p.folioId);
        if (cf) {
          return {
            key: `folio:${cf.id}`,
            rect: {
              x: cf.x - bounds.minX,
              y: cf.y - bounds.minY,
              width: collapsedFolioWidth(cf),
              height: 68
            }
          };
        }
      }
      return {
        key: `place:${p.id}`,
        rect: {
          x: p.x - bounds.minX,
          y: p.y - bounds.minY,
          width: p.width,
          height: p.height > 0 ? p.height : 220
        }
      };
    };

    return threads
      .map((t) => {
        const a = resolveEndpointRect(t.fromType, t.fromId);
        const b = resolveEndpointRect(t.toType, t.toId);
        if (!a || !b || a.key === b.key) return null;
        const worldControlPoints = (t.controlPoints ?? []).map((cp) => ({
          ...cp,
          x: cp.x - bounds.minX,
          y: cp.y - bounds.minY
        }));
        return {
          thread: t,
          routed: routeThread(a.rect, b.rect, t.fromSide, t.toSide, t.routeStyle, worldControlPoints)
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
  }, [threads, placementMap, folioMap, collapsedFoliosById, bounds]);

  // Pan & pinch on the spatial canvas; pinching out past 1.35× smoothly zooms back to Continuous Stream
  const bindCanvas = useGesture(
    {
      onDrag: ({ delta: [dx, dy], pinching }) => {
        if (pinching || liftedId) return;
        setCam((c) => ({ ...c, x: c.x + dx, y: c.y + dy }));
      },
      onPinch: ({ offset: [s], last }) => {
        const nextScale = Math.max(0.2, Math.min(1.5, initialScale * s));
        setCam((c) => ({ ...c, scale: nextScale }));
        if (last && s > 1.45) {
          haptic(12);
          onZoomBackToStream();
        }
      }
    },
    {
      drag: { filterTaps: true },
      pinch: { scaleBounds: { min: 0.5, max: 2.2 }, rubberband: true }
    }
  );

  const evaluateDropIntent = (draggedId: string, worldX: number, worldY: number): DropIntent => {
    for (const p of visiblePlacements) {
      if (p.id === draggedId) continue;
      const h = p.height > 0 ? p.height : 220;
      if (worldX >= p.x - 16 && worldX <= p.x + p.width + 36 && worldY >= p.y - 16 && worldY <= p.y + h + 16) {
        const title = leavesById.get(p.leafId)?.title || '目标卡片';
        if (worldX >= p.x + p.width * 0.58) {
          return { kind: 'aside', targetId: p.id, label: `吸附为「${title.slice(0, 10)}」的旁注` };
        }
        return {
          kind: 'after',
          targetId: p.id,
          folioId: p.folioId,
          label: `排到「${title.slice(0, 10)}」之后`
        };
      }
    }
    for (const f of folios) {
      const fw = collapsedFolioWidth(f);
      const fh = f.isCollapsed ? 68 : f.height;
      if (worldX >= f.x && worldX <= f.x + fw && worldY >= f.y && worldY <= f.y + fh) {
        return { kind: 'folio', folioId: f.id, label: `归入分组「${f.title}」` };
      }
    }
    return null;
  };

  const handleCardPointerDown = (e: React.PointerEvent, p: Placement): void => {
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    dragOriginRef.current = { clientX: startX, clientY: startY };
    let isLifted = false;
    let latestIntent: DropIntent = null;

    holdTimerRef.current = window.setTimeout(() => {
      isLifted = true;
      haptic(15);
      setLiftedId(p.id);
      setLiftedOffset({ dx: 0, dy: 0 });
    }, 280);

    const onMove = (ev: PointerEvent): void => {
      const dxScreen = ev.clientX - startX;
      const dyScreen = ev.clientY - startY;
      if (!isLifted) {
        if (Math.hypot(dxScreen, dyScreen) > 10 && holdTimerRef.current !== null) {
          window.clearTimeout(holdTimerRef.current);
          holdTimerRef.current = null;
        }
        return;
      }
      const dxW = dxScreen / cam.scale;
      const dyW = dyScreen / cam.scale;
      setLiftedOffset({ dx: dxW, dy: dyW });
      const centerX = p.x + p.width / 2 + dxW;
      const centerY = p.y + (p.height > 0 ? p.height : 220) / 2 + dyW;
      latestIntent = evaluateDropIntent(p.id, centerX, centerY);
      setDropIntent(latestIntent);
    };

    const cleanup = (): void => {
      if (holdTimerRef.current !== null) {
        window.clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    const onUp = (): void => {
      cleanup();
      if (!isLifted) {
        onZoomIntoPlacement(p.id);
        return;
      }
      const finalIntent = latestIntent;
      setLiftedId(null);
      setLiftedOffset({ dx: 0, dy: 0 });
      setDropIntent(null);
      if (!finalIntent) return;
      haptic(12);
      if (finalIntent.kind === 'aside') {
        void onAttachAside(p.id, finalIntent.targetId);
      } else if (finalIntent.kind === 'after') {
        void onReorderAfter(p.id, finalIntent.targetId, finalIntent.folioId);
      } else if (finalIntent.kind === 'folio') {
        void onMoveToFolio(p.id, finalIntent.folioId);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  return (
    <motion.div
      initial={{ opacity: 0, scale: 1.04 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 1.04 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      className="relative h-full w-full overflow-hidden select-none"
    >
      <div
        ref={containerRef}
        {...bindCanvas()}
        style={{ touchAction: 'none' }}
        className="relative h-full w-full overflow-hidden"
      >
      {/* Subtle floating magnetic stacking feedback pill */}
      <div className="pointer-events-none absolute top-3 right-0 left-0 z-20 flex justify-center px-4">
        <div className="cure-elevated inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-medium text-ink-secondary">
          {dropIntent ? (
            <>
              <Sparkles size={13} style={{ color: 'var(--accent-seal)' }} />
              <span className="text-ink">{dropIntent.label}</span>
            </>
          ) : liftedId ? (
            <>
              <Move size={13} style={{ color: 'var(--accent-seal)' }} />
              <span>拖到卡片右侧吸成旁注 · 拖到卡片上重排顺序</span>
            </>
          ) : (
            <>
              <Layers size={13} style={{ color: 'var(--accent-seal)' }} />
              <span>轻点推近读写 · 长按叠牌改旁注与顺序</span>
            </>
          )}
        </div>
      </div>

      {/* Transformed Miniature World */}
      <div
        className="absolute top-0 left-0 origin-top-left"
        style={{
          width: bounds.width,
          height: bounds.height,
          transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.scale})`
        }}
      >
        {/* Folios */}
        {folios.map((f) => {
          const isDropFolio = dropIntent?.kind === 'folio' && dropIntent.folioId === f.id;
          const fw = collapsedFolioWidth(f);
          const fh = f.isCollapsed ? 68 : f.height;
          const memberCount = memberCountByFolio.get(f.id) ?? 0;
          return (
            <div
              key={f.id}
              data-tint={f.tint}
              className="absolute rounded-[22px]"
              style={{
                left: f.x - bounds.minX,
                top: f.y - bounds.minY,
                width: fw,
                height: fh,
                backgroundColor: 'var(--folio-bg)',
                boxShadow: isDropFolio
                  ? '0 0 0 4px var(--accent-seal)'
                  : 'inset 0 0 0 2px color-mix(in oklch, var(--folio-border) 58%, transparent)'
              }}
            >
              <div className="flex items-center justify-between gap-2 px-5 pt-3">
                <span className="truncate text-[20px] font-semibold text-ink/90">{f.title}</span>
                {f.isCollapsed && (
                  <span className="cure-tabular shrink-0 rounded-full bg-paper/85 px-2.5 py-0.5 text-[14px] font-semibold text-ink-secondary">
                    {memberCount} 张已折叠
                  </span>
                )}
              </div>
            </div>
          );
        })}

        {/* Silky SVG Threads */}
        <svg
          className="pointer-events-none absolute inset-0 overflow-visible"
          width={bounds.width}
          height={bounds.height}
        >
          {routedThreads.map(({ thread, routed }) => {
            const isSpine = thread.kind === 'spine';
            const color = isSpine ? 'var(--accent-seal)' : 'var(--accent-indigo)';
            return (
              <g key={thread.id}>
                <path
                  d={routed.d}
                  fill="none"
                  stroke={color}
                  strokeWidth={isSpine ? 4 : 3}
                  strokeDasharray={isSpine ? undefined : '10 9'}
                  strokeOpacity={0.85}
                  strokeLinecap="round"
                />
                {isSpine && (
                  <path
                    d="M -14 -7 L 0 0 L -14 7 L -10 0 Z"
                    fill={color}
                    transform={`translate(${routed.end.x}, ${routed.end.y}) rotate(${routed.endAngleDeg})`}
                  />
                )}
                {thread.label.trim() && thread.label.trim() !== '旁注' && (() => {
                  const lbl = thread.label.trim();
                  const pillW = estimateThreadLabelWidth(lbl) + 12;
                  return (
                    <g transform={`translate(${routed.labelPoint.x}, ${routed.labelPoint.y})`}>
                      <rect
                        x={-pillW / 2}
                        y={-13}
                        width={pillW}
                        height={26}
                        rx={13}
                        fill="var(--surface-paper)"
                        stroke={color}
                        strokeWidth={2}
                      />
                      <text
                        x={0}
                        y={5}
                        textAnchor="middle"
                        fontSize={13}
                        fontWeight={600}
                        fill="var(--ink-primary)"
                      >
                        {lbl}
                      </text>
                    </g>
                  );
                })()}
              </g>
            );
          })}
        </svg>

        {/* Cards */}
        {visiblePlacements.map((p) => {
          const leaf = leavesById.get(p.leafId);
          if (!leaf) return null;
          const isLifted = liftedId === p.id;
          const isAsideDrop = dropIntent?.kind === 'aside' && dropIntent.targetId === p.id;
          const isAfterDrop = dropIntent?.kind === 'after' && dropIntent.targetId === p.id;
          const h = p.height > 0 ? p.height : 220;

          return (
            <div
              key={p.id}
              data-tint={p.tint}
              onPointerDown={(e) => handleCardPointerDown(e, p)}
              className="cure-paper-card absolute overflow-hidden rounded-[18px] p-5"
              style={{
                left: p.x - bounds.minX + (isLifted ? liftedOffset.dx : 0),
                top: p.y - bounds.minY + (isLifted ? liftedOffset.dy : 0),
                width: p.width,
                height: h,
                zIndex: isLifted ? 500 : 20,
                transform: isLifted ? 'scale(1.06)' : undefined,
                boxShadow: isLifted
                  ? '0 0 0 4px var(--accent-seal), 0 24px 60px rgba(0,0,0,0.45)'
                  : isAsideDrop
                    ? '0 0 0 4px var(--accent-indigo)'
                    : isAfterDrop
                      ? '0 0 0 4px var(--accent-seal)'
                      : undefined
              }}
            >
              {isAsideDrop && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0 right-0 bottom-0 w-2/5 bg-[var(--accent-indigo-soft)]"
                />
              )}
              {p.flowRole === 'aside' && (
                <div
                  aria-hidden="true"
                  className="absolute top-4 bottom-4 left-0 w-1.5 rounded-r-full bg-[var(--accent-seal)]"
                />
              )}
              <div className="line-clamp-2 text-[20px] leading-snug font-semibold text-ink">
                {leaf.title || '未命名卡片'}
              </div>
              <div className="mt-2 line-clamp-4 text-[15px] leading-relaxed text-ink-muted">
                {leaf.plainText}
              </div>
            </div>
          );
        })}
      </div>
      </div>
    </motion.div>
  );
}

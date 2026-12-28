import { useMemo } from 'react';
import type { Folio, Placement, Thread } from '@cure/core';

export function MiniConstellation({
  folios,
  placements,
  threads
}: {
  folios: Folio[];
  placements: Placement[];
  threads: Thread[];
}) {
  const { viewBox, normFolios, normPlaces, normLines } = useMemo(() => {
    const rects = [
      ...folios.map((f) => ({ x: f.x, y: f.y, w: f.width, h: f.height })),
      ...placements.map((p) => ({ x: p.x, y: p.y, w: p.width, h: p.height > 0 ? p.height : 200 }))
    ];
    if (rects.length === 0) {
      return { viewBox: '0 0 260 72', normFolios: [], normPlaces: [], normLines: [] };
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const r of rects) {
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.w > maxX) maxX = r.x + r.w;
      if (r.y + r.h > maxY) maxY = r.y + r.h;
    }
    const pad = 40;
    const w = Math.max(240, maxX - minX + pad * 2);
    const h = Math.max(120, maxY - minY + pad * 2);
    const ox = minX - pad;
    const oy = minY - pad;
    const placeMap = new Map(placements.map((p) => [p.id, p]));
    const lines = threads
      .map((t) => {
        const a = placeMap.get(t.fromId);
        const b = placeMap.get(t.toId);
        if (!a || !b) return null;
        return {
          id: t.id,
          kind: t.kind,
          x1: a.x - ox + a.width / 2,
          y1: a.y - oy + (a.height > 0 ? a.height : 200) / 2,
          x2: b.x - ox + b.width / 2,
          y2: b.y - oy + (b.height > 0 ? b.height : 200) / 2
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    return {
      viewBox: `0 0 ${w} ${h}`,
      normFolios: folios.map((f) => ({ id: f.id, x: f.x - ox, y: f.y - oy, w: f.width, h: f.height })),
      normPlaces: placements.map((p) => ({
        id: p.id,
        x: p.x - ox,
        y: p.y - oy,
        w: p.width,
        h: p.height > 0 ? p.height : 200,
        role: p.flowRole
      })),
      normLines: lines
    };
  }, [folios, placements, threads]);

  return (
    <svg
      viewBox={viewBox}
      preserveAspectRatio="xMidYMid meet"
      className="cure-spatial-dot-grid h-[66px] w-full rounded-[8px] p-1.5 ring-1 ring-[var(--hairline)]"
      aria-hidden="true"
    >
      {normFolios.map((f) => (
        <rect
          key={f.id}
          x={f.x}
          y={f.y}
          width={f.w}
          height={f.h}
          rx={24}
          fill="var(--wash-subtle)"
          stroke="var(--hairline-strong)"
          strokeWidth={1.25}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {normLines.map((l) => (
        <line
          key={l.id}
          x1={l.x1}
          y1={l.y1}
          x2={l.x2}
          y2={l.y2}
          stroke={l.kind === 'spine' ? 'var(--accent-seal)' : 'var(--accent-indigo)'}
          strokeWidth={l.kind === 'spine' ? 1.65 : 1.35}
          strokeDasharray={l.kind === 'spine' ? undefined : '4 3'}
          strokeOpacity={0.82}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {normPlaces.map((p) => (
        <rect
          key={p.id}
          x={p.x}
          y={p.y}
          width={p.w}
          height={p.h}
          rx={18}
          fill={p.role === 'aside' ? 'var(--accent-seal)' : 'var(--surface-paper)'}
          fillOpacity={p.role === 'aside' ? 0.36 : 0.95}
          stroke="var(--hairline-strong)"
          strokeWidth={1}
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}

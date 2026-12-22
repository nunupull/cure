import { memo } from 'react';
import { getStroke } from 'perfect-freehand';
import type { InkPoint, InkStroke } from '@cure/core';
export { INK_COLORS, INK_SIZES } from './inkPalette';

export function getSvgPathFromStroke(stroke: number[][]): string {
  if (stroke.length === 0) return '';
  const d = stroke.reduce<Array<string | number>>(
    (acc, [x0, y0], i, arr) => {
      const [x1, y1] = arr[(i + 1) % arr.length]!;
      acc.push(x0!, y0!, (x0! + x1!) / 2, (y0! + y1!) / 2);
      return acc;
    },
    ['M', stroke[0]![0]!, stroke[0]![1]!, 'Q']
  );
  d.push('Z');
  return d.join(' ');
}

export function renderInkPath(points: readonly InkPoint[], size: number): string {
  if (points.length === 0) return '';
  const outline = getStroke(points.map((p) => [p[0], p[1], p[2]]), {
    size,
    thinning: 0.55,
    smoothing: 0.55,
    streamline: 0.55,
    simulatePressure: points.every((p) => p[2] === 0.5)
  });
  return getSvgPathFromStroke(outline);
}

export const InkLayer = memo(function InkLayer({
  strokes,
  draftPoints,
  draftColor,
  draftSize,
  eraserActive,
  onEraseStroke
}: {
  strokes: readonly InkStroke[];
  draftPoints: readonly InkPoint[] | null;
  draftColor: string;
  draftSize: number;
  eraserActive: boolean;
  onEraseStroke: (id: string) => void;
}) {
  if (strokes.length === 0 && (!draftPoints || draftPoints.length === 0)) return null;

  return (
    <svg
      className="pointer-events-none absolute top-0 left-0 overflow-visible"
      width={1}
      height={1}
      style={{ zIndex: 9500 }}
      aria-label="手绘图层"
    >
      {strokes.map((s) => {
        const d = renderInkPath(s.points, s.size);
        if (!d) return null;
        return (
          <path
            key={s.id}
            d={d}
            fill={s.color}
            fillOpacity={s.opacity}
            style={{ pointerEvents: eraserActive ? 'auto' : 'none', cursor: eraserActive ? 'pointer' : 'default' }}
            onPointerDown={(e) => {
              if (!eraserActive) return;
              e.stopPropagation();
              onEraseStroke(s.id);
            }}
            onPointerEnter={(e) => {
              if (eraserActive && e.buttons === 1) {
                onEraseStroke(s.id);
              }
            }}
          />
        );
      })}
      {draftPoints && draftPoints.length > 0 && (
        <path d={renderInkPath(draftPoints, draftSize)} fill={draftColor} fillOpacity={0.88} />
      )}
    </svg>
  );
});

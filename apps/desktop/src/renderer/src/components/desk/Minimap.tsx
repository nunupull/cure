import { useRef } from 'react';
import { collapsedFolioWidth, unionRects, type Folio, type Placement, type Rect } from '@cure/core';
import { cameraStore, setCameraImmediate } from '../../store/dragStore';
import { effectiveFolioHeight, effectivePlacementHeight } from '../../store/vaultStore';

const WIDTH = 184;
const HEIGHT = 116;
const PAD = 10;

interface Projection {
  scale: number;
  originX: number;
  originY: number;
}

function computeProjection(rects: Rect[], vp: Rect): Projection {
  const bounds = unionRects([...rects, vp]) ?? vp;
  const scale = Math.min(
    (WIDTH - PAD * 2) / Math.max(bounds.width, 1),
    (HEIGHT - PAD * 2) / Math.max(bounds.height, 1)
  );
  const originX = bounds.x - (WIDTH / scale - bounds.width) / 2;
  const originY = bounds.y - (HEIGHT / scale - bounds.height) / 2;
  return { scale, originX, originY };
}

export function Minimap({
  placements,
  folios,
  containerSize,
  onCommitCamera
}: {
  placements: Placement[];
  folios: Folio[];
  containerSize: { width: number; height: number };
  onCommitCamera: () => void;
}) {
  const cam = cameraStore();
  const frozenProjRef = useRef<Projection | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const vp: Rect = {
    x: -cam.x / cam.zoom,
    y: -cam.y / cam.zoom,
    width: containerSize.width / cam.zoom,
    height: containerSize.height / cam.zoom
  };

  const pRects = placements.map((p) => ({
    x: p.x,
    y: p.y,
    width: p.width,
    height: effectivePlacementHeight(p)
  }));
  const fRects = folios.map((f) => ({
    x: f.x,
    y: f.y,
    width: collapsedFolioWidth(f),
    height: effectiveFolioHeight(f)
  }));

  // Freeze projection while dragging so approaching edges never causes cursor drift
  const proj = frozenProjRef.current ?? computeProjection([...pRects, ...fRects], vp);

  const panToClient = (clientX: number, clientY: number, p: Projection): void => {
    const svg = svgRef.current;
    if (!svg) return;
    const r = svg.getBoundingClientRect();
    const worldX = p.originX + (clientX - r.left) / p.scale;
    const worldY = p.originY + (clientY - r.top) / p.scale;
    const cur = cameraStore.getState();
    setCameraImmediate({
      zoom: cur.zoom,
      x: containerSize.width / 2 - worldX * cur.zoom,
      y: containerSize.height / 2 - worldY * cur.zoom
    });
  };

  return (
    <div
      className="cure-elevated cure-focus-fade cure-no-print absolute right-3.5 bottom-12 overflow-hidden rounded-[var(--radius-md)]"
      style={{ width: WIDTH, height: HEIGHT, zIndex: 'var(--z-rail)' }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <svg
        ref={svgRef}
        width={WIDTH}
        height={HEIGHT}
        className="block cursor-crosshair"
        onPointerDown={(e) => {
          e.stopPropagation();
          e.currentTarget.setPointerCapture(e.pointerId);
          frozenProjRef.current = proj;
          panToClient(e.clientX, e.clientY, proj);
        }}
        onPointerMove={(e) => {
          if (!frozenProjRef.current) return;
          panToClient(e.clientX, e.clientY, frozenProjRef.current);
        }}
        onPointerUp={(e) => {
          if (!frozenProjRef.current) return;
          e.currentTarget.releasePointerCapture(e.pointerId);
          frozenProjRef.current = null;
          onCommitCamera();
        }}
      >
        {fRects.map((r, i) => (
          <rect
            key={`f-${i}`}
            x={(r.x - proj.originX) * proj.scale}
            y={(r.y - proj.originY) * proj.scale}
            width={Math.max(2, r.width * proj.scale)}
            height={Math.max(2, r.height * proj.scale)}
            rx={2}
            fill="var(--ink-muted)"
            fillOpacity={0.14}
          />
        ))}
        {pRects.map((r, i) => (
          <rect
            key={`p-${i}`}
            x={(r.x - proj.originX) * proj.scale}
            y={(r.y - proj.originY) * proj.scale}
            width={Math.max(2, r.width * proj.scale)}
            height={Math.max(2, r.height * proj.scale)}
            rx={1.5}
            fill={placements[i]?.flowRole === 'aside' ? 'var(--accent-seal)' : 'var(--ink-secondary)'}
            fillOpacity={0.58}
          />
        ))}
        <rect
          x={(vp.x - proj.originX) * proj.scale}
          y={(vp.y - proj.originY) * proj.scale}
          width={Math.max(4, vp.width * proj.scale)}
          height={Math.max(4, vp.height * proj.scale)}
          rx={2}
          fill="var(--accent-seal)"
          fillOpacity={0.08}
          stroke="var(--accent-seal)"
          strokeWidth={1.2}
        />
      </svg>
    </div>
  );
}

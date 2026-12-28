import { memo, useLayoutEffect, useMemo, useRef } from 'react';
import {
  collapsedFolioWidth,
  unionRects,
  type Folio,
  type Placement,
  type Rect,
  type Viewport
} from '@cure/core';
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

function viewportRectFromCamera(
  cam: Viewport,
  containerSize: { width: number; height: number }
): Rect {
  const z = Math.max(0.01, cam.zoom);
  return {
    x: -cam.x / z,
    y: -cam.y / z,
    width: Math.max(1, containerSize.width) / z,
    height: Math.max(1, containerSize.height) / z
  };
}

function computeProjectionFromBounds(worldBounds: Rect | null, vp: Rect): Projection {
  const bounds = worldBounds ? (unionRects([worldBounds, vp]) ?? vp) : vp;
  const scale = Math.min(
    (WIDTH - PAD * 2) / Math.max(bounds.width, 1),
    (HEIGHT - PAD * 2) / Math.max(bounds.height, 1)
  );
  const originX = bounds.x - (WIDTH / scale - bounds.width) / 2;
  const originY = bounds.y - (HEIGHT / scale - bounds.height) / 2;
  return { scale, originX, originY };
}

/**
 * Zero-VDOM-re-render Minimap (`v0.9.0`).
 *
 * Static folio & card `<rect>` nodes memoize on `[placements, folios, containerSize]`, while
 * `120 Hz` wheel/drag pan & zoom updates ONLY `<g ref={worldGroupRef}>` and `<rect ref={vpRectRef}>`
 * directly via `cameraStore.subscribe(...)`.
 */
export const Minimap = memo(function Minimap({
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
  const svgRef = useRef<SVGSVGElement | null>(null);
  const worldGroupRef = useRef<SVGGElement | null>(null);
  const vpRectRef = useRef<SVGRectElement | null>(null);
  const frozenProjRef = useRef<Projection | null>(null);
  const latestProjRef = useRef<Projection | null>(null);

  const staticScene = useMemo(() => {
    const pRects = placements.map((p) => ({
      x: p.x,
      y: p.y,
      width: p.width,
      height: effectivePlacementHeight(p),
      isAside: p.flowRole === 'aside'
    }));
    const fRects = folios.map((f) => ({
      x: f.x,
      y: f.y,
      width: collapsedFolioWidth(f),
      height: effectiveFolioHeight(f)
    }));
    const worldBounds = unionRects([...fRects, ...pRects]);
    const initialVp = viewportRectFromCamera(cameraStore.getState(), containerSize);
    const baseProj = computeProjectionFromBounds(worldBounds, initialVp);
    return { pRects, fRects, worldBounds, baseProj };
  }, [placements, folios, containerSize]);

  useLayoutEffect(() => {
    const { worldBounds, baseProj } = staticScene;

    const syncCamera = (cam: Viewport): void => {
      const vp = viewportRectFromCamera(cam, containerSize);
      const proj = frozenProjRef.current ?? computeProjectionFromBounds(worldBounds, vp);
      latestProjRef.current = proj;

      const worldGroup = worldGroupRef.current;
      if (worldGroup) {
        const relScale = proj.scale / Math.max(1e-9, baseProj.scale);
        const relTx = (baseProj.originX - proj.originX) * proj.scale;
        const relTy = (baseProj.originY - proj.originY) * proj.scale;
        if (Math.abs(relScale - 1) < 1e-6 && Math.abs(relTx) < 0.05 && Math.abs(relTy) < 0.05) {
          worldGroup.removeAttribute('transform');
        } else {
          worldGroup.setAttribute(
            'transform',
            `matrix(${relScale} 0 0 ${relScale} ${relTx} ${relTy})`
          );
        }
      }

      const vpEl = vpRectRef.current;
      if (vpEl) {
        vpEl.setAttribute('x', String((vp.x - proj.originX) * proj.scale));
        vpEl.setAttribute('y', String((vp.y - proj.originY) * proj.scale));
        vpEl.setAttribute('width', String(Math.max(4, vp.width * proj.scale)));
        vpEl.setAttribute('height', String(Math.max(4, vp.height * proj.scale)));
      }
    };

    syncCamera(cameraStore.getState());
    return cameraStore.subscribe(syncCamera);
  }, [staticScene, containerSize]);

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

  const { fRects, pRects, baseProj } = staticScene;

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
          const activeProj = latestProjRef.current ?? baseProj;
          frozenProjRef.current = activeProj;
          panToClient(e.clientX, e.clientY, activeProj);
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
        <g ref={worldGroupRef}>
          {fRects.map((r, i) => (
            <rect
              key={`f-${i}`}
              x={(r.x - baseProj.originX) * baseProj.scale}
              y={(r.y - baseProj.originY) * baseProj.scale}
              width={Math.max(2, r.width * baseProj.scale)}
              height={Math.max(2, r.height * baseProj.scale)}
              rx={2}
              fill="var(--ink-muted)"
              fillOpacity={0.14}
            />
          ))}
          {pRects.map((r, i) => (
            <rect
              key={`p-${i}`}
              x={(r.x - baseProj.originX) * baseProj.scale}
              y={(r.y - baseProj.originY) * baseProj.scale}
              width={Math.max(2, r.width * baseProj.scale)}
              height={Math.max(2, r.height * baseProj.scale)}
              rx={1.5}
              fill={r.isAside ? 'var(--accent-seal)' : 'var(--ink-secondary)'}
              fillOpacity={0.58}
            />
          ))}
        </g>
        <rect
          ref={vpRectRef}
          x={0}
          y={0}
          width={4}
          height={4}
          rx={2}
          fill="var(--accent-seal)"
          fillOpacity={0.08}
          stroke="var(--accent-seal)"
          strokeWidth={1.2}
        />
      </svg>
    </div>
  );
});

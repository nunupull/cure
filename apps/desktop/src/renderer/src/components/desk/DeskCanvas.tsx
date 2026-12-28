import { Suspense, lazy, useCallback, useMemo, useRef } from 'react';
import { Layers, Maximize, Minus, Plus, Upload } from 'lucide-react';
import type { Folio, InkStroke, Placement, Thread } from '@cure/core';
import { cameraStore, dragMetaStore } from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import { effectivePlacementHeight, useVaultStore } from '../../store/vaultStore';
import { PlacementCard } from './PlacementCard';
import { FolioGroup } from './FolioGroup';
import { ThreadLayer } from './ThreadLayer';
import { DeskToolbar } from './DeskToolbar';
import { SelectionBar } from './SelectionBar';
import { Minimap } from './Minimap';
import { MacroCanvasLayer } from './MacroCanvasLayer';
import { DeskBreadcrumbBar } from './DeskBreadcrumbBar';
import { DeskContextMenu } from './DeskContextMenu';
import { InkFloatingBar } from './InkFloatingBar';
import { ThreadLabelPopover } from './ThreadLabelPopover';
import { updateCanvasPointerWorld } from './deskClipboard';
import { useDeskCameraAndCulling } from './useDeskCameraAndCulling';
import { useDeskMediaDrop } from './useDeskMediaDrop';
import { useDeskPointerInteractions } from './useDeskPointerInteractions';

const InkLayer = lazy(() => import('./InkLayer').then((m) => ({ default: m.InkLayer })));

export function DeskCanvas({ deskId }: { deskId: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const patternRef = useRef<SVGPatternElement | null>(null);

  const placementIdSet = useVaultStore((s) => s.placementIdsByDesk.get(deskId));
  const folioIdSet = useVaultStore((s) => s.folioIdsByDesk.get(deskId));
  const threadIdSet = useVaultStore((s) => s.threadIdsByDesk.get(deskId));
  const inkIdSet = useVaultStore((s) => s.inkStrokeIdsByDesk.get(deskId));
  const allPlacements = useVaultStore((s) => s.placements);
  const allFolios = useVaultStore((s) => s.folios);
  const allThreads = useVaultStore((s) => s.threads);
  const allInkStrokes = useVaultStore((s) => s.inkStrokes);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const removeInkStroke = useVaultStore((s) => s.removeInkStroke);

  const tool = useUiStore((s) => s.tool);
  const inkColor = useUiStore((s) => s.inkColor);
  const inkSize = useUiStore((s) => s.inkSize);
  const showDotGrid = useUiStore((s) => s.showDotGrid);
  const showMinimap = useUiStore((s) => s.showMinimap);
  const requestFitView = useUiStore((s) => s.requestFitView);
  const guides = dragMetaStore((s) => s.guides);

  const inkStrokes = useMemo(() => {
    const out: InkStroke[] = [];
    for (const id of inkIdSet ?? []) {
      const k = allInkStrokes.get(id);
      if (k) out.push(k);
    }
    return out;
  }, [inkIdSet, allInkStrokes]);

  const folios = useMemo(() => {
    const out: Folio[] = [];
    for (const id of folioIdSet ?? []) {
      const f = allFolios.get(id);
      if (f) out.push(f);
    }
    return out;
  }, [folioIdSet, allFolios]);

  const collapsedFolioIds = useMemo(() => {
    const s = new Set<string>();
    for (const f of folios) if (f.isCollapsed) s.add(f.id);
    return s;
  }, [folios]);

  const placements = useMemo(() => {
    const out: Placement[] = [];
    for (const id of placementIdSet ?? []) {
      const p = allPlacements.get(id);
      if (p) out.push(p);
    }
    return out;
  }, [placementIdSet, allPlacements]);

  const visiblePlacements = useMemo(
    () => placements.filter((p) => !p.folioId || !collapsedFolioIds.has(p.folioId)),
    [placements, collapsedFolioIds]
  );

  const childCountByFolio = useMemo(() => {
    const m = new Map<string, number>();
    for (const p of placements) if (p.folioId) m.set(p.folioId, (m.get(p.folioId) ?? 0) + 1);
    return m;
  }, [placements]);

  const folioAutoBounds = useMemo(() => {
    const m = new Map<string, { minWidth: number; minHeight: number }>();
    for (const p of visiblePlacements) {
      if (!p.folioId) continue;
      const f = allFolios.get(p.folioId);
      if (!f || f.isCollapsed) continue;
      const reqW = p.x + p.width - f.x + 28;
      const reqH = p.y + effectivePlacementHeight(p) - f.y + 28;
      const cur = m.get(p.folioId);
      if (!cur) m.set(p.folioId, { minWidth: reqW, minHeight: reqH });
      else {
        if (reqW > cur.minWidth) cur.minWidth = reqW;
        if (reqH > cur.minHeight) cur.minHeight = reqH;
      }
    }
    return m;
  }, [visiblePlacements, allFolios]);

  const threads = useMemo(() => {
    const out: Thread[] = [];
    for (const id of threadIdSet ?? []) {
      const t = allThreads.get(id);
      if (t) out.push(t);
    }
    return out;
  }, [threadIdSet, allThreads]);

  const resetMenuRef = useRef<(() => void) | null>(null);
  const handleResetOverlayState = useCallback(() => resetMenuRef.current?.(), []);

  const {
    containerSize,
    zoomUi,
    hydratedIds,
    dotGrid,
    isLargeZoom,
    isMacroActive,
    mountedPlacements,
    mountedFolios,
    cullViewportRect,
    screenToWorld,
    commitCamera,
    animateCameraTo,
    scheduleHydration,
    handleMacroDoubleClick,
    stepZoom
  } = useDeskCameraAndCulling({
    deskId,
    containerRef,
    worldRef,
    patternRef,
    placements,
    visiblePlacements,
    folios,
    collapsedFolioIds,
    allPlacements,
    allFolios,
    onResetOverlayState: handleResetOverlayState
  });

  const {
    marquee,
    draftInk,
    contextMenu,
    setContextMenu,
    isPanning,
    altCloneGhosts,
    createFolioAdoptingLooseCards,
    handleCanvasPointerDown,
    handleThreadClick,
    handleStartDragPlacement,
    handleStartDragFolio,
    handleStartResizePlacement,
    handleStartResizeFolio
  } = useDeskPointerInteractions({
    deskId,
    containerRef,
    collapsedFolioIds,
    screenToWorld,
    commitCamera,
    scheduleHydration
  });
  resetMenuRef.current = () => setContextMenu(null);

  const {
    dragOverlayKind,
    getViewportCenterWorld,
    importFilesToDesk,
    insertUrlToDesk,
    handleDragOverFiles,
    handleDragLeaveFiles,
    handleDropFiles
  } = useDeskMediaDrop(deskId, containerRef, screenToWorld);

  const patternId = `cure-dots-${deskId}`;
  const cursorClass = isPanning
    ? 'cursor-grabbing'
    : tool === 'grab' || tool === 'select'
      ? 'cursor-grab active:cursor-grabbing'
      : 'cursor-crosshair';

  return (
    <div
      ref={containerRef}
      data-cure-desk-canvas={deskId}
      className={`cure-canvas-surface relative h-full w-full overflow-hidden select-none ${cursorClass}`}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      onPointerMove={(e) => {
        if (!containerRef.current) return;
        const w = screenToWorld(e.clientX, e.clientY);
        updateCanvasPointerWorld(deskId, w.x, w.y);
      }}
      onPointerDown={handleCanvasPointerDown}
      onDragOver={handleDragOverFiles}
      onDragLeave={handleDragLeaveFiles}
      onDrop={(e) => void handleDropFiles(e)}
      onContextMenu={(e) => e.preventDefault()}
      onDoubleClick={(e) => {
        const target = e.target as HTMLElement | null;
        if (target !== containerRef.current && !target?.hasAttribute('data-folio-id')) return;
        const w = screenToWorld(e.clientX, e.clientY);
        if (isMacroActive && handleMacroDoubleClick(w)) return;
        createLeafOnDesk(deskId, { x: w.x - 150, y: w.y - 36, focus: true });
      }}
    >
      {dragOverlayKind && (
        <div
          className="pointer-events-none absolute inset-3 flex items-center justify-center rounded-[var(--radius-lg)] border-2 border-dashed border-[var(--accent-seal)] bg-[var(--surface-overlay)]"
          style={{ zIndex: 'var(--z-popover)' }}
        >
          <div className="flex items-center gap-2 rounded-full bg-paper px-5 py-2.5 text-[13.5px] font-medium text-ink shadow-md">
            {dragOverlayKind === 'leaf' ? (
              <>
                <Layers size={16} className="text-[var(--accent-indigo)]" />
                松开即可将卡片放入当前白板（同一卡片跨白板实时同步）
              </>
            ) : (
              <>
                <Upload size={16} className="text-[var(--accent-seal)]" />
                松开即可变成白板卡片（支持任意文件与链接）
              </>
            )}
          </div>
        </div>
      )}

      {showDotGrid && (
        <svg className="pointer-events-none absolute inset-0 h-full w-full opacity-55" aria-hidden="true">
          <defs>
            <pattern
              ref={patternRef}
              id={patternId}
              width={dotGrid.screenSpacing}
              height={dotGrid.screenSpacing}
              patternUnits="userSpaceOnUse"
              patternTransform={`translate(${cameraStore.getState().x}, ${cameraStore.getState().y})`}
            >
              <circle cx={0.5} cy={0.5} r={dotGrid.primaryRadius} fill="var(--grid-dot)" />
              {dotGrid.secondaryOpacity > 0.02 && (
                <>
                  <circle cx={dotGrid.screenSpacing / 2 + 0.5} cy={0.5} r={dotGrid.secondaryRadius} fill="var(--grid-dot)" fillOpacity={dotGrid.secondaryOpacity} />
                  <circle cx={0.5} cy={dotGrid.screenSpacing / 2 + 0.5} r={dotGrid.secondaryRadius} fill="var(--grid-dot)" fillOpacity={dotGrid.secondaryOpacity} />
                  <circle cx={dotGrid.screenSpacing / 2 + 0.5} cy={dotGrid.screenSpacing / 2 + 0.5} r={dotGrid.secondaryRadius} fill="var(--grid-dot)" fillOpacity={dotGrid.secondaryOpacity} />
                </>
              )}
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill={`url(#${patternId})`} />
        </svg>
      )}

      {isMacroActive && (
        <MacroCanvasLayer
          deskId={deskId}
          containerSize={containerSize}
          placements={visiblePlacements}
          folios={folios}
          threads={threads}
          collapsedFolioIds={collapsedFolioIds}
          allPlacements={allPlacements}
          allFolios={allFolios}
        />
      )}

      <div
        ref={worldRef}
        className="pointer-events-auto absolute top-0 left-0 origin-top-left"
        style={{
          transform: `translate(${cameraStore.getState().x}px, ${cameraStore.getState().y}px) scale(${cameraStore.getState().zoom})`
        }}
      >
        {!isMacroActive && (
          <div
            style={{
              pointerEvents:
                tool === 'ink' || tool === 'eraser' || tool === 'grab' || isPanning ? 'none' : undefined
            }}
          >
            {mountedFolios.map((f) => {
              const autoB = folioAutoBounds.get(f.id);
              return (
                <FolioGroup
                  key={f.id}
                  folio={f}
                  childCount={childCountByFolio.get(f.id) ?? 0}
                  minWidth={autoB?.minWidth}
                  minHeight={autoB?.minHeight}
                  zoom={zoomUi < 0.6 ? Math.round(zoomUi * 20) / 20 : 1}
                  onStartDrag={handleStartDragFolio}
                  onStartResize={handleStartResizeFolio}
                />
              );
            })}

            <ThreadLayer
              threads={threads}
              placements={allPlacements}
              folios={allFolios}
              zoom={Math.round(zoomUi * 10) / 10}
              viewportRect={cullViewportRect}
            />

            {mountedPlacements.map((p) => (
              <PlacementCard
                key={p.id}
                placement={p}
                isHydrated={hydratedIds.has(p.id) || placements.length <= 24}
                isLargeZoom={isLargeZoom}
                onStartDrag={handleStartDragPlacement}
                onStartResize={handleStartResizePlacement}
                onThreadClick={handleThreadClick}
              />
            ))}
          </div>
        )}

        {(inkStrokes.length > 0 || tool === 'ink' || tool === 'eraser') && (
          <Suspense fallback={null}>
            <InkLayer
              strokes={inkStrokes}
              draftPoints={draftInk}
              draftColor={inkColor}
              draftSize={inkSize}
              eraserActive={tool === 'eraser'}
              onEraseStroke={removeInkStroke}
            />
          </Suspense>
        )}

        {guides.length > 0 && (
          <svg
            className="pointer-events-none absolute top-0 left-0 overflow-visible"
            width={1}
            height={1}
            style={{ zIndex: 20000 }}
          >
            {guides.map((g, idx) =>
              g.axis === 'x' ? (
                <line key={idx} x1={g.position} y1={g.start} x2={g.position} y2={g.end} stroke="var(--accent-seal)" strokeWidth={1 / zoomUi} strokeDasharray={g.kind === 'align' ? `${4 / zoomUi} ${3 / zoomUi}` : undefined} />
              ) : (
                <line key={idx} x1={g.start} y1={g.position} x2={g.end} y2={g.position} stroke="var(--accent-seal)" strokeWidth={1 / zoomUi} strokeDasharray={g.kind === 'align' ? `${4 / zoomUi} ${3 / zoomUi}` : undefined} />
              )
            )}
          </svg>
        )}

        {altCloneGhosts.map((g) => (
          <div
            key={g.id}
            className="pointer-events-none absolute flex items-start rounded-[12px] p-3"
            style={{
              left: g.x,
              top: g.y,
              width: g.width,
              height: g.height,
              zIndex: 20002,
              backgroundColor: 'var(--accent-indigo-soft)',
              border: `${1.5 / zoomUi}px dashed var(--accent-indigo)`
            }}
          >
            <span className="truncate rounded bg-paper/90 px-2 py-0.5 text-[12px] font-medium text-[var(--accent-indigo)]">
              同源引用 · {g.title}
            </span>
          </div>
        ))}

        {marquee && (
          <div
            className="pointer-events-none absolute rounded-[2px]"
            style={{
              left: marquee.x,
              top: marquee.y,
              width: marquee.width,
              height: marquee.height,
              zIndex: 20001,
              backgroundColor: 'var(--accent-indigo-soft)',
              border: `${1 / zoomUi}px solid var(--accent-indigo)`
            }}
          />
        )}
      </div>

      {placements.length === 0 && folios.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center text-ink-muted">
          <p className="text-[15px] font-medium text-ink-secondary">白板还是空的</p>
          <p className="mt-1 text-[13px]">双击空白处、按 N 新建卡片，或直接拖入任意文件 / 粘贴截图与链接</p>
        </div>
      )}

      <DeskBreadcrumbBar deskId={deskId} />

      <DeskToolbar
        deskId={deskId}
        onImportFiles={(files) => void importFilesToDesk(files, getViewportCenterWorld())}
        onInsertUrl={(url) => insertUrlToDesk(url, getViewportCenterWorld())}
        getInsertCenterWorld={getViewportCenterWorld}
      />
      <InkFloatingBar deskId={deskId} strokeCount={inkStrokes.length} />
      <SelectionBar deskId={deskId} />
      <ThreadLabelPopover />
      <DeskContextMenu
        deskId={deskId}
        target={contextMenu}
        onClose={() => setContextMenu(null)}
        onCreateLeaf={(wx, wy) => createLeafOnDesk(deskId, { x: wx - 150, y: wy - 40, focus: true })}
        onCreateFolio={(wx, wy) =>
          createFolioAdoptingLooseCards({ x: wx - 240, y: wy - 140, width: 520, height: 320 })
        }
      />

      {showMinimap && (
        <Minimap
          placements={visiblePlacements}
          folios={folios}
          containerSize={containerSize}
          onCommitCamera={commitCamera}
        />
      )}

      <div
        className="cure-elevated cure-focus-fade cure-no-print cure-tabular absolute right-3.5 bottom-3 flex items-center gap-0.5 rounded-[var(--radius-sm)] px-1 py-0.5 text-[12px] text-ink-secondary opacity-80 transition-opacity hover:opacity-100"
        style={{ zIndex: 'var(--z-rail)' }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          title="全局居中 (Shift+1)"
          aria-label="全局居中"
          className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)]"
          onClick={requestFitView}
        >
          <Maximize size={12} />
        </button>
        <div className="mx-0.5 h-3.5 w-px bg-[var(--hairline-strong)]" />
        <button type="button" title="缩小" className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)]" onClick={() => stepZoom(-0.1)}>
          <Minus size={12.5} />
        </button>
        <button
          type="button"
          title="重置为 100%"
          className="cure-wash min-w-[42px] rounded-[var(--radius-xs)] px-1 py-0.5 text-center"
          onClick={() => animateCameraTo({ ...cameraStore.getState(), zoom: 1 }, 200)}
        >
          {Math.round(zoomUi * 100)}%
        </button>
        <button type="button" title="放大" className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)]" onClick={() => stepZoom(0.1)}>
          <Plus size={12.5} />
        </button>
      </div>
    </div>
  );
}

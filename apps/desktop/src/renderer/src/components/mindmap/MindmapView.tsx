import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  Compass,
  FileText,
  Folder,
  GitBranchPlus,
  Layers,
  Link2,
  Maximize,
  Minus,
  Plus,
  Trash2
} from 'lucide-react';
import {
  estimateThreadLabelWidth,
  extractSubDeskTargetId,
  projectDeskToMindmap,
  type Folio,
  type MindmapLayoutNode,
  type Placement,
  type Thread
} from '@cure/core';
import { useVaultStore } from '../../store/vaultStore';
import { useUiStore } from '../../store/uiStore';
import { openSubDeskFromPortal } from '../desk/subDeskActions';
import { openThreadLabelEditor, ThreadLabelPopover } from '../desk/ThreadLabelPopover';
import { MindmapProsePanel } from './MindmapProsePanel';
import { useMindmapInteractions } from './useMindmapInteractions';

export function MindmapView({ deskId }: { deskId: string }) {
  const desk = useVaultStore((s) => s.desks.get(deskId));
  const leaves = useVaultStore((s) => s.leaves);
  const placementIds = useVaultStore((s) => s.placementIdsByDesk.get(deskId));
  const folioIds = useVaultStore((s) => s.folioIdsByDesk.get(deskId));
  const threadIds = useVaultStore((s) => s.threadIdsByDesk.get(deskId));
  const allPlacements = useVaultStore((s) => s.placements);
  const allFolios = useVaultStore((s) => s.folios);
  const allThreads = useVaultStore((s) => s.threads);

  const setViewMode = useUiStore((s) => s.setViewMode);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);
  const inspectorLeafId = useUiStore((s) => s.inspectorLeafId);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [cam, setCam] = useState({ x: 80, y: 360, zoom: 1 });
  const [selectedId, setSelectedId] = useState<string>(`desk:${deskId}`);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const panRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  const { folios, placements, threads } = useMemo(() => {
    const pList: Placement[] = [];
    for (const id of placementIds ?? []) {
      const p = allPlacements.get(id);
      if (p) pList.push(p);
    }
    const fList: Folio[] = [];
    for (const id of folioIds ?? []) {
      const f = allFolios.get(id);
      if (f) fList.push(f);
    }
    const tList: Thread[] = [];
    for (const id of threadIds ?? []) {
      const t = allThreads.get(id);
      if (t) tList.push(t);
    }
    return { folios: fList, placements: pList, threads: tList };
  }, [placementIds, folioIds, threadIds, allPlacements, allFolios, allThreads]);

  const projection = useMemo(() => {
    if (!desk) return null;
    return projectDeskToMindmap({
      desk,
      folios,
      placements,
      threads,
      leavesById: leaves,
      collapsedIds
    });
  }, [desk, folios, placements, threads, leaves, collapsedIds]);

  const nodeMap = useMemo(() => {
    const m = new Map<string, MindmapLayoutNode>();
    for (const n of projection?.nodes ?? []) m.set(n.id, n);
    return m;
  }, [projection]);

  const parentMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of projection?.edges ?? []) m.set(e.targetId, e.sourceId);
    return m;
  }, [projection]);

  const childCountMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of projection?.edges ?? []) m.set(e.sourceId, (m.get(e.sourceId) ?? 0) + 1);
    return m;
  }, [projection]);

  const fitView = useCallback(() => {
    const el = containerRef.current;
    if (!el || !projection) return;
    const rect = el.getBoundingClientRect();
    const { minX, minY, maxX, maxY } = projection.bounds;
    const bw = Math.max(200, maxX - minX);
    const bh = Math.max(120, maxY - minY);
    const pad = 80;
    const zoom = Math.max(
      0.25,
      Math.min(1.15, Math.min((rect.width - pad * 2) / bw, (rect.height - pad * 2) / bh))
    );
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    setCam({
      zoom,
      x: Math.round(rect.width / 2 - cx * zoom),
      y: Math.round(rect.height / 2 - cy * zoom)
    });
  }, [projection]);

  const selectedNode = nodeMap.get(selectedId) ?? nodeMap.get(`desk:${deskId}`) ?? null;
  const selectedPortalTargetDeskId =
    selectedNode?.kind === 'placement' && selectedNode.leafId
      ? extractSubDeskTargetId(leaves.get(selectedNode.leafId))
      : null;

  const {
    editingId,
    setEditingId,
    editDraft,
    setEditDraft,
    proseLeafId,
    setProseLeafId,
    dragState,
    toggleCollapse,
    beginEdit,
    commitEdit,
    addChildOf,
    addSiblingOf,
    deleteNode,
    openInspectorInSitu,
    handleNodePointerDown
  } = useMindmapInteractions({
    deskId,
    folios,
    placements,
    threads,
    nodeMap,
    parentMap,
    selectedNode,
    setSelectedId,
    setCollapsedIds,
    fitView
  });

  useEffect(() => {
    setSelectedId(`desk:${deskId}`);
    setEditingId(null);
    setProseLeafId(null);
    const id = requestAnimationFrame(fitView);
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deskId]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      if ((e.target as HTMLElement | null)?.closest('[data-mm-ui]')) return;
      e.preventDefault();
      const middleHeld = (e.buttons & 4) !== 0;
      if (e.ctrlKey || e.metaKey || middleHeld) {
        const rect = el.getBoundingClientRect();
        const factor = Math.exp(-e.deltaY * 0.002);
        setCam((c) => {
          const nextZoom = Math.max(0.2, Math.min(2, c.zoom * factor));
          const mx = e.clientX - rect.left;
          const my = e.clientY - rect.top;
          const ratio = 1 - nextZoom / c.zoom;
          return { zoom: nextZoom, x: c.x + (mx - c.x) * ratio, y: c.y + (my - c.y) * ratio };
        });
      } else {
        setCam((c) => ({ ...c, x: c.x - e.deltaX, y: c.y - e.deltaY }));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [deskId]);

  if (!desk || !projection) return null;

  return (
    <div
      ref={containerRef}
      className="relative h-full w-full overflow-hidden bg-canvas select-none"
      onPointerDown={(e) => {
        if (e.button !== 0 && e.button !== 1) return;
        if ((e.target as HTMLElement).closest('[data-mm-node], [data-mm-ui]')) return;
        panRef.current = { startX: e.clientX, startY: e.clientY, origX: cam.x, origY: cam.y };
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const p = panRef.current;
        if (!p) return;
        setCam((c) => ({ ...c, x: p.origX + (e.clientX - p.startX), y: p.origY + (e.clientY - p.startY) }));
      }}
      onPointerUp={() => { panRef.current = null; }}
      onPointerCancel={() => { panRef.current = null; }}
    >
      <div
        className="absolute top-0 left-0 origin-top-left"
        style={{ transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.zoom})` }}
      >
        <svg className="pointer-events-none absolute top-0 left-0 overflow-visible" width={1} height={1}>
          {projection.edges.map((edge) => {
            const pillW = edge.label ? estimateThreadLabelWidth(edge.label) : 0;
            return (
              <g key={edge.id}>
                <path
                  d={edge.d}
                  fill="none"
                  stroke={edge.isAside ? 'var(--accent-seal)' : 'var(--hairline-strong)'}
                  strokeWidth={edge.isAside ? 1.5 : 1.8}
                  strokeDasharray={edge.isAside ? '5 4' : undefined}
                  strokeLinecap="round"
                  style={edge.threadId ? { pointerEvents: 'stroke', cursor: 'pointer' } : undefined}
                  onDoubleClick={(e) => {
                    if (!edge.threadId) return;
                    e.stopPropagation();
                    openThreadLabelEditor(edge.threadId, e.clientX, e.clientY);
                  }}
                />
                {edge.label && (
                  <g
                    transform={`translate(${edge.midX}, ${edge.midY})`}
                    style={edge.threadId ? { pointerEvents: 'all', cursor: 'pointer' } : undefined}
                    onDoubleClick={(e) => {
                      if (!edge.threadId) return;
                      e.stopPropagation();
                      openThreadLabelEditor(edge.threadId, e.clientX, e.clientY);
                    }}
                  >
                    <rect x={-pillW / 2} y={-10} width={pillW} height={20} rx={10} fill="var(--surface-elevated)" stroke="var(--hairline-strong)" strokeWidth={1} />
                    <text textAnchor="middle" dominantBaseline="central" fill="var(--ink-primary)" fontSize={12} fontWeight={500} fontFamily="var(--font-ui)">{edge.label}</text>
                  </g>
                )}
              </g>
            );
          })}
        </svg>

        {projection.nodes.map((node) => {
          const isSelected = selectedNode?.id === node.id;
          const isEditing = editingId === node.id;
          const isDraggingSelf = dragState?.dragNodeId === node.id;
          const isDropHover = dragState?.hoverTargetId === node.id;
          const hasKids = (childCountMap.get(node.id) ?? 0) > 0 || node.hiddenChildCount > 0;
          return (
            <div
              key={node.id}
              data-mm-node="true"
              data-mm-node-id={node.id}
              data-tint={node.tint}
              onPointerDown={(e) => handleNodePointerDown(e, node)}
              onDoubleClick={(e) => {
                e.stopPropagation();
                beginEdit(node);
              }}
              className={`absolute flex items-center gap-1.5 rounded-[var(--radius-sm)] px-3 transition-shadow ${
                node.kind !== 'desk' ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
              }`}
              style={{
                left: node.x,
                top: node.y,
                width: node.width,
                minHeight: node.height,
                opacity: isDraggingSelf ? 0.45 : 1,
                backgroundColor:
                  node.kind === 'desk'
                    ? 'var(--ink-primary)'
                    : node.kind === 'folio'
                      ? 'var(--surface-elevated)'
                      : 'var(--leaf-bg)',
                color: node.kind === 'desk' ? 'var(--surface-paper)' : 'var(--ink-primary)',
                borderLeft:
                  node.flowRole === 'aside'
                    ? '3px solid var(--accent-seal)'
                    : node.kind === 'folio'
                      ? '3px solid var(--accent-indigo)'
                      : undefined,
                boxShadow: isDropHover
                  ? dragState.hoverValid
                    ? '0 0 0 2px var(--accent-indigo), 0 0 0 6px var(--accent-indigo-soft)'
                    : '0 0 0 2px var(--sem-danger)'
                  : isSelected
                    ? '0 0 0 2px var(--accent-seal), 0 0 0 5px var(--accent-seal-ring)'
                    : node.kind === 'desk'
                      ? 'var(--shadow-float)'
                      : 'var(--shadow-leaf)'
              }}
            >
              {node.kind === 'folio' && (
                <Folder size={13.5} className="shrink-0 text-ink-muted" strokeWidth={1.65} />
              )}
              {isEditing ? (
                <input
                  autoFocus
                  value={editDraft}
                  onChange={(e) => setEditDraft(e.target.value)}
                  onBlur={commitEdit}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitEdit();
                    if (e.key === 'Escape') setEditingId(null);
                  }}
                  className="w-full border-none bg-transparent text-[13px] font-medium focus-visible:shadow-none focus-visible:outline-none"
                  style={{ color: 'inherit' }}
                />
              ) : (
                <span
                  className={`line-clamp-3 flex-1 leading-snug ${
                    node.kind === 'desk'
                      ? 'text-[14.5px] font-semibold'
                      : node.kind === 'folio'
                        ? 'text-[13px] font-semibold'
                        : 'text-[12.5px]'
                  }`}
                >
                  {node.label}
                </span>
              )}

              {hasKids && node.kind !== 'desk' && (
                <button
                  type="button"
                  aria-label={node.collapsed ? '展开分支' : '折叠分支'}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleCollapse(node.id);
                  }}
                  className="cure-tabular absolute top-1/2 -right-3 flex h-5 min-w-5 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--hairline-strong)] bg-paper px-1 text-[12px] font-medium text-ink-secondary shadow-xs"
                >
                  {node.collapsed ? node.hiddenChildCount : <ChevronRight size={11} strokeWidth={1.65} />}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {dragState && (
        <div
          className="pointer-events-none fixed rounded-[var(--radius-sm)] border px-2.5 py-1 text-[12px] font-medium shadow-lg"
          style={{
            left: dragState.clientX + 12,
            top: dragState.clientY + 12,
            zIndex: 'var(--z-popover)',
            backgroundColor: 'var(--surface-paper)',
            borderColor: dragState.hoverTargetId
              ? dragState.hoverValid
                ? 'var(--accent-indigo)'
                : 'var(--sem-danger)'
              : 'var(--hairline-strong)',
            color: 'var(--ink-primary)'
          }}
        >
          移动：{dragState.label}
        </div>
      )}

      <div
        data-mm-ui="true"
        className="cure-elevated cure-no-print absolute top-3.5 left-3.5 flex items-center gap-1 rounded-[12px] p-1 text-[12px] text-ink-secondary"
        style={{ zIndex: 'var(--z-rail)' }}
      >
        <span className="px-2 text-[12px] font-semibold text-ink">脑图</span>
        <div className="h-3.5 w-px bg-[var(--hairline-strong)]" />
        <button
          type="button"
          disabled={!selectedNode}
          title="添加子节点 (Tab)"
          onClick={() => selectedNode && addChildOf(selectedNode)}
          className="cure-wash inline-flex items-center gap-1 rounded-[8px] px-2 py-1 disabled:opacity-40"
        >
          <GitBranchPlus size={13} strokeWidth={1.65} />
          <span>子节点</span>
        </button>
        <button
          type="button"
          disabled={!selectedNode || selectedNode.kind === 'desk'}
          title="添加同级节点 (Enter)"
          onClick={() => selectedNode && addSiblingOf(selectedNode)}
          className="cure-wash inline-flex items-center gap-1 rounded-[8px] px-2 py-1 disabled:opacity-40"
        >
          <Plus size={13} strokeWidth={1.65} />
          <span>同级</span>
        </button>
        {selectedNode?.kind === 'placement' && (
          <>
            {selectedPortalTargetDeskId && (
              <button
                type="button"
                title="进入该子白板"
                onClick={() => {
                  if (openSubDeskFromPortal(deskId, selectedPortalTargetDeskId)) {
                    setViewMode('desk');
                  }
                }}
                className="cure-wash inline-flex items-center gap-1 rounded-[8px] px-2 py-1 text-[var(--accent-indigo)]"
              >
                <Layers size={13} strokeWidth={1.65} />
                <span>进入子白板</span>
              </button>
            )}
            {selectedNode.leafId && !selectedPortalTargetDeskId && (
              <>
                <button
                  type="button"
                  title="在脑图侧边直接编辑卡片正文 (Ctrl+Enter)"
                  onClick={() =>
                    setProseLeafId((cur) =>
                      cur === selectedNode.leafId ? null : selectedNode.leafId!
                    )
                  }
                  className="cure-wash inline-flex items-center gap-1 rounded-[8px] px-2 py-1"
                  style={{
                    backgroundColor:
                      proseLeafId === selectedNode.leafId ? 'var(--wash-hover)' : undefined,
                    color: proseLeafId === selectedNode.leafId ? 'var(--accent-seal)' : undefined
                  }}
                >
                  <FileText size={13} strokeWidth={1.65} />
                  <span>编辑正文</span>
                </button>
                <button
                  type="button"
                  title="在脑图侧栏打开双向链接与卡片详情"
                  onClick={() => openInspectorInSitu(selectedNode.leafId!)}
                  className="cure-wash inline-flex items-center gap-1 rounded-[8px] px-2 py-1"
                  style={{
                    backgroundColor:
                      inspectorLeafId === selectedNode.leafId ? 'var(--wash-hover)' : undefined,
                    color:
                      inspectorLeafId === selectedNode.leafId ? 'var(--accent-indigo)' : undefined
                  }}
                >
                  <Link2 size={13} strokeWidth={1.65} />
                  <span>双链详情</span>
                </button>
              </>
            )}
            <button
              type="button"
              title="回到白板定位此卡片"
              onClick={() => {
                setViewMode('desk');
                selectSinglePlacement(selectedNode.entityId);
                requestScrollToPlacement(selectedNode.entityId);
              }}
              className="cure-wash inline-flex items-center gap-1 rounded-[8px] px-2 py-1"
            >
              <Compass size={13} strokeWidth={1.65} />
              <span>定位白板</span>
            </button>
          </>
        )}
        {selectedNode && selectedNode.kind !== 'desk' && (
          <button
            type="button"
            title="移除选中节点 (Delete)"
            aria-label="移除选中节点"
            onClick={() => deleteNode(selectedNode)}
            className="cure-wash rounded-[8px] p-1 text-ink-muted hover:text-[var(--sem-danger)]"
          >
            <Trash2 size={13} strokeWidth={1.65} />
          </button>
        )}
      </div>

      {proseLeafId && <MindmapProsePanel leafId={proseLeafId} onClose={() => setProseLeafId(null)} />}
      <ThreadLabelPopover />

      <div
        data-mm-ui="true"
        className="cure-elevated cure-no-print cure-tabular absolute right-3.5 bottom-3 flex items-center gap-0.5 rounded-[8px] p-[3px] text-[12px] text-ink-secondary"
        style={{ zIndex: 'var(--z-rail)' }}
      >
        <button type="button" aria-label="全局居中" title="全局居中 (Shift+1)" onClick={fitView} className="cure-wash flex h-6 w-6 items-center justify-center rounded-[5px]"><Maximize size={12} strokeWidth={1.65} /></button>
        <button type="button" aria-label="缩小" onClick={() => setCam((c) => ({ ...c, zoom: Math.max(0.2, c.zoom - 0.1) }))} className="cure-wash flex h-6 w-6 items-center justify-center rounded-[5px]"><Minus size={12} strokeWidth={1.65} /></button>
        <button type="button" onClick={() => setCam((c) => ({ ...c, zoom: 1 }))} className="cure-wash min-w-[40px] rounded-[5px] px-1 py-0.5 text-center">{Math.round(cam.zoom * 100)}%</button>
        <button type="button" aria-label="放大" onClick={() => setCam((c) => ({ ...c, zoom: Math.min(2, c.zoom + 0.1) }))} className="cure-wash flex h-6 w-6 items-center justify-center rounded-[5px]"><Plus size={12} strokeWidth={1.65} /></button>
      </div>
    </div>
  );
}

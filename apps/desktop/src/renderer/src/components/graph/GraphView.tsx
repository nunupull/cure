import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Columns2, Download, GripVertical, Maximize, Minus, Plus, Search } from 'lucide-react';
import { toast } from 'sonner';
import {
  buildKnowledgeGraphProjection,
  computeSmartPlacementPosition,
  type KnowledgeGraphEdgeKind,
  type KnowledgeGraphNode,
  type Placement
} from '@cure/core';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';
import { DeskCanvas } from '../desk/DeskCanvas';
import { ensureAllNonBenchDesksLoaded, getActiveDeskViewportAnchor } from '../desk/subDeskActions';
import { CURE_DRAG_LEAF_MIME } from '../desk/useDeskMediaDrop';
import {
  ALL_EDGE_KINDS,
  EDGE_KIND_FILTERS,
  exportKnowledgeGraphVisual,
  pickDirectionalGraphNeighbor
} from './graphExportClient';
import { useGraphCanvasRenderer } from './useGraphCanvasRenderer';

export function GraphView({ deskId }: { deskId: string }) {
  const leaves = useVaultStore((s) => s.leaves);
  const desks = useVaultStore((s) => s.desks);
  const placements = useVaultStore((s) => s.placements);
  const placementIdsByDesk = useVaultStore((s) => s.placementIdsByDesk);
  const threads = useVaultStore((s) => s.threads);
  const sources = useVaultStore((s) => s.sources);
  const ensureAllLeavesLoaded = useVaultStore((s) => s.ensureAllLeavesLoaded);
  const jumpToLeafLocation = useVaultStore((s) => s.jumpToLeafLocation);
  const placeExistingLeafOnDesk = useVaultStore((s) => s.placeExistingLeafOnDesk);

  const theme = useUiStore((s) => s.theme);
  const paperStock = useUiStore((s) => s.paperStock);
  const openDesk = useUiStore((s) => s.openDesk);
  const setViewMode = useUiStore((s) => s.setViewMode);
  const openSource = useUiStore((s) => s.openSource);
  const inspectorLeafId = useUiStore((s) => s.inspectorLeafId);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);

  const [scope, setScope] = useState<'global' | 'local'>('global');
  const [showLeaves, setShowLeaves] = useState(true);
  const [showSources, setShowSources] = useState(true);
  const [showTags, setShowTags] = useState(true);
  const [onlyOrphans, setOnlyOrphans] = useState(false);
  const [enabledEdgeKinds, setEnabledEdgeKinds] = useState<ReadonlySet<KnowledgeGraphEdgeKind>>(
    () => new Set(ALL_EDGE_KINDS)
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [splitDesk, setSplitDesk] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [cam, setCam] = useState({ x: 480, y: 340, zoom: 1 });

  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const panRef = useRef<{ startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(null);

  useEffect(() => {
    void ensureAllLeavesLoaded();
    void ensureAllNonBenchDesksLoaded();
  }, [ensureAllLeavesLoaded]);

  const focusNodeId = selectedNodeId ?? (inspectorLeafId ? `leaf:${inspectorLeafId}` : null);

  const graph = useMemo(
    () =>
      buildKnowledgeGraphProjection({
        leaves: leaves.values(),
        desks: desks.values(),
        placements: placements.values(),
        threads: threads.values(),
        sources: sources.values(),
        options: {
          scope,
          focusNodeId,
          activeDeskId: deskId,
          maxHops: 2,
          showLeaves,
          showSources,
          showTags,
          onlyOrphans,
          enabledEdgeKinds,
          searchQuery
        }
      }),
    [leaves, desks, placements, threads, sources, scope, focusNodeId, deskId, showLeaves, showSources, showTags, onlyOrphans, enabledEdgeKinds, searchQuery]
  );

  const nodeById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph.nodes]);

  const fitGraph = useCallback(() => {
    const el = hostRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const bw = Math.max(240, graph.bounds.maxX - graph.bounds.minX);
    const bh = Math.max(180, graph.bounds.maxY - graph.bounds.minY);
    const pad = 72;
    const zoom = Math.max(0.25, Math.min(1.4, Math.min((rect.width - pad * 2) / bw, (rect.height - pad * 2) / bh)));
    const cx = (graph.bounds.minX + graph.bounds.maxX) / 2;
    const cy = (graph.bounds.minY + graph.bounds.maxY) / 2;
    setCam({ zoom, x: Math.round(rect.width / 2 - cx * zoom), y: Math.round(rect.height / 2 - cy * zoom) });
  }, [graph.bounds]);

  useEffect(() => {
    const id = requestAnimationFrame(fitGraph);
    return () => cancelAnimationFrame(id);
  }, [fitGraph, scope, splitDesk]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      if ((e.target as HTMLElement | null)?.closest('[data-graph-ui]')) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const factor = Math.exp(-e.deltaY * 0.0018);
      setCam((c) => {
        const nextZoom = Math.max(0.18, Math.min(2.8, c.zoom * factor));
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const ratio = 1 - nextZoom / c.zoom;
        return { zoom: nextZoom, x: c.x + (mx - c.x) * ratio, y: c.y + (my - c.y) * ratio };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const hitTestNode = useCallback(
    (clientX: number, clientY: number): KnowledgeGraphNode | null => {
      const el = hostRef.current;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const wx = (clientX - rect.left - cam.x) / cam.zoom;
      const wy = (clientY - rect.top - cam.y) / cam.zoom;
      let best: KnowledgeGraphNode | null = null;
      let bestDist = Infinity;
      for (const n of graph.nodes) {
        const d = Math.hypot(wx - n.x, wy - n.y);
        if (d <= n.radius + 7 / Math.max(0.4, cam.zoom) && d < bestDist) {
          bestDist = d;
          best = n;
        }
      }
      return best;
    },
    [cam, graph.nodes]
  );

  useGraphCanvasRenderer({ hostRef, canvasRef, graph, nodeById, cam, selectedNodeId, hoveredNodeId, theme, paperStock });

  const activateNodeJump = (node: KnowledgeGraphNode): void => {
    if (node.kind === 'leaf') {
      setInspectorLeafId(node.entityId);
      void jumpToLeafLocation(node.entityId);
    } else if (node.kind === 'source') openSource(node.entityId);
    else if (node.kind === 'desk') { openDesk(node.entityId); setViewMode('desk'); }
    else if (node.kind === 'tag') { setSelectedNodeId(node.id); setScope('local'); }
  };

  const ensureNodeVisibleInViewport = (node: KnowledgeGraphNode): void => {
    const el = hostRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 72;
    setCam((c) => {
      const sx = c.x + node.x * c.zoom;
      const sy = c.y + node.y * c.zoom;
      if (sx >= margin && sx <= rect.width - margin && sy >= margin && sy <= rect.height - margin) {
        return c;
      }
      return {
        ...c,
        x: Math.round(rect.width / 2 - node.x * c.zoom),
        y: Math.round(rect.height / 2 - node.y * c.zoom)
      };
    });
  };

  const toggleEdgeKind = (kind: KnowledgeGraphEdgeKind): void => {
    setEnabledEdgeKinds((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  const activeNode = (selectedNodeId ? nodeById.get(selectedNodeId) : null) ?? (hoveredNodeId ? nodeById.get(hoveredNodeId) : null) ?? null;
  const activeDeskTitle = desks.get(deskId)?.title || '知识图谱';
  const isDarkTheme =
    theme === 'dark' ||
    (theme === 'system' && typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);

  const placeActiveNodeOnDesk = (leafEntityId: string, label: string): void => {
    const existing: Placement[] = [];
    for (const pid of placementIdsByDesk.get(deskId) ?? []) {
      const p = placements.get(pid);
      if (p) existing.push(p);
    }
    const anchor = getActiveDeskViewportAnchor(deskId);
    const pos = computeSmartPlacementPosition({ existingPlacements: existing, anchorX: anchor.x, anchorY: anchor.y });
    const placed = placeExistingLeafOnDesk(deskId, leafEntityId, pos.x, pos.y);
    if (placed) {
      selectSinglePlacement(placed.id);
      requestScrollToPlacement(placed.id);
      toast.success(`已将「${label}」放入当前白板`);
    }
  };

  const handleCanvasKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>): void => {
    const dirMap: Record<string, 'left' | 'right' | 'up' | 'down'> = {
      ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down'
    };
    const dir = dirMap[e.key];
    if (dir) {
      const next = pickDirectionalGraphNeighbor(graph.nodes, selectedNodeId, dir);
      if (!next) return;
      e.preventDefault();
      setSelectedNodeId(next.id);
      if (next.kind === 'leaf') setInspectorLeafId(next.entityId);
      ensureNodeVisibleInViewport(next);
      return;
    }
    if (e.key === 'Enter' && selectedNodeId) {
      const cur = nodeById.get(selectedNodeId);
      if (cur) { e.preventDefault(); activateNodeJump(cur); }
    } else if (e.key === 'Escape' && selectedNodeId) {
      e.preventDefault();
      e.stopPropagation();
      setSelectedNodeId(null);
    }
  };

  return (
    <div className="flex h-full w-full min-w-0 overflow-hidden bg-canvas select-none">
      <div
        ref={hostRef}
        className={`relative h-full min-w-0 ${splitDesk ? 'w-1/2 border-r border-[var(--hairline)]' : 'w-full'}`}
        onPointerDown={(e) => {
          if (exportMenuOpen && !(e.target as HTMLElement).closest('[data-graph-export]')) setExportMenuOpen(false);
          if ((e.button !== 0 && e.button !== 1) || (e.target as HTMLElement).closest('[data-graph-ui]')) return;
          canvasRef.current?.focus();
          panRef.current = { startX: e.clientX, startY: e.clientY, origX: cam.x, origY: cam.y, moved: false };
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const p = panRef.current;
          if (!p) { setHoveredNodeId(hitTestNode(e.clientX, e.clientY)?.id ?? null); return; }
          const dx = e.clientX - p.startX;
          const dy = e.clientY - p.startY;
          if (!p.moved && Math.hypot(dx, dy) > 3) p.moved = true;
          setCam((c) => ({ ...c, x: p.origX + dx, y: p.origY + dy }));
        }}
        onPointerUp={(e) => {
          const p = panRef.current;
          panRef.current = null;
          if (!p || p.moved) return;
          const hit = hitTestNode(e.clientX, e.clientY);
          setSelectedNodeId(hit?.id ?? null);
          if (hit?.kind === 'leaf') setInspectorLeafId(hit.entityId);
        }}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('[data-graph-ui]')) return;
          const hit = hitTestNode(e.clientX, e.clientY);
          if (hit) activateNodeJump(hit);
        }}
      >
        <canvas
          ref={canvasRef}
          tabIndex={0}
          role="img"
          aria-label={`知识图谱：共 ${graph.nodes.length} 个节点与 ${graph.edges.length} 条关系${activeNode ? `，当前聚焦 ${activeNode.label}` : ''}（方向键切换节点，回车打开）`}
          onKeyDown={handleCanvasKeyDown}
          className="block h-full w-full cursor-grab focus-visible:outline-none active:cursor-grabbing"
        />

        <div
          data-graph-ui="true"
          className="cure-elevated cure-no-print absolute top-3.5 left-3.5 right-3.5 flex max-w-fit flex-wrap items-center gap-1.5 rounded-[12px] p-1.5 text-[12px] text-ink-secondary"
          style={{ zIndex: 'var(--z-rail)' }}
        >
          <div className="flex items-center rounded-[8px] bg-sunken p-[3px]">
            {(['global', 'local'] as const).map((sc) => (
              <button
                key={sc}
                type="button"
                aria-pressed={scope === sc}
                onClick={() => setScope(sc)}
                className="rounded-[5px] px-2.5 py-0.5 text-[12px] font-medium transition-colors"
                style={{
                  backgroundColor: scope === sc ? 'var(--surface-paper)' : 'transparent',
                  color: scope === sc ? 'var(--ink-primary)' : 'var(--ink-muted)',
                  boxShadow:
                    scope === sc
                      ? '0 1px 2px color-mix(in oklch, var(--shadow-base) 14%, transparent)'
                      : undefined
                }}
              >
                {sc === 'global' ? '全局图谱' : '局部 2 跳'}
              </button>
            ))}
          </div>

          <FilterChip active={showLeaves} onClick={() => setShowLeaves((v) => !v)} label={`卡片 ${graph.counts.leaves}`} />
          <FilterChip active={showSources} onClick={() => setShowSources((v) => !v)} label={`文献 ${graph.counts.sources}`} />
          <FilterChip active={showTags} onClick={() => setShowTags((v) => !v)} label={`#标签 ${graph.counts.tags}`} />
          <FilterChip active={onlyOrphans} onClick={() => setOnlyOrphans((v) => !v)} label={`孤立卡 ${graph.counts.orphans}`} />

          <div className="mx-0.5 h-3.5 w-px bg-[var(--hairline-strong)]" />

          <div role="group" aria-label="关系边类型筛选" className="flex flex-wrap items-center gap-1">
            {EDGE_KIND_FILTERS.map((ef) => (
              <FilterChip
                key={ef.kind}
                active={enabledEdgeKinds.has(ef.kind)}
                onClick={() => toggleEdgeKind(ef.kind)}
                label={`${ef.label} ${graph.edgeCounts[ef.kind]}`}
              />
            ))}
          </div>

          <div className="relative flex items-center">
            <Search size={12.5} strokeWidth={1.65} className="pointer-events-none absolute left-2 text-ink-faint" />
            <input
              aria-label="筛选图谱节点"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="筛选节点…"
              className="h-6 w-28 rounded-[6px] border border-[var(--hairline)] bg-paper pr-2 pl-6 text-[12px] text-ink placeholder:text-ink-faint focus-visible:border-[var(--accent-seal)] focus-visible:outline-none"
            />
          </div>

          <button
            type="button"
            aria-pressed={splitDesk}
            title="与当前白板左右分屏（可直接把图谱节点拖入白板）"
            onClick={() => setSplitDesk((v) => !v)}
            className="cure-wash inline-flex items-center gap-1 rounded-[6px] border border-[var(--hairline)] px-2 py-0.5 text-[12px] font-medium"
            style={{
              backgroundColor: splitDesk ? 'var(--accent-seal-soft)' : undefined,
              color: splitDesk ? 'var(--accent-seal)' : undefined
            }}
          >
            <Columns2 size={12.5} strokeWidth={1.65} />
            <span>分屏白板</span>
          </button>

          <div data-graph-export="true" className="relative">
            <button
              type="button"
              aria-label="导出知识图谱"
              aria-expanded={exportMenuOpen}
              onClick={() => setExportMenuOpen((v) => !v)}
              className="cure-wash inline-flex items-center gap-1 rounded-[6px] border border-[var(--hairline)] px-2 py-0.5 text-[12px] font-medium text-ink-secondary"
            >
              <Download size={12.5} strokeWidth={1.65} />
              <span>导出</span>
            </button>
            {exportMenuOpen && (
              <div
                role="menu"
                aria-label="导出当前知识图谱"
                className="cure-elevated cure-pop-in absolute top-full right-0 mt-1.5 w-48 rounded-[12px] p-1 text-[12px] shadow-lg"
                style={{ zIndex: 'var(--z-popover)' }}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    void exportKnowledgeGraphVisual(graph, 'svg', {
                      title: `${activeDeskTitle}-图谱`,
                      isDark: isDarkTheme
                    });
                  }}
                  className="cure-wash flex w-full items-center justify-between rounded-[8px] px-2.5 py-1.5 text-left text-ink"
                >
                  <span>导出矢量图</span>
                  <span className="ui-protocol-badge text-ink-muted">.svg</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    void exportKnowledgeGraphVisual(graph, 'png', {
                      title: `${activeDeskTitle}-图谱`,
                      isDark: isDarkTheme
                    });
                  }}
                  className="cure-wash flex w-full items-center justify-between rounded-[8px] px-2.5 py-1.5 text-left text-ink"
                >
                  <span>导出 2x 图片</span>
                  <span className="ui-protocol-badge text-ink-muted">.png</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {activeNode && (
          <div
            data-graph-ui="true"
            draggable={activeNode.kind === 'leaf'}
            onDragStart={(e) => {
              if (activeNode.kind !== 'leaf') return;
              e.dataTransfer.setData(CURE_DRAG_LEAF_MIME, activeNode.entityId);
              e.dataTransfer.setData('text/plain', `[[${activeNode.label}]]`);
              e.dataTransfer.effectAllowed = 'copyMove';
            }}
            className="cure-elevated absolute bottom-3 left-3.5 flex max-w-md items-center gap-2 rounded-[12px] p-2 text-[12px]"
            style={{ zIndex: 'var(--z-rail)' }}
          >
            {activeNode.kind === 'leaf' && (
              <GripVertical size={13} strokeWidth={1.65} className="shrink-0 cursor-grab text-ink-faint" />
            )}
            <div className="min-w-0">
              <div className="truncate font-semibold text-ink">{activeNode.label}</div>
              <div className="cure-tabular truncate text-[12px] text-ink-muted">
                {activeNode.subtitle} · 关联 {activeNode.degree}
              </div>
            </div>
            {activeNode.kind === 'leaf' && (
              <button
                type="button"
                onClick={() => placeActiveNodeOnDesk(activeNode.entityId, activeNode.label)}
                className="cure-wash inline-flex shrink-0 items-center gap-0.5 rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] font-medium text-ink"
              >
                <Plus size={11.5} strokeWidth={1.65} />
                <span>放入白板</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => activateNodeJump(activeNode)}
              className="inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-[var(--accent-seal)] px-2 py-0.5 text-[12px] font-medium text-[var(--ink-on-seal)]"
            >
              <span>打开</span>
              <ArrowUpRight size={12} strokeWidth={1.65} />
            </button>
          </div>
        )}

        <div
          data-graph-ui="true"
          className="cure-elevated cure-tabular absolute right-3.5 bottom-3 flex items-center gap-0.5 rounded-[8px] p-[3px] text-[12px] text-ink-secondary"
          style={{ zIndex: 'var(--z-rail)' }}
        >
          <button type="button" aria-label="全局居中" onClick={fitGraph} className="cure-wash flex h-6 w-6 items-center justify-center rounded-[5px]"><Maximize size={12} strokeWidth={1.65} /></button>
          <button type="button" aria-label="缩小图谱" onClick={() => setCam((c) => ({ ...c, zoom: Math.max(0.2, c.zoom - 0.15) }))} className="cure-wash flex h-6 w-6 items-center justify-center rounded-[5px]"><Minus size={12} strokeWidth={1.65} /></button>
          <button type="button" aria-label="重置缩放为 100%" onClick={() => setCam((c) => ({ ...c, zoom: 1 }))} className="cure-wash min-w-[40px] rounded-[5px] px-1 py-0.5 text-center">{Math.round(cam.zoom * 100)}%</button>
          <button type="button" aria-label="放大图谱" onClick={() => setCam((c) => ({ ...c, zoom: Math.min(2.8, c.zoom + 0.15) }))} className="cure-wash flex h-6 w-6 items-center justify-center rounded-[5px]"><Plus size={12} strokeWidth={1.65} /></button>
        </div>
      </div>

      {splitDesk && (
        <div className="h-full w-1/2 min-w-0">
          <DeskCanvas deskId={deskId} />
        </div>
      )}
    </div>
  );
}

function FilterChip({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className="cure-tabular rounded-full border px-2 py-0.5 text-[12px] font-medium transition-colors"
      style={{
        borderColor: active ? 'var(--accent-seal)' : 'var(--hairline-strong)',
        backgroundColor: active ? 'var(--accent-seal-soft)' : 'var(--surface-paper)',
        color: active ? 'var(--accent-seal)' : 'var(--ink-muted)'
      }}
    >
      {label}
    </button>
  );
}

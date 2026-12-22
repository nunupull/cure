import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  Compass,
  Folder,
  GitBranchPlus,
  Link2,
  Maximize,
  Minus,
  Plus
} from 'lucide-react';
import { toast } from 'sonner';
import {
  markdownToPlainText,
  parseLeafAssetData,
  projectDeskToMindmap,
  type Folio,
  type MindmapLayoutNode,
  type Placement,
  type Thread
} from '@cure/core';
import { useVaultStore } from '../../store/vaultStore';
import { ydocHub } from '../../store/ydocHub';
import { useUiStore } from '../../store/uiStore';

export function MindmapView({ deskId }: { deskId: string }) {
  const desk = useVaultStore((s) => s.desks.get(deskId));
  const leaves = useVaultStore((s) => s.leaves);
  const placementIds = useVaultStore((s) => s.placementIdsByDesk.get(deskId));
  const folioIds = useVaultStore((s) => s.folioIdsByDesk.get(deskId));
  const threadIds = useVaultStore((s) => s.threadIdsByDesk.get(deskId));
  const allPlacements = useVaultStore((s) => s.placements);
  const allFolios = useVaultStore((s) => s.folios);
  const allThreads = useVaultStore((s) => s.threads);

  const renameDesk = useVaultStore((s) => s.renameDesk);
  const updateFolio = useVaultStore((s) => s.updateFolio);
  const updateLeafMeta = useVaultStore((s) => s.updateLeafMeta);
  const updateLeafContentCache = useVaultStore((s) => s.updateLeafContentCache);
  const createFolio = useVaultStore((s) => s.createFolio);
  const createLeafOnDesk = useVaultStore((s) => s.createLeafOnDesk);
  const createThread = useVaultStore((s) => s.createThread);

  const setViewMode = useUiStore((s) => s.setViewMode);
  const selectSinglePlacement = useUiStore((s) => s.selectSinglePlacement);
  const requestScrollToPlacement = useUiStore((s) => s.requestScrollToPlacement);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [cam, setCam] = useState({ x: 80, y: 360, zoom: 1 });
  const [selectedId, setSelectedId] = useState<string>(`desk:${deskId}`);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const panRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  const projection = useMemo(() => {
    if (!desk) return null;
    const placements: Placement[] = [];
    for (const id of placementIds ?? []) {
      const p = allPlacements.get(id);
      if (p) placements.push(p);
    }
    const folios: Folio[] = [];
    for (const id of folioIds ?? []) {
      const f = allFolios.get(id);
      if (f) folios.push(f);
    }
    const threads: Thread[] = [];
    for (const id of threadIds ?? []) {
      const t = allThreads.get(id);
      if (t) threads.push(t);
    }
    return projectDeskToMindmap({
      desk,
      folios,
      placements,
      threads,
      leavesById: leaves,
      collapsedIds
    });
  }, [desk, placementIds, folioIds, threadIds, allPlacements, allFolios, allThreads, leaves, collapsedIds]);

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
    const zoom = Math.max(0.25, Math.min(1.15, Math.min((rect.width - pad * 2) / bw, (rect.height - pad * 2) / bh)));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    setCam({
      zoom,
      x: Math.round(rect.width / 2 - cx * zoom),
      y: Math.round(rect.height / 2 - cy * zoom)
    });
  }, [projection]);

  useEffect(() => {
    setSelectedId(`desk:${deskId}`);
    setEditingId(null);
    const id = requestAnimationFrame(fitView);
    return () => cancelAnimationFrame(id);
    // Fit on desk switch only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deskId]);

  const toggleCollapse = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const beginEdit = useCallback((node: MindmapLayoutNode) => {
    setEditingId(node.id);
    setEditDraft(node.label);
  }, []);

  const commitEdit = useCallback(() => {
    if (!editingId) return;
    const node = nodeMap.get(editingId);
    const trimmed = editDraft.trim();
    if (node && trimmed && trimmed !== node.label) {
      if (node.kind === 'desk') renameDesk(node.entityId, trimmed);
      else if (node.kind === 'folio') updateFolio(node.entityId, { title: trimmed });
      else if (node.leafId) {
        const leaf = useVaultStore.getState().leaves.get(node.leafId);
        if (leaf) {
          if (leaf.kind === 'asset') {
            const asset = parseLeafAssetData(leaf.widgetData);
            const ocrText = typeof leaf.widgetData.ocrText === 'string' ? leaf.widgetData.ocrText : '';
            const preservedPlain = asset
              ? [trimmed, asset.filename ?? '', asset.url ?? '', asset.caption ?? '', asset.previewText ?? '', ocrText]
                  .map((s) => s.trim())
                  .filter(Boolean)
                  .join('\n')
              : [trimmed, leaf.plainText].filter(Boolean).join('\n');
            useVaultStore.getState().updateAssetLeaf(leaf.id, {
              title: trimmed,
              plainText: preservedPlain
            });
          } else {
            const lines = leaf.contentMd.split(/\r?\n/);
            const firstIdx = lines.findIndex((l) => l.trim().length > 0);
            if (firstIdx === -1) {
              lines.splice(0, lines.length, `## ${trimmed}`, '');
            } else {
              const prefixMatch = /^(#{1,6}\s+)/.exec(lines[firstIdx]!.trimStart());
              lines[firstIdx] = `${prefixMatch ? prefixMatch[1] : '## '}${trimmed}`;
            }
            const nextMd = lines.join('\n').trimEnd();
            const nextPlain = markdownToPlainText(nextMd);
            updateLeafMeta(leaf.id, { title: trimmed, contentMd: nextMd, plainText: nextPlain });
            void ydocHub.replaceFirstBlockTextAsync(leaf.id, trimmed).then((yjsB64) => {
              if (yjsB64) {
                updateLeafContentCache(leaf.id, nextMd, nextPlain, trimmed, yjsB64);
              }
            });
          }
        } else {
          updateLeafMeta(node.leafId, { title: trimmed });
        }
      }
    }
    setEditingId(null);
  }, [editingId, editDraft, nodeMap, renameDesk, updateFolio, updateLeafMeta, updateLeafContentCache]);

  const addChildOf = useCallback(
    (target: MindmapLayoutNode) => {
      // Ensure expanded so the new node is immediately visible
      setCollapsedIds((prev) => {
        if (!prev.has(target.id)) return prev;
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });

      if (target.kind === 'desk') {
        const existingCount = folioIds?.size ?? 0;
        const folio = createFolio(
          deskId,
          { x: 80, y: 120 + existingCount * 400, width: 680, height: 320 },
          '新分组'
        );
        const nid = `folio:${folio.id}`;
        setSelectedId(nid);
        setEditingId(nid);
        setEditDraft(folio.title);
        toast.success('已在白板同步新建分组');
        return;
      }

      if (target.kind === 'folio') {
        const folio = allFolios.get(target.entityId);
        const created = createLeafOnDesk(deskId, {
          x: (folio?.x ?? 100) + 40,
          y: (folio?.y ?? 100) + 72,
          folioId: target.entityId,
          initialMd: '## 新节点\n\n',
          focus: false
        });
        const nid = `place:${created.placement.id}`;
        setSelectedId(nid);
        setEditingId(nid);
        setEditDraft(created.leaf.title);
        return;
      }

      // Placement child: create new card to the right and link with a `spine` thread
      const parentP = allPlacements.get(target.entityId);
      const created = createLeafOnDesk(deskId, {
        x: (parentP?.x ?? 100) + (parentP?.width ?? 300) + 56,
        y: (parentP?.y ?? 100) + 20,
        folioId: parentP?.folioId ?? null,
        initialMd: '## 新子节点\n\n',
        tint: parentP?.tint ?? 'default',
        focus: false
      });
      createThread({
        deskId,
        kind: 'spine',
        fromType: 'placement',
        fromId: target.entityId,
        toType: 'placement',
        toId: created.placement.id
      });
      const nid = `place:${created.placement.id}`;
      setSelectedId(nid);
      setEditingId(nid);
      setEditDraft(created.leaf.title);
    },
    [deskId, folioIds, allFolios, allPlacements, createFolio, createLeafOnDesk, createThread]
  );

  const addSiblingOf = useCallback(
    (target: MindmapLayoutNode) => {
      if (target.kind === 'desk') {
        addChildOf(target);
        return;
      }
      const pid = parentMap.get(target.id);
      const parentNode = pid ? nodeMap.get(pid) : nodeMap.get(`desk:${deskId}`);
      if (parentNode) addChildOf(parentNode);
    },
    [deskId, parentMap, nodeMap, addChildOf]
  );

  const selectedNode = nodeMap.get(selectedId) ?? nodeMap.get(`desk:${deskId}`) ?? null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (editingId) return;
      const ui = useUiStore.getState();
      if (ui.settingsOpen || ui.commandPaletteOpen || ui.assistantOpen) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement | null)?.isContentEditable) return;
      if (!selectedNode) return;
      if (e.key === 'Tab') {
        e.preventDefault();
        addChildOf(selectedNode);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        addSiblingOf(selectedNode);
      } else if (e.key === 'F2') {
        e.preventDefault();
        beginEdit(selectedNode);
      } else if (e.key === ' ' && selectedNode.kind !== 'desk') {
        e.preventDefault();
        toggleCollapse(selectedNode.id);
      } else if (e.shiftKey && e.key === '!') {
        e.preventDefault();
        fitView();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingId, selectedNode, addChildOf, addSiblingOf, beginEdit, toggleCollapse, fitView]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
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
      onPointerUp={() => {
        panRef.current = null;
      }}
      onPointerCancel={() => {
        panRef.current = null;
      }}
    >
      {/* World plane */}
      <div
        className="absolute top-0 left-0 origin-top-left"
        style={{ transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.zoom})` }}
      >
        <svg className="pointer-events-none absolute top-0 left-0 overflow-visible" width={1} height={1}>
          {projection.edges.map((edge) => (
            <path
              key={edge.id}
              d={edge.d}
              fill="none"
              stroke={edge.isAside ? 'var(--accent-seal)' : 'var(--hairline-strong)'}
              strokeWidth={edge.isAside ? 1.5 : 1.8}
              strokeDasharray={edge.isAside ? '5 4' : undefined}
              strokeLinecap="round"
            />
          ))}
        </svg>

        {projection.nodes.map((node) => {
          const isSelected = selectedNode?.id === node.id;
          const isEditing = editingId === node.id;
          const hasKids = (childCountMap.get(node.id) ?? 0) > 0 || node.hiddenChildCount > 0;
          return (
            <div
              key={node.id}
              data-mm-node="true"
              data-tint={node.tint}
              onClick={(e) => {
                e.stopPropagation();
                setSelectedId(node.id);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                beginEdit(node);
              }}
              className="absolute flex items-center gap-1.5 rounded-[var(--radius-sm)] px-3 transition-shadow"
              style={{
                left: node.x,
                top: node.y,
                width: node.width,
                minHeight: node.height,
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
                boxShadow: isSelected
                  ? '0 0 0 2px var(--accent-seal), 0 0 0 5px var(--accent-seal-ring)'
                  : node.kind === 'desk'
                    ? 'var(--shadow-float)'
                    : 'var(--shadow-leaf)'
              }}
            >
              {node.kind === 'folio' && (
                <Folder size={13.5} className="shrink-0 text-ink-muted" strokeWidth={1.7} />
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
                  className="cure-tabular absolute top-1/2 -right-3 flex h-5 min-w-5 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--hairline-strong)] bg-paper px-1 text-[10px] font-medium text-ink-secondary shadow-xs"
                >
                  {node.collapsed ? node.hiddenChildCount : <ChevronRight size={10} />}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* Compact top-left live action pill */}
      <div
        data-mm-ui="true"
        className="cure-elevated cure-no-print absolute top-3.5 left-3.5 flex items-center gap-1 rounded-[var(--radius-sm)] px-2 py-1 text-[12px] text-ink-secondary"
        style={{ zIndex: 'var(--z-rail)' }}
      >
        <span className="mr-1 px-1 text-[11px] font-medium text-ink-muted">
          脑图（与白板、笔记实时同步）
        </span>
        <div className="h-3.5 w-px bg-[var(--hairline-strong)]" />
        <button
          type="button"
          disabled={!selectedNode}
          title="添加子节点 (Tab)"
          onClick={() => selectedNode && addChildOf(selectedNode)}
          className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 disabled:opacity-40"
        >
          <GitBranchPlus size={13} />
          <span>子节点</span>
        </button>
        <button
          type="button"
          disabled={!selectedNode || selectedNode.kind === 'desk'}
          title="添加同级节点 (Enter)"
          onClick={() => selectedNode && addSiblingOf(selectedNode)}
          className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1 disabled:opacity-40"
        >
          <Plus size={13} />
          <span>同级</span>
        </button>
        {selectedNode?.kind === 'placement' && (
          <>
            <button
              type="button"
              title="回到白板定位此卡片"
              onClick={() => {
                setViewMode('desk');
                selectSinglePlacement(selectedNode.entityId);
                requestScrollToPlacement(selectedNode.entityId);
              }}
              className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] px-2 py-1"
            >
              <Compass size={13} />
              <span>定位白板</span>
            </button>
            {selectedNode.leafId && (
              <button
                type="button"
                title="查看双向链接"
                onClick={() => setInspectorLeafId(selectedNode.leafId!)}
                className="cure-wash rounded-[var(--radius-xs)] p-1 text-ink-muted"
              >
                <Link2 size={13} />
              </button>
            )}
          </>
        )}
      </div>

      {/* Bottom-right zoom pill */}
      <div
        data-mm-ui="true"
        className="cure-elevated cure-no-print cure-tabular absolute right-3.5 bottom-3 flex items-center gap-0.5 rounded-[var(--radius-sm)] px-1 py-0.5 text-[11.5px] text-ink-secondary"
        style={{ zIndex: 'var(--z-rail)' }}
      >
        <button
          type="button"
          aria-label="全局居中"
          title="全局居中 (Shift+1)"
          onClick={fitView}
          className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)]"
        >
          <Maximize size={12} />
        </button>
        <button
          type="button"
          aria-label="缩小"
          onClick={() => setCam((c) => ({ ...c, zoom: Math.max(0.2, c.zoom - 0.1) }))}
          className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)]"
        >
          <Minus size={12} />
        </button>
        <button
          type="button"
          onClick={() => setCam((c) => ({ ...c, zoom: 1 }))}
          className="cure-wash min-w-[40px] rounded-[var(--radius-xs)] px-1 py-0.5 text-center"
        >
          {Math.round(cam.zoom * 100)}%
        </button>
        <button
          type="button"
          aria-label="放大"
          onClick={() => setCam((c) => ({ ...c, zoom: Math.min(2, c.zoom + 0.1) }))}
          className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)]"
        >
          <Plus size={12} />
        </button>
      </div>
    </div>
  );
}

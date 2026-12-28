import { Suspense, lazy, memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Code2,
  EyeOff,
  FileText,
  Link2,
  MessageSquareQuote,
  Sparkles,
  X
} from 'lucide-react';
import {
  CURE_CONSTANTS,
  extractSubDeskTargetId,
  type FlowRole,
  type Placement
} from '@cure/core';
import { activeDragStore, dragMetaStore, inertDragStore } from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import { effectivePlacementHeight, useVaultStore } from '../../store/vaultStore';
import { StaticLeafView } from '../../editor/StaticLeafView';
import { SubDeskPortalCard } from './SubDeskPortalCard';
import { openSubDeskFromPortal } from './subDeskActions';
import { QuickConnectPorts } from './QuickConnectPorts';

const CureEditor = lazy(() =>
  import('../../editor/CureEditor').then((m) => ({ default: m.CureEditor }))
);
const InteractiveLeafSandbox = lazy(() =>
  import('../widget/InteractiveLeafSandbox').then((m) => ({ default: m.InteractiveLeafSandbox }))
);
const AssetCard = lazy(() =>
  import('./AssetCard').then((m) => ({ default: m.AssetCard }))
);

interface PlacementCardProps {
  placement: Placement;
  isHydrated: boolean;
  isLargeZoom: boolean;
  onStartDrag: (e: React.PointerEvent, placementId: string) => void;
  onStartResize: (e: React.PointerEvent, placementId: string, dir: string) => void;
  onThreadClick: (e: React.PointerEvent, placementId: string) => boolean;
}

const FLOW_ROLE_META: Record<FlowRole, { label: string; icon: typeof FileText; next: FlowRole }> = {
  body: { label: '正文', icon: FileText, next: 'aside' },
  aside: { label: '旁注', icon: MessageSquareQuote, next: 'excluded' },
  excluded: { label: '不入笔记', icon: EyeOff, next: 'body' }
};

export const PlacementCard = memo(function PlacementCard({
  placement,
  isHydrated,
  isLargeZoom,
  onStartDrag,
  onStartResize,
  onThreadClick
}: PlacementCardProps) {
  const leaf = useVaultStore((s) => s.leaves.get(placement.leafId));
  const sourceTitle = useVaultStore((s) =>
    leaf?.sourceId ? s.sources.get(leaf.sourceId)?.title ?? null : null
  );
  const updatePlacement = useVaultStore((s) => s.updatePlacement);
  const updatePlacementMeasuredHeight = useVaultStore((s) => s.updatePlacementMeasuredHeight);
  const removePlacements = useVaultStore((s) => s.removePlacements);

  const isSelected = useUiStore((s) => s.selectedPlacementIds.has(placement.id));
  const isFocusing = useUiStore((s) => s.focusingPlacementId === placement.id);
  const isResonating = useUiStore(
    (s) =>
      s.viewMode === 'split' &&
      s.hoveredLeafId !== null &&
      s.hoveredLeafId === placement.leafId &&
      !isFocusing
  );
  const setFocusingPlacement = useUiStore((s) => s.setFocusingPlacement);
  const setHoveredLeaf = useUiStore((s) => s.setHoveredLeaf);
  const setTypingFocus = useUiStore((s) => s.setTypingFocus);
  const tool = useUiStore((s) => s.tool);

  const isMoving = dragMetaStore((s) => s.movingIds.has(placement.id));
  const cardRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [sourceMode, setSourceMode] = useState(false);
  const [latchedEditor, setLatchedEditor] = useState(false);

  // One-way latch prevents tearing down Tiptap/Yjs on brief blur/refocus while hydrated
  useEffect(() => {
    if (isFocusing && !latchedEditor) setLatchedEditor(true);
    if (!isHydrated && latchedEditor && !isFocusing) setLatchedEditor(false);
  }, [isFocusing, isHydrated, latchedEditor]);

  // Zero-fanout direct DOM `style.translate` composition on top of React's `style.transform`
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    if (!isMoving) {
      el.style.removeProperty('translate');
      return;
    }
    const store = isMoving ? activeDragStore : inertDragStore;
    const apply = (dx: number, dy: number): void => {
      if (dx === 0 && dy === 0) el.style.removeProperty('translate');
      else el.style.translate = `${dx}px ${dy}px`;
    };
    const cur = store.getState();
    apply(cur.dx, cur.dy);
    const unsub = store.subscribe((st) => apply(st.dx, st.dy));
    return () => {
      unsub();
      el.style.removeProperty('translate');
    };
  }, [isMoving]);

  // Measure natural content height when auto-height & unfolded (borderBoxSize avoids forced reflow; store coalesces per rAF)
  const lastHeightRef = useRef<number>(placement.height);
  lastHeightRef.current = placement.height;
  useEffect(() => {
    if (!isHydrated || placement.isFolded || !placement.isAutoHeight || !cardRef.current) return;
    const el = cardRef.current;
    const ro = new ResizeObserver((entries) => {
      const boxH = entries[0]?.borderBoxSize?.[0]?.blockSize;
      const h = boxH && boxH > 0 ? boxH : el.offsetHeight;
      if (h > 0 && Math.abs(h - lastHeightRef.current) >= 3) {
        updatePlacementMeasuredHeight(placement.id, h);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [isHydrated, placement.id, placement.isFolded, placement.isAutoHeight, updatePlacementMeasuredHeight]);

  if (!leaf) return null;

  const subDeskTargetId = extractSubDeskTargetId(leaf);
  const isSubDesk = subDeskTargetId !== null;
  const height = effectivePlacementHeight(placement);
  const roleMeta = FLOW_ROLE_META[placement.flowRole];
  const RoleIcon = roleMeta.icon;
  const computedZ = isFocusing || isSelected ? 10000 + placement.zIndex : 100 + placement.zIndex;

  if (!isHydrated) {
    return (
      <div
        ref={cardRef}
        data-placement-id={placement.id}
        data-tint={placement.tint}
        className="cure-leaf-card absolute rounded-[12px]"
        style={{
          transform: `translate(${placement.x}px, ${placement.y}px)`,
          width: placement.width,
          height,
          zIndex: computedZ,
          backgroundColor: 'var(--leaf-bg)'
        }}
      />
    );
  }

  return (
    <div
      ref={cardRef}
      data-placement-id={placement.id}
      data-tint={placement.tint}
      data-active={isFocusing || isSelected ? 'true' : undefined}
      className={`cure-leaf-card group/leaf absolute flex flex-col rounded-[12px] select-none ${
        isResonating ? 'cure-resonance' : ''
      }`}
      style={{
        transform: `translate(${placement.x}px, ${placement.y}px)`,
        width: placement.width,
        minHeight: placement.isFolded ? CURE_CONSTANTS.LEAF_FOLDED_HEIGHT : CURE_CONSTANTS.LEAF_MIN_HEIGHT,
        height: placement.isFolded
          ? CURE_CONSTANTS.LEAF_FOLDED_HEIGHT
          : placement.isAutoHeight
            ? 'auto'
            : Math.max(CURE_CONSTANTS.LEAF_MIN_HEIGHT, placement.height),
        maxHeight: placement.isAutoHeight && !placement.isFolded ? CURE_CONSTANTS.LEAF_AUTO_MAX_HEIGHT : undefined,
        zIndex: computedZ,
        backgroundColor: 'var(--leaf-bg)',
        opacity:
          placement.flowRole === 'excluded' &&
          leaf.kind !== 'widget' &&
          !isSubDesk &&
          !isSelected &&
          !isFocusing
            ? 0.72
            : 1,
        transition: isMoving ? 'none' : 'box-shadow 160ms var(--ease-out-silk), opacity 140ms var(--ease-out-silk)'
      }}
      onPointerEnter={() => setHoveredLeaf(placement.leafId)}
      onPointerLeave={() => {
        if (useUiStore.getState().hoveredLeafId === placement.leafId) setHoveredLeaf(null);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        if (onThreadClick(e, placement.id)) return;
        if (tool === 'grab') return;
        if (isFocusing) {
          e.stopPropagation();
          return;
        }
        onStartDrag(e, placement.id);
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (tool !== 'select') return;
        if (subDeskTargetId) {
          openSubDeskFromPortal(placement.deskId, subDeskTargetId);
          return;
        }
        if (placement.isFolded) {
          updatePlacement(placement.id, { isFolded: false });
        }
        if (leaf.kind === 'asset') return;
        setFocusingPlacement(placement.id);
      }}
    >
      {/* Subtle top strip: visible on hover, selection, focus, or folded */}
      <div
        className={`flex h-7 shrink-0 items-center justify-between gap-1 px-2 pt-1 text-[12px] text-ink-muted transition-opacity duration-150 ${
          placement.isFolded || isSelected || isFocusing
            ? 'opacity-100'
            : 'opacity-0 group-hover/leaf:opacity-100 group-focus-within/leaf:opacity-100'
        }`}
        style={{ cursor: isFocusing ? 'grab' : 'inherit' }}
        onPointerDown={(e) => {
          if (e.button !== 0 || tool === 'grab') return;
          if ((e.target as HTMLElement).closest('button')) return;
          if (onThreadClick(e, placement.id)) return;
          onStartDrag(e, placement.id);
        }}
      >
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            title={placement.isFolded ? '展开' : '折叠'}
            aria-label={placement.isFolded ? `展开卡片 ${leaf.title || '未命名卡片'}` : `折叠卡片 ${leaf.title || '未命名卡片'}`}
            aria-expanded={!placement.isFolded}
            className="cure-wash flex h-5 w-5 items-center justify-center rounded-[4px] text-ink-muted"
            onClick={(e) => {
              e.stopPropagation();
              updatePlacement(placement.id, { isFolded: !placement.isFolded });
              if (!placement.isFolded && isFocusing) setFocusingPlacement(null);
            }}
          >
            {placement.isFolded ? (
              <ChevronRight size={13} strokeWidth={1.65} />
            ) : (
              <ChevronDown size={13} strokeWidth={1.65} />
            )}
          </button>
          <button
            type="button"
            title={`当前：${roleMeta.label}（点击切换笔记角色）`}
            className="cure-wash inline-flex items-center gap-1 rounded-[4px] px-1.5 py-0.5 text-[12px] font-medium"
            style={{
              color:
                placement.flowRole === 'aside'
                  ? 'var(--accent-seal)'
                  : placement.flowRole === 'excluded'
                    ? 'var(--ink-faint)'
                    : 'var(--ink-muted)',
              backgroundColor:
                placement.flowRole === 'aside' ? 'var(--accent-seal-soft)' : 'transparent'
            }}
            onClick={(e) => {
              e.stopPropagation();
              updatePlacement(
                placement.id,
                { flowRole: roleMeta.next },
                { recordUndo: true, label: '切换笔记角色' }
              );
            }}
          >
            <RoleIcon size={11.5} strokeWidth={1.65} />
            <span>{roleMeta.label}</span>
          </button>
          {leaf.createdBy === 'ai' && (
            <span
              title="由 AI 助手生成"
              className="inline-flex shrink-0 items-center gap-0.5 rounded-[4px] bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--accent-indigo)]"
            >
              <Sparkles size={11} strokeWidth={1.65} />
              AI
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5">
          {isFocusing && leaf.kind === 'note' && (
            <button
              type="button"
              title={sourceMode ? '切回富文本' : '切换 Markdown 源码'}
              aria-label={sourceMode ? '切回富文本' : '切换 Markdown 源码'}
              aria-pressed={sourceMode}
              className="cure-wash flex h-5 w-5 items-center justify-center rounded-[4px]"
              style={{ color: sourceMode ? 'var(--accent-seal)' : 'var(--ink-muted)' }}
              onClick={(e) => {
                e.stopPropagation();
                setSourceMode((v) => !v);
              }}
            >
              <Code2 size={12.5} strokeWidth={1.65} />
            </button>
          )}
          <button
            type="button"
            title="查看反向链接与来源"
            aria-label="查看反向链接与来源"
            className="cure-wash flex h-5 w-5 items-center justify-center rounded-[4px] text-ink-muted"
            onClick={(e) => {
              e.stopPropagation();
              useUiStore.getState().setInspectorLeafId(placement.leafId);
            }}
          >
            <Link2 size={12} strokeWidth={1.65} />
          </button>
          <button
            type="button"
            title="从白板移除（卡片保留在库中）"
            aria-label="从白板移除卡片"
            className="cure-wash flex h-5 w-5 items-center justify-center rounded-[4px] text-ink-muted hover:text-[var(--sem-danger)]"
            onClick={(e) => {
              e.stopPropagation();
              removePlacements([placement.id]);
            }}
          >
            <X size={12.5} strokeWidth={1.65} />
          </button>
        </div>
      </div>

      {/* Body */}
      {placement.isFolded ? (
        <div className="truncate px-3.5 pb-2 text-[13.5px] font-semibold text-ink">
          {leaf.title || '未命名卡片'}
        </div>
      ) : (
        <div
          ref={contentRef}
          className={`flex-1 px-4 pt-0.5 pb-3.5 ${
            isFocusing ? 'cursor-text overflow-y-auto select-text' : 'cure-leaf-body--idle'
          }`}
          onWheel={(e) => {
            if (!isFocusing || !contentRef.current) return;
            const el = contentRef.current;
            if (el.scrollHeight > el.clientHeight + 2 && !e.ctrlKey && !e.metaKey) {
              e.stopPropagation();
            }
          }}
        >
          {leaf.kind === 'widget' ? (
            <Suspense
              fallback={<div className="py-4 text-center text-[12px] text-ink-faint">载入交互卡片…</div>}
            >
              <InteractiveLeafSandbox leaf={leaf} interactive={!isLargeZoom} />
            </Suspense>
          ) : isSubDesk ? (
            <SubDeskPortalCard
              leaf={leaf}
              hostDeskId={placement.deskId}
              compact={isLargeZoom}
            />
          ) : leaf.kind === 'asset' ? (
            <Suspense
              fallback={<div className="py-4 text-center text-[12px] text-ink-faint">载入内容…</div>}
            >
              <AssetCard leaf={leaf} compact={isLargeZoom} />
            </Suspense>
          ) : isLargeZoom && !isFocusing ? (
            <StaticLeafView markdown={leaf.contentMd} variant="large" />
          ) : latchedEditor ? (
            <Suspense
              fallback={
                <StaticLeafView
                  markdown={leaf.contentMd}
                  variant={placement.flowRole === 'aside' ? 'aside' : 'card'}
                />
              }
            >
              <CureEditor
                leafId={placement.leafId}
                variant={placement.flowRole === 'aside' ? 'aside' : 'card'}
                autoFocus={isFocusing}
                sourceMode={sourceMode && isFocusing}
                onFocus={() => {
                  setFocusingPlacement(placement.id);
                  setTypingFocus(true);
                }}
                onBlur={() => setTypingFocus(false)}
              />
            </Suspense>
          ) : (
            <StaticLeafView
              markdown={leaf.contentMd}
              variant={placement.flowRole === 'aside' ? 'aside' : 'card'}
            />
          )}
        </div>
      )}

      {/* Clickable PDF/web source provenance jump-back */}
      {!placement.isFolded && leaf.kind !== 'asset' && leaf.sourceId && sourceTitle && (
        <div className="px-3.5 pb-2.5">
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              useUiStore.getState().openSource(leaf.sourceId!, {
                page: leaf.sourcePage ?? undefined,
                annotationId: leaf.sourceAnnotationId ?? undefined
              });
            }}
            className="inline-flex max-w-full items-center gap-1 rounded-[4px] bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[12px] text-[var(--accent-indigo)] hover:underline"
          >
            <BookOpen size={11.5} strokeWidth={1.65} className="shrink-0" />
            <span className="truncate">
              {sourceTitle}
              {leaf.sourcePage ? ` · P.${leaf.sourcePage}` : ''}
            </span>
          </button>
        </div>
      )}

      {/* Aside hairline indicator on left edge */}
      {placement.flowRole === 'aside' && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-2.5 bottom-2.5 left-0 w-[2.5px] rounded-r-full"
          style={{ backgroundColor: 'var(--accent-seal)' }}
        />
      )}

      {/* Resize handles (only when selected & not dragging) */}
      {(isSelected || isFocusing) && !isMoving && (
        <>
          <ResizeHandle dir="e" onDown={(e) => onStartResize(e, placement.id, 'e')} />
          <ResizeHandle dir="w" onDown={(e) => onStartResize(e, placement.id, 'w')} />
          {!placement.isFolded && (
            <>
              <ResizeHandle dir="s" onDown={(e) => onStartResize(e, placement.id, 's')} />
              <ResizeHandle dir="se" onDown={(e) => onStartResize(e, placement.id, 'se')} />
              <ResizeHandle dir="sw" onDown={(e) => onStartResize(e, placement.id, 'sw')} />
            </>
          )}
        </>
      )}

      <QuickConnectPorts
        placementId={placement.id}
        deskId={placement.deskId}
        isSelected={isSelected}
        hidden={isFocusing || isMoving || tool !== 'select'}
      />
    </div>
  );
});

function ResizeHandle({
  dir,
  onDown
}: {
  dir: 'e' | 'w' | 's' | 'se' | 'sw';
  onDown: (e: React.PointerEvent) => void;
}) {
  const styles: Record<typeof dir, React.CSSProperties> = {
    e: { top: 8, bottom: 8, right: -4, width: 8, cursor: 'ew-resize' },
    w: { top: 8, bottom: 8, left: -4, width: 8, cursor: 'ew-resize' },
    s: { left: 8, right: 8, bottom: -4, height: 8, cursor: 'ns-resize' },
    se: { right: -5, bottom: -5, width: 12, height: 12, cursor: 'nwse-resize' },
    sw: { left: -5, bottom: -5, width: 12, height: 12, cursor: 'nesw-resize' }
  };
  return (
    <div
      className="absolute"
      style={styles[dir]}
      onPointerDown={(e) => {
        e.stopPropagation();
        onDown(e);
      }}
    />
  );
}

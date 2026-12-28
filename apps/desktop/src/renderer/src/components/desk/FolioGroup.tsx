import { memo, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Maximize2, X } from 'lucide-react';
import { CURE_CONSTANTS, collapsedFolioWidth, type Folio } from '@cure/core';
import { activeDragStore, dragMetaStore, inertDragStore } from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import { effectiveFolioHeight, useVaultStore } from '../../store/vaultStore';

interface FolioGroupProps {
  folio: Folio;
  childCount: number;
  minWidth?: number;
  minHeight?: number;
  zoom: number;
  onStartDrag: (e: React.PointerEvent, folioId: string) => void;
  onStartResize: (e: React.PointerEvent, folioId: string) => void;
}

export const FolioGroup = memo(function FolioGroup({
  folio,
  childCount,
  minWidth,
  minHeight,
  zoom,
  onStartDrag,
  onStartResize
}: FolioGroupProps) {
  const updateFolio = useVaultStore((s) => s.updateFolio);
  const fitFolioToChildren = useVaultStore((s) => s.fitFolioToChildren);
  const removeFolios = useVaultStore((s) => s.removeFolios);

  const isSelected = useUiStore((s) => s.selectedFolioIds.has(folio.id));
  const tool = useUiStore((s) => s.tool);
  const isDropTarget = dragMetaStore((s) => s.hoveredFolioId === folio.id);
  const isMoving = dragMetaStore((s) => s.movingIds.has(folio.id));

  const boxRef = useRef<HTMLDivElement | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [draft, setDraft] = useState(folio.title);

  useLayoutEffect(() => {
    const el = boxRef.current;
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

  const toggleCollapsed = (): void => {
    const nextCollapsed = !folio.isCollapsed;
    if (nextCollapsed) {
      const vs = useVaultStore.getState();
      const ui = useUiStore.getState();
      const memberIds = new Set<string>();
      for (const pid of vs.placementIdsByDesk.get(folio.deskId) ?? []) {
        if (vs.placements.get(pid)?.folioId === folio.id) memberIds.add(pid);
      }
      if (ui.focusingPlacementId && memberIds.has(ui.focusingPlacementId)) {
        ui.setFocusingPlacement(null);
      }
      if (memberIds.size > 0 && [...ui.selectedPlacementIds].some((id) => memberIds.has(id))) {
        const kept = [...ui.selectedPlacementIds].filter((id) => !memberIds.has(id));
        ui.setSelection(kept, ui.selectedFolioIds);
      }
    }
    updateFolio(
      folio.id,
      { isCollapsed: nextCollapsed },
      { recordUndo: true, label: nextCollapsed ? '折叠分组' : '展开分组' }
    );
  };

  const baseHeight = effectiveFolioHeight(folio);
  const width = folio.isCollapsed
    ? collapsedFolioWidth(folio)
    : Math.max(folio.width, minWidth ?? 0);
  const height = folio.isCollapsed ? baseHeight : Math.max(baseHeight, minHeight ?? 0);
  // Subtle inverse-scale clamping so chapter headings remain readable when zoomed far out
  const labelScale = zoom < 0.6 ? Math.min(2.4, 0.6 / Math.max(zoom, 0.1)) : 1;

  const collapsedDeckShadow = folio.isCollapsed
    ? ', 0 4px 0 -1.5px var(--folio-bg), 0 4.5px 0 -1px color-mix(in oklch, var(--folio-border) 55%, transparent)'
    : '';

  return (
    <div
      ref={boxRef}
      data-folio-id={folio.id}
      data-folio-collapsed={folio.isCollapsed ? 'true' : 'false'}
      data-tint={folio.tint}
      className={`group/folio absolute select-none ${
        folio.isCollapsed ? 'rounded-[12px]' : 'rounded-[16px]'
      }`}
      style={{
        transform: `translate(${folio.x}px, ${folio.y}px)`,
        width,
        height,
        zIndex: Math.max(1, Math.min(80, folio.zIndex)),
        isolation: 'isolate',
        backgroundColor: 'var(--folio-bg)',
        boxShadow: isDropTarget
          ? '0 0 0 2px var(--accent-seal), 0 0 0 5px var(--accent-seal-ring)'
          : isSelected
            ? `0 0 0 1.5px var(--accent-seal), 0 8px 28px color-mix(in oklch, var(--shadow-base) 18%, transparent)${collapsedDeckShadow}`
            : `inset 0 0 0 1px color-mix(in oklch, var(--folio-border) 58%, transparent), inset 0 1px 0 var(--elevated-inner-rim), 0 6px 24px color-mix(in oklch, var(--shadow-base) 11%, transparent)${collapsedDeckShadow}`,
        transition: isMoving
          ? 'none'
          : 'box-shadow 140ms var(--ease-out-silk), width 160ms var(--ease-out-silk), height 160ms var(--ease-out-silk)'
      }}
    >
      {/* Header bar — drag header to move group; double-click empty header bar to collapse/expand */}
      <div
        className="flex cursor-move items-center justify-between gap-2 px-3"
        style={{
          height: CURE_CONSTANTS.FOLIO_HEADER_HEIGHT,
          borderBottom: folio.isCollapsed
            ? undefined
            : '1px solid color-mix(in oklch, var(--folio-border) 34%, transparent)',
          transform: labelScale !== 1 ? `scale(${labelScale})` : undefined,
          transformOrigin: 'left center'
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || tool === 'grab') return;
          if ((e.target as HTMLElement).closest('button, input')) return;
          onStartDrag(e, folio.id);
        }}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, input, [data-folio-title]')) return;
          e.stopPropagation();
          toggleCollapsed();
        }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            title={folio.isCollapsed ? '展开分组' : '折叠分组'}
            aria-label={folio.isCollapsed ? `展开分组 ${folio.title}` : `折叠分组 ${folio.title}`}
            aria-expanded={!folio.isCollapsed}
            className="cure-wash flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-ink-muted hover:text-ink"
            onClick={(e) => {
              e.stopPropagation();
              toggleCollapsed();
            }}
          >
            {folio.isCollapsed ? (
              <ChevronRight size={14} strokeWidth={1.65} />
            ) : (
              <ChevronDown size={14} strokeWidth={1.65} />
            )}
          </button>

          <span
            aria-hidden="true"
            className="h-2 w-2 shrink-0 rounded-full"
            style={{
              backgroundColor: folio.tint === 'default' ? 'var(--ink-faint)' : 'var(--folio-border)'
            }}
          />

          {editingTitle ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => {
                setEditingTitle(false);
                updateFolio(
                  folio.id,
                  { title: draft.trim() || '未命名分组' },
                  { recordUndo: true, label: '重命名分组' }
                );
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing)
                  (e.target as HTMLInputElement).blur();
                if (e.key === 'Escape') {
                  setDraft(folio.title);
                  setEditingTitle(false);
                }
              }}
              className="min-w-0 flex-1 rounded-[var(--radius-xs)] bg-paper px-1.5 py-0.5 text-[13px] font-semibold text-ink"
            />
          ) : (
            <span
              data-folio-title="true"
              className="truncate text-[13px] font-semibold text-ink/90"
              onDoubleClick={(e) => {
                e.stopPropagation();
                setDraft(folio.title);
                setEditingTitle(true);
              }}
            >
              {folio.title}
            </span>
          )}

          <span className="cure-tabular shrink-0 rounded-full border border-[var(--hairline)] bg-paper/75 px-2 py-0.5 text-[12px] font-medium text-ink-muted">
            {folio.isCollapsed ? `${childCount} 张卡片` : childCount}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/folio:opacity-100 group-focus-within/folio:opacity-100">
          {!folio.isCollapsed && (
            <button
              type="button"
              title="贴合内部卡片"
              aria-label={`贴合分组 ${folio.title} 内部卡片`}
              className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-ink-muted"
              onClick={(e) => {
                e.stopPropagation();
                fitFolioToChildren(folio.id);
              }}
            >
              <Maximize2 size={12.5} strokeWidth={1.65} />
            </button>
          )}
          <button
            type="button"
            title="解散分组（保留内部卡片）"
            aria-label={`解散分组 ${folio.title}`}
            className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-ink-muted hover:text-[var(--sem-danger)]"
            onClick={(e) => {
              e.stopPropagation();
              removeFolios([folio.id]);
            }}
          >
            <X size={13} strokeWidth={1.65} />
          </button>
        </div>
      </div>

      {/* Bottom-right resize grip */}
      {!folio.isCollapsed && (
        <div
          className="absolute right-0 bottom-0 h-4 w-4 cursor-nwse-resize"
          onPointerDown={(e) => {
            e.stopPropagation();
            onStartResize(e, folio.id);
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            fitFolioToChildren(folio.id);
          }}
        />
      )}
    </div>
  );
});

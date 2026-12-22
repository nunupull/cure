import { memo, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Maximize2, X } from 'lucide-react';
import { CURE_CONSTANTS, type Folio } from '@cure/core';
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

  const baseHeight = effectiveFolioHeight(folio);
  const width = folio.isCollapsed ? folio.width : Math.max(folio.width, minWidth ?? 0);
  const height = folio.isCollapsed ? baseHeight : Math.max(baseHeight, minHeight ?? 0);
  // Subtle inverse-scale clamping so chapter headings remain readable when zoomed far out
  const labelScale = zoom < 0.6 ? Math.min(2.4, 0.6 / Math.max(zoom, 0.1)) : 1;

  return (
    <div
      ref={boxRef}
      data-folio-id={folio.id}
      data-tint={folio.tint}
      className="group/folio absolute rounded-[16px] select-none"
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
            ? '0 0 0 1.5px var(--accent-seal), 0 8px 28px oklch(0.05 0.004 72 / 0.16)'
            : 'inset 0 0 0 1px color-mix(in oklch, var(--folio-border) 55%, transparent), inset 0 1px 0 color-mix(in oklch, white 7%, transparent), 0 6px 24px oklch(0.05 0.004 72 / 0.10)',
        transition: isMoving ? 'none' : 'box-shadow 140ms var(--ease-out-silk), height 160ms var(--ease-out-silk)'
      }}
    >
      {/* Header bar — drag header to move group; dragging empty group interior pans whiteboard */}
      <div
        className="flex cursor-move items-center justify-between gap-2 px-3.5"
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
      >
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            title={folio.isCollapsed ? '展开分组' : '折叠分组'}
            className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-ink-muted hover:text-ink"
            onClick={(e) => {
              e.stopPropagation();
              updateFolio(folio.id, { isCollapsed: !folio.isCollapsed }, { recordUndo: true, label: '折叠分组' });
            }}
          >
            {folio.isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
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
                updateFolio(folio.id, { title: draft.trim() || '未命名分组' }, { recordUndo: true, label: '重命名分组' });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) (e.target as HTMLInputElement).blur();
                if (e.key === 'Escape') {
                  setDraft(folio.title);
                  setEditingTitle(false);
                }
              }}
              className="rounded-[var(--radius-xs)] bg-paper px-1.5 py-0.5 text-[13px] font-semibold tracking-[-0.01em] text-ink"
            />
          ) : (
            <span
              className="truncate text-[13px] font-semibold tracking-[-0.01em] text-ink/90"
              onDoubleClick={(e) => {
                e.stopPropagation();
                setDraft(folio.title);
                setEditingTitle(true);
              }}
            >
              {folio.title}
            </span>
          )}

          <span className="cure-tabular rounded-full border border-[var(--hairline)] bg-paper/70 px-1.5 py-0.25 text-[10.5px] font-medium text-ink-muted">
            {childCount}
          </span>
        </div>

        <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover/folio:opacity-100">
          {!folio.isCollapsed && (
            <button
              type="button"
              title="贴合内部卡片"
              className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-ink-muted"
              onClick={(e) => {
                e.stopPropagation();
                fitFolioToChildren(folio.id);
              }}
            >
              <Maximize2 size={12.5} />
            </button>
          )}
          <button
            type="button"
            title="解散分组（保留内部卡片）"
            className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-ink-muted hover:text-[var(--sem-danger)]"
            onClick={(e) => {
              e.stopPropagation();
              removeFolios([folio.id]);
            }}
          >
            <X size={13} />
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

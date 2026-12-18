import { memo, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Maximize2, X } from 'lucide-react';
import { CURE_CONSTANTS, type Folio } from '@cure/core';
import { activeDragStore, dragMetaStore, inertDragStore } from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import { effectiveFolioHeight, useVaultStore } from '../../store/vaultStore';

interface FolioGroupProps {
  folio: Folio;
  childCount: number;
  zoom: number;
  onStartDrag: (e: React.PointerEvent, folioId: string) => void;
  onStartResize: (e: React.PointerEvent, folioId: string) => void;
}

export const FolioGroup = memo(function FolioGroup({
  folio,
  childCount,
  zoom,
  onStartDrag,
  onStartResize
}: FolioGroupProps) {
  const updateFolio = useVaultStore((s) => s.updateFolio);
  const fitFolioToChildren = useVaultStore((s) => s.fitFolioToChildren);
  const removeFolios = useVaultStore((s) => s.removeFolios);

  const isSelected = useUiStore((s) => s.selectedFolioIds.has(folio.id));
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

  const height = effectiveFolioHeight(folio);
  // Subtle inverse-scale clamping so chapter headings remain readable when zoomed far out
  const labelScale = zoom < 0.6 ? Math.min(2.4, 0.6 / Math.max(zoom, 0.1)) : 1;

  return (
    <div
      ref={boxRef}
      data-folio-id={folio.id}
      data-tint={folio.tint}
      className="group/folio absolute rounded-[var(--radius-lg)] select-none"
      style={{
        transform: `translate(${folio.x}px, ${folio.y}px)`,
        width: folio.width,
        height,
        zIndex: Math.max(1, Math.min(80, folio.zIndex)),
        isolation: 'isolate',
        backgroundColor: 'var(--folio-bg)',
        boxShadow: isDropTarget
          ? '0 0 0 2px var(--accent-seal), 0 0 0 5px var(--accent-seal-ring)'
          : isSelected
            ? '0 0 0 1.5px var(--accent-seal)'
            : 'inset 0 0 0 1px var(--folio-border)',
        transition: isMoving ? 'none' : 'box-shadow 140ms var(--ease-out-silk)'
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        if ((e.target as HTMLElement).closest('button, input')) return;
        onStartDrag(e, folio.id);
      }}
    >
      {/* Header bar */}
      <div
        className="flex items-center justify-between gap-2 px-3"
        style={{
          height: CURE_CONSTANTS.FOLIO_HEADER_HEIGHT,
          transform: labelScale !== 1 ? `scale(${labelScale})` : undefined,
          transformOrigin: 'left center'
        }}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            title={folio.isCollapsed ? '展开章节' : '折叠章节'}
            className="cure-wash flex h-6 w-6 items-center justify-center rounded-[var(--radius-xs)] text-ink-secondary"
            onClick={(e) => {
              e.stopPropagation();
              updateFolio(folio.id, { isCollapsed: !folio.isCollapsed }, { recordUndo: true, label: '折叠分组' });
            }}
          >
            {folio.isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          </button>

          {editingTitle ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => {
                setEditingTitle(false);
                updateFolio(folio.id, { title: draft.trim() || '未命名章节' }, { recordUndo: true, label: '重命名章节' });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) (e.target as HTMLInputElement).blur();
                if (e.key === 'Escape') {
                  setDraft(folio.title);
                  setEditingTitle(false);
                }
              }}
              className="rounded-[var(--radius-xs)] bg-paper px-1.5 py-0.5 text-[13.5px] font-semibold text-ink"
            />
          ) : (
            <span
              className="truncate text-[13.5px] font-semibold text-ink-secondary"
              onDoubleClick={(e) => {
                e.stopPropagation();
                setDraft(folio.title);
                setEditingTitle(true);
              }}
            >
              {folio.title}
            </span>
          )}

          <span className="cure-tabular rounded-full bg-paper/65 px-1.5 py-0.5 text-[11px] text-ink-muted">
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

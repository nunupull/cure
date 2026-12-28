import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Pencil, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { extractSubDeskTargetId } from '@cure/core';
import { undoStack, useVaultStore } from '../store/vaultStore';
import { DeskInlineRenameInput, useDeskTabMenuStore } from './desk/deskTabMenuStore';

export { DeskInlineRenameInput, useDeskTabMenuStore };

export function DeskTabContextMenu() {
  const target = useDeskTabMenuStore((s) => s.menuTarget);
  const startRename = useDeskTabMenuStore((s) => s.startRename);
  const closeMenu = useDeskTabMenuStore((s) => s.closeMenu);

  const desks = useVaultStore((s) => s.desks);
  const leaves = useVaultStore((s) => s.leaves);
  const placements = useVaultStore((s) => s.placements);
  const deleteDesk = useVaultStore((s) => s.deleteDesk);

  const [confirmingPortalDelete, setConfirmingPortalDelete] = useState(false);

  useEffect(() => {
    setConfirmingPortalDelete(false);
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closeMenu();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [target, closeMenu]);

  const portalRefCount = useMemo(() => {
    if (!target) return 0;
    const portalLeafIds = new Set<string>();
    for (const l of leaves.values()) {
      if (l.deletedAtHlc === null && extractSubDeskTargetId(l) === target.deskId) {
        portalLeafIds.add(l.id);
      }
    }
    if (portalLeafIds.size === 0) return 0;
    let count = 0;
    for (const p of placements.values()) {
      if (p.deletedAtHlc === null && p.deskId !== target.deskId && portalLeafIds.has(p.leafId)) {
        count += 1;
      }
    }
    return count;
  }, [target, leaves, placements]);

  if (!target) return null;
  const desk = desks.get(target.deskId);
  if (!desk) return null;

  const canDelete = desks.size > 1;
  const viewW = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewH = typeof window !== 'undefined' ? window.innerHeight : 800;
  const left = Math.max(8, Math.min(viewW - 236, target.clientX));
  const top = Math.max(8, Math.min(viewH - 160, target.clientY));

  const executeDelete = (): void => {
    const title = desk.title || '未命名白板';
    closeMenu();
    deleteDesk(desk.id);
    toast(`已删除白板「${title}」`, {
      action: {
        label: '撤销',
        onClick: () => {
          undoStack.undo();
          toast.success(`已恢复白板「${title}」`);
        }
      }
    });
  };

  return (
    <div
      className="fixed inset-0"
      style={{ zIndex: 'var(--z-popover)' }}
      onPointerDown={(e) => { if (e.target === e.currentTarget) closeMenu(); }}
      onContextMenu={(e) => { e.preventDefault(); closeMenu(); }}
    >
      <div
        role="menu"
        aria-label="白板管理菜单"
        className="cure-elevated cure-pop-in fixed w-56 rounded-[var(--radius-md)] p-1.5 text-[12.5px] shadow-xl"
        style={{ left, top }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          role="menuitem"
          onClick={() => startRename(desk.id)}
          className="cure-wash flex w-full items-center gap-2 rounded-[var(--radius-xs)] px-2.5 py-1.5 text-left text-ink"
        >
          <Pencil size={13.5} className="text-ink-muted" />
          <span>重命名白板</span>
        </button>

        {confirmingPortalDelete ? (
          <div className="mt-1 rounded-[var(--radius-xs)] bg-[var(--sem-danger-soft)] p-2 text-[12px]">
            <div className="flex items-start gap-1.5 font-medium text-[var(--sem-danger)]">
              <AlertTriangle size={13.5} className="mt-0.5 shrink-0" />
              <span>已被 {portalRefCount} 张子白板入口引用，确认删除？</span>
            </div>
            <div className="mt-2 flex items-center justify-end gap-1">
              <button type="button" onClick={() => setConfirmingPortalDelete(false)} className="cure-wash rounded-[var(--radius-xs)] px-2 py-0.5 text-ink-secondary">
                取消
              </button>
              <button type="button" onClick={executeDelete} className="rounded-[var(--radius-xs)] bg-[var(--sem-danger)] px-2.5 py-0.5 font-medium text-white">
                确认删除
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            role="menuitem"
            disabled={!canDelete}
            onClick={() => {
              if (!canDelete) return;
              if (portalRefCount > 0) setConfirmingPortalDelete(true);
              else executeDelete();
            }}
            className="cure-wash flex w-full items-center justify-between gap-2 rounded-[var(--radius-xs)] px-2.5 py-1.5 text-left text-[var(--sem-danger)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span className="flex items-center gap-2">
              <Trash2 size={13.5} />
              <span>删除白板</span>
            </span>
            {!canDelete && <span className="text-[12px] text-ink-faint">需保留 1 个</span>}
          </button>
        )}
      </div>
    </div>
  );
}

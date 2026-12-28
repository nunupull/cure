import { useEffect, useMemo, useRef, useState } from 'react';
import { FolderPlus, Layers, LayoutDashboard, StickyNote } from 'lucide-react';
import { canEmbedSubDesk } from '@cure/core';
import { useVaultStore } from '../../store/vaultStore';
import {
  createSubDeskAndPlacePortal,
  embedExistingSubDeskPortal,
  ensureAllNonBenchDesksLoaded
} from './subDeskActions';

export interface DeskContextMenuTarget {
  clientX: number;
  clientY: number;
  worldX: number;
  worldY: number;
}

export interface DeskContextMenuProps {
  deskId: string;
  target: DeskContextMenuTarget | null;
  onClose: () => void;
  onCreateLeaf: (worldX: number, worldY: number) => void;
  onCreateFolio: (worldX: number, worldY: number) => void;
}

export function DeskContextMenu({
  deskId,
  target,
  onClose,
  onCreateLeaf,
  onCreateFolio
}: DeskContextMenuProps) {
  const desks = useVaultStore((s) => s.desks);
  const placements = useVaultStore((s) => s.placements);
  const leaves = useVaultStore((s) => s.leaves);

  const [creatingSubDesk, setCreatingSubDesk] = useState(false);
  const [subDeskTitle, setSubDeskTitle] = useState('');
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!target) {
      setCreatingSubDesk(false);
      setSubDeskTitle('');
      return;
    }
    void ensureAllNonBenchDesksLoaded();
    const onPointerDown = (e: PointerEvent): void => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [target, onClose]);

  const embeddableDesks = useMemo(() => {
    if (!target) return [];
    return [...desks.values()]
      .filter((d) => d.id !== deskId && d.deletedAtHlc === null && !d.id.startsWith('bench-desk-'))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((d) => ({
        desk: d,
        check: canEmbedSubDesk({
          hostDeskId: deskId,
          targetDeskId: d.id,
          desks: desks.values(),
          placements: placements.values(),
          leavesById: leaves
        })
      }));
  }, [target, deskId, desks, placements, leaves]);

  if (!target) return null;

  const clampedLeft =
    typeof window !== 'undefined' ? Math.min(target.clientX, window.innerWidth - 248) : target.clientX;
  const clampedTop =
    typeof window !== 'undefined' ? Math.min(target.clientY, window.innerHeight - 280) : target.clientY;

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="白板操作菜单"
      className="cure-elevated cure-pop-in cure-no-print fixed w-56 rounded-[12px] p-1 text-[12.5px] shadow-xl"
      style={{
        left: Math.max(8, clampedLeft),
        top: Math.max(8, clampedTop),
        zIndex: 'var(--z-popover)'
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onCreateLeaf(target.worldX, target.worldY);
          onClose();
        }}
        className="cure-wash flex w-full items-center justify-between rounded-[8px] px-2.5 py-1.5 text-left text-ink"
      >
        <span className="flex items-center gap-2">
          <StickyNote size={13.5} strokeWidth={1.65} className="text-ink-muted" />
          <span>新建卡片</span>
        </span>
        <span className="ui-protocol-badge text-ink-muted">N</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => {
          onCreateFolio(target.worldX, target.worldY);
          onClose();
        }}
        className="cure-wash flex w-full items-center justify-between rounded-[8px] px-2.5 py-1.5 text-left text-ink"
      >
        <span className="flex items-center gap-2">
          <FolderPlus size={13.5} strokeWidth={1.65} className="text-ink-muted" />
          <span>新建分组</span>
        </span>
        <span className="ui-protocol-badge text-ink-muted">F</span>
      </button>

      <div className="my-1 h-px bg-[var(--hairline)]" />

      {!creatingSubDesk ? (
        <button
          type="button"
          role="menuitem"
          onClick={() => setCreatingSubDesk(true)}
          className="cure-wash flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left font-medium text-ink"
        >
          <Layers size={13.5} strokeWidth={1.65} className="text-[var(--accent-indigo)]" />
          <span>新建子白板</span>
        </button>
      ) : (
        <form
          className="flex flex-col gap-1.5 p-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            createSubDeskAndPlacePortal({
              hostDeskId: deskId,
              title: subDeskTitle.trim() || '新子白板',
              x: target.worldX - 156,
              y: target.worldY - 72
            });
            onClose();
          }}
        >
          <input
            autoFocus
            type="text"
            value={subDeskTitle}
            onChange={(e) => setSubDeskTitle(e.target.value)}
            placeholder="输入子白板名称…"
            className="w-full rounded-[4px] border border-[var(--hairline-strong)] bg-paper px-2 py-1 text-[12px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-indigo)] focus:outline-none"
          />
          <div className="flex items-center justify-end gap-1">
            <button
              type="button"
              onClick={() => setCreatingSubDesk(false)}
              className="cure-wash rounded-[4px] px-2 py-0.5 text-[12px] text-ink-muted"
            >
              取消
            </button>
            <button
              type="submit"
              className="rounded-[4px] bg-[var(--accent-indigo)] px-2.5 py-0.5 text-[12px] font-medium text-white"
            >
              放入
            </button>
          </div>
        </form>
      )}

      {embeddableDesks.length > 0 && (
        <div className="mt-1 border-t border-[var(--hairline)] pt-1">
          <div className="px-2.5 py-1 text-[12px] font-medium text-ink-muted">嵌入已有白板</div>
          <div className="max-h-36 overflow-y-auto">
            {embeddableDesks.map(({ desk, check }) => (
              <button
                key={desk.id}
                type="button"
                role="menuitem"
                disabled={!check.ok}
                onClick={() => {
                  void embedExistingSubDeskPortal({
                    hostDeskId: deskId,
                    targetDeskId: desk.id,
                    x: target.worldX - 156,
                    y: target.worldY - 72
                  });
                  onClose();
                }}
                className="cure-wash flex w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-1 text-left text-[12px] text-ink-secondary disabled:cursor-not-allowed disabled:opacity-45"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <LayoutDashboard size={12.5} strokeWidth={1.65} className="shrink-0 text-ink-muted" />
                  <span className="truncate">{desk.title}</span>
                </span>
                {!check.ok && check.reason === 'cycle' && (
                  <span className="shrink-0 rounded-[4px] bg-sunken px-1.5 py-0.5 text-[12px] text-ink-faint">
                    上级
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

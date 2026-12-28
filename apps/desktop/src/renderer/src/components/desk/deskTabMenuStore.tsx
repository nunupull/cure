import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useVaultStore } from '../../store/vaultStore';

export interface DeskTabMenuState {
  renamingDeskId: string | null;
  menuTarget: { deskId: string; clientX: number; clientY: number } | null;
  startRename: (deskId: string) => void;
  stopRename: () => void;
  openMenu: (deskId: string, clientX: number, clientY: number) => void;
  closeMenu: () => void;
}

export const useDeskTabMenuStore = create<DeskTabMenuState>((set) => ({
  renamingDeskId: null,
  menuTarget: null,
  startRename: (deskId) => set({ renamingDeskId: deskId, menuTarget: null }),
  stopRename: () => set({ renamingDeskId: null }),
  openMenu: (deskId, clientX, clientY) => set({ menuTarget: { deskId, clientX, clientY } }),
  closeMenu: () => set({ menuTarget: null })
}));

export function DeskInlineRenameInput({
  deskId,
  initialTitle,
  className = ''
}: {
  deskId: string;
  initialTitle: string;
  className?: string;
}) {
  const renameDesk = useVaultStore((s) => s.renameDesk);
  const stopRename = useDeskTabMenuStore((s) => s.stopRename);
  const [draft, setDraft] = useState(initialTitle);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setDraft(initialTitle);
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [deskId, initialTitle]);

  const commit = (): void => {
    renameDesk(deskId, draft.trim() || '未命名白板');
    stopRename();
  };

  return (
    <input
      ref={inputRef}
      value={draft}
      aria-label="重命名白板"
      onChange={(e) => setDraft(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          stopRename();
        }
      }}
      className={`min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--accent-seal)] bg-paper px-1.5 py-0.5 text-[12.5px] font-medium text-ink focus-visible:outline-none ${className}`}
    />
  );
}

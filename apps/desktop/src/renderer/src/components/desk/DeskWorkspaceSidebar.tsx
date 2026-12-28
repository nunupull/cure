import {
  BookMarked,
  CalendarDays,
  LayoutDashboard,
  Library,
  MoreHorizontal,
  Plus,
  Table2
} from 'lucide-react';
import { formatDaybookDate } from '@cure/core';
import { useUiStore, type PrimaryPage } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';
import { DeskInlineRenameInput, useDeskTabMenuStore } from './deskTabMenuStore';

export function DeskWorkspaceSidebar({
  width,
  resizing,
  onStartResize,
  onResetWidth
}: {
  width: number;
  resizing: boolean;
  onStartResize: (e: React.PointerEvent<HTMLDivElement>) => void;
  onResetWidth: () => void;
}) {
  const desks = useVaultStore((s) => s.desks);
  const sourceCount = useVaultStore((s) => s.sources.size);
  const createDesk = useVaultStore((s) => s.createDesk);

  const page = useUiStore((s) => s.page);
  const setPage = useUiStore((s) => s.setPage);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const setDaybookDate = useUiStore((s) => s.setDaybookDate);
  const modules = useUiStore((s) => s.modules);

  const renamingDeskId = useDeskTabMenuStore((s) => s.renamingDeskId);
  const startRename = useDeskTabMenuStore((s) => s.startRename);
  const openMenu = useDeskTabMenuStore((s) => s.openMenu);

  const secondaryNav: Array<{
    id: Exclude<PrimaryPage, 'desk'>;
    label: string;
    icon: typeof BookMarked;
  }> = [];
  if (modules.reading || sourceCount > 0 || page === 'reading') {
    secondaryNav.push({ id: 'reading', label: '书摘', icon: BookMarked });
  }
  secondaryNav.push({ id: 'library', label: '全部卡片', icon: Library });
  if (modules.daybook || page === 'daybook') {
    secondaryNav.push({ id: 'daybook', label: '日记', icon: CalendarDays });
  }
  if (modules.ledger || page === 'ledger') {
    secondaryNav.push({ id: 'ledger', label: '表格', icon: Table2 });
  }

  return (
    <aside
      data-testid="cure-sidebar"
      style={{ width }}
      className="cure-no-print cure-focus-fade relative flex shrink-0 flex-col border-r border-[var(--hairline)] bg-shell px-2 py-2.5 select-none"
    >
      <div className="mb-1.5 flex items-center justify-between px-2.5 text-[12px] font-medium tracking-wider text-ink-muted uppercase">
        <span>白板</span>
        <button
          type="button"
          title="新建白板"
          aria-label="新建白板"
          onClick={() => {
            const d = createDesk('未命名白板');
            openDesk(d.id);
            startRename(d.id);
          }}
          className="cure-wash rounded-[4px] p-0.5 text-ink-muted"
        >
          <Plus size={13} strokeWidth={1.65} />
        </button>
      </div>

      <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto">
        {[...desks.values()]
          .sort((a, b) => a.createdAt - b.createdAt)
          .map((d) => {
            const active = page === 'desk' && activeDeskId === d.id;
            const isRenaming = renamingDeskId === d.id;
            return (
              <div
                key={d.id}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openMenu(d.id, e.clientX, e.clientY);
                }}
                className="cure-wash group flex items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-[13px]"
                style={{
                  backgroundColor: active ? 'var(--wash-hover)' : undefined,
                  color: active ? 'var(--ink-primary)' : 'var(--ink-secondary)',
                  fontWeight: active ? 500 : 400
                }}
              >
                <LayoutDashboard
                  size={14}
                  strokeWidth={1.65}
                  className="shrink-0"
                  style={{ color: active ? 'var(--accent-seal)' : 'var(--ink-muted)' }}
                />
                {isRenaming ? (
                  <DeskInlineRenameInput deskId={d.id} initialTitle={d.title} />
                ) : (
                  <button
                    type="button"
                    onClick={() => openDesk(d.id)}
                    onDoubleClick={() => startRename(d.id)}
                    className="min-w-0 flex-1 truncate text-left"
                  >
                    {d.title}
                  </button>
                )}
                {!isRenaming && (
                  <button
                    type="button"
                    title="重命名或删除白板"
                    aria-label={`管理白板 ${d.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      openMenu(d.id, r.left, r.bottom + 4);
                    }}
                    className="rounded-[4px] p-0.5 text-ink-faint opacity-0 hover:bg-[var(--wash-hover)] hover:text-ink group-hover:opacity-100 group-focus-within:opacity-100"
                  >
                    <MoreHorizontal size={13} strokeWidth={1.65} />
                  </button>
                )}
              </div>
            );
          })}
      </nav>

      <div className="mt-2 flex flex-col gap-0.5 border-t border-[var(--hairline)] pt-2">
        {secondaryNav.map((nav) => {
          const Icon = nav.icon;
          const active = page === nav.id;
          return (
            <button
              key={nav.id}
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={() => {
                if (nav.id === 'daybook') setDaybookDate(formatDaybookDate(new Date()));
                setPage(nav.id);
              }}
              className="cure-wash flex items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-[12.5px] font-medium"
              style={{
                backgroundColor: active ? 'var(--wash-hover)' : undefined,
                color: active ? 'var(--ink-primary)' : 'var(--ink-muted)'
              }}
            >
              <Icon
                size={14}
                strokeWidth={1.65}
                style={{ color: active ? 'var(--accent-seal)' : undefined }}
              />
              <span>{nav.label}</span>
            </button>
          );
        })}
      </div>

      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整侧边栏宽度"
        data-testid="cure-sidebar-resizer"
        onPointerDown={onStartResize}
        onDoubleClick={onResetWidth}
        className="group absolute top-0 -right-[3px] bottom-0 z-10 w-[6px] cursor-col-resize"
      >
        <div
          className="mx-auto h-full w-[2px] transition-colors group-hover:bg-[var(--hairline-strong)]"
          style={{ backgroundColor: resizing ? 'var(--accent-seal)' : undefined }}
        />
      </div>
    </aside>
  );
}

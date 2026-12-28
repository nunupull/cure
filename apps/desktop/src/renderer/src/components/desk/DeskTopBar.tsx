import {
  BookOpen,
  Columns2,
  LayoutDashboard,
  Network,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Share2,
  Smartphone,
  Sparkles,
  X
} from 'lucide-react';
import type { ViewMode } from '@cure/core';
import type { SyncState } from '@cure/sync-protocol';
import { useUiStore } from '../../store/uiStore';
import { useVaultStore } from '../../store/vaultStore';
import { CureLogo } from '../CureLogo';
import { DeskInlineRenameInput, useDeskTabMenuStore } from './deskTabMenuStore';

export function DeskTopBar({
  lastSingleMode,
  mobilePairOpen,
  setMobilePairOpen,
  hasSyncTarget,
  syncState,
  onCloseDeskTab
}: {
  lastSingleMode: 'desk' | 'manuscript';
  mobilePairOpen: boolean;
  setMobilePairOpen: (open: boolean) => void;
  hasSyncTarget: boolean;
  syncState: SyncState;
  onCloseDeskTab: (deskId: string) => void;
}) {
  const desks = useVaultStore((s) => s.desks);
  const outboxCount = useVaultStore((s) => s.outboxCount);
  const createDesk = useVaultStore((s) => s.createDesk);

  const page = useUiStore((s) => s.page);
  const tabs = useUiStore((s) => s.tabs);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const viewMode = useUiStore((s) => s.viewMode);
  const setViewMode = useUiStore((s) => s.setViewMode);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const openCommandPalette = useUiStore((s) => s.openCommandPalette);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const assistantOpen = useUiStore((s) => s.assistantOpen);
  const setAssistantOpen = useUiStore((s) => s.setAssistantOpen);
  const modules = useUiStore((s) => s.modules);

  const renamingDeskId = useDeskTabMenuStore((s) => s.renamingDeskId);
  const startRename = useDeskTabMenuStore((s) => s.startRename);
  const openTabMenu = useDeskTabMenuStore((s) => s.openMenu);

  const primaryModes: Array<{ id: ViewMode; label: string; icon: typeof LayoutDashboard; hint: string }> = [
    { id: 'desk', label: '白板', icon: LayoutDashboard, hint: 'Ctrl+1' },
    { id: 'manuscript', label: '笔记', icon: BookOpen, hint: 'Ctrl+3' }
  ];
  if (modules.mindmap || viewMode === 'mindmap') {
    primaryModes.push({ id: 'mindmap', label: '脑图', icon: Network, hint: 'Ctrl+4' });
  }
  if (modules.graph || viewMode === 'graph') {
    primaryModes.push({ id: 'graph', label: '图谱', icon: Share2, hint: 'Ctrl+5' });
  }

  return (
    <header
      className="cure-no-print cure-focus-fade flex h-[var(--topbar-height)] shrink-0 items-center justify-between gap-3 border-b border-[var(--hairline)] bg-shell px-2.5 select-none"
      style={{ zIndex: 'var(--z-chrome)' }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <button
          type="button"
          title="显示/隐藏侧边栏 (Ctrl+\)"
          aria-label="显示/隐藏侧边栏"
          aria-expanded={sidebarOpen}
          onClick={toggleSidebar}
          className="cure-wash flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-ink-secondary"
        >
          <PanelLeft size={16} strokeWidth={1.65} />
        </button>

        <div className="mr-1 flex shrink-0 items-center gap-1.5 pr-1">
          <CureLogo size={18} />
          <span className="text-[13.5px] font-semibold tracking-tight text-ink">Cure</span>
        </div>

        <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
          {tabs.map((tab) => {
            const d = desks.get(tab.deskId);
            if (!d) return null;
            const active = page === 'desk' && activeDeskId === tab.deskId;
            const isRenaming = renamingDeskId === d.id;
            return (
              <div
                key={tab.id}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openTabMenu(d.id, e.clientX, e.clientY);
                }}
                className="group flex max-w-[190px] shrink-0 items-center gap-1 rounded-[var(--radius-sm)] px-2.5 py-1 text-[12.5px] transition-colors"
                style={{
                  backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                  color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                  boxShadow: active ? 'inset 0 0 0 1px var(--hairline)' : undefined
                }}
              >
                {isRenaming ? (
                  <DeskInlineRenameInput deskId={d.id} initialTitle={d.title} />
                ) : (
                  <button
                    type="button"
                    title="双击重命名，右键打开管理菜单"
                    className="min-w-0 flex-1 truncate text-left font-medium"
                    onClick={() => openDesk(tab.deskId)}
                    onDoubleClick={() => startRename(d.id)}
                  >
                    {d.title}
                  </button>
                )}
                {tabs.length > 1 && !isRenaming && (
                  <button
                    type="button"
                    aria-label={`关闭 ${d.title}`}
                    className="rounded p-0.5 text-ink-faint opacity-0 hover:bg-[var(--wash-hover)] hover:text-ink group-hover:opacity-100 group-focus-within:opacity-100"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseDeskTab(tab.deskId);
                    }}
                  >
                    <X size={11.5} />
                  </button>
                )}
              </div>
            );
          })}
          <button
            type="button"
            title="新建白板"
            aria-label="新建白板"
            onClick={() => {
              const d = createDesk('未命名白板');
              openDesk(d.id);
            }}
            className="cure-wash flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-ink-muted"
          >
            <Plus size={14} />
          </button>
        </div>
      </div>

      {page === 'desk' && (
        <div className="flex shrink-0 items-center gap-1">
          <div role="group" aria-label="视图模式" className="flex items-center rounded-[var(--radius-sm)] bg-sunken p-0.5">
            {primaryModes.map((m) => {
              const Icon = m.icon;
              const active = viewMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={active}
                  title={`${m.label} (${m.hint})`}
                  onClick={() => setViewMode(m.id)}
                  className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 text-[12px] font-medium transition-colors duration-100"
                  style={{
                    backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                    color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                    boxShadow: active ? '0 1px 2px oklch(0.18 0.01 72 / 0.12)' : undefined
                  }}
                >
                  <Icon size={13.5} strokeWidth={1.7} style={{ color: active ? 'var(--accent-seal)' : undefined }} />
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>
          <button
            type="button"
            aria-label="左右分屏对照"
            aria-pressed={viewMode === 'split'}
            title="左右分屏对照 (Ctrl+2)"
            onClick={() => setViewMode(viewMode === 'split' ? lastSingleMode : 'split')}
            className="cure-wash flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-ink-muted"
            style={{
              backgroundColor: viewMode === 'split' ? 'var(--wash-hover)' : undefined,
              color: viewMode === 'split' ? 'var(--accent-seal)' : undefined
            }}
          >
            <Columns2 size={14.5} strokeWidth={1.65} />
          </button>
        </div>
      )}

      <div className="flex flex-1 items-center justify-end gap-1">
        <button
          type="button"
          title="搜索与命令 (Ctrl+K)"
          aria-label="搜索与命令"
          onClick={() => openCommandPalette('global')}
          className="cure-wash flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-ink-secondary"
        >
          <Search size={14.5} strokeWidth={1.65} />
        </button>

        <button
          type="button"
          title="手机扫码直连"
          aria-label="手机扫码直连"
          aria-pressed={mobilePairOpen}
          onClick={() => setMobilePairOpen(true)}
          className="cure-wash flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-ink-secondary"
          style={{
            backgroundColor: mobilePairOpen ? 'var(--wash-hover)' : undefined,
            color: mobilePairOpen ? 'var(--accent-seal)' : undefined
          }}
        >
          <Smartphone size={14.5} strokeWidth={1.65} />
        </button>

        <button
          type="button"
          title="AI 助手 (Ctrl+J)"
          aria-label="AI 助手"
          aria-pressed={assistantOpen}
          onClick={() => {
            const next = !assistantOpen;
            setAssistantOpen(next);
            if (next) setInspectorLeafId(null);
          }}
          className="cure-wash flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-ink-secondary"
          style={{
            backgroundColor: assistantOpen ? 'var(--wash-hover)' : undefined,
            color: assistantOpen ? 'var(--accent-seal)' : undefined
          }}
        >
          <Sparkles size={14} strokeWidth={1.65} />
        </button>

        <button
          type="button"
          title={
            !hasSyncTarget
              ? '同步与设置（仅本机存储）'
              : syncState.status === 'error' || syncState.status === 'warning'
                ? `同步与设置 · ${syncState.lastError ?? '请检查设置'}`
                : syncState.status === 'syncing'
                  ? '同步与设置 · 正在同步…'
                  : outboxCount > 0
                    ? `同步与设置 · 待同步 ${outboxCount} 条`
                    : syncState.status === 'offline'
                      ? '同步与设置 · 离线'
                      : '同步与设置 · 已同步'
          }
          aria-label="同步与设置"
          onClick={() => setSettingsOpen(true)}
          className="cure-wash inline-flex h-7 items-center gap-1 rounded-[var(--radius-sm)] px-1.5 text-[12px] text-ink-secondary"
        >
          <span className="relative inline-flex items-center">
            <Settings size={14.5} strokeWidth={1.65} />
            {hasSyncTarget && (
              <span
                aria-label={`同步状态：${syncState.status}`}
                className="absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-[1.5px] ring-[var(--surface-shell)]"
                style={{
                  backgroundColor:
                    syncState.status === 'error'
                      ? 'var(--sem-danger)'
                      : syncState.status === 'warning' || syncState.status === 'syncing' || outboxCount > 0
                        ? 'var(--sem-warning)'
                        : syncState.status === 'offline'
                          ? 'var(--ink-faint)'
                          : 'var(--sem-success)'
                }}
              />
            )}
          </span>
          {outboxCount > 0 && hasSyncTarget && (
            <span className="cure-tabular text-[12px] text-ink-muted">{outboxCount}</span>
          )}
        </button>
      </div>
    </header>
  );
}

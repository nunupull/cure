import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Toaster } from 'sonner';
import {
  BookMarked,
  BookOpen,
  CalendarDays,
  Columns2,
  Cloud,
  LayoutDashboard,
  Library,
  Link2,
  Moon,
  Network,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Sun,
  Table2,
  Type,
  X
} from 'lucide-react';
import { formatDaybookDate, type ViewMode } from '@cure/core';
import { applyThemeToDom, useUiStore } from './store/uiStore';
import { syncController } from './store/syncClient';
import { undoStack, useVaultStore } from './store/vaultStore';
import { CureLogo } from './components/CureLogo';
import { DeskCanvas } from './components/desk/DeskCanvas';
import { ManuscriptView } from './components/manuscript/ManuscriptView';
import { MindmapView } from './components/mindmap/MindmapView';
import { SplitWorkspace } from './components/split/SplitWorkspace';
import { LeafLibrary } from './components/library/LeafLibrary';
import { DaybookView } from './components/daybook/DaybookView';
import { LedgerView } from './components/ledger/LedgerView';
import { ReadingHub } from './components/reading/ReadingHub';
import { LeafInspectorDrawer } from './components/inspector/LeafInspectorDrawer';
import { CommandPalette } from './components/CommandPalette';
import { SyncSettingsModal } from './components/SyncSettingsModal';

const VIEW_MODES: Array<{ id: ViewMode; label: string; icon: typeof LayoutDashboard }> = [
  { id: 'desk', label: '案台', icon: LayoutDashboard },
  { id: 'split', label: '对览', icon: Columns2 },
  { id: 'manuscript', label: '文卷', icon: BookOpen },
  { id: 'mindmap', label: '脑图', icon: Network }
];

export function App() {
  const ready = useVaultStore((s) => s.ready);
  const bootstrap = useVaultStore((s) => s.bootstrap);
  const desks = useVaultStore((s) => s.desks);
  const outboxCount = useVaultStore((s) => s.outboxCount);
  const syncState = useSyncExternalStore(syncController.subscribe, syncController.getState);
  const createDesk = useVaultStore((s) => s.createDesk);
  const removePlacements = useVaultStore((s) => s.removePlacements);
  const removeFolios = useVaultStore((s) => s.removeFolios);
  const removeThread = useVaultStore((s) => s.removeThread);
  const wrapPlacementsInFolio = useVaultStore((s) => s.wrapPlacementsInFolio);

  const page = useUiStore((s) => s.page);
  const setPage = useUiStore((s) => s.setPage);
  const tabs = useUiStore((s) => s.tabs);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const openDesk = useUiStore((s) => s.openDesk);
  const closeTab = useUiStore((s) => s.closeTab);
  const viewMode = useUiStore((s) => s.viewMode);
  const setViewMode = useUiStore((s) => s.setViewMode);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const readingVoice = useUiStore((s) => s.readingVoice);
  const toggleReadingVoice = useUiStore((s) => s.toggleReadingVoice);
  const openCommandPalette = useUiStore((s) => s.openCommandPalette);
  const closeCommandPalette = useUiStore((s) => s.closeCommandPalette);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const inspectorLeafId = useUiStore((s) => s.inspectorLeafId);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const setDaybookDate = useUiStore((s) => s.setDaybookDate);

  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    void bootstrap().then(() => syncController.hydrate());
  }, [bootstrap]);

  // Safety fallback: if outboxCount increases while signed in, ensure unified 2s auto-sync timer is armed
  useEffect(() => {
    if (outboxCount <= 0 || !syncController.getSession()) return;
    syncController.scheduleAutoSync();
  }, [outboxCount]);

  // Follow OS theme changes when set to `system`
  useLayoutEffect(() => {
    applyThemeToDom(theme);
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (): void => {
      if (useUiStore.getState().theme === 'system') applyThemeToDom('system');
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [theme]);

  // Exit typing focus mode smoothly when mouse moves > 6px
  useEffect(() => {
    const onMove = (e: PointerEvent): void => {
      if (!useUiStore.getState().typingFocus) {
        lastPointerRef.current = { x: e.clientX, y: e.clientY };
        return;
      }
      const prev = lastPointerRef.current;
      if (prev && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 6) {
        useUiStore.getState().setTypingFocus(false);
      }
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => window.removeEventListener('pointermove', onMove);
  }, []);

  // Global keyboard shortcuts (IME-safe and input-safe)
  useEffect(() => {
    const isEditableTarget = (el: EventTarget | null): boolean => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing || e.key === 'Process') return;
      const mod = e.metaKey || e.ctrlKey;
      const ui = useUiStore.getState();

      if (e.key === 'Escape') {
        if (ui.commandPaletteOpen) {
          closeCommandPalette();
          return;
        }
        if (ui.settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        if (ui.focusingPlacementId) {
          ui.setFocusingPlacement(null);
          return;
        }
        if (ui.tool !== 'select') {
          ui.setTool('select');
          return;
        }
        ui.clearSelection();
        return;
      }

      if (mod && (e.key.toLowerCase() === 'o' || e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        openCommandPalette('global');
        return;
      }
      if (mod && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        openCommandPalette('desk');
        return;
      }
      if (mod && e.key === '\\') {
        e.preventDefault();
        toggleSidebar();
        return;
      }
      if (mod && e.key === '1') {
        e.preventDefault();
        setViewMode('desk');
        return;
      }
      if (mod && e.key === '2') {
        e.preventDefault();
        setViewMode('split');
        return;
      }
      if (mod && e.key === '3') {
        e.preventDefault();
        setViewMode('manuscript');
        return;
      }
      if (mod && e.key === '4') {
        e.preventDefault();
        setViewMode('mindmap');
        return;
      }
      if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        setDaybookDate(formatDaybookDate(new Date()));
        setPage('daybook');
        return;
      }
      if (mod && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        setPage('ledger');
        return;
      }
      if (mod && e.key.toLowerCase() === 'w' && !e.shiftKey && ui.activeDeskId) {
        e.preventDefault();
        closeTab(ui.activeDeskId);
        return;
      }

      if (isEditableTarget(e.target)) return;

      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) undoStack.redo();
        else undoStack.undo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'g' && ui.activeDeskId && ui.selectedPlacementIds.size > 0) {
        e.preventDefault();
        wrapPlacementsInFolio(ui.activeDeskId, [...ui.selectedPlacementIds]);
        return;
      }
      if (e.shiftKey && e.key === '!') {
        e.preventDefault();
        ui.requestFitView();
        return;
      }
      if (e.key === ' ' && !e.repeat) {
        e.preventDefault();
        ui.pushTempGrab();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && !mod) {
        if (ui.selectedThreadId) {
          removeThread(ui.selectedThreadId);
          ui.clearSelection();
          return;
        }
        if (ui.selectedPlacementIds.size > 0 || ui.selectedFolioIds.size > 0) {
          removePlacements([...ui.selectedPlacementIds]);
          removeFolios([...ui.selectedFolioIds]);
          ui.clearSelection();
        }
        return;
      }
      if (!mod && !e.altKey && !e.shiftKey) {
        const k = e.key.toLowerCase();
        if (k === 'v') ui.setTool('select');
        else if (k === 'h') ui.setTool('grab');
        else if (k === 'n') ui.setTool('leaf');
        else if (k === 'f') ui.setTool('folio');
        else if (k === 's') ui.setTool('thread-spine');
        else if (k === 'c') ui.setTool('thread-ref');
      }
    };

    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.key === ' ') useUiStore.getState().popTempGrab();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [
    closeCommandPalette,
    closeTab,
    openCommandPalette,
    removeFolios,
    removePlacements,
    removeThread,
    setDaybookDate,
    setPage,
    setSettingsOpen,
    setViewMode,
    toggleSidebar,
    wrapPlacementsInFolio
  ]);

  if (!ready) {
    return <div className="h-full w-full bg-shell" />;
  }

  const resolvedDark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-shell text-ink">
      {/* Top chrome bar */}
      <header
        className="cure-no-print cure-focus-fade flex h-[var(--topbar-height)] shrink-0 items-center justify-between gap-3 border-b border-[var(--hairline)] bg-shell px-2.5 select-none"
        style={{ zIndex: 'var(--z-chrome)' }}
      >
        {/* Left: sidebar toggle + brand + multi-tabs */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            title="显示/隐藏侧边栏 (Ctrl+\)"
            aria-label="显示/隐藏侧边栏"
            onClick={toggleSidebar}
            className="cure-wash flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-ink-secondary"
          >
            <PanelLeft size={16} strokeWidth={1.65} />
          </button>

          <div className="mr-1.5 flex shrink-0 items-center gap-1.5 pr-1">
            <CureLogo size={18} />
            <span className="text-[13.5px] font-semibold tracking-tight text-ink">Cure</span>
          </div>

          {/* Open desk tabs */}
          <div className="flex min-w-0 items-center gap-1 overflow-x-auto">
            {tabs.map((tab) => {
              const d = desks.get(tab.deskId);
              if (!d) return null;
              const active = page === 'desk' && activeDeskId === tab.deskId;
              return (
                <div
                  key={tab.id}
                  className="group flex max-w-[190px] shrink-0 items-center gap-1 rounded-[var(--radius-sm)] px-2.5 py-1 text-[12.5px] transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                    color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                    boxShadow: active ? 'inset 0 0 0 1px var(--hairline)' : undefined
                  }}
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left font-medium"
                    onClick={() => openDesk(tab.deskId)}
                  >
                    {d.title}
                  </button>
                  {tabs.length > 1 && (
                    <button
                      type="button"
                      aria-label={`关闭 ${d.title}`}
                      className="rounded p-0.5 text-ink-faint opacity-0 hover:bg-[var(--wash-hover)] hover:text-ink group-hover:opacity-100"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeTab(tab.deskId);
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
              title="新建案台"
              aria-label="新建案台"
              onClick={() => {
                const d = createDesk('未命名案台');
                openDesk(d.id);
              }}
              className="cure-wash flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-xs)] text-ink-muted"
            >
              <Plus size={14} />
            </button>
          </div>
        </div>

        {/* Center: signature 案台 | 对览 | 文卷 segmented control */}
        {page === 'desk' && (
          <div
            role="group"
            aria-label="视图模式"
            className="flex shrink-0 items-center rounded-[var(--radius-sm)] bg-sunken p-0.5"
          >
            {VIEW_MODES.map((m, idx) => {
              const Icon = m.icon;
              const active = viewMode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={active}
                  title={`${m.label} (Ctrl+${idx + 1})`}
                  onClick={() => setViewMode(m.id)}
                  className="inline-flex items-center gap-1.5 rounded-[4px] px-2.5 py-1 text-[12px] font-medium transition-colors duration-100"
                  style={{
                    backgroundColor: active ? 'var(--surface-paper)' : 'transparent',
                    color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                    boxShadow: active ? '0 1px 2px oklch(0.18 0.01 72 / 0.12)' : undefined
                  }}
                >
                  <Icon
                    size={13.5}
                    strokeWidth={1.7}
                    style={{ color: active ? 'var(--accent-seal)' : undefined }}
                  />
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Right: search, reading voice, theme, sync & settings */}
        <div className="flex flex-1 items-center justify-end gap-1">
          <button
            type="button"
            title="全局检索 (Ctrl+O / Ctrl+K)"
            onClick={() => openCommandPalette('global')}
            className="cure-wash inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-sm)] px-2 text-[12px] text-ink-muted"
          >
            <Search size={14} strokeWidth={1.65} />
            <span className="hidden md:inline">检索</span>
          </button>

          <button
            type="button"
            title="连络：反向链接、出现位置与文献溯源"
            aria-label="连络面板"
            aria-pressed={Boolean(inspectorLeafId)}
            onClick={() => {
              if (inspectorLeafId) {
                setInspectorLeafId(null);
                return;
              }
              const ui = useUiStore.getState();
              const vs = useVaultStore.getState();
              const selPid = ui.focusingPlacementId ?? [...ui.selectedPlacementIds][0];
              const selLeaf = selPid ? vs.placements.get(selPid)?.leafId : undefined;
              if (selLeaf) {
                setInspectorLeafId(selLeaf);
                return;
              }
              if (ui.activeDeskId) {
                const firstPid = [...(vs.placementIdsByDesk.get(ui.activeDeskId) ?? [])][0];
                const firstLeaf = firstPid ? vs.placements.get(firstPid)?.leafId : undefined;
                if (firstLeaf) {
                  setInspectorLeafId(firstLeaf);
                  return;
                }
              }
              const anyLeaf = vs.leaves.keys().next().value;
              if (anyLeaf) setInspectorLeafId(anyLeaf);
            }}
            className="cure-wash inline-flex h-7 items-center gap-1 rounded-[var(--radius-sm)] px-2 text-[12px] text-ink-secondary"
            style={{
              backgroundColor: inspectorLeafId ? 'var(--wash-hover)' : undefined,
              color: inspectorLeafId ? 'var(--accent-seal)' : undefined
            }}
          >
            <Link2 size={14} strokeWidth={1.65} />
            <span className="hidden lg:inline">连络</span>
          </button>

          <button
            type="button"
            title={`切换正文声部（当前：${readingVoice === 'serif' ? '书卷衬线' : '温润无衬线'}）`}
            onClick={toggleReadingVoice}
            className="cure-wash flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-ink-secondary"
            style={{ color: readingVoice === 'serif' ? 'var(--accent-seal)' : undefined }}
          >
            <Type size={14.5} strokeWidth={1.65} />
          </button>

          <button
            type="button"
            title="切换宣纸浅色 / 松烟暗色"
            onClick={() => setTheme(resolvedDark ? 'light' : 'dark')}
            className="cure-wash flex h-7 w-7 items-center justify-center rounded-[var(--radius-sm)] text-ink-secondary"
          >
            {resolvedDark ? <Sun size={14.5} strokeWidth={1.65} /> : <Moon size={14.5} strokeWidth={1.65} />}
          </button>

          <button
            type="button"
            title={
              syncState.status === 'warning'
                ? `同步告警：${syncState.lastError ?? '部分附件待同步'}`
                : '同步与设置'
            }
            onClick={() => setSettingsOpen(true)}
            className="cure-wash inline-flex h-7 items-center gap-1 rounded-[var(--radius-sm)] px-2 text-[12px] text-ink-secondary"
          >
            <Cloud
              size={14}
              strokeWidth={1.65}
              style={{
                color:
                  syncState.status === 'warning' || syncState.status === 'error'
                    ? 'var(--accent-seal)'
                    : undefined
              }}
            />
            {(outboxCount > 0 ||
              syncState.attachments.pendingUploads > 0 ||
              syncState.attachments.pendingDownloads > 0) && (
              <span className="cure-tabular text-[11px] text-ink-muted">
                {outboxCount +
                  syncState.attachments.pendingUploads +
                  syncState.attachments.pendingDownloads}
              </span>
            )}
            <Settings size={13.5} strokeWidth={1.65} className="ml-0.5 text-ink-muted" />
          </button>
        </div>
      </header>

      {/* Workspace body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {sidebarOpen && (
          <aside className="cure-no-print cure-focus-fade flex w-[var(--sidebar-default)] shrink-0 flex-col border-r border-[var(--hairline)] bg-shell px-2 py-2.5 select-none">
            <div className="mb-3 flex flex-col gap-0.5">
              {(
                [
                  { id: 'daybook', label: '日笺', icon: CalendarDays, hint: 'Ctrl+D' },
                  { id: 'reading', label: '书斋', icon: BookMarked, hint: 'PDF / 网页' },
                  { id: 'ledger', label: '簿目', icon: Table2, hint: 'Ctrl+L' },
                  { id: 'library', label: '卡片库', icon: Library, hint: '' }
                ] as const
              ).map((nav) => {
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
                    className="cure-wash flex items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-[13px] font-medium"
                    style={{
                      backgroundColor: active ? 'var(--wash-hover)' : undefined,
                      color: active ? 'var(--ink-primary)' : 'var(--ink-secondary)'
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <Icon
                        size={15}
                        strokeWidth={1.65}
                        style={{ color: active ? 'var(--accent-seal)' : undefined }}
                      />
                      <span>{nav.label}</span>
                    </span>
                    {nav.hint && <span className="text-[10.5px] font-normal text-ink-faint">{nav.hint}</span>}
                  </button>
                );
              })}
            </div>

            <div className="mb-1.5 flex items-center justify-between px-2.5 text-[11px] font-medium tracking-wider text-ink-muted uppercase">
              <span>案台</span>
              <button
                type="button"
                title="新建案台"
                onClick={() => {
                  const d = createDesk('未命名案台');
                  openDesk(d.id);
                }}
                className="cure-wash rounded p-0.5 text-ink-muted"
              >
                <Plus size={13} />
              </button>
            </div>

            <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto">
              {[...desks.values()]
                .sort((a, b) => a.createdAt - b.createdAt)
                .map((d) => {
                  const active = page === 'desk' && activeDeskId === d.id;
                  return (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => openDesk(d.id)}
                      className="cure-wash flex items-center gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-[13px]"
                      style={{
                        backgroundColor: active ? 'var(--wash-hover)' : undefined,
                        color: active ? 'var(--ink-primary)' : 'var(--ink-secondary)',
                        fontWeight: active ? 500 : 400
                      }}
                    >
                      <LayoutDashboard
                        size={14}
                        strokeWidth={1.65}
                        style={{ color: active ? 'var(--accent-seal)' : 'var(--ink-muted)' }}
                      />
                      <span className="truncate">{d.title}</span>
                    </button>
                  );
                })}
            </nav>

            <div className="mt-2 border-t border-[var(--hairline)] px-2.5 pt-2.5 text-[11px] text-ink-faint">
              本地 SQLite WAL · 同步就绪
            </div>
          </aside>
        )}

        <main className="relative flex h-full min-w-0 flex-1 overflow-hidden">
          <div className="relative h-full min-w-0 flex-1 overflow-hidden">
            {page === 'library' ? (
              <LeafLibrary />
            ) : page === 'daybook' ? (
              <DaybookView />
            ) : page === 'ledger' ? (
              <LedgerView />
            ) : page === 'reading' ? (
              <ReadingHub />
            ) : activeDeskId ? (
              viewMode === 'desk' ? (
                <DeskCanvas deskId={activeDeskId} />
              ) : viewMode === 'manuscript' ? (
                <ManuscriptView deskId={activeDeskId} />
              ) : viewMode === 'mindmap' ? (
                <MindmapView deskId={activeDeskId} />
              ) : (
                <SplitWorkspace deskId={activeDeskId} />
              )
            ) : null}
          </div>
          <LeafInspectorDrawer />
        </main>
      </div>

      <CommandPalette />
      <SyncSettingsModal />
      <Toaster position="bottom-center" theme={resolvedDark ? 'dark' : 'light'} />
    </div>
  );
}

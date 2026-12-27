import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Toaster } from 'sonner';
import {
  BookMarked,
  BookOpen,
  CalendarDays,
  Columns2,
  LayoutDashboard,
  Library,
  Network,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Smartphone,
  Sparkles,
  Table2,
  X
} from 'lucide-react';
import { formatDaybookDate, type ViewMode } from '@cure/core';
import { applyThemeToDom, useUiStore } from './store/uiStore';
import { syncController } from './store/syncClient';
import { undoStack, useVaultStore } from './store/vaultStore';
import { desktopApi } from './store/api';
import { CureLogo } from './components/CureLogo';
import { DeskCanvas } from './components/desk/DeskCanvas';

// Lazy-load every secondary view, drawer, and modal so initial startup only executes DeskCanvas
const ManuscriptView = lazy(() =>
  import('./components/manuscript/ManuscriptView').then((m) => ({ default: m.ManuscriptView }))
);
const MindmapView = lazy(() =>
  import('./components/mindmap/MindmapView').then((m) => ({ default: m.MindmapView }))
);
const SplitWorkspace = lazy(() =>
  import('./components/split/SplitWorkspace').then((m) => ({ default: m.SplitWorkspace }))
);
const LeafLibrary = lazy(() =>
  import('./components/library/LeafLibrary').then((m) => ({ default: m.LeafLibrary }))
);
const DaybookView = lazy(() =>
  import('./components/daybook/DaybookView').then((m) => ({ default: m.DaybookView }))
);
const LedgerView = lazy(() =>
  import('./components/ledger/LedgerView').then((m) => ({ default: m.LedgerView }))
);
const ReadingHub = lazy(() =>
  import('./components/reading/ReadingHub').then((m) => ({ default: m.ReadingHub }))
);
const LeafInspectorDrawer = lazy(() =>
  import('./components/inspector/LeafInspectorDrawer').then((m) => ({ default: m.LeafInspectorDrawer }))
);
const AssistantDrawer = lazy(() =>
  import('./components/ai/AssistantDrawer').then((m) => ({ default: m.AssistantDrawer }))
);
const CommandPalette = lazy(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);
const SyncSettingsModal = lazy(() =>
  import('./components/SyncSettingsModal').then((m) => ({ default: m.SyncSettingsModal }))
);
const MobilePairModal = lazy(() =>
  import('./components/MobilePairModal').then((m) => ({ default: m.MobilePairModal }))
);

const SIDEBAR_WIDTH_KEY = 'cure:sidebar-width';
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 340;
const SIDEBAR_DEFAULT = 240;

function readInitialSidebarWidth(): number {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    if (!raw) return SIDEBAR_DEFAULT;
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n)) return Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, n));
  } catch {
    // ignore storage errors
  }
  return SIDEBAR_DEFAULT;
}

export function App() {
  const ready = useVaultStore((s) => s.ready);
  const bootstrap = useVaultStore((s) => s.bootstrap);
  const ensureDeskLoaded = useVaultStore((s) => s.ensureDeskLoaded);
  const ensureAllLeavesLoaded = useVaultStore((s) => s.ensureAllLeavesLoaded);
  const discardEphemeralDesk = useVaultStore((s) => s.discardEphemeralDesk);
  const desks = useVaultStore((s) => s.desks);
  const sourceCount = useVaultStore((s) => s.sources.size);
  const outboxCount = useVaultStore((s) => s.outboxCount);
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
  const commandPaletteOpen = useUiStore((s) => s.commandPaletteOpen);
  const openCommandPalette = useUiStore((s) => s.openCommandPalette);
  const closeCommandPalette = useUiStore((s) => s.closeCommandPalette);
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const inspectorLeafId = useUiStore((s) => s.inspectorLeafId);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const assistantOpen = useUiStore((s) => s.assistantOpen);
  const setAssistantOpen = useUiStore((s) => s.setAssistantOpen);
  const setDaybookDate = useUiStore((s) => s.setDaybookDate);
  const modules = useUiStore((s) => s.modules);

  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const lastSingleModeRef = useRef<'desk' | 'manuscript'>('desk');
  const [sidebarWidth, setSidebarWidth] = useState<number>(readInitialSidebarWidth);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [mobilePairOpen, setMobilePairOpen] = useState(false);
  const syncState = useSyncExternalStore(syncController.subscribe, syncController.getState);
  const syncSession = useSyncExternalStore(syncController.subscribe, syncController.getSession);

  if (viewMode === 'desk' || viewMode === 'manuscript') {
    lastSingleModeRef.current = viewMode;
  }

  const handleCloseDeskTab = (deskId: string): void => {
    closeTab(deskId);
    discardEphemeralDesk(deskId);
  };

  const handleStartResizeSidebar = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    let latest = startWidth;
    setResizingSidebar(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: PointerEvent): void => {
      latest = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, Math.round(startWidth + (ev.clientX - startX))));
      setSidebarWidth(latest);
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setResizingSidebar(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      try {
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latest));
      } catch {
        // ignore
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  useEffect(() => {
    void bootstrap().then(() => syncController.hydrate());
    return desktopApi.onVaultExternalChange((opts) => (opts?.fullReset && syncController.resetLocalSyncRuntime(), void bootstrap(opts)));
  }, [bootstrap]);

  // Lazily load entities for the active desk only when opened
  useEffect(() => {
    if (ready && activeDeskId) {
      void ensureDeskLoaded(activeDeskId);
    }
  }, [ready, activeDeskId, ensureDeskLoaded]);

  // Lazily load off-desk leaves only when opening vault-wide views or the backlink inspector
  useEffect(() => {
    if (!ready) return;
    if (page === 'library' || page === 'ledger' || page === 'daybook' || inspectorLeafId) {
      void ensureAllLeavesLoaded();
    }
  }, [ready, page, inspectorLeafId, ensureAllLeavesLoaded]);

  // Auto-push local outbox changes 2s after edits when signed in to a sync server
  useEffect(() => {
    if (outboxCount <= 0 || !syncController.getSession()) return;
    const t = window.setTimeout(() => void syncController.syncNow(), 2000);
    return () => window.clearTimeout(t);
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
      if (mod && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        const next = !ui.assistantOpen;
        setAssistantOpen(next);
        if (next) setInspectorLeafId(null);
        return;
      }
      if (mod && e.key.toLowerCase() === 'w' && !e.shiftKey && ui.activeDeskId) {
        e.preventDefault();
        const closing = ui.activeDeskId;
        closeTab(closing);
        discardEphemeralDesk(closing);
        return;
      }

      if (isEditableTarget(e.target)) return;

      const onCanvasView =
        ui.page === 'desk' &&
        (ui.viewMode === 'desk' || ui.viewMode === 'split') &&
        !ui.settingsOpen &&
        !ui.commandPaletteOpen;
      if (!onCanvasView) return;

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
        const tgt = e.target as HTMLElement | null;
        if (tgt && (tgt.tagName === 'BUTTON' || tgt.tagName === 'SELECT' || tgt.tagName === 'A' || tgt.closest('button, a, select, [role="button"]'))) {
          return;
        }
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
        else if (k === 'w') ui.setTool('widget');
        else if (k === 'f') ui.setTool('folio');
        else if (k === 's') ui.setTool('thread-spine');
        else if (k === 'c') ui.setTool('thread-ref');
        else if (k === 'i') ui.setTool('ink');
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
    discardEphemeralDesk,
    openCommandPalette,
    removeFolios,
    removePlacements,
    removeThread,
    setAssistantOpen,
    setDaybookDate,
    setInspectorLeafId,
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

  const primaryModes: Array<{ id: ViewMode; label: string; icon: typeof LayoutDashboard; hint: string }> = [
    { id: 'desk', label: '白板', icon: LayoutDashboard, hint: 'Ctrl+1' },
    { id: 'manuscript', label: '笔记', icon: BookOpen, hint: 'Ctrl+3' }
  ];
  if (modules.mindmap || viewMode === 'mindmap') {
    primaryModes.push({ id: 'mindmap', label: '脑图', icon: Network, hint: 'Ctrl+4' });
  }

  const secondaryNav: Array<{ id: 'reading' | 'library' | 'daybook' | 'ledger'; label: string; icon: typeof BookMarked }> = [];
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
    <div className="flex h-full w-full flex-col overflow-hidden bg-shell text-ink">
      {/* Minimal top chrome bar */}
      <header
        className="cure-no-print cure-focus-fade flex h-[var(--topbar-height)] shrink-0 items-center justify-between gap-3 border-b border-[var(--hairline)] bg-shell px-2.5 select-none"
        style={{ zIndex: 'var(--z-chrome)' }}
      >
        {/* Left: sidebar toggle + brand + open desk tabs */}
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
                        handleCloseDeskTab(tab.deskId);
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

        {/* Center: quiet 白板 | 笔记 toggle + subtle split icon */}
        {page === 'desk' && (
          <div className="flex shrink-0 items-center gap-1">
            <div
              role="group"
              aria-label="视图模式"
              className="flex items-center rounded-[var(--radius-sm)] bg-sunken p-0.5"
            >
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
            <button
              type="button"
              aria-label="左右分屏对照"
              aria-pressed={viewMode === 'split'}
              title="左右分屏对照 (Ctrl+2)"
              onClick={() => setViewMode(viewMode === 'split' ? lastSingleModeRef.current : 'split')}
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

        {/* Right: 3 quiet controls — Search, AI, Settings (with sync status dot) */}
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
              !syncSession
                ? '同步与设置（未连接服务器）'
                : syncState.status === 'error'
                  ? `同步与设置 · 出错：${syncState.lastError ?? '请检查设置'}`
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
              {syncSession && (
                <span
                  aria-label={`同步状态：${syncState.status}`}
                  className="absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-[1.5px] ring-[var(--surface-shell)]"
                  style={{
                    backgroundColor:
                      syncState.status === 'error'
                        ? 'var(--sem-danger)'
                        : syncState.status === 'syncing' || outboxCount > 0
                          ? 'var(--sem-warning)'
                          : syncState.status === 'offline'
                            ? 'var(--ink-faint)'
                            : 'var(--sem-success)'
                  }}
                />
              )}
            </span>
            {outboxCount > 0 && syncSession && (
              <span className="cure-tabular text-[12px] text-ink-muted">{outboxCount}</span>
            )}
          </button>
        </div>
      </header>

      {/* Workspace body */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {sidebarOpen && (
          <aside
            data-testid="cure-sidebar"
            style={{ width: sidebarWidth }}
            className="cure-no-print cure-focus-fade relative flex shrink-0 flex-col border-r border-[var(--hairline)] bg-shell px-2 py-2.5 select-none"
          >
            <div className="mb-1.5 flex items-center justify-between px-2.5 text-[12px] font-medium tracking-wider text-ink-muted uppercase">
              <span>白板</span>
              <button
                type="button"
                title="新建白板"
                onClick={() => {
                  const d = createDesk('未命名白板');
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
              onPointerDown={handleStartResizeSidebar}
              onDoubleClick={() => {
                setSidebarWidth(SIDEBAR_DEFAULT);
                try {
                  localStorage.setItem(SIDEBAR_WIDTH_KEY, String(SIDEBAR_DEFAULT));
                } catch {
                  // ignore
                }
              }}
              className="group absolute top-0 -right-[3px] bottom-0 z-10 w-[6px] cursor-col-resize"
            >
              <div
                className="mx-auto h-full w-[2px] transition-colors group-hover:bg-[var(--hairline-strong)]"
                style={{
                  backgroundColor: resizingSidebar ? 'var(--accent-seal)' : undefined
                }}
              />
            </div>
          </aside>
        )}

        <main className="relative flex h-full min-w-0 flex-1 overflow-hidden">
          <div className="relative h-full min-w-0 flex-1 overflow-hidden">
            {page === 'desk' && activeDeskId && viewMode === 'desk' ? (
              <DeskCanvas deskId={activeDeskId} />
            ) : (
              <Suspense fallback={<div className="h-full w-full bg-canvas" />}>
                {page === 'library' ? (
                  <LeafLibrary />
                ) : page === 'daybook' ? (
                  <DaybookView />
                ) : page === 'ledger' ? (
                  <LedgerView />
                ) : page === 'reading' ? (
                  <ReadingHub />
                ) : activeDeskId ? (
                  viewMode === 'manuscript' ? (
                    <ManuscriptView deskId={activeDeskId} />
                  ) : viewMode === 'mindmap' ? (
                    <MindmapView deskId={activeDeskId} />
                  ) : (
                    <SplitWorkspace deskId={activeDeskId} />
                  )
                ) : null}
              </Suspense>
            )}
          </div>
          {inspectorLeafId && (
            <Suspense fallback={null}>
              <LeafInspectorDrawer />
            </Suspense>
          )}
          {assistantOpen && (
            <Suspense fallback={null}>
              <AssistantDrawer />
            </Suspense>
          )}
        </main>
      </div>

      {commandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette />
        </Suspense>
      )}
      {settingsOpen && (
        <Suspense fallback={null}>
          <SyncSettingsModal />
        </Suspense>
      )}
      {mobilePairOpen && (
        <Suspense fallback={null}>
          <MobilePairModal onClose={() => setMobilePairOpen(false)} />
        </Suspense>
      )}
      <Toaster position="bottom-center" theme={resolvedDark ? 'dark' : 'light'} />
    </div>
  );
}

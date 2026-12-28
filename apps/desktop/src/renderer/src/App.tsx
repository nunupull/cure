import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Toaster, toast } from 'sonner';
import type { SyncState } from '@cure/sync-protocol';
import { applyThemeToDom, useUiStore } from './store/uiStore';
import type { syncController as SyncControllerType } from './store/syncClient';
import { useVaultStore } from './store/vaultStore';
import { desktopApi } from './store/api';
import { flushAllRegisteredEditors } from './editor/editorFlushRegistry';
import { DeskTabContextMenu } from './components/DeskTabContextMenu';
import { DeskCanvas } from './components/desk/DeskCanvas';
import { DeskTopBar } from './components/desk/DeskTopBar';
import { DeskWorkspaceSidebar } from './components/desk/DeskWorkspaceSidebar';
import { WikiLinkPeekPopover } from './components/desk/WikiLinkPeekPopover';
import { useGlobalShortcuts } from './hooks/useGlobalShortcuts';

const ManuscriptView = lazy(() =>
  import('./components/manuscript/ManuscriptView').then((m) => ({ default: m.ManuscriptView }))
);
const MindmapView = lazy(() =>
  import('./components/mindmap/MindmapView').then((m) => ({ default: m.MindmapView }))
);
const GraphView = lazy(() =>
  import('./components/graph/GraphView').then((m) => ({ default: m.GraphView }))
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
    // ignore
  }
  return SIDEBAR_DEFAULT;
}

export function App() {
  const ready = useVaultStore((s) => s.ready);
  const bootstrap = useVaultStore((s) => s.bootstrap);
  const ensureDeskLoaded = useVaultStore((s) => s.ensureDeskLoaded);
  const ensureAllLeavesLoaded = useVaultStore((s) => s.ensureAllLeavesLoaded);
  const discardEphemeralDesk = useVaultStore((s) => s.discardEphemeralDesk);
  const outboxCount = useVaultStore((s) => s.outboxCount);

  const page = useUiStore((s) => s.page);
  const activeDeskId = useUiStore((s) => s.activeDeskId);
  const closeTab = useUiStore((s) => s.closeTab);
  const viewMode = useUiStore((s) => s.viewMode);
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const theme = useUiStore((s) => s.theme);
  const paperStock = useUiStore((s) => s.paperStock);
  const commandPaletteOpen = useUiStore((s) => s.commandPaletteOpen);
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const inspectorLeafId = useUiStore((s) => s.inspectorLeafId);
  const assistantOpen = useUiStore((s) => s.assistantOpen);

  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const lastSingleModeRef = useRef<'desk' | 'manuscript'>('desk');
  const handledOomRecoveryRef = useRef(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(readInitialSidebarWidth);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [mobilePairOpen, setMobilePairOpen] = useState(false);
  const syncRef = useRef<typeof SyncControllerType | null>(null);
  const [syncSnap, setSyncSnap] = useState<{ state: SyncState; hasTarget: boolean }>({
    state: { status: 'idle', pendingCount: 0, lastSyncedAt: null, lastError: null, batchSize: 50 },
    hasTarget: false
  });
  const syncState = syncSnap.state;
  const hasSyncTarget = syncSnap.hasTarget;

  useGlobalShortcuts();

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
      try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latest)); } catch { /* ignore */ }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  useEffect(() => {
    let disposed = false;
    let unsubSync: (() => void) | null = null;
    void bootstrap().then(async () => {
      if (disposed) return;
      const { syncController } = await import('./store/syncClient');
      if (disposed) return;
      syncRef.current = syncController;
      const pullSnap = (): void => {
        setSyncSnap({ state: syncController.getState(), hasTarget: syncController.hasActiveTarget() });
      };
      unsubSync = syncController.subscribe(pullSnap);
      pullSnap();
      syncController.startAutoSyncLifecycle();
      await syncController.hydrate();
    });
    const offExt = desktopApi.onVaultExternalChange((opts) => {
      if (opts?.fullReset) syncRef.current?.resetLocalSyncRuntime();
      void bootstrap(opts);
    });
    return () => {
      disposed = true;
      unsubSync?.();
      offExt();
    };
  }, [bootstrap]);

  useEffect(() => {
    if (ready && activeDeskId) void ensureDeskLoaded(activeDeskId);
  }, [ready, activeDeskId, ensureDeskLoaded]);

  useEffect(() => {
    if (!ready || handledOomRecoveryRef.current) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('recovery') !== 'oom') return;
    handledOomRecoveryRef.current = true;
    params.delete('recovery');
    const nextQuery = params.toString();
    const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
    window.history.replaceState(window.history.state, '', nextUrl);
    toast.info('已从内存异常自动恢复，本地数据完好无损');
  }, [ready]);

  useEffect(() => {
    if (!ready) return;
    if (page === 'library' || page === 'ledger' || page === 'daybook' || inspectorLeafId || viewMode === 'graph') {
      void ensureAllLeavesLoaded();
    }
  }, [ready, page, inspectorLeafId, viewMode, ensureAllLeavesLoaded]);

  useEffect(() => {
    if (outboxCount <= 0 || !hasSyncTarget || !syncRef.current) return;
    const t = window.setTimeout(() => void syncRef.current?.syncNow(), 2000);
    return () => window.clearTimeout(t);
  }, [outboxCount, hasSyncTarget]);

  useLayoutEffect(() => {
    applyThemeToDom(theme, paperStock);
    void window.cureApi?.setNativeAppearance?.({ theme, paperStock });
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (): void => {
      if (useUiStore.getState().theme === 'system') {
        const curStock = useUiStore.getState().paperStock;
        applyThemeToDom('system', curStock);
        void window.cureApi?.setNativeAppearance?.({ theme: 'system', paperStock: curStock });
      }
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [theme, paperStock]);

  useEffect(() => {
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') {
        void flushAllRegisteredEditors();
      }
    };
    const onPageHide = (): void => {
      void flushAllRegisteredEditors();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    const offPreClose = window.cureApi?.onFlushBeforeClose?.((nonce) => {
      void (async () => {
        try {
          await flushAllRegisteredEditors();
        } finally {
          await window.cureApi?.ackFlushBeforeClose?.(nonce);
        }
      })();
    });
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      offPreClose?.();
    };
  }, []);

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

  if (!ready) return <div className="h-full w-full bg-shell" />;

  const resolvedDark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-shell text-ink">
      <DeskTopBar
        lastSingleMode={lastSingleModeRef.current}
        mobilePairOpen={mobilePairOpen}
        setMobilePairOpen={setMobilePairOpen}
        hasSyncTarget={hasSyncTarget}
        syncState={syncState}
        onCloseDeskTab={handleCloseDeskTab}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {sidebarOpen && (
          <DeskWorkspaceSidebar
            width={sidebarWidth}
            resizing={resizingSidebar}
            onStartResize={handleStartResizeSidebar}
            onResetWidth={() => {
              setSidebarWidth(SIDEBAR_DEFAULT);
              try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(SIDEBAR_DEFAULT)); } catch { /* ignore */ }
            }}
          />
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
                  ) : viewMode === 'graph' ? (
                    <GraphView deskId={activeDeskId} />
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

      <WikiLinkPeekPopover />
      <DeskTabContextMenu />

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

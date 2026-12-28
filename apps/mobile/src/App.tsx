import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  CalendarDays,
  ChevronDown,
  Columns2,
  Layers,
  Maximize2,
  Plus,
  Search,
  Wifi
} from 'lucide-react';
import { projectDeskToManuscript } from '@cure/core';
import { useMobileStore } from './store/mobileStore';
import { CureLogo } from './components/CureLogo';
import { MobileBreadcrumbBar } from './components/MobileBreadcrumbBar';
import { MobileLazyOverlays } from './components/MobileLazyOverlays';
import { MobileStreamColumn } from './components/MobileStreamColumn';
import type { SpineTickItem } from './components/SpineScrubber';
import { haptic } from './utils/haptic';
import { sharedMobileRelationCache } from './utils/mobileRelationIndex';
import { useNativeIntentBridge } from './utils/nativeIntents';
import { useAndroidBackButton } from './utils/useAndroidBackButton';
import { useViewportProfile } from './utils/useViewportProfile';

const LazySpatialOverview = lazy(() =>
  import('./components/SpatialOverview').then((m) => ({ default: m.SpatialOverview }))
);
const LazyInlineDocumentReader = lazy(() =>
  import('./components/DocumentReaderSheet').then((m) => ({ default: m.DocumentReaderSheet }))
);
const LazyLanPairingScreen = lazy(() =>
  import('./components/sync/LanPairingScreen').then((m) => ({ default: m.LanPairingScreen }))
);

export function App() {
  useAndroidBackButton();
  useNativeIntentBridge();
  const { isTabletSplit } = useViewportProfile();
  const [tabletSplitEnabled, setTabletSplitEnabled] = useState(true);

  const bootstrap = useMobileStore((s) => s.bootstrap);
  const connectionMode = useMobileStore((s) => s.connectionMode);

  const desks = useMobileStore((s) => s.desks);
  const folios = useMobileStore((s) => s.folios);
  const placements = useMobileStore((s) => s.placements);
  const threads = useMobileStore((s) => s.threads);
  const leaves = useMobileStore((s) => s.leaves);
  const sources = useMobileStore((s) => s.sources);

  const activeDeskId = useMobileStore((s) => s.activeDeskId);
  const viewDepth = useMobileStore((s) => s.viewDepth);
  const setViewDepth = useMobileStore((s) => s.setViewDepth);
  const setWalletOpen = useMobileStore((s) => s.setWalletOpen);
  const setJournalOpen = useMobileStore((s) => s.setJournalOpen);
  const syncStatus = useMobileStore((s) => s.syncStatus);
  const pendingOutboxCount = useMobileStore((s) => s.pendingOutboxCount);
  const openCapture = useMobileStore((s) => s.openCapture);
  const setEditingLeafId = useMobileStore((s) => s.setEditingLeafId);
  const readingLeafId = useMobileStore((s) => s.readingLeafId);
  const readingSourceTarget = useMobileStore((s) => s.readingSourceTarget);
  const asideDrawerPlacementId = useMobileStore((s) => s.asideDrawerPlacementId);
  const setAsideDrawerPlacementId = useMobileStore((s) => s.setAsideDrawerPlacementId);
  const setRefilePlacementId = useMobileStore((s) => s.setRefilePlacementId);
  const setSearchOpen = useMobileStore((s) => s.setSearchOpen);
  const focusPlacementId = useMobileStore((s) => s.focusPlacementId);
  const jumpToPlacement = useMobileStore((s) => s.jumpToPlacement);
  const banner = useMobileStore((s) => s.banner);
  const clearBanner = useMobileStore((s) => s.clearBanner);

  const updateLeaf = useMobileStore((s) => s.updateLeaf);
  const attachAside = useMobileStore((s) => s.attachAside);
  const reorderCard = useMobileStore((s) => s.reorderCard);
  const updatePlacement = useMobileStore((s) => s.updatePlacement);
  const deletePlacement = useMobileStore((s) => s.deletePlacement);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  const activeDesk = useMemo(
    () => desks.find((d) => d.id === activeDeskId) ?? desks[0] ?? null,
    [desks, activeDeskId]
  );
  const deskFolios = useMemo(
    () => (activeDesk ? folios.filter((f) => f.deskId === activeDesk.id) : []),
    [folios, activeDesk]
  );
  const deskPlacements = useMemo(
    () => (activeDesk ? placements.filter((p) => p.deskId === activeDesk.id) : []),
    [placements, activeDesk]
  );
  const deskThreads = useMemo(
    () => (activeDesk ? threads.filter((t) => t.deskId === activeDesk.id) : []),
    [threads, activeDesk]
  );
  const leavesById = useMemo(() => new Map(leaves.map((l) => [l.id, l])), [leaves]);
  const sourcesById = useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);
  const backlinks = useMemo(
    () => sharedMobileRelationCache.sync(leaves).backlinks,
    [leaves]
  );

  const projection = useMemo(() => {
    if (!activeDesk) return null;
    return projectDeskToManuscript({
      desk: activeDesk,
      folios: deskFolios,
      placements: deskPlacements,
      threads: deskThreads,
      leavesById
    });
  }, [activeDesk, deskFolios, deskPlacements, deskThreads, leavesById]);

  const spineItems: SpineTickItem[] = useMemo(() => {
    if (!projection) return [];
    const out: SpineTickItem[] = [];
    for (const ch of projection.chapters) {
      ch.items.forEach((b, idx) => {
        out.push({
          placementId: b.placement.id,
          title: b.leaf.title || '未命名卡片',
          isChapterStart: idx === 0
        });
      });
    }
    return out;
  }, [projection]);

  const asideDrawerData = useMemo(() => {
    if (!asideDrawerPlacementId || !projection) return null;
    const entry = projection.flatBody.find((b) => b.placement.id === asideDrawerPlacementId);
    if (!entry) return null;
    return {
      anchorTitle: entry.leaf.title || '当前卡片',
      asides: entry.asides.map((a) => ({ placement: a.placement, leaf: a.leaf }))
    };
  }, [asideDrawerPlacementId, projection]);

  if (connectionMode === 'auth-required') {
    return (
      <Suspense fallback={null}>
        <LazyLanPairingScreen />
      </Suspense>
    );
  }

  const showSyncDot =
    connectionMode === 'lan' ||
    connectionMode === 'cloud' ||
    connectionMode === 'webdav' ||
    connectionMode === 's3' ||
    connectionMode === 'offline';

  const activeTabletSplit = isTabletSplit && tabletSplitEnabled;
  const hasActiveReader = Boolean(readingLeafId || readingSourceTarget);

  const syncAriaLabel =
    connectionMode === 'offline'
      ? `离线缓存${pendingOutboxCount ? `，待同步 ${pendingOutboxCount} 条` : ''}`
      : syncStatus === 'syncing'
        ? '正在同步'
        : syncStatus === 'warning'
          ? '附件待校验'
          : showSyncDot
            ? '实时已同步'
            : '';

  return (
    <div className="cure-mobile-surface relative flex h-full w-full flex-col overflow-hidden">
      <header
        style={{ backgroundColor: 'var(--surface-shell)' }}
        className="cure-safe-top relative z-30 flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline)] px-3.5 py-2"
      >
        <button
          type="button"
          aria-label={`${activeDesk?.title || 'Cure'}，切换白板${syncAriaLabel ? `（${syncAriaLabel}）` : ''}`}
          onClick={() => {
            haptic(8);
            setWalletOpen(true);
          }}
          className="flex min-h-[44px] min-w-0 items-center gap-2 rounded-full py-1 pr-2.5 pl-1.5 active:bg-sunken"
        >
          <CureLogo size={19} />
          <span className="truncate text-[15px] font-semibold tracking-tight text-ink">
            {activeDesk?.title || 'Cure'}
          </span>
          <ChevronDown size={14} strokeWidth={1.65} className="shrink-0 text-ink-muted" />
          {showSyncDot && (
            <span
              aria-hidden="true"
              title={syncAriaLabel}
              className="ui-telemetry-dot shrink-0"
              style={
                {
                  '--ui-dot-color':
                    connectionMode === 'offline' ||
                    pendingOutboxCount > 0 ||
                    syncStatus === 'warning' ||
                    syncStatus === 'error'
                      ? 'var(--sem-warning)'
                      : 'var(--sem-success)'
                } as React.CSSProperties
              }
            />
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label="今日日记"
            onClick={() => {
              haptic(8);
              setJournalOpen(true);
            }}
            className="flex h-11 w-11 items-center justify-center rounded-full text-ink-secondary active:bg-sunken"
          >
            <CalendarDays size={17} strokeWidth={1.65} />
          </button>
          <button
            type="button"
            aria-label="全局搜索"
            onClick={() => setSearchOpen(true)}
            className="flex h-11 w-11 items-center justify-center rounded-full text-ink-secondary active:bg-sunken"
          >
            <Search size={17} strokeWidth={1.65} />
          </button>

          {isTabletSplit ? (
            <button
              type="button"
              aria-label="切换平板双栏工作区"
              aria-pressed={tabletSplitEnabled}
              onClick={() => {
                haptic(8);
                setTabletSplitEnabled((v) => !v);
              }}
              className="flex min-h-[44px] items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors"
              style={{
                backgroundColor: tabletSplitEnabled
                  ? 'var(--accent-seal-soft)'
                  : 'var(--surface-sunken)',
                color: tabletSplitEnabled ? 'var(--accent-seal)' : 'var(--ink-secondary)'
              }}
            >
              <Columns2 size={15} strokeWidth={1.65} />
              <span>{tabletSplitEnabled ? '双栏' : '单栏'}</span>
            </button>
          ) : null}

          {!activeTabletSplit && (
            <button
              type="button"
              aria-label={viewDepth === 'stream' ? '景深退远看白板全景' : '推近回连续阅读流'}
              onClick={() => {
                haptic(10);
                setViewDepth(viewDepth === 'stream' ? 'spatial' : 'stream');
              }}
              className="flex min-h-[44px] items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors"
              style={{
                backgroundColor:
                  viewDepth === 'spatial' ? 'var(--accent-seal-soft)' : 'var(--surface-sunken)',
                color: viewDepth === 'spatial' ? 'var(--accent-seal)' : 'var(--ink-secondary)'
              }}
            >
              {viewDepth === 'stream' ? (
                <Layers size={15} strokeWidth={1.65} />
              ) : (
                <Maximize2 size={14.5} strokeWidth={1.65} />
              )}
              <span>{viewDepth === 'stream' ? '全景' : '推近'}</span>
            </button>
          )}
        </div>
      </header>

      <MobileBreadcrumbBar />

      <main className="relative min-h-0 flex-1 overflow-hidden">
        {activeTabletSplit ? (
          <div className="flex h-full w-full overflow-hidden">
            <div className="h-full w-[46%] max-w-[560px] min-w-[340px] shrink-0 border-r border-[var(--hairline)]">
              <MobileStreamColumn
                projection={projection}
                spineItems={spineItems}
                deskFolios={deskFolios}
                placements={deskPlacements}
                sourcesById={sourcesById}
                backlinks={backlinks}
                connectionMode={connectionMode}
                focusPlacementId={focusPlacementId}
                wideLayout
                onPinchToSpatial={() => {}}
                onOpenCapture={(pid) => openCapture(pid)}
                onEditLeaf={setEditingLeafId}
                onOpenAsideDrawer={setAsideDrawerPlacementId}
                onJumpToPlacement={jumpToPlacement}
                onUpdatePlacement={updatePlacement}
                onUpdateLeaf={(lid, md) => updateLeaf(lid, md)}
                onDeletePlacement={deletePlacement}
              />
            </div>

            <div className="relative h-full min-w-0 flex-1 overflow-hidden">
              <Suspense fallback={null}>
                {hasActiveReader ? (
                  <LazyInlineDocumentReader inlineSplit />
                ) : (
                  <LazySpatialOverview
                    folios={deskFolios}
                    placements={deskPlacements}
                    threads={deskThreads}
                    leavesById={leavesById}
                    onZoomIntoPlacement={(pid) => jumpToPlacement(pid)}
                    onZoomBackToStream={() => setTabletSplitEnabled(false)}
                    onAttachAside={attachAside}
                    onReorderAfter={(pid, afterId, fId) =>
                      reorderCard({ placementId: pid, afterPlacementId: afterId, folioId: fId })
                    }
                    onMoveToFolio={(pid, fId) => updatePlacement(pid, { folioId: fId })}
                  />
                )}
              </Suspense>
            </div>
          </div>
        ) : (
          <AnimatePresence mode="sync">
            {viewDepth === 'spatial' ? (
              <Suspense key="spatial-suspense" fallback={null}>
                <LazySpatialOverview
                  folios={deskFolios}
                  placements={deskPlacements}
                  threads={deskThreads}
                  leavesById={leavesById}
                  onZoomIntoPlacement={(pid) => jumpToPlacement(pid)}
                  onZoomBackToStream={() => setViewDepth('stream')}
                  onAttachAside={attachAside}
                  onReorderAfter={(pid, afterId, fId) =>
                    reorderCard({ placementId: pid, afterPlacementId: afterId, folioId: fId })
                  }
                  onMoveToFolio={(pid, fId) => updatePlacement(pid, { folioId: fId })}
                />
              </Suspense>
            ) : (
              <motion.div
                key="stream"
                initial={{ opacity: 0, scale: 0.97 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.96 }}
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className="h-full w-full"
              >
                <MobileStreamColumn
                  projection={projection}
                  spineItems={spineItems}
                  deskFolios={deskFolios}
                  placements={deskPlacements}
                  sourcesById={sourcesById}
                  backlinks={backlinks}
                  connectionMode={connectionMode}
                  focusPlacementId={focusPlacementId}
                  onPinchToSpatial={() => setViewDepth('spatial')}
                  onOpenCapture={(pid) => openCapture(pid)}
                  onEditLeaf={setEditingLeafId}
                  onOpenAsideDrawer={setAsideDrawerPlacementId}
                  onJumpToPlacement={jumpToPlacement}
                  onUpdatePlacement={updatePlacement}
                  onUpdateLeaf={(lid, md) => updateLeaf(lid, md)}
                  onDeletePlacement={deletePlacement}
                />
              </motion.div>
            )}
          </AnimatePresence>
        )}
      </main>

      <AnimatePresence>
        {banner && (
          <motion.div
            key={banner.id}
            initial={{ y: 24, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 24, opacity: 0 }}
            className="cure-safe-bottom pointer-events-none fixed right-4 bottom-20 left-4 z-40 flex justify-center"
          >
            <div className="cure-elevated pointer-events-auto inline-flex max-w-full items-center gap-2.5 rounded-full px-4 py-2 text-[12.5px] font-medium text-ink">
              <Wifi size={12.5} className="shrink-0 text-[var(--sem-success)]" />
              <span className="truncate">{banner.message}</span>
              {banner.onUndo && (
                <button
                  type="button"
                  onClick={() => {
                    haptic(8);
                    const undoFn = banner.onUndo;
                    clearBanner();
                    void undoFn?.();
                  }}
                  className="shrink-0 rounded-full bg-[var(--accent-seal-soft)] px-2.5 py-0.5 text-[12px] font-semibold text-[var(--accent-seal)] active:scale-95"
                >
                  {banner.undoLabel || '撤销'}
                </button>
              )}
              {banner.canRefile && banner.placementId && deskFolios.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    setRefilePlacementId(banner.placementId!);
                    clearBanner();
                  }}
                  className="shrink-0 rounded-full bg-[var(--accent-seal-soft)] px-2.5 py-0.5 text-[12px] font-semibold text-[var(--accent-seal)]"
                >
                  改分组
                </button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <motion.button
        type="button"
        aria-label="撕出一张新纸卡"
        whileTap={{ scale: 0.92 }}
        onClick={() => {
          haptic(10);
          openCapture(null);
        }}
        className="cure-safe-bottom fixed right-5 bottom-6 z-30 flex h-[54px] w-[54px] items-center justify-center rounded-full bg-[var(--accent-seal)] text-[var(--ink-on-seal)] shadow-lg"
        style={{
          boxShadow: '0 8px 24px color-mix(in oklch, var(--accent-seal) 42%, rgba(0,0,0,0.45))'
        }}
      >
        <Plus size={24} strokeWidth={1.85} />
      </motion.button>

      <MobileLazyOverlays
        deskFolios={deskFolios}
        asideDrawerData={asideDrawerData}
        suppressInlineReader={activeTabletSplit}
      />
    </div>
  );
}

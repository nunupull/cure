import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { usePinch } from '@use-gesture/react';
import {
  CalendarDays,
  ChevronDown,
  FolderOpen,
  Layers,
  Maximize2,
  Plus,
  Search,
  Sparkles,
  Wifi
} from 'lucide-react';
import { buildBacklinksIndex, projectDeskToManuscript } from '@cure/core';
import { useMobileStore } from './store/mobileStore';
import { CureLogo } from './components/CureLogo';
import { WalletDeck } from './components/WalletDeck';
import { PaperCard } from './components/PaperCard';
import { MarginAsideDrawer } from './components/MarginAsideDrawer';
import { SpatialOverview } from './components/SpatialOverview';
import { TearCaptureSheet } from './components/TearCaptureSheet';
import { SpineScrubber, type SpineTickItem } from './components/SpineScrubber';
import { CardEditorSheet } from './components/CardEditorSheet';
import { DocumentReaderSheet } from './components/DocumentReaderSheet';
import { ImageLightbox } from './components/ImageLightbox';
import { JournalSheet } from './components/JournalSheet';
import { MobileSyncSheet } from './components/MobileSyncSheet';
import { SearchSheet } from './components/SearchSheet';
import { toggleNthTaskCheckbox } from './editor/markdownCodec';
import { haptic } from './utils/haptic';

export function App() {
  const bootstrap = useMobileStore((s) => s.bootstrap);
  const connectionMode = useMobileStore((s) => s.connectionMode);
  const pairWithToken = useMobileStore((s) => s.pairWithToken);
  const enterDemoMode = useMobileStore((s) => s.enterDemoMode);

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
  const asideDrawerPlacementId = useMobileStore((s) => s.asideDrawerPlacementId);
  const setAsideDrawerPlacementId = useMobileStore((s) => s.setAsideDrawerPlacementId);
  const refilePlacementId = useMobileStore((s) => s.refilePlacementId);
  const setRefilePlacementId = useMobileStore((s) => s.setRefilePlacementId);
  const setSearchOpen = useMobileStore((s) => s.setSearchOpen);
  const focusPlacementId = useMobileStore((s) => s.focusPlacementId);
  const jumpToPlacement = useMobileStore((s) => s.jumpToPlacement);
  const banner = useMobileStore((s) => s.banner);
  const clearBanner = useMobileStore((s) => s.clearBanner);

  const captureCard = useMobileStore((s) => s.captureCard);
  const updateLeaf = useMobileStore((s) => s.updateLeaf);
  const attachAside = useMobileStore((s) => s.attachAside);
  const reorderCard = useMobileStore((s) => s.reorderCard);
  const updatePlacement = useMobileStore((s) => s.updatePlacement);
  const deletePlacement = useMobileStore((s) => s.deletePlacement);

  const [manualToken, setManualToken] = useState('');
  const [pairError, setPairError] = useState('');
  const [pullOffset, setPullOffset] = useState(0);
  const [activeTickId, setActiveTickId] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pullStartYRef = useRef<number | null>(null);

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
  const backlinks = useMemo(() => buildBacklinksIndex(leaves), [leaves]);

  // Project spatial desk -> continuous chapters + aligned marginalia using @cure/core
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

  // Optical depth pinch gesture on Continuous Stream -> zoom out into Spatial Whiteboard Overview!
  const bindPinch = usePinch(
    ({ offset: [s], last }) => {
      if (viewDepth !== 'stream') return;
      if (last && s < 0.78) {
        haptic(12);
        setViewDepth('spatial');
      }
    },
    { scaleBounds: { min: 0.5, max: 1.2 }, rubberband: true }
  );

  // Pull down at top of scroll to tear off a fresh blank paper card!
  const handleTouchStart = (e: React.TouchEvent): void => {
    if (viewDepth !== 'stream' || !scrollRef.current) return;
    if (scrollRef.current.scrollTop <= 2 && e.touches.length === 1) {
      pullStartYRef.current = e.touches[0]!.clientY;
    } else {
      pullStartYRef.current = null;
    }
  };

  const handleTouchMove = (e: React.TouchEvent): void => {
    if (pullStartYRef.current === null || e.touches.length !== 1) return;
    const dy = e.touches[0]!.clientY - pullStartYRef.current;
    if (dy > 6) {
      setPullOffset(Math.min(96, dy * 0.55));
    } else {
      setPullOffset(0);
    }
  };

  const handleTouchEnd = (): void => {
    if (pullOffset >= 56) {
      haptic(12);
      openCapture(null);
    }
    pullStartYRef.current = null;
    setPullOffset(0);
  };

  // Resolve active aside drawer data
  const asideDrawerData = useMemo(() => {
    if (!asideDrawerPlacementId || !projection) return null;
    const entry = projection.flatBody.find((b) => b.placement.id === asideDrawerPlacementId);
    if (!entry) return null;
    return {
      anchorTitle: entry.leaf.title || '当前卡片',
      asides: entry.asides.map((a) => ({ placement: a.placement, leaf: a.leaf }))
    };
  }, [asideDrawerPlacementId, projection]);

  // Auth / Pairing screen (only shown if LAN bridge requires pairing token)
  if (connectionMode === 'auth-required') {
    return (
      <div className="cure-mobile-surface cure-safe-top cure-safe-bottom flex h-full w-full flex-col items-center justify-center px-6">
        <div className="cure-paper-card w-full max-w-[360px] rounded-[22px] p-6 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-[14px] bg-sunken ring-1 ring-[var(--hairline)]">
            <CureLogo size={26} />
          </div>
          <h1 className="mt-4 text-[18px] font-semibold text-ink">连接 Cure 桌面端</h1>
          <p className="mt-1.5 text-[13px] leading-relaxed text-ink-muted">
            用手机相机扫描 Cure 桌面端右上角「手机扫码直连」二维码，或粘贴配对码。
          </p>
          <form
            className="mt-5 space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              setPairError('');
              const ok = await pairWithToken(manualToken);
              if (!ok) setPairError('配对码无效或已过期，请重新扫码');
            }}
          >
            <input
              value={manualToken}
              onChange={(e) => setManualToken(e.target.value)}
              placeholder="输入配对码…"
              className="w-full rounded-[12px] border border-[var(--hairline-strong)] bg-sunken px-3.5 py-2.5 text-[14px] text-ink focus:border-[var(--accent-seal)] focus:outline-none"
            />
            {pairError && <div className="text-[12px] text-[var(--sem-danger)]">{pairError}</div>}
            <button
              type="submit"
              className="w-full rounded-[12px] bg-[var(--accent-seal)] py-2.5 text-[14px] font-semibold text-[var(--ink-on-seal)]"
            >
              确认配对
            </button>
          </form>
          <button
            type="button"
            onClick={enterDemoMode}
            className="mt-3 text-[12.5px] text-ink-muted underline underline-offset-4"
          >
            先以离线体验模式打开
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="cure-mobile-surface relative flex h-full w-full flex-col overflow-hidden">
      {/* Ultra-minimal top bar: Desk Wallet Trigger | Search + Depth Zoom */}
      <header
        style={{ backgroundColor: 'var(--surface-shell)' }}
        className="cure-safe-top relative z-30 flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline)] px-3.5 py-2"
      >
        <button
          type="button"
          onClick={() => {
            haptic(8);
            setWalletOpen(true);
          }}
          className="flex min-w-0 items-center gap-2 rounded-full py-1 pr-2.5 pl-1.5 active:bg-sunken"
        >
          <CureLogo size={19} />
          <span className="truncate text-[15px] font-semibold tracking-tight text-ink">
            {activeDesk?.title || 'Cure'}
          </span>
          <ChevronDown size={14} className="shrink-0 text-ink-muted" />
          {(connectionMode === 'lan' || connectionMode === 'cloud' || connectionMode === 'offline') && (
            <span
              title={
                connectionMode === 'offline'
                  ? `离线缓存${pendingOutboxCount ? `（待同步 ${pendingOutboxCount} 条）` : ''}`
                  : syncStatus === 'syncing'
                    ? '正在同步'
                    : '实时已同步'
              }
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{
                backgroundColor:
                  connectionMode === 'offline' || pendingOutboxCount > 0
                    ? 'var(--sem-warning)'
                    : 'var(--sem-success)'
              }}
            />
          )}
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            aria-label="今日日记"
            onClick={() => {
              haptic(8);
              setJournalOpen(true);
            }}
            className="flex h-9 w-9 items-center justify-center rounded-full text-ink-secondary active:bg-sunken"
          >
            <CalendarDays size={17} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            aria-label="全局搜索"
            onClick={() => setSearchOpen(true)}
            className="flex h-9 w-9 items-center justify-center rounded-full text-ink-secondary active:bg-sunken"
          >
            <Search size={17} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            aria-label={viewDepth === 'stream' ? '景深退远看白板全景' : '推近回连续阅读流'}
            onClick={() => {
              haptic(10);
              setViewDepth(viewDepth === 'stream' ? 'spatial' : 'stream');
            }}
            className="flex h-9 items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium transition-colors"
            style={{
              backgroundColor:
                viewDepth === 'spatial' ? 'var(--accent-seal-soft)' : 'var(--surface-sunken)',
              color: viewDepth === 'spatial' ? 'var(--accent-seal)' : 'var(--ink-secondary)'
            }}
          >
            {viewDepth === 'stream' ? <Layers size={15} /> : <Maximize2 size={14.5} />}
            <span>{viewDepth === 'stream' ? '全景' : '推近'}</span>
          </button>
        </div>
      </header>

      {/* Main Optical Depth Stage: Continuous Stream <-> Spatial Whiteboard */}
      <main className="relative min-h-0 flex-1 overflow-hidden">
        <AnimatePresence mode="sync">
          {viewDepth === 'spatial' ? (
            <SpatialOverview
              key="spatial"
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
          ) : (
            <motion.div
              key="stream"
              initial={{ opacity: 0, scale: 0.97 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              className="h-full w-full"
            >
              <div
                ref={scrollRef}
                {...bindPinch()}
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
                className="cure-no-scrollbar h-full w-full overflow-y-auto px-4 pt-3 pb-28"
                style={{ touchAction: 'pan-y' }}
              >
              {/* Pull-down tear-off elastic indicator */}
              {pullOffset > 4 && (
                <div
                  style={{ height: pullOffset }}
                  className="flex items-center justify-center overflow-hidden transition-[height] duration-75"
                >
                  <div
                    className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-medium"
                    style={{
                      backgroundColor:
                        pullOffset >= 56 ? 'var(--accent-seal-soft)' : 'var(--surface-sunken)',
                      color: pullOffset >= 56 ? 'var(--accent-seal)' : 'var(--ink-muted)'
                    }}
                  >
                    <Sparkles size={12.5} />
                    <span>{pullOffset >= 56 ? '松手撕出一张新纸卡' : '继续下拉撕出新纸卡'}</span>
                  </div>
                </div>
              )}

              <div className="mx-auto max-w-[540px] space-y-6">
                {projection && projection.chapters.length > 0 ? (
                  projection.chapters.map((chapter) => (
                    <section key={chapter.id} className="space-y-3.5">
                      {chapter.folioId && (
                        <div className="flex items-center gap-2 px-1 pt-1">
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{ backgroundColor: 'var(--accent-seal)' }}
                          />
                          <h2 className="text-[13px] font-semibold tracking-tight text-ink-secondary">
                            {chapter.title}
                          </h2>
                          <span className="cure-tabular rounded-full bg-sunken px-1.5 py-0.2 text-[10.5px] text-ink-muted">
                            {chapter.items.length}
                          </span>
                        </div>
                      )}

                      {chapter.items.map((item) => {
                        const incoming = backlinks.incoming.get(item.leaf.id) ?? [];
                        const outgoing = backlinks.outgoing.get(item.leaf.id) ?? [];
                        const src = item.leaf.sourceId ? sourcesById.get(item.leaf.sourceId) ?? null : null;

                        return (
                          <PaperCard
                            key={item.placement.id}
                            placement={item.placement}
                            leaf={item.leaf}
                            asides={item.asides.map((a) => ({ placement: a.placement, leaf: a.leaf }))}
                            source={src}
                            folios={deskFolios}
                            incomingLinks={incoming.map((b) => ({
                              sourceLeafId: b.sourceLeafId,
                              sourceTitle: b.sourceTitle
                            }))}
                            outgoingLinks={outgoing.map((o) => ({
                              targetTitle: o.target,
                              resolvedLeafId: o.resolvedLeafId
                            }))}
                            highlighted={focusPlacementId === item.placement.id}
                            onEdit={() => setEditingLeafId(item.leaf.id)}
                            onOpenAsideDrawer={() => setAsideDrawerPlacementId(item.placement.id)}
                            onAddAside={() => openCapture(item.placement.id)}
                            onJumpLeaf={(lid) => {
                              const p = placements.find((x) => x.leafId === lid);
                              if (p) jumpToPlacement(p.id);
                              else setEditingLeafId(lid);
                            }}
                            onUpdateRole={(role) =>
                              void updatePlacement(item.placement.id, { flowRole: role })
                            }
                            onMoveFolio={(fid) =>
                              void updatePlacement(item.placement.id, { folioId: fid })
                            }
                            onToggleTask={(idx) =>
                              void updateLeaf(item.leaf.id, toggleNthTaskCheckbox(item.leaf.contentMd, idx))
                            }
                            onDelete={() => void deletePlacement(item.placement.id)}
                          />
                        );
                      })}
                    </section>
                  ))
                ) : connectionMode === 'connecting' ? (
                  <div className="space-y-3.5 pt-4">
                    {[160, 190, 140].map((h, i) => (
                      <div
                        key={i}
                        style={{ height: h }}
                        className="animate-pulse rounded-[16px] bg-sunken/70 ring-1 ring-[var(--hairline)]"
                      />
                    ))}
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center py-24 text-center">
                    <div className="text-[15px] font-medium text-ink-secondary">这张白板还是空的</div>
                    <div className="mt-1.5 text-[13px] text-ink-muted">
                      下拉屏幕或点右下角按钮，撕出第一张纸卡
                    </div>
                  </div>
                )}
              </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Right-edge tactile spine scrubber (only in Continuous Stream) */}
        {viewDepth === 'stream' && (
          <SpineScrubber
            items={spineItems}
            activeId={activeTickId ?? focusPlacementId}
            onSelect={(pid) => {
              setActiveTickId(pid);
              const el = document.querySelector(`[data-mobile-placement="${pid}"]`);
              el?.scrollIntoView({ behavior: 'auto', block: 'center' });
            }}
          />
        )}
      </main>

      {/* Quiet auto-filing toast pill with 1-tap "改分组" */}
      <AnimatePresence>
        {banner && (
          <motion.div
            key={banner.id}
            initial={{ y: 24, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 24, opacity: 0 }}
            className="cure-safe-bottom fixed right-4 bottom-20 left-4 z-40 flex justify-center pointer-events-none"
          >
            <div className="cure-elevated pointer-events-auto inline-flex max-w-full items-center gap-2.5 rounded-full px-4 py-2 text-[12.5px] font-medium text-ink">
              <Wifi size={12.5} className="shrink-0 text-[var(--sem-success)]" />
              <span className="truncate">{banner.message}</span>
              {banner.canRefile && banner.placementId && deskFolios.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    setRefilePlacementId(banner.placementId!);
                    clearBanner();
                  }}
                  className="shrink-0 rounded-full bg-[var(--accent-seal-soft)] px-2.5 py-0.5 text-[11.5px] font-semibold text-[var(--accent-seal)]"
                >
                  改分组
                </button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Single quiet thumb FAB for 1-tap tear-off card */}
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
        <Plus size={24} strokeWidth={2.2} />
      </motion.button>

      {/* Quick Refile Sheet (triggered from "改分组" in auto-file banner) */}
      <AnimatePresence>
        {refilePlacementId && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setRefilePlacementId(null)}
            className="fixed inset-0 z-50 flex items-end bg-[var(--surface-scrim)] p-3"
          >
            <motion.div
              initial={{ y: '100%' }}
              animate={{ y: 0 }}
              exit={{ y: '100%' }}
              onClick={(e) => e.stopPropagation()}
              style={{ backgroundColor: 'var(--surface-paper)' }}
              className="cure-safe-bottom cure-paper-card w-full rounded-[20px] p-4"
            >
              <div className="mb-3 flex items-center gap-2 text-[13.5px] font-semibold text-ink">
                <FolderOpen size={15} style={{ color: 'var(--accent-seal)' }} />
                <span>改归入其他分组</span>
              </div>
              <div className="space-y-1.5">
                {deskFolios.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={async () => {
                      await updatePlacement(refilePlacementId, { folioId: f.id });
                      setRefilePlacementId(null);
                    }}
                    className="flex w-full items-center justify-between rounded-[12px] bg-sunken/70 px-3.5 py-2.5 text-left text-[14px] font-medium text-ink active:bg-sunken"
                  >
                    <span className="truncate">{f.title}</span>
                  </button>
                ))}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Overlays */}
      <WalletDeck />
      <JournalSheet />
      <MobileSyncSheet />
      <DocumentReaderSheet />
      <ImageLightbox />
      <TearCaptureSheet />
      <CardEditorSheet />
      <SearchSheet />
      <MarginAsideDrawer
        open={Boolean(asideDrawerData)}
        anchorTitle={asideDrawerData?.anchorTitle ?? ''}
        asides={asideDrawerData?.asides ?? []}
        onClose={() => setAsideDrawerPlacementId(null)}
        onEditAside={(lid) => {
          setAsideDrawerPlacementId(null);
          setEditingLeafId(lid);
        }}
        onQuickAddAside={async (text) => {
          if (!asideDrawerPlacementId) return;
          await captureCard({ contentMd: text, attachToPlacementId: asideDrawerPlacementId });
        }}
      />
    </div>
  );
}

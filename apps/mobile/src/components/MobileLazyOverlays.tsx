import { Suspense, lazy, useEffect, useState } from 'react';
import type { Folio, Leaf, Placement } from '@cure/core';
import { useMobileStore } from '../store/mobileStore';

const loadTearCaptureSheet = () =>
  import('./TearCaptureSheet').then((m) => ({ default: m.TearCaptureSheet }));
const loadCardEditorSheet = () =>
  import('./CardEditorSheet').then((m) => ({ default: m.CardEditorSheet }));
const loadWalletDeck = () =>
  import('./WalletDeck').then((m) => ({ default: m.WalletDeck }));
const loadJournalSheet = () =>
  import('./JournalSheet').then((m) => ({ default: m.JournalSheet }));
const loadMobileSyncSheet = () =>
  import('./MobileSyncSheet').then((m) => ({ default: m.MobileSyncSheet }));
const loadDocumentReaderSheet = () =>
  import('./DocumentReaderSheet').then((m) => ({ default: m.DocumentReaderSheet }));
const loadImageLightbox = () =>
  import('./ImageLightbox').then((m) => ({ default: m.ImageLightbox }));
const loadSearchSheet = () =>
  import('./SearchSheet').then((m) => ({ default: m.SearchSheet }));
const loadMarginAsideDrawer = () =>
  import('./MarginAsideDrawer').then((m) => ({ default: m.MarginAsideDrawer }));
const loadRefileFolioSheet = () =>
  import('./RefileFolioSheet').then((m) => ({ default: m.RefileFolioSheet }));
const loadMobileHistorySheet = () =>
  import('./MobileHistorySheet').then((m) => ({ default: m.MobileHistorySheet }));

const LazyTearCaptureSheet = lazy(loadTearCaptureSheet);
const LazyCardEditorSheet = lazy(loadCardEditorSheet);
const LazyWalletDeck = lazy(loadWalletDeck);
const LazyJournalSheet = lazy(loadJournalSheet);
const LazyMobileSyncSheet = lazy(loadMobileSyncSheet);
const LazyDocumentReaderSheet = lazy(loadDocumentReaderSheet);
const LazyImageLightbox = lazy(loadImageLightbox);
const LazySearchSheet = lazy(loadSearchSheet);
const LazyMarginAsideDrawer = lazy(loadMarginAsideDrawer);
const LazyRefileFolioSheet = lazy(loadRefileFolioSheet);
const LazyMobileHistorySheet = lazy(loadMobileHistorySheet);

export function MobileLazyOverlays({
  deskFolios,
  asideDrawerData,
  suppressInlineReader = false
}: {
  deskFolios: Folio[];
  asideDrawerData: {
    anchorTitle: string;
    asides: Array<{ placement: Placement; leaf: Leaf }>;
  } | null;
  suppressInlineReader?: boolean;
}) {
  const walletOpen = useMobileStore((s) => s.walletOpen);
  const journalOpen = useMobileStore((s) => s.journalOpen);
  const syncSettingsOpen = useMobileStore((s) => s.syncSettingsOpen);
  const readingLeafId = useMobileStore((s) => s.readingLeafId);
  const readingSourceTarget = useMobileStore((s) => s.readingSourceTarget);
  const lightboxImage = useMobileStore((s) => s.lightboxImage);
  const captureOpen = useMobileStore((s) => s.captureOpen);
  const editingLeafId = useMobileStore((s) => s.editingLeafId);
  const historyLeafId = useMobileStore((s) => s.historyLeafId);
  const searchOpen = useMobileStore((s) => s.searchOpen);
  const asideDrawerPlacementId = useMobileStore((s) => s.asideDrawerPlacementId);
  const setAsideDrawerPlacementId = useMobileStore((s) => s.setAsideDrawerPlacementId);
  const refilePlacementId = useMobileStore((s) => s.refilePlacementId);
  const setRefilePlacementId = useMobileStore((s) => s.setRefilePlacementId);
  const setEditingLeafId = useMobileStore((s) => s.setEditingLeafId);
  const captureCard = useMobileStore((s) => s.captureCard);
  const updatePlacement = useMobileStore((s) => s.updatePlacement);

  const [mounted, setMounted] = useState<Record<string, boolean>>({});

  // Speculative idle pre-warming after first paint so first tap on `+` or card editor opens in 0ms
  useEffect(() => {
    let idleId: number | null = null;
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const timer = window.setTimeout(() => {
      const prewarm = () => {
        void loadTearCaptureSheet();
        void loadCardEditorSheet();
      };
      if (typeof w.requestIdleCallback === 'function') {
        idleId = w.requestIdleCallback(prewarm, { timeout: 1500 });
      } else {
        prewarm();
      }
    }, 750);
    return () => {
      window.clearTimeout(timer);
      if (idleId !== null && typeof w.cancelIdleCallback === 'function') {
        w.cancelIdleCallback(idleId);
      }
    };
  }, []);

  useEffect(() => {
    const next: Record<string, boolean> = {};
    if (walletOpen) next.wallet = true;
    if (journalOpen) next.journal = true;
    if (syncSettingsOpen) next.sync = true;
    if (readingLeafId || readingSourceTarget) next.reader = true;
    if (lightboxImage) next.lightbox = true;
    if (captureOpen) next.capture = true;
    if (editingLeafId) next.editor = true;
    if (historyLeafId) next.history = true;
    if (searchOpen) next.search = true;
    if (asideDrawerPlacementId) next.aside = true;
    if (refilePlacementId) next.refile = true;
    if (Object.keys(next).some((k) => !mounted[k])) {
      setMounted((prev) => ({ ...prev, ...next }));
    }
  }, [
    walletOpen,
    journalOpen,
    syncSettingsOpen,
    readingLeafId,
    readingSourceTarget,
    lightboxImage,
    captureOpen,
    editingLeafId,
    historyLeafId,
    searchOpen,
    asideDrawerPlacementId,
    refilePlacementId,
    mounted
  ]);

  return (
    <Suspense fallback={null}>
      {(refilePlacementId !== null || mounted.refile) && (
        <LazyRefileFolioSheet
          placementId={refilePlacementId}
          folios={deskFolios}
          onSelectFolio={(pid, fid) => updatePlacement(pid, { folioId: fid })}
          onClose={() => setRefilePlacementId(null)}
        />
      )}
      {(walletOpen || mounted.wallet) && <LazyWalletDeck />}
      {(journalOpen || mounted.journal) && <LazyJournalSheet />}
      {(syncSettingsOpen || mounted.sync) && <LazyMobileSyncSheet />}
      {!suppressInlineReader && (readingLeafId !== null || readingSourceTarget !== null || mounted.reader) && (
        <LazyDocumentReaderSheet />
      )}
      {(lightboxImage !== null || mounted.lightbox) && <LazyImageLightbox />}
      {(captureOpen || mounted.capture) && <LazyTearCaptureSheet />}
      {(editingLeafId !== null || mounted.editor) && <LazyCardEditorSheet />}
      {(historyLeafId !== null || mounted.history) && <LazyMobileHistorySheet />}
      {(searchOpen || mounted.search) && <LazySearchSheet />}
      {(asideDrawerPlacementId !== null || mounted.aside) && (
        <LazyMarginAsideDrawer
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
      )}
    </Suspense>
  );
}

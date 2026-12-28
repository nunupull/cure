/**
 * Navigation, overlay sheet, toast banner, demo seed, and paper/typography appearance actions
 * extracted from `mobileStore.ts` to keep store orchestration modular and under the ratchet limit.
 */

import { createWelcomeSeed } from '@cure/core';
import {
  persistAndApplyMobileAppearance,
  type MobileState
} from './mobileTransport';

type StoreSet = (
  partial:
    | Partial<MobileState>
    | ((state: MobileState) => Partial<MobileState>)
) => void;
type StoreGet = () => MobileState;

export function createMobileUiActions({
  get,
  set
}: {
  get: StoreGet;
  set: StoreSet;
}) {
  let bannerTimer: ReturnType<typeof setTimeout> | null = null;

  return {
    enterDemoMode: () => {
      const seed = createWelcomeSeed(Date.now());
      const deskId = get().activeDeskId ?? seed.desk.id;
      set({
        connectionMode: 'demo',
        desks: [seed.desk],
        folios: seed.folios,
        placements: seed.placements,
        threads: seed.threads,
        leaves: seed.leaves,
        sources: [],
        annotations: [],
        blobs: [],
        activeDeskId: deskId,
        deskTrailIds: [deskId],
        lastSyncedAt: Date.now()
      });
    },

    setActiveDesk: (deskId: string): void =>
      set({
        activeDeskId: deskId,
        deskTrailIds: [deskId],
        walletOpen: false,
        asideDrawerPlacementId: null
      }),

    enterSubDesk: (deskId: string): void =>
      set((s) => {
        const base =
          s.deskTrailIds.length > 0
            ? s.deskTrailIds
            : s.activeDeskId
              ? [s.activeDeskId]
              : [];
        const idx = base.indexOf(deskId);
        const nextTrail =
          idx >= 0 ? base.slice(0, idx + 1) : [...base, deskId];
        return {
          activeDeskId: deskId,
          deskTrailIds: nextTrail,
          asideDrawerPlacementId: null
        };
      }),

    navigateBreadcrumbDesk: (deskId: string): void =>
      set((s) => {
        const idx = s.deskTrailIds.indexOf(deskId);
        return {
          activeDeskId: deskId,
          deskTrailIds: idx >= 0 ? s.deskTrailIds.slice(0, idx + 1) : [deskId],
          asideDrawerPlacementId: null
        };
      }),

    setViewDepth: (depth: MobileState['viewDepth']): void =>
      set({ viewDepth: depth, asideDrawerPlacementId: null }),
    setWalletOpen: (open: boolean): void => set({ walletOpen: open }),
    setJournalOpen: (open: boolean): void =>
      set({ journalOpen: open, walletOpen: false }),
    setSyncSettingsOpen: (
      open: boolean,
      tab?: MobileState['activeSyncTab']
    ): void =>
      set((s) => ({
        syncSettingsOpen: open,
        ...(tab ? { activeSyncTab: tab } : { activeSyncTab: s.activeSyncTab })
      })),
    setActiveSyncTab: (tab: MobileState['activeSyncTab']): void =>
      set({ activeSyncTab: tab }),
    setReadingLeafId: (leafId: string | null): void =>
      set({
        readingLeafId: leafId,
        ...(leafId === null ? { readingSourceTarget: null } : {})
      }),
    openSourceReader: (sourceId: string, page: number | null = null): void =>
      set({ readingSourceTarget: { sourceId, page }, readingLeafId: null }),
    closeDocumentReader: (): void =>
      set({ readingLeafId: null, readingSourceTarget: null }),
    setLightboxImage: (img: MobileState['lightboxImage']): void =>
      set({ lightboxImage: img }),
    openCapture: (
      attachToPlacementId: string | null = null,
      initialMarkdown = ''
    ): void =>
      set({
        captureOpen: true,
        captureAttachPlacementId: attachToPlacementId,
        captureInitialMarkdown: initialMarkdown
      }),
    closeCapture: (): void =>
      set({
        captureOpen: false,
        captureAttachPlacementId: null,
        captureInitialMarkdown: ''
      }),
    setEditingLeafId: (leafId: string | null): void =>
      set({ editingLeafId: leafId }),
    setHistoryLeafId: (leafId: string | null): void =>
      set({ historyLeafId: leafId }),
    setAsideDrawerPlacementId: (placementId: string | null): void =>
      set({ asideDrawerPlacementId: placementId }),
    setRefilePlacementId: (placementId: string | null): void =>
      set({ refilePlacementId: placementId }),
    setSearchOpen: (open: boolean): void =>
      set((s) => ({
        searchOpen: open,
        initialSearchTag: open ? s.initialSearchTag : null
      })),
    openSearchWithTag: (tag: string | null): void =>
      set({ searchOpen: true, initialSearchTag: tag }),

    jumpToPlacement: (placementId: string): void => {
      const p = get().placements.find((x) => x.id === placementId);
      set({
        ...(p ? { activeDeskId: p.deskId } : {}),
        viewDepth: 'stream',
        walletOpen: false,
        searchOpen: false,
        initialSearchTag: null,
        focusPlacementId: placementId
      });
      setTimeout(() => {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('cure:mobile:scroll-to-placement', {
              detail: { placementId, behavior: 'smooth' }
            })
          );
        }
        if (typeof document !== 'undefined') {
          document
            .querySelector(`[data-mobile-placement="${placementId}"]`)
            ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }, 120);
      setTimeout(() => {
        if (get().focusPlacementId === placementId) {
          set({ focusPlacementId: null });
        }
      }, 1800);
    },

    clearBanner: (): void => {
      if (bannerTimer !== null) clearTimeout(bannerTimer);
      bannerTimer = null;
      set({ banner: null });
    },

    showBanner: (b: Omit<NonNullable<MobileState['banner']>, 'id'>): void => {
      if (bannerTimer !== null) clearTimeout(bannerTimer);
      const id = Date.now();
      set({ banner: { ...b, id } });
      bannerTimer = setTimeout(() => {
        if (get().banner?.id === id) set({ banner: null });
      }, b.onUndo ? 5600 : 3600);
    },

    setTheme: (pref: MobileState['theme']): void => {
      set({ theme: pref });
      persistAndApplyMobileAppearance({ ...get(), theme: pref });
    },
    setPaperStock: (paperStock: MobileState['paperStock']): void => {
      set({ paperStock });
      persistAndApplyMobileAppearance({ ...get(), paperStock });
    },
    setReadingVoice: (readingVoice: MobileState['readingVoice']): void => {
      set({ readingVoice });
      persistAndApplyMobileAppearance({ ...get(), readingVoice });
    },
    setReadingScale: (readingScale: MobileState['readingScale']): void => {
      set({ readingScale });
      persistAndApplyMobileAppearance({ ...get(), readingScale });
    }
  };
}

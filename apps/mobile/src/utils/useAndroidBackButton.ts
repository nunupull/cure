/**
 * Android Native Hardware Back Button & System Bar integration for Cure Mobile.
 * Closes open overlays, drawers, sheets, and spatial overview one level at a time
 * instead of killing the app on the first back swipe.
 */

import { useEffect } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import type { MobileState } from '../store/mobileTransport';
import { useMobileStore } from '../store/mobileStore';
import { isNativeMobileRuntime } from './mobileHttp';

export type BackButtonClosableState = Pick<
  MobileState,
  | 'lightboxImage'
  | 'setLightboxImage'
  | 'captureOpen'
  | 'closeCapture'
  | 'editingLeafId'
  | 'setEditingLeafId'
  | 'readingLeafId'
  | 'setReadingLeafId'
  | 'syncSettingsOpen'
  | 'setSyncSettingsOpen'
  | 'journalOpen'
  | 'setJournalOpen'
  | 'searchOpen'
  | 'setSearchOpen'
  | 'refilePlacementId'
  | 'setRefilePlacementId'
  | 'asideDrawerPlacementId'
  | 'setAsideDrawerPlacementId'
  | 'walletOpen'
  | 'setWalletOpen'
  | 'viewDepth'
  | 'setViewDepth'
> &
  Partial<
    Pick<
      MobileState,
      | 'historyLeafId'
      | 'setHistoryLeafId'
      | 'readingSourceTarget'
      | 'closeDocumentReader'
      | 'deskTrailIds'
      | 'activeDeskId'
      | 'navigateBreadcrumbDesk'
    >
  >;

/**
 * Deterministically closes the topmost open mobile overlay or returns from
 * spatial overview to continuous stream. Returns `true` if handled in-app,
 * or `false` when already at the root stream view.
 */
export function popTopMobileOverlay(state: BackButtonClosableState): boolean {
  if (state.lightboxImage !== null) {
    state.setLightboxImage(null);
    return true;
  }
  if (state.captureOpen) {
    state.closeCapture();
    return true;
  }
  if (state.historyLeafId && state.setHistoryLeafId) {
    state.setHistoryLeafId(null);
    return true;
  }
  if (state.editingLeafId !== null) {
    state.setEditingLeafId(null);
    return true;
  }
  if (state.readingLeafId !== null || state.readingSourceTarget) {
    if (state.closeDocumentReader) state.closeDocumentReader();
    else state.setReadingLeafId(null);
    return true;
  }
  if (state.syncSettingsOpen) {
    state.setSyncSettingsOpen(false);
    return true;
  }
  if (state.journalOpen) {
    state.setJournalOpen(false);
    return true;
  }
  if (state.searchOpen) {
    state.setSearchOpen(false);
    return true;
  }
  if (state.refilePlacementId !== null) {
    state.setRefilePlacementId(null);
    return true;
  }
  if (state.asideDrawerPlacementId !== null) {
    state.setAsideDrawerPlacementId(null);
    return true;
  }
  if (state.walletOpen) {
    state.setWalletOpen(false);
    return true;
  }
  if (state.viewDepth === 'spatial') {
    state.setViewDepth('stream');
    return true;
  }
  if (
    state.deskTrailIds &&
    state.deskTrailIds.length > 1 &&
    state.navigateBreadcrumbDesk
  ) {
    const parentId = state.deskTrailIds[state.deskTrailIds.length - 2];
    if (parentId && parentId !== state.activeDeskId) {
      state.navigateBreadcrumbDesk(parentId);
      return true;
    }
  }
  return false;
}

export function useAndroidBackButton(): void {
  useEffect(() => {
    if (!isNativeMobileRuntime()) return;
    let handlePromise: ReturnType<typeof CapacitorApp.addListener> | null = null;
    try {
      handlePromise = CapacitorApp.addListener('backButton', () => {
        const handled = popTopMobileOverlay(useMobileStore.getState());
        if (!handled) {
          void CapacitorApp.minimizeApp().catch(() => {
            CapacitorApp.exitApp();
          });
        }
      });
    } catch {
      // ignore outside native Capacitor host
    }
    return () => {
      if (handlePromise) {
        void handlePromise.then((h) => h.remove()).catch(() => {});
      }
    };
  }, []);
}

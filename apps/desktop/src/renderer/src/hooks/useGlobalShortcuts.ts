/**
 * IME-safe, input-safe global & canvas keyboard shortcuts for Cure Desktop.
 * Extracted from `App.tsx` and upgraded with `v0.4.0` spatial clipboard gestures:
 * - `Ctrl/Cmd+C`: Copy selected whiteboard cards
 * - `Ctrl/Cmd+D`: Offset-duplicate selected whiteboard cards (or open Daybook when no card is selected)
 * - `Ctrl/Cmd+Shift+V`: Paste synced multi-placement reference cards (`1 Leaf -> N Placements`)
 *   (Standard `Ctrl/Cmd+V` is handled synchronously by the DOM `paste` listener in `useDeskMediaDrop.ts`
 *   so OS screenshots, files, URLs, plain text, and copied Cure cards share one zero-conflict pipeline.)
 */

import { useEffect } from 'react';
import { formatDaybookDate } from '@cure/core';
import {
  copySelectedPlacementsToClipboard,
  duplicateSelectedPlacementsOffset,
  getRecentCanvasPointerWorld,
  hasInternalCopiedCards,
  pasteInternalCardsIfMatching
} from '../components/desk/deskClipboard';
import { useUiStore } from '../store/uiStore';
import { undoStack, useVaultStore } from '../store/vaultStore';

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    el.isContentEditable ||
    Boolean(el.closest('[contenteditable="true"]'))
  );
}

export function useGlobalShortcuts(): void {
  const discardEphemeralDesk = useVaultStore((s) => s.discardEphemeralDesk);
  const removePlacements = useVaultStore((s) => s.removePlacements);
  const removeFolios = useVaultStore((s) => s.removeFolios);
  const removeThread = useVaultStore((s) => s.removeThread);
  const wrapPlacementsInFolio = useVaultStore((s) => s.wrapPlacementsInFolio);

  const setPage = useUiStore((s) => s.setPage);
  const closeTab = useUiStore((s) => s.closeTab);
  const setViewMode = useUiStore((s) => s.setViewMode);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const openCommandPalette = useUiStore((s) => s.openCommandPalette);
  const closeCommandPalette = useUiStore((s) => s.closeCommandPalette);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setInspectorLeafId = useUiStore((s) => s.setInspectorLeafId);
  const setAssistantOpen = useUiStore((s) => s.setAssistantOpen);
  const setDaybookDate = useUiStore((s) => s.setDaybookDate);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing || e.key === 'Process') return;
      const mod = e.metaKey || e.ctrlKey;
      const ui = useUiStore.getState();
      const editable = isEditableTarget(e.target);

      const onCanvasView =
        ui.page === 'desk' &&
        (ui.viewMode === 'desk' || ui.viewMode === 'split') &&
        !ui.settingsOpen &&
        !ui.commandPaletteOpen;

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

      // On Whiteboard with cards selected, Ctrl/Cmd+D duplicates selected cards; otherwise opens Daybook
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        if (!editable && onCanvasView && ui.activeDeskId && ui.selectedPlacementIds.size > 0) {
          void duplicateSelectedPlacementsOffset(ui.activeDeskId, [...ui.selectedPlacementIds]);
          return;
        }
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

      if (editable || !onCanvasView) return;

      // Spatial Card Copy (`Ctrl/Cmd+C`) when no text selection is active
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'c' && ui.activeDeskId) {
        const domSel = window.getSelection();
        if (domSel && !domSel.isCollapsed && domSel.toString().trim().length > 0) {
          return;
        }
        if (ui.selectedPlacementIds.size > 0) {
          e.preventDefault();
          copySelectedPlacementsToClipboard(ui.activeDeskId, [...ui.selectedPlacementIds]);
        }
        return;
      }

      // Synced Multi-Placement Reference Paste (`Ctrl/Cmd+Shift+V`)
      if (mod && e.shiftKey && e.key.toLowerCase() === 'v' && ui.activeDeskId) {
        if (hasInternalCopiedCards()) {
          e.preventDefault();
          void pasteInternalCardsIfMatching(ui.activeDeskId, {
            mode: 'reference',
            anchorWorld: getRecentCanvasPointerWorld(ui.activeDeskId)
          });
        }
        return;
      }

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
        if (
          tgt &&
          (tgt.tagName === 'BUTTON' ||
            tgt.tagName === 'SELECT' ||
            tgt.tagName === 'A' ||
            tgt.closest('button, a, select, [role="button"]'))
        ) {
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
}

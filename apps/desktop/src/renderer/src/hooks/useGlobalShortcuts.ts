/**
 * IME-safe, input-safe global & canvas keyboard shortcuts for Cure Desktop (`v0.6.0`):
 * - `Ctrl/Cmd+1..5`: Whiteboard / Split / Manuscript / Mindmap / Knowledge Graph
 * - `Ctrl/Cmd+A`: Select all visible cards & folios on active whiteboard
 * - `Arrow` / `Shift+Arrow`: `1px` / `20px` undoable card & folio precision nudge
 * - `Alt+Arrow`: Directional spatial neighbor focus + smooth camera pan
 * - `Enter`: Enter prose editing on selected card or open Sub-Board Portal
 * - `Ctrl/Cmd+C`, `Ctrl/Cmd+D`, `Ctrl/Cmd+Shift+V`: Spatial card copy, duplicate & synced reference paste
 */

import { useEffect } from 'react';
import { CURE_CONSTANTS, formatDaybookDate } from '@cure/core';
import {
  copySelectedPlacementsToClipboard,
  duplicateSelectedPlacementsOffset,
  getRecentCanvasPointerWorld,
  hasInternalCopiedCards,
  pasteInternalCardsIfMatching
} from '../components/desk/deskClipboard';
import {
  buildKeyboardNudgeMoves,
  findDirectionalSpatialNeighbor,
  keyToArrowDirection,
  listVisibleDeskPlacements,
  resolveEnterActionForPlacement
} from '../components/desk/spatialKeyboardNav';
import { openSubDeskFromPortal } from '../components/desk/subDeskActions';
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
  const batchMoveObjects = useVaultStore((s) => s.batchMoveObjects);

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
      if (e.defaultPrevented || e.isComposing || e.key === 'Process') return;
      const mod = e.metaKey || e.ctrlKey;
      const ui = useUiStore.getState();
      const editable = isEditableTarget(e.target);

      const onCanvasView =
        ui.page === 'desk' &&
        (ui.viewMode === 'desk' || ui.viewMode === 'split') &&
        !ui.settingsOpen &&
        !ui.commandPaletteOpen;

      if (e.key === 'Escape') {
        if (ui.commandPaletteOpen) { closeCommandPalette(); return; }
        if (ui.settingsOpen) { setSettingsOpen(false); return; }
        if (ui.focusingPlacementId) { ui.setFocusingPlacement(null); return; }
        if (ui.tool !== 'select') { ui.setTool('select'); return; }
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
      if (mod && e.key === '1') { e.preventDefault(); setPage('desk'); setViewMode('desk'); return; }
      if (mod && e.key === '2') { e.preventDefault(); setPage('desk'); setViewMode('split'); return; }
      if (mod && e.key === '3') { e.preventDefault(); setPage('desk'); setViewMode('manuscript'); return; }
      if (mod && e.key === '4') { e.preventDefault(); setPage('desk'); setViewMode('mindmap'); return; }
      if (mod && e.key === '5') { e.preventDefault(); setPage('desk'); setViewMode('graph'); return; }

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

      if (!editable && !ui.commandPaletteOpen && !ui.settingsOpen) {
        if (mod && e.key.toLowerCase() === 'z') {
          e.preventDefault();
          if (e.shiftKey) undoStack.redo();
          else undoStack.undo();
          return;
        }
        if (mod && !e.shiftKey && e.key.toLowerCase() === 'y') {
          e.preventDefault();
          undoStack.redo();
          return;
        }
      }

      if (editable || !onCanvasView) return;

      // Select all visible cards & folios on active whiteboard (`Ctrl/Cmd+A`)
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'a' && ui.activeDeskId) {
        const domSel = window.getSelection();
        if (domSel && !domSel.isCollapsed && domSel.toString().trim().length > 0) return;
        e.preventDefault();
        const vs = useVaultStore.getState();
        const visibleP = listVisibleDeskPlacements({
          deskId: ui.activeDeskId,
          placementIdsByDesk: vs.placementIdsByDesk,
          folioIdsByDesk: vs.folioIdsByDesk,
          placements: vs.placements,
          folios: vs.folios
        });
        const folioIds = [...(vs.folioIdsByDesk.get(ui.activeDeskId) ?? [])].filter((fid) =>
          vs.folios.has(fid)
        );
        ui.setSelection(visibleP.map((p) => p.id), folioIds);
        return;
      }

      if (mod && !e.shiftKey && e.key.toLowerCase() === 'c' && ui.activeDeskId) {
        const domSel = window.getSelection();
        if (domSel && !domSel.isCollapsed && domSel.toString().trim().length > 0) return;
        if (ui.selectedPlacementIds.size > 0) {
          e.preventDefault();
          copySelectedPlacementsToClipboard(ui.activeDeskId, [...ui.selectedPlacementIds]);
        }
        return;
      }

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

      // `Enter` on single selected card -> focus prose editor or enter Sub-Board Portal
      if (
        e.key === 'Enter' &&
        !mod &&
        !e.altKey &&
        ui.activeDeskId &&
        !ui.focusingPlacementId &&
        ui.selectedPlacementIds.size === 1
      ) {
        const onlyId = [...ui.selectedPlacementIds][0]!;
        const vs = useVaultStore.getState();
        const placement = vs.placements.get(onlyId);
        if (placement) {
          const action = resolveEnterActionForPlacement(placement, vs.leaves);
          if (action) {
            e.preventDefault();
            if (action.kind === 'portal') {
              openSubDeskFromPortal(placement.deskId, action.targetDeskId);
            } else {
              if (placement.isFolded) vs.updatePlacement(placement.id, { isFolded: false });
              ui.setFocusingPlacement(action.placementId);
            }
            return;
          }
        }
      }

      // `Alt+Arrow` spatial neighbor navigation & `Arrow`/`Shift+Arrow` precision card/folio nudge
      const arrowDir = keyToArrowDirection(e.key);
      if (arrowDir && !mod && ui.activeDeskId && !ui.focusingPlacementId) {
        const vs = useVaultStore.getState();
        if (e.altKey) {
          const visible = listVisibleDeskPlacements({
            deskId: ui.activeDeskId,
            placementIdsByDesk: vs.placementIdsByDesk,
            folioIdsByDesk: vs.folioIdsByDesk,
            placements: vs.placements,
            folios: vs.folios
          });
          const curId = ui.selectedPlacementIds.size > 0 ? [...ui.selectedPlacementIds][0]! : null;
          const neighbor = findDirectionalSpatialNeighbor(visible, curId, arrowDir);
          if (neighbor) {
            e.preventDefault();
            ui.selectSinglePlacement(neighbor.id);
            ui.requestScrollToPlacement(neighbor.id);
          }
          return;
        }
        if (ui.selectedPlacementIds.size > 0 || ui.selectedFolioIds.size > 0) {
          const stepPx = e.shiftKey ? CURE_CONSTANTS.GRID_STEP : 1;
          const moves = buildKeyboardNudgeMoves({
            deskId: ui.activeDeskId,
            selectedPlacementIds: ui.selectedPlacementIds,
            selectedFolioIds: ui.selectedFolioIds,
            direction: arrowDir,
            stepPx,
            placementIdsByDesk: vs.placementIdsByDesk,
            placements: vs.placements,
            folios: vs.folios
          });
          if (moves.placements.length > 0 || moves.folios.length > 0) {
            e.preventDefault();
            batchMoveObjects({
              placements: moves.placements,
              folios: moves.folios,
              label: '键盘微调位置'
            });
          }
          return;
        }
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
    batchMoveObjects,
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

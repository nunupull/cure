import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api', () => ({
  isElectronEnv: false,
  desktopApi: {
    commitMutations: vi.fn().mockResolvedValue(undefined),
    saveYjsUpdate: vi.fn().mockResolvedValue(undefined),
    searchLeaves: vi.fn().mockResolvedValue([]),
    searchSources: vi.fn().mockResolvedValue([]),
    findLeafDesks: vi.fn().mockResolvedValue([]),
    loadAllLeaves: vi.fn().mockResolvedValue({ leaves: [], yjsStates: {} }),
    loadDeskEntities: vi.fn().mockResolvedValue({
      deskId: '',
      leaves: [],
      folios: [],
      placements: [],
      threads: [],
      inkStrokes: [],
      yjsStates: {}
    }),
    setNativeTheme: vi.fn().mockResolvedValue(undefined)
  }
}));

import { buildSubDeskPortalWidgetData } from '@cure/core';
import {
  buildKeyboardNudgeMoves,
  findDirectionalSpatialNeighbor,
  listVisibleDeskPlacements,
  resolveEnterActionForPlacement
} from '../../../components/desk/spatialKeyboardNav';
import { useUiStore } from '../../uiStore';
import { undoStack, useVaultStore } from '../../vaultStore';

describe('v0.6.0 desk delete/undo, folio/thread/leaf undo & spatial keyboard navigation', () => {
  beforeEach(() => {
    undoStack.clear();
    useVaultStore.setState({
      ready: true,
      allLeavesLoaded: true,
      leaves: new Map(),
      desks: new Map(),
      folios: new Map(),
      placements: new Map(),
      threads: new Map(),
      sources: new Map(),
      annotations: new Map(),
      inkStrokes: new Map(),
      placementIdsByDesk: new Map(),
      folioIdsByDesk: new Map(),
      threadIdsByDesk: new Map(),
      placementIdsByLeaf: new Map(),
      annotationIdsBySource: new Map(),
      inkStrokeIdsByDesk: new Map()
    });
  });

  it('records full undo/redo transactions for deleteDesk, removeFolios, removeThread, updateThread & deleteLeafCompletely', () => {
    const vs = useVaultStore.getState();
    const desk1 = vs.createDesk('主白板');
    const desk2 = vs.createDesk('待删子白板');
    useUiStore.getState().openDesk(desk2.id);

    // 1. deleteDesk + undo restores desk & re-opens tab
    useVaultStore.getState().deleteDesk(desk2.id);
    expect(useVaultStore.getState().desks.has(desk2.id)).toBe(false);
    expect(useUiStore.getState().activeDeskId).toBe(desk1.id);
    undoStack.undo();
    expect(useVaultStore.getState().desks.get(desk2.id)?.title).toBe('待删子白板');
    expect(useUiStore.getState().activeDeskId).toBe(desk2.id);

    // 2. removeFolios + undo restores Folio AND member card folioId
    const c1 = useVaultStore.getState().createLeafOnDesk(desk1.id, { x: 100, y: 100, title: '卡A', focus: false });
    const c2 = useVaultStore.getState().createLeafOnDesk(desk1.id, { x: 440, y: 100, title: '卡B', focus: false });
    const folio = useVaultStore.getState().wrapPlacementsInFolio(desk1.id, [c1.placement.id], '研究分组')!;
    expect(useVaultStore.getState().placements.get(c1.placement.id)?.folioId).toBe(folio.id);

    useVaultStore.getState().removeFolios([folio.id]);
    expect(useVaultStore.getState().folios.has(folio.id)).toBe(false);
    expect(useVaultStore.getState().placements.get(c1.placement.id)?.folioId).toBeNull();
    undoStack.undo();
    expect(useVaultStore.getState().folios.has(folio.id)).toBe(true);
    expect(useVaultStore.getState().placements.get(c1.placement.id)?.folioId).toBe(folio.id);

    // 3. updateThread + removeThread + undo
    const thread = useVaultStore.getState().createThread({
      deskId: desk1.id,
      kind: 'spine',
      fromType: 'placement',
      fromId: c1.placement.id,
      toType: 'placement',
      toId: c2.placement.id,
      label: '支持'
    })!;
    useVaultStore.getState().updateThread(thread.id, { label: '反例', kind: 'reference' });
    expect(useVaultStore.getState().threads.get(thread.id)?.label).toBe('反例');
    undoStack.undo();
    expect(useVaultStore.getState().threads.get(thread.id)?.label).toBe('支持');
    expect(useVaultStore.getState().threads.get(thread.id)?.kind).toBe('spine');

    useVaultStore.getState().removeThread(thread.id);
    expect(useVaultStore.getState().threads.has(thread.id)).toBe(false);
    undoStack.undo();
    expect(useVaultStore.getState().threads.has(thread.id)).toBe(true);

    // 4. deleteLeafCompletely returns restore callback restoring leaf, placements & threads
    const restore = useVaultStore.getState().deleteLeafCompletely(c1.leaf.id);
    expect(restore).toBeTypeOf('function');
    expect(useVaultStore.getState().leaves.has(c1.leaf.id)).toBe(false);
    expect(useVaultStore.getState().placements.has(c1.placement.id)).toBe(false);
    expect(useVaultStore.getState().threads.has(thread.id)).toBe(false);

    restore!();
    expect(useVaultStore.getState().leaves.has(c1.leaf.id)).toBe(true);
    expect(useVaultStore.getState().placements.has(c1.placement.id)).toBe(true);
    expect(useVaultStore.getState().threads.has(thread.id)).toBe(true);
  });

  it('navigates directional spatial neighbors, nudges selected cards/folios, and resolves Enter actions', () => {
    const vs = useVaultStore.getState();
    const desk = vs.createDesk('键盘导航白板');
    const subDesk = vs.createDesk('子课题');

    const leftCard = vs.createLeafOnDesk(desk.id, { x: 100, y: 120, title: '左卡', focus: false });
    const rightCard = vs.createLeafOnDesk(desk.id, { x: 460, y: 120, title: '右卡', focus: false });
    const bottomPortal = vs.createLeafOnDesk(desk.id, {
      x: 100,
      y: 420,
      title: '子课题',
      kind: 'asset',
      widgetData: buildSubDeskPortalWidgetData({ targetDeskId: subDesk.id }),
      focus: false
    });

    const cur = useVaultStore.getState();
    const visible = listVisibleDeskPlacements({
      deskId: desk.id,
      placementIdsByDesk: cur.placementIdsByDesk,
      folioIdsByDesk: cur.folioIdsByDesk,
      placements: cur.placements,
      folios: cur.folios
    });

    expect(findDirectionalSpatialNeighbor(visible, leftCard.placement.id, 'right')?.id).toBe(
      rightCard.placement.id
    );
    expect(findDirectionalSpatialNeighbor(visible, leftCard.placement.id, 'down')?.id).toBe(
      bottomPortal.placement.id
    );
    expect(findDirectionalSpatialNeighbor(visible, rightCard.placement.id, 'left')?.id).toBe(
      leftCard.placement.id
    );

    const moves = buildKeyboardNudgeMoves({
      deskId: desk.id,
      selectedPlacementIds: new Set([leftCard.placement.id]),
      selectedFolioIds: new Set(),
      direction: 'right',
      stepPx: 20,
      placementIdsByDesk: cur.placementIdsByDesk,
      placements: cur.placements,
      folios: cur.folios
    });
    expect(moves.placements).toEqual([
      { id: leftCard.placement.id, x: 120, y: 120, folioId: null }
    ]);

    expect(resolveEnterActionForPlacement(leftCard.placement, cur.leaves)).toEqual({
      kind: 'edit',
      placementId: leftCard.placement.id
    });
    expect(resolveEnterActionForPlacement(bottomPortal.placement, cur.leaves)).toEqual({
      kind: 'portal',
      targetDeskId: subDesk.id
    });
  });
});

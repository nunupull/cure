import { create } from 'zustand';
import { toast } from 'sonner';
import {
  buildSubDeskPortalMarkdown,
  buildSubDeskPortalPlainText,
  buildSubDeskPortalWidgetData,
  canEmbedSubDesk,
  computeSmartPlacementPosition,
  extractSubDeskTargetId,
  type Desk,
  type Leaf,
  type LibraryFilterMode,
  type Placement
} from '@cure/core';
import { cameraStore } from '../../store/dragStore';
import { useUiStore } from '../../store/uiStore';
import { makeFieldOps, persist, vaultRuntime } from '../../store/vault/vaultRuntime';
import { undoStack, useVaultStore } from '../../store/vaultStore';

const TRAIL_STORAGE_KEY = 'cure:subdesk-trail';
const SUBDESK_CARD_WIDTH = 312;

function readInitialTrail(): string[] {
  try {
    const raw = sessionStorage.getItem(TRAIL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
    }
  } catch {
    // ignore storage access issues
  }
  return [];
}

function persistTrail(trail: string[]): void {
  try {
    sessionStorage.setItem(TRAIL_STORAGE_KEY, JSON.stringify(trail));
  } catch {
    // ignore
  }
}

interface SubDeskNavState {
  trail: string[];
  libraryFilterIntent: LibraryFilterMode | null;
  recordPortalJump: (fromDeskId: string | null, targetDeskId: string) => void;
  truncateToDesk: (targetDeskId: string) => void;
  setLibraryFilterIntent: (mode: LibraryFilterMode | null) => void;
}

export const useSubDeskNavStore = create<SubDeskNavState>((set) => ({
  trail: readInitialTrail(),
  libraryFilterIntent: null,

  recordPortalJump: (fromDeskId, targetDeskId) =>
    set((s) => {
      if (!fromDeskId || fromDeskId === targetDeskId) {
        const idx = s.trail.indexOf(targetDeskId);
        const next = idx >= 0 ? s.trail.slice(0, idx + 1) : [targetDeskId];
        persistTrail(next);
        return { trail: next };
      }
      const existingTargetIdx = s.trail.indexOf(targetDeskId);
      if (existingTargetIdx >= 0) {
        const next = s.trail.slice(0, existingTargetIdx + 1);
        persistTrail(next);
        return { trail: next };
      }
      const fromIdx = s.trail.indexOf(fromDeskId);
      const prefix = fromIdx >= 0 ? s.trail.slice(0, fromIdx + 1) : [fromDeskId];
      const next = [...prefix, targetDeskId].slice(-16);
      persistTrail(next);
      return { trail: next };
    }),

  truncateToDesk: (targetDeskId) =>
    set((s) => {
      const idx = s.trail.indexOf(targetDeskId);
      const next = idx >= 0 ? s.trail.slice(0, idx + 1) : [targetDeskId];
      persistTrail(next);
      return { trail: next };
    }),

  setLibraryFilterIntent: (libraryFilterIntent) => set({ libraryFilterIntent })
}));

let loadingAllDesksPromise: Promise<void> | null = null;

/**
 * Ensures placement/folio slices for every non-benchmark whiteboard are hydrated in memory,
 * guaranteeing accurate multi-hop cycle checks, breadcrumb parents, and "未入板" filtering.
 */
export async function ensureAllNonBenchDesksLoaded(): Promise<void> {
  if (loadingAllDesksPromise) return loadingAllDesksPromise;
  const vs = useVaultStore.getState();
  const deskIds = [...vs.desks.keys()].filter((id) => !id.startsWith('bench-desk-'));
  const task = Promise.all(deskIds.map((id) => vs.ensureDeskLoaded(id)))
    .then(() => undefined)
    .finally(() => {
      if (loadingAllDesksPromise === task) loadingAllDesksPromise = null;
    });
  loadingAllDesksPromise = task;
  return task;
}

export function getActiveDeskViewportAnchor(deskId: string): { x: number; y: number } {
  const vs = useVaultStore.getState();
  const ui = useUiStore.getState();
  const cam =
    ui.activeDeskId === deskId
      ? cameraStore.getState()
      : (vs.desks.get(deskId)?.viewport ?? { x: 80, y: 60, zoom: 0.9 });
  const viewW = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const viewH = typeof window !== 'undefined' ? window.innerHeight : 800;
  return {
    x: Math.round((viewW / 2 - cam.x) / cam.zoom - SUBDESK_CARD_WIDTH / 2),
    y: Math.round((viewH / 2 - cam.y) / cam.zoom - 96)
  };
}

function getDeskPlacements(deskId: string): Placement[] {
  const vs = useVaultStore.getState();
  const ids = vs.placementIdsByDesk.get(deskId);
  if (!ids) return [];
  const out: Placement[] = [];
  for (const id of ids) {
    const p = vs.placements.get(id);
    if (p) out.push(p);
  }
  return out;
}

export function openSubDeskFromPortal(
  fromDeskId: string | null,
  targetDeskId: string
): boolean {
  const vs = useVaultStore.getState();
  const target = vs.desks.get(targetDeskId);
  if (!target || target.deletedAtHlc !== null) {
    toast.error('该子白板不存在或已被删除');
    return false;
  }
  useSubDeskNavStore.getState().recordPortalJump(fromDeskId, targetDeskId);
  void vs.ensureDeskLoaded(targetDeskId);
  useUiStore.getState().openDesk(targetDeskId);
  return true;
}

export function jumpToBreadcrumbDesk(targetDeskId: string): void {
  const vs = useVaultStore.getState();
  if (!vs.desks.has(targetDeskId)) return;
  useSubDeskNavStore.getState().truncateToDesk(targetDeskId);
  void vs.ensureDeskLoaded(targetDeskId);
  useUiStore.getState().openDesk(targetDeskId);
}

export function createSubDeskAndPlacePortal(params: {
  hostDeskId: string;
  title?: string;
  caption?: string;
  x?: number;
  y?: number;
  openImmediately?: boolean;
}): { subDesk: Desk; leaf: Leaf; placement: Placement } | null {
  const vs = useVaultStore.getState();
  const host = vs.desks.get(params.hostDeskId);
  if (!host) return null;

  const cleanTitle = (params.title ?? '').trim() || '新子白板';
  const cleanCaption = (params.caption ?? '').trim();

  const fallback = getActiveDeskViewportAnchor(params.hostDeskId);
  const pos = computeSmartPlacementPosition({
    existingPlacements: getDeskPlacements(params.hostDeskId),
    anchorX: params.x ?? fallback.x,
    anchorY: params.y ?? fallback.y
  });

  const { subDesk, created } = undoStack.record(`新建子白板「${cleanTitle}」`, (add) => {
    const newSubDesk = vs.createDesk(cleanTitle);
    const removeSubDesk = (): void => {
      const cur = useVaultStore.getState().desks.get(newSubDesk.id);
      if (!cur) return;
      const hlc = vaultRuntime.clock.tick();
      const deleted: Desk = { ...cur, deletedAtHlc: hlc };
      useVaultStore.setState((state) => {
        const desks = new Map(state.desks);
        desks.delete(newSubDesk.id);
        return { desks };
      });
      persist([{ desk: deleted }], makeFieldOps('desk', newSubDesk.id, { deletedAtHlc: hlc }));
      const ui = useUiStore.getState();
      if (ui.activeDeskId === newSubDesk.id) {
        ui.openDesk(params.hostDeskId);
      }
      ui.closeTab(newSubDesk.id, true);
    };
    const restoreSubDesk = (): void => {
      const restored: Desk = { ...newSubDesk, deletedAtHlc: null, updatedAt: Date.now() };
      useVaultStore.setState((state) => {
        const desks = new Map(state.desks);
        desks.set(newSubDesk.id, restored);
        return { desks };
      });
      vaultRuntime.loadedDeskIds.add(newSubDesk.id);
      persist(
        [{ desk: restored }],
        makeFieldOps('desk', newSubDesk.id, {
          deletedAtHlc: null,
          updatedAt: restored.updatedAt
        })
      );
    };
    add({ undo: removeSubDesk, redo: restoreSubDesk });

    const portalCreated = vs.createLeafOnDesk(params.hostDeskId, {
      x: pos.x,
      y: pos.y,
      width: SUBDESK_CARD_WIDTH,
      title: newSubDesk.title,
      initialMd: buildSubDeskPortalMarkdown(newSubDesk.title, cleanCaption),
      plainText: buildSubDeskPortalPlainText(newSubDesk.title, cleanCaption),
      kind: 'asset',
      flowRole: 'excluded',
      tags: ['子白板'],
      widgetData: buildSubDeskPortalWidgetData({
        targetDeskId: newSubDesk.id,
        caption: cleanCaption
      }),
      focus: false
    });
    return { subDesk: newSubDesk, created: portalCreated };
  });

  useUiStore.getState().selectSinglePlacement(created.placement.id);

  if (params.openImmediately) {
    openSubDeskFromPortal(params.hostDeskId, subDesk.id);
  } else {
    toast.success(`已创建子白板「${subDesk.title}」`, {
      action: {
        label: '进入白板',
        onClick: () => openSubDeskFromPortal(params.hostDeskId, subDesk.id)
      }
    });
  }

  return { subDesk, leaf: created.leaf, placement: created.placement };
}

export async function embedExistingSubDeskPortal(params: {
  hostDeskId: string;
  targetDeskId: string;
  x?: number;
  y?: number;
}): Promise<Placement | null> {
  await ensureAllNonBenchDesksLoaded();
  const vs = useVaultStore.getState();

  const check = canEmbedSubDesk({
    hostDeskId: params.hostDeskId,
    targetDeskId: params.targetDeskId,
    desks: vs.desks.values(),
    placements: vs.placements.values(),
    leavesById: vs.leaves
  });

  if (!check.ok) {
    if (check.reason === 'self') {
      toast.error('不能将当前白板嵌入自身');
    } else if (check.reason === 'cycle') {
      const pathLabels = check.cyclePath
        .map((id) => vs.desks.get(id)?.title || id)
        .join(' ▸ ');
      toast.error(`无法嵌入该白板，否则会形成循环嵌套（${pathLabels}）`);
    } else {
      toast.error('目标白板不存在或已被删除');
    }
    return null;
  }

  const targetDesk = vs.desks.get(params.targetDeskId)!;
  const fallback = getActiveDeskViewportAnchor(params.hostDeskId);
  const pos = computeSmartPlacementPosition({
    existingPlacements: getDeskPlacements(params.hostDeskId),
    anchorX: params.x ?? fallback.x,
    anchorY: params.y ?? fallback.y
  });

  // Reuse existing portal Leaf for the same target sub-board if one already exists in vault
  let existingPortalLeaf: Leaf | undefined;
  for (const l of vs.leaves.values()) {
    if (l.deletedAtHlc === null && extractSubDeskTargetId(l) === params.targetDeskId) {
      existingPortalLeaf = l;
      break;
    }
  }

  let placement: Placement | null = null;
  if (existingPortalLeaf) {
    placement = vs.placeExistingLeafOnDesk(
      params.hostDeskId,
      existingPortalLeaf.id,
      pos.x,
      pos.y
    );
    if (placement) {
      vs.updatePlacement(placement.id, {
        width: SUBDESK_CARD_WIDTH,
        flowRole: 'excluded'
      });
    }
  } else {
    const created = vs.createLeafOnDesk(params.hostDeskId, {
      x: pos.x,
      y: pos.y,
      width: SUBDESK_CARD_WIDTH,
      title: targetDesk.title,
      initialMd: buildSubDeskPortalMarkdown(targetDesk.title),
      plainText: buildSubDeskPortalPlainText(targetDesk.title),
      kind: 'asset',
      flowRole: 'excluded',
      tags: ['子白板'],
      widgetData: buildSubDeskPortalWidgetData({ targetDeskId: targetDesk.id }),
      focus: false
    });
    placement = created.placement;
  }

  if (placement) {
    useUiStore.getState().selectSinglePlacement(placement.id);
    toast.success(`已放入子白板「${targetDesk.title}」`, {
      action: {
        label: '进入白板',
        onClick: () => openSubDeskFromPortal(params.hostDeskId, targetDesk.id)
      }
    });
  }
  return placement;
}

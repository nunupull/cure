/**
 * Ephemeral 10k-card benchmark desk lifecycle, JSON Canvas `.canvas` bundle import,
 * outbox counter refresh, and sync metadata updates.
 */

import {
  createLargeDeskBenchmarkFixture,
  extractDeskTemplate,
  instantiateDeskTemplate,
  remapSeedDataIds,
  type Desk,
  type Folio,
  type Placement,
  type SeedData,
  type StarterDeskTemplate,
  type StarterDeskTemplateId,
  type Thread
} from '@cure/core';
import type { FieldMutation, UpsertEntityPayload } from '../../../../shared/ipc';
import { desktopApi } from '../api';
import { cameraStore } from '../dragStore';
import { useUiStore } from '../uiStore';
import { useVaultStore, type VaultState } from '../vaultStore';
import { ydocHub } from '../ydocHub';
import {
  addToIndexSet,
  effectiveFolioHeight,
  effectivePlacementHeight,
  getDeskSpatialIndex,
  makeFieldOps,
  makeId,
  persist,
  removeFromIndexSet,
  undoStack,
  vaultRuntime,
  type VaultGet,
  type VaultSet
} from './vaultRuntime';

export function createBundleBenchmarkActions(
  set: VaultSet,
  get: VaultGet
): Pick<
  VaultState,
  | 'createBenchmarkDesk'
  | 'discardEphemeralDesk'
  | 'refreshOutboxCount'
  | 'importDeskBundle'
  | 'updateSyncSettings'
> {
  return {
    createBenchmarkDesk: (count = 10000) => {
      const t0 = performance.now();
      const n = Math.max(100, Math.min(50000, Math.floor(count)));
      const tag = crypto.randomUUID().slice(0, 8);
      const {
        desk,
        folios: newFolios,
        placements: newPlacements,
        threads: newThreads,
        leaves: newLeaves,
        spatialBatch
      } = createLargeDeskBenchmarkFixture(n, { tag });
      const deskId = desk.id;

      vaultRuntime.ephemeralDeskIds.add(deskId);
      vaultRuntime.loadedDeskIds.add(deskId);
      const spatial = getDeskSpatialIndex(deskId);
      spatial.clear();
      spatial.loadMany(spatialBatch);

      set((cur) => {
        const desks = new Map(cur.desks);
        desks.set(deskId, desk);
        const leaves = new Map(cur.leaves);
        for (const l of newLeaves) leaves.set(l.id, l);
        const folios = new Map(cur.folios);
        const fSet = new Set<string>();
        for (const f of newFolios) {
          folios.set(f.id, f);
          fSet.add(f.id);
        }
        const folioIdsByDesk = new Map(cur.folioIdsByDesk);
        folioIdsByDesk.set(deskId, fSet);

        const placements = new Map(cur.placements);
        const pSet = new Set<string>();
        const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
        for (const p of newPlacements) {
          placements.set(p.id, p);
          pSet.add(p.id);
          placementIdsByLeaf.set(p.leafId, new Set([p.id]));
        }
        const placementIdsByDesk = new Map(cur.placementIdsByDesk);
        placementIdsByDesk.set(deskId, pSet);

        const threads = new Map(cur.threads);
        const tSet = new Set<string>();
        for (const t of newThreads) {
          threads.set(t.id, t);
          tSet.add(t.id);
        }
        const threadIdsByDesk = new Map(cur.threadIdsByDesk);
        threadIdsByDesk.set(deskId, tSet);

        return {
          desks,
          leaves,
          folios,
          folioIdsByDesk,
          placements,
          placementIdsByDesk,
          placementIdsByLeaf,
          threads,
          threadIdsByDesk
        };
      });

      useUiStore.getState().setViewMode('desk');
      useUiStore.getState().openDesk(deskId);
      cameraStore.setState(desk.viewport);
      return { desk, buildMs: Math.round(performance.now() - t0) };
    },

    discardEphemeralDesk: (deskId) => {
      if (!vaultRuntime.ephemeralDeskIds.has(deskId)) return;
      vaultRuntime.ephemeralDeskIds.delete(deskId);
      vaultRuntime.loadedDeskIds.delete(deskId);
      vaultRuntime.spatialByDesk.get(deskId)?.clear();
      vaultRuntime.spatialByDesk.delete(deskId);
      set((cur) => {
        const desks = new Map(cur.desks);
        desks.delete(deskId);
        const leaves = new Map(cur.leaves);
        const placements = new Map(cur.placements);
        const placementIdsByDesk = new Map(cur.placementIdsByDesk);
        const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
        for (const pid of placementIdsByDesk.get(deskId) ?? []) {
          const p = placements.get(pid);
          if (p) {
            leaves.delete(p.leafId);
            placementIdsByLeaf.delete(p.leafId);
            ydocHub.destroyLeaf(p.leafId);
          }
          placements.delete(pid);
        }
        placementIdsByDesk.delete(deskId);

        const folios = new Map(cur.folios);
        const folioIdsByDesk = new Map(cur.folioIdsByDesk);
        for (const fid of folioIdsByDesk.get(deskId) ?? []) folios.delete(fid);
        folioIdsByDesk.delete(deskId);

        const threads = new Map(cur.threads);
        const threadIdsByDesk = new Map(cur.threadIdsByDesk);
        for (const tid of threadIdsByDesk.get(deskId) ?? []) threads.delete(tid);
        threadIdsByDesk.delete(deskId);

        return {
          desks,
          leaves,
          placements,
          placementIdsByDesk,
          placementIdsByLeaf,
          folios,
          folioIdsByDesk,
          threads,
          threadIdsByDesk
        };
      });
    },

    refreshOutboxCount: async () => {
      const outboxCount = await desktopApi.countOutbox();
      set({ outboxCount });
    },

    importDeskBundle: (rawBundle) => {
      const cur = get();
      const hasCollision =
        rawBundle.desk.id.startsWith('tpl-desk-') ||
        cur.desks.has(rawBundle.desk.id) ||
        rawBundle.folios.some((f) => cur.folios.has(f.id)) ||
        rawBundle.leaves.some((l) => cur.leaves.has(l.id)) ||
        rawBundle.placements.some((p) => cur.placements.has(p.id)) ||
        rawBundle.threads.some((t) => cur.threads.has(t.id));
      const bundle = hasCollision
        ? remapSeedDataIds(rawBundle, { makeEntityId: (prefix) => makeId(prefix) })
        : rawBundle;
      const { desk, folios, leaves, placements, threads } = bundle;
      const entities: UpsertEntityPayload[] = [];
      const fieldOps: FieldMutation[] = [];

      for (const leaf of leaves) {
        entities.push({ leaf });
        fieldOps.push(...makeFieldOps('leaf', leaf.id, leaf as unknown as Record<string, unknown>));
      }
      entities.push({ desk });
      fieldOps.push(...makeFieldOps('desk', desk.id, desk as unknown as Record<string, unknown>));
      for (const folio of folios) {
        entities.push({ folio });
        fieldOps.push(...makeFieldOps('folio', folio.id, folio as unknown as Record<string, unknown>));
      }
      for (const placement of placements) {
        entities.push({ placement });
        fieldOps.push(
          ...makeFieldOps('placement', placement.id, placement as unknown as Record<string, unknown>)
        );
      }
      for (const thread of threads) {
        entities.push({ thread });
        fieldOps.push(...makeFieldOps('thread', thread.id, thread as unknown as Record<string, unknown>));
      }

      set((cur) => {
        const nextLeaves = new Map(cur.leaves);
        const nextDesks = new Map(cur.desks);
        const nextFolios = new Map(cur.folios);
        const nextPlacements = new Map(cur.placements);
        const nextThreads = new Map(cur.threads);
        const folioIdsByDesk = new Map(cur.folioIdsByDesk);
        const placementIdsByDesk = new Map(cur.placementIdsByDesk);
        const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
        const threadIdsByDesk = new Map(cur.threadIdsByDesk);
        const spatial = getDeskSpatialIndex(desk.id);

        for (const l of leaves) nextLeaves.set(l.id, l);
        nextDesks.set(desk.id, desk);
        for (const f of folios) {
          nextFolios.set(f.id, f);
          addToIndexSet(folioIdsByDesk, f.deskId, f.id);
          spatial.upsert('folio', f.id, {
            x: f.x,
            y: f.y,
            width: f.width,
            height: effectiveFolioHeight(f)
          });
        }
        for (const p of placements) {
          nextPlacements.set(p.id, p);
          addToIndexSet(placementIdsByDesk, p.deskId, p.id);
          addToIndexSet(placementIdsByLeaf, p.leafId, p.id);
          spatial.upsert('placement', p.id, {
            x: p.x,
            y: p.y,
            width: p.width,
            height: effectivePlacementHeight(p)
          });
        }
        for (const t of threads) {
          nextThreads.set(t.id, t);
          addToIndexSet(threadIdsByDesk, t.deskId, t.id);
        }

        return {
          leaves: nextLeaves,
          desks: nextDesks,
          folios: nextFolios,
          placements: nextPlacements,
          threads: nextThreads,
          folioIdsByDesk,
          placementIdsByDesk,
          placementIdsByLeaf,
          threadIdsByDesk
        };
      });

      vaultRuntime.loadedDeskIds.add(desk.id);
      persist(entities, fieldOps);
      useUiStore.getState().openDesk(desk.id);
      cameraStore.setState(desk.viewport);
      return desk;
    },

    updateSyncSettings: async (patch) => {
      await desktopApi.updateVaultMeta(patch);
      set((cur) => ({
        meta: cur.meta ? { ...cur.meta, ...patch } : cur.meta
      }));
    }
  };
}

const USER_DESK_TEMPLATES_KEY = 'cure:user-desk-templates:v1';

export interface SavedUserDeskTemplate {
  id: string;
  title: string;
  createdAt: number;
  bundle: SeedData;
}

export function loadSavedUserDeskTemplates(): SavedUserDeskTemplate[] {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(USER_DESK_TEMPLATES_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SavedUserDeskTemplate[];
    return Array.isArray(parsed) ? parsed.filter((t) => Boolean(t?.id && t?.bundle?.desk)) : [];
  } catch {
    return [];
  }
}

export function saveCurrentDeskAsUserTemplate(deskId: string, customTitle?: string): SavedUserDeskTemplate | null {
  const s = useVaultStore.getState();
  const desk = s.desks.get(deskId);
  if (!desk) return null;
  const folios = [...(s.folioIdsByDesk.get(deskId) ?? [])].map((id) => s.folios.get(id)).filter((f): f is Folio => Boolean(f));
  const placements = [...(s.placementIdsByDesk.get(deskId) ?? [])].map((id) => s.placements.get(id)).filter((p): p is Placement => Boolean(p));
  const threads = [...(s.threadIdsByDesk.get(deskId) ?? [])].map((id) => s.threads.get(id)).filter((t): t is Thread => Boolean(t));
  const title = customTitle?.trim() || desk.title || '自定义研究模板';
  const bundle = extractDeskTemplate({ desk, folios, placements, threads, leavesById: s.leaves, title });
  const entry: SavedUserDeskTemplate = { id: makeId('tpl'), title, createdAt: Date.now(), bundle };
  const next = [entry, ...loadSavedUserDeskTemplates().filter((t) => t.title !== title)].slice(0, 24);
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(USER_DESK_TEMPLATES_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return entry;
}

export function applyDeskTemplateToVault(
  templateOrId: StarterDeskTemplate | StarterDeskTemplateId | SeedData | string,
  opts?: { populateEmptyDeskId?: string | null; titleOverride?: string }
): Desk {
  const store = useVaultStore.getState();
  const seed = instantiateDeskTemplate(templateOrId, {
    titleOverride: opts?.titleOverride,
    makeEntityId: (prefix) => makeId(prefix)
  });
  const targetEmptyId = opts?.populateEmptyDeskId ?? null;
  const existingDesk = targetEmptyId ? store.desks.get(targetEmptyId) : undefined;
  const isTargetEmpty =
    existingDesk &&
    (store.placementIdsByDesk.get(existingDesk.id)?.size ?? 0) === 0 &&
    (store.folioIdsByDesk.get(existingDesk.id)?.size ?? 0) === 0;

  if (!existingDesk || !isTargetEmpty) {
    return store.importDeskBundle(seed);
  }

  const deskId = existingDesk.id;
  const prevTitle = existingDesk.title;
  const prevViewport = { ...existingDesk.viewport };
  const nextTitle = opts?.titleOverride?.trim() || (prevTitle === '未命名白板' ? seed.desk.title : prevTitle);
  const remappedFolios = seed.folios.map((f) => ({ ...f, deskId }));
  const remappedPlacements = seed.placements.map((p) => ({ ...p, deskId }));
  const remappedThreads = seed.threads.map((t) => ({ ...t, deskId }));

  const doApply = (): void => {
    const updatedDesk: Desk = { ...existingDesk, title: nextTitle, viewport: seed.desk.viewport, updatedAt: Date.now() };
    const entities: UpsertEntityPayload[] = [{ desk: updatedDesk }];
    const fieldOps: FieldMutation[] = makeFieldOps('desk', deskId, { title: nextTitle, viewport: seed.desk.viewport });
    for (const l of seed.leaves) {
      entities.push({ leaf: l });
      fieldOps.push(...makeFieldOps('leaf', l.id, l as unknown as Record<string, unknown>));
    }
    for (const f of remappedFolios) {
      entities.push({ folio: f });
      fieldOps.push(...makeFieldOps('folio', f.id, f as unknown as Record<string, unknown>));
    }
    for (const p of remappedPlacements) {
      entities.push({ placement: p });
      fieldOps.push(...makeFieldOps('placement', p.id, p as unknown as Record<string, unknown>));
    }
    for (const t of remappedThreads) {
      entities.push({ thread: t });
      fieldOps.push(...makeFieldOps('thread', t.id, t as unknown as Record<string, unknown>));
    }
    useVaultStore.setState((cur) => {
      const desks = new Map(cur.desks);
      const leaves = new Map(cur.leaves);
      const folios = new Map(cur.folios);
      const placements = new Map(cur.placements);
      const threads = new Map(cur.threads);
      const folioIdsByDesk = new Map(cur.folioIdsByDesk);
      const placementIdsByDesk = new Map(cur.placementIdsByDesk);
      const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
      const threadIdsByDesk = new Map(cur.threadIdsByDesk);
      const spatial = getDeskSpatialIndex(deskId);
      desks.set(deskId, updatedDesk);
      for (const l of seed.leaves) leaves.set(l.id, l);
      for (const f of remappedFolios) {
        folios.set(f.id, f);
        addToIndexSet(folioIdsByDesk, deskId, f.id);
        spatial.upsert('folio', f.id, { x: f.x, y: f.y, width: f.width, height: effectiveFolioHeight(f) });
      }
      for (const p of remappedPlacements) {
        placements.set(p.id, p);
        addToIndexSet(placementIdsByDesk, deskId, p.id);
        addToIndexSet(placementIdsByLeaf, p.leafId, p.id);
        spatial.upsert('placement', p.id, { x: p.x, y: p.y, width: p.width, height: effectivePlacementHeight(p) });
      }
      for (const t of remappedThreads) {
        threads.set(t.id, t);
        addToIndexSet(threadIdsByDesk, deskId, t.id);
      }
      return { desks, leaves, folios, placements, threads, folioIdsByDesk, placementIdsByDesk, placementIdsByLeaf, threadIdsByDesk };
    });
    persist(entities, fieldOps);
    cameraStore.setState(seed.desk.viewport);
  };

  const doRevert = (): void => {
    const hlc = vaultRuntime.clock.tick();
    const revertedDesk: Desk = { ...existingDesk, title: prevTitle, viewport: prevViewport, updatedAt: Date.now() };
    const entities: UpsertEntityPayload[] = [{ desk: revertedDesk }];
    const fieldOps: FieldMutation[] = makeFieldOps('desk', deskId, { title: prevTitle, viewport: prevViewport });
    for (const t of remappedThreads) {
      entities.push({ thread: { ...t, deletedAtHlc: hlc } });
      fieldOps.push(...makeFieldOps('thread', t.id, { deletedAtHlc: hlc }));
    }
    for (const p of remappedPlacements) {
      entities.push({ placement: { ...p, deletedAtHlc: hlc } });
      fieldOps.push(...makeFieldOps('placement', p.id, { deletedAtHlc: hlc }));
    }
    for (const f of remappedFolios) {
      entities.push({ folio: { ...f, deletedAtHlc: hlc } });
      fieldOps.push(...makeFieldOps('folio', f.id, { deletedAtHlc: hlc }));
    }
    for (const l of seed.leaves) {
      entities.push({ leaf: { ...l, deletedAtHlc: hlc } });
      fieldOps.push(...makeFieldOps('leaf', l.id, { deletedAtHlc: hlc }));
    }
    useVaultStore.setState((cur) => {
      const desks = new Map(cur.desks);
      const leaves = new Map(cur.leaves);
      const folios = new Map(cur.folios);
      const placements = new Map(cur.placements);
      const threads = new Map(cur.threads);
      const folioIdsByDesk = new Map(cur.folioIdsByDesk);
      const placementIdsByDesk = new Map(cur.placementIdsByDesk);
      const placementIdsByLeaf = new Map(cur.placementIdsByLeaf);
      const threadIdsByDesk = new Map(cur.threadIdsByDesk);
      const spatial = getDeskSpatialIndex(deskId);
      desks.set(deskId, revertedDesk);
      for (const t of remappedThreads) { threads.delete(t.id); removeFromIndexSet(threadIdsByDesk, deskId, t.id); }
      for (const p of remappedPlacements) {
        placements.delete(p.id);
        removeFromIndexSet(placementIdsByDesk, deskId, p.id);
        removeFromIndexSet(placementIdsByLeaf, p.leafId, p.id);
        spatial.remove('placement', p.id);
      }
      for (const f of remappedFolios) { folios.delete(f.id); removeFromIndexSet(folioIdsByDesk, deskId, f.id); spatial.remove('folio', f.id); }
      for (const l of seed.leaves) leaves.delete(l.id);
      return { desks, leaves, folios, placements, threads, folioIdsByDesk, placementIdsByDesk, placementIdsByLeaf, threadIdsByDesk };
    });
    persist(entities, fieldOps);
    cameraStore.setState(prevViewport);
  };

  undoStack.record(`套用模板「${seed.desk.title}」`, (add) => {
    doApply();
    add({ undo: doRevert, redo: doApply });
  });
  return useVaultStore.getState().desks.get(deskId) ?? existingDesk;
}

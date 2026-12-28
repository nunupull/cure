/**
 * Vault bootstrap, lazy desk/leaf hydration, and cross-desk & WikiLink `#小节` navigation.
 */

import { toast } from 'sonner';
import {
  HlcClock,
  parseWikiLinkTarget,
  resolveWikiLinkLeaf,
  slugifyMarkdownHeading,
  type Annotation,
  type Desk,
  type Folio,
  type InkStroke,
  type Leaf,
  type Placement,
  type Rect,
  type Source,
  type Thread
} from '@cure/core';
import { desktopApi } from '../api';
import { cameraStore } from '../dragStore';
import { useUiStore } from '../uiStore';
import { ydocHub } from '../ydocHub';
import type { VaultState } from '../vaultStore';
import { createBundleBenchmarkActions } from './bundleBenchmarkActions';
import {
  addToIndexSet,
  cancelPendingMeasuredHeights,
  getDeskSpatialIndex,
  getSyncedVaultRelationIndex,
  populateMapsFromDeskSlice,
  undoStack,
  vaultRuntime,
  type DeskSliceMaps,
  type VaultGet,
  type VaultSet
} from './vaultRuntime';

function scrollSectionHeadingIntoView(sectionQuery: string): void {
  if (typeof document === 'undefined' || !sectionQuery.trim()) return;
  const targetSlug = slugifyMarkdownHeading(sectionQuery);
  const targetLower = sectionQuery.trim().toLowerCase();

  const tryScroll = (): boolean => {
    const headings = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-active="true"] h1, [data-active="true"] h2, [data-active="true"] h3, [data-active="true"] h4, main h1, main h2, main h3, main h4'
      )
    );
    const match =
      headings.find((el) => (el.textContent ?? '').trim() === sectionQuery.trim()) ??
      headings.find((el) => (el.textContent ?? '').trim().toLowerCase() === targetLower) ??
      (targetSlug
        ? headings.find((el) => slugifyMarkdownHeading(el.textContent ?? '') === targetSlug)
        : undefined) ??
      headings.find((el) => (el.textContent ?? '').trim().toLowerCase().includes(targetLower));

    if (!match) return false;
    match.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return true;
  };

  window.setTimeout(() => {
    if (!tryScroll()) window.setTimeout(tryScroll, 220);
  }, 90);
}

export function createImportExportActions(
  set: VaultSet,
  get: VaultGet
): Pick<
  VaultState,
  | 'bootstrap'
  | 'ensureDeskLoaded'
  | 'ensureAllLeavesLoaded'
  | 'jumpToLeafLocation'
  | 'jumpToWikiLink'
  | 'createBenchmarkDesk'
  | 'discardEphemeralDesk'
  | 'refreshOutboxCount'
  | 'importDeskBundle'
  | 'updateSyncSettings'
> {
  return {
    ...createBundleBenchmarkActions(set, get),

    bootstrap: async (opts) => {
      if (opts?.fullReset) {
        vaultRuntime.pendingFullReset = true;
        undoStack.clear();
        cancelPendingMeasuredHeights();
        vaultRuntime.compactingLeafIds.clear();
        if (vaultRuntime.viewportTimer !== null) {
          window.clearTimeout(vaultRuntime.viewportTimer);
          vaultRuntime.viewportTimer = null;
        }
        useUiStore.getState().clearSelection();
      }
      const gen = ++vaultRuntime.bootstrapGen;
      const fullReset = vaultRuntime.pendingFullReset;
      const uiState = useUiStore.getState();
      const preferredDeskId = uiState.activeDeskId;
      const wasReady = fullReset ? false : get().ready;
      const hadAllLeaves = fullReset ? false : vaultRuntime.allLeavesLoaded;
      const prevLoadedDesks = fullReset ? new Set<string>() : new Set(vaultRuntime.loadedDeskIds);
      const shouldPreloadAllLeaves =
        (wasReady || fullReset) &&
        (hadAllLeaves ||
          uiState.page === 'daybook' ||
          uiState.page === 'library' ||
          uiState.page === 'ledger' ||
          Boolean(uiState.inspectorLeafId));

      const [core, vaultPath, outboxCount, preloadedLeaves] = await Promise.all([
        desktopApi.loadVaultCore(preferredDeskId),
        desktopApi.getVaultPath(),
        desktopApi.countOutbox(),
        shouldPreloadAllLeaves ? desktopApi.loadAllLeaves() : Promise.resolve(null)
      ]);
      if (gen !== vaultRuntime.bootstrapGen) return;
      vaultRuntime.pendingFullReset = false;

      vaultRuntime.clock = new HlcClock(core.meta.deviceId);
      vaultRuntime.spatialByDesk.clear();
      vaultRuntime.loadedDeskIds.clear();
      vaultRuntime.loadingDeskPromises.clear();
      vaultRuntime.ephemeralDeskIds.clear();
      vaultRuntime.allLeavesLoaded = Boolean(preloadedLeaves);
      vaultRuntime.allLeavesPromise = null;

      const desks = new Map<string, Desk>();
      for (const d of core.desks) if (d.deletedAtHlc === null) desks.set(d.id, d);

      const sources = new Map<string, Source>();
      for (const s of core.sources ?? []) if (s.deletedAtHlc === null) sources.set(s.id, s);

      const annotations = new Map<string, Annotation>();
      const annotationIdsBySource = new Map<string, Set<string>>();
      for (const a of core.annotations ?? []) {
        if (a.deletedAtHlc !== null || !sources.has(a.sourceId)) continue;
        annotations.set(a.id, a);
        addToIndexSet(annotationIdsBySource, a.sourceId, a.id);
      }

      const leaves = new Map<string, Leaf>();
      const folios = new Map<string, Folio>();
      const folioIdsByDesk = new Map<string, Set<string>>();
      const placements = new Map<string, Placement>();
      const placementIdsByDesk = new Map<string, Set<string>>();
      const placementIdsByLeaf = new Map<string, Set<string>>();
      const threads = new Map<string, Thread>();
      const threadIdsByDesk = new Map<string, Set<string>>();
      const inkStrokes = new Map<string, InkStroke>();
      const inkStrokeIdsByDesk = new Map<string, Set<string>>();

      const slice = core.initialDesk;
      if (slice) {
        if (wasReady) ydocHub.syncFromSnapshot(slice.yjsStates, slice.leaves);
        else ydocHub.hydrateFromSnapshot(slice.yjsStates, slice.leaves);
        vaultRuntime.loadedDeskIds.add(slice.deskId);
        const sliceMaps: DeskSliceMaps = {
          leaves,
          folios,
          folioIdsByDesk,
          placements,
          placementIdsByDesk,
          placementIdsByLeaf,
          threads,
          threadIdsByDesk,
          inkStrokes,
          inkStrokeIdsByDesk
        };
        getDeskSpatialIndex(slice.deskId).loadMany(populateMapsFromDeskSlice(slice, sliceMaps, true));
      } else if (!wasReady) {
        ydocHub.hydrateFromSnapshot({}, []);
      }

      if (preloadedLeaves) {
        ydocHub.syncFromSnapshot(preloadedLeaves.yjsStates, preloadedLeaves.leaves);
        for (const l of preloadedLeaves.leaves) {
          if (l.deletedAtHlc === null && !leaves.has(l.id)) leaves.set(l.id, l);
        }
      }

      set({
        ready: true,
        allLeavesLoaded: vaultRuntime.allLeavesLoaded,
        meta: core.meta,
        vaultPath,
        outboxCount,
        leaves,
        desks,
        folios,
        placements,
        threads,
        sources,
        annotations,
        inkStrokes,
        placementIdsByDesk,
        folioIdsByDesk,
        threadIdsByDesk,
        placementIdsByLeaf,
        annotationIdsBySource,
        inkStrokeIdsByDesk
      });

      if (wasReady) {
        for (const did of prevLoadedDesks) {
          if (did !== slice?.deskId && desks.has(did)) void get().ensureDeskLoaded(did);
        }
      }

      let activeMap = desks;
      if (activeMap.size === 0) {
        const created = get().createDesk('我的第一个白板');
        activeMap = get().desks;
        useUiStore.getState().openDesk(created.id);
      }
      const firstDesk = [...activeMap.values()].sort((a, b) => a.createdAt - b.createdAt)[0] ?? null;
      const resolvedDeskId = useUiStore.getState().reconcileVaultEntities({
        deskIds: activeMap,
        leafIds: leaves,
        sourceIds: sources,
        fallbackDeskId: firstDesk?.id ?? null,
        fullReset
      });
      if (resolvedDeskId && (fullReset || resolvedDeskId !== preferredDeskId)) {
        const d = activeMap.get(resolvedDeskId);
        if (d) cameraStore.setState(d.viewport);
      }
    },

    ensureDeskLoaded: async (deskId) => {
      if (
        !deskId ||
        vaultRuntime.loadedDeskIds.has(deskId) ||
        vaultRuntime.ephemeralDeskIds.has(deskId)
      ) {
        return;
      }
      const inflight = vaultRuntime.loadingDeskPromises.get(deskId);
      if (inflight) return inflight;
      const myGen = vaultRuntime.bootstrapGen;
      const task = (async () => {
        const slice = await desktopApi.loadDeskEntities(deskId);
        if (myGen !== vaultRuntime.bootstrapGen) return;
        ydocHub.mergeLeafStates(slice.yjsStates, slice.leaves);
        let spatialBatch: Array<{ kind: 'folio' | 'placement'; id: string; rect: Rect }> = [];
        set((cur) => {
          const nextMaps = {
            leaves: new Map(cur.leaves),
            folios: new Map(cur.folios),
            folioIdsByDesk: new Map(cur.folioIdsByDesk),
            placements: new Map(cur.placements),
            placementIdsByDesk: new Map(cur.placementIdsByDesk),
            placementIdsByLeaf: new Map(cur.placementIdsByLeaf),
            threads: new Map(cur.threads),
            threadIdsByDesk: new Map(cur.threadIdsByDesk),
            inkStrokes: new Map(cur.inkStrokes),
            inkStrokeIdsByDesk: new Map(cur.inkStrokeIdsByDesk)
          };
          spatialBatch = populateMapsFromDeskSlice(slice, nextMaps, false);
          return nextMaps;
        });
        getDeskSpatialIndex(deskId).loadMany(spatialBatch);
        vaultRuntime.loadedDeskIds.add(deskId);
      })().finally(() => {
        if (vaultRuntime.loadingDeskPromises.get(deskId) === task) {
          vaultRuntime.loadingDeskPromises.delete(deskId);
        }
      });
      vaultRuntime.loadingDeskPromises.set(deskId, task);
      return task;
    },

    ensureAllLeavesLoaded: async () => {
      if (vaultRuntime.allLeavesLoaded) return;
      if (vaultRuntime.allLeavesPromise) return vaultRuntime.allLeavesPromise;
      const myGen = vaultRuntime.bootstrapGen;
      const task = (async () => {
        const res = await desktopApi.loadAllLeaves();
        if (myGen !== vaultRuntime.bootstrapGen) return;
        ydocHub.mergeLeafStates(res.yjsStates, res.leaves);
        set((cur) => {
          const leaves = new Map(cur.leaves);
          for (const l of res.leaves) {
            if (l.deletedAtHlc === null && !leaves.has(l.id)) leaves.set(l.id, l);
          }
          return { leaves, allLeavesLoaded: true };
        });
        vaultRuntime.allLeavesLoaded = true;
      })().finally(() => {
        if (vaultRuntime.allLeavesPromise === task) vaultRuntime.allLeavesPromise = null;
      });
      vaultRuntime.allLeavesPromise = task;
      return task;
    },

    jumpToLeafLocation: async (leafId) => {
      const ui = useUiStore.getState();
      let pids = [...(get().placementIdsByLeaf.get(leafId) ?? [])];
      if (pids.length === 0) {
        const deskIds = await desktopApi.findLeafDesks(leafId);
        if (deskIds.length > 0) {
          const preferred =
            ui.activeDeskId && deskIds.includes(ui.activeDeskId) ? ui.activeDeskId : deskIds[0]!;
          await get().ensureDeskLoaded(preferred);
          pids = [...(get().placementIdsByLeaf.get(leafId) ?? [])];
        }
      }
      const inActive = pids.find((pid) => get().placements.get(pid)?.deskId === ui.activeDeskId);
      const targetPid = inActive ?? pids[0];
      if (targetPid) {
        const p = get().placements.get(targetPid)!;
        ui.openDesk(p.deskId);
        ui.selectSinglePlacement(p.id);
        ui.requestScrollToPlacement(p.id);
        return true;
      }
      await get().ensureAllLeavesLoaded();
      if (get().leaves.has(leafId)) {
        ui.setAssistantOpen(false);
        ui.setInspectorLeafId(leafId);
        return true;
      }
      return false;
    },

    jumpToWikiLink: async (rawTarget, opts) => {
      const parts = parseWikiLinkTarget(rawTarget);
      if (!parts.title && !parts.section) return false;

      let resolved = resolveWikiLinkLeaf(get().leaves.values(), rawTarget, {
        currentLeafId: opts?.currentLeafId,
        relationIndex: getSyncedVaultRelationIndex(get().leaves)
      });

      if (!resolved.leaf && parts.title) {
        const needle = parts.title.toLowerCase();
        const hits = await desktopApi.searchLeaves(parts.title, 12).catch(() => []);
        const exact = hits.find((h) => h.title.trim().toLowerCase() === needle);
        if (exact) {
          const navigated = await get().jumpToLeafLocation(exact.leafId);
          if (navigated) {
            if (parts.section) scrollSectionHeadingIntoView(parts.section);
            return true;
          }
        }
        if (!get().allLeavesLoaded) {
          await get().ensureAllLeavesLoaded();
          resolved = resolveWikiLinkLeaf(get().leaves.values(), rawTarget, {
            currentLeafId: opts?.currentLeafId,
            relationIndex: getSyncedVaultRelationIndex(get().leaves)
          });
        }
      }

      if (resolved.leaf) {
        const ok = await get().jumpToLeafLocation(resolved.leaf.id);
        if (ok && parts.section) {
          scrollSectionHeadingIntoView(resolved.matchedHeading?.text ?? parts.section);
        }
        return ok;
      }

      if (opts?.createIfMissing !== false && parts.title) {
        const ui = useUiStore.getState();
        toast(`未找到卡片「${parts.title}」`, {
          action: ui.activeDeskId
            ? {
                label: '新建',
                onClick: () => {
                  const deskId = useUiStore.getState().activeDeskId;
                  if (!deskId) return;
                  const sectionStub = parts.section ? `### ${parts.section}\n\n` : '';
                  const { placement } = get().createLeafOnDesk(deskId, {
                    title: parts.title,
                    initialMd: `## ${parts.title}\n\n${sectionStub}`,
                    focus: true
                  });
                  useUiStore.getState().selectSinglePlacement(placement.id);
                  useUiStore.getState().requestScrollToPlacement(placement.id);
                }
              }
            : undefined
        });
      }
      return false;
    }
  };
}

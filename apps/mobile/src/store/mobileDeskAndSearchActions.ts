/**
 * Sub-Board Portal creation, Desk rename/soft-delete with 1-tap undo, cross-board
 * card move with 1-tap undo, and full-corpus (`leaves` + `sources`/@citekey + `annotations`)
 * search actions for `@cure/mobile` (`v0.6.0`).
 */

import {
  buildSubDeskPortalMarkdown,
  buildSubDeskPortalPlainText,
  buildSubDeskPortalWidgetData,
  extractSourceBibMeta,
  extractSubDeskTargetId,
  generateKeyBetween,
  getMergedLeafTags,
  type Leaf,
  type Placement
} from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import {
  buildBase64YjsUpdateFromMarkdown,
  type MobileCloudSyncClient
} from '../sync/cloudSyncEngine';
import { buildCreateDeskMutation } from '../sync/mobileMutations';
import type { QueuedLanRequest } from '../sync/offlineVaultCache';
import { safeRandomUUID } from '../utils/ids';
import type {
  MobileCachedSyncMeta,
  MobileSearchHit,
  MobileState
} from './mobileTransport';

export interface MobileDeskSearchContext {
  get: () => MobileState;
  set: (
    partial: Partial<MobileState> | ((state: MobileState) => Partial<MobileState>)
  ) => void;
  cloudClient: MobileCloudSyncClient;
  getCachedMeta: () => MobileCachedSyncMeta;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  persistCurrentVault: () => Promise<void>;
  enqueueRemoteOps: (ops: SyncOpEnvelope[]) => Promise<boolean>;
  enqueueLanMutation: (req: Omit<QueuedLanRequest, 'id' | 'createdAt'>) => Promise<void>;
}

function buildCenteredSnippet(text: string, lowerQuery: string, maxLen = 110): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const idx = clean.toLowerCase().indexOf(lowerQuery);
  if (idx < 0 || clean.length <= maxLen) return clean.slice(0, maxLen);
  const start = Math.max(0, idx - 28);
  const slice = clean.slice(start, start + maxLen);
  return `${start > 0 ? '…' : ''}${slice}${start + maxLen < clean.length ? '…' : ''}`;
}

export function createMobileDeskAndSearchActions(
  ctx: MobileDeskSearchContext
): Pick<
  MobileState,
  | 'createDesk'
  | 'createSubDeskPortal'
  | 'renameDesk'
  | 'deleteDesk'
  | 'movePlacementToDesk'
  | 'searchVault'
> {
  const {
    get,
    set,
    cloudClient,
    getCachedMeta,
    apiFetch,
    persistCurrentVault,
    enqueueRemoteOps,
    enqueueLanMutation
  } = ctx;

  return {
    createDesk: async (title) => {
      const clean = title.trim() || '新白板';
      if (get().connectionMode === 'lan') {
        try {
          const res = await apiFetch('/api/mobile/desks', {
            method: 'POST',
            body: JSON.stringify({ title: clean })
          });
          if (res.ok) {
            const data = (await res.json()) as { deskId: string };
            await get().refreshSnapshot();
            set({ activeDeskId: data.deskId, deskTrailIds: [data.deskId], walletOpen: false });
            return data.deskId;
          }
        } catch {
          // offline fallback below
        }
      }
      const { desk, ops } = buildCreateDeskMutation(cloudClient, clean);
      set((s) => ({
        desks: [...s.desks, desk],
        activeDeskId: desk.id,
        deskTrailIds: [desk.id],
        walletOpen: false
      }));
      await persistCurrentVault();
      if (!(await enqueueRemoteOps(ops)) && get().token) {
        await enqueueLanMutation({ method: 'POST', path: '/api/mobile/desks', body: { title: clean } });
      }
      return desk.id;
    },

    createSubDeskPortal: async (title, caption = '') => {
      const parentDeskId = get().activeDeskId ?? get().desks[0]?.id ?? null;
      if (!parentDeskId) return null;
      const cleanTitle = title.trim() || '新子白板';
      const cleanCaption = caption.trim();
      const now = Date.now();

      const builtDesk = buildCreateDeskMutation(cloudClient, cleanTitle);
      const childDesk = { ...builtDesk.desk, parentDeskId };
      const leafId = `leaf-${safeRandomUUID()}`;
      const placementId = `place-${safeRandomUUID()}`;
      const widgetData = buildSubDeskPortalWidgetData({
        targetDeskId: childDesk.id,
        caption: cleanCaption
      });
      const contentMd = buildSubDeskPortalMarkdown(cleanTitle, cleanCaption);
      const plainText = buildSubDeskPortalPlainText(cleanTitle, cleanCaption);

      const parentPlacements = get().placements.filter((p) => p.deskId === parentDeskId);
      const maxOrder = parentPlacements.reduce<string | null>(
        (m, p) => (m === null || p.orderKey > m ? p.orderKey : m),
        null
      );

      const portalLeaf: Leaf = {
        id: leafId,
        title: cleanTitle,
        plainText,
        contentMd,
        tags: [],
        status: 'note',
        sourceId: null,
        sourcePage: null,
        sourceAnnotationId: null,
        daybookDate: null,
        createdBy: 'user',
        kind: 'asset',
        widgetCode: '',
        widgetData,
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      };

      const portalPlacement: Placement = {
        id: placementId,
        deskId: parentDeskId,
        leafId,
        folioId: null,
        x: 100 + (parentPlacements.length % 3) * 320,
        y: 120 + Math.floor(parentPlacements.length / 3) * 220,
        width: 340,
        height: 200,
        isAutoHeight: true,
        isFolded: false,
        tint: 'default',
        flowRole: 'body',
        orderKey: generateKeyBetween(maxOrder, null),
        bridgeNote: '',
        headingShift: 0,
        zIndex: 20 + parentPlacements.length,
        deletedAtHlc: null
      };

      const yjsB64 = buildBase64YjsUpdateFromMarkdown([], contentMd);
      getCachedMeta().yjsByLeaf[leafId] = [yjsB64];

      set((s) => ({
        desks: [...s.desks, childDesk],
        leaves: [...s.leaves, portalLeaf],
        placements: [...s.placements, portalPlacement]
      }));
      await persistCurrentVault();

      const ops: SyncOpEnvelope[] = [
        ...cloudClient.makeFieldOps('desk', childDesk.id, {
          title: childDesk.title,
          flowMode: childDesk.flowMode,
          parentDeskId,
          viewport: childDesk.viewport,
          createdAt: now,
          updatedAt: now
        }),
        ...cloudClient.makeFieldOps('leaf', leafId, {
          title: cleanTitle,
          plainText,
          contentMd,
          tags: [],
          status: 'note',
          kind: 'asset',
          widgetData,
          createdAt: now,
          updatedAt: now
        }),
        cloudClient.makeYjsOp(leafId, yjsB64),
        ...cloudClient.makeFieldOps('placement', placementId, {
          deskId: parentDeskId,
          leafId,
          folioId: null,
          x: portalPlacement.x,
          y: portalPlacement.y,
          width: portalPlacement.width,
          height: portalPlacement.height,
          isAutoHeight: true,
          isFolded: false,
          tint: 'default',
          flowRole: 'body',
          orderKey: portalPlacement.orderKey,
          bridgeNote: '',
          headingShift: 0,
          zIndex: portalPlacement.zIndex
        })
      ];
      await enqueueRemoteOps(ops);
      get().showBanner({
        message: `已新建子白板「${cleanTitle}」`,
        placementId
      });
      return childDesk.id;
    },

    renameDesk: async (deskId, title) => {
      const clean = title.trim();
      if (!clean) return;
      const now = Date.now();
      const portalLeaves = get().leaves.filter((l) => extractSubDeskTargetId(l) === deskId);

      set((s) => ({
        desks: s.desks.map((d) => (d.id === deskId ? { ...d, title: clean, updatedAt: now } : d)),
        leaves: s.leaves.map((l) =>
          extractSubDeskTargetId(l) === deskId
            ? {
                ...l,
                title: clean,
                contentMd: buildSubDeskPortalMarkdown(
                  clean,
                  typeof l.widgetData?.caption === 'string' ? l.widgetData.caption : ''
                ),
                plainText: buildSubDeskPortalPlainText(
                  clean,
                  typeof l.widgetData?.caption === 'string' ? l.widgetData.caption : ''
                ),
                updatedAt: now
              }
            : l
        )
      }));
      await persistCurrentVault();

      const ops: SyncOpEnvelope[] = [
        ...cloudClient.makeFieldOps('desk', deskId, { title: clean, updatedAt: now }),
        ...portalLeaves.flatMap((pl) =>
          cloudClient.makeFieldOps('leaf', pl.id, {
            title: clean,
            updatedAt: now
          })
        )
      ];
      await enqueueRemoteOps(ops);
      get().showBanner({ message: `已重命名为「${clean}」` });
    },

    deleteDesk: async (deskId) => {
      const allDesks = get().desks;
      if (allDesks.length <= 1) {
        get().showBanner({ message: '至少需要保留一张白板' });
        return;
      }
      const target = allDesks.find((d) => d.id === deskId);
      if (!target) return;

      const prevActiveId = get().activeDeskId;
      const prevTrail = [...get().deskTrailIds];
      const portalLeafIds = new Set(
        get()
          .leaves.filter((l) => extractSubDeskTargetId(l) === deskId)
          .map((l) => l.id)
      );
      const removedPortalPlacements = get().placements.filter((p) => portalLeafIds.has(p.leafId));

      const remaining = allDesks.filter((d) => d.id !== deskId);
      const fallbackDeskId =
        (target.parentDeskId && remaining.some((d) => d.id === target.parentDeskId)
          ? target.parentDeskId
          : null) ??
        (prevActiveId && prevActiveId !== deskId ? prevActiveId : remaining[0]?.id ?? null);

      set((s) => ({
        desks: s.desks.filter((d) => d.id !== deskId),
        placements: s.placements.filter((p) => !portalLeafIds.has(p.leafId)),
        activeDeskId: fallbackDeskId,
        deskTrailIds: s.deskTrailIds.includes(deskId)
          ? fallbackDeskId
            ? [fallbackDeskId]
            : []
          : s.deskTrailIds
      }));
      await persistCurrentVault();

      const delHlc = cloudClient.tickHlc();
      await enqueueRemoteOps([
        ...cloudClient.makeFieldOps('desk', deskId, { deletedAtHlc: delHlc }),
        ...removedPortalPlacements.flatMap((rp) =>
          cloudClient.makeFieldOps('placement', rp.id, { deletedAtHlc: delHlc })
        )
      ]);

      get().showBanner({
        message: `已删除白板「${target.title}」`,
        undoLabel: '撤销',
        onUndo: async () => {
          set((s) => ({
            desks: s.desks.some((d) => d.id === target.id) ? s.desks : [...s.desks, target],
            placements: [
              ...s.placements,
              ...removedPortalPlacements.filter((rp) => !s.placements.some((x) => x.id === rp.id))
            ],
            activeDeskId: prevActiveId ?? target.id,
            deskTrailIds: prevTrail.length > 0 ? prevTrail : [target.id]
          }));
          await persistCurrentVault();
          await enqueueRemoteOps([
            ...cloudClient.makeFieldOps('desk', target.id, { deletedAtHlc: null }),
            ...removedPortalPlacements.flatMap((rp) =>
              cloudClient.makeFieldOps('placement', rp.id, { deletedAtHlc: null })
            )
          ]);
        }
      });
    },

    movePlacementToDesk: async (placementId, targetDeskId) => {
      const cur = get().placements.find((p) => p.id === placementId);
      const targetDesk = get().desks.find((d) => d.id === targetDeskId);
      if (!cur || !targetDesk || cur.deskId === targetDeskId) return;

      const prevSnapshot: Placement = { ...cur };
      const targetPeers = get().placements.filter((p) => p.deskId === targetDeskId);
      const maxOrder = targetPeers.reduce<string | null>(
        (m, p) => (m === null || p.orderKey > m ? p.orderKey : m),
        null
      );
      const nextOrderKey = generateKeyBetween(maxOrder, null);

      set((s) => ({
        placements: s.placements.map((p) =>
          p.id === placementId
            ? { ...p, deskId: targetDeskId, folioId: null, orderKey: nextOrderKey }
            : p
        )
      }));
      await persistCurrentVault();
      await enqueueRemoteOps(
        cloudClient.makeFieldOps('placement', placementId, {
          deskId: targetDeskId,
          folioId: null,
          orderKey: nextOrderKey
        })
      );

      get().showBanner({
        message: `已移至「${targetDesk.title}」`,
        undoLabel: '撤销',
        onUndo: async () => {
          set((s) => ({
            placements: s.placements.map((p) =>
              p.id === placementId
                ? {
                    ...p,
                    deskId: prevSnapshot.deskId,
                    folioId: prevSnapshot.folioId,
                    orderKey: prevSnapshot.orderKey
                  }
                : p
            )
          }));
          await persistCurrentVault();
          await enqueueRemoteOps(
            cloudClient.makeFieldOps('placement', placementId, {
              deskId: prevSnapshot.deskId,
              folioId: prevSnapshot.folioId,
              orderKey: prevSnapshot.orderKey
            })
          );
        }
      });
    },

    searchVault: async (query) => {
      const q = query.trim();
      if (!q) return [];
      const lower = q.toLowerCase();
      const state = get();
      const out: MobileSearchHit[] = [];
      const seenLeafIds = new Set<string>();

      if (state.connectionMode === 'lan') {
        try {
          const res = await apiFetch(`/api/mobile/search?q=${encodeURIComponent(q)}`);
          if (res.ok) {
            const data = (await res.json()) as { hits?: MobileSearchHit[] };
            for (const h of data.hits ?? []) {
              seenLeafIds.add(h.leafId);
              out.push({ ...h, id: `leaf:${h.leafId}`, kind: h.kind ?? 'leaf' });
            }
          }
        } catch {
          // fall through to local multi-entity search
        }
      }

      for (const l of state.leaves) {
        if (l.deletedAtHlc !== null || seenLeafIds.has(l.id)) continue;
        const tags = getMergedLeafTags(l);
        if (
          l.title.toLowerCase().includes(lower) ||
          l.plainText.toLowerCase().includes(lower) ||
          tags.some((t) => t.toLowerCase().includes(lower))
        ) {
          out.push({
            id: `leaf:${l.id}`,
            kind: 'leaf',
            leafId: l.id,
            title: l.title || '未命名卡片',
            snippet: buildCenteredSnippet(l.plainText, lower)
          });
          if (out.length >= 28) break;
        }
      }

      const sourceById = new Map(state.sources.map((s) => [s.id, s]));
      for (const src of state.sources) {
        if (src.deletedAtHlc !== null) continue;
        const bib = extractSourceBibMeta(src);
        const haystack = [
          src.title,
          src.author,
          bib.citekey,
          bib.doi,
          bib.containerTitle,
          src.excerpt,
          src.contentMd
        ]
          .filter(Boolean)
          .join(' ');
        if (haystack.toLowerCase().includes(lower)) {
          const linkedLeaf = state.leaves.find((l) => l.sourceId === src.id && !l.deletedAtHlc);
          out.push({
            id: `source:${src.id}`,
            kind: 'source',
            leafId: linkedLeaf?.id ?? '',
            sourceId: src.id,
            citekey: bib.citekey,
            title: src.title || '未命名文献',
            snippet: buildCenteredSnippet(
              [bib.authorText, bib.year, src.excerpt || src.contentMd].filter(Boolean).join(' · '),
              lower
            )
          });
          if (out.length >= 44) break;
        }
      }

      for (const ann of state.annotations) {
        if (ann.deletedAtHlc !== null) continue;
        const combined = [ann.quote, ann.note].filter(Boolean).join(' — ');
        if (combined.toLowerCase().includes(lower)) {
          const src = sourceById.get(ann.sourceId);
          const linkedLeaf =
            (ann.leafId ? state.leaves.find((l) => l.id === ann.leafId) : null) ??
            state.leaves.find((l) => l.sourceId === ann.sourceId && !l.deletedAtHlc);
          out.push({
            id: `ann:${ann.id}`,
            kind: 'annotation',
            leafId: linkedLeaf?.id ?? '',
            sourceId: ann.sourceId,
            page: ann.page || 1,
            title: `${src?.title || '文献'} · 第 ${ann.page || 1} 页批注`,
            snippet: buildCenteredSnippet(combined, lower)
          });
          if (out.length >= 56) break;
        }
      }

      return out;
    }
  };
}

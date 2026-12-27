/**
 * Card, journal, upload, and spatial topology mutation actions for `@cure/mobile`.
 * Supports instant local optimistic updates with seamless LAN Bridge + Cloud Sync outbox fallback.
 */

import {
  classifyFile,
  formatFileSize,
  generateKeyBetween,
  type LeafAssetData,
  type Placement
} from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import type { MobileCloudSyncClient } from '../sync/cloudSyncEngine';
import {
  buildCaptureCardMutation,
  buildCreateDeskMutation,
  buildDailyJournalLeafMutation,
  buildUpdateLeafMutation,
  todayIsoDate
} from '../sync/mobileMutations';
import { offlineVaultCache, type QueuedLanRequest } from '../sync/offlineVaultCache';
import { safeRandomUUID, safeSha256Hex } from '../utils/ids';
import { resolveLanEndpointUrl } from '../utils/mobileHttp';
import {
  enqueueWebDavOutboxOps,
  readFileAsBase64,
  type MobileCachedSyncMeta,
  type MobileSearchHit,
  type MobileState
} from './mobileTransport';

export interface MobileActionContext {
  get: () => MobileState;
  set: (
    partial:
      | Partial<MobileState>
      | ((state: MobileState) => Partial<MobileState>)
  ) => void;
  cloudClient: MobileCloudSyncClient;
  getCachedMeta: () => MobileCachedSyncMeta;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  persistCurrentVault: () => Promise<void>;
  enqueueCloudOps: (ops: SyncOpEnvelope[]) => Promise<void>;
  enqueueLanMutation: (req: Omit<QueuedLanRequest, 'id' | 'createdAt'>) => Promise<void>;
}

export function createMobileCardActions(
  ctx: MobileActionContext
): Pick<
  MobileState,
  | 'ensureDailyJournal'
  | 'createDesk'
  | 'captureCard'
  | 'uploadFileCard'
  | 'updateLeaf'
  | 'attachAside'
  | 'reorderCard'
  | 'updatePlacement'
  | 'deletePlacement'
  | 'searchVault'
  | 'resolveBlobUrl'
> {
  const {
    get,
    set,
    cloudClient,
    getCachedMeta,
    apiFetch,
    persistCurrentVault,
    enqueueCloudOps,
    enqueueLanMutation
  } = ctx;

  return {
    ensureDailyJournal: async (dateIso = todayIsoDate()) => {
      const existing = get().leaves.find((l) => l.daybookDate === dateIso);
      if (existing) return existing;

      if (get().connectionMode === 'lan') {
        try {
          const res = await apiFetch('/api/mobile/journal', {
            method: 'POST',
            body: JSON.stringify({ date: dateIso })
          });
          if (res.ok) {
            const data = (await res.json()) as { leaf?: MobileState['leaves'][number] };
            await get().refreshSnapshot();
            return get().leaves.find((l) => l.daybookDate === dateIso) ?? data.leaf ?? null;
          }
        } catch {
          // fall through to offline creation
        }
      }

      const { leaf, yjsB64, ops } = buildDailyJournalLeafMutation(cloudClient, dateIso);
      getCachedMeta().yjsByLeaf[leaf.id] = [yjsB64];
      set((s) => ({ leaves: [leaf, ...s.leaves] }));
      await persistCurrentVault();
      if (get().cloudSession) {
        await enqueueCloudOps(ops);
      } else if (get().webdavSession) {
        const count = await enqueueWebDavOutboxOps(ops);
        set({ pendingOutboxCount: count });
        void get().syncNow();
      } else if (get().token) {
        await enqueueLanMutation({ method: 'POST', path: '/api/mobile/journal', body: { date: dateIso } });
      }
      return leaf;
    },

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
            set({ activeDeskId: data.deskId, walletOpen: false });
            return data.deskId;
          }
        } catch {
          // offline fallback below
        }
      }
      const { desk, ops } = buildCreateDeskMutation(cloudClient, clean);
      set((s) => ({ desks: [...s.desks, desk], activeDeskId: desk.id, walletOpen: false }));
      await persistCurrentVault();
      if (get().cloudSession) await enqueueCloudOps(ops);
      else if (get().webdavSession) {
        const count = await enqueueWebDavOutboxOps(ops);
        set({ pendingOutboxCount: count });
        void get().syncNow();
      } else if (get().token) {
        await enqueueLanMutation({ method: 'POST', path: '/api/mobile/desks', body: { title: clean } });
      }
      return desk.id;
    },

    captureCard: async ({ contentMd, folioId, flowRole, attachToPlacementId, sourceId, sourcePage }) => {
      const text = contentMd.trim();
      if (!text) return false;
      const deskId = get().activeDeskId ?? get().desks[0]?.id ?? null;
      if (!deskId) return false;

      if (get().connectionMode === 'lan') {
        const body = {
          deskId,
          folioId: folioId ?? undefined,
          flowRole,
          attachToPlacementId: attachToPlacementId ?? undefined,
          sourceId: sourceId ?? undefined,
          sourcePage: sourcePage ?? undefined,
          contentMd: text,
          autoFile: !folioId && !attachToPlacementId
        };
        try {
          const res = await apiFetch('/api/mobile/capture', {
            method: 'POST',
            body: JSON.stringify(body)
          });
          if (res.ok) {
            const result = (await res.json()) as {
              placementId: string;
              folioTitle?: string | null;
              autoFiled?: boolean;
            };
            await get().refreshSnapshot();
            get().showBanner({
              message: attachToPlacementId
                ? '已挂为旁注，桌面白板已连蓝虚线'
                : result.folioTitle
                  ? `${result.autoFiled ? '已自动归入' : '已放入'}「${result.folioTitle}」`
                  : '已放入当前白板',
              placementId: result.placementId,
              folioTitle: result.folioTitle,
              canRefile: !attachToPlacementId
            });
            return true;
          }
        } catch {
          // Fall through to instant optimistic offline write + outbox queue
        }
      }

      const built = buildCaptureCardMutation(cloudClient, get(), {
        deskId,
        contentMd: text,
        folioId,
        flowRole,
        attachToPlacementId,
        sourceId,
        sourcePage
      });
      getCachedMeta().yjsByLeaf[built.leaf.id] = [built.yjsB64];
      set((s) => ({
        leaves: [...s.leaves, built.leaf],
        placements: [...s.placements, built.placement],
        threads: built.thread ? [...s.threads, built.thread] : s.threads
      }));
      await persistCurrentVault();
      if (get().cloudSession) {
        await enqueueCloudOps(built.ops);
      } else if (get().webdavSession) {
        const count = await enqueueWebDavOutboxOps(built.ops);
        set({ pendingOutboxCount: count });
        void get().syncNow();
      } else if (get().token) {
        await enqueueLanMutation({
          method: 'POST',
          path: '/api/mobile/capture',
          body: {
            deskId,
            folioId: folioId ?? undefined,
            flowRole,
            attachToPlacementId: attachToPlacementId ?? undefined,
            sourceId: sourceId ?? undefined,
            sourcePage: sourcePage ?? undefined,
            contentMd: text,
            autoFile: !folioId && !attachToPlacementId
          }
        });
      }
      const offlineSuffix = get().connectionMode === 'offline' ? '（离线已暂存）' : '';
      get().showBanner({
        message: attachToPlacementId
          ? `已挂为旁注${offlineSuffix}`
          : built.folioTitle
            ? `${built.autoFiled ? '已自动归入' : '已放入'}「${built.folioTitle}」${offlineSuffix}`
            : `已放入当前白板${offlineSuffix}`,
        placementId: built.placement.id,
        folioTitle: built.folioTitle,
        canRefile: !attachToPlacementId
      });
      return true;
    },

    uploadFileCard: async (file, caption) => {
      const deskId = get().activeDeskId ?? get().desks[0]?.id ?? null;
      if (!deskId) return false;
      const buf = new Uint8Array(await file.arrayBuffer());
      const mime = file.type || 'application/octet-stream';
      const localSha = await safeSha256Hex(buf);
      await offlineVaultCache
        .saveBlob({ blobId: localSha, bytes: buf, mime, filename: file.name })
        .catch(() => {});
      void get().refreshOfflineBlobStats();

      if (get().connectionMode === 'lan') {
        const base64 = await readFileAsBase64(file);
        const res = await apiFetch('/api/mobile/upload', {
          method: 'POST',
          body: JSON.stringify({ deskId, filename: file.name, mime, base64, caption: caption ?? '' })
        });
        if (!res.ok) return false;
        const result = (await res.json()) as { placementId: string; folioTitle?: string | null };
        await get().refreshSnapshot();
        get().showBanner({
          message: result.folioTitle ? `已上传并归入「${result.folioTitle}」` : '已上传至白板',
          placementId: result.placementId,
          canRefile: true
        });
        return true;
      }

      const session = get().cloudSession;
      if (session) {
        try {
          const uploaded = await cloudClient.uploadBlob(session, buf, mime, (next) => {
            set({ cloudSession: next });
            void offlineVaultCache.saveCloudSession(next);
          });
          const info = classifyFile(file.name, mime);
          const title = caption?.trim() || file.name.replace(/\.[^.]+$/, '') || file.name;
          const contentMd = `## ${title}\n\n${caption?.trim() ? `${caption.trim()}\n\n` : ''}${info.formatLabel} · ${formatFileSize(buf.byteLength)}`;
          const widgetData: LeafAssetData = {
            assetType: info.assetType,
            blobId: uploaded.blobId,
            filename: file.name,
            mime,
            size: buf.byteLength,
            ext: info.ext,
            caption: caption?.trim() || undefined,
            formatLabel: info.formatLabel
          };
          const built = buildCaptureCardMutation(cloudClient, get(), {
            deskId,
            contentMd,
            kind: 'asset',
            widgetData: widgetData as unknown as Record<string, unknown>,
            titleOverride: title
          });
          set((s) => ({
            leaves: [...s.leaves, built.leaf],
            placements: [...s.placements, built.placement],
            blobs: [
              ...s.blobs.filter((b) => b.id !== uploaded.blobId),
              { id: uploaded.blobId, mime, size: buf.byteLength, filename: file.name, localPresent: true }
            ]
          }));
          await persistCurrentVault();
          await enqueueCloudOps(built.ops);
          get().showBanner({
            message: built.folioTitle ? `已上传并归入「${built.folioTitle}」` : '已上传至云端白板',
            placementId: built.placement.id,
            canRefile: true
          });
          return true;
        } catch {
          return false;
        }
      }

      return get().captureCard({
        contentMd: `## ${caption || file.name}\n\n（连接桌面端或同步服后可直接上传原文件：\`${file.name}\`）`
      });
    },

    updateLeaf: async (leafId, contentMd) => {
      const existing = get().leaves.find((l) => l.id === leafId);
      if (!existing) return;

      const meta = getCachedMeta();
      const built = buildUpdateLeafMutation(
        cloudClient,
        existing,
        meta.yjsByLeaf[leafId] ?? [],
        contentMd
      );
      meta.yjsByLeaf[leafId] = [...(meta.yjsByLeaf[leafId] ?? []), built.yjsB64];
      set((s) => ({
        leaves: s.leaves.map((l) => (l.id === leafId ? built.leaf : l))
      }));
      await persistCurrentVault();

      if (get().connectionMode === 'lan') {
        try {
          const res = await apiFetch(`/api/mobile/leaves/${encodeURIComponent(leafId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ contentMd })
          });
          if (res.ok) return;
        } catch {
          await enqueueLanMutation({
            method: 'PATCH',
            path: `/api/mobile/leaves/${encodeURIComponent(leafId)}`,
            body: { contentMd }
          });
          return;
        }
      }
      if (get().cloudSession) {
        await enqueueCloudOps(built.ops);
      } else if (get().webdavSession) {
        const count = await enqueueWebDavOutboxOps(built.ops);
        set({ pendingOutboxCount: count });
        void get().syncNow();
      }
    },

    attachAside: async (placementId, targetPlacementId) => {
      if (placementId === targetPlacementId) return;
      const target = get().placements.find((p) => p.id === targetPlacementId);
      if (!target) return;

      const x = Math.round(target.x + target.width + 44);
      const y = Math.round(target.y + 12);
      const threadId = `thread-${safeRandomUUID()}`;
      const oldThreads = get().threads.filter((t) => t.fromId === placementId && t.kind === 'reference');

      set((s) => ({
        placements: s.placements.map((p) =>
          p.id === placementId
            ? { ...p, flowRole: 'aside' as const, folioId: target.folioId, tint: 'camellia' as const, x, y }
            : p
        ),
        threads: [
          ...s.threads.filter((t) => !(t.fromId === placementId && t.kind === 'reference')),
          {
            id: threadId,
            deskId: target.deskId,
            kind: 'reference' as const,
            fromType: 'placement' as const,
            fromId: placementId,
            fromSide: 'left' as const,
            toType: 'placement' as const,
            toId: targetPlacementId,
            toSide: 'right' as const,
            routeStyle: 'curve' as const,
            label: '旁注',
            tint: 'camellia' as const,
            controlPoints: [],
            deletedAtHlc: null
          }
        ]
      }));
      await persistCurrentVault();

      if (get().connectionMode === 'lan') {
        try {
          await apiFetch(`/api/mobile/placements/${encodeURIComponent(placementId)}/attach-aside`, {
            method: 'POST',
            body: JSON.stringify({ targetPlacementId })
          });
          await get().refreshSnapshot();
        } catch {
          await enqueueLanMutation({
            method: 'POST',
            path: `/api/mobile/placements/${encodeURIComponent(placementId)}/attach-aside`,
            body: { targetPlacementId }
          });
        }
      } else if (get().cloudSession) {
        const delHlc = cloudClient.tickHlc();
        const ops: SyncOpEnvelope[] = [
          ...cloudClient.makeFieldOps('placement', placementId, {
            flowRole: 'aside',
            folioId: target.folioId,
            tint: 'camellia',
            x,
            y
          }),
          ...oldThreads.flatMap((ot) =>
            cloudClient.makeFieldOps('thread', ot.id, { deletedAtHlc: delHlc })
          ),
          ...cloudClient.makeFieldOps('thread', threadId, {
            deskId: target.deskId,
            kind: 'reference',
            fromType: 'placement',
            fromId: placementId,
            fromSide: 'left',
            toType: 'placement',
            toId: targetPlacementId,
            toSide: 'right',
            routeStyle: 'curve',
            label: '旁注',
            tint: 'camellia',
            controlPoints: []
          })
        ];
        await enqueueCloudOps(ops);
      }
      get().showBanner({ message: '已吸附为旁注并同步' });
    },

    reorderCard: async ({ placementId, afterPlacementId, beforePlacementId, folioId }) => {
      const cur = get().placements.find((p) => p.id === placementId);
      if (!cur) return;
      const peers = get()
        .placements.filter((p) => p.deskId === cur.deskId && p.id !== placementId)
        .sort((a, b) => a.orderKey.localeCompare(b.orderKey));
      const afterKey = afterPlacementId ? peers.find((p) => p.id === afterPlacementId)?.orderKey ?? null : null;
      const beforeKey = beforePlacementId ? peers.find((p) => p.id === beforePlacementId)?.orderKey ?? null : null;
      const orderKey = generateKeyBetween(afterKey, beforeKey);
      const nextFolioId = folioId !== undefined ? folioId : cur.folioId;

      set((s) => ({
        desks: s.desks.map((d) => (d.id === cur.deskId ? { ...d, flowMode: 'curated' as const } : d)),
        placements: s.placements.map((p) =>
          p.id === placementId
            ? { ...p, flowRole: 'body' as const, folioId: nextFolioId, orderKey }
            : p
        )
      }));
      await persistCurrentVault();

      if (get().connectionMode === 'lan') {
        try {
          await apiFetch(`/api/mobile/placements/${encodeURIComponent(placementId)}/reorder`, {
            method: 'POST',
            body: JSON.stringify({ afterPlacementId, beforePlacementId, folioId })
          });
          await get().refreshSnapshot();
        } catch {
          await enqueueLanMutation({
            method: 'POST',
            path: `/api/mobile/placements/${encodeURIComponent(placementId)}/reorder`,
            body: { afterPlacementId, beforePlacementId, folioId }
          });
        }
      } else if (get().cloudSession) {
        await enqueueCloudOps([
          ...cloudClient.makeFieldOps('desk', cur.deskId, { flowMode: 'curated' }),
          ...cloudClient.makeFieldOps('placement', placementId, {
            flowRole: 'body',
            folioId: nextFolioId,
            orderKey
          })
        ]);
      }
      get().showBanner({ message: '已更新顺序并同步' });
    },

    updatePlacement: async (placementId, patch) => {
      set((s) => ({
        placements: s.placements.map((p) =>
          p.id === placementId
            ? {
                ...p,
                ...(patch.flowRole ? { flowRole: patch.flowRole } : {}),
                ...(patch.folioId !== undefined ? { folioId: patch.folioId } : {}),
                ...(patch.tint ? { tint: patch.tint as Placement['tint'] } : {})
              }
            : p
        )
      }));
      await persistCurrentVault();

      if (get().connectionMode === 'lan') {
        try {
          await apiFetch(`/api/mobile/placements/${encodeURIComponent(placementId)}`, {
            method: 'PATCH',
            body: JSON.stringify(patch)
          });
          await get().refreshSnapshot();
        } catch {
          await enqueueLanMutation({
            method: 'PATCH',
            path: `/api/mobile/placements/${encodeURIComponent(placementId)}`,
            body: patch
          });
        }
      } else if (get().cloudSession) {
        await enqueueCloudOps(cloudClient.makeFieldOps('placement', placementId, patch));
      }
    },

    deletePlacement: async (placementId) => {
      set((s) => ({
        placements: s.placements.filter((p) => p.id !== placementId)
      }));
      await persistCurrentVault();

      if (get().connectionMode === 'lan') {
        try {
          await apiFetch(`/api/mobile/placements/${encodeURIComponent(placementId)}`, {
            method: 'DELETE'
          });
          await get().refreshSnapshot();
        } catch {
          await enqueueLanMutation({
            method: 'DELETE',
            path: `/api/mobile/placements/${encodeURIComponent(placementId)}`
          });
        }
      } else if (get().cloudSession) {
        const delHlc = cloudClient.tickHlc();
        await enqueueCloudOps(
          cloudClient.makeFieldOps('placement', placementId, { deletedAtHlc: delHlc })
        );
      }
    },

    searchVault: async (query) => {
      const q = query.trim();
      if (!q) return [];
      if (get().connectionMode === 'lan') {
        try {
          const res = await apiFetch(`/api/mobile/search?q=${encodeURIComponent(q)}`);
          if (res.ok) {
            const data = (await res.json()) as { hits?: MobileSearchHit[] };
            return data.hits ?? [];
          }
        } catch {
          // fallback to instant local cached search
        }
      }
      const lower = q.toLowerCase();
      return get()
        .leaves.filter(
          (l) => l.title.toLowerCase().includes(lower) || l.plainText.toLowerCase().includes(lower)
        )
        .slice(0, 24)
        .map((l) => ({ leafId: l.id, title: l.title, snippet: l.plainText.slice(0, 100) }));
    },

    resolveBlobUrl: (blobId) => {
      const cloud = get().cloudSession;
      if (cloud) {
        return `${cloud.serverUrl}/v1/vaults/${encodeURIComponent(cloud.vaultId)}/blobs/${encodeURIComponent(
          blobId
        )}?token=${encodeURIComponent(cloud.accessToken)}`;
      }
      const tok = get().token;
      const lanBase = get().lanServerUrl;
      return resolveLanEndpointUrl(
        lanBase,
        `/api/mobile/blobs/${encodeURIComponent(blobId)}?token=${encodeURIComponent(tok)}`
      );
    }
  };
}

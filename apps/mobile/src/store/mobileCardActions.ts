/**
 * Card, journal, binary CAS attachment upload, and spatial topology mutation actions for `@cure/mobile`.
 * Supports instant local-CAS-first optimistic updates with unified Cloud, WebDAV, S3 & LAN outbox routing.
 */

import { generateKeyBetween, type Placement } from '@cure/core';
import { bytesToBase64, type SyncOpEnvelope } from '@cure/sync-protocol';
import type { MobileCloudSyncClient } from '../sync/cloudSyncEngine';
import { compactBase64YjsUpdatesIfNeeded } from '../sync/mobileYjsCodec';
import {
  buildBinaryAssetCardMutation,
  buildCaptureCardMutation,
  buildDailyJournalLeafMutation,
  buildUpdateLeafMutation,
  todayIsoDate
} from '../sync/mobileMutations';
import { offlineVaultCache, type QueuedLanRequest } from '../sync/offlineVaultCache';
import { safeRandomUUID, safeSha256Hex } from '../utils/ids';
import { resolveLanEndpointUrl } from '../utils/mobileHttp';
import { createMobileAnnotationActions } from './mobileAnnotationActions';
import { createMobileDeskAndSearchActions } from './mobileDeskAndSearchActions';
import {
  enqueueS3OutboxOps,
  enqueueWebDavOutboxOps,
  getOrCreateDeviceId,
  type MobileCachedSyncMeta,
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
  | 'createSubDeskPortal'
  | 'renameDesk'
  | 'deleteDesk'
  | 'movePlacementToDesk'
  | 'captureCard'
  | 'uploadBinaryCard'
  | 'uploadFileCard'
  | 'updateLeaf'
  | 'attachAside'
  | 'reorderCard'
  | 'updatePlacement'
  | 'deletePlacement'
  | 'createPdfAnnotation'
  | 'updatePdfAnnotation'
  | 'deletePdfAnnotation'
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

  const enqueueRemoteOps = async (ops: SyncOpEnvelope[]): Promise<boolean> => {
    if (ops.length === 0) return false;
    if (get().cloudSession) {
      await enqueueCloudOps(ops);
      return true;
    }
    if (get().webdavSession) {
      const count = await enqueueWebDavOutboxOps(ops);
      set({ pendingOutboxCount: count });
      void get().syncNow();
      return true;
    }
    if (get().s3Session) {
      const count = await enqueueS3OutboxOps(ops);
      set({ pendingOutboxCount: count });
      void get().syncNow();
      return true;
    }
    return false;
  };

  const deskAndSearch = createMobileDeskAndSearchActions({
    get,
    set,
    cloudClient,
    getCachedMeta,
    apiFetch,
    persistCurrentVault,
    enqueueRemoteOps,
    enqueueLanMutation
  });

  const annotationActions = createMobileAnnotationActions({
    get,
    set,
    cloudClient,
    persistCurrentVault,
    enqueueRemoteOps
  });

  return {
    ...deskAndSearch,
    ...annotationActions,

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
      if (!(await enqueueRemoteOps(ops)) && get().token) {
        await enqueueLanMutation({ method: 'POST', path: '/api/mobile/journal', body: { date: dateIso } });
      }
      return leaf;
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
      if (!(await enqueueRemoteOps(built.ops)) && get().token) {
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

    uploadBinaryCard: async ({ bytes, filename, mime, caption, durationSec }) => {
      const deskId = get().activeDeskId ?? get().desks[0]?.id ?? null;
      if (!deskId || bytes.byteLength === 0) return false;
      const safeName = filename.trim() || '附件';
      const safeMime = mime || 'application/octet-stream';
      const blobId = await safeSha256Hex(bytes);

      // 1. Always persist binary attachment immediately in local SHA-256 CAS IndexedDB (protected from LRU until uploaded!)
      await offlineVaultCache.saveBlob({
        blobId,
        bytes,
        mime: safeMime,
        filename: safeName,
        protectUntilUploaded: true
      });
      void get().refreshOfflineBlobStats();

      // 2. When actively connected to Desktop LAN Bridge, stream directly to desktop
      if (get().connectionMode === 'lan') {
        try {
          const base64 = bytesToBase64(bytes);
          const res = await apiFetch('/api/mobile/upload', {
            method: 'POST',
            body: JSON.stringify({
              deskId,
              filename: safeName,
              mime: safeMime,
              base64,
              caption: caption ?? ''
            })
          });
          if (res.ok) {
            await offlineVaultCache.markBlobUploaded(blobId, 'lan-bridge');
            const result = (await res.json()) as {
              placementId: string;
              folioTitle?: string | null;
            };
            await get().refreshSnapshot();
            get().showBanner({
              message: result.folioTitle ? `已上传并归入「${result.folioTitle}」` : '已上传至白板',
              placementId: result.placementId,
              canRefile: true
            });
            return true;
          }
        } catch {
          // Fall through to local-CAS-first asset card materialization when LAN drops
        }
      }

      // 3. Local-CAS-first materialization across Cloud, WebDAV, S3, Offline & Demo
      const built = buildBinaryAssetCardMutation(cloudClient, get(), {
        deskId,
        blobId,
        filename: safeName,
        mime: safeMime,
        size: bytes.byteLength,
        caption,
        durationSec
      });
      getCachedMeta().yjsByLeaf[built.leaf.id] = [built.yjsB64];

      set((s) => ({
        leaves: [...s.leaves, built.leaf],
        placements: [...s.placements, built.placement],
        sources: built.source
          ? [...s.sources.filter((src) => src.id !== built.source!.id), built.source]
          : s.sources,
        blobs: [
          ...s.blobs.filter((b) => b.id !== blobId),
          {
            id: blobId,
            mime: safeMime,
            size: bytes.byteLength,
            filename: safeName,
            localPresent: true
          }
        ]
      }));
      await persistCurrentVault();
      await enqueueRemoteOps(built.ops);

      const isOffline =
        get().connectionMode === 'offline' ||
        (!get().cloudSession && !get().webdavSession && !get().s3Session);
      const suffix =
        get().connectionMode === 'offline'
          ? '（离线已暂存，联网自动同步）'
          : isOffline
            ? ''
            : '';
      get().showBanner({
        message: built.folioTitle
          ? `已归入「${built.folioTitle}」${suffix}`
          : `已加入白板${suffix}`,
        placementId: built.placement.id,
        folioTitle: built.folioTitle,
        canRefile: true
      });
      return true;
    },

    uploadFileCard: async (file, caption) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      return get().uploadBinaryCard({
        bytes,
        filename: file.name || '附件',
        mime: file.type || 'application/octet-stream',
        caption
      });
    },

    updateLeaf: async (leafId, contentMd, options) => {
      const existing = get().leaves.find((l) => l.id === leafId);
      if (!existing) return;

      const shouldRecordRev = options?.recordRevision !== false;
      const prevNorm = existing.contentMd.replace(/\r\n?/g, '\n');
      const nextNorm = contentMd.replace(/\r\n?/g, '\n');
      const deviceId = getOrCreateDeviceId();
      if (shouldRecordRev && prevNorm !== nextNorm && prevNorm.trim().length > 0) {
        await offlineVaultCache.recordRevision({
          leafId,
          title: existing.title,
          contentMd: existing.contentMd,
          source: 'edit',
          deviceId
        });
      }

      const meta = getCachedMeta();
      const built = buildUpdateLeafMutation(
        cloudClient,
        existing,
        meta.yjsByLeaf[leafId] ?? [],
        contentMd
      );
      meta.yjsByLeaf[leafId] = compactBase64YjsUpdatesIfNeeded([
        ...(meta.yjsByLeaf[leafId] ?? []),
        built.yjsB64
      ]);
      set((s) => ({
        leaves: s.leaves.map((l) => (l.id === leafId ? built.leaf : l))
      }));
      await persistCurrentVault();
      if (shouldRecordRev && nextNorm.trim().length > 0) {
        await offlineVaultCache.recordRevision({
          leafId,
          title: built.leaf.title,
          contentMd: built.leaf.contentMd,
          source: 'edit',
          deviceId
        });
      }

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
      await enqueueRemoteOps(built.ops);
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
      } else {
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
        await enqueueRemoteOps(ops);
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
      } else {
        await enqueueRemoteOps([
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
      } else {
        await enqueueRemoteOps(cloudClient.makeFieldOps('placement', placementId, patch));
      }
    },

    deletePlacement: async (placementId) => {
      const removed = get().placements.find((p) => p.id === placementId);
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
      } else {
        const delHlc = cloudClient.tickHlc();
        await enqueueRemoteOps(
          cloudClient.makeFieldOps('placement', placementId, { deletedAtHlc: delHlc })
        );
      }

      if (removed) {
        const snapshot: Placement = { ...removed, deletedAtHlc: null };
        get().showBanner({
          message: '卡片已移出白板',
          undoLabel: '撤销',
          onUndo: async () => {
            set((s) => ({
              placements: s.placements.some((p) => p.id === snapshot.id)
                ? s.placements
                : [...s.placements, snapshot]
            }));
            await persistCurrentVault();
            await enqueueRemoteOps(
              cloudClient.makeFieldOps('placement', snapshot.id, {
                deskId: snapshot.deskId,
                leafId: snapshot.leafId,
                folioId: snapshot.folioId,
                x: snapshot.x,
                y: snapshot.y,
                width: snapshot.width,
                height: snapshot.height,
                flowRole: snapshot.flowRole,
                orderKey: snapshot.orderKey,
                deletedAtHlc: null
              })
            );
          }
        });
      }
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

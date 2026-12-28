/**
 * Cross-device PDF `Annotation` (`source_annotations`) authoring, recoloring, note editing,
 * and undoable soft-deletion for `@cure/mobile` (`v0.7.0`).
 */

import type { Annotation, HighlightColor, NormalizedRect } from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import type { MobileCloudSyncClient } from '../sync/cloudSyncEngine';
import { buildPdfAnnotationSortKey } from '../utils/mobilePdfSelection';
import { safeRandomUUID } from '../utils/ids';
import type { MobileState } from './mobileTransport';

export interface MobileAnnotationActionContext {
  get: () => MobileState;
  set: (partial: Partial<MobileState> | ((state: MobileState) => Partial<MobileState>)) => void;
  cloudClient: MobileCloudSyncClient;
  persistCurrentVault: () => Promise<void>;
  enqueueRemoteOps: (ops: SyncOpEnvelope[]) => Promise<boolean>;
}

export interface CreateMobilePdfAnnotationInput {
  sourceId: string;
  page: number;
  rotation?: 0 | 90 | 180 | 270;
  rects: NormalizedRect[];
  quote: string;
  note?: string;
  color?: HighlightColor;
  anchorPrefix?: string;
  anchorSuffix?: string;
  sortKey?: string;
}

export function createMobileAnnotationActions(
  ctx: MobileAnnotationActionContext
): Pick<
  MobileState,
  'createPdfAnnotation' | 'updatePdfAnnotation' | 'deletePdfAnnotation'
> {
  const { get, set, cloudClient, persistCurrentVault, enqueueRemoteOps } = ctx;

  return {
    createPdfAnnotation: async (params) => {
      const sourceId = params.sourceId.trim();
      const quote = params.quote.trim();
      if (!sourceId || !quote) return null;
      const now = Date.now();
      const id = `ann-${safeRandomUUID()}`;
      const page = Math.max(1, Math.floor(params.page) || 1);
      const rotation =
        params.rotation === 90 || params.rotation === 180 || params.rotation === 270
          ? params.rotation
          : 0;
      const color: HighlightColor = params.color ?? 'amber';
      const note = (params.note ?? '').trim();
      const rects = params.rects.length > 0 ? params.rects : [{ x: 0.08, y: 0.12, width: 0.84, height: 0.03 }];
      const sortKey = params.sortKey?.trim() || buildPdfAnnotationSortKey(page, rects[0]);

      const annotation: Annotation = {
        id,
        sourceId,
        kind: 'pdf_text',
        page,
        rotation,
        rects,
        quote,
        note,
        color,
        anchorPrefix: params.anchorPrefix ?? '',
        anchorSuffix: params.anchorSuffix ?? '',
        sortKey,
        leafId: null,
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      };

      set((s) => ({
        annotations: [...s.annotations, annotation].sort(
          (a, b) => a.sortKey.localeCompare(b.sortKey) || a.createdAt - b.createdAt
        )
      }));
      await persistCurrentVault();

      const ops = cloudClient.makeFieldOps('annotation', id, {
        sourceId,
        kind: annotation.kind,
        page,
        rotation,
        rects,
        quote,
        note,
        color,
        anchorPrefix: annotation.anchorPrefix,
        anchorSuffix: annotation.anchorSuffix,
        sortKey,
        leafId: null,
        createdAt: now,
        updatedAt: now
      });
      await enqueueRemoteOps(ops);
      get().showBanner({ message: `已保存第 ${page} 页高亮批注` });
      return annotation;
    },

    updatePdfAnnotation: async (annotationId, patch) => {
      const existing = get().annotations.find((a) => a.id === annotationId);
      if (!existing) return;
      const now = Date.now();
      const nextColor = patch.color ?? existing.color;
      const nextNote = patch.note !== undefined ? patch.note.trim() : existing.note;

      set((s) => ({
        annotations: s.annotations.map((a) =>
          a.id === annotationId
            ? { ...a, color: nextColor, note: nextNote, updatedAt: now }
            : a
        )
      }));
      await persistCurrentVault();

      const fields: Record<string, unknown> = { updatedAt: now };
      if (patch.color !== undefined) fields.color = nextColor;
      if (patch.note !== undefined) fields.note = nextNote;
      await enqueueRemoteOps(cloudClient.makeFieldOps('annotation', annotationId, fields));
    },

    deletePdfAnnotation: async (annotationId) => {
      const target = get().annotations.find((a) => a.id === annotationId);
      if (!target) return;
      const snapshot: Annotation = { ...target, deletedAtHlc: null };
      const linkedLeafIds = get()
        .leaves.filter((l) => l.sourceAnnotationId === annotationId)
        .map((l) => l.id);
      const now = Date.now();

      set((s) => ({
        annotations: s.annotations.filter((a) => a.id !== annotationId),
        leaves:
          linkedLeafIds.length > 0
            ? s.leaves.map((l) =>
                l.sourceAnnotationId === annotationId
                  ? { ...l, sourceAnnotationId: null, updatedAt: now }
                  : l
              )
            : s.leaves
      }));
      await persistCurrentVault();

      const delHlc = cloudClient.tickHlc();
      await enqueueRemoteOps([
        ...cloudClient.makeFieldOps('annotation', annotationId, { deletedAtHlc: delHlc }),
        ...linkedLeafIds.flatMap((lid) =>
          cloudClient.makeFieldOps('leaf', lid, { sourceAnnotationId: null, updatedAt: now })
        )
      ]);

      get().showBanner({
        message: `已删除第 ${target.page || 1} 页批注`,
        undoLabel: '撤销',
        onUndo: async () => {
          const restoreTs = Date.now();
          set((s) => ({
            annotations: s.annotations.some((a) => a.id === snapshot.id)
              ? s.annotations
              : [...s.annotations, snapshot].sort(
                  (a, b) => a.sortKey.localeCompare(b.sortKey) || a.createdAt - b.createdAt
                ),
            leaves:
              linkedLeafIds.length > 0
                ? s.leaves.map((l) =>
                    linkedLeafIds.includes(l.id)
                      ? { ...l, sourceAnnotationId: snapshot.id, updatedAt: restoreTs }
                      : l
                  )
                : s.leaves
          }));
          await persistCurrentVault();
          await enqueueRemoteOps([
            ...cloudClient.makeFieldOps('annotation', snapshot.id, {
              sourceId: snapshot.sourceId,
              kind: snapshot.kind,
              page: snapshot.page,
              rotation: snapshot.rotation,
              rects: snapshot.rects,
              quote: snapshot.quote,
              note: snapshot.note,
              color: snapshot.color,
              anchorPrefix: snapshot.anchorPrefix,
              anchorSuffix: snapshot.anchorSuffix,
              sortKey: snapshot.sortKey,
              deletedAtHlc: null,
              updatedAt: restoreTs
            }),
            ...linkedLeafIds.flatMap((lid) =>
              cloudClient.makeFieldOps('leaf', lid, {
                sourceAnnotationId: snapshot.id,
                updatedAt: restoreTs
              })
            )
          ]);
        }
      });
    }
  };
}

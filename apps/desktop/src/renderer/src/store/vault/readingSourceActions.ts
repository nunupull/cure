/**
 * Literature sources, PDF/document/web annotations, and visual figure/excerpt
 * card materialization onto whiteboards (`ReadingHub` <-> `DeskCanvas`).
 */

import {
  buildBibSummaryMarkdown,
  computeAnnotationSortKey,
  embedBibMetaInHtml,
  matchBibEntryToExistingSource,
  parseBibliographyText,
  type Annotation,
  type BibMetadata,
  type FlowRole,
  type HighlightColor,
  type LeafTint,
  type NormalizedRect,
  type Placement,
  type Source
} from '@cure/core';
import type { FieldMutation, UpsertEntityPayload } from '../../../../shared/ipc';
import { useVaultStore, type VaultState } from '../vaultStore';
import {
  addToIndexSet,
  effectivePlacementHeight,
  makeFieldOps,
  makeId,
  persist,
  removeFromIndexSet,
  vaultRuntime,
  type VaultGet,
  type VaultSet
} from './vaultRuntime';

const CURE_BLOB_IMG_LINE_RE = /^\s*!\[[^\]]*\]\(cure-blob:\/\/[^)\s]+\)\s*$/i;

function formatAnnotationQuoteMarkdown(
  rawQuote: string,
  page: number,
  explicitImageBlobId?: string
): { bodyMd: string; hasVisualCrop: boolean } {
  const lines = rawQuote
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trimEnd());

  const output: string[] = [];
  let hasVisualCrop = false;

  if (explicitImageBlobId && !rawQuote.includes('cure-blob://')) {
    const label = page > 0 ? `第 ${page} 页图表摘录` : '图表摘录';
    output.push(`![${label}](cure-blob://vault/${explicitImageBlobId})`, '');
    hasVisualCrop = true;
  }

  const textQuoteBuffer: string[] = [];
  const flushTextQuote = (): void => {
    if (textQuoteBuffer.length === 0) return;
    for (const q of textQuoteBuffer) output.push(`> ${q}`);
    textQuoteBuffer.length = 0;
  };

  for (const line of lines) {
    if (!line.trim()) {
      flushTextQuote();
      continue;
    }
    if (CURE_BLOB_IMG_LINE_RE.test(line)) {
      flushTextQuote();
      if (output.length > 0 && output[output.length - 1] !== '') output.push('');
      output.push(line.trim(), '');
      hasVisualCrop = true;
    } else {
      textQuoteBuffer.push(line);
    }
  }
  flushTextQuote();

  if (output.length === 0) {
    output.push(`> [第 ${page} 页区域摘录]`);
  }
  while (output.length > 0 && output[output.length - 1] === '') output.pop();
  return { bodyMd: output.join('\n'), hasVisualCrop };
}

export function createReadingSourceActions(
  set: VaultSet,
  get: VaultGet
): Pick<
  VaultState,
  | 'createSource'
  | 'updateSource'
  | 'deleteSource'
  | 'createAnnotation'
  | 'updateAnnotation'
  | 'deleteAnnotation'
  | 'sendAnnotationToDesk'
> {
  return {
    createSource: (params) => {
      const now = Date.now();
      const source: Source = {
        id: makeId('src'),
        kind: params.kind,
        title: params.title.trim() || '未命名资料',
        url: params.url ?? null,
        blobId: params.blobId ?? null,
        contentMd: params.contentMd ?? '',
        contentHtml: params.contentHtml ?? '',
        excerpt: params.excerpt ?? '',
        pageCount: params.pageCount ?? 0,
        author: params.author ?? '',
        siteName: params.siteName ?? '',
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      };
      set((cur) => {
        const sources = new Map(cur.sources);
        sources.set(source.id, source);
        return { sources };
      });
      persist([{ source }], makeFieldOps('source', source.id, source as unknown as Record<string, unknown>));
      return source;
    },

    updateSource: (id, patch) => {
      const prev = get().sources.get(id);
      if (!prev) return;
      const updatedAt = Date.now();
      const next: Source = { ...prev, ...patch, updatedAt };
      set((cur) => {
        const sources = new Map(cur.sources);
        sources.set(id, next);
        return { sources };
      });
      persist([{ source: next }], makeFieldOps('source', id, { ...patch, updatedAt }));
    },

    deleteSource: (id) => {
      const prev = get().sources.get(id);
      if (!prev) return;
      const hlc = vaultRuntime.clock.tick();
      const childAnnIds = [...(get().annotationIdsBySource.get(id) ?? [])];
      const entities: UpsertEntityPayload[] = [{ source: { ...prev, deletedAtHlc: hlc } }];
      const fieldOps: FieldMutation[] = makeFieldOps('source', id, { deletedAtHlc: hlc });
      set((cur) => {
        const sources = new Map(cur.sources);
        const annotations = new Map(cur.annotations);
        const annotationIdsBySource = new Map(cur.annotationIdsBySource);
        sources.delete(id);
        for (const aid of childAnnIds) {
          const a = annotations.get(aid);
          if (a) {
            entities.push({ annotation: { ...a, deletedAtHlc: hlc } });
            fieldOps.push(...makeFieldOps('annotation', aid, { deletedAtHlc: hlc }));
          }
          annotations.delete(aid);
        }
        annotationIdsBySource.delete(id);
        return { sources, annotations, annotationIdsBySource };
      });
      persist(entities, fieldOps);
    },

    createAnnotation: (params) => {
      const now = Date.now();
      const rects: NormalizedRect[] = params.rects ?? [];
      const existingCount = get().annotationIdsBySource.get(params.sourceId)?.size ?? 0;
      const ann: Annotation = {
        id: makeId('ann'),
        sourceId: params.sourceId,
        kind: params.kind,
        page: params.page,
        rotation: params.rotation ?? 0,
        rects,
        quote: params.quote.trim(),
        note: (params.note ?? '').trim(),
        color: params.color ?? 'amber',
        anchorPrefix: params.anchorPrefix ?? '',
        anchorSuffix: params.anchorSuffix ?? '',
        sortKey: computeAnnotationSortKey(params.page, rects, existingCount * 10),
        leafId: null,
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      };
      set((cur) => {
        const annotations = new Map(cur.annotations);
        const annotationIdsBySource = new Map(cur.annotationIdsBySource);
        annotations.set(ann.id, ann);
        addToIndexSet(annotationIdsBySource, ann.sourceId, ann.id);
        return { annotations, annotationIdsBySource };
      });
      persist([{ annotation: ann }], makeFieldOps('annotation', ann.id, ann as unknown as Record<string, unknown>));
      return ann;
    },

    updateAnnotation: (id, patch) => {
      const prev = get().annotations.get(id);
      if (!prev) return;
      const updatedAt = Date.now();
      const next: Annotation = { ...prev, ...patch, updatedAt };
      set((cur) => {
        const annotations = new Map(cur.annotations);
        annotations.set(id, next);
        return { annotations };
      });
      persist([{ annotation: next }], makeFieldOps('annotation', id, { ...patch, updatedAt }));
    },

    deleteAnnotation: (id) => {
      const prev = get().annotations.get(id);
      if (!prev) return;
      const hlc = vaultRuntime.clock.tick();
      set((cur) => {
        const annotations = new Map(cur.annotations);
        const annotationIdsBySource = new Map(cur.annotationIdsBySource);
        annotations.delete(id);
        removeFromIndexSet(annotationIdsBySource, prev.sourceId, id);
        return { annotations, annotationIdsBySource };
      });
      persist([{ annotation: { ...prev, deletedAtHlc: hlc } }], makeFieldOps('annotation', id, { deletedAtHlc: hlc }));
    },

    sendAnnotationToDesk: (annotationId, deskId, flowRole: FlowRole = 'aside', opts) => {
      const s = get();
      const ann = s.annotations.get(annotationId);
      if (!ann) return null;
      const src = s.sources.get(ann.sourceId);
      if (!src) return null;

      const deskPlacements = [...(s.placementIdsByDesk.get(deskId) ?? [])]
        .map((pid) => s.placements.get(pid))
        .filter((p): p is Placement => Boolean(p));
      const maxY = deskPlacements.reduce((m, p) => Math.max(m, p.y + effectivePlacementHeight(p)), 100);
      const x = 100;
      const y = deskPlacements.length === 0 ? 120 : Math.min(maxY + 40, 1200);

      if (ann.leafId && s.leaves.has(ann.leafId)) {
        const existing = s.placeExistingLeafOnDesk(deskId, ann.leafId, x, y);
        const leaf = s.leaves.get(ann.leafId)!;
        if (existing) {
          s.updatePlacement(existing.id, { flowRole, tint: 'ginkgo' });
          return { leaf, placement: existing };
        }
        return null;
      }

      const cite =
        src.kind === 'pdf' && ann.page > 0
          ? `> ——《${src.title}》第 ${ann.page} 页`
          : `> ——《${src.title}》`;
      const { bodyMd, hasVisualCrop } = formatAnnotationQuoteMarkdown(
        ann.quote,
        ann.page,
        opts?.imageBlobId
      );
      const notePart = ann.note ? `\n\n${ann.note}` : '';
      const initialMd = `${bodyMd}\n${cite}${notePart}`;

      const tintByColor: Record<HighlightColor, LeafTint> = {
        amber: 'ginkgo',
        rose: 'camellia',
        moss: 'bamboo',
        lake: 'celadon',
        plum: 'wisteria'
      };
      const created = s.createLeafOnDesk(deskId, {
        x,
        y,
        width: hasVisualCrop ? 340 : undefined,
        title:
          hasVisualCrop && ann.page > 0
            ? `第 ${ann.page} 页图表 · ${src.title}`
            : undefined,
        initialMd,
        flowRole,
        tint: tintByColor[ann.color] ?? 'ginkgo',
        tags: [
          '摘录',
          ...(hasVisualCrop ? ['图表'] : []),
          src.kind === 'pdf' ? 'PDF' : src.kind === 'web' ? '网页' : '文档'
        ],
        status: 'note',
        sourceId: src.id,
        sourcePage: src.kind === 'pdf' && ann.page > 0 ? ann.page : null,
        sourceAnnotationId: ann.id,
        focus: false
      });
      s.updateAnnotation(ann.id, { leafId: created.leaf.id });
      return created;
    }
  };
}

/**
 * Parses `.bib` (BibTeX) or `.ris` (RIS) reference libraries and imports or enriches Schema v5 `Source`
 * entries in the active vault, matching existing PDFs/articles by DOI or normalized title.
 */
export function importBibliographyEntriesIntoVault(
  rawText: string,
  filenameHint = ''
): { created: number; enriched: number; entries: BibMetadata[] } {
  const entries = parseBibliographyText(rawText, filenameHint);
  if (entries.length === 0) return { created: 0, enriched: 0, entries: [] };

  let created = 0;
  let enriched = 0;
  for (const meta of entries) {
    const store = useVaultStore.getState();
    const existing = matchBibEntryToExistingSource(meta, store.sources.values());
    const nextHtml = embedBibMetaInHtml(existing?.contentHtml ?? '', meta);
    if (existing) {
      const updatedAt = Date.now();
      const patch = {
        author: meta.authorText || existing.author,
        siteName: meta.containerTitle || existing.siteName,
        url: existing.url || meta.url || null,
        excerpt: existing.excerpt || meta.abstract,
        contentMd: existing.contentMd || buildBibSummaryMarkdown(meta),
        contentHtml: nextHtml
      };
      const nextSource: Source = { ...existing, ...patch, updatedAt };
      useVaultStore.setState((cur) => {
        const sources = new Map(cur.sources);
        sources.set(existing.id, nextSource);
        return { sources };
      });
      persist([{ source: nextSource }], makeFieldOps('source', existing.id, { ...patch, updatedAt }));
      enriched += 1;
    } else {
      store.createSource({
        kind: meta.url && !meta.containerTitle && meta.bibType === 'webpage' ? 'web' : 'markdown',
        title: meta.title,
        author: meta.authorText,
        siteName: meta.containerTitle || meta.publisher,
        url: meta.url || null,
        excerpt: meta.abstract,
        contentMd: buildBibSummaryMarkdown(meta),
        contentHtml: nextHtml
      });
      created += 1;
    }
  }
  return { created, enriched, entries };
}

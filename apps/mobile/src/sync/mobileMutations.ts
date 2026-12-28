import {
  classifyFile,
  extractTitleFromMarkdown,
  formatFileSize,
  generateKeyBetween,
  markdownToPlainText,
  tokenizeForFts,
  type Desk,
  type FlowRole,
  type Folio,
  type Leaf,
  type LeafAssetData,
  type Placement,
  type Thread
} from '@cure/core';
import type { SyncOpEnvelope } from '@cure/sync-protocol';
import type { MobileSource } from '../store/mobileTransport';
import type { CachedVaultRecord } from './offlineVaultCache';
import { buildBase64YjsUpdateFromMarkdown, type MobileCloudSyncClient } from './cloudSyncEngine';
import { safeRandomUUID } from '../utils/ids';

function tokenizeKeywords(text: string): Set<string> {
  const norm = tokenizeForFts(text).toLowerCase();
  return new Set(norm.split(/\s+/).filter((w) => w.length >= 1 && !/^[0-9\p{P}\p{S}]+$/u.test(w)));
}

export function pickBestFolioLocal(
  deskId: string,
  text: string,
  folios: Folio[],
  placements: Placement[],
  leaves: Leaf[]
): { folioId: string | null; folioTitle: string | null; autoFiled: boolean } {
  const deskFolios = folios.filter((f) => f.deskId === deskId);
  if (deskFolios.length === 0) return { folioId: null, folioTitle: null, autoFiled: false };
  const qTokens = tokenizeKeywords(text);
  if (qTokens.size === 0) {
    return { folioId: deskFolios[0]!.id, folioTitle: deskFolios[0]!.title, autoFiled: false };
  }
  const leavesById = new Map(leaves.map((l) => [l.id, l]));
  let best: { id: string; title: string; score: number } | null = null;
  for (const f of deskFolios) {
    const bag = new Set<string>(tokenizeKeywords(f.title));
    for (const p of placements) {
      if (p.folioId !== f.id) continue;
      const leaf = leavesById.get(p.leafId);
      if (!leaf) continue;
      for (const tok of tokenizeKeywords(`${leaf.title} ${leaf.plainText.slice(0, 180)}`)) {
        bag.add(tok);
      }
    }
    let overlap = 0;
    for (const t of qTokens) {
      if (bag.has(t)) overlap += 1;
    }
    const score = overlap / Math.sqrt(Math.max(1, bag.size));
    if (!best || score > best.score) best = { id: f.id, title: f.title, score };
  }
  if (best && best.score > 0.04) {
    return { folioId: best.id, folioTitle: best.title, autoFiled: true };
  }
  return { folioId: deskFolios[0]!.id, folioTitle: deskFolios[0]!.title, autoFiled: false };
}

export function todayIsoDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function buildCreateDeskMutation(
  client: MobileCloudSyncClient,
  title: string
): { desk: Desk; ops: SyncOpEnvelope[] } {
  const id = `desk-${safeRandomUUID()}`;
  const now = Date.now();
  const desk: Desk = {
    id,
    title: title.trim() || '新白板',
    flowMode: 'spatial',
    parentDeskId: null,
    viewport: { x: 80, y: 40, zoom: 0.9 },
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null
  };
  const ops = client.makeFieldOps('desk', id, {
    title: desk.title,
    flowMode: desk.flowMode,
    parentDeskId: null,
    viewport: desk.viewport,
    createdAt: now,
    updatedAt: now
  });
  return { desk, ops };
}

export function buildCaptureCardMutation(
  client: MobileCloudSyncClient,
  vault: Pick<CachedVaultRecord, 'folios' | 'placements' | 'leaves'>,
  params: {
    deskId: string;
    contentMd: string;
    folioId?: string | null;
    flowRole?: FlowRole;
    attachToPlacementId?: string | null;
    sourceId?: string | null;
    sourcePage?: number | null;
    kind?: Leaf['kind'];
    widgetData?: Record<string, unknown>;
    titleOverride?: string;
  }
): {
  leaf: Leaf;
  placement: Placement;
  thread: Thread | null;
  folioTitle: string | null;
  autoFiled: boolean;
  yjsB64: string;
  ops: SyncOpEnvelope[];
} {
  const now = Date.now();
  const leafId = `leaf-${safeRandomUUID()}`;
  const placementId = `place-${safeRandomUUID()}`;
  const text = params.contentMd.trim();
  const title = params.titleOverride?.trim() || extractTitleFromMarkdown(text, '随手卡片');
  const plainText = markdownToPlainText(text);

  const targetPlacement = params.attachToPlacementId
    ? vault.placements.find((p) => p.id === params.attachToPlacementId) ?? null
    : null;

  let chosenFolioId: string | null = params.folioId ?? null;
  let chosenFolioTitle: string | null = null;
  let autoFiled = false;

  if (targetPlacement) {
    chosenFolioId = targetPlacement.folioId;
    chosenFolioTitle = vault.folios.find((f) => f.id === chosenFolioId)?.title ?? null;
  } else if (chosenFolioId) {
    chosenFolioTitle = vault.folios.find((f) => f.id === chosenFolioId)?.title ?? null;
  } else {
    const picked = pickBestFolioLocal(params.deskId, text, vault.folios, vault.placements, vault.leaves);
    chosenFolioId = picked.folioId;
    chosenFolioTitle = picked.folioTitle;
    autoFiled = picked.autoFiled;
  }

  const deskPlaces = vault.placements.filter((p) => p.deskId === params.deskId);
  const maxOrder = deskPlaces.reduce<string | null>(
    (m, p) => (m === null || p.orderKey > m ? p.orderKey : m),
    null
  );

  const role: FlowRole = params.flowRole ?? (targetPlacement ? 'aside' : 'body');
  const folioObj = chosenFolioId ? vault.folios.find((f) => f.id === chosenFolioId) : null;
  const x = targetPlacement
    ? Math.round(targetPlacement.x + targetPlacement.width + 44)
    : folioObj
      ? Math.round(folioObj.x + 28 + (deskPlaces.length % 3) * 320)
      : 80;
  const y = targetPlacement
    ? Math.round(targetPlacement.y + 12)
    : folioObj
      ? Math.round(folioObj.y + 56 + Math.floor(deskPlaces.length / 3) * 230)
      : 860 + deskPlaces.length * 40;

  const leaf: Leaf = {
    id: leafId,
    title,
    plainText,
    contentMd: text,
    tags: [],
    status: 'note',
    sourceId: params.sourceId ?? null,
    sourcePage: params.sourcePage ?? null,
    sourceAnnotationId: null,
    daybookDate: null,
    createdBy: 'user',
    kind: params.kind ?? 'note',
    widgetCode: '',
    widgetData: params.widgetData ?? {},
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null
  };

  const placement: Placement = {
    id: placementId,
    deskId: params.deskId,
    leafId,
    folioId: chosenFolioId,
    x,
    y,
    width: role === 'aside' ? 280 : 340,
    height: 200,
    isAutoHeight: true,
    isFolded: false,
    tint: role === 'aside' ? 'camellia' : 'default',
    flowRole: role,
    orderKey: generateKeyBetween(maxOrder, null),
    bridgeNote: '',
    headingShift: 0,
    zIndex: 20 + deskPlaces.length,
    deletedAtHlc: null
  };

  const thread: Thread | null = targetPlacement
    ? {
        id: `thread-${safeRandomUUID()}`,
        deskId: params.deskId,
        kind: 'reference',
        fromType: 'placement',
        fromId: placementId,
        fromSide: 'left',
        toType: 'placement',
        toId: targetPlacement.id,
        toSide: 'right',
        routeStyle: 'curve',
        label: '旁注',
        tint: 'camellia',
        controlPoints: [],
        deletedAtHlc: null
      }
    : null;

  const yjsB64 = buildBase64YjsUpdateFromMarkdown([], text);
  const ops: SyncOpEnvelope[] = [
    ...client.makeFieldOps('leaf', leafId, {
      title,
      plainText,
      contentMd: text,
      tags: [],
      status: 'note',
      sourceId: leaf.sourceId,
      sourcePage: leaf.sourcePage,
      kind: leaf.kind,
      widgetData: leaf.widgetData,
      createdAt: now,
      updatedAt: now
    }),
    client.makeYjsOp(leafId, yjsB64),
    ...client.makeFieldOps('placement', placementId, {
      deskId: placement.deskId,
      leafId: placement.leafId,
      folioId: placement.folioId,
      x: placement.x,
      y: placement.y,
      width: placement.width,
      height: placement.height,
      isAutoHeight: placement.isAutoHeight,
      isFolded: placement.isFolded,
      tint: placement.tint,
      flowRole: placement.flowRole,
      orderKey: placement.orderKey,
      bridgeNote: '',
      headingShift: 0,
      zIndex: placement.zIndex
    })
  ];

  if (thread) {
    ops.push(
      ...client.makeFieldOps('thread', thread.id, {
        deskId: thread.deskId,
        kind: thread.kind,
        fromType: thread.fromType,
        fromId: thread.fromId,
        fromSide: thread.fromSide,
        toType: thread.toType,
        toId: thread.toId,
        toSide: thread.toSide,
        routeStyle: thread.routeStyle,
        label: thread.label,
        tint: thread.tint,
        controlPoints: []
      })
    );
  }

  return { leaf, placement, thread, folioTitle: chosenFolioTitle, autoFiled, yjsB64, ops };
}

export function buildUpdateLeafMutation(
  client: MobileCloudSyncClient,
  existingLeaf: Leaf,
  existingYjs: ReadonlyArray<string>,
  contentMd: string
): { leaf: Leaf; yjsB64: string; ops: SyncOpEnvelope[] } {
  const now = Date.now();
  const title = extractTitleFromMarkdown(contentMd, existingLeaf.title);
  const plainText = markdownToPlainText(contentMd);
  const leaf: Leaf = {
    ...existingLeaf,
    title,
    plainText,
    contentMd,
    updatedAt: now
  };
  const yjsB64 = buildBase64YjsUpdateFromMarkdown(existingYjs, contentMd);
  const ops: SyncOpEnvelope[] = [
    client.makeYjsOp(leaf.id, yjsB64),
    ...client.makeFieldOps('leaf', leaf.id, {
      title,
      plainText,
      contentMd,
      updatedAt: now
    })
  ];
  return { leaf, yjsB64, ops };
}

export function buildDailyJournalLeafMutation(
  client: MobileCloudSyncClient,
  dateIso: string,
  initialContent?: string
): { leaf: Leaf; yjsB64: string; ops: SyncOpEnvelope[] } {
  const now = Date.now();
  const id = `daybook-${dateIso}`;
  const contentMd = initialContent?.trim() || `## ${dateIso} 日记\n\n`;
  const title = `${dateIso} 日记`;
  const plainText = markdownToPlainText(contentMd);
  const leaf: Leaf = {
    id,
    title,
    plainText,
    contentMd,
    tags: [],
    status: 'note',
    sourceId: null,
    sourcePage: null,
    sourceAnnotationId: null,
    daybookDate: dateIso,
    createdBy: 'user',
    kind: 'note',
    widgetCode: '',
    widgetData: {},
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null
  };
  const yjsB64 = buildBase64YjsUpdateFromMarkdown([], contentMd);
  const ops: SyncOpEnvelope[] = [
    ...client.makeFieldOps('leaf', id, {
      title,
      plainText,
      contentMd,
      tags: [],
      status: 'note',
      daybookDate: dateIso,
      kind: 'note',
      createdAt: now,
      updatedAt: now
    }),
    client.makeYjsOp(id, yjsB64)
  ];
  return { leaf, yjsB64, ops };
}

/**
 * Local-CAS-first binary attachment card mutation (photos, PDFs, audio voice notes, documents):
 * - Materializes a real `kind: 'asset'` Leaf (`widgetData.blobId = sha256`) across all sync modes
 * - For PDF attachments, also materializes a companion `source` record (`kind: 'pdf', blobId`)
 *   and links `leaf.sourceId = source.id` so Windows Desktop `ReadingHub` opens it natively.
 */
export function buildBinaryAssetCardMutation(
  client: MobileCloudSyncClient,
  vault: Pick<CachedVaultRecord, 'folios' | 'placements' | 'leaves'>,
  params: {
    deskId: string;
    blobId: string;
    filename: string;
    mime: string;
    size: number;
    caption?: string;
    durationSec?: number;
  }
): {
  leaf: Leaf;
  placement: Placement;
  source: MobileSource | null;
  folioTitle: string | null;
  autoFiled: boolean;
  yjsB64: string;
  ops: SyncOpEnvelope[];
} {
  const now = Date.now();
  const normalizedBlobId = params.blobId.trim().toLowerCase();
  const info = classifyFile(params.filename, params.mime);
  const resolvedMime = params.mime || info.mime || 'application/octet-stream';
  const stem = params.filename.replace(/\.[^.]+$/, '').trim() || params.filename || '附件';
  const captionClean = (params.caption ?? '').trim();
  const title = captionClean ? extractTitleFromMarkdown(captionClean, stem) : stem;
  const sizeLabel = formatFileSize(params.size);
  const contentMd = `## ${title}\n\n${
    captionClean ? `${captionClean}\n\n` : ''
  }> ${info.formatLabel}：${params.filename}（${sizeLabel}）`;

  const widgetData: LeafAssetData & { durationSec?: number } = {
    assetType: info.assetType,
    blobId: normalizedBlobId,
    filename: params.filename,
    mime: resolvedMime,
    size: params.size,
    ext: info.ext,
    ...(captionClean ? { caption: captionClean } : {}),
    ...(typeof params.durationSec === 'number' && params.durationSec > 0
      ? { durationSec: Math.round(params.durationSec) }
      : {}),
    formatLabel: info.formatLabel
  };

  let source: MobileSource | null = null;
  const sourceOps: SyncOpEnvelope[] = [];
  if (info.assetType === 'pdf') {
    const sourceId = `source-${safeRandomUUID()}`;
    source = {
      id: sourceId,
      kind: 'pdf',
      title: stem,
      url: null,
      blobId: normalizedBlobId,
      contentMd: '',
      contentHtml: '',
      excerpt: sizeLabel,
      pageCount: 0,
      author: '',
      siteName: params.filename,
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    sourceOps.push(
      ...client.makeFieldOps('source', sourceId, {
        kind: 'pdf',
        title: stem,
        url: null,
        blobId: normalizedBlobId,
        excerpt: sizeLabel,
        pageCount: 0,
        author: '',
        siteName: params.filename,
        createdAt: now,
        updatedAt: now
      })
    );
  }

  const built = buildCaptureCardMutation(client, vault, {
    deskId: params.deskId,
    contentMd,
    kind: 'asset',
    sourceId: source?.id ?? null,
    widgetData: widgetData as unknown as Record<string, unknown>,
    titleOverride: title
  });

  return {
    leaf: built.leaf,
    placement: built.placement,
    source,
    folioTitle: built.folioTitle,
    autoFiled: built.autoFiled,
    yjsB64: built.yjsB64,
    ops: [...sourceOps, ...built.ops]
  };
}

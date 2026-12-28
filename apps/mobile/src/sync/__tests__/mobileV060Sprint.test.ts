import { afterEach, describe, expect, it } from 'vitest';
import {
  embedBibMetaInHtml,
  extractSourceBibMeta,
  extractSubDeskTargetId,
  parseBibTeX
} from '@cure/core';
import type { SequencedOp } from '@cure/sync-protocol';
import { renderMobileMarkdownHtml } from '../../components/MarkdownBody';
import { resolveEffectiveAudioDuration } from '../../components/MobileAudioPlayer';
import { htmlToMarkdown, markdownToHtml } from '../../editor/markdownCodec';
import { detectInlineEditorTrigger } from '../../editor/MobileInlineAutocomplete';
import { useMobileStore } from '../../store/mobileStore';
import {
  createEmptyCachedVault,
  encodeFieldPayload,
  materializeSyncOps
} from '../cloudSyncEngine';
import {
  clearAllMobileRevisions,
  clearAllOfflineBlobs,
  offlineVaultCache,
  saveOfflineBlobVerified
} from '../offlineVaultCache';
import { buildMobileDeskManuscriptMarkdown } from '../../utils/mobileShare';
import { safeSha256Hex } from '../../utils/ids';

const SAMPLE_BIB = `
@inproceedings{vaswani2017_v2,
  title = {Attention Is All You Need},
  author = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki and Uszkoreit, Jakob},
  booktitle = {Advances in Neural Information Processing Systems},
  year = {2017},
  volume = {30},
  pages = {5998--6008},
  doi = {10.5555/3295222.3295349}
}
`;

describe('Cure Mobile v0.6.0: Citations/Source Losslessness, Session Revisions, Voice Duration, Safe Cache Prune, Sub-Desks & Full Search', () => {
  afterEach(async () => {
    await Promise.all([
      clearAllOfflineBlobs(),
      clearAllMobileRevisions(),
      offlineVaultCache.saveCloudOutbox([]),
      offlineVaultCache.saveWebDavOutbox([]),
      offlineVaultCache.saveS3Outbox([])
    ]);
  });

  it('round-trips [@citekey, p. N] without Turndown escaping, triggers 3-stage @ autocomplete in Chinese prose, and compiles 参考文献 on export', () => {
    // 1. Lossless Markdown <-> TipTap HTML round-trip for underscores, multi-cites, and page locators
    const rawMd = [
      '## 文献评述',
      '',
      '在自注意力架构中[@vaswani2017_v2, p. 42; @he2016resnet, pp. 3-5]，并行计算替代了循环层。'
    ].join('\n');

    const html = markdownToHtml(rawMd);
    const restored = htmlToMarkdown(html);
    expect(restored).toContain('[@vaswani2017_v2, p. 42; @he2016resnet, pp. 3-5]');
    expect(restored).not.toContain('\\[@');
    expect(restored).not.toContain('\\_');

    // 2. 3-stage @ autocomplete trigger (Chinese prose without leading space, bracketed [@, multi-cite, and email immunity)
    expect(detectInlineEditorTrigger('如文献@vasw', 8)).toEqual({
      kind: 'citation',
      inCluster: false,
      hasLeadingBracket: false,
      query: 'vasw',
      from: 3,
      to: 8
    });
    expect(detectInlineEditorTrigger('如文献[@vasw', 9)).toEqual({
      kind: 'citation',
      inCluster: false,
      hasLeadingBracket: true,
      query: 'vasw',
      from: 3,
      to: 9
    });
    expect(detectInlineEditorTrigger('如文献[@vaswani2017_v2; @he', 24)).toEqual({
      kind: 'citation',
      inCluster: true,
      hasLeadingBracket: false,
      query: 'he',
      from: 21,
      to: 24
    });
    expect(detectInlineEditorTrigger('联系邮箱 author@university.edu', 26)).toBeNull();

    // 3. Interactive citation chip rendering in MarkdownBody
    const cardHtml = renderMobileMarkdownHtml('参见结论 [@vaswani2017_v2, p. 42]。');
    expect(cardHtml).toContain('class="cure-citation-chip"');
    expect(cardHtml).toContain('data-citekey="vaswani2017_v2"');
    expect(cardHtml).toContain('data-cite-page="42"');

    // 4. Whole-desk `.md` export compiles GB/T 7714 & APA 7 `参考文献` from synced Source.contentHtml
    const parsedEntries = parseBibTeX(SAMPLE_BIB);
    expect(parsedEntries).toHaveLength(1);
    const bibMeta = parsedEntries[0]!;

    useMobileStore.getState().enterDemoMode();
    const desk = useMobileStore.getState().desks[0]!;
    const firstLeaf = useMobileStore.getState().leaves[0]!;
    const syncedSource = {
      id: 'src-vaswani-2017',
      kind: 'pdf' as const,
      title: bibMeta.title,
      url: null,
      blobId: null,
      contentMd: '',
      contentHtml: embedBibMetaInHtml('', bibMeta),
      excerpt: 'Transformer architecture paper',
      pageCount: 11,
      author: bibMeta.authorText,
      siteName: 'NeurIPS',
      createdAt: 1000,
      updatedAt: 1000,
      deletedAtHlc: null
    };

    const gbtMd = buildMobileDeskManuscriptMarkdown({
      desk,
      folios: useMobileStore.getState().folios,
      placements: useMobileStore.getState().placements,
      threads: [],
      leaves: [
        {
          ...firstLeaf,
          contentMd: '## 模型结构\n\n缩放点积注意力机制显著降低了序列路径长度 [@vaswani2017_v2, p. 4]。'
        },
        ...useMobileStore.getState().leaves.slice(1)
      ],
      sources: [syncedSource],
      citationStyle: 'gbt7714'
    });
    expect(gbtMd).toContain('[1, p. 4]');
    expect(gbtMd).toContain('## 参考文献');
    expect(gbtMd).toContain('Attention Is All You Need');
    expect(gbtMd).toContain('10.5555/3295222.3295349');
  });

  it('preserves Source.contentHtml (BibTeX metadata) and Source.contentMd (offline WebClip/doc body) in materializeSyncOps', () => {
    const bibMeta = parseBibTeX(SAMPLE_BIB)[0]!;
    const embeddedHtml = embedBibMetaInHtml('<article><p>离线剪藏正文段落</p></article>', bibMeta);
    const fullWebClipMd = '# 田野深度访谈全文\n\n这里是完整的三千字离线阅读正文，而非仅 180 字摘要。';

    const ops: SequencedOp[] = [
      {
        seq: 1,
        serverTime: 2000,
        deviceId: 'win-1',
        clientOpId: 'src-op-1',
        hlc: '2026-12-28T13:00:01.000Z-0001-win',
        entityType: 'source',
        entityId: 'src-bib-web-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('kind', 'web')
      },
      {
        seq: 2,
        serverTime: 2000,
        deviceId: 'win-1',
        clientOpId: 'src-op-2',
        hlc: '2026-12-28T13:00:01.000Z-0002-win',
        entityType: 'source',
        entityId: 'src-bib-web-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('title', bibMeta.title)
      },
      {
        seq: 3,
        serverTime: 2000,
        deviceId: 'win-1',
        clientOpId: 'src-op-3',
        hlc: '2026-12-28T13:00:01.000Z-0003-win',
        entityType: 'source',
        entityId: 'src-bib-web-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('contentHtml', embeddedHtml)
      },
      {
        seq: 4,
        serverTime: 2000,
        deviceId: 'win-1',
        clientOpId: 'src-op-4',
        hlc: '2026-12-28T13:00:01.000Z-0004-win',
        entityType: 'source',
        entityId: 'src-bib-web-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('contentMd', fullWebClipMd)
      }
    ];

    const vault = materializeSyncOps(createEmptyCachedVault('cloud|v1|u1'), ops);
    expect(vault.sources).toHaveLength(1);
    const matSrc = vault.sources[0]!;
    expect(matSrc.contentMd).toBe(fullWebClipMd);
    expect(matSrc.contentHtml).toContain('<!--cure-bib:');
    const extracted = extractSourceBibMeta(matSrc);
    expect(extracted.citekey).toBe('vaswani2017_v2');
    expect(extracted.doi).toBe('10.5555/3295222.3295349');
  });

  it('skips 900ms keystroke revision floods when recordRevision: false and persists voice-memo durationSec fallback', async () => {
    useMobileStore.getState().enterDemoMode();
    const leaf = useMobileStore.getState().leaves[0]!;

    // Simulate 10 rapid 900ms typing auto-saves with `recordRevision: false`
    for (let i = 1; i <= 10; i++) {
      await useMobileStore
        .getState()
        .updateLeaf(leaf.id, `## 正在输入草稿\n\n第 ${i} 句中间态输入`, { recordRevision: false });
    }
    const midRevs = await offlineVaultCache.listRevisions(leaf.id);
    expect(midRevs).toHaveLength(0);

    // Final session close commits checkpoint with `recordRevision: true`
    await useMobileStore
      .getState()
      .updateLeaf(leaf.id, '## 定稿标题\n\n完成整段输入后的最终文本', { recordRevision: true });
    const finalRevs = await offlineVaultCache.listRevisions(leaf.id);
    expect(finalRevs).toHaveLength(2);

    // Voice memo durationSec persistence & WebM Infinity duration fallback
    const fakeOpus = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]);
    const ok = await useMobileStore.getState().uploadBinaryCard({
      bytes: fakeOpus,
      filename: '语音速记-130500.webm',
      mime: 'audio/webm',
      caption: '访谈录音要点',
      durationSec: 47
    });
    expect(ok).toBe(true);
    const voiceLeaf = useMobileStore
      .getState()
      .leaves.find((l) => l.widgetData?.filename === '语音速记-130500.webm');
    expect(voiceLeaf?.widgetData?.durationSec).toBe(47);
    expect(resolveEffectiveAudioDuration(Number.POSITIVE_INFINITY, 47, 12)).toBe(47);
    expect(resolveEffectiveAudioDuration(63.4, 47, 12)).toBe(63);
  });

  it('prunes orphaned/synced cached blobs safely while strictly protecting un-uploaded local blobs', async () => {
    const targetKey = 's3|https://s3.example.com|vault|ak';
    const unuploadedBytes = new Uint8Array(Buffer.from('local-unuploaded-voice-memo'));
    const referencedPdfBytes = new Uint8Array(Buffer.from('synced-active-paper-pdf'));
    const orphanImgBytes = new Uint8Array(Buffer.from('synced-old-deleted-card-image'));

    const shaUnuploaded = await safeSha256Hex(unuploadedBytes);
    const shaReferenced = await safeSha256Hex(referencedPdfBytes);
    const shaOrphan = await safeSha256Hex(orphanImgBytes);

    await saveOfflineBlobVerified({
      blobId: shaUnuploaded,
      bytes: unuploadedBytes,
      mime: 'audio/webm',
      filename: 'local.webm'
    });
    await saveOfflineBlobVerified({
      blobId: shaReferenced,
      bytes: referencedPdfBytes,
      mime: 'application/pdf',
      filename: 'paper.pdf',
      uploadedTargetKey: targetKey
    });
    await saveOfflineBlobVerified({
      blobId: shaOrphan,
      bytes: orphanImgBytes,
      mime: 'image/png',
      filename: 'old.png',
      uploadedTargetKey: targetKey
    });

    const referencedIds = new Set([shaUnuploaded, shaReferenced]);
    const statsBefore = await offlineVaultCache.getDetailedBlobStats({
      referencedBlobIds: referencedIds,
      activeTargetKey: targetKey
    });
    expect(statsBefore.totalCount).toBe(3);
    expect(statsBefore.protectedUnuploadedCount).toBe(1);
    expect(statsBefore.evictableOrphanCount).toBe(1);
    expect(statsBefore.evictableSyncedCount).toBe(2);

    // 1. Orphans-only prune removes ONLY shaOrphan
    const orphanPrune = await offlineVaultCache.pruneBlobs({
      referencedBlobIds: referencedIds,
      activeTargetKey: targetKey,
      mode: 'orphans-only'
    });
    expect(orphanPrune.evictedCount).toBe(1);
    expect(orphanPrune.protectedUnuploadedCount).toBe(1);
    expect(await offlineVaultCache.hasBlob(shaOrphan)).toBe(false);
    expect(await offlineVaultCache.hasBlob(shaReferenced)).toBe(true);
    expect(await offlineVaultCache.hasBlob(shaUnuploaded)).toBe(true);

    // 2. All-synced prune frees shaReferenced AND STILL strictly protects un-uploaded shaUnuploaded!
    const syncedPrune = await offlineVaultCache.pruneBlobs({
      referencedBlobIds: referencedIds,
      activeTargetKey: targetKey,
      mode: 'all-synced'
    });
    expect(syncedPrune.evictedCount).toBe(1);
    expect(syncedPrune.protectedUnuploadedCount).toBe(1);
    expect(await offlineVaultCache.hasBlob(shaReferenced)).toBe(false);
    expect(await offlineVaultCache.hasBlob(shaUnuploaded)).toBe(true);
  });

  it('supports sub-board portal creation, desk rename/delete, cross-board card move with 1-tap undo, and full sources/annotations search', async () => {
    useMobileStore.getState().enterDemoMode();
    const rootDesk = useMobileStore.getState().desks[0]!;
    const cardPlacement = useMobileStore.getState().placements[0]!;

    // 1. Create Sub-Board Portal on rootDesk
    const childDeskId = await useMobileStore
      .getState()
      .createSubDeskPortal('田野访谈子白板', '第一轮半结构化访谈');
    expect(childDeskId).toBeTruthy();
    const childDesk = useMobileStore.getState().desks.find((d) => d.id === childDeskId);
    expect(childDesk?.parentDeskId).toBe(rootDesk.id);
    const portalLeaf = useMobileStore
      .getState()
      .leaves.find((l) => extractSubDeskTargetId(l) === childDeskId);
    expect(portalLeaf).toBeDefined();

    // 2. Rename child desk -> updates both desk and portal card title
    await useMobileStore.getState().renameDesk(childDeskId!, '深度访谈归档白板');
    expect(
      useMobileStore.getState().desks.find((d) => d.id === childDeskId)?.title
    ).toBe('深度访谈归档白板');
    expect(
      useMobileStore.getState().leaves.find((l) => l.id === portalLeaf!.id)?.title
    ).toBe('深度访谈归档白板');

    // 3. Move a card from rootDesk to childDesk, then trigger 1-tap Undo!
    await useMobileStore.getState().movePlacementToDesk(cardPlacement.id, childDeskId!);
    expect(
      useMobileStore.getState().placements.find((p) => p.id === cardPlacement.id)?.deskId
    ).toBe(childDeskId);
    const moveUndo = useMobileStore.getState().banner?.onUndo;
    expect(typeof moveUndo).toBe('function');
    await moveUndo?.();
    expect(
      useMobileStore.getState().placements.find((p) => p.id === cardPlacement.id)?.deskId
    ).toBe(rootDesk.id);

    // 4. Delete placement -> 1-tap Undo restores placement
    await useMobileStore.getState().deletePlacement(cardPlacement.id);
    expect(
      useMobileStore.getState().placements.some((p) => p.id === cardPlacement.id)
    ).toBe(false);
    await useMobileStore.getState().banner?.onUndo?.();
    expect(
      useMobileStore.getState().placements.some((p) => p.id === cardPlacement.id)
    ).toBe(true);

    // 5. Delete child desk -> 1-tap Undo restores child desk & portal placement
    await useMobileStore.getState().deleteDesk(childDeskId!);
    expect(useMobileStore.getState().desks.some((d) => d.id === childDeskId)).toBe(false);
    await useMobileStore.getState().banner?.onUndo?.();
    expect(useMobileStore.getState().desks.some((d) => d.id === childDeskId)).toBe(true);

    // 6. Full-corpus searchVault across leaves + sources (@citekey/DOI) + PDF annotations
    const bibMeta = parseBibTeX(SAMPLE_BIB)[0]!;
    useMobileStore.setState({
      sources: [
        {
          id: 'src-search-1',
          kind: 'pdf',
          title: bibMeta.title,
          url: null,
          blobId: null,
          contentMd: 'Transformer multi-head self-attention full corpus',
          contentHtml: embedBibMetaInHtml('', bibMeta),
          excerpt: 'Neural sequence transduction',
          pageCount: 11,
          author: bibMeta.authorText,
          siteName: 'NeurIPS',
          createdAt: 1000,
          updatedAt: 1000,
          deletedAtHlc: null
        }
      ],
      annotations: [
        {
          id: 'ann-search-1',
          sourceId: 'src-search-1',
          kind: 'pdf_text',
          page: 9,
          rotation: 0,
          rects: [{ x: 0.1, y: 0.2, width: 0.4, height: 0.04 }],
          quote: 'Scaled Dot-Product Attention prevents gradient vanishing',
          note: '关键收敛条件批注',
          color: 'amber',
          anchorPrefix: '',
          anchorSuffix: '',
          sortKey: '000009:02000:01000',
          leafId: null,
          createdAt: 1000,
          updatedAt: 1000,
          deletedAtHlc: null
        }
      ]
    });

    const citeHits = await useMobileStore.getState().searchVault('vaswani2017_v2');
    expect(citeHits.some((h) => h.kind === 'source' && h.sourceId === 'src-search-1')).toBe(true);

    const annHits = await useMobileStore.getState().searchVault('关键收敛条件批注');
    expect(
      annHits.some((h) => h.kind === 'annotation' && h.sourceId === 'src-search-1' && h.page === 9)
    ).toBe(true);
  });
});

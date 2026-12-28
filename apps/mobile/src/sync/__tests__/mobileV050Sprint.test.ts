import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { diffRevisionLines, expandMarkdownTransclusions } from '@cure/core';
import { base64ToBytes, bytesToBase64, type SequencedOp } from '@cure/sync-protocol';
import { renderMobileMarkdownHtml } from '../../components/MarkdownBody';
import { clampMobilePdfDpr, clampPdfPinchZoom } from '../../components/MobilePdfViewer';
import { htmlToMarkdown, markdownToHtml, sanitizeMobileImageSrc } from '../../editor/markdownCodec';
import { detectInlineEditorTrigger } from '../../editor/MobileInlineAutocomplete';
import { isLiveEditor } from '../../editor/RichMobileEditor';
import { useMobileStore } from '../../store/mobileStore';
import {
  MobileCloudSyncClient,
  buildBase64YjsUpdateFromMarkdown,
  collectVaultReferencedBlobs,
  createEmptyCachedVault,
  encodeFieldPayload,
  materializeSyncOps,
  reconcileBase64YjsToMarkdown
} from '../cloudSyncEngine';
import { buildCaptureCardMutation, buildCreateDeskMutation } from '../mobileMutations';
import {
  clearAllMobileRevisions,
  clearAllOfflineBlobs,
  offlineVaultCache
} from '../offlineVaultCache';
import {
  flushPendingMobileEditorDraft,
  registerPendingEditorFlush
} from '../../utils/editorLifecycleFlush';
import { shouldRunResumedSync } from '../../utils/mobileLifecycleSync';
import { dispatchIncomingNativeIntent } from '../../utils/nativeIntents';
import { popTopMobileOverlay, type BackButtonClosableState } from '../../utils/useAndroidBackButton';
import { safeSha256Hex } from '../../utils/ids';

const SAMPLE_SHA256 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';
const FIGURE_SHA256 = 'f0e1d2c3b4a5968778695a4b3c2d1e0f99887766554433221100ffeeddccbbaa';

describe('Cure Mobile v0.5.0: Lossless Academic Yjs/Editor, Revisions, PDF Annotations & Share', () => {
  afterEach(async () => {
    await Promise.all([
      clearAllOfflineBlobs(),
      clearAllMobileRevisions(),
      offlineVaultCache.saveCloudOutbox([]),
      offlineVaultCache.saveWebDavOutbox([]),
      offlineVaultCache.saveS3Outbox([])
    ]);
  });

  it('round-trips Desktop ProseMirror Yjs XML nodes (tables, cure-blob images, KaTeX math, callouts, transclusions) without formatting loss', () => {
    // 1. Simulate a Y.Doc authored on Windows Desktop using TipTap ProseMirror XmlFragment('content')
    const desktopDoc = new Y.Doc();
    desktopDoc.transact(() => {
      const frag = desktopDoc.getXmlFragment('content');

      const h2 = new Y.XmlElement('heading');
      h2.setAttribute('level', 2 as unknown as string);
      h2.insert(0, [new Y.XmlText('实验样本与统计模型')]);

      const pMath = new Y.XmlElement('paragraph');
      const tBefore = new Y.XmlText('能量守恒写作 ');
      const inMath = new Y.XmlElement('inlineMath');
      inMath.setAttribute('latex', 'E = mc^2');
      const tAfter = new Y.XmlText('，详见 [[田野笔记#样本分布]] #实证/统计');
      pMath.insert(0, [tBefore, inMath, tAfter]);

      const blkMath = new Y.XmlElement('blockMath');
      blkMath.setAttribute('latex', '\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}');

      const img = new Y.XmlElement('image');
      img.setAttribute('src', `cure-blob://vault/${SAMPLE_SHA256}`);
      img.setAttribute('alt', '回归残差图');
      img.setAttribute('title', '图 1');

      const callout = new Y.XmlElement('callout');
      callout.setAttribute('calloutType', 'WARNING');
      callout.setAttribute('title', '样本边界条件');
      const calloutP = new Y.XmlElement('paragraph');
      calloutP.insert(0, [new Y.XmlText('小样本下需采用 Bootstrap 置信区间。')]);
      callout.insert(0, [calloutP]);

      const table = new Y.XmlElement('table');
      const trHead = new Y.XmlElement('tableRow');
      const th1 = new Y.XmlElement('tableHeader');
      th1.setAttribute('align', 'left');
      th1.insert(0, [new Y.XmlText('指标')]);
      const th2 = new Y.XmlElement('tableHeader');
      th2.setAttribute('align', 'right');
      th2.insert(0, [new Y.XmlText('系数')]);
      trHead.insert(0, [th1, th2]);

      const trBody = new Y.XmlElement('tableRow');
      const td1 = new Y.XmlElement('tableCell');
      td1.setAttribute('align', 'left');
      td1.insert(0, [new Y.XmlText('R^2 \\| 调整值')]);
      const td2 = new Y.XmlElement('tableCell');
      td2.setAttribute('align', 'right');
      td2.insert(0, [new Y.XmlText('0.942')]);
      trBody.insert(0, [td1, td2]);
      table.insert(0, [trHead, trBody]);

      const transEl = new Y.XmlElement('transclusion');
      transEl.setAttribute('raw', '基础理论#核心假设');

      frag.insert(0, [h2, pMath, blkMath, img, callout, table, transEl]);
    });

    const desktopUpdateB64 = bytesToBase64(Y.encodeStateAsUpdate(desktopDoc));
    desktopDoc.destroy();

    // 2. Mobile reconciles Desktop Yjs update into lossless Markdown
    const md = reconcileBase64YjsToMarkdown([desktopUpdateB64]);
    expect(md).not.toBeNull();
    expect(md).toContain('## 实验样本与统计模型');
    expect(md).toContain('$E = mc^2$');
    expect(md).toContain('$$\n\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n$$');
    expect(md).toContain(`![回归残差图](cure-blob://vault/${SAMPLE_SHA256} "图 1")`);
    expect(md).toContain('> [!WARNING] 样本边界条件\n> 小样本下需采用 Bootstrap 置信区间。');
    expect(md).toContain('| 指标 | 系数 |\n| :--- | ---: |');
    expect(md).toContain('![[基础理论#核心假设]]');

    // 3. Mobile edits prose and builds a Yjs delta back -> verify Desktop ProseMirror XML nodes stay structured!
    const editedMd = `${md}\n\n补充手机端审阅结论。`;
    const mobileDeltaB64 = buildBase64YjsUpdateFromMarkdown([desktopUpdateB64], editedMd);

    const verifyDoc = new Y.Doc();
    Y.applyUpdate(verifyDoc, base64ToBytes(desktopUpdateB64));
    Y.applyUpdate(verifyDoc, base64ToBytes(mobileDeltaB64));
    const nodeNames: string[] = [];
    const collectXmlNames = (items: unknown[]) => {
      for (const n of items) {
        if (n instanceof Y.XmlElement) {
          nodeNames.push(n.nodeName);
          collectXmlNames(n.toArray());
        }
      }
    };
    collectXmlNames(verifyDoc.getXmlFragment('content').toArray());
    expect(nodeNames).toContain('heading');
    expect(nodeNames).toContain('blockMath');
    expect(nodeNames).toContain('image');
    expect(nodeNames).toContain('callout');
    expect(nodeNames).toContain('table');
    expect(nodeNames).toContain('transclusion');
    verifyDoc.destroy();

    const roundTrippedMd = reconcileBase64YjsToMarkdown([desktopUpdateB64, mobileDeltaB64]);
    expect(roundTrippedMd).toContain(`![回归残差图](cure-blob://vault/${SAMPLE_SHA256} "图 1")`);
    expect(roundTrippedMd).toContain('$E = mc^2$');
    expect(roundTrippedMd).toContain('> [!WARNING] 样本边界条件');
    expect(roundTrippedMd).toContain('| 指标 | 系数 |');
    expect(roundTrippedMd).toContain('补充手机端审阅结论。');
  });

  it('round-trips academic Markdown <-> TipTap HTML (tables, math, callouts, images, transclusions) and blocks unsafe image schemes', () => {
    const complexMd = [
      '## 计量结果汇总',
      '',
      '行内公式 $\\alpha + \\beta_1 X_i$ 与价格文本 $12.50 USD 互不干扰，关联 [[方法论#稳健性检验]] #计量/回归。',
      '',
      '$$',
      '\\hat{y} = \\sum_{i=1}^{n} w_i x_i',
      '$$',
      '',
      `![模型架构](cure-blob://vault/${SAMPLE_SHA256})`,
      '',
      '> [!CAUTION] 多重共线性提示',
      '> 当 VIF > 10 时应检查变量正交化。',
      '',
      '| 变量 | 对齐居中 | 显著性 |',
      '| :--- | :---: | ---: |',
      '| `x_1 | raw` | 核心解释 | *** |',
      '',
      '![[附录表#稳健性对照组]]'
    ].join('\n');

    const html = markdownToHtml(complexMd);
    expect(html).toContain('data-cure-math="inline"');
    expect(html).toContain('data-cure-math="block"');
    expect(html).toContain(`data-markdown-src="cure-blob://vault/${SAMPLE_SHA256}"`);
    expect(html).toContain('data-callout="CAUTION"');
    expect(html).toContain('data-cure-transclusion="附录表#稳健性对照组"');
    expect(html).toContain('$12.50 USD');

    const restored = htmlToMarkdown(html);
    expect(restored).toContain('$\\alpha + \\beta_1 X_i$');
    expect(restored).toContain('$12.50 USD');
    expect(restored).toContain('[[方法论#稳健性检验]]');
    expect(restored).toContain('#计量/回归');
    expect(restored).toContain('$$\n\\hat{y} = \\sum_{i=1}^{n} w_i x_i\n$$');
    expect(restored).toContain(`![模型架构](cure-blob://vault/${SAMPLE_SHA256})`);
    expect(restored).toContain('> [!CAUTION] 多重共线性提示');
    expect(restored).toContain('| :--- | :---: | ---: |');
    expect(restored).toContain('![[附录表#稳健性对照组]]');

    // Adversarial XSS scheme must be stripped cleanly
    expect(sanitizeMobileImageSrc('javascript:alert(1)')).toBeNull();
    expect(markdownToHtml('![xss](javascript:alert(1))')).not.toContain('javascript:');
  });

  it('detects [[, ![[, and #父/子 inline triggers accurately while ignoring ATX # headings and expands live transclusions', () => {
    expect(detectInlineEditorTrigger('参考 [[田野', 9)).toEqual({
      kind: 'wikilink',
      embed: false,
      query: '田野',
      from: 5,
      to: 9
    });
    expect(detectInlineEditorTrigger('![[核心文献#方法', 11)).toEqual({
      kind: 'wikilink',
      embed: true,
      query: '核心文献#方法',
      from: 1,
      to: 11
    });
    expect(detectInlineEditorTrigger('归类于 #社会学/田野', 12)).toEqual({
      kind: 'tag',
      query: '社会学/田野',
      from: 5,
      to: 12
    });
    // Bare `#` at column 0 (before typing heading space `# `) must NOT pop tag autocomplete
    expect(detectInlineEditorTrigger('#', 1)).toBeNull();
    expect(detectInlineEditorTrigger('# 章节标题', 6)).toBeNull();
    expect(detectInlineEditorTrigger('已完成 [[闭合双链]] 后续文本', 18)).toBeNull();

    // Live transclusion expansion inside mobile card renderer (including cycle safety)
    const client = new MobileCloudSyncClient('mob-trans');
    const desk = buildCreateDeskMutation(client, '总白板').desk;
    const srcLeaf = buildCaptureCardMutation(
      client,
      { folios: [], placements: [], leaves: [] },
      {
        deskId: desk.id,
        contentMd: '# 文献综述\n\n## 核心机制\n\n注意力权重满足归一化约束。\n\n## 局限性\n\n长序列开销较高。'
      }
    ).leaf;
    const expanded = expandMarkdownTransclusions('前置导言\n\n![[文献综述#核心机制]]', [srcLeaf]);
    expect(expanded).toContain('注意力权重满足归一化约束。');
    expect(expanded).not.toContain('长序列开销较高。');
    const rendered = renderMobileMarkdownHtml(expanded);
    expect(rendered).toContain('注意力权重满足归一化约束。');
  });

  it('deduplicates & bounds 30 per-card revisions, records sync-conflict backups before remote overwrite, and pops history on Android Back', async () => {
    const first = await offlineVaultCache.recordRevision({
      leafId: 'leaf-rev-1',
      title: '初稿',
      contentMd: '## 初稿\n\n第一版田野记录。',
      source: 'edit',
      createdAt: 1001
    });
    expect(first.recorded).toBe(true);

    // Identical content SHA-256 is deduplicated
    const dup = await offlineVaultCache.recordRevision({
      leafId: 'leaf-rev-1',
      title: '初稿',
      contentMd: '## 初稿\r\n\r\n第一版田野记录。',
      source: 'edit',
      createdAt: 1001
    });
    expect(dup.recorded).toBe(false);
    expect(dup.count).toBe(1);

    // Bounded to maxRevisions (test cap = 5 -> evicts oldest)
    for (let i = 2; i <= 7; i++) {
      await offlineVaultCache.recordRevision({
        leafId: 'leaf-rev-1',
        title: `版本 ${i}`,
        contentMd: `## 版本 ${i}\n\n内容第 ${i} 次修订。`,
        source: 'edit',
        createdAt: 1000 + i,
        maxRevisions: 5
      });
    }
    const capped = await offlineVaultCache.listRevisions('leaf-rev-1', 'desc');
    expect(capped).toHaveLength(5);
    expect(capped[0]?.title).toBe('版本 7');

    // Sync conflict detection: local has diverged prose when remote inbound op overwrites leaf
    const baseVault = createEmptyCachedVault('https://sync.example.com|v1|u1');
    baseVault.leaves.push({
      id: 'leaf-conflict-1',
      title: '手机离线笔记',
      plainText: '手机端尚未推送的独家段落',
      contentMd: '## 手机离线笔记\n\n手机端尚未推送的独家段落',
      tags: [],
      status: 'note',
      sourceId: null,
      sourcePage: null,
      sourceAnnotationId: null,
      daybookDate: null,
      createdBy: 'user',
      kind: 'note',
      widgetCode: '',
      widgetData: {},
      createdAt: 100,
      updatedAt: 100,
      deletedAtHlc: null
    });

    const remoteYjs = buildBase64YjsUpdateFromMarkdown([], '## 桌面改写标题\n\n桌面端覆盖后的新正文');
    const inboundOps: SequencedOp[] = [
      {
        seq: 1,
        serverTime: 200,
        deviceId: 'desktop-win',
        clientOpId: 'op-remote-yjs-1',
        hlc: '2026-12-28T12:00:00.000Z-0001-desktop',
        entityType: 'leaf',
        entityId: 'leaf-conflict-1',
        kind: 'yjs_update',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: remoteYjs
      }
    ];

    const merged = materializeSyncOps(baseVault, inboundOps);
    expect(merged.leaves[0]?.contentMd).toContain('桌面端覆盖后的新正文');

    // Wait microtask tick for async `recordRevision` inside materializeSyncOps
    await new Promise((r) => setTimeout(r, 25));
    const conflictRevs = await offlineVaultCache.listRevisions('leaf-conflict-1', 'desc');
    expect(conflictRevs).toHaveLength(1);
    expect(conflictRevs[0]?.source).toBe('sync-conflict');
    expect(conflictRevs[0]?.contentMd).toContain('手机端尚未推送的独家段落');

    const diff = diffRevisionLines(merged.leaves[0]!.contentMd, conflictRevs[0]!.contentMd);
    expect(diff.some((d) => d.type === 'add' && d.text.includes('手机端尚未推送的独家段落'))).toBe(true);

    // Store `updateLeaf` records edit history automatically
    useMobileStore.getState().enterDemoMode();
    const demoLeaf = useMobileStore.getState().leaves[0]!;
    await useMobileStore.getState().updateLeaf(demoLeaf.id, '## 修改后标题\n\n全新正文段落');
    const editRevs = await offlineVaultCache.listRevisions(demoLeaf.id, 'desc');
    expect(editRevs.length).toBeGreaterThanOrEqual(2);

    // Android hardware Back button pops `historyLeafId` before `editingLeafId`
    let closedHistory = false;
    const mockBackState = {
      lightboxImage: null,
      setLightboxImage: () => {},
      captureOpen: false,
      closeCapture: () => {},
      historyLeafId: demoLeaf.id,
      setHistoryLeafId: (v: string | null) => {
        if (v === null) closedHistory = true;
      },
      editingLeafId: demoLeaf.id,
      setEditingLeafId: () => {},
      readingLeafId: null,
      setReadingLeafId: () => {},
      syncSettingsOpen: false,
      setSyncSettingsOpen: () => {},
      journalOpen: false,
      setJournalOpen: () => {},
      searchOpen: false,
      setSearchOpen: () => {},
      refilePlacementId: null,
      setRefilePlacementId: () => {},
      asideDrawerPlacementId: null,
      setAsideDrawerPlacementId: () => {},
      walletOpen: false,
      setWalletOpen: () => {},
      viewDepth: 'stream',
      setViewDepth: () => {}
    } satisfies BackButtonClosableState;
    expect(popTopMobileOverlay(mockBackState)).toBe(true);
    expect(closedHistory).toBe(true);
  });

  it('materializes synced PDF annotations & figure-crop blobs with zero stagedFields leak and scales high-DPR pinch zoom cleanly', () => {
    const base = createEmptyCachedVault('s3|https://s3.example.com|vault|ak');
    const ops: SequencedOp[] = [
      {
        seq: 1,
        serverTime: 1000,
        deviceId: 'win-1',
        clientOpId: 'ann-1',
        hlc: '2026-12-28T10:00:01.000Z-0001-win',
        entityType: 'annotation',
        entityId: 'ann-fig-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('sourceId', 'src-pdf-1')
      },
      {
        seq: 2,
        serverTime: 1000,
        deviceId: 'win-1',
        clientOpId: 'ann-2',
        hlc: '2026-12-28T10:00:01.000Z-0002-win',
        entityType: 'annotation',
        entityId: 'ann-fig-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('kind', 'pdf_area')
      },
      {
        seq: 3,
        serverTime: 1000,
        deviceId: 'win-1',
        clientOpId: 'ann-3',
        hlc: '2026-12-28T10:00:01.000Z-0003-win',
        entityType: 'annotation',
        entityId: 'ann-fig-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('page', 7)
      },
      {
        seq: 4,
        serverTime: 1000,
        deviceId: 'win-1',
        clientOpId: 'ann-4',
        hlc: '2026-12-28T10:00:01.000Z-0004-win',
        entityType: 'annotation',
        entityId: 'ann-fig-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('quote', `![框选图表](cure-blob://vault/${FIGURE_SHA256})`)
      },
      {
        seq: 5,
        serverTime: 1001,
        deviceId: 'win-1',
        clientOpId: 'ink-1',
        hlc: '2026-12-28T10:00:02.000Z-0001-win',
        entityType: 'ink_stroke',
        entityId: 'stroke-desktop-1',
        kind: 'field',
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: encodeFieldPayload('color', '#b93a2c')
      }
    ];

    const vault = materializeSyncOps(base, ops, { isLocalOutbox: true });
    expect(vault.annotations).toHaveLength(1);
    expect(vault.annotations?.[0]?.kind).toBe('pdf_area');
    expect(vault.annotations?.[0]?.page).toBe(7);
    // Zero memory leak in `stagedFields` even after `annotation` + `ink_stroke` ops!
    expect(Object.keys(vault.stagedFields ?? {})).toHaveLength(0);

    const referencedBlobs = collectVaultReferencedBlobs(vault);
    expect(referencedBlobs.has(FIGURE_SHA256)).toBe(true);
    expect(referencedBlobs.get(FIGURE_SHA256)?.mime).toBe('image/png');

    // Pinch-zoom & high-DPR bounds
    expect(clampMobilePdfDpr(2.75, 1)).toBe(2);
    expect(clampMobilePdfDpr(2.75, 2.2)).toBe(3);
    expect(clampPdfPinchZoom(0.3)).toBe(0.75);
    expect(clampPdfPinchZoom(4.5)).toBe(3);
  });

  it('forwards payload.caption on shared Android files, flushes pending editor drafts on background, and throttles resume syncs', async () => {
    const uploaded: Array<{ filename: string; caption?: string; sha: string }> = [];
    const fileBytes = new Uint8Array(Buffer.from('shared-pdf-binary'));
    const consumed = new Set<string>();

    const res = await dispatchIncomingNativeIntent(
      {
        intentId: 'intent-cap-v050',
        kind: 'share-files',
        caption: '导师批注版论文 PDF',
        files: [
          {
            tempName: '0123456789abcdef0123456789abcdef.bin',
            filename: 'paper-v2.pdf',
            mime: 'application/pdf',
            size: fileBytes.byteLength
          }
        ]
      },
      {
        openCapture: () => {},
        setJournalOpen: () => {},
        setSyncSettingsOpen: () => {},
        applyPairingCode: async () => ({ ok: true }),
        showBanner: () => {},
        uploadBinaryCard: async ({ bytes, filename, caption }) => {
          uploaded.push({ filename, caption, sha: await safeSha256Hex(bytes) });
          return true;
        }
      },
      consumed,
      async () => ({ base64: bytesToBase64(fileBytes), size: fileBytes.byteLength })
    );

    expect(res.handled).toBe(true);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.caption).toBe('导师批注版论文 PDF');

    // Lifecycle pending editor draft flush
    const flushSpy = vi.fn();
    const unregister = registerPendingEditorFlush(flushSpy);
    expect(flushPendingMobileEditorDraft()).toBe(true);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    unregister();
    expect(flushPendingMobileEditorDraft()).toBe(false);

    // Destroyed TipTap Editor guard prevents null commandManager crash on rapid re-render
    expect(isLiveEditor(null)).toBe(false);
    expect(isLiveEditor(undefined)).toBe(false);
    expect(isLiveEditor({ isDestroyed: true } as never)).toBe(false);
    expect(isLiveEditor({ isDestroyed: false } as never)).toBe(true);

    // 10s resume sync throttle + immediate outbox bypass
    expect(shouldRunResumedSync({ now: 15_000, lastTriggerAt: 10_000, pendingOutboxCount: 0 })).toBe(
      false
    );
    expect(shouldRunResumedSync({ now: 15_000, lastTriggerAt: 10_000, pendingOutboxCount: 2 })).toBe(
      true
    );
    expect(shouldRunResumedSync({ now: 21_000, lastTriggerAt: 10_000, pendingOutboxCount: 0 })).toBe(
      true
    );
  }, 20_000);
});

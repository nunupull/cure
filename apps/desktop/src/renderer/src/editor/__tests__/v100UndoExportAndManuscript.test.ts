import fs from 'node:fs';
import path from 'node:path';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { defaultDeleteFilter, defaultProtectedNodes, ySyncPluginKey } from '@tiptap/y-tiptap';
import { strFromU8, unzipSync } from 'fflate';
import { DOMParser as LinkedomDOMParser, parseHTML } from 'linkedom';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  embedBibMetaInHtml,
  exportDeskToJsonCanvas,
  importJsonCanvasToDesk,
  projectDeskToManuscript,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type Source,
  type Thread
} from '@cure/core';
import { buildClientDocxBytes } from '../../components/manuscript/manuscriptClientDocx';
import {
  compileLiveManuscriptBibliography,
  renderPreparedHtml,
  runManuscriptExport,
  serializeBibTeX
} from '../../components/manuscript/manuscriptClientExport';
import { desktopApi } from '../../store/api';
import { useVaultStore } from '../../store/vaultStore';
import { ydocHub } from '../../store/ydocHub';
import {
  WikiLinkDecorationExtension,
  createCureEditorSchemaExtensions
} from '../academicExtensions';
import { registerEditorFlush } from '../editorFlushRegistry';
import { htmlToMarkdown, markdownToHtml } from '../markdownCodec';
import {
  locateCitationClusterItemSpans,
  resolveCitationTooltip,
  syncCitationTooltipIndex
} from '../transclusionAndCitationBridge';

const DESKTOP_ROOT = path.resolve(__dirname, '../../../../..');

beforeAll(() => {
  const dom = parseHTML('<!DOCTYPE html><html><head></head><body></body></html>');
  const doc = dom.document;
  const raf = (cb: FrameRequestCallback): number =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number;
  const caf = (id: number): void => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  Object.defineProperty(doc, 'implementation', {
    configurable: true,
    value: { createHTMLDocument: () => doc }
  });
  const KbEvent =
    (dom.window as unknown as { KeyboardEvent?: unknown }).KeyboardEvent ??
    class PolyfillKeyboardEvent extends dom.window.Event {
      constructor(type: string, init?: Record<string, unknown>) {
        super(type, init);
        if (init) Object.assign(this, init);
      }
    };
  class HtmlWrappingDOMParser extends LinkedomDOMParser {
    override parseFromString(str: string, mimeType?: string) {
      const wrapped = /<html\b/i.test(str) ? str : `<!DOCTYPE html><html>${str}</html>`;
      return super.parseFromString(wrapped, (mimeType ?? 'text/html') as never);
    }
  }
  Object.defineProperty(dom.window, 'DOMParser', {
    configurable: true,
    writable: true,
    value: HtmlWrappingDOMParser
  });
  const memStore = new Map<string, string>();
  const fakeLocalStorage = {
    getItem: (k: string) => memStore.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memStore.set(k, String(v));
    },
    removeItem: (k: string) => {
      memStore.delete(k);
    },
    clear: () => memStore.clear()
  };
  Object.assign(globalThis, {
    localStorage: fakeLocalStorage,
    window: Object.assign(dom.window, {
      localStorage: fakeLocalStorage,
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf,
      KeyboardEvent: KbEvent
    }),
    document: doc,
    DOMParser: HtmlWrappingDOMParser,
    Node: dom.Node,
    Element: dom.Element,
    HTMLElement: dom.HTMLElement,
    MutationObserver: dom.MutationObserver,
    CustomEvent: dom.CustomEvent,
    KeyboardEvent: KbEvent,
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf
  });
});

afterEach(() => {
  ydocHub.hydrateFromSnapshot({}, []);
});

function mountCollabEditor(leafId: string): Editor {
  ydocHub.attachYjs(Y);
  const managed = ydocHub.getOrCreate(leafId, Y);
  const undoManager = ydocHub.acquireUndoManager(
    leafId,
    (doc) =>
      new Y.UndoManager(doc.getXmlFragment('content'), {
        trackedOrigins: new Set([ySyncPluginKey]),
        deleteFilter: (item) => defaultDeleteFilter(item, defaultProtectedNodes),
        captureTransaction: (tr) => tr.meta.get('addToHistory') !== false
      }),
    Y
  );
  return new Editor({
    injectCSS: false,
    extensions: [
      ...createCureEditorSchemaExtensions({ currentLeafId: leafId }),
      Collaboration.configure({
        document: managed.doc,
        field: 'content',
        yUndoOptions: { undoManager }
      }),
      WikiLinkDecorationExtension
    ]
  });
}

describe('v1.0.0 GA — Persistent Y.UndoManager, Pre-Export Flush, 7-Format Fidelity & Citations', () => {
  it('preserves per-card Ctrl+Z / Ctrl+Y undo & redo history across Static-Until-Active unmount/remount cycles without undoing initial seed', () => {
    const leafId = 'leaf-undo-persist';
    const editor1 = mountCollabEditor(leafId);
    // Simulate initial Markdown seeding on cold leaf, cleared from undoStack
    editor1.commands.setContent(
      {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '初始小节' }] },
          { type: 'paragraph', content: [{ type: 'text', text: '第一句基线文本。' }] }
        ]
      },
      { emitUpdate: false }
    );
    ydocHub.clearUndoHistory(leafId);
    expect(editor1.commands.undo()).toBe(false);

    // User types a new paragraph in Card A
    editor1
      .chain()
      .focus('end')
      .insertContent({ type: 'text', text: '新增实验结论。' })
      .run();
    expect(editor1.state.doc.textContent).toContain('新增实验结论。');

    // User clicks Card B in Static-Until-Active manuscript -> Card A EditorView unmounts & destroys!
    editor1.destroy();

    // User clicks back onto Card A -> fresh EditorView mounts against same leafId
    const editor2 = mountCollabEditor(leafId);
    expect(editor2.state.doc.textContent).toContain('新增实验结论。');

    // Ctrl+Z undoes the edit made before the unmount!
    expect(editor2.commands.undo()).toBe(true);
    expect(editor2.state.doc.textContent).toContain('第一句基线文本。');
    expect(editor2.state.doc.textContent).not.toContain('新增实验结论。');

    // Extra Ctrl+Z never wipes the initial seeded baseline content
    expect(editor2.commands.undo()).toBe(false);
    expect(editor2.state.doc.textContent).toContain('第一句基线文本。');

    // Ctrl+Y / Ctrl+Shift+Z redoes the edit cleanly!
    expect(editor2.commands.redo()).toBe(true);
    expect(editor2.state.doc.textContent).toContain('新增实验结论。');

    editor2.destroy();
    ydocHub.destroyLeaf(leafId);
  });

  it('flushes dirty active editor drafts before main-process export and renders lossless client HTML, DOCX & BibTeX', async () => {
    const now = 1_760_000_000_000;
    const desk: Desk = {
      id: 'desk-exp-100',
      title: '旧标题',
      flowMode: 'curated',
      parentDeskId: null,
      viewport: { x: 0, y: 0, zoom: 1 },
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    const bodyLeaf: Leaf = {
      id: 'leaf-body-100',
      title: '实验与公式',
      plainText: '旧草稿',
      contentMd: '旧草稿',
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
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    const unanchoredAsideLeaf: Leaf = {
      id: 'leaf-unanchored-100',
      title: '游离旁注',
      plainText: '游离旁注引用',
      contentMd: '补充未锚定旁注证据 [@rna2025, p. 8]。',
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
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    const placements: Placement[] = [
      {
        id: 'pl-body-100',
        deskId: desk.id,
        leafId: bodyLeaf.id,
        folioId: null,
        x: 0,
        y: 0,
        width: 300,
        height: 180,
        isAutoHeight: true,
        isFolded: false,
        tint: 'default',
        flowRole: 'body',
        orderKey: 'a0',
        bridgeNote: '',
        headingShift: 0,
        zIndex: 1,
        deletedAtHlc: null
      },
      {
        id: 'pl-aside-100',
        deskId: desk.id,
        leafId: unanchoredAsideLeaf.id,
        folioId: null,
        x: 400,
        y: 0,
        width: 260,
        height: 140,
        isAutoHeight: true,
        isFolded: false,
        tint: 'celadon',
        flowRole: 'aside',
        orderKey: 'a1',
        bridgeNote: '',
        headingShift: 0,
        zIndex: 2,
        deletedAtHlc: null
      }
    ];
    const source: Source = {
      id: 'src-rna-2025',
      kind: 'pdf',
      title: 'Single-Cell {RNA} Sequencing on {Bayesian} Manifolds',
      url: 'https://example.org/papers/rna_seq_2025',
      blobId: null,
      contentMd: '',
      contentHtml: embedBibMetaInHtml('', {
        citekey: 'rna2025',
        bibType: 'article',
        title: 'Single-Cell {RNA} Sequencing on {Bayesian} Manifolds}',
        authors: [{ family: 'Zhang', given: 'Wei' }],
        authorText: 'Zhang, Wei',
        year: '2025',
        containerTitle: 'Nature Methods',
        publisher: '',
        volume: '22',
        issue: '4',
        pages: '101-115',
        doi: '10.1038/s41592_025_001',
        url: 'https://example.org/papers/rna_seq_2025',
        abstract: ''
      }),
      excerpt: '',
      pageCount: 15,
      author: 'Zhang, Wei',
      siteName: '',
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };

    const leavesMap = new Map<string, Leaf>([
      [bodyLeaf.id, bodyLeaf],
      [unanchoredAsideLeaf.id, unanchoredAsideLeaf]
    ]);
    const sourcesMap = new Map<string, Source>([[source.id, source]]);

    useVaultStore.setState({
      allLeavesLoaded: true,
      desks: new Map([[desk.id, desk]]),
      leaves: leavesMap,
      placements: new Map(placements.map((p) => [p.id, p])),
      folios: new Map<string, Folio>(),
      threads: new Map<string, Thread>(),
      placementIdsByDesk: new Map([[desk.id, new Set(placements.map((p) => p.id))]]),
      folioIdsByDesk: new Map([[desk.id, new Set()]]),
      threadIdsByDesk: new Map([[desk.id, new Set()]])
    });

    const initialProjection = projectDeskToManuscript({
      desk,
      placements,
      folios: [],
      threads: [],
      leavesById: leavesMap
    });

    let flushedBeforeIpc = false;
    let observedStoreMdInIpc = '';
    let observedStoreDeskTitleInIpc = '';
    const unregister = registerEditorFlush('test-dirty-editor', () => {
      flushedBeforeIpc = true;
      const updated: Leaf = {
        ...bodyLeaf,
        contentMd: '刷新后的最新段落 $E=mc^2$。',
        plainText: '刷新后的最新段落 E=mc^2。',
        updatedAt: now + 50
      };
      const nextLeaves = new Map(useVaultStore.getState().leaves);
      nextLeaves.set(updated.id, updated);
      useVaultStore.setState({ leaves: nextLeaves });
    });

    const apiRecord = desktopApi as unknown as Record<string, unknown>;
    const origExport = apiRecord.exportManuscript;
    apiRecord.exportManuscript = async (req: { deskId: string; suggestedName: string }) => {
      observedStoreMdInIpc = useVaultStore.getState().leaves.get(bodyLeaf.id)?.contentMd ?? '';
      observedStoreDeskTitleInIpc = useVaultStore.getState().desks.get(req.deskId)?.title ?? '';
      return { saved: true, filePath: 'out.docx' };
    };

    try {
      const res = await runManuscriptExport({
        format: 'docx',
        projection: initialProjection,
        title: '正式版定稿标题',
        sources: sourcesMap,
        annotations: new Map()
      });
      expect(res.saved).toBe(true);
      expect(flushedBeforeIpc).toBe(true);
      expect(observedStoreMdInIpc).toBe('刷新后的最新段落 $E=mc^2$。');
      expect(observedStoreDeskTitleInIpc).toBe('正式版定稿标题');
    } finally {
      unregister();
      apiRecord.exportManuscript = origExport;
    }

    // Verify unanchoredAsides are compiled into live bibliography, client HTML, and client DOCX
    const compiledBib = compileLiveManuscriptBibliography(
      initialProjection,
      useVaultStore.getState().leaves,
      sourcesMap,
      'apa7'
    );
    expect(compiledBib.entries).toHaveLength(1);
    expect(compiledBib.entries[0]!.citekey).toBe('rna2025');

    const bibText = serializeBibTeX(sourcesMap.values());
    // Balanced `{RNA}` and `{Bayesian}` preserved; trailing stray `}` stripped!
    expect(bibText).toContain('title = {Single-Cell {RNA} Sequencing on {Bayesian} Manifolds}');

    const html = renderPreparedHtml(
      '正式版定稿标题',
      [
        {
          title: '第一章',
          depth: 1,
          cards: [
            {
              bridgeNote: '',
              contentMd: [
                '> [!NOTE] 实验前提',
                '> 行内公式 $x^2 + y^2 = z^2$ 与表格双链：',
                '',
                '| 指标 | 关联 |',
                '| :--- | :--- |',
                '| 收敛 | [[游离旁注\\|旁注别名]] |'
              ].join('\n'),
              citation: null,
              asides: [{ label: '补充', contentMd: '未锚定边注内容', citation: null }]
            }
          ]
        }
      ],
      compiledBib.entries,
      new Map()
    );
    expect(html).toContain('cure-callout');
    expect(html).toContain('旁注别名');
    expect(html).toContain('<em>Nature Methods</em>');
    expect(html).toContain('未锚定边注内容');

    const clientDocx = buildClientDocxBytes({
      title: '正式版定稿标题',
      chapters: [
        {
          title: '第一章',
          depth: 1,
          cards: [
            {
              bridgeNote: '',
              contentMd: '- [x] 完成校验\n1. 第一步 [[游离旁注\\|表格双链]]',
              citation: null,
              asides: []
            }
          ]
        }
      ],
      bibliography: compiledBib.entries,
      mediaMap: new Map()
    });
    const unzipped = unzipSync(clientDocx);
    const docXml = strFromU8(unzipped['word/document.xml']!);
    const stylesXml = strFromU8(unzipped['word/styles.xml']!);
    expect(docXml).toContain('[已完成] 完成校验');
    expect(docXml).toContain('1. 第一步 表格双链');
    expect(docXml).not.toContain('游离旁注\\');
    expect(stylesXml).toContain('w:eastAsia="zh-CN"');
  });

  it('round-trips .canvas losslessly for asset/widget cards, nested folios, headingShift & protects main-process DOCX/HTML/BibTeX edge cases', async () => {
    const now = 1_760_000_100_000;
    const desk: Desk = {
      id: 'desk-canvas-100',
      title: '画布无损往返',
      flowMode: 'curated',
      parentDeskId: null,
      viewport: { x: 0, y: 0, zoom: 1 },
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    const folios: Folio[] = [
      {
        id: 'f-parent',
        deskId: desk.id,
        parentFolioId: null,
        title: '外层分组',
        tint: 'walnut',
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        isCollapsed: false,
        orderKey: 'a0',
        zIndex: 1,
        deletedAtHlc: null
      },
      {
        id: 'f-child',
        deskId: desk.id,
        parentFolioId: 'f-parent',
        title: '内层子分组',
        tint: 'bamboo',
        x: 40,
        y: 40,
        width: 400,
        height: 300,
        isCollapsed: false,
        orderKey: 'a1',
        zIndex: 2,
        deletedAtHlc: null
      }
    ];
    const assetLeaf: Leaf = {
      id: 'leaf-img-asset',
      title: '显微切片原图.png',
      plainText: '显微切片原图.png',
      contentMd: '',
      tags: ['实验/图像'],
      status: 'done',
      sourceId: null,
      sourcePage: null,
      sourceAnnotationId: null,
      daybookDate: null,
      createdBy: 'user',
      kind: 'asset',
      widgetCode: '',
      widgetData: { assetType: 'image', blobId: 'a'.repeat(64), filename: 'slice.png', mime: 'image/png' },
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    const widgetLeaf: Leaf = {
      id: 'leaf-calc-widget',
      title: '样本量估算器',
      plainText: '样本量估算器',
      contentMd: '',
      tags: ['工具'],
      status: 'draft',
      sourceId: null,
      sourcePage: null,
      sourceAnnotationId: null,
      daybookDate: null,
      createdBy: 'ai',
      kind: 'widget',
      widgetCode: 'return state.n * 2;',
      widgetData: { n: 64 },
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
    const placements: Placement[] = [
      {
        id: 'p-asset',
        deskId: desk.id,
        leafId: assetLeaf.id,
        folioId: 'f-child',
        x: 60,
        y: 80,
        width: 320,
        height: 220,
        isAutoHeight: false,
        isFolded: false,
        tint: 'celadon',
        flowRole: 'body',
        orderKey: 'a0',
        bridgeNote: '见图 1：',
        headingShift: 2,
        zIndex: 10,
        deletedAtHlc: null
      },
      {
        id: 'p-widget',
        deskId: desk.id,
        leafId: widgetLeaf.id,
        folioId: 'f-parent',
        x: 420,
        y: 80,
        width: 320,
        height: -1,
        isAutoHeight: true,
        isFolded: false,
        tint: 'wisteria',
        flowRole: 'aside',
        orderKey: 'a1',
        bridgeNote: '',
        headingShift: -1,
        zIndex: 11,
        deletedAtHlc: null
      }
    ];
    const threads: Thread[] = [];
    const canvasJson = exportDeskToJsonCanvas({
      desk,
      folios,
      placements,
      threads,
      leavesById: new Map([
        [assetLeaf.id, assetLeaf],
        [widgetLeaf.id, widgetLeaf]
      ])
    });
    const reimported = importJsonCanvasToDesk(JSON.stringify(canvasJson));
    expect(reimported.folios).toHaveLength(2);
    const parentImported = reimported.folios.find((f) => f.title === '外层分组')!;
    const childImported = reimported.folios.find((f) => f.title === '内层子分组')!;
    expect(childImported.parentFolioId).toBe(parentImported.id);

    const importedAsset = reimported.leaves.find((l) => l.kind === 'asset')!;
    expect(importedAsset.title).toBe('显微切片原图.png');
    expect(importedAsset.contentMd).toBe('');
    expect(importedAsset.tags).toEqual(['实验/图像']);
    expect(importedAsset.status).toBe('done');
    expect(importedAsset.widgetData.blobId).toBe('a'.repeat(64));

    const importedWidget = reimported.leaves.find((l) => l.kind === 'widget')!;
    expect(importedWidget.title).toBe('样本量估算器');
    expect(importedWidget.createdBy).toBe('ai');
    expect(importedWidget.widgetCode).toBe('return state.n * 2;');
    expect(importedWidget.widgetData.n).toBe(64);
    expect(reimported.placements.map((p) => p.headingShift)).toEqual([2, -1]);

    // Verify main-process manuscriptExport & manuscriptHistoryIpc Schema v6 FTS guard
    const historyIpcSrc = fs.readFileSync(
      path.join(DESKTOP_ROOT, 'src/main/manuscriptHistoryIpc.ts'),
      'utf8'
    );
    expect(historyIpcSrc).toContain('buildUpsertSearchFtsStmts');
    expect(historyIpcSrc).not.toContain('DELETE FROM search_fts WHERE leaf_id');

    const mainExportPath = '../../../../main' + '/manuscriptExport';
    const mainExport = (await import(mainExportPath)) as {
      exportManuscriptDocx: (input: unknown) => Uint8Array;
      exportManuscriptHtml: (input: unknown) => string;
      exportManuscriptBibTeX: (input: unknown) => string;
    };

    const exportInput = {
      title: '主进程七格式保真测试',
      citationStyle: 'apa7',
      sources: [
        {
          id: 'src-doi',
          kind: 'pdf',
          title: 'Deep {CRISPR} Screens',
          author: 'Lin, Mei',
          url: 'https://example.org/a_b_c/paper_1',
          contentHtml: embedBibMetaInHtml('', {
            citekey: 'lin2025',
            bibType: 'article',
            title: 'Deep {CRISPR} Screens{',
            authors: [{ family: 'Lin', given: 'Mei' }],
            authorText: 'Lin, Mei',
            year: '2025',
            containerTitle: 'Cell Systems',
            publisher: '',
            volume: '16',
            issue: '2',
            pages: '44-59',
            doi: '10.1016/j.cels_2025_02',
            url: 'https://example.org/a_b_c/paper_1',
            abstract: ''
          })
        }
      ],
      sections: [
        {
          id: 'sec-1',
          title: '方法与数据',
          depth: 1,
          cards: [
            {
              id: 'c-1',
              contentMd: '| 维度 | 引用 |\n| :--- | :--- |\n| 样本 | [[目标卡片\\|别名显示]] [@lin2025, p. 45] |',
              asides: [
                {
                  id: 'a-1',
                  relationLabel: '对照表',
                  contentMd: '| 组别 | 数值 |\n| :--- | ---: |\n| 对照组 | 98.4 |'
                }
              ]
            }
          ]
        }
      ]
    };

    const docxZip = unzipSync(mainExport.exportManuscriptDocx(exportInput));
    const mainDocXml = strFromU8(docxZip['word/document.xml']!);
    const mainFnXml = strFromU8(docxZip['word/footnotes.xml']!);
    expect(mainDocXml).toContain('别名显示');
    expect(mainDocXml).not.toContain('目标卡片\\');
    expect(mainDocXml).toContain('10.1016/j.cels_2025_02');
    expect(mainFnXml).toContain('对照组');
    expect(mainFnXml).toContain('98.4');

    const mainHtml = mainExport.exportManuscriptHtml(exportInput);
    expect(mainHtml).toContain('10.1016/j.cels_2025_02');
    expect(mainHtml).toContain('<em>Cell Systems</em>');
    expect(mainHtml).not.toContain('<em>2025</em>');

    const mainBib = mainExport.exportManuscriptBibTeX(exportInput);
    expect(mainBib).toContain('title = {Deep {CRISPR} Screens}');
  });

  it('decorates each @citekey individually in multi-citation clusters with resolved Title (Author, Year) tooltips and round-trips losslessly', () => {
    const now = 1_760_000_200_000;
    const sources: Source[] = [
      {
        id: 's-1',
        kind: 'pdf',
        title: 'Local-First Software',
        url: null,
        blobId: null,
        contentMd: '',
        contentHtml: embedBibMetaInHtml('', {
          citekey: 'kleppmann2019',
          bibType: 'inproceedings',
          title: 'Local-First Software',
          authors: [{ family: 'Kleppmann', given: 'Martin' }],
          authorText: 'Kleppmann, Martin',
          year: '2019',
          containerTitle: 'Onward!',
          publisher: '',
          volume: '',
          issue: '',
          pages: '154-178',
          doi: '',
          url: '',
          abstract: ''
        }),
        excerpt: '',
        pageCount: 25,
        author: 'Kleppmann, Martin',
        siteName: '',
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      },
      {
        id: 's-2',
        kind: 'pdf',
        title: '视觉思维与页边旁注排版',
        url: null,
        blobId: null,
        contentMd: '',
        contentHtml: embedBibMetaInHtml('', {
          citekey: 'tufte1990',
          bibType: 'book',
          title: '视觉思维与页边旁注排版',
          authors: [{ family: 'Tufte', given: 'Edward' }],
          authorText: 'Tufte, Edward',
          year: '1990',
          containerTitle: '',
          publisher: 'Graphics Press',
          volume: '',
          issue: '',
          pages: '',
          doi: '',
          url: '',
          abstract: ''
        }),
        excerpt: '',
        pageCount: 120,
        author: 'Tufte, Edward',
        siteName: '',
        createdAt: now,
        updatedAt: now,
        deletedAtHlc: null
      }
    ];

    syncCitationTooltipIndex(sources);
    expect(resolveCitationTooltip('kleppmann2019', 'p. 12')).toContain(
      'Local-First Software（Kleppmann, 2019） · p. 12'
    );

    const md = '核心机制参见 [@kleppmann2019, p. 12; @tufte1990, p. 45] 的双轨论证。';
    const staticHtml = markdownToHtml(md, { renderStaticEnhancements: true });
    expect(staticHtml).toContain('data-citekey="kleppmann2019"');
    expect(staticHtml).toContain('data-cite-locator="p. 12"');
    expect(staticHtml).toContain('data-citekey="tufte1990"');
    expect(staticHtml).toContain('data-cite-locator="p. 45"');
    expect(staticHtml).toContain('Local-First Software（Kleppmann, 2019）');
    expect(staticHtml).toContain('视觉思维与页边旁注排版（Tufte, 1990）');

    // Lossless editor HTML -> Markdown round-trip
    const editorHtml = markdownToHtml(md);
    expect(htmlToMarkdown(editorHtml)).toBe(md);

    // Live ProseMirror decoration plugin creates 2 distinct inline citation decorations
    const ed = mountCollabEditor('leaf-multi-cite');
    ed.commands.setContent({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: md }] }]
    });
    const chips = ed.view.dom.querySelectorAll('[data-citekey]');
    expect(chips.length).toBe(2);
    expect(chips[0]?.getAttribute('data-citekey')).toBe('kleppmann2019');
    expect(chips[1]?.getAttribute('data-citekey')).toBe('tufte1990');
    expect(chips[1]?.getAttribute('title')).toContain('视觉思维与页边旁注排版');
    ed.destroy();
    expect(locateCitationClusterItemSpans({ raw: '[@a; @b]', index: 0, length: 8, items: [{ citekey: 'a', locator: null, prefix: null }, { citekey: 'b', locator: null, prefix: null }] })).toHaveLength(2);
  });
});

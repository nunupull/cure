import { describe, expect, it } from 'vitest';
import {
  buildKnowledgeGraphProjection,
  buildSubDeskPortalWidgetData,
  embedBibMetaInHtml,
  exportDeskToVectorSvg,
  type Desk,
  type Folio,
  type InkStroke,
  type Leaf,
  type Placement,
  type Source,
  type Thread
} from '../index';

function makeLeaf(id: string, title: string, contentMd: string, extra: Partial<Leaf> = {}): Leaf {
  return {
    id,
    title,
    plainText: contentMd,
    contentMd,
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
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    deletedAtHlc: null,
    ...extra
  };
}

describe('v0.6.0 Knowledge Graph & Desk Vector SVG Export', () => {
  it('projects all 5 cross-vault edge types deterministically and filters 2-hop local ego-graph & orphans', () => {
    const deskA: Desk = {
      id: 'desk-a',
      title: '主课题白板',
      flowMode: 'spatial',
      parentDeskId: null,
      viewport: { x: 0, y: 0, zoom: 1 },
      createdAt: 1,
      updatedAt: 1,
      deletedAtHlc: null
    };
    const deskB: Desk = { ...deskA, id: 'desk-b', title: '实验子白板' };

    const src1: Source = {
      id: 'src-1',
      kind: 'pdf',
      title: 'Panel Data Identification.pdf',
      url: null,
      blobId: 'blob-1',
      contentMd: '',
      contentHtml: embedBibMetaInHtml('', {
        citekey: 'angrist2024panel',
        bibType: 'article',
        title: 'Panel Data Identification',
        authors: [{ family: 'Angrist', given: 'J.' }],
        authorText: 'Angrist, J.',
        year: '2024',
        containerTitle: 'Econometrica',
        publisher: '',
        volume: '92',
        issue: '1',
        pages: '1-30',
        doi: '',
        url: '',
        abstract: ''
      }),
      excerpt: '',
      pageCount: 30,
      author: 'Angrist, J.',
      siteName: '',
      createdAt: 1,
      updatedAt: 1,
      deletedAtHlc: null
    };

    const leaf1 = makeLeaf(
      'leaf-1',
      '基准回归假设',
      '## 基准回归假设\n参考 [[安慰剂检验]] 与嵌入 ![[样本构造#清洗规则]]，引用 [@angrist2024panel, p. 8] #计量/DID'
    );
    const leaf2 = makeLeaf('leaf-2', '安慰剂检验', '## 安慰剂检验\n随机置换处理组。');
    const leaf3 = makeLeaf('leaf-3', '样本构造', '## 样本构造\n### 清洗规则\n剔除极端值。');
    const orphan = makeLeaf('leaf-orphan', '独立随想', '## 独立随想\n尚未关联任何节点。');
    const portalLeaf = makeLeaf('leaf-portal', '实验子白板', '## 实验子白板', {
      kind: 'asset',
      widgetData: buildSubDeskPortalWidgetData({ targetDeskId: 'desk-b' })
    });

    const placements: Placement[] = [
      {
        id: 'p-1',
        deskId: 'desk-a',
        leafId: 'leaf-1',
        folioId: null,
        x: 100,
        y: 100,
        width: 300,
        height: 180,
        isAutoHeight: false,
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
        id: 'p-portal',
        deskId: 'desk-a',
        leafId: 'leaf-portal',
        folioId: null,
        x: 460,
        y: 100,
        width: 312,
        height: 160,
        isAutoHeight: false,
        isFolded: false,
        tint: 'default',
        flowRole: 'excluded',
        orderKey: 'a1',
        bridgeNote: '',
        headingShift: 0,
        zIndex: 2,
        deletedAtHlc: null
      }
    ];

    const globalGraph = buildKnowledgeGraphProjection({
      leaves: [leaf1, leaf2, leaf3, orphan, portalLeaf],
      desks: [deskA, deskB],
      placements,
      threads: [],
      sources: [src1]
    });

    const edgeKinds = new Set(globalGraph.edges.map((e) => e.kind));
    expect(edgeKinds.has('wikilink')).toBe(true);
    expect(edgeKinds.has('transclusion')).toBe(true);
    expect(edgeKinds.has('subdesk')).toBe(true);
    expect(edgeKinds.has('citation')).toBe(true);
    expect(edgeKinds.has('tag')).toBe(true);
    expect(globalGraph.counts.orphans).toBe(1);

    // Deterministic coordinates across repeated runs
    const secondRun = buildKnowledgeGraphProjection({
      leaves: [leaf1, leaf2, leaf3, orphan, portalLeaf],
      desks: [deskA, deskB],
      placements,
      threads: [],
      sources: [src1]
    });
    expect(secondRun.nodes.map((n) => [n.id, n.x, n.y])).toEqual(
      globalGraph.nodes.map((n) => [n.id, n.x, n.y])
    );

    // 2-hop local ego-graph around `leaf:leaf-2` excludes disconnected `leaf-orphan`
    const localGraph = buildKnowledgeGraphProjection({
      leaves: [leaf1, leaf2, leaf3, orphan, portalLeaf],
      desks: [deskA, deskB],
      placements,
      threads: [],
      sources: [src1],
      options: { scope: 'local', focusNodeId: 'leaf:leaf-2', maxHops: 2 }
    });
    expect(localGraph.nodes.some((n) => n.id === 'leaf:leaf-1')).toBe(true);
    expect(localGraph.nodes.some((n) => n.id === 'leaf:leaf-orphan')).toBe(false);

    // Orphans filter isolates `leaf-orphan`
    const orphanOnly = buildKnowledgeGraphProjection({
      leaves: [leaf1, leaf2, leaf3, orphan, portalLeaf],
      desks: [deskA, deskB],
      placements,
      threads: [],
      sources: [src1],
      options: { onlyOrphans: true }
    });
    expect(orphanOnly.nodes.map((n) => n.id)).toEqual(['leaf:leaf-orphan']);
  });

  it('exports XML-safe vector SVG of active whiteboard including Folios, Threads, Cards & InkStrokes', () => {
    const desk: Desk = {
      id: 'd1',
      title: '因果推断 <A & B> "推演"',
      flowMode: 'spatial',
      parentDeskId: null,
      viewport: { x: 0, y: 0, zoom: 1 },
      createdAt: 1,
      updatedAt: 1,
      deletedAtHlc: null
    };
    const folio: Folio = {
      id: 'f1',
      deskId: 'd1',
      parentFolioId: null,
      title: '第一章 & 核心证据',
      tint: 'ginkgo',
      x: 60,
      y: 60,
      width: 680,
      height: 360,
      isCollapsed: false,
      orderKey: 'a0',
      zIndex: 1,
      deletedAtHlc: null
    };
    const l1 = makeLeaf('l1', '命题 <1>', '## 命题 <1>\n当 X > 0 & Y < 1 时成立 #理论');
    const l2 = makeLeaf('l2', '反例检验', '## 反例检验\n边界样本观测');
    const p1: Placement = {
      id: 'p1',
      deskId: 'd1',
      leafId: 'l1',
      folioId: 'f1',
      x: 90,
      y: 120,
      width: 260,
      height: 160,
      isAutoHeight: false,
      isFolded: false,
      tint: 'ginkgo',
      flowRole: 'body',
      orderKey: 'a0',
      bridgeNote: '',
      headingShift: 0,
      zIndex: 2,
      deletedAtHlc: null
    };
    const p2: Placement = { ...p1, id: 'p2', leafId: 'l2', x: 420, flowRole: 'aside', tint: 'celadon' };
    const thread: Thread = {
      id: 't1',
      deskId: 'd1',
      kind: 'spine',
      fromType: 'placement',
      fromId: 'p1',
      fromSide: 'right',
      toType: 'placement',
      toId: 'p2',
      toSide: 'left',
      routeStyle: 'curve',
      label: '推导 & 对比',
      tint: 'default',
      controlPoints: [{ id: 'cp1', x: 355, y: 150 }],
      deletedAtHlc: null
    };
    const ink: InkStroke = {
      id: 'ink1',
      deskId: 'd1',
      points: [
        [100, 300, 0.5],
        [180, 320, 0.7]
      ],
      color: 'var(--ink-primary)',
      size: 4,
      opacity: 0.9,
      createdAt: 1,
      deletedAtHlc: null
    };

    const { svg, width, height } = exportDeskToVectorSvg({
      desk,
      folios: [folio],
      placements: [p1, p2],
      threads: [thread],
      inkStrokes: [ink],
      leavesById: new Map([
        ['l1', l1],
        ['l2', l2]
      ]),
      theme: 'light'
    });

    expect(width).toBeGreaterThan(600);
    expect(height).toBeGreaterThan(360);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg).toContain('因果推断 &lt;A &amp; B&gt; &quot;推演&quot;');
    expect(svg).toContain('推导 &amp; 对比');
    expect(svg).not.toContain('<1>');
    expect(svg).toContain('M 100 300 L 180 320');
  });
});

import { describe, expect, it } from 'vitest';
import {
  arrangeSelectionTopology,
  extractMarkdownHeadings,
  extractWikiLinkSectionPreview,
  extractWikiLinks,
  parseWikiLinkTarget,
  projectDeskToMindmap,
  reconstructPdfSelectionText,
  reparentMindmapNode,
  resolveWikiLinkLeaf,
  slugifyMarkdownHeading,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type Thread
} from '../index';

function makeLeaf(id: string, title: string, contentMd: string): Leaf {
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
    createdAt: 1,
    updatedAt: 1,
    deletedAtHlc: null
  };
}

function makePlacement(
  id: string,
  deskId: string,
  leafId: string,
  x: number,
  y: number,
  folioId: string | null = null
): Placement {
  return {
    id,
    deskId,
    leafId,
    folioId,
    x,
    y,
    width: 280,
    height: 160,
    isAutoHeight: true,
    isFolded: false,
    tint: 'default',
    flowRole: 'body',
    orderKey: id,
    bridgeNote: '',
    headingShift: 0,
    zIndex: 10,
    deletedAtHlc: null
  };
}

function makeFolio(id: string, deskId: string, parentFolioId: string | null = null): Folio {
  return {
    id,
    deskId,
    parentFolioId,
    title: id,
    tint: 'default',
    x: 50,
    y: 50,
    width: 500,
    height: 360,
    isCollapsed: false,
    orderKey: id,
    zIndex: 1,
    deletedAtHlc: null
  };
}

function makeSpine(id: string, deskId: string, fromId: string, toId: string): Thread {
  return {
    id,
    deskId,
    kind: 'spine',
    fromType: 'placement',
    fromId,
    fromSide: 'auto',
    toType: 'placement',
    toId,
    toSide: 'auto',
    routeStyle: 'curve',
    label: '',
    tint: 'default',
    controlPoints: [],
    deletedAtHlc: null
  };
}

describe('v0.4.0 @cure/core upgrades', () => {
  it('parses [[卡片#小节|别名]] targets and extracts H1-H3 headings skipping fenced code', () => {
    expect(parseWikiLinkTarget('[[研究方法#样本筛选|筛选细则]]')).toEqual({
      title: '研究方法',
      section: '样本筛选',
      sectionSlug: '样本筛选',
      alias: '筛选细则'
    });
    expect(parseWikiLinkTarget('实证结果#Robustness Check')).toEqual({
      title: '实证结果',
      section: 'Robustness Check',
      sectionSlug: 'robustness-check',
      alias: null
    });
    expect(parseWikiLinkTarget('#本卡结论')).toEqual({
      title: '',
      section: '本卡结论',
      sectionSlug: '本卡结论',
      alias: null
    });

    const md = [
      '# 研究方法',
      '导言说明。',
      '```python',
      '# 注释不是标题',
      '## 也不是标题',
      '```',
      '## 样本筛选',
      '采用 2018-2025 年面板样本，剔除极端异常观测值。',
      '### **变量定义**',
      '核心解释变量为空间密度。',
      '#### 四级补充'
    ].join('\n');

    const h1To3 = extractMarkdownHeadings(md, 3);
    expect(h1To3.map((h) => ({ level: h.level, text: h.text, slug: h.slug }))).toEqual([
      { level: 1, text: '研究方法', slug: '研究方法' },
      { level: 2, text: '样本筛选', slug: slugifyMarkdownHeading('样本筛选') },
      { level: 3, text: '变量定义', slug: '变量定义' }
    ]);

    const leaf = makeLeaf('leaf-method', '研究方法', md);
    const resolved = resolveWikiLinkLeaf([leaf], '[[研究方法#样本筛选|方法]]');
    expect(resolved.leaf?.id).toBe('leaf-method');
    expect(resolved.matchedHeading?.text).toBe('样本筛选');

    const preview = extractWikiLinkSectionPreview(leaf, resolved.matchedHeading);
    expect(preview).toContain('采用 2018-2025 年面板样本');

    const links = extractWikiLinks('参见 [[研究方法#样本筛选|筛选]] 与 `[[代码内忽略]]`。');
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      target: '研究方法',
      section: '样本筛选',
      alias: '筛选'
    });
  });

  it('arranges spine-connected DAG chains topologically left-to-right before packing loose cards', () => {
    // Deliberately scrambled coordinates: C is left of B, B is left of A!
    const items = [
      { id: 'p-a', rect: { x: 700, y: 120, width: 240, height: 140 } },
      { id: 'p-b', rect: { x: 400, y: 130, width: 240, height: 140 } },
      { id: 'p-c', rect: { x: 100, y: 125, width: 240, height: 140 } },
      { id: 'p-d', rect: { x: 120, y: 340, width: 240, height: 140 } },
      { id: 'p-loose', rect: { x: 800, y: 400, width: 240, height: 140 } }
    ];
    const threads = [
      makeSpine('t1', 'd1', 'p-a', 'p-b'),
      makeSpine('t2', 'd1', 'p-b', 'p-c'),
      makeSpine('t3', 'd1', 'p-b', 'p-d')
    ];

    const arranged = arrangeSelectionTopology(items, threads, { gap: 24, columnGap: 48 });
    const byId = new Map(arranged.map((p) => [p.id, p]));
    expect(byId.get('p-a')!.x).toBeLessThan(byId.get('p-b')!.x);
    expect(byId.get('p-b')!.x).toBeLessThan(byId.get('p-c')!.x);
    expect(byId.get('p-c')!.x).toBe(byId.get('p-d')!.x);
    expect(byId.get('p-c')!.y).toBeLessThan(byId.get('p-d')!.y);
    // Loose card packed below the spine component
    expect(byId.get('p-loose')!.y).toBeGreaterThan(byId.get('p-d')!.y);
  });

  it('reparents Mindmap nodes bidirectionally with cycle guards and subtree folioId propagation', () => {
    const desk: Desk = {
      id: 'd1',
      title: '主课题',
      flowMode: 'spatial',
      parentDeskId: null,
      viewport: { x: 0, y: 0, zoom: 1 },
      createdAt: 1,
      updatedAt: 1,
      deletedAtHlc: null
    };
    const f1 = makeFolio('f1', 'd1', null);
    const f2 = makeFolio('f2', 'd1', 'f1');
    const p1 = makePlacement('p1', 'd1', 'l1', 80, 80, 'f1');
    const p2 = makePlacement('p2', 'd1', 'l2', 400, 80, 'f1');
    const spine = makeSpine('t-1-2', 'd1', 'p1', 'p2');

    // Cycle rejection: cannot drop parent folio f1 into its child folio f2
    expect(
      reparentMindmapNode({
        deskId: 'd1',
        dragNodeId: 'folio:f1',
        targetNodeId: 'folio:f2',
        folios: [f1, f2],
        placements: [p1, p2],
        threads: [spine]
      })
    ).toEqual({ ok: false, reason: 'cycle' });

    // Cycle rejection: cannot drop spine parent p1 onto its spine child p2
    expect(
      reparentMindmapNode({
        deskId: 'd1',
        dragNodeId: 'place:p1',
        targetNodeId: 'place:p2',
        folios: [f1, f2],
        placements: [p1, p2],
        threads: [spine]
      })
    ).toEqual({ ok: false, reason: 'cycle' });

    // Moving p1 into f2 propagates folioId='f2' to p1 AND its spine child p2 so subtree stays intact
    const moveBranch = reparentMindmapNode({
      deskId: 'd1',
      dragNodeId: 'place:p1',
      targetNodeId: 'folio:f2',
      folios: [f1, f2],
      placements: [p1, p2],
      threads: [spine]
    });
    expect(moveBranch.ok).toBe(true);
    if (moveBranch.ok) {
      expect(moveBranch.placementPatches.map((x) => ({ id: x.id, folioId: x.folioId }))).toEqual([
        { id: 'p1', folioId: 'f2' },
        { id: 'p2', folioId: 'f2' }
      ]);
      const updatedPlacements = [p1, p2].map((p) => {
        const patch = moveBranch.placementPatches.find((u) => u.id === p.id);
        return patch ? { ...p, ...patch } : p;
      });
      const proj = projectDeskToMindmap({
        desk,
        folios: [f1, f2],
        placements: updatedPlacements,
        threads: [spine],
        leavesById: new Map([
          ['l1', makeLeaf('l1', '父论点', '父论点')],
          ['l2', makeLeaf('l2', '子证据', '子证据')]
        ])
      });
      expect(proj.edges.some((e) => e.sourceId === 'folio:f2' && e.targetId === 'place:p1')).toBe(true);
      expect(proj.edges.some((e) => e.sourceId === 'place:p1' && e.targetId === 'place:p2')).toBe(true);
    }
  });

  it('reconstructs two-column academic PDF selections without column interleaving and joins soft hyphens', () => {
    const spans = [
      { text: 'Section 2: Spatial Synthesis', left: 100, top: 40, width: 400, height: 16 },
      { text: 'Left column first algo-', left: 50, top: 90, width: 200, height: 12 },
      { text: 'Right column second', left: 330, top: 90, width: 200, height: 12 },
      { text: 'rithm sentence.', left: 50, top: 106, width: 180, height: 12 },
      { text: 'argument continues.', left: 330, top: 106, width: 190, height: 12 }
    ];
    const reconstructed = reconstructPdfSelectionText(spans, 600);
    expect(reconstructed).toBe(
      [
        'Section 2: Spatial Synthesis',
        'Left column first algorithm sentence.',
        'Right column second argument continues.'
      ].join('\n')
    );
  });
});

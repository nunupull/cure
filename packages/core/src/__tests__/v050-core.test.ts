import { describe, expect, it } from 'vitest';
import {
  buildBacklinksIndex,
  compileManuscriptCitations,
  diffRevisionLines,
  embedBibMetaInHtml,
  expandMarkdownTransclusions,
  extractInlineCitations,
  extractMarkdownSectionSlice,
  extractSourceBibMeta,
  matchBibEntryToExistingSource,
  parseBibTeX,
  parseRis,
  projectDeskToMindmap,
  type Desk,
  type Leaf,
  type Placement,
  type Source,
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

function makeSource(id: string, title: string, overrides: Partial<Source> = {}): Source {
  return {
    id,
    kind: 'pdf',
    title,
    url: null,
    blobId: null,
    contentMd: '',
    contentHtml: '',
    excerpt: '',
    pageCount: 12,
    author: '',
    siteName: '',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    deletedAtHlc: null,
    ...overrides
  };
}

describe('v0.5.0 @cure/core transclusion, bibliography, diff & mindmap edge labels', () => {
  it('slices markdown sections, expands nested & diamond transclusions, and blocks A -> B -> A cycles', () => {
    const methodLeaf = makeLeaf(
      'l-method',
      '研究方法',
      [
        '# 研究方法',
        '总述。',
        '## 样本筛选',
        '保留 2018-2025 年平衡面板数据。',
        '```sql',
        '## 代码块内井号不应截断小节',
        'SELECT * FROM panel;',
        '```',
        '### 异常值处理',
        '采用 1% 缩尾。',
        '## 模型设定',
        '双向固定效应。'
      ].join('\n')
    );

    const slice = extractMarkdownSectionSlice(methodLeaf.contentMd, '样本筛选');
    expect(slice.found).toBe(true);
    expect(slice.markdown).toContain('SELECT * FROM panel;');
    expect(slice.markdown).toContain('采用 1% 缩尾。');
    expect(slice.markdown).not.toContain('双向固定效应。');

    // Diamond reuse: synth embeds branch1 and branch2, both embed的研究方法#模型设定
    const branch1 = makeLeaf('l-b1', '分支一', '前置一：\n\n![[研究方法#模型设定]]');
    const branch2 = makeLeaf('l-b2', '分支二', '前置二：\n\n![[研究方法#模型设定]]');
    const synth = makeLeaf(
      'l-synth',
      '综述',
      '![[分支一]]\n\n![[分支二]]\n\n`![[代码内不展开]]`'
    );

    const expandedDiamond = expandMarkdownTransclusions(
      synth.contentMd,
      [methodLeaf, branch1, branch2, synth],
      { currentLeafId: synth.id, shiftHeadings: 1 }
    );
    expect(expandedDiamond.match(/双向固定效应/g)).toHaveLength(2);
    expect(expandedDiamond).toContain('`![[代码内不展开]]`');

    // Cycle guard: cycleA -> cycleB -> cycleA
    const cycleA = makeLeaf('l-ca', '甲卡', '甲内容\n\n![[乙卡]]');
    const cycleB = makeLeaf('l-cb', '乙卡', '乙内容\n\n![[甲卡]]');
    const expandedCycle = expandMarkdownTransclusions(cycleA.contentMd, [cycleA, cycleB], {
      currentLeafId: cycleA.id
    });
    expect(expandedCycle).toContain('乙内容');
    expect(expandedCycle).toContain('已跳过循环嵌入：甲卡');

    const graph = buildBacklinksIndex([methodLeaf, branch1]);
    expect(graph.incomingTransclusions.get('l-method')).toHaveLength(1);
    expect(graph.incomingTransclusions.get('l-method')?.[0]?.section).toBe('模型设定');
  });

  it('parses BibTeX & RIS, embeds Schema v5 bib metadata, and compiles GB/T 7714 & APA 7 bibliographies', () => {
    const bibRaw = `
      @article{smith2024spatial,
        title = {Spatial Synthesis for {Long-Form} Academic Writing},
        author = {Smith, John A. and Doe, Jane},
        journal = {Journal of Knowledge Systems},
        year = {2024},
        volume = {18},
        number = {3},
        pages = {101--124},
        doi = {10.1000/jks.2024.03}
      }
    `;
    const risRaw = [
      'TY  - JOUR',
      'ID  - wang2025canvas',
      'TI  - 非线性白板与连续长文双向投影机制研究',
      'AU  - 王明',
      'AU  - 李华',
      'JO  - 软件学报',
      'PY  - 2025/04',
      'VL  - 36',
      'IS  - 4',
      'SP  - 880',
      'EP  - 896',
      'DO  - 10.13328/j.cnki.jos.007123',
      'ER  - '
    ].join('\n');

    const parsedBib = parseBibTeX(bibRaw);
    expect(parsedBib).toHaveLength(1);
    expect(parsedBib[0]).toMatchObject({
      citekey: 'smith2024spatial',
      year: '2024',
      volume: '18',
      issue: '3',
      pages: '101–124',
      doi: '10.1000/jks.2024.03'
    });

    const parsedRis = parseRis(risRaw);
    expect(parsedRis).toHaveLength(1);
    expect(parsedRis[0]).toMatchObject({
      citekey: 'wang2025canvas',
      year: '2025',
      pages: '880–896'
    });

    const existingPdf = makeSource('src-1', 'Spatial Synthesis for Long-Form Academic Writing.pdf');
    expect(matchBibEntryToExistingSource(parsedBib[0]!, [existingPdf])?.id).toBe('src-1');

    const s1 = makeSource('src-1', parsedBib[0]!.title, {
      author: parsedBib[0]!.authorText,
      contentHtml: embedBibMetaInHtml('', parsedBib[0]!)
    });
    const s2 = makeSource('src-2', parsedRis[0]!.title, {
      author: parsedRis[0]!.authorText,
      contentHtml: embedBibMetaInHtml('', parsedRis[0]!)
    });
    expect(extractSourceBibMeta(s1).citekey).toBe('smith2024spatial');

    const md = '已有研究表明空间综合可显著降低认知负荷 [@smith2024spatial, p. 108; @wang2025canvas]，邮箱 `a@b.com` 不误判。';
    expect(extractInlineCitations(md)).toHaveLength(1);

    const gbt = compileManuscriptCitations([md], [s1, s2], 'gbt7714');
    expect(gbt.entries).toHaveLength(2);
    expect(gbt.transformMarkdown(md)).toContain('[1, p. 108; 2]');
    expect(gbt.formatBibliographyMarkdown()).toContain('[1] Smith John A., Doe Jane.');
    expect(gbt.formatBibliographyMarkdown()).toContain('[2] 王明, 李华.');

    const apa = compileManuscriptCitations([md], [s1, s2], 'apa7');
    expect(apa.transformMarkdown(md)).toContain('(Smith & Doe, 2024, p. 108; 王明 & 李华, 2025)');
  });

  it('computes Myers O(ND) revision line diffs and exposes thread labels on Mindmap edges', () => {
    const diff = diffRevisionLines('第一行\n旧第二行\n第三行', '第一行\n新第二行\n补充行\n第三行');
    expect(diff.map((d) => `${d.type}:${d.text}`)).toEqual([
      'equal:第一行',
      'remove:旧第二行',
      'add:新第二行',
      'add:补充行',
      'equal:第三行'
    ]);

    const desk: Desk = {
      id: 'd1',
      title: '课题',
      flowMode: 'spatial',
      parentDeskId: null,
      viewport: { x: 0, y: 0, zoom: 1 },
      createdAt: 1,
      updatedAt: 1,
      deletedAtHlc: null
    };
    const p1: Placement = {
      id: 'p1',
      deskId: 'd1',
      leafId: 'l1',
      folioId: null,
      x: 0,
      y: 0,
      width: 240,
      height: 120,
      isAutoHeight: true,
      isFolded: false,
      tint: 'default',
      flowRole: 'body',
      orderKey: 'a0',
      bridgeNote: '',
      headingShift: 0,
      zIndex: 1,
      deletedAtHlc: null
    };
    const p2: Placement = { ...p1, id: 'p2', leafId: 'l2', x: 320, orderKey: 'a1' };
    const spine: Thread = {
      id: 't1',
      deskId: 'd1',
      kind: 'spine',
      fromType: 'placement',
      fromId: 'p1',
      fromSide: 'auto',
      toType: 'placement',
      toId: 'p2',
      toSide: 'auto',
      routeStyle: 'curve',
      label: '因果推导',
      tint: 'default',
      controlPoints: [],
      deletedAtHlc: null
    };

    const proj = projectDeskToMindmap({
      desk,
      folios: [],
      placements: [p1, p2],
      threads: [spine],
      leavesById: new Map([
        ['l1', makeLeaf('l1', '前提', '前提')],
        ['l2', makeLeaf('l2', '结论', '结论')]
      ])
    });
    const edge = proj.edges.find((e) => e.sourceId === 'place:p1' && e.targetId === 'place:p2');
    expect(edge?.label).toBe('因果推导');
    expect(edge?.threadId).toBe('t1');
  });
});

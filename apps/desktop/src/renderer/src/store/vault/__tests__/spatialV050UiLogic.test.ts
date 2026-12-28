import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api', () => ({
  isElectronEnv: false,
  desktopApi: {
    commitMutations: vi.fn().mockResolvedValue(undefined),
    saveYjsUpdate: vi.fn().mockResolvedValue(undefined),
    searchLeaves: vi.fn().mockResolvedValue([]),
    searchSources: vi.fn().mockResolvedValue([]),
    findLeafDesks: vi.fn().mockResolvedValue([]),
    loadAllLeaves: vi.fn().mockResolvedValue({ leaves: [], yjsStates: {} }),
    loadDeskEntities: vi.fn().mockResolvedValue({
      deskId: '',
      leaves: [],
      folios: [],
      placements: [],
      threads: [],
      inkStrokes: [],
      yjsStates: {}
    }),
    setNativeTheme: vi.fn().mockResolvedValue(undefined)
  }
}));

import {
  estimateThreadLabelWidth,
  extractSourceBibMeta,
  routeThread
} from '@cure/core';
import {
  filterPaletteSearchResults,
  parseSearchQueryFacets,
  tokenizeHighlightedSnippet
} from '../../../components/desk/commandSearchUtils';
import {
  applyBlockExtractionToJournalMarkdown,
  parseDaybookExtractableBlocks,
  placeExistingLeafSmartlyOnDesk,
  spawnExtractedCardFromDaybook,
  syncDaybookBlockReplacementIntoYDoc
} from '../../../components/daybook/daybookExtractUtils';
import { undoStack, useVaultStore } from '../../vaultStore';
import { ydocHub } from '../../ydocHub';
import { importBibliographyEntriesIntoVault } from '../readingSourceActions';

describe('v0.5.0 spatial-core UI & vault logic', () => {
  beforeEach(() => {
    undoStack.clear();
    useVaultStore.setState({
      ready: true,
      allLeavesLoaded: true,
      leaves: new Map(),
      desks: new Map(),
      folios: new Map(),
      placements: new Map(),
      threads: new Map(),
      sources: new Map(),
      annotations: new Map(),
      inkStrokes: new Map(),
      placementIdsByDesk: new Map(),
      folioIdsByDesk: new Map(),
      threadIdsByDesk: new Map(),
      placementIdsByLeaf: new Map(),
      annotationIdsBySource: new Map(),
      inkStrokeIdsByDesk: new Map()
    });
  });

  it('parses Ctrl+K search facets (#父/子, is:pdf, is:unplaced) and tokenizes FTS [[...]] highlights', () => {
    const facets = parseSearchQueryFacets('面板数据 #课题/实证 is:unplaced is:pdf');
    expect(facets.textQuery).toBe('面板数据');
    expect(facets.tagFilters).toEqual(['课题/实证']);
    expect(facets.onlyPdf).toBe(true);
    expect(facets.onlyUnplaced).toBe(true);
    expect(facets.hasFacets).toBe(true);

    const segs = tokenizeHighlightedSnippet('基于[[面板数据]]构建[[固定效应]]模型');
    expect(segs).toEqual([
      { text: '基于', highlighted: false },
      { text: '面板数据', highlighted: true },
      { text: '构建', highlighted: false },
      { text: '固定效应', highlighted: true },
      { text: '模型', highlighted: false }
    ]);

    const vs = useVaultStore.getState();
    const desk = vs.createDesk('主白板');
    const placed = vs.createLeafOnDesk(desk.id, {
      title: '已入板卡片',
      initialMd: '## 已入板卡片\n内容 #课题/实证',
      tags: ['课题/实证'],
      focus: false
    });
    const unplaced = vs.createStandaloneLeaf({
      title: '游离想法',
      initialMd: '## 游离想法\n待整理 #课题/实证/子项',
      tags: ['课题/实证/子项']
    });
    const pdfSrc = vs.createSource({
      kind: 'pdf',
      title: '双重差分前沿综述.pdf',
      pageCount: 28,
      author: '张明'
    });

    const cur = useVaultStore.getState();
    const unplacedFiltered = filterPaletteSearchResults({
      facets: parseSearchQueryFacets('#课题 is:unplaced'),
      ftsLeafHits: [],
      ftsSourceHits: [],
      leaves: cur.leaves,
      sources: cur.sources,
      placements: cur.placements,
      placementIdsByLeaf: cur.placementIdsByLeaf,
      scope: 'global',
      activeDeskId: desk.id
    });
    expect(unplacedFiltered.leafHits.map((h) => h.leafId)).toEqual([unplaced.id]);
    expect(unplacedFiltered.leafHits.some((h) => h.leafId === placed.leaf.id)).toBe(false);

    const pdfFiltered = filterPaletteSearchResults({
      facets: parseSearchQueryFacets('is:pdf'),
      ftsLeafHits: [],
      ftsSourceHits: [],
      leaves: cur.leaves,
      sources: cur.sources,
      placements: cur.placements,
      placementIdsByLeaf: cur.placementIdsByLeaf,
      scope: 'global',
      activeDeskId: desk.id
    });
    expect(pdfFiltered.sourceHits.map((s) => s.sourceId)).toEqual([pdfSrc.id]);
  });

  it('extracts Daybook sections into non-overlapping desk cards and syncs [[新卡片]] into live Y.Doc', async () => {
    const vs = useVaultStore.getState();
    const desk = vs.createDesk('课题推演');
    const daybook = vs.getOrCreateDaybookLeaf('2026-12-28');
    const initialJournal = [
      '# 2026-12-28',
      '',
      '- 晨间阅读随记：检验平行趋势稳健性',
      '',
      '## 异质性机制假设',
      '中小样本下传导路径显著增强，需要单独建卡对比。',
      '',
      '## 待办清单',
      '- 补充安慰剂检验图表'
    ].join('\n');
    vs.updateLeafMeta(daybook.id, {
      contentMd: initialJournal,
      plainText: initialJournal
    });

    // Seed live Y.Doc as if CureEditor mounted on DaybookView
    const Y = await ydocHub.loadYjs();
    const managed = ydocHub.getOrCreate(daybook.id, Y);
    const frag = managed.doc.getXmlFragment('content');
    managed.doc.transact(() => {
      const h1 = new Y.XmlElement('heading');
      h1.setAttribute('level', '1');
      h1.insert(0, [new Y.XmlText('2026-12-28')]);

      const h2a = new Y.XmlElement('heading');
      h2a.setAttribute('level', '2');
      h2a.insert(0, [new Y.XmlText('异质性机制假设')]);

      const pBody = new Y.XmlElement('paragraph');
      pBody.insert(0, [new Y.XmlText('中小样本下传导路径显著增强，需要单独建卡对比。')]);

      const h2b = new Y.XmlElement('heading');
      h2b.setAttribute('level', '2');
      h2b.insert(0, [new Y.XmlText('待办清单')]);

      frag.insert(0, [h1, h2a, pBody, h2b]);
    });
    ydocHub.markHasBinaryHistory(daybook.id, Y);

    const blocks = parseDaybookExtractableBlocks(initialJournal);
    const targetSection = blocks.find((b) => b.label === '异质性机制假设');
    expect(targetSection).toBeDefined();

    const spawned = spawnExtractedCardFromDaybook({
      activeDeskId: desk.id,
      daybookIso: '2026-12-28',
      rawExtractedMd: targetSection!.rawMarkdown
    });
    expect(spawned.cardTitle).toBe('异质性机制假设');
    expect(spawned.placement?.deskId).toBe(desk.id);

    const updatedMd = applyBlockExtractionToJournalMarkdown(
      initialJournal,
      targetSection!,
      spawned.cardTitle
    );
    expect(updatedMd).toContain('## 异质性机制假设\n\n- [[异质性机制假设]]');
    expect(updatedMd).not.toContain('中小样本下传导路径显著增强');

    await syncDaybookBlockReplacementIntoYDoc(
      daybook.id,
      targetSection!,
      spawned.cardTitle,
      updatedMd
    );
    expect(useVaultStore.getState().leaves.get(daybook.id)?.contentMd).toContain(
      '[[异质性机制假设]]'
    );

    // Smart placement avoids stacking on top of the first card
    const otherLeaf = vs.createStandaloneLeaf({ title: '第二张动态卡', initialMd: '## 第二张动态卡' });
    const secondPlacement = placeExistingLeafSmartlyOnDesk(desk.id, otherLeaf.id);
    expect(secondPlacement).not.toBeNull();
    expect(
      secondPlacement!.x !== spawned.placement!.x || secondPlacement!.y !== spawned.placement!.y
    ).toBe(true);
  });

  it('routes bent curved threads through controlPoints[0] and enriches vault sources from BibTeX', () => {
    const waypoint = { id: 'cp-mid', x: 320, y: 40 };
    const routed = routeThread(
      { x: 100, y: 100, width: 120, height: 80 },
      { x: 420, y: 100, width: 120, height: 80 },
      'right',
      'left',
      'curve',
      [waypoint]
    );
    expect(routed.labelPoint).toEqual({ x: 320, y: 40 });
    expect(estimateThreadLabelWidth('支持')).toBeLessThan(estimateThreadLabelWidth('supports hypothesis'));

    const vs = useVaultStore.getState();
    const existingPdf = vs.createSource({
      kind: 'pdf',
      title: 'Spatial Synthesis in Local Knowledge Graphs.pdf',
      pageCount: 16
    });

    const bib = `
@article{chen2026spatial,
  title = {Spatial Synthesis in Local Knowledge Graphs},
  author = {Chen, Wei and Lin, Mei},
  journal = {Journal of Knowledge Tools},
  year = {2026},
  volume = {14},
  pages = {101--118},
  doi = {10.1000/jkt.2026.01}
}
@book{zhou2025method,
  title = {实证研究设计手册},
  author = {周航},
  publisher = {科学出版社},
  year = {2025}
}
`;
    const res = importBibliographyEntriesIntoVault(bib, 'library.bib');
    expect(res.enriched).toBe(1);
    expect(res.created).toBe(1);

    const enrichedPdf = useVaultStore.getState().sources.get(existingPdf.id)!;
    const extracted = extractSourceBibMeta(enrichedPdf);
    expect(extracted.citekey).toBe('chen2026spatial');
    expect(extracted.doi).toBe('10.1000/jkt.2026.01');
  });
});

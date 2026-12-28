import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api', () => ({
  isElectronEnv: false,
  desktopApi: {
    commitMutations: vi.fn().mockResolvedValue(undefined),
    searchLeaves: vi.fn().mockResolvedValue([]),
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

import { undoStack, useVaultStore } from '../../vaultStore';

describe('v0.4.0 vaultStore sliced domain actions', () => {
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

  it('resolves [[卡片#小节|别名]] via jumpToWikiLink without failing on #小节', async () => {
    const vs = useVaultStore.getState();
    const desk = vs.createDesk('主课题');
    vs.createLeafOnDesk(desk.id, {
      title: '研究方法',
      initialMd: '# 研究方法\n\n## 样本筛选\n采用面板数据。',
      focus: false
    });

    const ok = await useVaultStore.getState().jumpToWikiLink('[[研究方法#样本筛选|方法详见]]');
    expect(ok).toBe(true);
  });

  it('supports clone & synced reference duplication, internal thread cloning, and subdesk cycle blocking', async () => {
    const vs = useVaultStore.getState();
    const deskA = vs.createDesk('白板 A');
    const deskB = vs.createDesk('子白板 B');

    const c1 = vs.createLeafOnDesk(deskA.id, { x: 100, y: 100, initialMd: '## 论点一', focus: false });
    const c2 = vs.createLeafOnDesk(deskA.id, { x: 420, y: 100, initialMd: '## 论点二', focus: false });
    vs.createThread({
      deskId: deskA.id,
      kind: 'spine',
      fromType: 'placement',
      fromId: c1.placement.id,
      toType: 'placement',
      toId: c2.placement.id
    });

    // Clone onto deskB preserves relative delta and recreates internal spine thread with distinct Leaf IDs
    const cloned = await useVaultStore.getState().duplicatePlacementsOnDesk({
      targetDeskId: deskB.id,
      placementIds: [c1.placement.id, c2.placement.id],
      mode: 'clone',
      anchorWorld: { x: 500, y: 300 }
    });
    expect(cloned).toHaveLength(2);
    expect(cloned[0]!.leafId).not.toBe(c1.leaf.id);
    expect(cloned[1]!.x - cloned[0]!.x).toBe(320);
    const deskBThreads = [...(useVaultStore.getState().threadIdsByDesk.get(deskB.id) ?? [])];
    expect(deskBThreads).toHaveLength(1);

    // Reference mode shares the exact same underlying Leaf ID (`1 Leaf -> N Placements`)
    const refs = await useVaultStore.getState().duplicatePlacementsOnDesk({
      targetDeskId: deskB.id,
      placementIds: [c1.placement.id],
      mode: 'reference',
      offset: { dx: 40, dy: 40 }
    });
    expect(refs).toHaveLength(1);
    expect(refs[0]!.leafId).toBe(c1.leaf.id);

    // Sub-desk portal from deskA -> deskB cannot be pasted inside deskB (self/cycle guard)
    const portal = vs.createLeafOnDesk(deskA.id, {
      title: '子白板 B',
      kind: 'asset',
      widgetData: { assetType: 'subdesk', targetDeskId: deskB.id },
      focus: false
    });
    const blocked = await useVaultStore.getState().duplicatePlacementsOnDesk({
      targetDeskId: deskB.id,
      placementIds: [portal.placement.id],
      mode: 'reference'
    });
    expect(blocked).toHaveLength(0);
  });

  it('materializes visual PDF figure embeds at top level in sendAnnotationToDesk', () => {
    const vs = useVaultStore.getState();
    const desk = vs.createDesk('文献精读');
    const src = vs.createSource({ kind: 'pdf', title: 'Spatial Thinking 2026', pageCount: 18 });
    const sha = 'a'.repeat(64);
    const ann = vs.createAnnotation({
      sourceId: src.id,
      kind: 'pdf_area',
      page: 5,
      quote: `![第 5 页图表摘录](cure-blob://vault/${sha})\n\nFigure 2: Cognitive Offloading`,
      note: '关键架构图'
    });

    const res = useVaultStore.getState().sendAnnotationToDesk(ann.id, desk.id, 'body');
    expect(res).not.toBeNull();
    expect(res!.leaf.contentMd).toContain(`\n![第 5 页图表摘录](cure-blob://vault/${sha})\n` .trim());
    expect(res!.leaf.contentMd.startsWith(`![第 5 页图表摘录](cure-blob://vault/${sha})`)).toBe(true);
    expect(res!.leaf.contentMd).toContain('> Figure 2: Cognitive Offloading');
    expect(res!.leaf.contentMd).toContain('> ——《Spatial Thinking 2026》第 5 页');
    expect(res!.leaf.tags).toContain('图表');
  });

  it('applies and undoes bidirectional Mindmap reparenting transactionally', () => {
    const vs = useVaultStore.getState();
    const desk = vs.createDesk('大纲白板');
    const f1 = vs.createFolio(desk.id, { x: 40, y: 40, width: 400, height: 300 }, '第一章');
    const f2 = vs.createFolio(desk.id, { x: 500, y: 40, width: 400, height: 300 }, '第二章');
    const c1 = vs.createLeafOnDesk(desk.id, { x: 80, y: 100, folioId: f1.id, initialMd: '## 父节点', focus: false });
    const c2 = vs.createLeafOnDesk(desk.id, { x: 200, y: 100, folioId: f1.id, initialMd: '## 子节点', focus: false });
    vs.createThread({
      deskId: desk.id,
      kind: 'spine',
      fromType: 'placement',
      fromId: c1.placement.id,
      toType: 'placement',
      toId: c2.placement.id
    });

    const res = useVaultStore
      .getState()
      .applyMindmapReparent(desk.id, `place:${c1.placement.id}`, `folio:${f2.id}`);
    expect(res.ok).toBe(true);
    expect(useVaultStore.getState().placements.get(c1.placement.id)?.folioId).toBe(f2.id);
    expect(useVaultStore.getState().placements.get(c2.placement.id)?.folioId).toBe(f2.id);

    undoStack.undo();
    expect(useVaultStore.getState().placements.get(c1.placement.id)?.folioId).toBe(f1.id);
    expect(useVaultStore.getState().placements.get(c2.placement.id)?.folioId).toBe(f1.id);
  });
});

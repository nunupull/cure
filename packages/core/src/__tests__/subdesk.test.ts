import { describe, expect, it } from 'vitest';
import {
  assembleManuscriptMarkdown,
  buildSubDeskPortalMarkdown,
  buildSubDeskPortalPlainText,
  buildSubDeskPortalWidgetData,
  canEmbedSubDesk,
  collapsedFolioWidth,
  computeSmartPlacementPosition,
  computeSubDeskConstellation,
  extractSubDeskTargetId,
  filterLibraryLeaves,
  getLeafDeskAppearances,
  isSubDeskPortalLeaf,
  parseLeafAssetData,
  projectDeskToManuscript,
  resolveDeskBreadcrumbTrail,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type Thread
} from '../index';

function makeDesk(
  id: string,
  title: string,
  opts: Partial<Desk> = {}
): Desk {
  return {
    id,
    title,
    flowMode: opts.flowMode ?? 'spatial',
    parentDeskId: opts.parentDeskId ?? null,
    viewport: opts.viewport ?? { x: 0, y: 0, zoom: 0.9 },
    createdAt: opts.createdAt ?? 1000,
    updatedAt: opts.updatedAt ?? 1000,
    deletedAtHlc: opts.deletedAtHlc ?? null
  };
}

function makeLeaf(
  id: string,
  title: string,
  contentMd = `## ${title}\n\n正文段落。`,
  opts: Partial<Leaf> = {}
): Leaf {
  return {
    id,
    title,
    plainText: opts.plainText ?? `${title}\n正文段落。`,
    contentMd,
    tags: opts.tags ?? [],
    status: opts.status ?? 'note',
    sourceId: null,
    sourcePage: null,
    sourceAnnotationId: null,
    daybookDate: null,
    createdBy: 'user',
    kind: opts.kind ?? 'note',
    widgetCode: '',
    widgetData: opts.widgetData ?? {},
    createdAt: opts.createdAt ?? 1000,
    updatedAt: opts.updatedAt ?? 1000,
    deletedAtHlc: opts.deletedAtHlc ?? null
  };
}

function makePortalLeaf(
  id: string,
  targetDeskId: string,
  title = '子课题',
  opts: Partial<Leaf> = {}
): Leaf {
  return makeLeaf(id, title, buildSubDeskPortalMarkdown(title, '阶段拆解'), {
    kind: 'asset',
    plainText: buildSubDeskPortalPlainText(title, '阶段拆解'),
    widgetData: buildSubDeskPortalWidgetData({ targetDeskId, caption: '阶段拆解' }),
    ...opts
  });
}

function makeFolio(
  id: string,
  deskId: string,
  title: string,
  opts: Partial<Folio> = {}
): Folio {
  return {
    id,
    deskId,
    parentFolioId: opts.parentFolioId ?? null,
    title,
    tint: opts.tint ?? 'default',
    x: opts.x ?? 40,
    y: opts.y ?? 40,
    width: opts.width ?? 760,
    height: opts.height ?? 420,
    isCollapsed: opts.isCollapsed ?? false,
    orderKey: opts.orderKey ?? 'a0',
    zIndex: opts.zIndex ?? 1,
    deletedAtHlc: opts.deletedAtHlc ?? null
  };
}

function makePlacement(
  id: string,
  deskId: string,
  leafId: string,
  opts: Partial<Placement> = {}
): Placement {
  return {
    id,
    deskId,
    leafId,
    folioId: opts.folioId ?? null,
    x: opts.x ?? 100,
    y: opts.y ?? 120,
    width: opts.width ?? 300,
    height: opts.height ?? 180,
    isAutoHeight: opts.isAutoHeight ?? true,
    isFolded: opts.isFolded ?? false,
    tint: opts.tint ?? 'default',
    flowRole: opts.flowRole ?? 'body',
    orderKey: opts.orderKey ?? 'a0',
    bridgeNote: opts.bridgeNote ?? '',
    headingShift: opts.headingShift ?? 0,
    zIndex: opts.zIndex ?? 10,
    deletedAtHlc: opts.deletedAtHlc ?? null
  };
}

describe('Sub-Board Portal serialization & cycle guard', () => {
  it('round-trips sub-board portal widgetData through parseLeafAssetData and rejects malformed entries', () => {
    const raw = buildSubDeskPortalWidgetData({
      targetDeskId: '  desk-sub-01  ',
      caption: '  实验记录汇总  '
    });
    const parsed = parseLeafAssetData(raw);
    expect(parsed).toEqual({
      assetType: 'subdesk',
      targetDeskId: 'desk-sub-01',
      formatLabel: '子白板',
      caption: '实验记录汇总'
    });

    const portalLeaf = makePortalLeaf('leaf-p1', 'desk-sub-01', '实验分板');
    expect(isSubDeskPortalLeaf(portalLeaf)).toBe(true);
    expect(extractSubDeskTargetId(portalLeaf)).toBe('desk-sub-01');

    // Note leaves or missing targetDeskId must not masquerade as portals
    const normalNote = makeLeaf('leaf-n1', '普通卡片', '## 普通卡片', {
      kind: 'note',
      widgetData: raw
    });
    expect(isSubDeskPortalLeaf(normalNote)).toBe(false);
    expect(extractSubDeskTargetId(normalNote)).toBeNull();

    const brokenPortal = makeLeaf('leaf-bad', '残缺入口', '## 残缺入口', {
      kind: 'asset',
      widgetData: { assetType: 'subdesk', targetDeskId: '   ' }
    });
    expect(isSubDeskPortalLeaf(brokenPortal)).toBe(false);
    expect(() => buildSubDeskPortalWidgetData({ targetDeskId: '   ' })).toThrow();
  });

  it('blocks direct self-embedding, 2-hop, and multi-hop DAG cycles while permitting valid diamond reuse', () => {
    const deskA = makeDesk('desk-a', '总课题 A', { createdAt: 100 });
    const deskB = makeDesk('desk-b', '子课题 B', { createdAt: 200 });
    const deskC = makeDesk('desk-c', '子课题 C', { createdAt: 300 });
    const deskD = makeDesk('desk-d', '底层专题 D', { createdAt: 400 });
    const desks = [deskA, deskB, deskC, deskD];

    const portalB = makePortalLeaf('portal-b', 'desk-b');
    const portalC = makePortalLeaf('portal-c', 'desk-c');
    const portalD = makePortalLeaf('portal-d', 'desk-d');
    const leavesById = new Map<string, Leaf>([
      [portalB.id, portalB],
      [portalC.id, portalC],
      [portalD.id, portalD]
    ]);

    // Build diamond DAG: A -> B, A -> C, B -> D, C -> D
    const placements: Placement[] = [
      makePlacement('pl-ab', 'desk-a', portalB.id),
      makePlacement('pl-ac', 'desk-a', portalC.id),
      makePlacement('pl-bd', 'desk-b', portalD.id)
    ];

    // Diamond edge C -> D is acyclic and must be allowed
    expect(
      canEmbedSubDesk({
        hostDeskId: 'desk-c',
        targetDeskId: 'desk-d',
        desks,
        placements,
        leavesById
      })
    ).toEqual({ ok: true });
    placements.push(makePlacement('pl-cd', 'desk-c', portalD.id));

    // Direct self-loop: B -> B
    const selfRes = canEmbedSubDesk({
      hostDeskId: 'desk-b',
      targetDeskId: 'desk-b',
      desks,
      placements,
      leavesById
    });
    expect(selfRes).toEqual({
      ok: false,
      reason: 'self',
      cyclePath: ['desk-b', 'desk-b']
    });

    // 2-hop cycle: B -> A (since A -> B exists)
    const twoHop = canEmbedSubDesk({
      hostDeskId: 'desk-b',
      targetDeskId: 'desk-a',
      desks,
      placements,
      leavesById
    });
    expect(twoHop.ok).toBe(false);
    if (!twoHop.ok) {
      expect(twoHop.reason).toBe('cycle');
      expect(twoHop.cyclePath).toEqual(['desk-b', 'desk-a', 'desk-b']);
    }

    // 3-hop cycle: D -> A (since A -> B -> D)
    const threeHop = canEmbedSubDesk({
      hostDeskId: 'desk-d',
      targetDeskId: 'desk-a',
      desks,
      placements,
      leavesById
    });
    expect(threeHop.ok).toBe(false);
    if (!threeHop.ok) {
      expect(threeHop.reason).toBe('cycle');
      expect(threeHop.cyclePath[0]).toBe('desk-d');
      expect(threeHop.cyclePath[threeHop.cyclePath.length - 1]).toBe('desk-d');
    }

    // Soft-deleting B->D and C->D breaks D's incoming ancestry so D -> A becomes valid!
    const afterRemoval = placements.map((p) =>
      p.id === 'pl-bd' || p.id === 'pl-cd' ? { ...p, deletedAtHlc: '2026-01-01T00:00:00.000Z-0001-dev' } : p
    );
    expect(
      canEmbedSubDesk({
        hostDeskId: 'desk-d',
        targetDeskId: 'desk-a',
        desks,
        placements: afterRemoval,
        leavesById
      })
    ).toEqual({ ok: true });
  });

  it('resolves breadcrumbs accurately across multi-parent portals, unrelated tabs, and corrupt cyclic parentDeskId', () => {
    const deskRoot = makeDesk('desk-root', '研究总览', { createdAt: 10 });
    const deskBranch1 = makeDesk('desk-b1', '理论框架', { createdAt: 20 });
    const deskBranch2 = makeDesk('desk-b2', '实证分析', { createdAt: 30 });
    const deskShared = makeDesk('desk-shared', '数据样本库', { createdAt: 40 });
    const deskSolo = makeDesk('desk-solo', '独立读书笔记', { createdAt: 50 });

    const pB1 = makePortalLeaf('lp-b1', 'desk-b1');
    const pB2 = makePortalLeaf('lp-b2', 'desk-b2');
    const pShared = makePortalLeaf('lp-sh', 'desk-shared');

    const desksById = new Map(
      [deskRoot, deskBranch1, deskBranch2, deskShared, deskSolo].map((d) => [d.id, d])
    );
    const leavesById = new Map([pB1, pB2, pShared].map((l) => [l.id, l]));
    const placements = [
      makePlacement('p1', 'desk-root', pB1.id),
      makePlacement('p2', 'desk-root', pB2.id),
      makePlacement('p3', 'desk-b1', pShared.id),
      makePlacement('p4', 'desk-b2', pShared.id)
    ];

    // Navigating via Branch 2 remembers Branch 2 and prepends Root automatically
    const viaBranch2 = resolveDeskBreadcrumbTrail({
      activeDeskId: 'desk-shared',
      navigationTrail: ['desk-b2', 'desk-shared'],
      desksById,
      placements,
      leavesById
    });
    expect(viaBranch2.map((d) => d.title)).toEqual(['研究总览', '实证分析', '数据样本库']);

    // Switching directly to desk-shared without navigationTrail resolves deterministically via earliest parent (Branch 1)
    const coldOpen = resolveDeskBreadcrumbTrail({
      activeDeskId: 'desk-shared',
      desksById,
      placements,
      leavesById
    });
    expect(coldOpen.map((d) => d.title)).toEqual(['研究总览', '理论框架', '数据样本库']);

    // Switching to an unrelated top-level tab returns single-element trail (hiding breadcrumb bar)
    const onSolo = resolveDeskBreadcrumbTrail({
      activeDeskId: 'desk-solo',
      navigationTrail: ['desk-root', 'desk-b2', 'desk-shared'],
      desksById,
      placements,
      leavesById
    });
    expect(onSolo.map((d) => d.id)).toEqual(['desk-solo']);

    // Dirty/corrupt cyclic parentDeskId in database never infinite-loops
    const cyc1 = makeDesk('cyc-1', '环 A', { parentDeskId: 'cyc-2' });
    const cyc2 = makeDesk('cyc-2', '环 B', { parentDeskId: 'cyc-1' });
    const cycTrail = resolveDeskBreadcrumbTrail({
      activeDeskId: 'cyc-1',
      desksById: new Map([
        ['cyc-1', cyc1],
        ['cyc-2', cyc2]
      ]),
      placements: [],
      leavesById: new Map()
    });
    expect(cycTrail.map((d) => d.id)).toEqual(['cyc-2', 'cyc-1']);
  });

  it('computes uniform mini-constellation coordinates and counts cards inside collapsed folios', () => {
    const fCollapsed = makeFolio('f1', 'desk-b', '折叠章节', {
      x: 40,
      y: 40,
      width: 900,
      height: 500,
      isCollapsed: true
    });
    const fOpen = makeFolio('f2', 'desk-b', '展开章节', {
      x: 40,
      y: 160,
      width: 600,
      height: 320,
      isCollapsed: false
    });
    const l1 = makeLeaf('l1', '隐藏卡');
    const l2 = makeLeaf('l2', '可见卡');
    const leavesById = new Map([
      [l1.id, l1],
      [l2.id, l2]
    ]);
    const placements = [
      makePlacement('p-hidden', 'desk-b', 'l1', { folioId: 'f1', x: 80, y: 90 }),
      makePlacement('p-vis', 'desk-b', 'l2', { folioId: 'f2', x: 100, y: 220, flowRole: 'aside' })
    ];

    const constellation = computeSubDeskConstellation({
      folios: [fCollapsed, fOpen],
      placements,
      leavesById
    });
    expect(constellation.cardCount).toBe(2);
    expect(constellation.sectionCount).toBe(2);
    expect(constellation.folios).toHaveLength(2);
    // Hidden member card inside collapsed f1 is tucked into f1, while f2's card renders
    expect(constellation.cards).toHaveLength(1);
    expect(constellation.cards[0]?.isAside).toBe(true);
    expect(collapsedFolioWidth(fCollapsed)).toBe(320);
    expect(collapsedFolioWidth(fOpen)).toBe(600);
  });
});

describe('Atomic Card Multi-Board Reuse, Collapsible Folio Invariants & Unplaced Filtering', () => {
  it('projects 1 Leaf across multiple boards independently and keeps flow.ts manuscript 100% intact when Folios collapse', () => {
    const sharedLeaf = makeLeaf(
      'leaf-atomic',
      '核心实证发现',
      '## 核心实证发现\n\n样本在三组对照实验中均呈现显著收敛。'
    );
    const introLeaf = makeLeaf('leaf-intro', '背景引言', '## 背景引言\n\n问题定义与假设。');
    const asideLeaf = makeLeaf('leaf-aside', '方法学附注', '误差区间控制在 1.2% 以内。');

    const deskOverview = makeDesk('desk-overview', '课题总览', { flowMode: 'spatial', createdAt: 10 });
    const deskPaper = makeDesk('desk-paper', '论文初稿', { flowMode: 'curated', createdAt: 20 });

    const folioExpanded = makeFolio('folio-sec1', deskOverview.id, '第一章 · 核心证据', {
      x: 40,
      y: 40,
      width: 820,
      height: 420,
      isCollapsed: false
    });
    const folioPaperCollapsed = makeFolio('folio-p1', deskPaper.id, '论文核心章节', {
      x: 40,
      y: 40,
      width: 820,
      height: 420,
      isCollapsed: true
    });

    // Same `sharedLeaf.id` placed as body on deskOverview AND as body with custom bridgeNote on deskPaper
    const placements: Placement[] = [
      makePlacement('pl-ov-1', deskOverview.id, introLeaf.id, {
        folioId: folioExpanded.id,
        x: 60,
        y: 100,
        orderKey: 'a0'
      }),
      makePlacement('pl-ov-shared', deskOverview.id, sharedLeaf.id, {
        folioId: folioExpanded.id,
        x: 420,
        y: 100,
        flowRole: 'body',
        orderKey: 'a1'
      }),
      makePlacement('pl-ov-aside', deskOverview.id, asideLeaf.id, {
        folioId: folioExpanded.id,
        x: 420,
        y: 310,
        flowRole: 'aside',
        orderKey: 'a2'
      }),
      makePlacement('pl-paper-shared', deskPaper.id, sharedLeaf.id, {
        folioId: folioPaperCollapsed.id,
        x: 120,
        y: 120,
        flowRole: 'body',
        bridgeNote: '承接上文理论推导：',
        orderKey: 'a0'
      })
    ];
    const threads: Thread[] = [];
    const leavesById = new Map<string, Leaf>([
      [sharedLeaf.id, sharedLeaf],
      [introLeaf.id, introLeaf],
      [asideLeaf.id, asideLeaf]
    ]);

    // 1. Check multi-board appearances for sharedLeaf
    const desksById = new Map([
      [deskOverview.id, deskOverview],
      [deskPaper.id, deskPaper]
    ]);
    const foliosById = new Map([
      [folioExpanded.id, folioExpanded],
      [folioPaperCollapsed.id, folioPaperCollapsed]
    ]);
    const appearances = getLeafDeskAppearances({
      leafId: sharedLeaf.id,
      placements,
      desksById,
      foliosById
    });
    expect(appearances.map((a) => [a.deskTitle, a.folioTitle])).toEqual([
      ['课题总览', '第一章 · 核心证据'],
      ['论文初稿', '论文核心章节']
    ]);

    // 2. Collapsing folioExpanded on deskOverview MUST produce 100% identical ManuscriptProjection & Markdown
    const projExpanded = projectDeskToManuscript({
      desk: deskOverview,
      placements,
      folios: [folioExpanded],
      threads,
      leavesById
    });
    const projCollapsed = projectDeskToManuscript({
      desk: deskOverview,
      placements,
      folios: [{ ...folioExpanded, isCollapsed: true }],
      threads,
      leavesById
    });
    expect(projCollapsed.chapters.map((c) => c.title)).toEqual(
      projExpanded.chapters.map((c) => c.title)
    );
    expect(projCollapsed.flatBody.map((b) => b.leaf.id)).toEqual([introLeaf.id, sharedLeaf.id]);
    expect(projCollapsed.flatBody[1]?.asides.map((a) => a.leaf.id)).toEqual([asideLeaf.id]);
    expect(projCollapsed.totalCjkChars).toBe(projExpanded.totalCjkChars);
    expect(
      assembleManuscriptMarkdown(projCollapsed, { includeFrontmatter: false })
    ).toBe(assembleManuscriptMarkdown(projExpanded, { includeFrontmatter: false }));

    // 3. Editing the single underlying `sharedLeaf` updates BOTH whiteboards' manuscript projections simultaneously!
    const editedShared: Leaf = {
      ...sharedLeaf,
      title: '核心实证发现（终稿修订）',
      contentMd: '## 核心实证发现（终稿修订）\n\n新增第四组跨样本鲁棒性检验。',
      plainText: '核心实证发现（终稿修订）\n新增第四组跨样本鲁棒性检验。',
      updatedAt: 5000
    };
    leavesById.set(sharedLeaf.id, editedShared);

    const ovAfterEdit = projectDeskToManuscript({
      desk: deskOverview,
      placements,
      folios: [{ ...folioExpanded, isCollapsed: true }],
      threads,
      leavesById
    });
    const paperAfterEdit = projectDeskToManuscript({
      desk: deskPaper,
      placements,
      folios: [folioPaperCollapsed],
      threads,
      leavesById
    });
    expect(ovAfterEdit.flatBody[1]?.leaf.contentMd).toContain('新增第四组跨样本鲁棒性检验');
    expect(paperAfterEdit.flatBody[0]?.leaf.contentMd).toContain('新增第四组跨样本鲁棒性检验');
    expect(
      assembleManuscriptMarkdown(paperAfterEdit, { includeFrontmatter: false })
    ).toContain('*承接上文理论推导：*');
  });

  it('filters unplaced and multi-board leaves accurately while ignoring soft-deleted desks, placements, and portals', () => {
    const desk1 = makeDesk('d1', '白板一', { createdAt: 10 });
    const desk2 = makeDesk('d2', '白板二', { createdAt: 20 });
    const deskDeleted = makeDesk('d-del', '已删白板', {
      createdAt: 30,
      deletedAtHlc: '2026-01-01T00:00:00.000Z-0001-dev'
    });
    const desksById = new Map([
      [desk1.id, desk1],
      [desk2.id, desk2],
      [deskDeleted.id, deskDeleted]
    ]);

    const leafMulti = makeLeaf('l-multi', '跨板复用卡', '## 跨板复用卡', { updatedAt: 400 });
    const leafSingle = makeLeaf('l-single', '单板卡', '## 单板卡', { updatedAt: 300 });
    const leafUnplacedCapture = makeLeaf('l-inbox', '随手速记未入板', '## 随手速记未入板', {
      status: 'inbox',
      updatedAt: 500
    });
    const leafRemovedFromBoard = makeLeaf('l-removed', '从白板移除的卡', '## 从白板移除的卡', {
      updatedAt: 450
    });
    const leafOnlyOnDeletedDesk = makeLeaf('l-orphan', '原白板已删的孤儿卡', '## 原白板已删的孤儿卡', {
      updatedAt: 350
    });
    const portalLeaf = makePortalLeaf('l-portal', 'd2', '白板二入口', { updatedAt: 600 });
    const deletedLeaf = makeLeaf('l-del', '彻底删除的卡', '## 彻底删除的卡', {
      deletedAtHlc: '2026-01-01T00:00:00.000Z-0002-dev'
    });

    const leaves = [
      leafMulti,
      leafSingle,
      leafUnplacedCapture,
      leafRemovedFromBoard,
      leafOnlyOnDeletedDesk,
      portalLeaf,
      deletedLeaf
    ];
    const placements: Placement[] = [
      makePlacement('p1', 'd1', leafMulti.id),
      makePlacement('p2', 'd2', leafMulti.id),
      makePlacement('p3', 'd1', leafSingle.id),
      makePlacement('p-removed', 'd1', leafRemovedFromBoard.id, {
        deletedAtHlc: '2026-01-01T00:00:00.000Z-0003-dev'
      }),
      makePlacement('p-orphan', 'd-del', leafOnlyOnDeletedDesk.id),
      makePlacement('p-portal', 'd1', portalLeaf.id)
    ];

    const allRes = filterLibraryLeaves({ leaves, placements, desksById, mode: 'all' });
    expect(allRes.counts).toEqual({
      all: 5,
      unplaced: 3,
      multiBoard: 1
    });

    const unplacedRes = filterLibraryLeaves({ leaves, placements, desksById, mode: 'unplaced' });
    expect(unplacedRes.items.map((it) => it.leaf.id)).toEqual([
      'l-inbox',
      'l-removed',
      'l-orphan'
    ]);

    const queriedUnplaced = filterLibraryLeaves({
      leaves,
      placements,
      desksById,
      mode: 'unplaced',
      query: '速记'
    });
    expect(queriedUnplaced.items.map((it) => it.leaf.id)).toEqual(['l-inbox']);

    const multiRes = filterLibraryLeaves({ leaves, placements, desksById, mode: 'multi-board' });
    expect(multiRes.items.map((it) => it.leaf.id)).toEqual(['l-multi']);
    expect(multiRes.items[0]?.deskIds).toEqual(['d1', 'd2']);
  });

  it('staggers smart placement coordinates so consecutive placements never stack identically', () => {
    const existing: Placement[] = [];
    const coords: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < 4; i++) {
      const pos = computeSmartPlacementPosition({
        existingPlacements: existing,
        anchorX: 200,
        anchorY: 160
      });
      coords.push(pos);
      existing.push(makePlacement(`p-${i}`, 'd1', `l-${i}`, { x: pos.x, y: pos.y }));
    }
    const uniqueKeys = new Set(coords.map((c) => `${c.x},${c.y}`));
    expect(uniqueKeys.size).toBe(4);
  });
});

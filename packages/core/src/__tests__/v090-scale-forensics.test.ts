import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  VaultRelationIndex,
  buildBacklinksIndex,
  buildFtsMatchQuery,
  buildKnowledgeGraphProjection,
  buildKnowledgeGraphTopology,
  createGridForceLayoutStepper,
  findUnlinkedMentions,
  projectDeskToManuscript,
  projectKnowledgeGraphFromTopology,
  resolveWikiLinkLeaf,
  tokenizeForFts,
  type Desk,
  type Folio,
  type Leaf,
  type Placement,
  type Source,
  type Thread
} from '../index';

function makeLeaf(id: string, title: string, contentMd: string, extra?: Partial<Leaf>): Leaf {
  return {
    id,
    title,
    plainText: contentMd.replace(/[#*\[\]!`]/g, ''),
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

function makeDesk(id: string, title: string): Desk {
  return {
    id,
    title,
    flowMode: 'spatial',
    parentDeskId: null,
    viewport: { x: 0, y: 0, zoom: 1 },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    deletedAtHlc: null
  };
}

function makePlacement(id: string, deskId: string, leafId: string, x: number, y: number, extra?: Partial<Placement>): Placement {
  return {
    id,
    deskId,
    leafId,
    folioId: null,
    x,
    y,
    width: 280,
    height: 180,
    zIndex: 1,
    orderKey: 'a0',
    flowRole: 'body',
    isFolded: false,
    isAutoHeight: true,
    tint: 'default',
    bridgeNote: '',
    headingShift: 0,
    deletedAtHlc: null,
    ...extra
  };
}

function makeThread(
  id: string,
  deskId: string,
  fromId: string,
  toId: string,
  kind: 'spine' | 'reference' = 'spine',
  label = ''
): Thread {
  return {
    id,
    deskId,
    kind,
    fromType: 'placement',
    fromId,
    fromSide: 'auto',
    toType: 'placement',
    toId,
    toSide: 'auto',
    routeStyle: 'curve',
    label,
    tint: 'default',
    controlPoints: [],
    deletedAtHlc: null
  };
}

function measureMedianMs<T>(fn: () => T, runs = 5): { result: T; p50Ms: number } {
  let result = fn(); // 1 JIT warmup
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    result = fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return { result, p50Ms: samples[Math.floor(samples.length / 2)]! };
}

describe('v0.9.0 Scale & Physical-Floor Forensics (@cure/core)', () => {
  it('VaultRelationIndex matches buildBacklinksIndex & findUnlinkedMentions across incremental edits, renames, and tombstones', () => {
    const l1 = makeLeaf(
      'l1',
      '空间记忆模型',
      '# 空间记忆模型\n\n## 实验设计\n\n参见 [[双链检索协议#延迟预算|检索预算]] 与 ![[定量样本库]]，标签 #方法/实验。',
      { updatedAt: 100 }
    );
    const l2 = makeLeaf(
      'l2',
      '双链检索协议',
      '# 双链检索协议\n\n## 延迟预算\n\n本文讨论空间记忆模型在万卡规模下的表现，但代码块 `空间记忆模型` 不计入提及。',
      { tags: ['架构/索引'], updatedAt: 200 }
    );
    const l3 = makeLeaf(
      'l3',
      '定量样本库',
      '# 定量样本库\n\n包含未创建引用 [[待补充卡片]] 以及对 空间记忆模型 的二次讨论。',
      { updatedAt: 300 }
    );

    const leaves = new Map<string, Leaf>([
      [l1.id, l1],
      [l2.id, l2],
      [l3.id, l3]
    ]);
    const rel = new VaultRelationIndex();
    rel.syncLeavesMap(leaves);

    const baseline = buildBacklinksIndex(leaves.values());
    for (const id of leaves.keys()) {
      const got = rel.getBacklinks(id);
      expect(got.incoming).toEqual(baseline.incoming.get(id) ?? []);
      expect(got.outgoing).toEqual(baseline.outgoing.get(id) ?? []);
      expect(got.incomingTransclusions).toEqual(baseline.incomingTransclusions.get(id) ?? []);
    }

    expect(rel.findUnlinkedMentions(l1)).toEqual(findUnlinkedMentions(l1, leaves.values()));
    expect(rel.resolveTitle('双链检索协议')?.id).toBe('l2');
    expect(rel.resolveTitle('L2')).toBeUndefined();
    expect(rel.resolveTitle('l2')?.id).toBe('l2');
    expect(rel.getLeafHeadings('l1')).toEqual(['空间记忆模型', '实验设计']);
    expect(rel.getAllTags()).toEqual(['方法', '方法/实验', '架构', '架构/索引']);

    // 1. Prose-only edit without link changes must not bump graphRevision
    const graphRevBeforeProse = rel.getGraphRevision();
    const l2ProseEdited = { ...l2, contentMd: `${l2.contentMd}\n补充一段普通正文。`, updatedAt: 250 };
    const leaves2 = new Map(leaves);
    leaves2.set('l2', l2ProseEdited);
    rel.syncLeavesMap(leaves2);
    expect(rel.getGraphRevision()).toBe(graphRevBeforeProse);

    // 2. Link edit updates backlinks surgically without directory rebuild
    const l2Linked = {
      ...l2ProseEdited,
      contentMd: `${l2ProseEdited.contentMd}\n新增反向引用 [[空间记忆模型]]。`,
      updatedAt: 260
    };
    const leaves3 = new Map(leaves2);
    leaves3.set('l2', l2Linked);
    rel.syncLeavesMap(leaves3);
    expect(rel.getBacklinks('l1').incoming.map((b) => b.sourceLeafId)).toContain('l2');

    // 3. Adding the previously unresolved card resolves l3's dangling [[待补充卡片]] link
    const l4 = makeLeaf('l4', '待补充卡片', '## 待补充卡片\n\n新正文 #新增标签', { updatedAt: 400 });
    const leaves4 = new Map(leaves3);
    leaves4.set('l4', l4);
    rel.syncLeavesMap(leaves4);
    expect(rel.getBacklinks('l4').incoming.map((b) => b.sourceLeafId)).toEqual(['l3']);
    expect(rel.getAllTags()).toContain('新增标签');

    // 4. Tombstoning l4 detaches incoming backlinks & removes orphaned tag
    const leaves5 = new Map(leaves4);
    leaves5.set('l4', { ...l4, deletedAtHlc: '1700000000500-0001-local' });
    rel.syncLeavesMap(leaves5);
    expect(rel.resolveTitle('待补充卡片')).toBeUndefined();
    expect(rel.getAllTags()).not.toContain('新增标签');
    expect(
      resolveWikiLinkLeaf(leaves5.values(), '双链检索协议#延迟预算', { relationIndex: rel }).leaf?.id
    ).toBe('l2');
  });

  it('handles 10,000-card single-card incremental sync & local/search KnowledgeGraph projection within physical-floor budget', () => {
    const desk = makeDesk('desk-0', '主课题白板');
    const source: Source = {
      id: 'src-0',
      kind: 'pdf',
      title: 'Spatial Synthesis Monograph (2025)',
      url: null,
      blobId: null,
      contentMd: '',
      contentHtml: '',
      excerpt: '',
      pageCount: 24,
      author: 'Lin, Chen',
      siteName: '2025',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deletedAtHlc: null
    };

    const leaves = new Map<string, Leaf>();
    const placements: Placement[] = [];
    const threads: Thread[] = [];

    for (let i = 0; i < 10_000; i++) {
      const id = `card-${i}`;
      const nextTarget = `卡片标题_${(i + 1) % 10_000}`;
      const md =
        i % 5 === 0
          ? `## 卡片标题_${i}\n\n关联 [[${nextTarget}]] #主题/分组${i % 25} 提及 卡片标题_42。`
          : `## 卡片标题_${i}\n\n常规研究段落 ${i} #分组${i % 25}`;
      leaves.set(
        id,
        makeLeaf(id, `卡片标题_${i}`, md, {
          sourceId: i % 50 === 0 ? source.id : null,
          updatedAt: 1_700_000_000_000 + i
        })
      );
      if (i < 1_000) {
        placements.push(makePlacement(`pl-${i}`, desk.id, id, (i % 25) * 320, Math.floor(i / 25) * 220));
      }
    }
    for (let i = 0; i < 2_000; i++) {
      threads.push(
        makeThread(
          `th-${i}`,
          desk.id,
          `pl-${i % 1_000}`,
          `pl-${(i * 7 + 3) % 1_000}`,
          i % 2 === 0 ? 'spine' : 'reference'
        )
      );
    }

    const rel = new VaultRelationIndex();
    rel.syncLeavesMap(leaves);

    // Single-card typing save among 10,000 cards
    const editedMap = new Map(leaves);
    const target42 = leaves.get('card-42')!;
    editedMap.set('card-42', {
      ...target42,
      contentMd: `${target42.contentMd}\n补充指向 [[卡片标题_99]] 的新线索。`,
      updatedAt: target42.updatedAt + 5_000
    });
    const { result: back42, p50Ms: syncDeltaMs } = measureMedianMs(() => {
      const m = new Map(leaves);
      m.set('card-42', {
        ...target42,
        contentMd: `${target42.contentMd}\n补充指向 [[卡片标题_99]] 的新线索。`,
        updatedAt: target42.updatedAt + 5_000
      });
      rel.syncLeavesMap(m);
      return rel.getBacklinks('card-42');
    });
    expect(back42.outgoing.some((o) => o.resolvedLeafId === 'card-99')).toBe(true);
    expect(syncDeltaMs).toBeLessThan(25);

    const topology = buildKnowledgeGraphTopology({
      leaves: editedMap.values(),
      desks: [desk],
      placements,
      threads,
      sources: [source],
      relationIndex: rel
    });

    const { result: localProj, p50Ms: localMs } = measureMedianMs(() =>
      projectKnowledgeGraphFromTopology(topology, {
        scope: 'local',
        focusNodeId: 'leaf:card-42',
        activeDeskId: desk.id,
        maxHops: 2,
        progressiveThreshold: 280
      })
    );
    expect(localProj.nodes.length).toBeGreaterThan(2);
    expect(localMs).toBeLessThan(25);

    const { result: searchProj, p50Ms: searchMs } = measureMedianMs(() =>
      projectKnowledgeGraphFromTopology(topology, {
        scope: 'global',
        searchQuery: '卡片标题_42',
        activeDeskId: desk.id,
        progressiveThreshold: 280
      })
    );
    expect(searchProj.nodes.some((n) => n.id === 'leaf:card-42')).toBe(true);
    expect(searchMs).toBeLessThan(25);

    // Progressive layout stepper on full 10,000+ node global projection
    const globalDeferred = projectKnowledgeGraphFromTopology(topology, {
      scope: 'global',
      activeDeskId: desk.id,
      progressiveThreshold: 600
    });
    expect(globalDeferred.needsProgressiveLayout).toBe(true);
    const stepper = createGridForceLayoutStepper(globalDeferred.nodes, globalDeferred.edges, 12);
    const step1 = stepper.step(6);
    expect(step1.done).toBe(false);
    const step2 = stepper.step(6);
    expect(step2.done).toBe(true);
    expect(Number.isFinite(step2.bounds.minX)).toBe(true);
    expect(Number.isFinite(step2.bounds.maxX)).toBe(true);
  });

  it('maintains exact buildKnowledgeGraphProjection parity across node/edge filter flags', () => {
    const desk = makeDesk('d1', '课题A');
    const l1 = makeLeaf('a', '概念甲', '[[概念乙]] #标签1/子项');
    const l2 = makeLeaf('b', '概念乙', '独立内容');
    const l3 = makeLeaf('c', '孤立卡', '无任何链接');
    const p1 = makePlacement('p1', 'd1', 'a', 0, 0);

    const direct = buildKnowledgeGraphProjection({
      leaves: [l1, l2, l3],
      desks: [desk],
      placements: [p1],
      threads: [],
      sources: [],
      options: { showTags: false, activeDeskId: 'd1' }
    });
    const rel = new VaultRelationIndex();
    rel.syncLeaves([l1, l2, l3]);
    const topo = buildKnowledgeGraphTopology({
      leaves: [l1, l2, l3],
      desks: [desk],
      placements: [p1],
      threads: [],
      sources: [],
      relationIndex: rel
    });
    const staged = projectKnowledgeGraphFromTopology(topo, { showTags: false, activeDeskId: 'd1' });

    expect(staged.nodes).toEqual(direct.nodes);
    expect(staged.edges).toEqual(direct.edges);
    expect(staged.counts).toEqual(direct.counts);
    expect(staged.edgeCounts).toEqual(direct.edgeCounts);
  });

  it('projects 1,000 loose cards & 2,000 spine/reference threads via MinHeap DAG in < 25ms with cycle & aside fidelity', () => {
    const desk = makeDesk('d-flow', '千卡手稿投影');
    const leavesById = new Map<string, Leaf>();
    const placements: Placement[] = [];
    const threads: Thread[] = [];
    const folios: Folio[] = [];

    for (let i = 0; i < 1_000; i++) {
      const lid = `fl-${i}`;
      leavesById.set(lid, makeLeaf(lid, `节_${i}`, `正文内容 ${i}`));
      placements.push(
        makePlacement(`fp-${i}`, desk.id, lid, (i % 20) * 320, Math.floor(i / 20) * 220, {
          flowRole: i >= 920 ? 'aside' : 'body'
        })
      );
    }
    // Forward spine DAG edges + reference aside anchors
    for (let i = 0; i < 1_600; i++) {
      const fromIdx = i % 919;
      const toIdx = Math.min(919, fromIdx + 1 + (i % 5));
      threads.push(makeThread(`sp-${i}`, desk.id, `fp-${fromIdx}`, `fp-${toIdx}`, 'spine'));
    }
    for (let i = 920; i < 1_000; i++) {
      threads.push(makeThread(`ref-${i}`, desk.id, `fp-${i}`, `fp-${i - 920}`, 'reference', '批注'));
    }

    const { result: proj, p50Ms: elapsedMs } = measureMedianMs(() =>
      projectDeskToManuscript({ desk, placements, folios, threads, leavesById })
    );

    expect(proj.flatBody).toHaveLength(920);
    expect(proj.hasSpineCycle).toBe(false);
    expect(proj.flatBody[0]?.asides).toHaveLength(1);
    expect(proj.flatBody[0]?.asides[0]?.relationLabel).toBe('批注');
    expect(elapsedMs).toBeLessThan(25);

    // Cycle safety check: inject back-edge fp-10 -> fp-0
    const cycleProj = projectDeskToManuscript({
      desk,
      placements: placements.slice(0, 12),
      folios,
      threads: [
        makeThread('c1', desk.id, 'fp-0', 'fp-5', 'spine'),
        makeThread('c2', desk.id, 'fp-5', 'fp-0', 'spine')
      ],
      leavesById
    });
    expect(cycleProj.hasSpineCycle).toBe(true);
    expect(cycleProj.flatBody).toHaveLength(12);
    expect(cycleProj.cyclePlacementIds).toEqual(expect.arrayContaining(['fp-0', 'fp-5']));
  });

  it('ranks contiguous CJK phrases above scattered characters in SQLite FTS5 without 1-char * wildcards', () => {
    const q = buildFtsMatchQuery('宣纸肌理');
    expect(q).toBe('("宣 纸 肌 理" OR ("宣" AND "纸" AND "肌" AND "理"))');
    expect(q).not.toContain('*');

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(
        `CREATE VIRTUAL TABLE search_fts USING fts5(leaf_id UNINDEXED, title, body, tokenize="unicode61 separators 'ㅤ'")`
      );
      const ins = db.prepare('INSERT INTO search_fts(leaf_id, title, body) VALUES (?, ?, ?)');
      ins.run(
        'scattered',
        tokenizeForFts('零散记录'),
        tokenizeForFts('宣城造纸工艺考察，肌纤维纹理观察记录')
      );
      ins.run(
        'exact-phrase',
        tokenizeForFts('材质实验'),
        tokenizeForFts('墨迹与宣纸肌理在微距镜头下的层次表现')
      );

      const hits = db
        .prepare(
          `SELECT leaf_id, bm25(search_fts, 0.0, 5.0, 1.0) AS rank
             FROM search_fts
            WHERE search_fts MATCH ?
            ORDER BY rank ASC`
        )
        .all(q!) as Array<{ leaf_id: string; rank: number }>;

      expect(hits.map((h) => h.leaf_id)).toEqual(['exact-phrase', 'scattered']);
    } finally {
      db.close();
    }
  });
});

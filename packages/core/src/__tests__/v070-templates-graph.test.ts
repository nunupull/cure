import { describe, expect, it } from 'vitest';
import {
  STARTER_CARD_TEMPLATES,
  STARTER_DESK_TEMPLATES,
  buildKnowledgeGraphProjection,
  buildSubDeskPortalWidgetData,
  extractDeskTemplate,
  instantiateDeskTemplate,
  projectDeskToManuscript,
  remapSeedDataIds,
  renderCardTemplateMarkdown,
  renderKnowledgeGraphToSvg
} from '../index';

describe('v0.7.0 Research Board & Card Templates, UUID Remapping & Knowledge Graph SVG/Edge Filters', () => {
  it('provides 4 academic card templates and 4 starter desk templates that project cleanly to manuscripts', () => {
    expect(STARTER_CARD_TEMPLATES.map((t) => t.title)).toEqual([
      '文献精读卡',
      '康奈尔笔记卡',
      '假设与证据卡',
      '实验记录卡'
    ]);
    for (const ct of STARTER_CARD_TEMPLATES) {
      expect(renderCardTemplateMarkdown(ct.id)?.markdown).toContain('## ');
      expect(ct.tags.length).toBeGreaterThan(0);
    }

    expect(STARTER_DESK_TEMPLATES.map((t) => t.title)).toEqual([
      '文献综述矩阵',
      '论点与反例推演',
      '论文分章大纲',
      '课题周复盘'
    ]);

    for (const dt of STARTER_DESK_TEMPLATES) {
      const seed = instantiateDeskTemplate(dt.id, { now: 1_735_000_000_000 });
      expect(seed.desk.id).not.toBe('tpl-desk-lit');
      expect(seed.folios.length).toBeGreaterThanOrEqual(2);
      expect(seed.leaves.length).toBeGreaterThanOrEqual(3);
      expect(seed.placements.every((p) => p.deskId === seed.desk.id)).toBe(true);
      expect(seed.folios.every((f) => f.deskId === seed.desk.id)).toBe(true);

      const leavesById = new Map(seed.leaves.map((l) => [l.id, l]));
      const proj = projectDeskToManuscript({
        desk: seed.desk,
        placements: seed.placements,
        folios: seed.folios,
        threads: seed.threads,
        leavesById
      });
      expect(proj.hasSpineCycle).toBe(false);
      expect(proj.flatBody.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('remaps all nested entity IDs without collisions and sanitizes self-referential sub-board portals', () => {
    const raw = STARTER_DESK_TEMPLATES[0]!.build(1_735_000_000_000);
    // Inject a nested parentFolioId and a self-pointing portal leaf to test worst-case boundaries
    raw.folios[1]!.parentFolioId = raw.folios[0]!.id;
    raw.threads[0]!.controlPoints = [{ id: 'cp-orig', x: 300, y: 150 }];
    raw.leaves[0]!.kind = 'asset';
    raw.leaves[0]!.widgetData = buildSubDeskPortalWidgetData({ targetDeskId: raw.desk.id });

    const instA = remapSeedDataIds(raw, { titleOverride: '综述副本 A' });
    const instB = remapSeedDataIds(raw, { titleOverride: '综述副本 B' });

    expect(instA.desk.id).not.toBe(instB.desk.id);
    expect(instA.desk.title).toBe('综述副本 A');
    expect(instA.folios[1]!.parentFolioId).toBe(instA.folios[0]!.id);
    expect(instB.folios[1]!.parentFolioId).toBe(instB.folios[0]!.id);
    expect(instA.folios[0]!.id).not.toBe(instB.folios[0]!.id);

    const aLeafIds = new Set(instA.leaves.map((l) => l.id));
    for (const l of instB.leaves) expect(aLeafIds.has(l.id)).toBe(false);
    expect(instA.leaves[0]!.kind).toBe('note');
    expect(instA.leaves[0]!.widgetData).toEqual({});

    expect(instA.threads[0]!.fromId).toBe(instA.placements[0]!.id);
    expect(instA.threads[0]!.toId).toBe(instA.placements[1]!.id);
    expect(instA.threads[0]!.controlPoints[0]!.id).not.toBe('cp-orig');

    // Round-trip extractDeskTemplate
    const extracted = extractDeskTemplate({
      desk: instA.desk,
      folios: instA.folios,
      placements: instA.placements,
      threads: instA.threads,
      leavesById: new Map(instA.leaves.map((l) => [l.id, l])),
      title: '我的自定义模板'
    });
    expect(extracted.desk.title).toBe('我的自定义模板');
    expect(extracted.desk.id).not.toBe(instA.desk.id);
    expect(extracted.placements.length).toBe(instA.placements.length);
  });

  it('filters Knowledge Graph by enabledEdgeKinds and exports XML-safe vector SVG', () => {
    const seed = instantiateDeskTemplate('argument-counterexample');
    // Link card 0 -> card 1 via wikilink and transclusion
    seed.leaves[0]!.contentMd += `\n关联 [[${seed.leaves[1]!.title}]] 与 ![[${seed.leaves[2]!.title}]] #论证/核心`;

    const fullGraph = buildKnowledgeGraphProjection({
      leaves: seed.leaves,
      desks: [seed.desk],
      placements: seed.placements,
      threads: seed.threads,
      sources: []
    });
    expect(fullGraph.edgeCounts.wikilink).toBeGreaterThan(0);
    expect(fullGraph.edgeCounts.transclusion).toBe(1);
    expect(fullGraph.edgeCounts.tag).toBeGreaterThan(0);

    const onlyTransclusion = buildKnowledgeGraphProjection({
      leaves: seed.leaves,
      desks: [seed.desk],
      placements: seed.placements,
      threads: seed.threads,
      sources: [],
      options: { enabledEdgeKinds: ['transclusion'] }
    });
    expect(onlyTransclusion.edges.every((e) => e.kind === 'transclusion')).toBe(true);
    expect(onlyTransclusion.edges.length).toBe(1);

    const { svg, width, height } = renderKnowledgeGraphToSvg(fullGraph, {
      title: '图谱 <A & B>',
      theme: 'dark'
    });
    expect(width).toBeGreaterThan(400);
    expect(height).toBeGreaterThan(300);
    expect(svg).toContain('图谱 &lt;A &amp; B&gt;');
    expect(svg).toContain('<circle ');
  });
});

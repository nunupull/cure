/**
 * Built-in spatial whiteboard seed definitions for `STARTER_DESK_TEMPLATES`.
 */

import type { SeedData } from './demo-seed';
import { generateNKeysBetween } from './fractional';
import { extractTitleFromMarkdown, markdownToPlainText } from './markdown';
import type { FlowRole, Folio, Leaf, LeafTint, Placement, Thread } from './types';
import type { StarterDeskTemplate } from './templates';

interface QuickCardSpec {
  id: string;
  folioId: string | null;
  x: number;
  y: number;
  width: number;
  tint: LeafTint;
  role: FlowRole;
  tags: string[];
  md: string;
}

function assembleTemplateSeed(params: {
  deskId: string;
  title: string;
  now: number;
  folios: Array<{ id: string; title: string; tint: LeafTint; x: number; y: number; width: number; height: number }>;
  cards: QuickCardSpec[];
  threads: Array<{ kind: 'spine' | 'reference'; from: string; to: string; label?: string }>;
}): SeedData {
  const { deskId, title, now } = params;
  const fKeys = generateNKeysBetween(null, null, params.folios.length);
  const pKeys = generateNKeysBetween(null, null, params.cards.length);
  const folios: Folio[] = params.folios.map((f, idx) => ({
    id: f.id, deskId, parentFolioId: null, title: f.title, tint: f.tint,
    x: f.x, y: f.y, width: f.width, height: f.height, isCollapsed: false,
    orderKey: fKeys[idx]!, zIndex: idx + 1, deletedAtHlc: null
  }));
  const leaves: Leaf[] = params.cards.map((c) => {
    const md = c.md.trim();
    return {
      id: `leaf-${c.id}`, title: extractTitleFromMarkdown(md, '未命名卡片'), plainText: markdownToPlainText(md),
      contentMd: md, tags: c.tags, status: 'note', sourceId: null, sourcePage: null, sourceAnnotationId: null,
      daybookDate: null, createdBy: 'user', kind: 'note', widgetCode: '', widgetData: {},
      createdAt: now, updatedAt: now, deletedAtHlc: null
    };
  });
  const placements: Placement[] = params.cards.map((c, idx) => ({
    id: `place-${c.id}`, deskId, leafId: `leaf-${c.id}`, folioId: c.folioId,
    x: c.x, y: c.y, width: c.width, height: -1, isAutoHeight: true, isFolded: false,
    tint: c.tint, flowRole: c.role, orderKey: pKeys[idx]!, bridgeNote: '', headingShift: 0,
    zIndex: 11 + idx, deletedAtHlc: null
  }));
  const threads: Thread[] = params.threads.map((t, idx) => ({
    id: `thread-${idx + 1}`, deskId, kind: t.kind,
    fromType: 'placement', fromId: `place-${t.from}`, fromSide: 'auto',
    toType: 'placement', toId: `place-${t.to}`, toSide: 'auto',
    routeStyle: 'curve', label: t.label ?? '', tint: 'default', controlPoints: [], deletedAtHlc: null
  }));
  return {
    desk: {
      id: deskId, title, flowMode: 'spatial', parentDeskId: null,
      viewport: { x: 84, y: 42, zoom: 0.88 }, createdAt: now, updatedAt: now, deletedAtHlc: null
    },
    folios, leaves, placements, threads
  };
}

export const STARTER_DESK_TEMPLATES: readonly StarterDeskTemplate[] = [
  {
    id: 'literature-matrix',
    title: '文献综述矩阵',
    summary: '横向比对多篇文献的方法与结论，提炼研究空白与切入点',
    keywords: 'literature review matrix 文献 综述 矩阵 对比 研究空白',
    build: (now = Date.now()) => assembleTemplateSeed({
      deskId: 'tpl-desk-lit', title: '文献综述矩阵', now,
      folios: [
        { id: 'f-stream', title: '核心脉络与方法对比', tint: 'celadon', x: 40, y: 40, width: 1140, height: 340 },
        { id: 'f-gap', title: '研究空白与我方切入点', tint: 'walnut', x: 40, y: 416, width: 1140, height: 300 }
      ],
      cards: [
        { id: 'c1', folioId: 'f-stream', x: 76, y: 104, width: 360, tint: 'default', role: 'body', tags: ['综述'], md: '## 领域演进脉络\n\n梳理核心问题从早期经典方法到近期代表工作的演化路径，标出关键分水岭。' },
        { id: 'c2', folioId: 'f-stream', x: 472, y: 104, width: 380, tint: 'celadon', role: 'body', tags: ['对比'], md: '## 代表工作对比表\n\n| 文献 | 核心方法 | 适用场景 | 主要局限 |\n| --- | --- | --- | --- |\n| 文献 A | 基准方案 | 标准样本 | 极端边界退化 |\n| 文献 B | 改进机制 | 中等规模 | 成本与延迟偏高 |' },
        { id: 'c3', folioId: 'f-stream', x: 888, y: 108, width: 260, tint: 'ginkgo', role: 'aside', tags: ['检索'], md: '**检索词与待补文献**\n\n- 记录检索式与尚未精读的引文线索' },
        { id: 'c4', folioId: 'f-gap', x: 76, y: 480, width: 520, tint: 'bamboo', role: 'body', tags: ['切入点'], md: '## 现有研究空白与本文定位\n\n综合上方对比，指出现有方案尚未兼顾的约束条件，并引出本研究的核心贡献。' }
      ],
      threads: [
        { kind: 'spine', from: 'c1', to: 'c2' },
        { kind: 'reference', from: 'c3', to: 'c2', label: '检索线索' },
        { kind: 'spine', from: 'c2', to: 'c4', label: '推导' }
      ]
    })
  },
  {
    id: 'argument-counterexample',
    title: '论点与反例推演',
    summary: '围绕核心命题组织正反证据链，提前检验反例与边界条件',
    keywords: 'argument claim counterexample 论点 反例 推演 证据 辩证',
    build: (now = Date.now()) => assembleTemplateSeed({
      deskId: 'tpl-desk-arg', title: '论点与反例推演', now,
      folios: [
        { id: 'f-claim', title: '核心命题与正面证据', tint: 'ginkgo', x: 40, y: 40, width: 1120, height: 320 },
        { id: 'f-counter', title: '反例审视与修正结论', tint: 'camellia', x: 40, y: 396, width: 1120, height: 320 }
      ],
      cards: [
        { id: 'a1', folioId: 'f-claim', x: 76, y: 104, width: 340, tint: 'default', role: 'body', tags: ['论点'], md: '## 核心论点\n\n清晰陈述待论证的中心命题及其成立前提。' },
        { id: 'a2', folioId: 'f-claim', x: 464, y: 104, width: 360, tint: 'bamboo', role: 'body', tags: ['证据'], md: '## 支持证据与机制解释\n\n- 证据一：定量数据或文献支撑\n- 证据二：底层因果机制拆解' },
        { id: 'a3', folioId: 'f-counter', x: 76, y: 460, width: 340, tint: 'camellia', role: 'aside', tags: ['反例'], md: '**潜在反例与质疑**\n\n列出最强有力的反面案例或审稿人可能提出的质疑。' },
        { id: 'a4', folioId: 'f-counter', x: 464, y: 460, width: 360, tint: 'default', role: 'body', tags: ['结论'], md: '## 边界限定与修正后结论\n\n回应反例，明确界定命题的适用范围与稳健结论。' }
      ],
      threads: [
        { kind: 'spine', from: 'a1', to: 'a2', label: '支持' },
        { kind: 'reference', from: 'a3', to: 'a4', label: '反例' },
        { kind: 'spine', from: 'a2', to: 'a4', label: '推导' }
      ]
    })
  },
  {
    id: 'paper-chapter-outline',
    title: '论文分章大纲',
    summary: '按引言、方法、结果与讨论排布空间章节，切到笔记直接连贯成稿',
    keywords: 'paper thesis chapter outline 论文 分章 大纲 写作 章节',
    build: (now = Date.now()) => assembleTemplateSeed({
      deskId: 'tpl-desk-paper', title: '论文分章大纲', now,
      folios: [
        { id: 'f-intro', title: '一、引言与问题定义', tint: 'walnut', x: 40, y: 40, width: 540, height: 310 },
        { id: 'f-method', title: '二、方法与实验设计', tint: 'celadon', x: 616, y: 40, width: 540, height: 310 },
        { id: 'f-result', title: '三、实证结果与讨论', tint: 'bamboo', x: 40, y: 386, width: 1116, height: 310 }
      ],
      cards: [
        { id: 'p1', folioId: 'f-intro', x: 76, y: 104, width: 460, tint: 'default', role: 'body', tags: ['引言'], md: '## 研究背景与核心贡献\n\n交代现实痛点、既有方案瓶颈，并概括本文的三项核心工作。' },
        { id: 'p2', folioId: 'f-method', x: 652, y: 104, width: 460, tint: 'celadon', role: 'body', tags: ['方法'], md: '## 模型架构与关键算法\n\n阐述问题形式化定义、核心机制设计与复杂度边界。' },
        { id: 'p3', folioId: 'f-result', x: 76, y: 450, width: 480, tint: 'bamboo', role: 'body', tags: ['结果'], md: '## 主实验结果与消融分析\n\n汇报主指标对比、关键消融实验与极端样本表现。' },
        { id: 'p4', folioId: 'f-result', x: 604, y: 450, width: 500, tint: 'default', role: 'body', tags: ['讨论'], md: '## 局限讨论与结论\n\n诚实说明适用前提与局限，总结全文结论。' }
      ],
      threads: [
        { kind: 'spine', from: 'p1', to: 'p2' },
        { kind: 'spine', from: 'p2', to: 'p3' },
        { kind: 'spine', from: 'p3', to: 'p4' }
      ]
    })
  },
  {
    id: 'weekly-research-review',
    title: '课题周复盘',
    summary: '汇总本周关键发现、卡点诊断与下周优先推进事项',
    keywords: 'weekly review retrospective 周复盘 复盘 周报 进度 计划',
    build: (now = Date.now()) => assembleTemplateSeed({
      deskId: 'tpl-desk-weekly', title: '课题周复盘', now,
      folios: [
        { id: 'f-done', title: '本周进展与关键发现', tint: 'bamboo', x: 40, y: 40, width: 1080, height: 310 },
        { id: 'f-next', title: '阻塞诊断与下周计划', tint: 'ginkgo', x: 40, y: 386, width: 1080, height: 310 }
      ],
      cards: [
        { id: 'w1', folioId: 'f-done', x: 76, y: 104, width: 460, tint: 'default', role: 'body', tags: ['进展'], md: '## 本周完成与核心收获\n\n- 已完成的实验、阅读或代码验证\n- 本周最重要的新认知' },
        { id: 'w2', folioId: 'f-done', x: 584, y: 108, width: 490, tint: 'camellia', role: 'aside', tags: ['阻塞'], md: '**当前卡点与异常现象**\n\n记录尚未跑通的环节、数据疑点或外部依赖。' },
        { id: 'w3', folioId: 'f-next', x: 76, y: 450, width: 520, tint: 'ginkgo', role: 'body', tags: ['计划'], md: '## 下周最高优先级事项\n\n- [ ] 优先攻克的第一项核心任务\n- [ ] 待核实的文献或补充实验' }
      ],
      threads: [
        { kind: 'reference', from: 'w2', to: 'w1', label: '对比' },
        { kind: 'spine', from: 'w1', to: 'w3' }
      ]
    })
  }
];

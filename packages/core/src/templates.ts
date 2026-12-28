/**
 * Built-in academic board & card templates (`STARTER_DESK_TEMPLATES`, `STARTER_CARD_TEMPLATES`),
 * collision-free UUID graph remapping (`remapSeedDataIds`, `instantiateDeskTemplate`),
 * and reusable board/selection template extraction (`extractDeskTemplate`).
 */

import type { SeedData } from './demo-seed';
import { STARTER_DESK_TEMPLATES } from './desk-template-seeds';
import { extractSubDeskTargetId } from './subdesk';
import type { ControlPoint, Desk, Folio, Leaf, LeafTint, Placement, Thread } from './types';

export { STARTER_DESK_TEMPLATES };

export type StarterCardTemplateId =
  | 'literature-reading'
  | 'cornell-note'
  | 'hypothesis-evidence'
  | 'experiment-log';

export interface StarterCardTemplate {
  id: StarterCardTemplateId;
  title: string;
  summary: string;
  keywords: string;
  tags: readonly string[];
  tint: LeafTint;
  markdown: string;
}

export type StarterDeskTemplateId =
  | 'literature-matrix'
  | 'argument-counterexample'
  | 'paper-chapter-outline'
  | 'weekly-research-review';

export interface StarterDeskTemplate {
  id: StarterDeskTemplateId;
  title: string;
  summary: string;
  keywords: string;
  build: (now?: number) => SeedData;
}

export type TemplateIdPrefix = 'desk' | 'folio' | 'leaf' | 'place' | 'thread' | 'cp';

function defaultMakeId(prefix: TemplateIdPrefix): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

export const STARTER_CARD_TEMPLATES: readonly StarterCardTemplate[] = [
  {
    id: 'literature-reading',
    title: '文献精读卡',
    summary: '结构化提炼研究问题、方法数据、核心结论与局限追问',
    keywords: 'literature paper reading 文献 论文 精读 摘要 评述',
    tags: ['文献', '精读'],
    tint: 'celadon',
    markdown: [
      '## 文献精读：核心命题',
      '',
      '- **研究问题**：作者试图解决什么具体问题？',
      '- **方法与数据**：核心假设、实验设计或样本来源是什么？',
      '- **关键结论**：最值得引用的实证发现或理论贡献是什么？',
      '- **局限与追问**：哪些边界条件尚未覆盖，可衔接我方的哪一节？'
    ].join('\n')
  },
  {
    id: 'cornell-note',
    title: '康奈尔笔记卡',
    summary: '左列线索提问、右列阅读详记与底部一句话凝练',
    keywords: 'cornell cue summary 康奈尔 线索 提问 总结 笔记',
    tags: ['笔记', '精要'],
    tint: 'ginkgo',
    markdown: [
      '## 康奈尔笔记：主题概念',
      '',
      '| 线索与追问 | 要点与推导详记 |',
      '| --- | --- |',
      '| 核心定义是什么？ | 记录关键机制、公式或原文证据 |',
      '| 适用边界在哪里？ | 对比已知结论，标出成立前提 |',
      '',
      '### 一句话凝练',
      '',
      '用一句话概括本卡可直接并入正文的核心判断。'
    ].join('\n')
  },
  {
    id: 'hypothesis-evidence',
    title: '假设与证据卡',
    summary: '并列记录研究假设、正反证据与下一步验证动作',
    keywords: 'hypothesis claim evidence counterexample 假设 论点 证据 反例 论证',
    tags: ['论证', '假设'],
    tint: 'camellia',
    markdown: [
      '## 假设与证据：待验证命题',
      '',
      '### 核心假设',
      '',
      '明确写出可被证伪的因果或机制判断。',
      '',
      '### 支持证据',
      '',
      '- 实证数据、文献出处或观察事实',
      '',
      '### 反例与边界条件',
      '',
      '- 可能导致该假设失效的反常样本或竞争解释',
      '',
      '### 验证计划',
      '',
      '- [ ] 设计补充对照或检索关键文献加以核实'
    ].join('\n')
  },
  {
    id: 'experiment-log',
    title: '实验记录卡',
    summary: '记录实验变量配置、对照组指标对比与复现结论',
    keywords: 'experiment benchmark metric lab 实验 对照 指标 记录 复现',
    tags: ['实验', '记录'],
    tint: 'bamboo',
    markdown: [
      '## 实验记录：批次与目标',
      '',
      '| 指标 / 变量 | 对照基线 | 实验方案 | 变化说明 |',
      '| --- | --- | --- | --- |',
      '| 核心参数 | 默认配置 | 调整项 | 控制其余变量不变 |',
      '| 结果指标 | 0.00 | 0.00 | 记录均值与波动范围 |',
      '',
      '### 现象与归因',
      '',
      '记录实测过程中的关键观察、异常样本与原因分析。'
    ].join('\n')
  }
];

export function renderCardTemplateMarkdown(
  templateOrId: StarterCardTemplate | StarterCardTemplateId | string
): StarterCardTemplate | null {
  if (typeof templateOrId !== 'string') return templateOrId;
  return STARTER_CARD_TEMPLATES.find((t) => t.id === templateOrId) ?? null;
}

/**
 * Remaps every entity ID (`desk`, `folio`, `parentFolioId`, `leaf`, `placement`, `thread`, `controlPoints`)
 * inside a `SeedData` bundle so applying a template multiple times never collides with or overwrites prior boards.
 */
export function remapSeedDataIds(
  bundle: SeedData,
  opts?: {
    now?: number;
    titleOverride?: string;
    makeEntityId?: (prefix: TemplateIdPrefix) => string;
  }
): SeedData {
  const now = opts?.now ?? Date.now();
  const makeId = opts?.makeEntityId ?? defaultMakeId;
  const newDeskId = makeId('desk');
  const folioIdMap = new Map(bundle.folios.map((f) => [f.id, makeId('folio')]));
  const leafIdMap = new Map(bundle.leaves.map((l) => [l.id, makeId('leaf')]));
  const placementIdMap = new Map(bundle.placements.map((p) => [p.id, makeId('place')]));

  const desk: Desk = {
    ...bundle.desk,
    id: newDeskId,
    title: opts?.titleOverride?.trim() || bundle.desk.title || '未命名白板',
    parentDeskId: null,
    viewport: { ...bundle.desk.viewport },
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null
  };

  const folios: Folio[] = bundle.folios.map((f) => ({
    ...f,
    id: folioIdMap.get(f.id)!,
    deskId: newDeskId,
    parentFolioId: f.parentFolioId ? (folioIdMap.get(f.parentFolioId) ?? null) : null,
    deletedAtHlc: null
  }));

  const leaves: Leaf[] = bundle.leaves.map((l) => {
    const clonedWidgetData = JSON.parse(JSON.stringify(l.widgetData ?? {})) as Record<string, unknown>;
    const isSelfPortal = extractSubDeskTargetId(l) === bundle.desk.id;
    return {
      ...l,
      id: leafIdMap.get(l.id)!,
      kind: isSelfPortal ? 'note' : l.kind,
      tags: [...l.tags],
      widgetData: isSelfPortal ? {} : clonedWidgetData,
      sourceAnnotationId: null,
      daybookDate: null,
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    };
  });

  const placements: Placement[] = bundle.placements
    .filter((p) => leafIdMap.has(p.leafId))
    .map((p) => ({
      ...p,
      id: placementIdMap.get(p.id)!,
      deskId: newDeskId,
      leafId: leafIdMap.get(p.leafId)!,
      folioId: p.folioId ? (folioIdMap.get(p.folioId) ?? null) : null,
      deletedAtHlc: null
    }));

  const resolveEp = (type: 'placement' | 'folio', oldId: string): string | null =>
    type === 'placement' ? (placementIdMap.get(oldId) ?? null) : (folioIdMap.get(oldId) ?? null);

  const threads: Thread[] = [];
  for (const t of bundle.threads) {
    const fromId = resolveEp(t.fromType, t.fromId);
    const toId = resolveEp(t.toType, t.toId);
    if (!fromId || !toId || (t.fromType === t.toType && fromId === toId)) continue;
    const controlPoints: ControlPoint[] = t.controlPoints.map((cp) => ({ id: makeId('cp'), x: cp.x, y: cp.y }));
    threads.push({ ...t, id: makeId('thread'), deskId: newDeskId, fromId, toId, controlPoints, deletedAtHlc: null });
  }
  return { desk, folios, leaves, placements, threads };
}

export function instantiateDeskTemplate(
  templateOrId: StarterDeskTemplate | StarterDeskTemplateId | SeedData | string,
  opts?: {
    now?: number;
    titleOverride?: string;
    makeEntityId?: (prefix: TemplateIdPrefix) => string;
  }
): SeedData {
  const now = opts?.now ?? Date.now();
  const raw =
    typeof templateOrId === 'string'
      ? (STARTER_DESK_TEMPLATES.find((t) => t.id === templateOrId) ?? STARTER_DESK_TEMPLATES[0]!).build(now)
      : 'build' in templateOrId
        ? templateOrId.build(now)
        : templateOrId;
  return remapSeedDataIds(raw, { ...opts, now });
}

export function extractDeskTemplate(params: {
  desk: Desk;
  folios: Iterable<Folio>;
  placements: Iterable<Placement>;
  threads: Iterable<Thread>;
  leavesById: ReadonlyMap<string, Leaf>;
  title?: string;
  now?: number;
}): SeedData {
  const now = params.now ?? Date.now();
  const activeFolios = [...params.folios].filter((f) => f.deskId === params.desk.id && f.deletedAtHlc === null);
  const folioSet = new Set(activeFolios.map((f) => f.id));
  const activePlacements = [...params.placements].filter(
    (p) => p.deskId === params.desk.id && p.deletedAtHlc === null && params.leavesById.has(p.leafId)
  );
  const placementSet = new Set(activePlacements.map((p) => p.id));
  const seenLeafIds = new Set<string>();
  const leaves: Leaf[] = [];
  for (const p of activePlacements) {
    if (seenLeafIds.has(p.leafId)) continue;
    const leaf = params.leavesById.get(p.leafId);
    if (!leaf || leaf.deletedAtHlc !== null) continue;
    seenLeafIds.add(leaf.id);
    leaves.push(leaf);
  }
  const activeThreads = [...params.threads].filter((t) => {
    if (t.deskId !== params.desk.id || t.deletedAtHlc !== null) return false;
    const fromOk = t.fromType === 'placement' ? placementSet.has(t.fromId) : folioSet.has(t.fromId);
    const toOk = t.toType === 'placement' ? placementSet.has(t.toId) : folioSet.has(t.toId);
    return fromOk && toOk;
  });
  return remapSeedDataIds(
    {
      desk: { ...params.desk, title: params.title?.trim() || `${params.desk.title || '未命名白板'}（模板）` },
      folios: activeFolios,
      leaves,
      placements: activePlacements,
      threads: activeThreads
    },
    { now, titleOverride: params.title }
  );
}

/**
 * Elegant first-launch welcome Desk demonstrating Cure's core thesis:
 * 2D spatial thinking (案台) <-> 1D continuous editorial manuscript (文卷) + marginalia (眉批).
 */

import { generateNKeysBetween } from './fractional';
import { extractTitleFromMarkdown, markdownToPlainText } from './markdown';
import type { Desk, Folio, Leaf, Placement, Thread } from './types';

export interface SeedData {
  desk: Desk;
  folios: Folio[];
  leaves: Leaf[];
  placements: Placement[];
  threads: Thread[];
}

export function createWelcomeSeed(now = Date.now()): SeedData {
  const deskId = 'desk-welcome';
  const folio1Id = 'folio-intro';
  const folio2Id = 'folio-craft';

  const makeLeaf = (
    id: string,
    md: string,
    extra: Partial<Pick<Leaf, 'tags' | 'status'>> = {}
  ): Leaf => ({
    id,
    title: extractTitleFromMarkdown(md),
    plainText: markdownToPlainText(md),
    contentMd: md.trim(),
    tags: extra.tags ?? [],
    status: extra.status ?? 'note',
    sourceId: null,
    sourcePage: null,
    sourceAnnotationId: null,
    daybookDate: null,
    createdBy: 'user',
    kind: 'note',
    widgetCode: '',
    widgetData: {},
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null
  });

  const leaf1 = makeLeaf(
    'leaf-welcome-1',
    `## 散则为笺，聚则为卷

人类理解复杂主题从来不是线性的，但向世界表达却必须是有序的。

**Cure** 把这两件事合二为一：在**案台**上自由摊开卡片、拉出连线与分组；点击顶部的 **「对览」**、**「文卷」** 或 **「脑图」**（\`Ctrl/Cmd + 1 / 2 / 3 / 4\`），它们就会立刻化作同一批卡片的实时投影。详见 [[文脉与双模排序]]。`,
    { tags: ['理念', 'Cure'], status: 'done' }
  );

  const leaf2 = makeLeaf(
    'leaf-welcome-2',
    `## 改一处，处处零延迟同步

文卷不是案台的“导出副本”，而是同一批原子卡片的实时投影。

- 底层由 **Yjs CRDT** 驱动，左右分屏同时编辑同一张卡片时，各自的光标、选区与撤销栈互不干扰。
- 输入 \`/\` 唤出斜杠命令，选中文本弹出格式栏；卡片右上角还可一键切换 **Markdown 源码模式**。`,
    { tags: ['同步', '编辑器'], status: 'done' }
  );

  const leafAside = makeLeaf(
    'leaf-welcome-aside',
    `**设计注记**

将任意卡片设为 **「眉批」**，它就会自动退居文卷右侧边栏，并对齐所关联的正文段落——灵感源自古籍眉批与 Edward Tufte 的 sidenotes。`,
    { tags: ['排版'], status: 'note' }
  );

  const leaf3 = makeLeaf(
    'leaf-welcome-3',
    `## 文脉与双模排序

连线分为两种语义：

1. **文脉（朱砂实线箭头）**：直接决定长文的先后叙述顺序，支持拓扑排序与成环提示。
2. **考脉（花青虚线）**：表达参考、佐证与眉批锚定关系，不强行改变正文次序。

一旦你在文卷大纲里手动拖拽调整顺序，文序会自动切换为 **「已锁定」**，此后在案台微调卡片坐标绝不会打乱你的成稿。`,
    { tags: ['理念', '排版'], status: 'draft' }
  );

  const leaf4 = makeLeaf(
    'leaf-welcome-4',
    `## 快捷键与手势速览

- \`N\` 新建卡片 · \`F\` 新建分组 · \`C\` 拉考脉 · \`S\` 拉文脉
- \`Space + 拖拽\` 平移案台 · \`Ctrl/Cmd + 滚轮\` 缩放 · \`Shift + 1\` 全局居中
- \`Ctrl/Cmd + O / K\` 全局检索 · \`Ctrl/Cmd + D\` 日笺 · \`Ctrl/Cmd + L\` 簿目
- 你的数据完全驻留在本地 **SQLite WAL** 中，支持 PDF 阅读高亮、网页离线剪藏、导出 **Markdown** 与 **JSON Canvas**，并可连接自有服务器同步。`,
    { tags: ['指南'], status: 'note' }
  );

  const folioKeys = generateNKeysBetween(null, null, 2);
  const placeKeys = generateNKeysBetween(null, null, 5);

  const folios: Folio[] = [
    {
      id: folio1Id,
      deskId,
      parentFolioId: null,
      title: '一、理念：空间与长文的统一',
      tint: 'walnut',
      x: 60,
      y: 80,
      width: 1060,
      height: 360,
      isCollapsed: false,
      orderKey: folioKeys[0]!,
      zIndex: 1,
      deletedAtHlc: null
    },
    {
      id: folio2Id,
      deskId,
      parentFolioId: null,
      title: '二、编次与日常顺手度',
      tint: 'celadon',
      x: 60,
      y: 500,
      width: 720,
      height: 340,
      isCollapsed: false,
      orderKey: folioKeys[1]!,
      zIndex: 2,
      deletedAtHlc: null
    }
  ];

  const placements: Placement[] = [
    {
      id: 'place-1',
      deskId,
      leafId: leaf1.id,
      folioId: folio1Id,
      x: 100,
      y: 148,
      width: 310,
      height: 248,
      isAutoHeight: true,
      isFolded: false,
      tint: 'default',
      flowRole: 'body',
      orderKey: placeKeys[0]!,
      bridgeNote: '',
      headingShift: 0,
      zIndex: 11,
      deletedAtHlc: null
    },
    {
      id: 'place-2',
      deskId,
      leafId: leaf2.id,
      folioId: folio1Id,
      x: 460,
      y: 148,
      width: 310,
      height: 248,
      isAutoHeight: true,
      isFolded: false,
      tint: 'ginkgo',
      flowRole: 'body',
      orderKey: placeKeys[1]!,
      bridgeNote: '',
      headingShift: 0,
      zIndex: 12,
      deletedAtHlc: null
    },
    {
      id: 'place-aside',
      deskId,
      leafId: leafAside.id,
      folioId: folio1Id,
      x: 820,
      y: 168,
      width: 260,
      height: 200,
      isAutoHeight: true,
      isFolded: false,
      tint: 'camellia',
      flowRole: 'aside',
      orderKey: placeKeys[2]!,
      bridgeNote: '',
      headingShift: 0,
      zIndex: 13,
      deletedAtHlc: null
    },
    {
      id: 'place-3',
      deskId,
      leafId: leaf3.id,
      folioId: folio2Id,
      x: 100,
      y: 568,
      width: 310,
      height: 240,
      isAutoHeight: true,
      isFolded: false,
      tint: 'default',
      flowRole: 'body',
      orderKey: placeKeys[3]!,
      bridgeNote: '',
      headingShift: 0,
      zIndex: 14,
      deletedAtHlc: null
    },
    {
      id: 'place-4',
      deskId,
      leafId: leaf4.id,
      folioId: folio2Id,
      x: 450,
      y: 568,
      width: 290,
      height: 240,
      isAutoHeight: true,
      isFolded: false,
      tint: 'bamboo',
      flowRole: 'body',
      orderKey: placeKeys[4]!,
      bridgeNote: '',
      headingShift: 0,
      zIndex: 15,
      deletedAtHlc: null
    }
  ];

  const threads: Thread[] = [
    {
      id: 'thread-spine-1',
      deskId,
      kind: 'spine',
      fromType: 'placement',
      fromId: 'place-1',
      fromSide: 'right',
      toType: 'placement',
      toId: 'place-2',
      toSide: 'left',
      routeStyle: 'curve',
      label: '',
      tint: 'default',
      controlPoints: [],
      deletedAtHlc: null
    },
    {
      id: 'thread-ref-aside',
      deskId,
      kind: 'reference',
      fromType: 'placement',
      fromId: 'place-aside',
      fromSide: 'left',
      toType: 'placement',
      toId: 'place-2',
      toSide: 'right',
      routeStyle: 'curve',
      label: '眉批',
      tint: 'camellia',
      controlPoints: [],
      deletedAtHlc: null
    },
    {
      id: 'thread-spine-2',
      deskId,
      kind: 'spine',
      fromType: 'placement',
      fromId: 'place-3',
      fromSide: 'right',
      toType: 'placement',
      toId: 'place-4',
      toSide: 'left',
      routeStyle: 'curve',
      label: '',
      tint: 'default',
      controlPoints: [],
      deletedAtHlc: null
    }
  ];

  return {
    desk: {
      id: deskId,
      title: '欢迎来到 Cure · 空间与文卷',
      flowMode: 'spatial',
      parentDeskId: null,
      viewport: { x: 40, y: 20, zoom: 0.86 },
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    },
    folios,
    leaves: [leaf1, leaf2, leafAside, leaf3, leaf4],
    placements,
    threads
  };
}

/**
 * Curated first-launch welcome Desk demonstrating Cure's core thesis:
 * 2D spatial thinking (白板) <-> 1D continuous notes (笔记) + marginalia (旁注)
 * + live interactive sandbox cards in a balanced 3×2 Swiss architectural grid.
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

const WELCOME_PLAYGROUND_WIDGET_CODE = `function App() {
  const [mode, setMode] = useState('desk');
  const [s1, setS1] = useCureField('stepNotes', false);
  const [s2, setS2] = useCureField('stepZoom', false);
  const [s3, setS3] = useCureField('stepDrop', false);

  const doneCount = (s1 ? 1 : 0) + (s2 ? 1 : 0) + (s3 ? 1 : 0);
  const modes = [
    { id: 'desk', label: '白板', tip: '无限画布排布，双击空白即写' },
    { id: 'note', label: '笔记', tip: '同一批卡片实时汇总成连续文稿' },
    { id: 'map', label: '脑图', tip: '按分组与顺序线自动展开结构树' }
  ];
  const activeTip = (modes.find((m) => m.id === mode) || modes[0]).tip;

  const boxBase = {
    position: 'absolute',
    borderRadius: '6px',
    transition: 'all 260ms cubic-bezier(0.22, 1, 0.36, 1)',
    display: 'flex',
    alignItems: 'center',
    gap: '5px',
    padding: '0 7px',
    fontSize: '12px',
    fontWeight: '600',
    boxSizing: 'border-box',
    whiteSpace: 'nowrap',
    overflow: 'hidden'
  };

  const pos =
    mode === 'desk'
      ? [
          { left: '10px', top: '12px', width: '72px', height: '24px' },
          { left: '96px', top: '12px', width: '72px', height: '24px' },
          { left: '178px', top: '12px', width: '58px', height: '24px' },
          { left: '54px', top: '44px', width: '132px', height: '22px' }
        ]
      : mode === 'note'
        ? [
            { left: '12px', top: '8px', width: '146px', height: '16px' },
            { left: '12px', top: '29px', width: '146px', height: '16px' },
            { left: '166px', top: '29px', width: '68px', height: '16px' },
            { left: '12px', top: '50px', width: '146px', height: '16px' }
          ]
        : [
            { left: '10px', top: '26px', width: '56px', height: '24px' },
            { left: '84px', top: '10px', width: '66px', height: '22px' },
            { left: '164px', top: '10px', width: '68px', height: '22px' },
            { left: '84px', top: '44px', width: '112px', height: '22px' }
          ];

  const items = [
    { key: 's1', checked: Boolean(s1), toggle: () => setS1(!s1), text: '切到顶部「笔记」看实时同步' },
    { key: 's2', checked: Boolean(s2), toggle: () => setS2(!s2), text: '按住鼠标滚轮上下拖动缩放' },
    { key: 's3', checked: Boolean(s3), toggle: () => setS3(!s3), text: '拖入任意图片、PDF 或链接' }
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '9px' }}>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(3, 1fr)',
          gap: '3px',
          padding: '3px',
          borderRadius: '8px',
          background: 'var(--surface-sunken)',
          border: '1px solid var(--hairline)'
        }}
      >
        {modes.map((m) => {
          const active = mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              onClick={() => setMode(m.id)}
              style={{
                border: 'none',
                borderRadius: '6px',
                padding: '4px 0',
                fontSize: '12px',
                fontWeight: active ? '600' : '500',
                cursor: 'pointer',
                background: active ? 'var(--surface-elevated)' : 'transparent',
                color: active ? 'var(--ink-primary)' : 'var(--ink-muted)',
                boxShadow: active ? '0 1px 3px rgba(0,0,0,0.16)' : 'none',
                transition: 'all 150ms ease'
              }}
            >
              {m.label}
            </button>
          );
        })}
      </div>

      <div
        style={{
          position: 'relative',
          height: '76px',
          borderRadius: '9px',
          background: 'var(--surface-sunken)',
          border: '1px solid var(--hairline)',
          overflow: 'hidden'
        }}
      >
        <div
          style={{
            ...boxBase,
            ...pos[0],
            background: 'var(--surface-elevated)',
            border: '1px solid var(--accent-seal)',
            color: 'var(--ink-primary)'
          }}
        >
          <span
            style={{
              width: '5px',
              height: '5px',
              borderRadius: '99px',
              background: 'var(--accent-seal)',
              flexShrink: '0'
            }}
          />
          <span>想法</span>
        </div>
        <div
          style={{
            ...boxBase,
            ...pos[1],
            background: 'var(--surface-paper)',
            border: '1px solid var(--hairline-strong)',
            color: 'var(--ink-secondary)'
          }}
        >
          <span>资料</span>
        </div>
        <div
          style={{
            ...boxBase,
            ...pos[2],
            background: 'var(--accent-seal-soft)',
            border: '1px solid var(--accent-seal)',
            color: 'var(--accent-seal)'
          }}
        >
          <span>旁注</span>
        </div>
        <div
          style={{
            ...boxBase,
            ...pos[3],
            background: 'var(--surface-paper)',
            border: '1px solid var(--hairline-strong)',
            color: 'var(--ink-secondary)'
          }}
        >
          <span>连贯成稿</span>
        </div>
      </div>

      <div style={{ fontSize: '12px', color: 'var(--ink-muted)', lineHeight: '1.4' }}>
        {activeTip}
      </div>

      <div style={{ borderTop: '1px solid var(--hairline)', paddingTop: '8px', display: 'flex', flexDirection: 'column', gap: '5px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '12px' }}>
          <span style={{ fontWeight: '600', color: 'var(--ink-secondary)' }}>30 秒上手清单</span>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', color: doneCount === 3 ? 'var(--sem-success)' : 'var(--ink-muted)' }}>
            {doneCount}/3
          </span>
        </div>
        <div style={{ height: '3px', borderRadius: '99px', background: 'var(--surface-sunken)', overflow: 'hidden' }}>
          <div
            style={{
              height: '100%',
              width: Math.round((doneCount / 3) * 100) + '%',
              background: doneCount === 3 ? 'var(--sem-success)' : 'var(--accent-seal)',
              transition: 'width 220ms ease'
            }}
          />
        </div>
        {items.map((it) => (
          <button
            key={it.key}
            type="button"
            onClick={it.toggle}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '7px',
              width: '100%',
              textAlign: 'left',
              background: 'transparent',
              border: 'none',
              padding: '2px 0',
              cursor: 'pointer',
              fontSize: '12px',
              color: it.checked ? 'var(--ink-faint)' : 'var(--ink-primary)',
              textDecoration: it.checked ? 'line-through' : 'none'
            }}
          >
            <span
              style={{
                width: '14px',
                height: '14px',
                borderRadius: '4px',
                flexShrink: '0',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: '12px',
                fontWeight: '700',
                background: it.checked ? 'var(--accent-seal)' : 'transparent',
                border: it.checked ? '1px solid var(--accent-seal)' : '1px solid var(--hairline-strong)',
                color: 'var(--ink-on-seal)'
              }}
            >
              {it.checked ? '✓' : ''}
            </span>
            <span>{it.text}</span>
          </button>
        ))}
      </div>
    </div>
  );
}`;

export function createWelcomeSeed(now = Date.now()): SeedData {
  const deskId = 'desk-welcome';
  const folio1Id = 'folio-intro';
  const folio2Id = 'folio-craft';

  const makeLeaf = (
    id: string,
    md: string,
    extra: Partial<Pick<Leaf, 'tags' | 'status' | 'kind' | 'title' | 'widgetCode' | 'widgetData'>> = {}
  ): Leaf => ({
    id,
    title: extra.title ?? extractTitleFromMarkdown(md),
    plainText: markdownToPlainText(md),
    contentMd: md.trim(),
    tags: extra.tags ?? [],
    status: extra.status ?? 'note',
    sourceId: null,
    sourcePage: null,
    sourceAnnotationId: null,
    daybookDate: null,
    createdBy: 'user',
    kind: extra.kind ?? 'note',
    widgetCode: extra.widgetCode ?? '',
    widgetData: extra.widgetData ?? {},
    createdAt: now,
    updatedAt: now,
    deletedAtHlc: null
  });

  const leaf1 = makeLeaf(
    'leaf-welcome-1',
    `## 一张画布，五种视角

> 在白板上理清结构，切到笔记直接成稿——同一批卡片实时同步，无需复制或二次整理。

- **白板** \`Ctrl+1\` · 无限画布自由排布、分组折叠与子白板嵌套
- **分屏** \`Ctrl+2\` · 左白板右笔记，同卡编辑互不干扰
- **笔记** \`Ctrl+3\` · 自动汇总为连续文稿、大纲与右侧旁注
- **脑图** \`Ctrl+4\` · 一键展开横向结构树、拖拽改层级与分支折叠
- **图谱** \`Ctrl+5\` · 全局双链、文献引用、层级标签与子白板关系网

排序与连线规则 → [[连线、分组与大纲锁定]]`,
    { tags: ['入门', '视图'], status: 'done' }
  );

  const leaf2 = makeLeaf(
    'leaf-welcome-2',
    `## 万物入板，全格式直览

- **拖入任意文件**：图片、PDF、Word、Excel、PPT、EPUB、音视频、代码或压缩包，拖入即成可预览卡片
- **粘贴截图与链接**：直接粘贴剪贴板截图，或点左侧曲别针嵌入网页与 B站 / YouTube 视频
- **书摘精读回跳**：左侧 **「书摘」** 支持划词高亮与框选 OCR，一键送入白板并保留原页回跳
- **顺手编辑**：输入 \`/\` 插入块与公式 · 右上 \`</>\` 切 Markdown 源码 · \`Ctrl+Shift+Enter\` 拆卡`,
    { tags: ['素材', '编辑'], status: 'done' }
  );

  const leafAside = makeLeaf(
    'leaf-welcome-aside',
    `**旁注 · 笔记右侧边栏**

切到 **「笔记」** 视图，这张卡片会自动退居右侧边栏，并对齐所关联的正文段落。

- **正文** — 排入连续正文流
- **旁注** — 附注出处、批注与灵感
- **不入笔记** — 仅作白板草稿

点卡片顶部角色标签即可随时切换。`,
    { tags: ['排版'], status: 'note' }
  );

  const leaf3 = makeLeaf(
    'leaf-welcome-3',
    `## 连线、分组与大纲锁定

- **顺序线** \`S\`（红线箭头）：直接决定卡片在笔记中的先后顺序，首尾成环自动提醒
- **参考线** \`C\`（蓝虚线）：标注参考、佐证与旁注关联，不改变正文顺序
- **分组章节** \`F\` / \`Ctrl+G\`：把卡片框成章节，笔记中自动生成对应标题，支持折叠
- **大纲锁定**：在笔记左侧 **「大纲」** 拖动条目后自动锁定顺序，再挪白板卡片不打乱文稿`,
    { tags: ['排序', '连线'], status: 'note' }
  );

  const leaf4 = makeLeaf(
    'leaf-welcome-4',
    `## 顺手操作与本地主权

- **画布导航**：拖空白处 / 滚轮平移 · **按住滚轮上下拖动**（或 \`Ctrl+滚轮\`）缩放 · \`Shift+1\` 居中
- **常用工具**：\`V\` 选择 · \`N\` 卡片 · \`F\` 分组 · \`S\` 顺序线 · \`C\` 参考线 · \`I\` 手绘 · \`Ctrl+K\` 搜索
- **完整工作区**：左侧内置 **日记** \`Ctrl+D\` · **表格** \`Ctrl+L\` · **卡片库** · **书摘** · \`Ctrl+J\` AI 助手
- **导出与同步**：默认明文存本机，支持导出 Word / PDF / Markdown / BibTeX / \`.canvas\`，以及手机扫码、WebDAV、S3 与自托管同步`,
    { tags: ['快捷键', '指南'], status: 'note' }
  );

  const leafPlayground = makeLeaf(
    'leaf-welcome-playground',
    `## 视图联动体验\n\n在白板上点击切换白板、笔记与脑图预览，并勾选 30 秒上手清单。`,
    {
      title: '视图联动 · 实时体验',
      kind: 'widget',
      widgetCode: WELCOME_PLAYGROUND_WIDGET_CODE,
      widgetData: { stepNotes: false, stepZoom: false, stepDrop: false },
      tags: ['互动'],
      status: 'note'
    }
  );

  const folioKeys = generateNKeysBetween(null, null, 2);
  const placeKeys = generateNKeysBetween(null, null, 6);

  const folios: Folio[] = [
    {
      id: folio1Id,
      deskId,
      parentFolioId: null,
      title: '空间思考，笔记成稿',
      tint: 'walnut',
      x: 40,
      y: 28,
      width: 1230,
      height: 364,
      isCollapsed: false,
      orderKey: folioKeys[0]!,
      zIndex: 1,
      deletedAtHlc: null
    },
    {
      id: folio2Id,
      deskId,
      parentFolioId: null,
      title: '秩序、工作区与上手体验',
      tint: 'celadon',
      x: 40,
      y: 422,
      width: 1230,
      height: 416,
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
      x: 76,
      y: 94,
      width: 380,
      height: 266,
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
      x: 500,
      y: 94,
      width: 396,
      height: 266,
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
      x: 944,
      y: 104,
      width: 290,
      height: 246,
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
      x: 76,
      y: 488,
      width: 380,
      height: 266,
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
      x: 500,
      y: 488,
      width: 396,
      height: 266,
      isAutoHeight: true,
      isFolded: false,
      tint: 'bamboo',
      flowRole: 'body',
      orderKey: placeKeys[4]!,
      bridgeNote: '',
      headingShift: 0,
      zIndex: 15,
      deletedAtHlc: null
    },
    {
      id: 'place-playground',
      deskId,
      leafId: leafPlayground.id,
      folioId: folio2Id,
      x: 944,
      y: 488,
      width: 290,
      height: 320,
      isAutoHeight: true,
      isFolded: false,
      tint: 'default',
      flowRole: 'excluded',
      orderKey: placeKeys[5]!,
      bridgeNote: '',
      headingShift: 0,
      zIndex: 16,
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
      label: '旁注',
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
      title: '欢迎来到 Cure',
      flowMode: 'spatial',
      parentDeskId: null,
      viewport: { x: 112, y: 12, zoom: 0.86 },
      createdAt: now,
      updatedAt: now,
      deletedAtHlc: null
    },
    folios,
    leaves: [leaf1, leaf2, leafAside, leaf3, leaf4, leafPlayground],
    placements,
    threads
  };
}

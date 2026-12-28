# 0009. 四款人类调校 OKLCH 纸墨八矩阵色彩科学、模块化 `>= 12px` 字号护栏与双遍旁注避让、同心圆角功能微原语及计算几何二维主图标

- **日期**：2026-12-28
- **状态**：已采纳

## 背景

在 `v0.7.0` 完成全通道多代际加密密钥环、自动远端检查点、流式加密 `.curebak` 备份与双端学术工作流闭环后，通过全界面排版与离屏 DOM 视觉取证（`#251`、`#252`、`#253`、`#254`）定位出以下影响长期阅读质感与视觉一致性的核心问题：

1. **单一纸墨色盘、暗色辅助文字 APCA 感知对比不足与跨色温浑浊阴影**：原系统仅提供单一暖宣纸色盘，且暗色模式下 `--ink-muted: oklch(0.670 0.008 82)` 在 `--surface-paper: oklch(0.256 0.007 255)` 上虽通过 WCAG 2.1 比值（`5.26:1`），但 APCA-W3 感知亮度差仅 `|Lc| = 42.4 < 55`；同时部分卡片与分组写死了 `72` 色相的暖棕阴影，切换到冷色或植物色纸面时会产生脏灰感。
2. **多层 `em` 连乘导致的 17 处 `< 12px` 小字陷阱、中日韩标题负字距与导出器等宽字体退化**：桌面端与手机端侧栏旁注、表格内代码、引用块内代码及提示块内代码采用裸 `0.82em–0.94em` 相对字号叠加，实测计算字号跌至 `9.52px–11.99px`；中文标题直接套用西文负字距（`-0.015em` 至 `-0.03em`）造成汉字粘连，`overflow-wrap: anywhere` 截断西文单词；`.pdf` / `.html` / `.docx` 导出器与交互沙盒的 `monospace` 字体栈缺少中文黑体回退，导致行内中文代码回退至点阵新宋体；连续笔记右侧旁注仅做单向推挤，文末密集旁注容易溢出至参考文献下方。
3. **内外圆角非同心、图标线宽抖动、抽屉灰色说明文字堆积与任务栏主图标低对比**：容器与内部控件混用非等差圆角，全仓存在 16 种不同 SVG `strokeWidth` 数值；卡片详情抽屉在无反链与无提及时堆叠三段灰色解释长句挤压版本历史空间；旧应用图标在 `#EEF2F8` 浅色任务栏（`1.02:1`）与 `#2A3752` 深色任务栏（`1.47:1`）对比度不足，且 `24px` 下内部呼吸缝隙仅 `0.75px`。
4. **Android 平板双栏分屏边缘碰撞与缺少 Android 13+ 单色主题图标**：`1024px` 平板双栏分屏下，卡片右侧旁注书签贴靠中缝分割线（`0px` 间距），`SpineScrubber` 使用 `fixed` 定位漂移至右侧空间画布，全景画布顶部常驻操作提示遮挡视野，且缺少 Android 13–15 Material You `<monochrome>` 单色图标层。

## 决策

1. **四款纸墨 × 明暗八矩阵 OKLCH 色彩科学、Bezold-Brücke 阴影耦合与双端零闪烁首帧水合（`packages/design-tokens`、`apps/desktop`、`apps/mobile`）**：
   - 在 `@cure/design-tokens` 建立「宣纸与松烟」（`xuan`）、「亚麻与深松」（`linen`）、「钛瓷与峡湾」（`porcelain`）、「洞石与群青」（`travertine`）4 套纸墨 × 明暗 `8` 组 OKLCH 矩阵，将暗色 `--ink-secondary` 提至 `L=0.858`、`--ink-muted` 提至 `L=0.748`，由 `verify-tokens.mjs` 自动强制校验 100% sRGB 色域、WCAG 2.1 AA+/AAA 与 APCA-W3 `|Lc|`（正文 `>= 75`，辅助文字与强调色 `>= 55`）。
   - 所有阴影统一由 `color-mix(in oklch, var(--shadow-base) ..., transparent)` 跟随当前纸墨主墨色派生；由 `@cure/design-tokens/paper-stocks` 单一真源驱动桌面与 Android `index.html` 首帧前同步设置 `data-theme`、`data-paper`、`data-reading-voice`、`data-reading-scale`、首屏背景色及 `@capacitor/status-bar` 原生状态栏色值。
2. **模块化 `>= 12px` 字号护栏、三声部三字阶排版系统、中文等宽导出回退与双遍无碰撞旁注求解器（`tokens.css`、`base.css`、`flow.ts`、`manuscriptExport.ts`、`ManuscriptView.tsx`）**：
   - 引入 `--type-code: max(12px, 0.875em)`、`--type-pre: max(12px, 0.86em)`、`--type-table: max(12px, 0.92em)`、`--type-quote: max(12px, 0.94em)` 与 `--type-chip: max(12px, 0.88em)` 硬下限变量，消除全部嵌套 `< 12px` 计算字号陷阱；提供 `sans | serif | mixed`（西文 Newsreader 衬线配中文黑体）三种阅读声部与 `compact | standard | relaxed` 三档字阶，行宽 `--measure`（`600 / 640 / 700px`）随字阶联动。
   - 标题负字距仅在 `:lang(en)` 生效，正文启用 `overflow-wrap: break-word`、`line-break: strict`、`hanging-punctuation: first allow-end`、`text-wrap: balance / pretty` 与表格/列表/读数 `tabular-nums`；在 `manuscriptExport.ts`、`manuscriptClientExport.ts`、`manuscriptClientDocx.ts` 与 `sandbox.ts` 的等宽字体栈中补齐中文黑体回退。
   - 在 `packages/core/src/flow.ts` 新增双遍无碰撞 `solveMarginaliaLayoutDetailed`（正向推挤 + 基于正文高度 `bottomLimit` 反向回拉并同步旁注栏 `minHeight`），并在手稿顶栏提供零灰色说明文字的四行分段 `Aa` 弹出层。
3. **`4px` 同心圆角阶梯、去装饰化功能微原语与检视器减法（`components/ui/SectorStateRing.tsx`、`components/desk/*`、`LeafInspectorDrawer.tsx`）**：
   - 统一 `4 / 8 / 12 / 16 / 20px` 圆角阶梯并严格遵循 `R_outer = R_inner + Padding` 同心几何；全界面 Lucide 图标统一锁定 `strokeWidth={1.65}`，子白板与手机微缩星图开启 `vectorEffect="non-scaling-stroke"`，知识图谱与远景画布通过 `MutationObserver` 实时采样当前纸墨配色。
   - 引入 `15px` 奇数像素对齐的 `SectorStateRing` 扇形进度环、`6px` `.ui-telemetry-dot` 光学状态点与 `12px` `.ui-protocol-badge` 等宽协议铭牌；移除 `LeafInspectorDrawer` 空关系段落的三段灰色说明文字，折叠为单行 `反向链接 0 · 潜在提及 0 · 正向链接 0` 计数摘要，并对设置面板长路径应用 `formatMiddleEllipsisPath` 中间省略。
4. **双任务栏盲测通过的计算几何二维主图标与 Android 平板触控精修（`apps/desktop/build/icon.*`、`CureLogo.tsx`、`site/`、`apps/mobile`）**：
   - 采用双闭合路径编译并通过 `#2A3752` 与 `#EEF2F8` `24px / 32px` 双任务栏盲测的 `modular-golden-interlock` 标志（朱砂 `#D9483B` + 琥珀 `#F59E0B`，`11.5%` 负空间呼吸槽，零底板外框），统一交付桌面 `4x` 超采样 7 帧 `icon.ico`、`CureLogo.tsx`、`site/icon.svg` 及 Android 自适应前景层与 Android 13+ `<monochrome>` 单色层。
   - 修复 Android 平板双栏分屏下右书脊旁注书签安全间距、`SpineScrubber` 列内 `absolute` 定位、空间全景仅拖拽态显示提示胶囊与 `18px` 点阵纸纹、速记模板右侧渐隐遮罩及 `44px` 触控音频进度轨；同步改版 `site/index.html` 实时纸墨/声部展台与 `1280×640` `docs/images/social-preview.png`。

## 守护测试

- `packages/core/src/__tests__/v080-marginalia-paper.test.ts`
- `apps/desktop/src/renderer/src/components/settings/__tests__/v080AppearanceAndPath.test.ts`
- `apps/desktop/src/renderer/src/components/manuscript/__tests__/v080ManuscriptTypography.test.ts`
- `apps/desktop/src/renderer/src/components/ui/__tests__/spatialV080Primitives.test.ts`
- `apps/mobile/src/sync/__tests__/mobileV080Aesthetics.test.ts`
- `apps/desktop/src/main/__tests__/manuscriptExport.test.ts`

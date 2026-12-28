<div align="center">
  <img src="apps/desktop/build/icon.svg" width="72" height="72" alt="">
  <h1>Cure</h1>
  <p>结合二维白板排布、连续笔记成稿与离线优先 Android / 手机端的本地知识写作工具，支持 S3 对象存储（R2 / MinIO / OSS）、WebDAV 网盘 / NAS、局域网扫码与单容器自托管同步。</p>
  <p><a href="./README.en.md">English</a> · <a href="https://nunupull.github.io/cure/">在线交互体验与手机端沙盒</a> · <a href="https://github.com/nunupull/cure/releases/latest">下载 Windows 与 Android 版 (v0.6.0)</a> · <a href="./docs/architecture.md">架构与同步说明</a> · <a href="./llms.txt">llms.txt</a></p>
</div>

<table>
  <tr>
    <th width="50%">桌面端「白板」视图 · 卡片分组、顺序连线与全格式素材</th>
    <th width="50%">桌面端「分屏」视图 · 左侧白板与右侧连续笔记实时同步</th>
  </tr>
  <tr>
    <td><a href="docs/images/desk-spatial-canvas.png"><img src="docs/images/desk-spatial-canvas.png" alt="Cure 桌面端无限白板界面，展示卡片按章节分组排布、顺序连线、参考线旁注与实时体验卡"></a></td>
    <td><a href="docs/images/split-desk-manuscript.png"><img src="docs/images/split-desk-manuscript.png" alt="Cure 桌面端左右分屏界面，左侧二维白板卡片与右侧连续笔记实时双向同步"></a></td>
  </tr>
</table>

<table>
  <tr>
    <th width="33%">手机端连续流与页边旁注</th>
    <th width="33%">景深一捏看白板全景</th>
    <th width="34%">所见即所得无感编辑</th>
  </tr>
  <tr>
    <td><a href="docs/images/mobile-stream.png"><img src="docs/images/mobile-stream.png" alt="Cure 手机端连续卡片流，右侧露出山茶红实体旁注纸边与书脊刻度"></a></td>
    <td><a href="docs/images/mobile-spatial.png"><img src="docs/images/mobile-spatial.png" alt="Cure 手机端空间全景视角，展示二维分组、红蓝连线与长按叠牌重排"></a></td>
    <td><a href="docs/images/mobile-wysiwyg.png"><img src="docs/images/mobile-wysiwyg.png" alt="Cure 手机端所见即所得富文本编辑器，键盘上方贴合样式栏，无需手写 Markdown 符号"></a></td>
  </tr>
</table>

上图均来自桌面端与手机端实际运行界面。

## 为什么做这个项目

在做专题研究、文献梳理或撰写长文章时，现有笔记与写作工具往往让人在「看清结构」「顺畅成文」和「手机随手记」之间来回割裂：

1. **线性文档笔记软件擅长写定稿，但不擅长前期发散与结构重组。** 手头积累三四十条零散摘录、反例和论点时，单列文档很难直观看出它们之间的并列、因果或先后顺序，调整章节结构只能反复剪切粘贴。
2. **传统无限白板方便理思路，却倒在「写成文章」和「手机端使用」两步。** 在画布上摆好卡片后，动笔写长文还得复制到外部编辑器；到了手机 6 寸竖屏上，传统白板软件要么直接套壳电脑界面极难拖放，要么缩水成简陋收件箱。
3. **市面上的可视化卡片软件多为纯云端闭源订阅制。** 研究资料与草稿强绑定厂商云端，断网受限，也难以长期自主归档或私有化部署。

Cure 在**本地优先、默认明文与数据完全自主可控**的前提下，把电脑端与手机端统一在同一份本地数据模型上：白板、分屏、笔记与脑图是同一批卡片的四种实时视图；在手机上则转译为更契合单手触控的「活的纸卡册」，出门在外能离线随手记、所见即所得编辑与叠牌整理，回到电脑前所有卡片已按语义归组就位。

### 与常见方案的对比

| 对比维度 | 传统线性文档 / 双链笔记 | 通用白板 / 思维导图软件 | 纯云端订阅制视觉笔记软件 | Cure |
| --- | --- | --- | --- | --- |
| 从卡片排布到连续长文成稿 | 只能单列线性编辑，缺乏二维全局视角 | 仅适合发散排布，成文需手动复制 | 部分支持分组，但缺少连续稿纸流与段落过渡句 | 同一批卡片在白板、分屏、笔记、脑图与全局知识图谱（`Ctrl+5`）间实时同步（支持无损 GFM 表格、离线 KaTeX 公式、`![[卡片#小节]]` 跨板嵌入、`@citekey` 引文与 `GB/T 7714` / `APA 7` 参考文献），支持纯本地导出原生可检索 `.pdf`（内嵌 MathML 矢量公式）、带 `<w:tbl>` 表格与脚注的 Word `.docx`、纯矢量白板 `.svg` 海报、`.bib` 题录、印刷级 `.html` 与 `.zip` |
| 手机端日常记录与整理体验 | 手机敲 Markdown 符号繁琐 | 6 寸屏拖画布、拉连线极为别扭 | 手机端多为轻量化查看或受限收件箱 | 签名 Android 原生 `.apk`（`4.96 MB`）与离线 PWA：五端统一无损学术 Yjs 编辑（含 `[[`/`![[`/`#`/`@citekey` 触控补全与拼音输入防抖）、按会话记录的 30 版本历史恢复、离线读剪藏全文与 60fps 双指缩放 3 页 LRU 读 PDF、倍速拖动语音播放器、新建子白板与一键撤销横幅 |
| 文献研读到写作的衔接 | 依赖外部 PDF 阅读器摘录粘贴 | 仅能贴静态截图或附件链接 | 支持程度不一且依赖云端解析 | 内置本地 PDF 流式阅读、双栏学术论文防串列智能划词、`2x DPR` 图表框选截屏入库 + 局部离线 OCR 题注、零依赖 `.bib`/`.ris` 双向导入导出、涵盖全部数字 PDF 内页与导入文档的全文检索，以及支持流式输出与 PDF 页码检索引用的本地 BYOK AI 助手 |
| 数据归属与多端同步 | 本地 Markdown 或云端订阅 | 多为云端项目制 | 闭源订阅制，数据在厂商云端 | 默认本机 SQLite WAL 存储、含单卡 50 版本历史的 `.curebak` 整库校验备份、流式 Markdown 文件夹导入与历史安全的无引用附件清理（`cure gc`）；支持局域网扫码、零服务端 S3 对象存储直连（R2 / MinIO / OSS）、追加式 WebDAV 网盘/NAS（含 1-GET 历史检查点快进与多代际口令轮换 E2EE）及带防爆破限流与在线改密的单容器 Docker 自托管同步服 |

## 核心能力

- **桌面端五视图实时联动（含 `Ctrl+5` 全局知识图谱）、白板矢量海报导出与离屏原生 `.pdf` / `.docx` 出版。** 快捷键 `Ctrl/Cmd + 1 / 2 / 3 / 4 / 5` 在白板、分屏、连续笔记、脑图与 60fps Canvas2D 知识图谱（融合双链、嵌入、子白板、文献引注与标签五类关系，支持全库/两跳邻域切换与节点直拖入板）间切换。白板支持四向快连端口、双击连线语义关系标签、键盘方向键微调与 `Alt+方向键` 近邻跳焦、全操作撤销保护，以及一键导出纯矢量 `.svg` / `2x .png` 海报；五端共享 `@cure/core` `yjsAcademicCodec` 无损支持表格、离线 KaTeX 公式、`cure-blob://` 图片、提示块、`![[卡片#小节]]` 实时嵌入与 `@citekey` 引文补全，可纯本地导出离屏渲染的原生可检索 `.pdf`（内嵌 W3C MathML 矢量公式与页边旁注）、带原生 `<w:tbl>` 表格与脚注的 Word `.docx`、`.bib` 题录、印刷级 `.html`、`.zip` 与 `.md`。
- **Android 原生客户端（`4.96 MB .apk`）与全功能学术手机端（`@cure/mobile`）。** 移动端与桌面端共用同一套无损学术 Yjs 编解码器，配备贴合软键盘的 `[[` / `![[` / `#` / `@citekey` 触控补全条（含中文拼音输入法 `composing` 防抖）、按编辑会话建立检查点的 30 版本历史恢复抽屉、新建子白板、跨白板移卡与一键撤销横幅；支持系统 `ACTION_SEND` 双向收发（外部 PDF/图片离线入库、向外分享「宣纸长图」PNG 或带汇总参考文献的整卷 `.md`）、带时长兜底与 `1x/1.5x/2x` 倍速切换的触控语音播放器、严格锁定未上传附件的离线缓存管理器、离线剪藏全文阅读器以及 60fps 双指缩放 3 页 LRU PDF 阅读器。
- **用户自配置四通道自动同步、多代际密钥环轮换、1-GET 检查点快进与加固自托管服。** 支持同 Wi-Fi 扫码直连（完整同步 PDF 批注、`.bib` 题录与卡片历史）、零服务端 Cloudflare R2 / MinIO / 阿里云 OSS / AWS S3 直连同步、坚果云 / Nextcloud / 群晖 NAS WebDAV 追加式同步（支持新设备 `1` 次 `GET` 检查点快进与多代际 E2EE 口令轮换），以及单容器 `apps/sync-server` 自托管同步服（内置 `?token=[REDACTED]` 日志脱敏、`CURE_TRUST_PROXY`、鉴权路由 `8/min` 防爆破限流、在线修改密码吊销旧会话与 `25s` WebSocket 保活）。
- **学术双栏 PDF 智能划词、`2x DPR` 图表截屏、全语料全文检索与流式文献溯源 AI 助手。** PDF 阅读器支持双栏版面识别、`2x DPR` 图表区域截屏入库（融合离线 WinRT OCR 题注）与原文闪烁回跳；书摘库支持 `.bib`/`.ris` 导入与全库/引用子集 `.bib` 导出；桌面 `Ctrl+K` 与手机端全局检索均覆盖卡片、文献与批注并呈现安全 `<mark>` 高亮；内置 BYOK AI 助手采用字节稳定的静态系统前缀缓存，支持 SSE 逐字流式输出、流式途中实时停止、`search_sources` / `get_source_annotations` 文献页码检索与可点击 `[[卡片]]` / `[@citekey, p. N]` 跳转芯片。
- **本地优先、大文库 `O(batch)` 增量加速、无引用附件安全清理与 `@cure/cli` 工具链。** 直接使用 Node.js 24+ 内置 `node:sqlite`（万卡规模复合主键 `O(batch)` 时钟检索 + 单卡超过 64 条 `yjs_updates` 自动合并至 `yjs_snapshots`）；支持流式导入嵌套 Markdown 与附件文件夹、导出含单卡 50 版本历史的 `.curebak` 整库 SHA-256 校验归档，以及交叉核验历史记录与待发队列的无引用附件预览清理（设置面板与 `cure gc [--apply]`）。

## 本地运行与构建

运行环境需要 Node.js 24 及以上版本（依赖内置 `node:sqlite` 模块）。

```bash
npm install
npm run dev                                  # 启动 Electron 桌面端（内置局域网手机扫码直连）
npm run dev:mobile                           # 单独启动手机端前端热更新开发服（端口 5178）
npm run dev:sync                             # 本地启动自托管同步服务端（http://127.0.0.1:8787）
npm run typecheck                            # 执行全仓 TypeScript 类型检查
npm test                                     # 校验 OKLCH 对比度并运行全部单元与三端同步集成测试
npm run build                                # 构建手机端、桌面端、同步服务端与 CLI 产物
npm run verify:release                       # 校验版本号对齐、构建产物与合规脱敏门禁
```

构建 Windows 桌面安装包（NSIS 安装程序 + 便携单文件版，自动内嵌构建好的手机端 PWA）：

```bash
npm run build
npm run dist:win --workspace=@cure/desktop
```

## 部署自托管同步服务（同时托管手机端 HTTPS PWA）

同步服务端位于 `apps/sync-server`，单个 Docker 容器同时提供多端同步 API、WebSocket 实时唤醒与手机端 PWA 静态页面：

```bash
cd apps/sync-server
cp .env.example .env
# 使用 openssl rand -hex 32 生成随机密钥，替换 .env 中的 CURE_JWT_SECRET
docker compose up -d --build
```

容器默认监听宿主机 `127.0.0.1:8787`，数据保存在 Docker 卷 `cure_sync_data` 中。配合 Caddy 或 Nginx（参考 `apps/sync-server/Caddyfile.example`）加上 HTTPS 后：

1. 在 Cure 桌面端右上角打开同步设置，填写服务地址并注册首个账号。
2. 注册完成后将 `.env` 中的 `CURE_ALLOW_SIGNUP` 设为 `false`，再次 `docker compose up -d` 关闭公开注册。
3. 在手机浏览器直接访问同一个 HTTPS 域名登录同一账号，添加到主屏幕即可获得完整的离线优先手机端与全天候多端同步体验。

## 仓库目录

仓库采用 npm workspaces 管理：

```text
cure/
├── apps/
│   ├── desktop/          # Electron 桌面端（SQLite WAL 工作池、WebDAV 代理、多格式出版导出、单卡历史与 React 前端）
│   ├── mobile/           # 手机端离线优先 PWA 与 Android 原生客户端（OkHttp3 桥接、离线 3 页 LRU PDF 阅读器、手势白板）
│   └── sync-server/      # 单容器自托管同步服务端（Fastify + WebSocket + SQLite + S3 直传 + 同源托管手机端）
├── packages/
│   ├── core/             # 数据模型、空间索引、二维到一维投影、子白板防环、层级标签与潜在提及、HLC 时钟与导入导出
│   ├── design-tokens/    # 浅色/深色 OKLCH 样式变量与 WCAG 对比度校验脚本
│   ├── sync-protocol/    # 同步协议契约、不可变追加式 WebDAV 增量引擎、连通性诊断、配对码与可选零知识 E2EE
│   └── cli/              # 本地命令行接口
└── docs/
    ├── architecture.md   # 架构与同步协议说明
    └── decisions/        # 关键架构决策记录（ADR）
```

关于数据模型、二维白板到笔记的投影规则、同步协议与本地表结构，详见 [`docs/architecture.md`](./docs/architecture.md)。

## 协同工作流工具

本项目属于一套职责单一、本地优先、基于开放明文格式（`.md`、`.tsv`、`.srt`、`.pdf`、`.canvas`）衔接的个人阅读与写作工具链（完整总索引见 [nunupull.github.io](https://nunupull.github.io/)）：

| 使用场景 | 项目 | 衔接方式 |
| --- | --- | --- |
| 在线外文网页精读 | [ContextFlow](https://github.com/nunupull/contextflow) | 全文语境双语翻译、公式保留、单击原位留痕与本地生词本 |
| 观看外语公开课与访谈 | [SubFlow](https://github.com/nunupull/subflow) | 无字幕视频实时转写、碎轴自动字幕按句意重断句与本地音视频多格式字幕导出 |
| 打印或平板批注外刊 | [Foreign Press PDF](https://github.com/nunupull/foreign-press-pdf) | 将英文长文排成带当页对齐词汇栏、结构图与长难句解析的双语 LaTeX 精读讲义 |
| 纸质文献与板书离线光学扫描 | [OrthoScan](https://github.com/nunupull/ortho-scan) | 零依赖物理光学三维透视寻边、曲面书脊展平、泊松消影与光谱分墨，直出 `~34 KB/页` 可检索 MRC PDF |
| 文献摘录、白板理结构与长文成稿 | **Cure**（本仓库） | 拖入 PDF / Markdown 摘录卡，二维白板排布实时投影为连续长文 |
| 桌面耳机声学调音与盲测 | [Meteor Studio](https://github.com/nunupull/meteor-studio) | 32 段双精度 PEQ、响度对齐盲测与 Equalizer APO 全局桥接工具 |

## 许可证

项目源码采用 [MIT 许可证](LICENSE)。

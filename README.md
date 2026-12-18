# Cure

结合白板排布与连续长文写作的本地优先桌面应用，包含可选的自托管同步服务端。

<table>
  <tr>
    <th width="50%">「案台」视图 · 二维白板卡片分组与脉络连线</th>
    <th width="50%">「对览」视图 · 左侧空间白板与右侧连续长文实时同步</th>
  </tr>
  <tr>
    <td><a href="docs/images/desk-spatial-canvas.png"><img src="docs/images/desk-spatial-canvas.png" alt="案台二维白板界面，展示多张卡片按章节分组排布、逻辑连线、文献页码溯源与右下角缩略导航"></a></td>
    <td><a href="docs/images/split-desk-manuscript.png"><img src="docs/images/split-desk-manuscript.png" alt="对览左右分屏界面，左侧为二维白板卡片与分组，右侧为同一份本地数据实时生成的连续长文与眉批旁注"></a></td>
  </tr>
</table>

上图来自应用实际运行界面。

## 为什么做这个项目

在做专题研究、文献梳理或撰写长文章时，现有的笔记与写作工具往往迫使人在「看清结构」和「顺畅成文」之间二选一：

1. **线性文档笔记软件擅长写定稿，但不擅长前期发散与结构重组。** 当手头积累了三四十条零散的文献摘录、反例和论点时，上下滚动单列文档很难直观看出它们之间的并列、因果或先后顺序，大幅调整章节结构时只能反复剪切粘贴。
2. **传统无限白板与脑图工具方便理思路，却倒在「写成文章」的最后一步。** 在画布上摆好卡片之后，真正开始动笔写几千字长文时，往往还得再打开另一个文档编辑器，把卡片内容逐张复制过去重新排版；一旦后续修改了文稿或调整了白板结构，两边很快就会彻底脱节。
3. **市面上的可视化卡片笔记软件多为纯云端闭源订阅制。** 研究资料与长文草稿强制托管在厂商云端，断网环境下受限，且难以长期自主归档或私有化部署。

Cure 存在的意义，是在**本地优先与数据完全自主可控**的前提下，消除「空间理思路」与「线性写长文」之间的断层：白板上的卡片、左右对照分屏、连续长文稿纸与横向树图并不是需要来回导出的不同文件，而是同一份本地数据的四种实时视图——在白板上调整卡片分组与连线顺序，或直接在长文视图里增删改写、补充段落间的过渡句，两边无需任何手动搬运即可保持同步。

### 与常见方案的对比

| 对比维度 | 传统线性文档 / 双链笔记 | 通用白板 / 思维导图软件 | 纯云端订阅制视觉笔记软件 | Cure |
| --- | --- | --- | --- | --- |
| 从卡片排布到连续长文成稿 | 只能单列线性编辑，缺乏二维全局视角 | 仅适合前期头脑风暴，成文需手动复制到外部编辑器 | 部分支持分组整理，但缺乏连续稿纸流与段落过渡句机制 | 同一批卡片在白板、分屏、连续文稿与树图间直接切换并实时双向同步 |
| 文献研读到写作的衔接 | 通常依赖外部 PDF 阅读器摘录后再粘贴 | 仅能贴静态截图或附件链接 | 支持程度不一，且依赖云端解析存储 | 内置本地 PDF 流式阅读、区域/划词高亮与离线网页剪藏，摘录卡片支持双向回跳原出处 |
| 数据归属与离线可用性 | 本地 Markdown 或云端存储 | 多为云端项目制或孤立单文件 | 账号订阅制，核心数据存放在厂商服务器 | 数据默认保存在本机 SQLite 数据库，完全离线可用，支持导出标准 Markdown 与 `.canvas` |
| 多端同步与自托管门槛 | 需购买官方同步或折腾第三方网盘冲突 | 依赖厂商云端协作 | 仅限官方云服务，按月/年付费 | 提供基于 Node 内置 `node:sqlite` 的单 Docker 容器同步端，无需额外部署 MySQL 或 Redis |

## 可以做什么

- **白板、长文与脑图多视图同步编辑。** 顶部提供“案台”（二维白板）、“对览”（左右分屏）、“文卷”（连续长文）与“脑图”（横向实时树）四种视图（快捷键 `Ctrl/Cmd + 1 / 2 / 3 / 4`）。在案台上可以自由摆放卡片、创建可折叠分组、连接参考线与顺序线，并支持对齐吸附、网格整理、缩略导航图与撤销重做；拖拽位置独立更新，避免触发无关卡片重渲染。切换至对览或文卷后，同一批卡片直接以连续文稿的形式呈现，基于共享 Yjs 文档保持实时同步，也可锁定段落顺序、设置右侧边栏批注或补充仅属于当前长文的过渡句；在脑图中新增或重命名节点会直接同步回案台与文卷。
- **PDF 阅读、网页剪藏与知识网络。** 左侧提供“日笺”（月历 + 每日流 + 当日变动卡片，`Ctrl/Cmd + D`）、“书斋”（懒加载 PDF.js `206 Range` 流式阅读、划词与框选区域高亮、旋转坐标对齐，以及内置 SSRF/DNS Pinning 防护的离线网页剪藏与划线高亮）与“簿目”（可排序/筛选表格与四列拖拽看板，管理状态、标签与文献溯源，`Ctrl/Cmd + L`）；高亮摘录可一键送入案台（眉批或正文）并支持双向回跳原出处，右侧“连络”面板集中展示文献溯源、出现位置与 `[[双向链接]]`。
- **浅色与暗色排版主题。** 内置浅色与暗色两套配色，所有文本与六种卡片底色均满足 WCAG 2.1 对比度要求（由 `npm run verify:tokens` 自动校验），支持无衬线与衬线两套中文字体切换。
- **本地 SQLite 存储与全文检索。** 桌面端与服务端均直接使用 Node.js 24+ 内置的 `node:sqlite`，无需编译原生 C++ 扩展。本地采用 SQLite WAL 模式与读写分离工作线程保存卡片、画布与离线同步队列，配合 `U+3164` 分隔符与 FTS5 实现无需外部词典的中英文全文检索。
- **AI-Native、活笺沙箱与自由手绘墨水。** 基于统一 `defineOperation` 能力层同时驱动内置 BYOK/本地模型 AI 助手（OpenAI 兼容接口、`safeStorage` 密钥加密、步数/Token/写入硬预算熔断、新建卡片自动标注「AI」，`Ctrl/Cmd + J`）与外部 `packages/cli`（CLI 与 MCP `stdio` / `127.0.0.1` HTTP 服务，`0o600` 令牌 + `timingSafeEqual` 校验，支持桌面端实时白板截图自检）；按 `W` 可新建运行在隔离 `about:srcdoc` 沙箱中的「活笺」JSX/TSX 交互卡（Sucrase 编译、零 `eval` DataField DAG 公式、自适应死循环插桩 + 看门狗强杀、主题热注入）；按 `I` 可开启 `perfect-freehand` 自由手绘墨水与橡皮擦。
- **开放格式双向导入与导出。** 支持导入标准 JSON Canvas 1.0（`.canvas`，兼容 Obsidian 导出并自动重映射 UUID）与 Markdown（`.md`，按 `## ` 二级标题拆分为带顺序连线的卡片）为新案台，也可直接将 `.pdf`、`.md` 或 `.canvas` 文件拖入案台；导出支持整卷 Markdown（`.md`）、JSON Canvas 1.0（`.canvas`）、整库 JSON 备份与 PDF。
- **单容器自托管同步服务（默认明文，可选 E2EE）。** `apps/sync-server` 基于 Fastify、WebSocket 与 `node:sqlite` 构建，单个 Docker 容器即可部署在个人服务器上，用于多设备间增量同步文本（Yjs CRDT）、结构化字段（HLC 字段级合并）与内容寻址 PDF 附件去重传输，无需额外部署外部数据库。默认以明文模式（`none`）存储；如需零知识加密，可在同步设置中按需开启端到端加密（WebCrypto `PBKDF2-SHA256` + `AES-256-GCM` / `HMAC-SHA256`，口令与盐值仅留存本机）。设置面板同时提供连通性测试、已登录设备列表与远程踢出功能，关闭窗口前若仍有未同步变更会自动提醒。

## 本地运行与构建

运行环境需要 Node.js 24 及以上版本（依赖内置 `node:sqlite` 模块）。

```bash
npm install
npm run dev                                  # 启动 Electron 桌面端开发环境
npm run dev:web --workspace=@cure/desktop    # 仅在浏览器中预览前端界面（http://localhost:5189）
npm run dev:sync                             # 本地启动同步服务端（http://127.0.0.1:8787）
npm run typecheck                            # 执行全仓 TypeScript 类型检查
npm test                                     # 校验配色对比度并运行单元测试
npm run build                                # 构建桌面端、同步服务端与 CLI/MCP 产物
npm run dist:win --workspace=@cure/desktop   # 打包 Windows 安装版（NSIS）与便携版（依赖 electron-builder）
```

浏览器预览模式下会自动使用独立的 `localStorage` 存储数据，不会影响桌面端本地数据库。

### CLI 与 MCP 接入

`packages/cli` 构建后可直接作为命令行工具或 MCP 服务器供外部 AI 客户端调用：

```bash
node packages/cli/dist/index.mjs desks                          # 列出本地案台
node packages/cli/dist/index.mjs mcp                            # 启动 MCP stdio 服务
node packages/cli/dist/index.mjs mcp --http --port 8791         # 启动仅监听 127.0.0.1 的 MCP HTTP 服务（令牌以 0o600 写入本地）
```

## 部署自托管同步服务

同步服务端位于 `apps/sync-server`，通过 Docker Compose 启动：

```bash
cd apps/sync-server
cp .env.example .env
# 使用 openssl rand -hex 32 生成随机密钥，替换 .env 中的 CURE_JWT_SECRET
docker compose up -d --build
```

容器默认监听宿主机 `127.0.0.1:8787`，数据保存在 Docker 卷 `cure_sync_data` 中。可参考 `apps/sync-server/Caddyfile.example` 使用 Caddy 或 Nginx 配置 HTTPS 与 WebSocket 反向代理：

1. 在 Cure 桌面端右上角打开同步设置，填写服务地址并注册账号。
2. 首个账号注册完成后，可将 `.env` 中的 `CURE_ALLOW_SIGNUP` 设为 `false`，再次执行 `docker compose up -d` 关闭公开注册。

## 目录与参考文档

仓库采用 npm workspaces 管理：

```text
cure/
├── apps/
│   ├── desktop/          # Electron 桌面端（主进程 SQLite WAL 工作池、预加载脚本、React 前端）
│   └── sync-server/      # 单容器自托管同步服务端（Fastify + WebSocket + SQLite + 附件存储）
├── packages/
│   ├── core/             # 数据模型、空间索引、二维到一维文序投影、HLC 时钟、全文检索分词与导入导出
│   ├── design-tokens/    # 浅色/暗色 OKLCH 样式变量、主题初始化脚本与 WCAG 对比度校验脚本
│   ├── sync-protocol/    # 同步协议 Zod 数据契约、客户端增量同步状态机与可选 WebCrypto E2EE
│   └── cli/              # 命令行工具与 MCP stdio / 本地 HTTP 服务
└── docs/
    └── architecture.md   # 架构与设计说明
```

关于数据模型、二维白板到长文的投影规则、同步协议与本地表结构，详见 [`docs/architecture.md`](./docs/architecture.md)。

## 许可证

项目源码采用 [MIT 许可证](LICENSE)。

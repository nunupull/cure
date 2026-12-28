<div align="center">
  <img src="apps/desktop/build/icon.svg" width="72" height="72" alt="">
  <h1>Cure</h1>
  <p>结合二维白板排布、连续笔记成稿与离线优先 Android / 手机端的本地知识写作工具，支持 S3 对象存储（R2 / MinIO / OSS）、WebDAV 网盘 / NAS、局域网扫码与单容器自托管同步。</p>
  <p><a href="./README.en.md">English</a> · <a href="https://nunupull.github.io/cure/">在线交互体验与手机端沙盒</a> · <a href="https://github.com/nunupull/cure/releases/latest">下载 Windows 与 Android 版 (v0.4.0)</a> · <a href="./docs/architecture.md">架构与同步说明</a> · <a href="./llms.txt">llms.txt</a></p>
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
| 从卡片排布到连续长文成稿 | 只能单列线性编辑，缺乏二维全局视角 | 仅适合发散排布，成文需手动复制 | 部分支持分组，但缺少连续稿纸流与段落过渡句 | 同一批卡片在白板、分屏、笔记与脑图间实时同步（支持无损 GFM 表格、离线 KaTeX 公式、内嵌图片、提示块与 `[[` / `#` 自动补全），支持一键离线导出带原生脚注与插图的 Word `.docx`、印刷级 `.html` 与 `.zip` |
| 手机端日常记录与整理体验 | 手机敲 Markdown 符号繁琐 | 6 寸屏拖画布、拉连线极为别扭 | 手机端多为轻量化查看或受限收件箱 | 签名 Android 原生 `.apk` 与离线 PWA：系统分享直收 PDF 文献/图片/文本、离线语音速记卡片、所见即所得编辑、离线 3 页 LRU 读百页 PDF、子白板面包屑、景深全景与长按叠牌 |
| 文献研读到写作的衔接 | 依赖外部 PDF 阅读器摘录粘贴 | 仅能贴静态截图或附件链接 | 支持程度不一且依赖云端解析 | 内置本地 PDF 流式阅读、双栏学术论文防串列智能划词、`2x DPR` 图表/公式框选截屏入库 + 局部离线 OCR 题注、全格式文档解析与网页剪藏，支持双向一键闪烁回跳原文坐标 |
| 数据归属与多端同步 | 本地 Markdown 或云端订阅 | 多为云端项目制 | 闭源订阅制，数据在厂商云端 | 默认本机 SQLite WAL 存储与 `.curebak` 整库校验备份；支持局域网扫码直连、零服务端 S3 对象存储直连（Cloudflare R2 / MinIO / 阿里云 OSS / AWS S3）、坚果云防限流加固的追加式 WebDAV 网盘/NAS 同步及单容器 Docker 自托管同步服（可选零知识 E2EE） |

## 核心能力

- **桌面端四视图实时同步、空间跨板剪贴板、无损学术块编辑器与多格式出版导出。** 快捷键 `Ctrl/Cmd + 1 / 2 / 3 / 4` 随时切换。白板支持 `Ctrl/Cmd + C / V / D` 跨板复制粘贴、系统剪贴板截图直贴鼠标坐标、`Alt + 拖拽` 创建同源跨位引用、多选等距分布与按顺序线拓扑对齐、可折叠分组、带防环检测与面包屑的「子白板」入口卡，以及脑图视图直接拖拽节点改父级；块编辑器原生无损支持 GFM 表格（`Tab` 跳格）、按需离线 KaTeX 公式（`$...$` / `$$...$$`）、`cure-blob://` 内嵌图片、五类语义提示块与 `[[卡片#小节]]`（含悬停摘要预览）及 `#父标签/子标签` 行内自动补全；定稿可纯本地导出带标准页脚脚注与内嵌图片的 Word `.docx`、印刷级单文件 `.html`、便携 `.zip` 与 `.md`。
- **Android 原生客户端（`.apk`）与「活的纸卡册」离线优先 PWA（`@cure/mobile`）。** 提供正式签名 Android 安装包（内置 OkHttp3 原生网络桥接，直连局域网 HTTP、WebDAV、S3 对象存储与自建服零跨域拦截），支持从微信、浏览器或文件管理器通过系统「分享到 Cure」（`ACTION_SEND` / `ACTION_SEND_MULTIPLE`）直接接收文本、PDF 论文与图片流式落入本地离线库，内置离线语音速记卡片（`MediaRecorder`）、桌面长按快捷方式与 11 层实体返回键栈；内置 100% 离线 3 页画布 LRU PDF 阅读器（支持双栏划词摘录、断网导入自动排队并在重连后同步至桌面阅读器），配合子白板导航、公式与表格排版、景深一捏、页边旁注与零 Markdown 符号的所见即所得编辑。
- **用户自配置四通道同步（局域网扫码 + S3 对象存储直连 + WebDAV 网盘/NAS + 单容器自托管同步服）。** 在家同 Wi-Fi 下扫码即可直连桌面 SQLite 数据库；无需购买云服务器，即可直接配置 Cloudflare R2、局域网 MinIO、阿里云 OSS 或 AWS S3 进行零服务端增量同步（WebCrypto SigV4 签名 + `ListObjectsV2` `start-after` 服务端跳过历史批次），或连接坚果云、Nextcloud、群晖 NAS 与 Alist 的 WebDAV 目录（内置 `heads/<deviceId>.json` `O(1)` 空闲索引、坚果云单并发节流与 `429`/`503` 自动退避，绝不覆盖单文件 `.db`）；也可一键生成 `docker-compose.yml` 部署 `apps/sync-server`，并用 `cure-sync://v1/` 配对码或二维码一步完成跨端配置（可选开启 WebCrypto AES-256-GCM 零知识端到端加密与严格的附件 SHA-256 完整性校验）。
- **学术双栏 PDF 智能划词、`2x DPR` 图表区域截屏、层级标签看板与单卡时间机器。** PDF 阅读器内置双栏学术版面识别与跨行拼接，框选模式下直接裁剪 `2x DPR` 高清图表/公式 PNG 位图存入本地 CAS 附件库并自动拼合选区离线 WinRT OCR 检索题注，支持从白板图文卡片一键跳回原 PDF 页码并高亮闪烁目标矩形；「表格」提供支持 `#父标签/子标签` 层级钻取的表格台账与分组看板双视图；卡片详情抽屉支持未链接「潜在提及」一键关联双链，并内置单卡 50 版本历史时间机器（自动记录远端同步冲突，支持行级对比与一键无损恢复）。
- **本地优先、明文存储与整库校验备份。** 桌面端与服务端均直接使用 Node.js 24+ 内置 `node:sqlite`，无需编译 C++ 原生扩展；支持一键导出含全部附件 SHA-256 清单的 `.curebak` 单文件离线备份并原子校验恢复，支持双向导入导出标准 Markdown（`.md`）与 JSON Canvas 1.0（`.canvas`）、可选本地文件夹镜像及本机 Ollama 混合语义检索。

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

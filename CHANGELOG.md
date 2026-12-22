# CHANGELOG.md

本项目遵循语义化版本规范：向后兼容的缺陷修复递增修订号（如 `0.1.1`），向后兼容的体验或能力增强递增次版本号（如 `0.2.0`），涉及不兼容存储协议变更时递增主版本号（如 `1.0.0`）。

## [0.2.0] - 2026-12-23

### 手机端独立 PWA（`@cure/mobile`）与多端实时同步
- **手机端「活的纸卡册」极简交互**：新增独立手机端 PWA（`apps/mobile`），去除常驻底栏、目录树和满屏工具栏，围绕 6 寸单手触控重构五项核心交互——**景深一捏**（连续阅读流与二维白板微缩图无级切换）、**实体页边旁注**（右缘露出的山茶红纸边可单指拉出旁注抽屉并顺手追加）、**下拉撕纸与上甩静默归位**（写完上甩按中英文词项相似度自动匹配最佳分组，支持顶部胶囊撤回改组）、**一指叠牌改拓扑**（全景视图长按叠到卡片右缘吸附为旁注、拖到旁侧重排顺序或拖入分组）以及 **Apple Wallet 卷宗叠**（自带真实白板排布与连线的微缩星图封面）。
- **手机端零 Markdown 符号的所见即所得编辑**：集成 TipTap 富文本与 `visualViewport` 键盘贴合触控栏，标题、加粗、荧光高亮、待办复选框、列表、引用与行内代码均按排版原样编辑并自动防抖保存；键盘上方内置「关联卡片」与「标签」一键选择条，无需在手机符号盘翻找 `[` `]` `#`；连续阅读流里可直接单指勾选待办事项。
- **离线优先与双通道同步（局域网扫码 + 自托管云端直连）**：
  - **局域网零配置直连**：桌面端新增局域网手机桥接（`mobileBridge.ts`）与顶部栏「手机扫码直连」二维码弹窗（`MobilePairModal.tsx`），自动优先筛选物理局域网网卡、160 位配对码鉴权与 SSE 实时推送；手机端保存编辑时生成增量 Yjs CRDT 更新（`buildMarkdownYjsUpdate`），与桌面端已打开的卡片编辑器实时收敛。
  - **公网自托管云同步与离线可用**：`apps/sync-server` 单容器服务端新增同源直接托管 `@cure/mobile` HTTPS PWA 与附件查询令牌流式访问；手机端内置 Service Worker 与 IndexedDB 本地整库缓存及离线变更队列（`offlineVaultCache.ts`、`cloudSyncEngine.ts`），支持 WebSocket 实时唤醒与 JWT 自动续期，地铁或飞行模式下可正常读写、记日记和新建卡片，恢复网络后自动补推收敛。
- **手机端今日日记、图片灯箱、音视频播放与文档划句抽旁注**：内置与桌面端互通的「今日日记」（`daybookDate`），支持图片全屏放大查看、本地音视频原生内嵌播放，以及 PDF / Word / PPT / Excel / EPUB / 网页剪藏流式正文阅读与划选句子一键「抽为旁注」。

### 桌面端全格式万能白板与体验重塑
- **全格式文件直拖入板与离线文档解析**：白板支持直接拖入图片、PDF、Word（`.docx`）、PowerPoint（`.pptx`）、Excel（`.xlsx`/CSV）、EPUB、HTML、RTF、Markdown、代码与压缩包或粘贴视频/网页链接生成可预览卡片；Windows 10/11 扫描版 PDF 自动调用系统原生 WinRT OCR 生成透明可选中文字层并纳入全文检索。
- **全局直白命名、全新品牌图标与桌面视觉打磨**：统一界面用语为直白的「白板 / 分屏 / 笔记 / 脑图 / 日记 / 书摘 / 表格」，重绘应用图标与默认欢迎白板（内嵌四视图实时交互体验卡），优化画布拖拽与鼠标滚轮缩放手感；退出桌面窗口前若存在未上传的同步队列或本地附件，自动弹出防丢提醒。
- **开箱即用的桌面打包流水线**：`electron-builder.yml` 与 `scripts/check-release.mjs` 完整纳入 `@cure/mobile` 静态产物（`extraResources/mobile-dist`）与 7 个工作区版本一致性校验，补齐桌面-同步服-手机三端闭环同步集成测试（共 82 项自动化测试）。
- **数据兼容性**：从 `0.1.x` 升级时完全兼容现有本地 SQLite（Schema v5）与 `apps/sync-server` 同步协议，原有本地白板、卡片、Yjs 历史、文献与附件全部原样保留。

## [0.1.1] - 2026-12-22

### 修复与可靠性加固
- **同步目标切换防串库与在途任务即时中止**：在 `packages/sync-protocol` 中新增 `SyncEngine.cancel()` 与 `reportWarning()`，并在主进程新增 `cure:sync:bind-target` IPC 及 `vault_meta.sync_target_key` 校验。退出登录或切换服务器/账号时立即通过单调会话代次中止在途网络请求，切换目标时自动重置 `last_pulled_seq = '0'` 并清空旧目标的 `sync_outbox` 与 `staged_remote_fields`，杜绝跨账号误推队列或跳过游标。
- **跨分页字段持久化暂存与 Yjs 正文协同收敛**：新增 Schema v5 `staged_remote_fields` 表持久化暂存跨 400 条分页批次到达的不完整实体字段，凑齐必需外键后原子落盘并提交 `field_clocks`；新增 `apps/desktop/src/main/yjsReconcile.ts`，拉取远端 `yjs_updates` 后实时重算合并后的 `leaves.content_md` / `plain_text` 与 `search_fts` 索引，避免双设备并发编辑正文出现最后写入覆盖丢字。
- **附件大文件上传、流式 SHA-256 校验与诚实告警态**：为 `apps/sync-server` 的 `PUT /v1/vaults/:vaultId/blobs/:blobId` 路由补齐 `bodyLimit: cfg.maxBlobBytes`（支持超过 Fastify 默认 1 MiB 限制的大体积 PDF 上传）与流式 SHA-256 摘要核验；桌面端 `syncClient.ts` 在遇到对象存储 `307` 重定向时自动剥离 `Authorization` 请求头，下载附件后核验 SHA-256 摘要，传输或校验失败时将状态如实置为 `warning` 并在同步设置面板提示。
- **SQLite 降级保护、工作线程迁移备份防死锁、损坏 JSON 容错与界面错误边界**：在 `apps/desktop/src/main/db/worker.ts` 中新增 `PRAGMA user_version` 降级保护（检测到高版本数据库时拒绝打开以防数据损坏），并将迁移前备份切换为同步原子 `VACUUM INTO` 消除 `node:sqlite` `backup()` 在 `worker_threads` 内升级旧库时的潜在死锁；主进程所有数据库 JSON 列读取改为经由 `safeParseJsonRow` 容错回退；前端根部接入 `ErrorBoundary.tsx` 防止局部渲染异常导致整窗白屏。

### 工程、容器与维护
- **测试与迁移冒烟套件**：新增 `apps/desktop/src/main/__tests__/yjsReconcile.test.ts`、`apps/desktop/src/main/__tests__/migrationSmoke.test.ts`、`packages/sync-protocol/src/__tests__/sync.test.ts` 以及 `apps/sync-server/src/__tests__/server.test.ts`。
- **单源版本对齐、容器加固与原生 CI**：对齐根目录、所有子工作区与 `package-lock.json` 版本，新增 `npm run verify:release` 门禁脚本与 `.github/workflows/ci.yml`；加固 `apps/sync-server/Dockerfile` 并补齐 `.dockerignore`、`SECURITY.md`、`CONTRIBUTING.md` 与 Issue 模板。

## [0.1.0] - 2026-12-18

### 初始公开版本
- 提供二维白板、左右分屏、连续笔记与横向实时树四视图实时联动编辑，基于共享 Yjs 文档与二维空间投影规则消除卡片排布到长文成稿的断层。
- 内置日记、表格与书摘（PDF.js `206 Range` 流式阅读、划词与区域高亮、SSRF 防护离线网页剪藏），支持摘录一键送入白板与双向回跳溯源。
- 采用 Node.js 24+ 内置 `node:sqlite` WAL 读写分离工作线程、中英文 FTS5 全文检索、WCAG 2.1 校验的浅色/暗色排版主题，以及基于 Fastify + WebSocket + `node:sqlite` 的单容器自托管同步服务端。

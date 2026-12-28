# AGENTS.md — Cure 开发与长期维护规范

本文件供后续接手维护的人类开发者与 AI 编程助手（Codex / Claude / Gemini / Antigravity 等）阅读。开始任何修改或跨代升级前，请先阅读全项目统一规范 **[docs/ENGINEERING_CONSTITUTION.md](./docs/ENGINEERING_CONSTITUTION.md)**，再阅读本文件、`docs/decisions/`、`BACKLOG.md` 与 `RELEASE.md`。

## 1. 产品定位与禁止破坏的边界

Cure 是一个**结合二维白板卡片排布与连续长文成稿的本地优先桌面应用**，配有可选的单容器自托管同步服务端。长期维护必须守住以下边界：

1. **本地优先与用户数据绝对安全。** 所有卡片（`leaves`）、案台（`desks`）、分组（`folios`）、落笺位置（`placements`）、连线（`threads`）、文献与剪藏（`sources` / `annotations`）默认保存在本机 SQLite WAL 数据库（`vault/cure.db`）。即使完全断网或从不配置同步服务器，应用的全部核心功能也必须完整可用；读取 JSON 列必须走 `safeParseJsonRow` 容错，避免单行脏数据阻塞整个文库加载。
2. **跨账号与跨服务器同步目标隔离。** 桌面主进程通过 `cure:sync:bind-target` IPC 与 `vault_meta.sync_target_key` 绑定当前远端目标标识 `(normalizedServerOrigin, vaultId, userId)`。退出登录或切换服务器/账号时，`SyncController` 通过单调递增的会话代次立即调用 `SyncEngine.cancel()` 中止在途同步任务；当目标切换时，主进程原子重置 `last_pulled_seq = '0'` 并清空旧目标遗留的 `sync_outbox` 与 `staged_remote_fields`，防止旧账号队列误推至新服务器。
3. **跨分页同步暂存与 Yjs 正文协同收敛。** 远端分页拉取（每页 400 条操作）不得假定同一实体的所有必需字段出现在同一批次。缺少骨架外键的部分字段（含父文献尚未到达的跨页 `annotation`）必须持久化暂存于 SQLite `staged_remote_fields` 表（实体墓碑化时须即时清空遗留暂存桶），待必需字段收齐后一次性落表并写入 `field_clocks`。拉取远端 `yjs_updates` 后，必须经由 `reconcileYjsUpdatesToMarkdown` 重算 `leaves.content_md` / `plain_text` 并通过 `searchFtsHelper.ts`（`search_fts_map` `WITHOUT ROWID` 映射表，Schema v6）点查更新 `search_fts` 索引；当远端 LWW `contentMd` 字段胜出且无伴随 `yjs_update` 时须自动合成因果 Yjs 增量，避免双设备并发编辑或快照压实后失步。
4. **“已同步”状态必须覆盖附件完整性。** 同步服务端 `PUT /v1/vaults/:vaultId/blobs/:blobId` 启用路由级 `bodyLimit: cfg.maxBlobBytes` 并执行流式 SHA-256 摘要校验；桌面端下载远端附件（含 S3 预签名 `307` 重定向时自动剥离 `Authorization` 头）同样逐块校验 SHA-256 摘要；若任何附件上传、下载或摘要校验失败，同步状态必须停留在告警状态（`warning`）并在界面提示重试，不得误报为 `synced`。
5. **数据库升级向后兼容与降级保护。** `apps/desktop/src/main/db/migrations.ts` 只允许追加递增版本号的非破坏性迁移脚本（当前最新 Schema v6，含 `search_fts_map(leaf_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL) WITHOUT ROWID, STRICT` FTS5 点查映射表，执行前自动备份 `.bak` 并在失败时关闭句柄回滚）；`apps/desktop/src/main/db/worker.ts` 检测到 `PRAGMA user_version` 高于当前客户端支持版本时必须直接拒绝打开，严禁在旧版本软件中破坏高版本数据库。
6. **视觉对比度与平实中文文档风格。** 所有主题样式变量修改必须通过 `npm run verify:tokens` 的 WCAG 2.1 对比度校验；`README.md`、架构说明与发布记录一律使用平实、自然的人类开发者中文，不使用表情符号、不堆砌宣传词，且不在任何代码或文档中提及第三方商业竞品名。

## 2. 核心目录与模块职责

- `packages/core/`：跨端共享的数据契约（Zod）、带 `120s` 漂移护栏与 `clampRemoteHlc` 的混合逻辑时钟（`hlc.ts`）、零静态 `yjs` 捆绑开销的五端共享无损学术 Yjs 编解码与快照合并器（`yjsAcademicCodec.ts`）、增量关系图索引（`relationIndex.ts` `VaultRelationIndex`，`O(deg)` 局部重算）、基于二叉最小堆的二维空间到一维长文确定性投影与双遍无碰撞页边旁注求解器（`flow.ts` `PlacementRankMinHeap` / `solveMarginaliaLayoutDetailed`）、内置学术白板/卡片模板、五视图欢迎种子与全图 UUID 重映射实例化器（`templates.ts` / `desk-template-seeds.ts` / `demo-seed.ts`）、子白板入口卡与 BFS 有向无环图环路防护及面包屑解析（`subdesk.ts` / `assets.ts`）、跨白板 `![[卡片#小节]]` 实时嵌入切片与分支防环展开（`transclusion.ts`）、零依赖 BibTeX/RIS 题录解析与 `GB/T 7714` / `APA 7` 参考文献编译器（`bibParser.ts` / `bibliography.ts`）、两阶段拓扑缓存与 `Int32Array` 结构数组渐进式全库/两跳知识图谱及矢量导出器（`knowledge-graph.ts` / `knowledge-graph-svg.ts`）、白板纯矢量 `.svg` 与全属性无损 JSON Canvas 1.0 `.canvas` 往返编解码（`desk-svg-export.ts` / `markdown.ts`）、共享 Myers 行级差异对比（`diff.ts`）、多级 `#父标签/子标签` 树、潜在未链接提及识别与 `[[卡片#小节|别名]]` 小节锚点解析（`graph.ts` / `wikilink.ts`）、多选拓扑重排与脑图改父节点纯函数、双栏学术 PDF 选区重组、R-Tree 空间索引（`spatial.ts`）、中英文单字精确与连续短语加权 FTS5 分词（`cjk-fts.ts`）、带中文等宽回退的交互沙盒（`sandbox.ts`）与撤销栈（`undo.ts`）。
- `packages/design-tokens/`：宣纸（`xuan`）、亚麻（`linen`）、钛瓷（`porcelain`）与洞石（`travertine`）4 套纸墨 × 明暗 8 组 OKLCH 色彩矩阵、本色 Bezold-Brücke 阴影耦合、模块化 `max(12px, ...)` 字号护栏与三声部（`sans | serif | mixed`）× 三字阶（`compact | standard | relaxed`）排版变量、`4/8/12/16/20px` 同心圆角与功能微原语样式（`tokens.css` / `base.css`）、跨端共享纸墨色值真源与首帧引导脚本（`paperStocks.ts` / `theme-bootstrap.js`），以及校验全部 8 组矩阵 sRGB 色域、WCAG 2.1 AA+/AAA 与 APCA-W3 `|Lc|` 的 `verify-tokens.mjs`。
- `packages/sync-protocol/`：同步协议契约与四模式目标隔离标识（`contracts.ts`、`AuthChangePasswordRequestSchema`）、支持随时中止（`cancel()`）与告警态（`'warning'`）的 AIMD 自适应同步状态机（`engine.ts`）、跨端共享弹性 WebSocket 实时唤醒客户端（`streamClient.ts` `VaultStreamClient`）、不可变追加式 WebDAV 增量引擎与 `heads/<deviceId>.json` `O(1)` 空闲轮询及满 30 批次自动远端检查点汇总（`webdav*.ts`）、零服务端 S3/R2/MinIO/OSS 直连同步引擎与零依赖 WebCrypto SigV4 签名（`s3*.ts`）、支持多代际口令轮换的密钥环 E2EE 与 CAS SHA-256 校验器（`e2ee.ts` / `vaultCryptoHelpers.ts`）、1-GET 远端历史检查点快进与因果字段时钟快照编码（`vaultCheckpoints.ts`）以及连通性诊断、支持 `previousEpochs` 密钥环的 `cure-sync://v1/` 四模式配对包与自动注入 `CURE_TRUST_PROXY` 的自托管 Docker Compose 生成器（`diagnostics.ts` / `pairing.ts`）。
- `packages/cli/`：本地命令行与 MCP（`stdio` / `127.0.0.1` HTTP）自动化服务——优先桥接运行中的桌面端，离线直连 SQLite 时统一经 `createAcademicYjsCodec(Y)` 基于既有 `yjs_snapshots` 与更新流追加因果 `yjs_updates` 及 `sync_outbox`（`sqliteAdapter.ts`），并提供支持可选口令加密的 `cure backup`、`cure verify`、`cure restore`（原子回滚保护并拦截运行中桌面端冲突）、`cure export`（`md|html|docx|canvas|zip`，自动展开跨板嵌入与参考文献）、`cure import` 与 `cure gc [--apply]` 离线维护命令（`maintenanceCommands.ts`）。
- `apps/desktop/src/main/`：桌面主进程与本地存储适配层——`index.ts` 与领域拆分 IPC（`ipc/searchOcrIpc.ts`、`ipc/sourceFtsIndexer.ts` 全语料文献与批注 FTS5 索引、`ipc/blobClipperIpc.ts` 含 `javascript: false` + CSP 锁定的离屏原生 `printToPDF` 文稿导出、孤立附件清理与加密/自动备份 IPC、`ipc/syncAiBridgeIpc.ts` 流式 AI、SQLite `field_clocks` 检查点快照生成与零拷贝代理传输）、`localBridge.ts`（因果 Yjs 写入 + `search_sources` / `get_source_annotations` 文献检索操作）、`aiRunner.ts`（字节稳定静态系统前缀缓存、SSE 流式与实时 `AbortController` 取消）、`blobProtocol.ts`、`webdavProxy.ts` 与 `s3Proxy.ts`、`docParser.ts` 与 `parsers/*.ts`、`vaultFolderImporter.ts`、`manuscriptExport.ts` 与 `manuscriptHistoryIpc.ts`（全库跨板嵌入展开、原生 OOXML `<w:tbl>` 表格、原生 W3C MathML 公式 HTML、`.bib` 题录导出与 `yjs_snapshots` 历史恢复）、`leafHistory.ts`、`orphanBlobGc.ts`、`vaultBackup.ts`、`vaultBackupCrypto.ts`（`CUREBAK2` `64 KiB` 流式分块 AES-256-GCM 加密归档）、`vaultBackupHistory.ts`、`autoBackup.ts`（基于水位指纹跳过无改动日的每日滚动自动备份与保留最近 7 份清理）、`vaultRepository.ts`、`syncRepository.ts`（复合主键 `O(batch)` `field_clocks` 检索与 `>64` 条 `yjs_snapshots` 自动压缩）、`yjsReconcile.ts` 及 `mobileBridge*.ts`。
- `apps/desktop/src/main/db/`：`node:sqlite` WAL 读写分离工作线程池（`pool.ts` / `worker.ts`，支持打包态 `app.asar.unpacked` 工作线程路径解析、`StatementSync` LRU 预编译缓存、`VACUUM INTO` 快照、写连接启动 `reconcileSearchFtsIndex` 自愈对账、先卸只读 Worker 再排空写队列并执行 `PRAGMA wal_checkpoint(TRUNCATE)` 的有序零残留关池、降级保护与迁移前 `.bak` 自动备份）、`searchFtsHelper.ts`（基于 `search_fts_map` `WITHOUT ROWID` 映射表的 `O(log N)` FTS5 点查读写助手）与按版本演进的表结构迁移（`migrations.ts`，v1～v6）；打包安全熔丝与实机冒烟校验位于 `apps/desktop/scripts/afterPack.mjs` 与 `apps/desktop/scripts/smoke-packaged-win.mjs`。
- `apps/desktop/src/renderer/src/`：模块化前端状态库（`store/vaultStore.ts` 与 `store/vault/*.ts`，含研究模板 UUID 重映射、白板重命名/删除与建组/墨迹/文献/批注全操作原子 `undoStack` 及全视图 `Ctrl+Z`）、首帧后异步加载的四模式同步控制器（`store/syncClient.ts`，含全通道多代际 `VaultKeyring` 口令轮换、自动远端检查点快照、在线改密与全模式自动同步）、同步与本地存储设置中心（`components/settings/*.tsx`，含密钥环管理、加密 `.curebak` 备份恢复、自动每日备份开关、无引用附件预览清理与密码修改）、支持章节目录侧栏（`PdfOutlinePanel.tsx`）、适宽/适页/单页翻阅、双栏智能划词、`.bib` 导入导出与 `2x DPR` 图表截屏的 PDF 阅读器（`components/reading/*`）、支持 ProseMirror AST 安全边界因果拆卡（`splitAtCursor.ts`）与 `/` 学术卡片模板的块编辑器（`editor/*`）、支持空白白板学术模板引导、四向快连、语义关系标签、键盘空间导航与纯矢量 `.svg`/`.png` 导出的白板画布（`components/desk/*`）、支持五类关系过滤、键盘节点漫游与 `.svg`/`.png` 导出的 60fps Canvas2D 知识图谱（`components/graph/GraphView.tsx`，`Ctrl+5`）、流式文献溯源 AI 助手抽屉（`components/ai/*`）、日记（`components/daybook/*`）、脑图（`components/mindmap/*`）、层级标签看板（`components/ledger/*`）、支持未入板卡片原位正文编辑与潜在提及一键「全部关联」的检视器/卡片库（`components/inspector/*`、`components/library/*`）及带 60fps 大纲拖拽调序（`ManuscriptOutlineRail.tsx`）与 `.pdf`/`.docx`/`.bib`/`.html`/`.zip`/`.md` 导出的连续长文视图（`components/manuscript/*`）；全仓生产源码单文件严格受 `<= 800` 行棘轮约束（`legacyCeilings: {}`）。
- `apps/mobile/`：独立离线优先手机端 PWA 与 Capacitor 7 原生 Android 应用（`apps/mobile/android/`，含 Android 11+ `IMAGE_CAPTURE` 可见性声明、`backup_rules` WebView 凭据云备份隔离、`CureNativeHttpPlugin.java` OkHttp3 零跨域桥接与 `> 2 MiB` 二进制临时文件流式传输、`CureIntentBridgePlugin.java` 系统 `ACTION_SEND` 双向分享、优先收起嵌套抽屉并强制刷写未存草稿的实体返回键栈、`>= 768px` 平板/折叠屏双栏分屏工作台、手机 PDF 章节目录抽屉与五色高亮批注创作/改色/可撤销删除、多代际 E2EE 密钥环与在线改密及同步冲突诊断、`>64` 条 Yjs 自动快照压缩、速记学术卡片模板与多文件批量导入、倍速 `MobileAudioPlayer.tsx`、安全 `OfflineCacheManager.tsx` 以及全库 `<mark>` 检索）。
- `apps/sync-server/`：基于 Fastify、WebSocket（`/v1/vaults/:vaultId/stream` 与 `/v1/ws`）与 `node:sqlite` 的单容器自托管同步服务端（`server.ts` / `db.ts` / `serverOps.ts`，含 Pino `?token=[REDACTED]` 日志脱敏、`CURE_TRUST_PROXY`、鉴权路由 `8/min` 防爆破限流、过期令牌自动清理、`POST /v1/auth/password` 改密吊销、`GET /v1/vaults/:vaultId/stats` 文库统计、`backup <out.db>` 在线热备与零知识安全 `gc-blobs [--apply]` 运维子命令、`SIGTERM` WAL 截断落盘、流式 SHA-256 校验、可选 S3 预签名直传、同源托管手机端 PWA、锁文件固定的非 root `Dockerfile` 及 `.github/workflows/docker-sync-server.yml` 多架构 GHCR 发布流水线）。
- `scripts/check-release.mjs`、`scripts/complexity-ratchet.json` 与 `.github/workflows/ci.yml`：发版前自动核对根包、锁文件、7 个子包、`CHANGELOG.md` 版本号一致性、构建产物完整性、单文件复杂度棘轮水位（`>800L = 0`）及敏感路径脱敏。

## 3. 长期迭代原则（防过度修改）

1. **允许“本周不需要修改任何代码”。** 定期巡检时，如果没有经过复现验证的数据风险、同步缺陷或真实写作阻塞问题，应直接得出“本周不改代码”的结论，禁止为了发版而拼凑新视图或堆砌次要功能。
2. **数据可靠性优先于表面功能。** 任何涉及 SQLite 写入、Yjs 合并、HLC 时钟或附件传输的问题优先级高于界面微调。
3. **先写隔离回归测试，再做最小修改。** 修复缺陷前，先在 `apps/desktop/src/main/__tests__/`、`packages/*/` 或 `apps/sync-server/src/__tests__/` 中用临时 SQLite 目录和内存注入服务端复现问题，再提交最小必要改动。
4. **每次提交与发版必跑命令**（运行环境 Node.js 24 LTS 及以上）：
   ```bash
   npm ci
   npm run typecheck
   npm test
   npm run build
   npm run verify:release
   ```

## 4. 可直接复用的每周维护提示词

- **每周巡检指令**：
  > 读取当前仓库的 `AGENTS.md`、`BACKLOG.md`、上次发布后的提交记录、测试结果与收集到的真实使用反馈。区分已隔离复现的问题、真实用户反馈与静态推测。按对本地及跨设备数据安全的影响，推荐本周最值得处理的一件事并写出验收标准。若证据不足，列出最小复现实验步骤，允许得出“本周不需要修改任何代码”的结论，禁止为凑版本编造需求。

- **单任务开发指令**：
  > 本轮只处理我选定的这一项任务。先用临时 SQLite 数据库或模拟双端同步测试复现问题，再做最小范围的代码修改，依次运行 `npm run typecheck`、`npm test`、`npm run build` 与 `npm run verify:release`，核对 SQLite 迁移向后兼容性与版本号一致性。最后说明实际验证结果、尚未覆盖的风险、候选发布说明与回退方案。

## 5. 面向新一代大模型的全面升级着手点

Cure 是长期重点打磨的核心桌面应用。当未来由能力更强的新一代模型接手做架构与体验全面升级时，请严格遵循 `docs/ENGINEERING_CONSTITUTION.md` 第五节的接手协议，在绝对守住「同步目标隔离、跨分页暂存与 Yjs 收敛、附件 SHA-256 完整性与 SQLite 只增不毁迁移」四条数据红线的基础上，优先从以下四个高价值切入点推进：

1. **多设备弱网并发同步与冲突可视化审阅（`packages/sync-protocol/`、`apps/desktop/src/main/`、`apps/sync-server/`）**：
   - 着手点：构建多客户端随机断网、乱序分页重放、时钟偏移与大体积 PDF 断点续传的属性测试套件；在不破坏默认明文同步简单性的前提下，完善可选的客户端零知识端到端加密（E2EE）以及结构化字段冲突时的历史对比恢复能力。
2. **万级卡片画布与二维到一维长文投影质量（`packages/core/src/flow.ts`、`spatial.ts`、`apps/desktop/src/renderer/src/components/desk/`）**：
   - 着手点：基于 R-Tree 视口裁剪与细粒度订阅优化超大规模案台的缩放拖拽帧率；针对复杂多分组、交叉参考线与眉批旁注的二维拓扑结构，建立确定性的文序投影评测夹具，使「案台 ⇄ 对览 ⇄ 文卷」在复杂章节重组时更贴合人类自然写作直觉。
3. **本地学术 PDF 双栏识别与知识溯源体验（`apps/desktop/src/renderer/src/components/reading/`）**：
   - 着手点：优化双栏学术论文跨栏/跨页划词高亮的文本拼接准确度、数学公式与图表区域摘录保真度，以及从长文定稿一键回跳原文献精确坐标的响应速度。
4. **本地优先的开放工具链与跨平台安装包交付（`packages/`、`apps/desktop/`）**：
   - 着手点：在保持核心离线零外部依赖的前提下，提供清晰受控的本地命令行/自动化接口以及经过升级迁移冒烟测试的 Windows / macOS 桌面安装包构建流水线。

# 0011. `1.0.0` 正式版安装体内联解包与实机冒烟门禁、全历史版本自愈迁移、静态长文持久撤销栈、七格式无损出版与 Android 8–15 自适应图标及子路径 PWA 加固

- **日期**：2026-12-28
- **状态**：已采纳

## 背景

在 `v0.9.0`（`1.0 Release Candidate`）发布后，针对真实解包后的 Windows 安装目录（`win-unpacked/Cure.exe`，已翻转 Electron 安全熔丝）、历史版本跨代升级（`v0.1.0`～`v0.9.0`）、七种离线导出格式与 Android 8–15 真机启动器开展了终轮只读取证审计（`#327`～`#332`），定位出以下必须在 `v1.0.0` 正式版锁死前根除的显性缺陷：

1. **打包态 Windows `Cure.exe` 两处 ASAR 启动阻断与内置 MCP 路径缺失**：`electron.vite.config.ts` 未将 `@cure/design-tokens` 列入主进程内联打包排除表，导致 `app.asar` 内加载 `paperStocks.ts` 触发 Node 24 `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`；`node:worker_threads` 无法直接从压缩后的 `app.asar` 内加载 `out/main/dbWorker.js`（`WORKER_TIMEOUT`）；`packages/cli/dist` 未随 `extraResources` 分发，导致安装版复制的本地 MCP 入口路径不可用。
2. **无头 `@cure/cli` 检索参数错位与四处次级写入器绕过 `search_fts_map` 及镜像目录压实回退**：`packages/cli/src/sqliteAdapter.ts` 对三列虚表 `search_fts(leaf_id UNINDEXED, title, body)` 调用两参数 `bm25(search_fts, 6.0, 1.0)` 触发运行时 SQL 错误，且 `createHeadlessSqliteAdapter` 未自动执行 `v1..v5 -> v6` 迁移；`vaultFolderImporter.ts`、`mobileBridgeStore.ts`（含 `mobileBridgeExtras.ts`）、`manuscriptHistoryIpc.ts`、`welcomeSeedRefresh.ts` 与 `vaultMirror.ts` 仍直接向 `search_fts` 插入原始行而未同步 `search_fts_map`，且 `vaultMirror.ts` 外部改写 `.md` 时仅清空 `yjs_updates` 而未基于 `yjs_snapshots` 追加因果 Yjs 增量；自托管 `sync-server` 在 `SIGTERM` 关停时可能被活跃 WebSocket 连接拖延 `wal_checkpoint(TRUNCATE)`。
3. **脑图双倍撤销、子白板撤销残留空板与万卡列表全量 DOM 挂载**：`useGlobalShortcuts` 与 `useMindmapInteractions` 在脑图视图重复监听 `Ctrl+Z`（按一次回退两步）且缺少 Windows 标准 `Ctrl+Y` 重做；创建子白板入口卡未将新建子白板与落笺纳入同一撤销事务，`SubDeskPortalCard` 在被动渲染 `useEffect` 中触发写库；欢迎白板仍停留在旧四视图文案；`LedgerTableView`、`LedgerKanbanView` 与 `LeafLibrary` 在万卡过滤下一次性挂载上万行 DOM。
4. **「静态按需激活」长文切换卡片丢失局部撤销历史、导出前防抖草稿竞态与 `.canvas`/题录细节损耗**：`Static-Until-Active` 卸载非活跃卡片编辑器时会销毁 `yUndoPlugin` 内部 `Y.UndoManager`；打字后立即点击导出可能在 `<360ms` 防抖落盘前读取旧 SQLite 快照；纯手稿视图未订阅 `scrollToPlacementRequest` 双链滚动；`.canvas` 往返未完整携带 `asset`/`widget` 元数据与分组层级，表格内转义双链 `[[卡片\|别名]]`、注脚表格、DOI 下划线、APA 7 斜体与 BibTeX `{RNA}` 大小写保护花括号存在边角损耗。
5. **Android 8–15 `drawable-v24` 旧图标遮蔽、原生 APK Service Worker 重复拦截与历史 `IDB v1..v3` 半途回填缺口**：`res/drawable-v24/ic_launcher_foreground.xml` 残留旧版浅米色前景层，在 Android 8.0+（`API >= 24`）优先级高于 `drawable/ic_launcher_foreground.xml`；Capacitor 原生 `https://localhost/` 误命中 Web Service Worker 注册且 `sw.js` 写死根路径 `/` 破坏 GitHub Pages `/cure/mobile/` 子路径离线缓存；`ensureBlobMetaBackfilled` 仅检查 `metaCount > 0` 而非 `metaCount < blobCount`。

## 决策

1. **打包态 Windows `Cure.exe` 全内联编译、`app.asar.unpacked` 工作线程解包与实机冒烟门禁（`apps/desktop`、`scripts/check-release.mjs`）**：
   - 在 `electron.vite.config.ts` 将 `@cure/design-tokens` 纳入主进程内联打包（由 `scripts/check-release.mjs` 强制校验 `out/main/**` 零外部 `@cure/*` 引用）；在 `electron-builder.yml` 配置 `asarUnpack: ["out/main/dbWorker.js", "out/main/chunks/**"]` 与 `extraResources` `cli-dist`，由 `db/pool.ts` `resolveWorkerScriptPath()` 与 `localBridge.ts` 自动优先解析解包路径。
   - 新增 `apps/desktop/scripts/smoke-packaged-win.mjs` 实机洁净室冒烟脚本：直接拉起已翻转 6 项 `@electron/fuses` 安全熔丝的 `release/win-unpacked/Cure.exe`，实测校验零 Win32 `#32770` 错误弹窗、本地桥接 `/v1/health` 与 `search_leaves` `200`、手机局域网桥接 `200`、`WM_CLOSE` 零退出码、`PRAGMA user_version === 6`、`COUNT(search_fts) === COUNT(search_fts_map) === activeLeaves` 以及退出后 `-wal` 文件精确为 `0` 字节；补齐渲染进程 `?recovery=oom` 恢复提示与确定性 `px` `ErrorBoundary.tsx`。
2. **全写入路径 `search_fts_map` 1:1 自愈对齐、镜像目录压实快照因果合并、无头 CLI 跨代迁移保护与同步服 `1001` 优雅排空（`apps/desktop/src/main`、`packages/cli`、`apps/sync-server`、`packages/sync-protocol`）**：
   - 将 `vaultFolderImporter`、`mobileBridgeStore`、`mobileBridgeExtras`、`manuscriptHistoryIpc`、`welcomeSeedRefresh` 与 `vaultMirror` 全部收拢至 `buildUpsertSearchFtsStmts`，并在 `db/worker.ts` 与 CLI `ensureCliSqliteSchema` 打开写连接时执行 `reconcileSearchFtsIndex` 自愈校验；`VaultMirrorManager.processExternalFileChange` 改为读取 `yjs_snapshots + yjs_updates` 追加因果 `buildMarkdownYjsUpdate` 与 `sync_outbox` `yjs_update`。
   - 修复 `@cure/cli` `sqliteAdapter.ts` 为三参数 `bm25(search_fts, 0.0, 6.0, 1.0)` + CTE Top-K 查询，在无头打开时自动运行带 `VACUUM INTO` `.bak` 原子回滚的 `ensureCliSqliteSchema`（`v1..v5 -> v6`），并在 `backup` / `export` / `gc` 全面拦截 `user_version > 6` 高版本库降级访问。
   - 在 `apps/sync-server` 注册前置 `preClose` 钩子以 `1001` 状态码主动排空全部 WebSocket 订阅连接（配 `4s` 有界退出定时器），确保 `SIGTERM` 下 `PRAGMA wal_checkpoint(TRUNCATE)` 稳定归零；补齐一键 `generateSelfHostDockerCompose` 的 `healthcheck:` 与仓库 `docker-compose.yml` / `.env.example` 的 `CURE_TRUST_PROXY`，并消除 `@cure/sync-protocol` 桶文件循环重导出告警。
3. **全局单步撤销与 `Ctrl+Y`、子白板原子撤销、五视图欢迎种子与万行渐进窗口化（`packages/core`、`apps/desktop/src/renderer`）**：
   - 在 `useGlobalShortcuts.ts` 统一接管 `Ctrl/Cmd+Z`、`Ctrl/Cmd+Shift+Z` 与 `Ctrl+Y` 并移除脑图重复监听器；将 `createSubDeskAndPlacePortal` 封装为单一原子撤销/重做事务，把入口卡标题同步移入 `renameDesk` 消除被动渲染写库，并在脑图选中入口节点时提供「进入子白板」；更新 `demo-seed.ts`（`WELCOME_SEED_VERSION = '6'`）覆盖全部五种视图并去除分组标题装饰前缀；为 `LedgerTableView`、`LedgerKanbanView` 与 `LeafLibrary` 引入 `120 / 80` 行渐进滚动窗口化与捕获阶段 `Escape` 隔离。
4. **跨卡片持久 `Y.UndoManager`、导出前同步刷写、手稿双链滚动与七格式无损出版（`ydocHub.ts`、`CureEditor.tsx`、`manuscriptExport.ts`、`markdown.ts`、`site/`）**：
   - 在 `ydocHub.ts` 按卡片持久驻留 `Y.UndoManager` 并通过非销毁视图代理接入 `CureEditor`，使切换活跃卡片或切换白板/手稿视图后 `Ctrl+Z` / `Ctrl+Y` 完整保留；`runManuscriptExport` 在调用主进程导出前强制刷写全部活跃编辑器、未失焦标题草稿与 preload 在途 IPC；`ManuscriptView` 接入 `scrollToPlacementRequest`（含 `#小节` 锚点跳转与未入稿卡片自动切分屏）。
   - 补齐 `.canvas` 对 `asset`/`widget` 卡片、父分组与标题层级的无损往返，修复表格转义双链、Word 注脚表格、URL/DOI 下划线保护、APA 7 `<em>` 斜体、BibTeX `{RNA}` 平衡花括号、多篇合引 `[@a; @b]` 逐项题录悬停提示、`StaticLeafView` `O(k)` 嵌入依赖订阅，并刷新 `docs/images/*` 与 `site/images/*` 实机五视图视觉资产（本地预览零 `404`）。
5. **Android 8–15 自适应图标修复、原生 APK SW 旁路与子路径 PWA 作用域、严格 CSP 及 `IDB v1->v4` 自愈回填（`apps/mobile`）**：
   - 删除遮蔽新图标的 `res/drawable-v24/ic_launcher_foreground.xml` 并对齐 `#F8F5EF` 背景色；在 Capacitor 原生环境自动注销并清理 `cure-mobile-shell-*` 缓存，Web/PWA 模式按 `self.registration.scope` 相对路径预缓存 `./` 资源以完整支持 GitHub Pages `/cure/mobile/` 子路径离线运行，同时启用无内联脚本的 `<meta http-equiv="Content-Security-Policy">`；将 `ensureBlobMetaBackfilled` 升级为 `metaCount < blobCount` 幂等游标补齐并标记 `v1/v2` 历史缓存为 `'legacy-cached'`，外层包裹 `<MobileErrorBoundary>` 并构建正式签名 `Cure-Android-1.0.0.apk`（`versionCode 10`）。

## 守护测试

- `apps/desktop/src/main/__tests__/v100DesktopGaHardening.test.ts`
- `apps/desktop/src/main/__tests__/v100MigrationAndSovereignty.test.ts`
- `apps/desktop/src/renderer/src/editor/__tests__/v100UndoExportAndManuscript.test.ts`
- `apps/desktop/src/renderer/src/store/vault/__tests__/spatialV100GaHardening.test.ts`
- `apps/mobile/src/sync/__tests__/mobileV100GaReadiness.test.ts`
- `apps/sync-server/src/__tests__/v100ServerGracefulShutdown.test.ts`
- `packages/cli/src/__tests__/v100CliGaHardening.test.ts`

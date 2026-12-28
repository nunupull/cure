# 0008. 全链路多代际密钥环、自动远端检查点、流式分块加密与滚动自动备份、学术研究模板、无损 AST 拆卡及 Android 11–15 / 平板双栏加固

- **日期**：2026-12-28
- **状态**：已采纳

## 背景

在 `v0.6.0` 完成五端统一学术 Yjs 编解码、知识图谱与同步服务端安全加固后，通过端到端运行期接线审计（`#209`、`#210`、`#211`）定位出以下需要闭环的工程缺口：

1. **端到端加密密钥环与远端检查点缺少运行时自动闭环**：`v0.6.0` 在协议库层实现了 `VaultKeyring` 与 `writeCheckpoint`，但桌面端同步控制器、移动端同步客户端与 `cure-sync://v1/` 配对包仅保存单代口令（点击「更新口令」会直接覆盖上一代密钥）；同时 `WebDavSyncEngine` 与 `S3SyncEngine` 未在同步周期内自动调用 `writeCheckpoint`，导致真实网盘与对象存储文库中不会自动生成 `checkpoints/latest.json`；一键生成的反向代理 `docker-compose.yml` 缺少 `CURE_TRUST_PROXY: "loopback"` 且仓库尚未配置 GHCR 多架构镜像自动发布工作流。
2. **本地备份缺少流式口令加密、自动滚动快照与无头命令行恢复**：`.curebak` 归档包在存储至第三方公有云盘时缺少端到端加密保护，未手动导出的用户缺少每日自动本地快照兜底，且 `@cure/cli` 与 `apps/sync-server` 缺少 `cure restore`、服务端在线热备及零知识安全的孤立附件清理子命令。
3. **编辑与空间整理中的显式边界缺陷**：`Ctrl+Shift+Enter` 拆卡此前按原始字符串长度比例切片，可能截断双链、公式、表格或 `cure-blob://` 链接并遗漏 Yjs 截断增量；`importDeskBundle` 未重映射冲突 UUID 导致重复套用同一模板覆写旧白板；`Ctrl+G` 建组与删除文献/批注缺少原子 `undoStack` 事务，且全局 `Ctrl+Z` 在手稿、脑图、图谱与卡片库视图失效；「未入板」卡片在右侧详情抽屉处于无法直接编辑正文的只读状态；桌面与手机 PDF 阅读器缺少章节目录（`pdfDoc.getOutline()`）侧栏。
4. **Android 11–15 真机兼容与平板/折叠屏布局缺口**：`targetSdkVersion 35` 下缺少 `IMAGE_CAPTURE` `<queries>` 包可见性声明导致拍照回退普通文件选择器；系统云自动备份未排除 WebView 本地凭据；`CureNativeHttpPlugin.java` 下载大体积扫描版 PDF 时跨桥 Base64 编码会产生较高内存峰值；实体返回键关闭编辑器前未强制刷写 `<900ms` 缓冲输入；宽度 `>= 768px` 的平板与展开态折叠屏仍局限于单列窄视口，且手机 PDF 阅读器缺少正文五色高亮批注创作能力。

## 决策

1. **全链路多代际密钥环（`previousEpochs`）、满 30 批次自动远端检查点与 GHCR 运维闭环（`packages/sync-protocol`、`apps/desktop`、`apps/mobile`、`apps/sync-server`）**：
   - 扩展 `CureSyncE2eeBundleSchema`、`SyncE2eeConfig` 与移动端会话配置支持 `previousEpochs`（最多保留 8 代；常规安全配对码默认剥离全部口令并保留 `salt` 与 `keyId`），桌面端与移动端更新加密口令时自动将旧主密钥滚入 `previousEpochs`，并统一经 `deriveVaultKeyring`、`decryptSyncOpBatch` 与 `resolveCasBlobLookupNames` 解密历史操作与 HMAC 附件。
   - 在 `WebDavLocalSyncStore` 新增 `buildCheckpointSnapshotOps`，当 `WebDavSyncEngine` 或 `S3SyncEngine` 累计满 `30` 个增量批次且本地 `countOutbox() === 0` 时，自动从 SQLite `field_clocks` 与合并后的 `yjs_snapshots` 生成保留精确字段因果时钟的 `checkpoints/latest.json`（瞬时写入失败静默容错，不影响主同步状态）。
   - 在 `generateSelfHostDockerCompose` 配置反向代理域名时自动注入 `CURE_TRUST_PROXY: "loopback"`，新增 `.github/workflows/docker-sync-server.yml` 发布 `linux/amd64` 与 `linux/arm64` 多架构 GHCR 镜像，并为 `apps/sync-server` 补齐 `backup <out.db>`、`gc-blobs [--apply]`（严格保护 E2EE 文库盲化附件）与鉴权 `GET /v1/vaults/:vaultId/stats`。
2. **`CUREBAK2` 流式分块 AES-256-GCM 加密备份、每日滚动自动备份与 `cure restore`（`vaultBackupCrypto.ts`、`autoBackup.ts`、`packages/cli`）**：
   - 在保持 `v1` 明文 `.curebak` 100% 兼容的前提下，新增 `CUREBAK2` 流式加密容器（`PBKDF2-HMAC-SHA256` 210,000 次迭代 + `64 KiB` 固定内存分块，将分块序号、结尾标志与明文长度写入 AES-256-GCM AAD 防重排与截断），桌面恢复流程采用主进程持有的待验证路径句柄避免渲染层传入任意路径。
   - 新增 `autoBackup.ts` 每日滚动自动备份（基于 `field_clocks`、`yjs_updates`、`yjs_snapshots` 与本地附件聚合水位跳过无改动日期，自动清理超出 `keepLast = 7` 的旧 `auto-YYYY-MM-DD.curebak` 且保留用户手动备份），并在 `@cure/cli` 补齐拦截运行中桌面端锁冲突的 `cure restore`。
3. **全图 UUID 重映射研究模板、ProseMirror AST 因果拆卡、全视图原子撤销、PDF 目录与未入板直编（`packages/core/src/templates.ts`、`editor/splitAtCursor.ts`、`apps/desktop/src/renderer`）**：
   - 在 `@cure/core` 提供 4 套研究白板模板、4 套 `/` 与速记卡片模板及 `remapSeedDataIds` 全图 UUID 重映射，修复 `importDeskBundle` 重复导入冲突并支持保存自定义白板模板。
   - 将 `Ctrl+Shift+Enter` 重构为先同步刷写 `<360ms` 待存输入，再按 ProseMirror 文档树安全块/行内令牌边界切分并立即持久化因果 Yjs 截断增量；为连续笔记大纲栏补齐 60fps 指针拖拽与 `Alt+上下方向键` 调序；将 `Ctrl+G` 建组、墨迹与文献/批注删除统一纳入原子 `undoStack` 并使 `Ctrl+Z` 在全视图生效；在 `PdfReader` 新增 `pdfDoc.getOutline()` 目录侧栏与适宽/适页/单页模式，并在 `LeafInspectorDrawer` 支持未入板卡片原位编辑与未链接提及一键「全部关联」。
4. **Android 11–15 真机加固、手机五色 PDF 高亮批注与 `>= 768px` 平板双栏分屏（`apps/mobile`）**：
   - 补齐 `AndroidManifest.xml` `IMAGE_CAPTURE` `<queries>`、`file_paths.xml` `<external-files-path>` 与 `backup_rules.xml` / `data_extraction_rules.xml` WebView 凭据排除规则；在 `CureNativeHttpPlugin.java` 对 `> 2 MiB` 响应启用 `32 KiB` 临时文件流式桥接并自动清理；在 `useAndroidBackButton.ts` 优先关闭嵌套 PDF 抽屉并在关闭编辑器前调用 `flushAllPendingEditors()`。
   - 新增手机 PDF `getOutline()` 目录抽屉、五色正文高亮批注创作/改色/笔记/可撤销删除与页面旋转坐标补偿，并在 `>= 768px` 平板与折叠屏上提供「连续阅读流 + 白板空间全景 / PDF 文献阅读器」双栏分屏工作台。

## 守护测试

- `packages/sync-protocol/src/__tests__/v070AutoCheckpointAndPairing.test.ts`
- `apps/desktop/src/main/__tests__/v070EncryptedBackupAndAuto.test.ts`
- `apps/desktop/src/main/__tests__/v070KeyringAndBackupIpc.test.ts`
- `apps/sync-server/src/__tests__/server.test.ts`
- `packages/cli/src/__tests__/cli.test.ts`
- `packages/core/src/__tests__/v070-templates-graph.test.ts`
- `apps/desktop/src/renderer/src/store/vault/__tests__/spatialV070Actions.test.ts`
- `apps/desktop/src/renderer/src/editor/__tests__/v070SplitTemplatesOutline.test.ts`
- `apps/mobile/src/sync/__tests__/mobileV070Sprint.test.ts`

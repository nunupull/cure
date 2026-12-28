# 0006. 弹性 WebSocket 实时唤醒与全模式自动同步、`.curebak` 历史完整归档、移动端学术块双向无损、跨白板实时嵌入与学术题录引文引擎

- **日期**：2026-12-28
- **状态**：已采纳

## 背景

在 `v0.4.0` 完成四模式用户自配置同步、桌面无损学术块编辑器与全仓 `>800L = 0` 模块拆分后，通过跨设备端到端审计与高频学术写作复盘，定位出五个需要从底层根治的可靠性与研究闭环问题：

1. **跨端同步链路中的静默盲点与历史归档遗漏**：桌面端自动同步监听器此前通过 `syncController.getSession()` 判断是否启用自动推送，导致仅配置了 WebDAV 或 S3 对象存储的用户在编辑卡片后不会自动触发后台同步；自建同步服的裸 `WebSocket` 连接缺乏应用层双向心跳与 `4001` 令牌过期自动换票（同时需区分已吊销设备避免 `0ms` 重连风暴）；`.curebak` 单文件备份仅打包了 `cure.db` 与 `blobs/`，遗漏了 `<vaultDir>/history/*.jsonl` 单卡 50 版本历史与同步冲突快照；`@cure/cli` 与 MCP 在桌面端未运行时的无头 SQLite 写入未追加因果 `yjs_updates`，导致桌面端重开后旧 Yjs 状态覆盖命令行修改。
2. **移动端与桌面端之间的学术块有损鸿沟**：桌面端在 `v0.4.0` 支持了 GFM 表格、行内/块级 KaTeX 公式、`cure-blob://` 内嵌图片与五类提示块，但 Android / 手机端的 `mobileYjsCodec` 仍使用简化段落映射，一旦在手机上打开并编辑桌面学术卡片，未识别的 ProseMirror Yjs 节点会被压平丢失；同时手机端缺少单卡历史恢复抽屉、`annotation` 批注同步落地、PDF 双指高清缩放与向外系统分享通道。
3. **长文成稿缺少跨卡实时嵌入（Transclusion）、标准学术题录引文与原生 Word 表格**：研究写作经常需要把某张核心定义卡或实验某小节直接嵌入多处初稿而不复制粘贴多份副本，需要在正文内通过 `@citekey` 引用 `.bib` / `.ris` 文献并在文末自动汇总生成符合 `GB/T 7714-2015` 或 `APA 7` 规范的参考文献表，且导出的 Word `.docx` 需要真正可编辑的原生 OOXML `<w:tbl>` 表格而非纯文本竖线。
4. **全局文献检索覆盖不全与日常碎片沉淀摩擦**：`source_fts` 此前仅写入了 Windows 扫描版 PDF 的离线 OCR 页面，数字原生 PDF 的内嵌文本页、导入的多格式文档及批注摘录在 `Ctrl+K` 中无法被全文检索；日记页积累的长段思考缺少一键原子拆分为白板卡片并原位替换为双链的闭环。
5. **双端冷启动与静态字体资源冗余**：KaTeX 默认捆绑了现代 Chromium WebView 与 Electron 永远不会请求的 `.ttf` 与 `.woff` 旧版回退字体（约 `816.78 kB`），且桌面端同步协议栈无需阻塞首帧白板渲染。

## 决策

1. **共享 `VaultStreamClient`、全模式自动同步、`.curebak` 历史归档与无头 CLI 因果 Yjs 对齐（`packages/sync-protocol/src/streamClient.ts`、`apps/desktop/src/main/vaultBackup*.ts`、`vaultFolderImporter.ts`、`packages/cli/*`）**：
   - 在 `@cure/sync-protocol` 实现平台无关的 `VaultStreamClient`：每 `25s` 发送 `{ type: 'ping' }` 并在 `15s` 无响应时主动轮换假死代理连接；遇到 `4001` 时最多执行 `1` 次即时 `onAuthRefresh()` 换票重连（仅在 `onopen` 成功后清零 `consecutiveAuthFailures`，确保设备被吊销时平滑退入 `1s -> 30s` 抖动指数退避）；桌面端统一以 `syncController.hasActiveTarget()` 驱动编辑后自动推送、`online`/`focus` 唤醒及 S3 `90s` / WebDAV `120s` 低频空闲拉取。
   - 在保持 `CureBackupManifest` `formatVersion: 1` 向后兼容的前提下新增可选 `histories?: CureBackupHistoryEntry[]`：导出时先将 `<vaultDir>/history/*.jsonl` 快照至隔离暂存目录并以 `64 KiB` 流式校验写入 `vault/history/`；解压时校验 SHA-256、双向条目双射、Windows 保留名拦截与大小写不敏感唯一性，并在恢复失败时随 `cure.db` 与 `blobs/` 一同原子回滚。
   - 新增纯流式 `vaultFolderImporter.ts` 支持递归导入嵌套 Markdown 与本地附件文件夹（`64 KiB` CAS 去重、`#父/子` 标签、PDF `sources` 与 `[[双链]]` 参考线）；修复 `@cure/cli` `sqliteAdapter.ts` 在无头模式下基于既有 `yjs_snapshots` + `yjs_updates` 追加因果增量与 `sync_outbox` `yjs_update` 记录，并新增 `cure backup / verify / export / import` 命令。
2. **移动端 1:1 学术块 Yjs 编解码、IndexedDB `v3` 单卡历史、60fps PDF 双指缩放与原生分享（`apps/mobile/`）**：
   - 升级 `mobileYjsCodec.ts` 与移动端 TipTap 扩展，完整对齐桌面端 `table`/`tableRow`/`tableHeader[align]`/`tableCell[align]`、`image[src,alt,title]`、`inlineMath[latex]`、`blockMath[latex]`、`callout[calloutType,title]` 与 `transclusion[raw]` 节点及键盘上方 `[[` / `![[` / `#` 触控补全。
   - IndexedDB 升级至 `DB_VERSION = 3` 新增 `STORE_REVISIONS`（单卡保留 30 个哈希去重版本，自动捕获远端覆盖前的 `'sync-conflict'` 快照并提供行级对比恢复）；补齐 `annotation` 同步物化与 `stagedFields` 清理；`MobilePdfViewer.tsx` 采用合成层 `transform: scale()` 实现双指 60fps 捏合，松手 `160ms` 后按 `DPR <= 3` 重栅格化当前 3 页 LRU 窗口；`CureIntentBridgePlugin.java` 新增 `FileProvider` `sharePayload` 支持向外分享文本、宣纸长图 PNG 与整卷 `.md`，并在 `appStateChange` 退后台瞬间刷写未落盘编辑器草稿。
3. **跨白板实时嵌入、零依赖 BibTeX/RIS 引文编译与原生 Word `<w:tbl>` 表格（`packages/core/src/{transclusion,bibParser,bibliography}.ts`、`apps/desktop/`）**：
   - 在 `@cure/core` 实现分支作用域 `maxDepth = 3` 防环的 `resolveSingleTransclusion` 与 `expandMarkdownTransclusions`（阻断 `A -> B -> A` 循环，允许菱形复用），编辑器通过只读 `TransclusionBlockExtension` 实时订阅源卡片更新（遇到未加载的跨白板卡片自动按需调用 `ensureAllLeavesLoaded()`），全部导出通道自动展开。
   - 实现零外部依赖 `.bib` / `.ris` 解析器，复用 Schema v5 `sources.content_html` 注释头持久化结构化题录元数据而不触发数据库结构迁移；支持中文无空格语境与多篇合引的 `@` / `[@` 行内补全，并在连续笔记底部与所有导出产物尾部自动按引用顺序编译去重的 `GB/T 7714-2015` 或 `APA 7` `参考文献`；双通道 `.docx` 导出器统一输出原生 OOXML `<w:tbl>` 表格与悬挂缩进参考文献段落。
4. **全语料 `source_fts` 索引、语义快连端口、日记原子抽卡与双端资源瘦身**：
   - 新增 `sourceFtsIndexer.ts` 与阅读器后台分批页面文本提取（PDF 页批注以 `<page>:ann` 键入库，既不覆盖数字/OCR 页正文又能通过 `CAST(page AS INTEGER)` 精确定位页码），配合 `CommandPalette` 安全的 React `<mark>` 切片高亮与 `#父/子`、`is:pdf`、`is:unplaced` 筛选；白板补齐四向悬停快连端口、双击连线语义关系标签与中点弯折手柄；日记补齐直接同步活跃 `Y.Doc` 的原子抽卡。
   - 桌面端将 `syncClient` 改为首帧渲染后动态加载（入口 `index-*.js` 净减 `69.82 kB`），并在桌面与移动端构建插件中统一剔除冗余 `.ttf` / `.woff` KaTeX 旧字体（完整保留 19 个 `.woff2`，双端构建资源各净减 `816.78 kB`，签名 `Cure-Android-0.5.0.apk` 降至 `4.95 MB`）。

## 守护测试

- `packages/sync-protocol/src/__tests__/streamClient.test.ts`
- `apps/sync-server/src/__tests__/server.test.ts`
- `apps/desktop/src/main/__tests__/vaultBackup.test.ts`
- `apps/desktop/src/main/__tests__/vaultFolderImporter.test.ts`
- `apps/desktop/src/main/__tests__/sourceFtsAndAutoSync.test.ts`
- `apps/desktop/src/main/__tests__/manuscriptExport.test.ts`
- `apps/desktop/src/renderer/src/editor/__tests__/markdownCodecRoundtrip.test.ts`
- `apps/desktop/src/renderer/src/store/vault/__tests__/spatialV050UiLogic.test.ts`
- `packages/core/src/__tests__/v050-core.test.ts`
- `packages/cli/src/__tests__/cli.test.ts`
- `apps/mobile/src/sync/__tests__/mobileV050Sprint.test.ts`

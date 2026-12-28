# 0007. 五端共享无损学术 Yjs 编解码、大文库 `O(batch)` 时钟与快照压缩、全局知识图谱、离屏原生 PDF/矢量导出与同步服务端安全加固

- **日期**：2026-12-28
- **状态**：已采纳

## 背景

在 `v0.5.0` 完成跨白板实时嵌入、BibTeX/RIS 参考文献、移动端学术编辑器与 `.curebak` 历史归档后，通过全链路代码审计（`#164`、`#165`、`#166`）定位出迈向 `v1.0` 成熟度必须解决的四组深层架构问题：

1. **多写入通道间的 Yjs 编解码分叉与本地桥接分脑**：桌面编辑器与移动端 `mobileYjsCodec` 已支持表格、公式、`cure-blob://` 图片、提示块与 `![[嵌入]]` 节点，但桌面主进程后台同步重算器 `yjsReconcile.ts` 仍沿用早期简化解析器，导致拉取远端增量或经局域网桥接、命令行改写时静默丢失无子节点原子块或压平表格；同时 `localBridge.ts`（内置 AI 助手与本地 HTTP 桥接）更新卡片时清空 `yjs_updates` 而不写入因果增量，造成跨设备同步分脑。
2. **长期大文库（万卡 / 万批次）同步热路径、历史膨胀与自托管安全细节**：`applyRemoteOpsInDb` 在每次收到单条 WebSocket 实时唤醒时均无条件全表读取 `field_clocks`；Schema v5 中的 `yjs_snapshots` 表长期处于未启用状态，单卡长期编辑累积的 `yjs_updates` 每次启动均需全量重放；WebDAV 与 S3 经过一年累积上万个微小批次后，新设备首次接入需发起上万次 `GET`；端到端加密缺少多代际口令轮换密钥环；`apps/sync-server` 默认 Pino 日志会原样记录 `/v1/ws?token=<JWT>` 查询串，且反向代理后缺少路由级登录防暴力破解限流与在线改密吊销接口；本地与移动端缺少带历史及未上传队列保护的无引用附件清理工具。
3. **跨白板全局关系洞察、破坏性操作撤销与出版导出完整性缺口**：白板与脑图仅呈现单个案台内部结构，缺少俯瞰全库卡片、双链、实时嵌入、文献引注与层级标签的全局知识图谱；白板标签页缺少原位重命名与删除入口，删除分组/连线与卡片库彻底删卡缺少撤销保护；原「打印 / 导出 PDF」直接截取主窗口导致误印设置弹窗遮罩，且缺少白板矢量 `.svg` 海报导出与 `.bib` 题录导出。
4. **AI 助手静态前缀缓存与 Android 真机细节**：`aiRunner.ts` 将动态 `activeDeskId` 拼入 `system` 提示词首段导致每次切板击穿服务端 KV Prefix Cache，且缺乏 `source_fts` 文献页码检索工具与流式实时中断；Android 端存在 `MobileSource` 漏存 `contentHtml`/`contentMd`、Turndown 转义 `[@citekey]`、单行短卡翻转背面 `64px` 裁切、`900ms` 自动保存刷满 30 条历史、拼音 `composing` 重排以及 WebM 语音速记无总时长无法拖动倍速等问题。

## 决策

1. **依赖注入式五端统一 `yjsAcademicCodec` 与 `localBridge` 因果对齐（`packages/core/src/yjsAcademicCodec.ts`、`apps/desktop/src/main/{yjsReconcile,localBridge,syncRepository,mobileBridgeStore}.ts`、`apps/mobile`、`packages/cli`）**：
   - 在 `@cure/core` 实现零静态 `yjs` 导入的 `createAcademicYjsCodec(Y)`（保持桌面渲染层冷启动拆包优势），单一事实源覆盖表格（含单元格 `\|` 转义与对齐属性）、独立与行内 `cure-blob://` 图片、行内/块级公式、五类提示块、`![[卡片#小节]]` 嵌入块、任务列表、双链与 `[@citekey, p. N]`，统一驱动桌面主进程、移动端、局域网桥接、`localBridge` 与 `@cure/cli`。
2. **`O(batch)` 复合主键时钟检索、`yjs_snapshots` 压缩、密钥环轮换、1-GET 检查点、安全附件 GC 与同步服加固**：
   - `applyRemoteOpsInDb` 按 `entity_type` 分组执行 `WHERE entity_type = ? AND entity_id IN (?, ...)` 精确命中 `field_clocks` 复合主键前缀；单卡 `yjs_updates` 超过 `64` 条时自动压实写入 `yjs_snapshots` 并按 `id <= maxUpdateId` 安全裁剪，`loadVaultSnapshot`、`loadDeskSlice`、`restoreLeafRevisionInDb` 与局域网 `patchLeaf` 统一从 `[snapshot, ...tailUpdates]` 水合。
   - `e2ee.ts` 引入 `VaultKeyring` 多代际密钥环（出站统一用主密钥加密，入站按 `keyId` `O(1)` 匹配历史密钥并兼容回退历史 HMAC 附件名）；新增 `vaultCheckpoints.ts`（`cure-vault-v1/checkpoints/latest.json`）支持新设备 `1` 次 `GET` 快进历史批次。
   - 新增默认 `dryRun: true` 的 `orphanBlobGc.ts`（交叉核验活跃表、`sync_outbox`、`staged_remote_fields` 与 `64 KiB` 重叠流式扫描的 `history/*.jsonl`），同步暴露于桌面设置面板与 `cure gc [--apply]`。
   - `apps/sync-server` 增加 Pino `redactSensitiveUrl`（`token=[REDACTED]`）、`CURE_TRUST_PROXY`、鉴权路由 `8/min` 限流、过期令牌清理、`POST /v1/auth/password` 改密吊销、`onClose` `PRAGMA wal_checkpoint(TRUNCATE)` 与锁文件固定的 `Dockerfile` 运行镜像。
3. **60fps Canvas2D 知识图谱（`Ctrl+5`）、全操作撤销保护、纯矢量白板 `.svg` 与 CSP 离屏 MathML `.pdf` / `.bib` 导出**：
   - 新增 `knowledge-graph.ts` 与 `GraphView.tsx`（全库/两跳邻域切换、五类关系边、类型过滤、聚光灯与分屏拖入白板）；补齐白板重命名/删除菜单、`removeFolios`/`removeThread`/`updateThread` 撤销栈、`deleteLeafCompletely` 二次确认与撤销恢复、检视器「嵌入引用」面板及白板 `Ctrl+A` / 方向键微调 / `Alt+方向键` 跳焦 / `Enter` 直编。
   - 新增 `desk-svg-export.ts` 纯矢量 `.svg` / `2x .png` 白板导出与 `serializeBibTeX` 全库/引用子集 `.bib` 导出；将 PDF 文稿导出重构为先由 `manuscriptExport.ts` 生成内嵌原生 W3C `<math>` MathML 公式的印刷级 HTML，再在 `javascript: false`、`sandbox: true` 且注入 `default-src 'none'` CSP 的隐藏离屏 `BrowserWindow` 中执行 `printToPDF`。
4. **静态前缀缓存流式文献 AI 助手与 Android 全链路打磨**：
   - `aiRunner.ts` 冻结字节稳定的 `STATIC_CURE_AI_SYSTEM_PROMPT`，新增 `search_sources` / `get_source_annotations` 工具、SSE 逐字流式与完整周期绑定的 `AbortController` 实时中断、`disableThinking` 开关、连接自检与可点击 `[[卡片]]` / `[@citekey, p. N]` 芯片。
   - Android 端对齐 `MobileSource = Source`（支持离线全文阅读与 `.bib` 元数据）、`[@citekey]` 防转义、`@` 补全与 `参考文献` 导出；修复短卡翻转高度、改为按编辑会话记录历史检查点并守卫拼音 `composing`；新增带时长兜底的倍速 `MobileAudioPlayer`、严格锁定未上传附件的 `OfflineCacheManager`、子白板创建/跨板移卡/一键撤销横幅及全语料 `<mark>` 检索。

## 守护测试

- `packages/core/src/__tests__/yjsAcademicCodec.test.ts`
- `packages/core/src/__tests__/v060-graph-svg.test.ts`
- `packages/sync-protocol/src/__tests__/keyringAndCheckpoints.test.ts`
- `apps/sync-server/src/__tests__/server.test.ts`
- `apps/desktop/src/main/__tests__/v060SyncGcAndLan.test.ts`
- `apps/desktop/src/main/__tests__/yjsReconcile.test.ts`
- `apps/desktop/src/main/__tests__/manuscriptExport.test.ts`
- `apps/desktop/src/main/__tests__/manuscriptHistoryIpc.test.ts`
- `apps/desktop/src/main/__tests__/localBridge.test.ts`
- `apps/desktop/src/main/__tests__/aiRunner.test.ts`
- `apps/desktop/src/renderer/src/store/vault/__tests__/spatialV060Actions.test.ts`
- `apps/mobile/src/sync/__tests__/mobileV060Sprint.test.ts`
- `packages/cli/src/__tests__/cli.test.ts`

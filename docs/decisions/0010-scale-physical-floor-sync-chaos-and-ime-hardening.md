# 0010. 万卡规模物理下限提速、多端混沌与时钟偏移收敛、桌面零丢字退出与电子熔丝、中文拼音输入法零缺陷及 Android `1.0 RC` 零内存溢出加固

- **日期**：2026-12-28
- **状态**：已采纳

## 背景

在 `v0.8.0` 完成四款纸墨八矩阵色彩科学、模块化排版规范与双端视觉对齐后，面向 `1.0 Release Candidate`（`v0.9.0`）开展了覆盖极端规模（`10,000` 张卡片 / `3,000` 个落笺 / `2,000` 条连线 / `200+` 节长文 / `400` 页 PDF）、多设备弱网乱序与恶意时钟偏移、桌面异常关闭与多屏高分屏切换、中文拼音输入法组合态边界以及 Android 真机大附件与无障碍读屏的五轨深度取证审计（`#295`～`#298`），识别并复现出以下五类深水区结构性隐患：

1. **万卡规模下的 `O(N)`/`O(N^2)` 同步阻塞与全文索引写放大**：`LeafInspectorDrawer`、`CommandPalette` 与 `WikiLinkPeekPopover` 即使处于关闭状态仍订阅全量 `leaves` 并全表扫描解析双链；`KnowledgeGraph` 在首帧同步跑满 220 轮 `O(V^2)` 力导向布局（`10k` 节点阻塞主线程 `2,215.5 ms`，每次过滤按键重跑全图拓扑耗时 `1,166.0 ms`）；`LedgerView` 与 `flow.ts` 存在对象分配与线性最小秩查找开销；SQLite `search_fts` 未配置 `WITHOUT ROWID` 映射表，每次单卡编辑需执行 `DELETE FROM search_fts WHERE leaf_id = ?` 全索引扫描。
2. **Yjs 快照压实后重启空白、跨端字段/时钟分叉与恢复路径安全边界**：`cure:vault:load-all-leaves` 仅读取 `yjs_updates` 而漏读 `>64` 条压实后的 `yjs_snapshots`；远端 LWW `contentMd` 字段操作若无伴随 `yjs_update` 会与后续 Yjs 对账失步；三设备乱序修改同一日期的 `daybook_date` 可能因单赢家驱逐非单调而分叉；远端设备若携带 `+365 天` 错误系统时钟会永久锁死字段 LWW；WebDAV `PUT heads/<dev>.json` 偶发失败或双端并发写 `checkpoints/latest.json` 可能遗漏批次；`cure restore --db <custom.db>` 未透传自定义数据库文件名且未清理旧同步会话文件。
3. **桌面窗口关闭竞态、多显示器脱坞负坐标与 400 页 PDF 观察器膨胀**：渲染进程 `<360ms` 编辑器防抖草稿与异步 preload IPC 在窗口关闭瞬间可能尚未排空，`SqlitePool.close()` 先关写连接后关读连接会导致 `wal_checkpoint(TRUNCATE)` 被活跃读句柄降级残留 `-wal` 文件；Windows 最小化状态退出可能把 `-32000` 坐标写入磁盘，外接屏拔除或 `125%/150%/200%` 缩放切换后窗口可能落入不可见区域；400 页长 PDF 同时挂载 400 个 `ResizeObserver`；Windows `.exe` 打包尚未开启 `@electron/fuses` 安全熔丝。
4. **中文拼音输入法组合态吞键与 200+ 卡片连续长文多实例挂载开销**：Windows 微软拼音与搜狗拼音在 `compositionend` 与 `keydown` 交界（含 `keyCode === 229`、空表格末尾拼音退格删除整表、音节内空格 `如 何` 匹配以及全角触发符 `【【`/`！【【`/`／`/`＃`/`＠`）存在竞态；连续笔记视图为 200+ 张卡片同时挂载 200+ 个独立 ProseMirror `EditorView` 实例，造成挂载延迟与滚动帧耗上升。
5. **Android 端多本大体积 PDF 扫描内存峰值、并发同步队列误删与读屏返回键缺口**：移动端 IndexedDB 将数十兆附件 `Uint8Array` 与元数据混存于同一对象仓库，同步扫描离线附件列表时会将全部二进制读入 JS 堆引发 WebView OOM；`consume*Outbox` 在推送完成时全量 `clear()` 待发队列，可能抹掉推送途中用户新输入的操作；2,000 张卡片连续流缺少视口虚拟化，且部分底部抽屉缺少 `aria-modal` 与实体返回键拦截。

## 决策

1. **万卡物理下限加速与 SQLite Schema v6 `search_fts_map` 点查索引（`packages/core`、`apps/desktop`）**：
   - 新增增量关系图索引 `VaultRelationIndex`（单卡编辑仅按 `O(deg)` 重算局部出边/入边/标签/引文计数，`resolveWikiLinkLeaf` 降至 `P50 0.016 ms`），并在 `LeafInspectorDrawer`、`CommandPalette`、`WikiLinkPeekPopover` 关闭时彻底归零订阅（`0.000 ms`）；`LeafInspectorDrawer` 打开态单卡保存降至 `10.09 ms`（提速 `21.7x`）。
   - 将 `KnowledgeGraph` 拆分为拓扑缓存与每帧 `6` 步的 `Int32Array`/`Float64Array` 结构数组（SoA）渐进式力导向步进器（`10k` 节点首帧 UI 响应 `2,215.5 ms -> 41.4 ms`，过滤与两跳邻域按键 `1,166.0 ms -> 8.29 ms`，提速 `140.6x`）；`LedgerView` `buildLedgerRows` 降至 `9.81 ms`（提速 `22.2x`）；`flow.ts` 引入二叉最小堆 `PlacementRankMinHeap` 将千卡投影降至 `4.01 ms`；`PlacementCard` 高度测量合并入单帧 `requestAnimationFrame` 批提交，`Minimap` 改为零虚拟 DOM 指针直读。
   - 新增非破坏性 SQLite **Schema v6** 迁移：建立 `search_fts_map(leaf_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL) WITHOUT ROWID, STRICT` 并收拢至 `db/searchFtsHelper.ts`（同时同步至 `@cure/cli` `sqliteAdapter.ts`），将单卡 FTS5 更新由全表扫描升级为 `O(log N)` rowid 点删点插（`10k` 规模提速 `25.4x`），配合中文单字精确匹配与连续短语 BM25 加权、CTE Top-K 先裁剪后 `JOIN`、`< 10 ms` 第一阶段 FTS5 渐进返回与连续 L2 归一化 `Float32Array` 向量片扫描。
2. **多端混沌收敛、HLC 时钟漂移护栏、检查点读写合并与恢复安全锁（`packages/core`、`packages/sync-protocol`、`apps/desktop`、`apps/sync-server`、`packages/cli`）**：
   - 修复 `cure:vault:load-all-leaves` 合并加载 `yjs_snapshots` + `yjs_updates`；当远端 `contentMd` 字段 LWW 胜出且无同批 `yjs_update` 时自动合成因果 `buildMarkdownYjsUpdate`；将 `daybook_date` 冲突收敛升级为与删除墓碑正交的单调半格 `daybook_claims_json` `(hlc, leafId)`；在实体落表后即时清理已墓碑化的 `staged_remote_fields` 并按根实体优先排序、对缺父文献的跨页 `annotation` 执行持久化暂存。
   - 将客户端 `HLC_MAX_DRIFT_MS` 收紧至 `120_000 ms`（`2 分钟`）并导出 `clampRemoteHlc` 自愈历史污染的 `field_clocks`，同步服务端对超过 `+5 分钟` 的未来 HLC 返回 `422 clock_skew_exceeded`；`SyncEngine` 检测 `cursor < minRetainedSeq` 与 `cursor > latestSeq`（服务端回滚）并重对齐游标进入 `'warning'` 告警态；WebDAV 每 8 轮头部缓存周期强制回扫一次 `ops/<devId>/` 自愈丢失的 `heads/` 提示，WebDAV/S3 `writeCheckpoint` 升级为 `If-Match` 条件读写合并（`412` 重试），桌面检查点快照改为单条 `UNION ALL` MVCC 查询读取。
   - `orphanBlobGc` 增加 `15 分钟` 新入库两阶段上传宽限期并扫描 `yjs_updates`/`yjs_snapshots` 中的 `cure-blob://` 引用；`vaultBackup.ts` 补齐 `CUREBAK2` 36 字节头部全字段校验与 `targetDbFileName` 透传，`autoBackup.ts` 水位扩展覆盖 `sources`/`annotations`/`source_page_ocr`；`cure restore --db` 严格校验目标文件名、活跃桥接/排他锁、清理旧 `cure-sync-session.bin` 并重播 `device_id`；`sync-server` 为 `/v1/auth/refresh` 增加 `BEGIN IMMEDIATE` 与 `10s` 同 `attemptId` 断网重试宽限、幂等重复附件上传、流式 `.iterate(vid)` 孤立附件扫描及 `compact-ops` 历史压实子命令。
3. **桌面有界刷写关停、有序 WAL 截断落盘、多屏高分屏几何消毒、400 页 PDF 虚拟化与 Electron 安全熔丝（`apps/desktop`）**：
   - 建立 `800 ms` 有界 `cure:app:flush-before-close` 关窗握手、`visibilitychange` 隐藏态即时刷写与 `waitForPreloadIpcDrain` 在途 IPC 排空；重构 `SqlitePool.close()` 按「先卸载全部只读 Worker -> 排空写队列 -> 写线程执行 `PRAGMA wal_checkpoint(TRUNCATE)` 关闭」顺序收尾，确保干净退出后 `-wal` 文件归零。
   - 新增 `windowBounds.ts`（`sanitizeWindowBoundsForDisplays`）拦截 `-32000` 最小化坐标、自动拉回拔除外接屏或高分屏缩放变更后的越界窗口，并随四款纸墨实时同步原生标题栏色值；统一接入 `useDialogFocusTrap` 焦点环；PDF 阅读器升级为 `currentPage ± 12` 窗口虚拟化与异步 `canvas.toBlob()` OCR 传输；在 `electron-builder` `afterPack` 启用 `@electron/fuses` 关闭 `RunAsNode`/CLI 调试注入并开启嵌入式 ASAR 完整性校验。
4. **中文拼音输入法全链路组合态守卫与连续长文「静态按需激活」架构（`apps/desktop/src/renderer/src/editor`、`components/manuscript`）**：
   - 抽离统一 `imeGuard.ts`（覆盖 `isComposing`、`keyCode === 229`、`view.composing` 及 `compositionend` 后 `35 ms` 保护窗），统一保护 `CureEditor`、`CureTable`（拦截拼音末位退格误删空表）、NodeViews 与全局快捷键，支持微软拼音音节内空格检索与中文全角符号触发行内菜单，并在组合态期间推迟 Yjs 落盘重绘。
   - 将连续笔记视图重构为「静态渲染、按需激活」（`Static-Until-Active`）：非焦点章节采用轻量无损静态块渲染，全卷同时最多挂载 `0..1` 个活跃 `CureEditor`（点击时经 `posAtCoords` 还原精确光标落点），消除 200+ 卡片长文的多编辑器挂载抖动。
5. **Android `1.0 RC` IndexedDB v4 零内存溢出拆分、原子待发队列、2,000 卡虚拟流与无障碍闭环（`apps/mobile`）**：
   - IndexedDB 平滑升级至 `v4` 新增 `STORE_BLOB_META`，将轻量附件清单与大体积二进制彻底分离并配齐受保护 LRU 淘汰与单例 `dbPromise`；同步消费队列升级为互斥锁串行与按 `clientOpId` 精准删除，配合 `resyncRequested` 脏闩锁保留同步期间新增编辑；新增 `2,000` 卡 `MobileVirtualStream` 视口虚拟化、Android 15 `visualViewport` 软键盘避让、Gboard 工具栏选区保留、全部 12 个底部面板 `aria-modal` 对话框语义、全宽卡片标题栏、`>= 44x44px` 触控热区及 5 处嵌套抽屉实体返回键拦截。

## 守护测试

- `packages/core/src/__tests__/v090-scale-forensics.test.ts`
- `packages/sync-protocol/src/__tests__/v090ProtocolChaosAndHeadRecovery.test.ts`
- `packages/cli/src/__tests__/v090CliRestoreSafety.test.ts`
- `apps/sync-server/src/__tests__/v090ServerChaos.test.ts`
- `apps/desktop/src/main/__tests__/v090SyncChaosAndSovereigntyFuzz.test.ts`
- `apps/desktop/src/main/__tests__/v090DesktopHardening.test.ts`
- `apps/desktop/src/renderer/src/store/vault/__tests__/spatialV090ScaleActions.test.ts`
- `apps/desktop/src/renderer/src/components/reading/__tests__/v090PdfVirtualizationAndFocusTrap.test.ts`
- `apps/desktop/src/renderer/src/editor/__tests__/v090ImePerfAndAria.test.ts`
- `apps/mobile/src/sync/__tests__/mobileV090Hardening.test.ts`

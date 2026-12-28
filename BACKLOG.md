# BACKLOG.md — Cure 维护与待办清单

所有问题与改进候选统一在此文件（或关联的 GitHub Issues）登记，仅保留一种单一记录来源。每项任务只使用四个状态之一：`待验证`、`进行中`、`待发布`、`已发布`。每轮迭代只将一项放入 `进行中`。

## 当前任务台账

| 编号 | 状态 | 类别 | 问题描述与目标 | 验收标准 | 关联版本 |
| --- | --- | --- | --- | --- | --- |
| CURE-001 | 已发布 | 数据隔离 | 切换同步服务器或账号时沿用旧文库的待发队列与拉取游标，存在误推与漏拉风险 | 切换目标自动重置游标并隔离队列，防止跨账号误推 | v0.1.1 |
| CURE-002 | 已发布 | 同步收敛 | 400 条分页拉取恰好拆分同一落笺的 `deskId` 与 `leafId` 时，旧版无法插入记录却写入字段时钟 | 持久化暂存表 `staged_remote_fields` 与手机端跨页暂存均通过回归测试 | v0.1.1 / v0.2.0 |
| CURE-003 | 已发布 | 同步调度 | 已登录且队列为空时单独重命名白板未刷新待发计数，导致自动推送未启动 | 单独重命名白板自动触发同步 | v0.1.1 |
| CURE-004 | 已发布 | 附件完整性 | 桌面端同步流程需自动补传/下载并校验大附件字节与 SHA-256 摘要 | 大附件上传下载逐块校验 SHA-256，异常停留在 `warning` 状态 | v0.1.1 |
| CURE-005 | 已发布 | 退出保护 | 桌面窗口关闭前若仍有未同步的 `sync_outbox` 记录或未上传的本地附件，需弹出确认提示 | 存在待推操作或未上传本地附件时关闭窗口弹出提醒，防止误退丢同步 | v0.2.0 |
| CURE-006 | 已发布 | 手机端与云同步 | 构建离线优先、零 Markdown 符号编辑、支持局域网扫码与公网自托管同步服直连的手机端 PWA | 桌面-同步服-手机三端闭环同步测试与 390×844 真机视口巡检全部通过 | v0.2.0 |
| CURE-007 | 已发布 | 备份恢复 | 为本地文库提供含附件 SHA-256 清单的单文件一键离线备份导出与校验恢复流程 | 导出与导入前后对比卡片数、Yjs 历史、排布坐标、连线与附件摘要完全一致 | v0.2.1 |
| CURE-008 | 已发布 | 大文库性能 | 实测单个白板超过 300 张卡片与 100 条连线时的缩放平移帧率与批量提交耗时 | 建立可复现的百卡基准夹具并消除重排瓶颈 | v0.2.1 |
| CURE-009 | 已发布 | 架构瘦身与协议加固 | 抽离 `blobProtocol.ts` 消除 `cure-blob://` 状态 `0` 报错，并将 `DeskCanvas.tsx`、`PdfReader.tsx`、`ReadingHub.tsx`、`SyncSettingsModal.tsx`、`LedgerView.tsx`、`main/index.ts` 与 `mobileStore.ts` 按内聚职责拆薄下调棘轮水位 | 拆分模块均配齐独立单测并通过 `check-ratchet.mjs` 与发布门禁 | v0.3.0 |
| CURE-010 | 已发布 | 多模式自配置同步 | 新增不可变追加式 WebDAV 增量与 CAS 附件同步引擎、桌面 SSRF 安全代理、一键连通性诊断、Docker 配置生成与 `cure-sync://v1/` 跨端配对码 | 三设备分区/时钟偏移混沌测试、WebDAV 多网盘 XML 兼容、备份恢复补拉与 SHA-256 篡改告警测试全绿 | v0.3.0 |
| CURE-011 | 已发布 | Android 原生与离线 PDF | 交付签名 Android 原生 `.apk`（OkHttp3 原生桥接、系统 `ACTION_SEND` 分享、桌面快捷方式、11 层返回键栈）与 3 页画布 LRU 离线 PDF 阅读器 | `apksigner` / `aapt2` 校验通过，360×800 与 390×844 浅暗主题零截断，离线翻页与摘录单测通过 | v0.3.0 |
| CURE-012 | 已发布 | 空间综合与出版成稿 | 支持嵌套子白板（含 DAG 环路防护与面包屑）、原子卡片多板复用、层级标签看板、潜在提及双链、`.docx` 脚注出版导出、单卡 50 版本历史恢复及双栏学术 PDF 智能划词 | `.docx` OOXML 结构解压校验、单卡历史行级对比、子白板防环与双栏 PDF 划词单测全部通过 | v0.3.0 |
| CURE-013 | 已发布 | 四模同步与网盘防限流 | 新增零服务端 S3/R2/MinIO/OSS 直连同步引擎（WebCrypto SigV4 + `ListObjectsV2` `start-after` 增量拉取）、坚果云 WebDAV `heads/` `O(1)` 空闲索引与 `429`/`503` 退避、跨端 E2EE 附件 HMAC 对齐（兼容 `v0.3.0` 回读）及桌面端 `Uint8Array` 零 Base64 拷贝 IPC | 本地 Node S3 独立 SigV4 验签服务对抗测试、WebDAV 头部索引/退避/NFC 归一化与零拷贝附件 IPC 测试全绿 | v0.4.0 |
| CURE-014 | 已发布 | Android 原生采集与瘦身 | 扩展 Android 系统分享接收 `application/pdf` 与 `image/*` 流式离线入库、离线 `MediaRecorder` 语音速记卡片、四模式统一离线待传附件队列、子白板/层级标签/双栏 PDF 划词/公式表格渲染对齐及首屏视图按需懒加载 | 签名 APK `aapt2` / `apksigner` 校验通过，手机端离线附件补传与 `v0.4.0` 能力对齐单测通过 | v0.4.0 |
| CURE-015 | 已发布 | 文献图表截屏与学术编辑器 | PDF 阅读器区域框选支持 `2x DPR` 高清位图裁剪落入 CAS 库并融合局部 OCR 题注与原文闪烁回跳；块编辑器支持 GFM 表格、按需离线 KaTeX 公式、内嵌 `cure-blob://` 图片与五类提示块无损往返及 `[[` / `#` 行内自动补全 | `pdfAreaSnip.test.ts` 与 `markdownCodecRoundtrip.test.ts`（ProseMirror + Yjs 完整往返）及 WCAG 对比度校验全绿 | v0.4.0 |
| CURE-016 | 已发布 | 空间剪贴板、脑图拖拽与棘轮清零 | 白板支持 `Ctrl/Cmd+C/V/D` 跨板复制粘贴、系统截图直贴、`Alt+拖拽` 同源引用、多选等距分布与拓扑排布；支持 `[[卡片#小节]]` 定位与悬停预览、脑图拖拽改父节点；将 `vaultStore`、`docParser`、`main/index`、`DeskCanvas`、`App` 等历史大文件全部拆薄至 `<= 800` 行 | `check-ratchet.mjs cure` 全仓 270 个生产文件 `>800L = 0`（最大 792 行），空间与存储单测全部通过 | v0.4.0 |
| CURE-017 | 已发布 | 实时流保活、备份历史与离线工具链 | 新增共享 `VaultStreamClient`（`25s` 心跳、`4001` 换票防死循环退避、前后台挂起恢复）并修复桌面端 WebDAV/S3 自动同步触发；补齐 `.curebak` 对 `<vaultDir>/history/*.jsonl` 的 SHA-256 归档与原子回滚；新增流式嵌套 Markdown 文件夹导入器；修复 `@cure/cli` / MCP 无头编辑覆写 Yjs 缺陷并补齐 `backup` / `verify` / `export` / `import` 命令 | `streamClient.test.ts`、`server.test.ts`、`vaultBackup.test.ts`、`vaultFolderImporter.test.ts`、`sourceFtsAndAutoSync.test.ts` 与 `cli.test.ts` 全绿 | v0.5.0 |
| CURE-018 | 已发布 | Android 学术无损、历史恢复与分享瘦身 | 补齐 `mobileYjsCodec` 与移动端编辑器对表格、图片、公式、提示块及 `![[嵌入]]` 的双向无损往返与 `[[`/`![[`/`#` 触控补全；IndexedDB `v3` 新增单卡 30 版本历史与 `'sync-conflict'` 恢复；补齐 `annotation` 同步落地、60fps PDF 双指缩放与批注抽屉；新增原生 `sharePayload`（文本 / 宣纸长图 / 整卷导出）与后台草稿即时落盘，剔除冗余旧字体 | `mobileV050Sprint.test.ts` 全绿，签名 `Cure-Android-0.5.0.apk` 体积降至 `4.95 MB` 并通过 `apksigner verify` | v0.5.0 |
| CURE-019 | 已发布 | 跨板实时嵌入、题录引文与原生 Word 表格 | 支持 `![[卡片#小节]]` 跨白板实时嵌入预览、分支防环与多格式导出自动展开；支持零依赖 `.bib`/`.ris` 题录导入、`@citekey` 行内补全及 `GB/T 7714` / `APA 7` 自动编译 `参考文献`；主进程与前端后备 `.docx` 导出均升级为原生 OOXML `<w:tbl>` 表格与悬挂缩进参考文献 | `v050-core.test.ts`、`markdownCodecRoundtrip.test.ts` 与 `manuscriptExport.test.ts` 全绿 | v0.5.0 |
| CURE-020 | 已发布 | 语义快连标签、全语料检索与冷启动瘦身 | 白板卡片新增四向悬停快连端口、双击连线语义关系标签（支持/反例/因果/推导/对比）、中点弯折手柄与分组对齐吸附；补齐涵盖全部数字 PDF 正文页、导入文档与批注的 `source_fts` 全文检索、`Ctrl+K` `<mark>` 高亮及筛选语法；日记支持原子段落一键提取为白板卡片；桌面首屏异步拆分 `syncClient` 并剥离 `.ttf`/`.woff` 旧字体 | `spatialV050UiLogic.test.ts` 全绿，桌面入口 JS 净减 `69.82 kB`、构建字体净减 `816.78 kB`，全仓 `308` 个生产文件 `>800L = 0`（最大 `770` 行） | v0.5.0 |
| CURE-021 | 已发布 | 五端统一学术 Yjs 与同步服加固 | 在 `@cure/core` 抽离 `yjsAcademicCodec` 统一桌面主进程、移动端、LAN 桥接、AI 桥接与 CLI 的学术节点往返；`sync-server` 补齐 `?token=` 日志脱敏、`CURE_TRUST_PROXY`、`8/min` 鉴权限流、`POST /v1/auth/password` 改密吊销与 `SIGTERM` WAL 落盘；`field_clocks` 收敛为 `O(batch)` 复合主键检索并启用 `>64` 条 `yjs_snapshots` 压缩、E2EE 密钥环轮换、WebDAV/S3 1-GET 检查点快进与历史安全的孤立附件 GC（`orphanBlobGc` + `cure gc`） | `yjsAcademicCodec.test.ts`、`yjsReconcile.test.ts`、`server.test.ts`、`keyringAndCheckpoints.test.ts`、`v060SyncGcAndLan.test.ts` 与 `cli.test.ts` 全绿 | v0.6.0 |
| CURE-022 | 已发布 | 知识图谱、白板矢量导出与撤销闭环 | 新增 `Ctrl+5` 60fps Canvas2D 全局与两跳局部知识图谱（覆盖双链/嵌入/子白板/引文/标签）；补齐顶栏与侧栏白板重命名/删除、分组与连线删除撤销栈、卡片彻底删除二次确认与撤销及检视器「嵌入引用」面板；补齐白板 `Ctrl+A` / 方向键微调 / `Alt+方向键` 跳焦 / `Enter` 直编及纯矢量 `.svg` / `2x .png` 导出 | `v060-graph-svg.test.ts` 与 `spatialV060Actions.test.ts` 全绿 | v0.6.0 |
| CURE-023 | 已发布 | 离屏原生 PDF、`.bib` 导出与流式 AI 助手 | 修复 `cure:export:pdf` 误印弹窗遮罩问题（改为 `javascript: false` + CSP 锁定的离屏窗口配合原生 MathML 矢量公式打印）；新增全库/引用子集 `.bib` 题录导出；修复 `localBridge` Yjs 分脑，冻结静态系统提示词前缀命中 Prefix Cache，新增 `search_sources` / `get_source_annotations` 工具、SSE 流式输出与实时中断、可点击双链/引文芯片与连接测试 | `localBridge.test.ts`、`aiRunner.test.ts`、`manuscriptExport.test.ts` 与 `manuscriptHistoryIpc.test.ts` 全绿 | v0.6.0 |
| CURE-024 | 已发布 | Android 引文对齐、语音倍速与缓存安全 | 统一 `MobileSource = Source` 支持离线读全文与 `.bib` 元数据，补齐 `[@citekey]` 防转义、`@` 补全与 `参考文献` 导出；修复短卡翻转 `64px` 裁切、按会话记录历史检查点并增加拼音 `composing` 防抖；新增带时长兜底与 `1x/1.5x/2x` 倍速的 `MobileAudioPlayer`、严格保护未上传附件的跨模式离线缓存清理器、子白板创建/跨板移卡/一键撤销横幅及全语料 `<mark>` 检索 | `mobileV060Sprint.test.ts` 与离屏生产环境点击冒烟全绿，签名 `Cure-Android-0.6.0.apk`（`4.96 MB`）通过 `apksigner verify` | v0.6.0 |
| CURE-025 | 已发布 | 全链路密钥环、自动检查点、加密与自动备份及同步服运维 | 将 `VaultKeyring`（`previousEpochs`）完整接入双端同步控制器、配对码与设置面板；`WebDavSyncEngine`/`S3SyncEngine` 满 30 批次自动生成基于 SQLite `field_clocks` 的远端检查点；新增 `CUREBAK2` 流式 AES-256-GCM 加密 `.curebak`、每日滚动自动备份（保留最近 7 份）与 `cure restore` 命令；`sync-server` 补齐在线热备、零知识安全 `gc-blobs`、`/v1/vaults/:vaultId/stats`、反向代理 `CURE_TRUST_PROXY` 生成与多架构 GHCR 镜像流水线 | `v070AutoCheckpointAndPairing.test.ts`、`v070EncryptedBackupAndAuto.test.ts`、`v070KeyringAndBackupIpc.test.ts`、`server.test.ts` 与 `cli.test.ts` 全绿 | v0.7.0 |
| CURE-026 | 已发布 | 学术模板、无损 AST 拆卡、全视图撤销与大纲拖拽 | 新增 4 套学术白板模板、4 套 `/` 卡片模板与用户复用模板，修复 `importDeskBundle` 实体 ID 冲突覆写；将 `Ctrl+Shift+Enter` 改为刷写 `<360ms` 输入后的 ProseMirror AST 安全边界切分与因果 Yjs 截断持久化；连续笔记大纲栏支持 60fps 指针拖拽与键盘调序；补齐 `Ctrl+G` 建组、墨迹与文献/批注删除的原子 `undoStack` 并将全局 `Ctrl+Z` 提升至全视图；补齐 `CommandPalette` `Ctrl+1/3/5` 与最近卡片、知识图谱 `.svg`/`.png` 导出与关系过滤及无障碍标签 | `v070-templates-graph.test.ts`、`spatialV070Actions.test.ts` 与 `v070SplitTemplatesOutline.test.ts` 全绿 | v0.7.0 |
| CURE-027 | 已发布 | PDF 目录大纲、阅读预设与未入板卡片原位编辑 | 桌面 PDF 阅读器新增可折叠 `pdfDoc.getOutline()` 目录侧栏、页码直跳、键盘翻页、「适宽 / 适页 / 单页」预设及批注可撤销删除；右侧卡片详情抽屉新增原位标题与懒加载 `<CureEditor>` 正文编辑（消除未入板卡片只读死胡同）并支持潜在提及一键「全部关联」 | `@cure/desktop` 双 `tsconfig` 类型检查、`lint-ui-aesthetics.mjs` 与回归单测全绿 | v0.7.0 |
| CURE-028 | 已发布 | Android 11–15 真机加固、手机 PDF 批注目录与平板双栏分屏 | 补齐 Android 11+ `IMAGE_CAPTURE` `<queries>`、`backup_rules` WebView 凭据隔离、`>2 MiB` 二进制临时文件流式桥接与实体返回键优先关抽屉及刷写未存草稿；手机 PDF 阅读器新增章节目录抽屉、五色高亮批注创作/改色/笔记/可撤销删除与旋转坐标修正；新增 `>= 768px` 平板/折叠屏左右双栏工作台、手机多代际密钥环/在线改密/同步诊断、`>64` 条 Yjs 自动压缩及速记学术卡片模板与多文件批量导入 | `mobileV070Sprint.test.ts` 与离屏运行时冒烟全绿，签名 `Cure-Android-0.7.0.apk`（`4.98 MiB`）通过 `apksigner verify` | v0.7.0 |
| CURE-029 | 已发布 | 四款纸墨八矩阵色彩科学、APCA 校准与零闪烁首帧水合 | 构建宣纸、亚麻、钛瓷、洞石 4 套纸墨 × 明暗 8 组 OKLCH 矩阵，全量通过 sRGB 色域、WCAG 2.1 AA+/AAA 与 APCA-W3 `|Lc|` 门禁（修复暗色 `--ink-muted` APCA 感知对比不足），实现 Bezold-Brücke 本色阴影耦合及桌面/Android 首帧零闪烁状态栏与背景水合 | `npm run verify --workspace=@cure/design-tokens`、`v080-marginalia-paper.test.ts` 与 `v080AppearanceAndPath.test.ts` 全绿 | v0.8.0 |
| CURE-030 | 已发布 | 模块化中英排版规范、`>= 12px` 字号护栏与双遍旁注避让 | 引入 `max(12px, ...)` 派生字号变量消除桌面与移动端全部 17 处嵌套 `em` `< 12px` 陷阱；实现无衬线/衬线/中英混排三声部、紧凑/标准/舒展三字阶与 `--measure` 自适应行宽；修复中文标题负字距、`anywhere` 断词、`tabular-nums` 与 PDF/HTML/DOCX/沙盒导出器中文等宽字体回退；升级 `solveMarginaliaLayoutDetailed` 双遍无碰撞旁注求解与手稿 `Aa` 弹出层 | `v080ManuscriptTypography.test.ts`、`manuscriptExport.test.ts`、`lint-ui-aesthetics.mjs --strict-px` 与离屏计算字号巡检全绿 | v0.8.0 |
| CURE-031 | 已发布 | 同心圆角、功能微原语、二维主图标与 Android 平板精修 | 统一 `4px` 同心圆角阶梯、`15px` `SectorStateRing` 扇形状态环、`.ui-telemetry-dot`、`.ui-protocol-badge` 与 `1.65px` 图标线宽，清理空白白板单字孤行折行与详情抽屉灰色冗余说明；编译通过 `#2A3752` / `#EEF2F8` 双任务栏 `24px` 盲测的 `modular-golden-interlock` 二维图标（7 帧 `.ico` + Android 13+ `<monochrome>`）；修复平板分屏右书脊旁注书签、`SpineScrubber` 定位、全景常驻提示与 `44px` 音频进度轨，改版 `site/index.html` 与 `social-preview.png` | `spatialV080Primitives.test.ts`、`mobileV080Aesthetics.test.ts`、全仓 `362` 文件 `>800L = 0`（全部 UI `.tsx <= 497L`）及签名 `Cure-Android-0.8.0.apk`（`5.00 MiB`）校验全绿 | v0.8.0 |

## 新增用户反馈记录模板

记录新问题时，按以下五项填写（先剔除服务器令牌、密码与私人研究手稿内容）：

- **应用版本与操作系统（含桌面 Windows / Android APK 版本）**：
- **当时正在进行的整理或写作操作**：
- **实际现象与预期结果（包含同步状态栏提示）**：
- **最小复现步骤（单机离线 / 局域网 / WebDAV / S3 对象存储 / 自建同步服 / 涉及的卡片或 PDF 规模）**：
- **修复后如何确认问题已解决**：

# CHANGELOG.md

本项目遵循语义化版本规范：向后兼容的缺陷修复递增修订号（如 `0.1.1`），向后兼容的体验或能力增强递增次版本号（如 `0.8.0`），涉及不兼容存储协议变更时递增主版本号（如 `1.0.0`）。

## [0.8.0] - 2026-12-28

### 四款人类调校纸墨基底、无闪烁首屏水合与全色域 WCAG / APCA 视觉体系
- **四款纸墨基底与明暗八矩阵色盘（`@cure/design-tokens`、`apps/desktop`、`apps/mobile`）**：在默认「宣纸与松烟」（`xuan`）基础上，新增「亚麻与深松」（`linen`）、「钛瓷与峡湾」（`porcelain`）与「洞石与群青」（`travertine`）共 4 套纸墨基底 × 浅色 / 深色 `8` 组 OKLCH 色彩矩阵。升级 `verify-tokens.mjs` 同时校验 100% sRGB 色域边界、WCAG 2.1 AA+/AAA 对比度与 APCA-W3 感知亮度差（`|Lc| >= 75` 正文、`>= 55` 辅助文字与强调色，修正此前暗色模式 `--ink-muted` 在 APCA 下感知对比偏低的问题）。
- **本色光学阴影耦合与双端零闪烁首帧注入（`tokens.css`、`paperStocks.ts`、`index.html`）**：通过 `color-mix(in oklch, var(--shadow-base) ..., transparent)` 将卡片、浮层与弹窗阴影色相自动耦合至当前纸墨主墨色（Bezold-Brücke 阴影和谐），消除冷色钛瓷或植物亚麻纸面出现暖棕浑浊阴影的违和感；新增 `@cure/design-tokens/paper-stocks` 单一真源（`PAPER_STOCKS`、`PAPER_STOCK_CHROME_HEX`），在桌面端与 Android 端 `index.html` 首帧绘制前同步读取 `cure:theme`、`cure:paper-stock`、`cure:reading-voice` 与 `cure:reading-scale` 并写入顶层背景色及 Android `@capacitor/status-bar` 原生状态栏色值。

### 模块化中英混排字体规范、全界面 `>= 12px` 字号护栏与双遍旁注避让算法
- **消除全部 17 处嵌套 `< 12px` 计算字号陷阱与三声部三字阶阅读系统（`tokens.css`、`base.css`、`styles.css`、`editorAcademic.css`）**：引入带硬下限保护的派生字号变量（`--type-code: max(12px, 0.875em)`、`--type-pre: max(12px, 0.86em)`、`--type-table: max(12px, 0.92em)`、`--type-quote: max(12px, 0.94em)`、`--type-chip: max(12px, 0.88em)`），彻底消除桌面与手机端侧栏旁注、表格代码、引用块代码及提示块代码因多层 `em` 连乘跌破 `12px`（原最低 `9.52px`）的问题；新增三种阅读声部（「现代无衬线」`sans`、「书刊衬线」`serif`、「中英混排」`mixed`——西文 Newsreader 衬线配中文黑体）与三档阅读字阶（「紧凑 / 标准 / 舒展」），正文行宽 `--measure`（`600 / 640 / 700px`）随字阶成比例自适应。
- **中日韩排版韵律细节与导出器中文等宽字体补齐（`manuscriptExport.ts`、`manuscriptClientExport.ts`、`manuscriptClientDocx.ts`、`sandbox.ts`）**：将标题负字距（`-0.015em`）严格限定于 `:lang(en)` 西文语境，中文标题保持 `0` 字距不挤字；将 `overflow-wrap: anywhere` 收敛为 `overflow-wrap: break-word` 配合 `line-break: strict`、`hanging-punctuation: first allow-end` 与 `text-wrap: balance / pretty`（消除空白白板引导卡片出现单字孤行折行）；为表格单元格、有序列表序号、页码定位与统计读数全面开启 `tabular-nums` 等宽数字；为行内 `code` / `kbd` 增加 `line-height: 1` 与 `box-decoration-break: clone` 防止相邻列表行边框碰撞，升级自定义矢量任务复选框，并在原生 `.pdf` / `.html` / `.docx` 导出器与交互沙盒的 `monospace` 字体栈前补齐中文黑体回退，消除导出文档行内中文代码退化为点阵新宋体的问题。
- **双遍无碰撞页边旁注排版器与零冗余手稿 `Aa` 弹出层（`flow.ts`、`ManuscriptView.tsx`、`ManuscriptAppearancePopover.tsx`）**：将 `solveMarginaliaLayoutDetailed` 升级为「正向推挤 + 基于正文底边 `bottomLimit` 反向回拉」双遍碰撞求解，并将求解底边同步赋给旁注栏 `minHeight`，解决文末密集旁注向下溢出参考文献区或被滚动容器裁切的问题；在连续笔记顶栏新增克制的 `Aa` 纸墨与排版弹出层（仅四行同心分段开关，零灰色说明废话），并在 `Ctrl+K` 命令面板与设置中心同步提供切换入口。

### 同心圆角几何、去装饰化功能微原语、计算几何二维应用图标与 Android 平板精修
- **`4px` 网格同心圆角阶梯、功能态微原语与侧栏信息减法（`components/desk/*`、`SectorStateRing.tsx`、`LeafInspectorDrawer.tsx`）**：统一 `--radius-xs/sm/md/lg/xl` 为 `4 / 8 / 12 / 16 / 20px` 阶梯，按 `R_outer = R_inner + Padding` 校准工具栏（外 `12px` 内边距 `4px` -> 内按钮 `8px`）、分段切换器（外 `8px` 内边距 `3px` -> 内滑块 `5px`）、卡片媒体框与命令面板圆角；新增 `15px` 奇数像素对齐的 `SectorStateRing` 扇形进度环（直观表达收件/笔记/草稿/定稿四态）、`6px` 光学状态点 `.ui-telemetry-dot` 与 `12px` 等宽协议铭牌 `.ui-protocol-badge`，全界面 Lucide 线性图标统一锁定 `strokeWidth={1.65}`，子白板微缩星图开启 `vectorEffect="non-scaling-stroke"`，知识图谱与远景画布支持随纸墨切换实时采样重绘；移除卡片详情抽屉空反链/空提及下的三段灰色说明文字，折叠为单行紧凑计数摘要，并对设置面板长本地路径启用中间省略号格式化（`formatMiddleEllipsisPath`）。
- **计算几何二维主图标与 Android 13–15 单色自适应图标（`apps/desktop/build/icon.*`、`CureLogo.tsx`、`site/icon.svg`、`ic_launcher_*.xml`）**：淘汰原先在深浅任务栏对比度不足且 `24px` 下缝隙仅 `0.75px` 的旧图标，采用基于双闭合路径编译并通过 `#2A3752` 深灰蓝与 `#EEF2F8` 浅灰任务栏双盲测试的黄金互锁双卡标志（朱砂印 `#D9483B` 与琥珀卷宗 `#F59E0B`，保留 `11.5%` 负空间呼吸槽，零底板外框），同步更新桌面 `4x` 超采样 7 帧 `icon.ico`、应用内标志、网站图标及 Android 自适应前景层与 Android 13+ `<monochrome>` 主题单色图标层。
- **Android 平板分屏细节修复、触控音频进度轨与展示站编辑部改版（`apps/mobile`、`site/index.html`、`social-preview.png`）**：修复平板双栏分屏下右侧旁注书签贴靠中缝分割线（改为锚定卡片右书脊并预留 `>= 10px` 安全呼吸间距）及章节刻度条 `fixed` 定位漂移至右栏画布的问题；空间全景画布默认隐藏顶部常驻提示胶囊（仅在长按拖拽激活时浮现）并铺设 `18px` 坐标点阵纸纹；速记模板横条补充右侧渐隐遮罩，`MobileAudioPlayer` 升级为 `44px` 触控进度轨配 `VOICE` 铭牌（正式签名 `Cure-Android-0.8.0.apk` 体积 **`5.00 MiB`**，`versionCode 8`，首屏入口脚本 `73.52 kB`）；在线展示站 `site/index.html` 升级为 `54:46` 不对称展台与 `17px/1.75` `34em` 中文书刊排版，内置四款纸墨与三种阅读声部实时切换预览，并同步更新 `1280×640` `docs/images/social-preview.png`（全仓 `362` 个生产源码文件 `>800L = 0`，全部 UI `.tsx <= 497L`）。
- **数据兼容性**：本次升级聚焦纯视觉架构、排版规范与交互几何细节，未改动任何 SQLite 表结构（保持 Schema v5）、同步协议或 `.curebak` 归档格式，从任意历史版本直接覆盖安装即可平滑升级。

## [0.7.0] - 2026-12-28

### 全链路多代际密钥环轮换、自动远端检查点汇总、流式加密 `.curebak` 与同步服运维闭环
- **全通道端到端加密多代际密钥环轮换与配对码历史代际同步（`@cure/sync-protocol`、`apps/desktop`、`apps/mobile`）**：将 `VaultKeyring`（`previousEpochs`，最多保留 8 代历史密钥）完整打通至桌面端同步控制器（`syncClient.ts`）、移动端同步客户端（`cloudSyncEngine.ts`、`mobileWebDavRunner.ts`、`mobileS3Runner.ts`）、`cure-sync://v1/` 配对协议（`CureSyncE2eeBundleSchema`，常规安全导出默认剥离当前与全部历史口令，仅保留 `salt` 与 `keyId`；扫码直配模式携带完整密钥环）以及双端同步设置面板。用户在自建同步服、WebDAV 或 S3 对象存储模式下点击「更新口令」时，客户端自动将上一代活跃密钥滚入 `previousEpochs`，新修改使用新主密钥加密，历史操作批次与历史 HMAC 盲化附件自动按指纹匹配旧密钥解密并兼容明文哈希旧路径回退。
- **WebDAV / S3 自动远端检查点汇总与精确字段逻辑时钟快照（`packages/sync-protocol`、`syncAiBridgeIpc.ts`）**：`WebDavSyncEngine` 与 `S3SyncEngine` 新增后台自动检查点汇总机制——当累计推送或拉取满 30 个增量批次且本地待发队列清空（`countOutbox() === 0`）时，自动从本地 SQLite `field_clocks` 与实体表（含墓碑记录与经 `Y.mergeUpdates` 合并的 `yjs_snapshots` / `yjs_updates`，排除未改动初始示例卡）生成保留真实字段级因果 HLC 的精简快照并写入 `cure-vault-v1/checkpoints/latest.json`（检查点写入遇到瞬时网络错误时静默容错，不中断正常同步周期），让真实网盘与对象存储文库无需人工干预即可为新接入设备提供 1 次 `GET` 历史快进。
- **流式分块 AES-256-GCM 加密 `.curebak` 备份、每日滚动自动备份与 `cure restore` 命令行恢复（`vaultBackupCrypto.ts`、`autoBackup.ts`、`packages/cli`）**：在 100% 兼容 `v1` 明文 `.curebak` 的基础上，新增可选 `CUREBAK2` 流式加密归档格式（`PBKDF2-HMAC-SHA256` 210,000 次迭代派生密钥，`64 KiB` 固定内存分块，每块将 `("CUREBAK2" || chunkIndex || isFinal || plainLen)` 绑定入 AES-256-GCM AAD 并强制校验结尾认证块，阻断分块重排或截断篡改）；桌面端设置面板新增加密导出选项、加密备份口令验证恢复以及「自动每日备份」（默认保留最近 7 份 `auto-YYYY-MM-DD.curebak`，基于 SQLite HLC/Yjs/附件水位指纹跳过无改动日期且不误删手动备份）；`@cure/cli` 新增 `cure restore <file.curebak> [--db path] [--passphrase pw] [--passphrase-env VAR]` 原子恢复命令（自动拦截与运行中桌面端的数据库写锁冲突）并为 `cure backup` / `cure verify` 补齐口令参数。
- **自托管同步服在线热备、零知识安全孤立附件清理、文库统计接口与多架构 GHCR 镜像流水线（`apps/sync-server`、`pairing.ts`、`.github/workflows/docker-sync-server.yml`）**：`apps/sync-server` 新增 `backup <out.db>`（在线 `VACUUM INTO` 热备并执行 `PRAGMA quick_check` 校验）、`gc-blobs [--apply]`（自动保护开启 E2EE 文库的全部盲化附件，精准回收明文文库无引用附件与超时 `.tmp` 残余文件）两条运维子命令及鉴权接口 `GET /v1/vaults/:vaultId/stats`（返回 `opCount`、`latestSeq`、`minRetainedSeq`、`blobCount` 与 `totalBlobBytes`）；修复一键生成的反向代理 `docker-compose.yml` 漏配 `CURE_TRUST_PROXY: "loopback"` 导致所有代理请求共用回环地址限流桶的问题，并新增发布标签自动构建推送 `linux/amd64` 与 `linux/arm64` 多架构 `ghcr.io/nunupull/cure-sync-server` 容器镜像工作流。

### 学术研究白板/卡片模板、无损 AST 拆卡、全视图撤销保护、PDF 目录与未入板卡片直编
- **内置学术白板与卡片模板、自定义复用模板及导入 UUID 重映射修复（`@cure/core/templates.ts`、`EmptyDeskTemplateHero.tsx`、`CommandPalette.tsx`）**：新增 4 套研究白板模板（「文献综述矩阵」「论点与反例推演」「论文分章大纲」「课题周复盘」）与 4 套结构化卡片模板（「文献精读卡」「康奈尔笔记卡」「假设与证据卡」「实验记录卡」，同时接入空白白板引导面板、`Ctrl+K` 命令面板、编辑器 `/` 斜杠菜单与手机端速记面板），并支持将当前白板保存为用户复用模板；修复 `importDeskBundle` 此前未重映射冲突实体 ID 导致重复应用同一模板覆写旧白板的缺陷（`remapSeedDataIds` 完整重映射白板、分组、父分组、卡片、坐标与连线端点 UUID 并阻断自引用环路）。
- **无损 ProseMirror AST 光标拆卡、连续笔记大纲 60fps 拖拽调序与全局 `Ctrl+Z` 撤销提升（`splitAtCursor.ts`、`ManuscriptOutlineRail.tsx`、`useGlobalShortcuts.ts`）**：修复 `Ctrl+Shift+Enter` 拆卡此前按原始字符串比例切分可能截断双链、公式、表格或 `cure-blob://` 地址以及漏写 Yjs 截断增量的问题——现先同步刷写 `<360ms` 缓冲输入，再按 ProseMirror 语法树安全边界切分并持久化因果 Yjs 删除增量，确保重启与多端同步零内容复活且 `Ctrl+Z` 完整还原拆卡前文本；连续笔记左侧大纲栏新增 60fps 指针拖拽重排与 `Alt+上下方向键` 键盘调序；将 `wrapPlacementsInFolio`（`Ctrl+G` 建组）、手写墨迹清除、删除文献/批注（自动清理关联卡片悬空引用并在撤销时一并恢复）全部纳入原子 `undoStack.record` 事务，并将全局 `Ctrl/Cmd+Z` 提升至手稿、脑图、图谱、卡片库与阅读器全视图生效。
- **PDF 目录大纲（TOC）侧栏、适宽/适页/单页翻阅、未入板卡片原位编辑与知识图谱矢量导出（`PdfOutlinePanel.tsx`、`LeafInspectorDrawer.tsx`、`GraphView.tsx`）**：桌面 PDF 阅读器新增可折叠「目录」面板（递归解析 `pdfDoc.getOutline()` 跳转页码）、页码输入框直跳、`PageUp`/`PageDown`/方向键/`Home`/`End` 键盘翻页、「适宽 / 适页 / 单页」阅读预设以及批注 `Ctrl+Enter` 保存 / `Escape` 取消 / 带一键「撤销」的删除提示；修复「未入板」卡片在右侧详情抽屉只能只读查看无法编辑的问题（现支持在抽屉内直接改标题、按需挂载 `<CureEditor>` 编辑正文，并为潜在未链接提及显示出现次数徽章与一键「全部关联」）；`Ctrl+K` 命令面板补齐 `Ctrl+1/3/5` 视图切换与空查询下的「最近编辑卡片」直跳；知识图谱视图新增五类关系边独立过滤芯片、方向键与 `Enter` 键盘节点漫游及 `.svg` / `2x .png` 导出，同时补齐画布、卡片、分组与手稿全部纯图标按钮的 `aria-label` 与键盘焦点可见态。

### Android 11–15 真机加固、手机 PDF 目录与五色高亮批注、平板双栏分屏（`>= 768px`）与同步诊断
- **Android 11–15 相机拍照可见性、云备份凭据隔离、`> 2 MiB` 大附件流式桥接与返回键防丢字（`apps/mobile/android`、`useAndroidBackButton.ts`）**：在 `AndroidManifest.xml` 补齐 Android 11+ 包可见性所需的 `IMAGE_CAPTURE` `<queries>` 声明与 `file_paths.xml` `<external-files-path>` 映射并移除 `MainActivity.java` 重复注册的 `BridgeWebChromeClient`，修复 `targetSdkVersion 35` 真机「拍照入板」回退普通文件选择器的问题；新增 `backup_rules.xml` 与 `data_extraction_rules.xml` 将 WebView 本地存储（令牌与加密口令）排除出系统云端自动备份并在启动时申请 `navigator.storage.persist()`；升级 `CureNativeHttpPlugin.java` 对超过 `2 MiB` 的二进制响应采用 `32 KiB` 分块写入临时缓存文件并经本地资源通道读取（用毕自动清理），消除下载数十兆扫描版 PDF 时的跨桥 Base64 内存峰值；升级实体返回键栈优先收起嵌套的 PDF 目录/批注抽屉，并在关闭卡片编辑器或日记前强制执行 `flushAllPendingEditors()` 刷写 `<900ms` 未落盘输入。
- **手机端 PDF 目录抽屉、五色正文高亮批注创作与旋转坐标修正（`MobilePdfOutlineDrawer.tsx`、`mobilePdfSelection.ts`、`MobilePdfAnnotationsDrawer.tsx`）**：手机 PDF 阅读器新增「目录」抽屉、旋转屏幕时当前页锚定以及带页面旋转差值补偿的高亮矩形渲染；划词工具条新增与桌面端配色一致的五色「高亮批注」（`amber | moss | lake | rose | plum` + 行内笔记），批注抽屉支持改色、编辑笔记与带一键「撤销」的删除，通过自建同步服、WebDAV 与 S3 双向同步。
- **平板 / 折叠屏（`>= 768px`）双栏分屏工作台、手机多代际密钥环、在线改密与同步诊断（`App.tsx`、`SyncSecurityAndDiagnosticsPanel.tsx`）**：在宽度 `>= 768px` 的 Android 平板与展开态折叠屏上自动支持「双栏 / 单栏」切换（左侧连续阅读流与右侧白板空间全景或 PDF 文献阅读器并排联动，书桌列表升级为双列封面网格，底部抽屉居中卡片化，横屏窄高度下自动压缩工具栏留出编辑视口）；同步面板补齐多代际密钥环轮换、`POST /v1/auth/password` 修改登录密码、同步诊断（展示拉取序号、待发队列、密钥代数及 `'sync-conflict'` 冲突卡片一键跳转历史对比）、`>64` 条移动端 Yjs 增量自动快照压缩、配对码 JWT 用户标识提取与长连接自动续期，以及撕纸速记面板一键学术卡片模板与多图/多 PDF 批量导入（正式签名 `Cure-Android-0.7.0.apk` 体积 **`4.98 MiB`**，首屏入口脚本 `76.16 kB`；全仓 `351` 个生产源码文件 `>800L = 0`）。
- **数据兼容性**：100% 向后兼容本地 SQLite（Schema v5）、既有四套同步通道远端文库（含单代/多代 E2EE 密文与无检查点目录）及 `v0.2.1`～`v0.6.0` 明文 `.curebak` 备份包，直接覆盖安装即可平滑升级。

## [0.6.0] - 2026-12-28

### 跨端统一无损学术 Yjs 编解码、同步服务端安全加固与大文库增量加速
- **五端统一无损学术 Yjs 编解码引擎（`@cure/core/yjsAcademicCodec.ts`、`apps/desktop`、`apps/mobile`、`packages/cli`）**：将经过双向验证的 ProseMirror `XmlFragment('content')` 编解码器上提至 `@cure/core`（依赖注入 `Y` 实例以保持桌面首屏零额外同步脚本），统一接管桌面主进程 `yjsReconcile.ts`、Android 端 `mobileYjsCodec.ts`、局域网扫码桥接 `mobileBridgeStore.ts`、本地 AI 桥接 `localBridge.ts` 以及无头命令行 `@cure/cli`。彻底消除后台拉取远端 `yjs_update`、局域网编辑或命令行改写时将独立图片、行内/块级数学公式、表格、提示块与 `![[卡片#小节]]` 嵌入块压平或静默清空的隐患。
- **自托管同步服务端日志脱敏、防爆破限流与在线改密（`apps/sync-server`）**：新增 Pino 请求日志脱敏器（将 `/v1/ws?token=...` 与附件查询参数自动替换为 `token=[REDACTED]`，防止访问令牌写入容器标准输出日志）；新增 `CURE_TRUST_PROXY` 反向代理配置与鉴权接口（`/v1/auth/login`、`/v1/auth/register`、`/v1/auth/password`）路由级每分钟 8 次防暴力破解限流，自动清理过期或已吊销超过 24 小时的 `refresh_tokens`；新增 `POST /v1/auth/password` 在线修改密码接口（核验原密码后更新 `scrypt` 哈希、吊销全部旧刷新令牌族并以 `4001` 断开其他已登录设备实时连接，同时在桌面同步设置提供「修改密码」表单）；进程收到 `SIGINT` / `SIGTERM` 时自动执行 `PRAGMA wal_checkpoint(TRUNCATE)` 落盘并安全关闭 SQLite，`Dockerfile` 运行阶段统一改为基于锁文件的 `npm ci --omit=dev` 确定性安装。
- **`field_clocks` 按主键分批精准检索、`yjs_snapshots` 自动压缩、多代际密钥环与 1-GET 检查点快进**：将桌面端 `applyRemoteOpsInDb` 中原本每次拉取全表扫描 `field_clocks` 的逻辑收敛为按 `(entity_type, entity_id)` 复合主键前缀分批 B-Tree 检索（万卡规模下单条实时唤醒仅扫描约 10 行而非数十万行）；启用 Schema v5 `yjs_snapshots` 自动合并机制，单卡增量更新超过 64 条时自动经 `Y.mergeUpdates` 压实为快照并清理旧增量；`e2ee.ts` 与 WebDAV / S3 客户端新增多代际密钥环（`VaultKeyring`）支持，轮换端到端加密口令后仍可无缝解密历史批次与历史 HMAC 附件；新增非破坏性远端检查点汇总（`cure-vault-v1/checkpoints/latest.json`），新设备接入长周期大文库时可通过 1 次 `GET` 快进历史批次。
- **安全无引用附件垃圾回收（`orphanBlobGc.ts`、`cure gc`）与局域网桥接对齐**：新增默认只读预览（`dryRun: true`）的本地 CAS 孤立附件清理器，交叉扫描活跃文献、卡片、批注、待发队列 `sync_outbox`、`staged_remote_fields` 及流式分块扫描 `<vaultDir>/history/*.jsonl` 全部 50 版本历史后再识别可释放附件（桌面「设置 -> 本地文库与数据存储」与命令行 `cure gc [--apply]` 同步提供）；局域网扫码桥接 `/api/mobile/snapshot` 补齐 `annotations` 与 `sources.{contentMd, contentHtml}`（完整透传 `.bib` 题录元数据与剪藏正文），并在局域网改卡时同步记录桌面 50 版本卡片历史与读取 `yjs_snapshots`。

### 全局知识图谱（`Ctrl+5`）、白板重命名/删除与撤销保护、矢量 `.svg`/`.png` 与离屏原生 `.pdf`/`.bib` 导出
- **交互式全局与两跳局部知识图谱（`packages/core/knowledge-graph.ts`、`components/graph/GraphView.tsx`）**：新增第五种核心工作区视图「图谱」（快捷键 `Ctrl/Cmd + 5`），基于 60fps Canvas2D 确定性布局实时绘制跨白板知识网络，完整融合 `[[双链]]`、`![[实时嵌入]]`、子白板嵌套、`[@citekey]` 文献溯源与 `#父标签/子标签` 五类关系边；支持切换「全库图谱」与当前焦点「两跳邻域图谱」，提供「卡片 / 文献 / 标签 / 孤立卡」过滤芯片、悬停邻域聚光灯、单击直跳以及在分屏模式下直接将图谱节点拖入白板落笺。
- **白板重命名/删除闭环、全操作撤销保护与键盘空间导航**：顶栏白板标签与侧栏白板列表新增双击原位重命名及右键菜单删除（含子白板引用提醒与 `undoStack` 一键撤销）；为删除分组（`removeFolios`）、删除与编辑连线（`removeThread` / `updateThread`）补齐完整撤销栈事务，为卡片库彻底删除卡片（`deleteLeafCompletely`）新增二次确认与可撤销恢复提示，并在卡片详情抽屉新增「嵌入引用」（`incomingTransclusions`）反链列表；白板画布补齐 `Ctrl/Cmd + A` 全选、方向键 / `Shift + 方向键`（`1px` / `20px`）精准微调、`Alt + 方向键` 空间近邻焦点跳转与 `Enter` 直接进入正文编辑或下钻子白板。
- **纯矢量白板 `.svg` / `2x .png` 海报导出、BibTeX `.bib` 题录导出与离屏原生 `.pdf` 打印修复**：白板工具栏新增一键导出当前画布为纯矢量 `.svg`、`2x` 高清 `.png` 或 `.canvas`（完整保留分组框、卡片排版、带弯折控制点与语义关系标签的曲线箭头及手写墨迹）；书摘库与连续笔记导出菜单新增导出全库或当前文稿引用子集的标准 `.bib` 题录文件（与 `parseBibTeX` 1:1 往返兼容）；修复原「打印 / 导出 PDF」直接截取主窗口导致误印设置弹窗遮罩的问题——现统一将含原生 W3C `<math>` MathML 矢量公式、页边旁注与汇总参考文献的印刷级 HTML 送入禁用脚本（`javascript: false` + `default-src 'none'` CSP）的隐藏离屏窗口生成原生可检索 `.pdf`。

### 本地 AI 助手流式响应、静态前缀缓存与文献页码溯源
- **修复 AI / 本地桥接写入分脑并冻结静态系统提示词前缀（`localBridge.ts`、`aiRunner.ts`）**：修复 `localBridge.ts` 新建与更新卡片时清空或遗漏 `yjs_updates` 导致的跨端覆盖回退问题（统一追加因果学术 Yjs 增量并写入 `sync_outbox`）；将 `aiRunner.ts` 的 `system` 提示词冻结为 100% 字节稳定的静态前缀（动态当前白板上下文移至用户消息尾部），充分命中各家模型服务端的 KV Prefix Cache。
- **文献全文工具调用、SSE 流式输出、实时中断与可点击引文芯片（`AssistantDrawer.tsx`）**：为内置工具集与本地 MCP 桥接新增 `search_sources`（检索 `source_fts` 全文与 `@citekey` 题录）和 `get_source_annotations`（读取文献高亮与页码批注），使 AI 回答可直接引用真实文献页码；前端抽屉升级支持 UTF-8 多分块 SSE 逐字流式渲染、流式途中随时生效的 `AbortController`「停止」按钮、面向低延迟任务的关闭深度思考（`disableThinking`）开关、「测试连接」延迟自检、真实解析的本机 CLI MCP 入口路径，以及将回复中的 `[[卡片#小节]]` 与 `[@citekey, p. N]` 安全渲染为可一键跳转卡片或 PDF 页码的交互芯片。

### Android 端引文无损、短卡翻转与输入法修复、触控语音播放器与安全缓存管理
- **手机端文献与 `[@citekey]` 完整对齐及离线全文阅读（`apps/mobile`）**：统一移动端 `MobileSource` 与 `@cure/core` `Source` 数据结构（完整保留 `contentHtml` 中的 `.bib` 元数据与 `contentMd` 剪藏/文档全文），在移动端 `DocumentReaderSheet` 支持无网直接阅读完整剪藏与题录摘要；修复移动端编辑器保存含下划线或页码的 `[@citekey, p. N]` 时被转义为 `\[...\]` 的问题，补齐软键盘上方 `@` / `[@` / 多篇合引补全芯片、正文引用点击跳页以及「导出长文」自动编译 `GB/T 7714` / `APA 7` `参考文献`。
- **短卡背面翻转自适应、按会话历史检查点与中文拼音输入法防抖**：修复单行短卡片翻转至背面时高度被锁定在约 `64px` 导致操作控件被裁切的问题（翻转后自适应展开至完整操作高度）；将编辑器 `900ms` 自动落盘与历史版本记录解耦（改为打开基线、每 `60s` 与关闭/退后台时建立版本检查点，不再 1 分钟刷满 30 条历史，并在编辑途中收到远端并发更新时自动留存 `'sync-conflict'` 保护）；在 `RichMobileEditor` 与行内补全中增加 `!editor.view.composing` 拼音组合态守卫，消除中文输入法选词过程中的重排卡顿。
- **自定义触控语音速记播放器、跨模式安全缓存清理、手机子白板管理与全库检索**：为离线语音速记持久化精确录音时长并替换为 `MobileAudioPlayer`（`>= 44px` 触控热区、兼容 WebM 无时长头的拖动进度条与 `1x / 1.5x / 2x` 倍速切换）；在自建同步服、WebDAV 与 S3 面板统一接入「离线附件存储管理」（按类别统计体积并提供安全清理，严格锁定任何尚未完成远端上传的本地附件）；补齐手机端「新建子白板」、「移至其他白板」、白板重命名/删除及底部横幅一键「撤销」，将手机全局检索扩展至卡片、文献与批注三类语料（支持 `<mark>` 高亮与分类筛选），并在空间全景视图补齐连线弯折控制点与语义关系标签渲染（签名 `Cure-Android-0.6.0.apk` 体积 **`4.96 MB`**，首屏入口脚本 `72.49 kB`）。
- **数据兼容性**：100% 向后兼容本地 SQLite（Schema v5）、既有四套同步通道远端文库（含旧代际 E2EE 密文与无检查点目录）及 `v0.2.1`～`v0.5.0` `.curebak` 备份包，直接覆盖安装即可平滑升级。

## [0.5.0] - 2026-12-28

### 实时协同心跳、全模式自动同步、`.curebak` 历史完整归档、Markdown 文件夹导入与 `@cure/cli` 修复
- **共享弹性 WebSocket 实时唤醒引擎与全模式后台自动同步（`@cure/sync-protocol`、`apps/desktop`、`apps/mobile`）**：在 `@cure/sync-protocol` 新增跨端共享的 `VaultStreamClient`（`streamClient.ts`），统一接管 `/v1/ws` 与 `/v1/vaults/:id/stream` 长连接——内置 `25s` `{ type: 'ping' }` 双向心跳保活与 `15s` 静默断连自动换接、遇到 `4001` 访问令牌过期时即时触发 `onAuthRefresh()` 换票重连（并对已吊销设备做防死循环计数保护，自动回退至 `1s -> 30s` 抖动指数退避）、移动端退后台 `pause()` / 回前台 `resume()` 挂起恢复以及系统恢复联网 `onOnline()` 即时重连；修复桌面端 `App.tsx` 与 `PdfReader.tsx` 仅检测自建同步服会话导致 WebDAV 与 S3 对象存储在本地编辑后不会自动推送的缺陷（统一改由 `syncController.hasActiveTarget()` 判定），并补齐窗口 `online` / `focus` 事件触发及低频自适应空闲拉取（S3 `90s` / WebDAV `120s`，窗口隐藏或断网时自动暂停）。
- **`.curebak` 整库备份补齐单卡 50 版本历史与冲突快照（`apps/desktop/src/main/vaultBackup.ts`、`vaultBackupHistory.ts`）**：修复 `.curebak` 导出与恢复此前遗漏 `<vaultDir>/history/*.jsonl` 本地历史目录的问题。在不递增 `formatVersion: 1` 的向后兼容前提下，为 `CureBackupManifest` 新增可选 `histories` 清单字段，导出前先将卡片修订历史与 `sync-conflict` 冲突快照复制至隔离暂存区并以 `64 KiB` 流式分块计算 SHA-256 摘要打包入 `vault/history/`；解压恢复时严格校验清单双向一一对应、Windows 保留设备名拦截（如 `CON.jsonl`）与 NTFS/APFS 大小写不敏感重名防护，并将 `history/` 纳入 `.pre-restore` 原子替换与异常自动回滚范围，同时 100% 兼容恢复 `v0.2.1`～`v0.4.0` 无 `histories` 字段的旧版归档包。
- **流式嵌套 Markdown 知识库文件夹导入器（`apps/desktop/src/main/vaultFolderImporter.ts`）**：设置面板「本地文库与数据存储」及命令行新增导入嵌套 Markdown 文件夹能力，无需依赖外部插件即可递归扫描 `.md` / `.markdown` 笔记与本地图片、PDF、音视频附件——支持将多级子目录保留为白板分组（`Folio`）或嵌套「子白板」入口卡，解析 YAML 前置元数据中的 `title`、`tags`（保留 `#父标签/子标签` 层级）与 `aliases` 别名，以 `64 KiB` 流式分块将附件去重写入本地 `blobs/<sha256>` 内容寻址库并把 `![[配图.png]]` 与相对路径链接重写为 `cure-blob://vault/<sha256>`（PDF 附件自动建立 `sources` 文献源与 `source_fts` 检索索引），自动将笔记间的 `[[双链]]`（含别名匹配）转化为白板蓝色参考连线，同步写入因果 `yjs_updates`、`search_fts`、`field_clocks` 与 `sync_outbox` 并按拓扑无重叠排布坐标。
- **无头 `@cure/cli` 与 MCP 协同防覆写修复及离线维护命令集（`packages/cli`）**：修复桌面端未启动时通过 `@cure/cli` 或 MCP 离线调用 `createLeaf` / `updateLeaf` 仅改写 SQLite `content_md` 而未追加 `yjs_updates`，导致桌面端重新打开后被旧 Yjs 文档覆写回退的问题（现统一基于既有快照与更新流追加因果 Yjs 增量并同步写入 `sync_outbox` `yjs_update`）；修复 `mapSqliteRowToLeaf` 将 `asset` 子白板入口卡降级为普通 `note` 的类型映射缺陷，并改为动态读取包版本号；新增 `cure backup <out.curebak>`、`cure verify <file.curebak>`、`cure export <deskIdOrTitle> --format md|html|docx|canvas|zip` 与 `cure import <folder>` 四条纯离线知识库运维命令。

### Android 端学术内容双向无损、本地历史恢复、PDF 双指缩放与原生分享
- **移动端学术块 Yjs 双向无损编解码与行内触控补全（`apps/mobile`）**：升级 `mobileYjsCodec.ts`、`markdownCodec.ts`、`RichMobileEditor.tsx` 与 `MarkdownBody.tsx`，补齐与桌面端 ProseMirror `XmlFragment('content')` 1:1 对齐的双向序列化与解析器（完整保留带列对齐属性的 `table`、携带 `cure-blob://vault/<sha256>` 的行内与独立 `image`、`inlineMath` / `blockMath` 公式、五类 `callout` 提示块及 `transclusion` 嵌入节点），彻底消除手机端编辑桌面学术卡片时静默丢失图片、表格或公式的隐患；在卡片编辑页与撕纸速记面板新增贴合软键盘上方的 `[[` / `![[`（支持卡片标题与 `#小节`）及 `#父标签/子标签` 触控补全芯片条。
- **手机端单卡 30 版本历史恢复与同步冲突保护（`offlineVaultCache.ts`、`syncMaterializer.ts`、`MobileHistorySheet.tsx`）**：移动端 IndexedDB 平滑升级至 `v3` 新增 `STORE_REVISIONS` 仓库（按单卡保留最近 30 个连续哈希去重快照），日常保存记录 `'edit'` 版本，远端同步操作覆盖本地相异正文前自动留存 `'sync-conflict'` 快照；卡片背面新增「历史版本」入口抽屉（接入 Android 实体返回键栈），支持基于 `@cure/core` `diffRevisionLines` 查看行级 `+` / `-` 差异并一键无损恢复（恢复前自动留存 `'restore-backup'`）。
- **同步 PDF 批注与框选图表落地、双指无级缩放及快速跳页滑块（`MobilePdfViewer.tsx`、`MobilePdfAnnotationsDrawer.tsx`）**：修复移动端同步物化器此前忽略 `annotation` 实体并遗留 `stagedFields` 内存项的问题，将批注内嵌 `cure-blob://` 图表框选 PNG 纳入离线附件自动拉取范围；手机 PDF 阅读器在严守 3 页画布 LRU 内存上限的前提下，新增基于 CSS 合成层 `transform: scale()` 的 60fps 双指捏合缩放与松手 `160ms` 防抖高清重栅格化（`DPR <= 3`）、长文献页码拖动滑块、页面高亮矩形叠层以及「批注 N」抽屉（离线预览桌面端框选的论文图表、一键跳页与「摘录到白板」）。
- **Android 原生系统向外分享、后台草稿即时落盘与安装包瘦身**：修复外部应用分享文件至 Cure 时 `caption` 附言未透传问题；在 `CureIntentBridgePlugin.java` 新增基于 `FileProvider` 的 `sharePayload` 原生系统分享通道，支持从卡片背面一键分享纯文本/Markdown 或离线渲染暖宣纸朱印排版的「宣纸长图」PNG，以及从卷宗页「导出长文」（自动展开嵌入卡片）；接入 `appStateChange` 监听在切入后台瞬间刷写 `900ms` 防抖编辑器草稿并在回前台时触发节流自动同步；剔除打包产物中冗余的旧版 `.ttf` / `.woff` KaTeX 回退字体（完整保留全部 19 个 `.woff2` 现代字体），使正式签名 `Cure-Android-0.5.0.apk` 体积由 `5.51 MB` 进一步缩小至 **`4.95 MB`**（净减 `589.5 kB`，首屏入口脚本仅 `68.82 kB`）。

### 跨白板实时嵌入（`![[卡片#小节]]`）、BibTeX/RIS 参考文献、原生 Word 表格与全文文献检索
- **跨白板卡片与小节实时嵌入及防环展开（`@cure/core/transclusion.ts`、`apps/desktop`、`apps/mobile`）**：新增 `![[卡片标题]]` 与 `![[卡片标题#小节]]` 实时嵌入语法、`![[` 行内自动补全与 `/嵌入卡片` 斜杠命令。编辑器内以带左侧细线标识的只读实时预览块渲染源卡片或指定小节（跨白板或未入板卡片按需自动加载，内置分支作用域 `maxDepth = 3` 循环引用拦截，支持一键跳回源卡片编辑），导出 `.md`、`.html`、`.zip` 与 `.docx` 长文时自动递归展开为正文内容。
- **零依赖 BibTeX / RIS 题录导入、`@citekey` 行内引用与自动编译 `参考文献`（`@cure/core/bibParser.ts`、`bibliography.ts`）**：书摘库新增一键导入 `.bib` 与 `.ris` 学术题录文件（自动解码 LaTeX 转义重音符号并与既有 PDF 文献源智能匹配合并元数据，无需修改 SQLite Schema v5）；编辑器输入 `@` 或 `[@`（完整兼容无空格中文语境与 `[@key1; @key2, p. 42]` 多篇合引）即可模糊检索作者、年份、标题并插入引用芯片（支持 `Ctrl/Cmd + 点击` 直跳文献页码）；连续笔记视图底部及全部离线导出格式自动按正文出现顺序汇总去重生成「参考文献」章节，支持一键切换 `GB/T 7714-2015` 与 `APA 7` 两种学术著录格式。
- **原生 Word OOXML `<w:tbl>` 表格导出与白板语义连线快连**：升级主进程 `manuscriptExport.ts` 与渲染层后备导出器 `manuscriptClientDocx.ts`，将 Markdown GFM 表格编译为带网格列宽、表头底纹（`#F1EFEA`）、细边框、列对齐与单元格内粗斜体/代码/公式排版的原生 Word `<w:tbl>` 表格，并为参考文献生成悬挂缩进段落；白板卡片四边新增悬停快连端口（直接拖出顺序线、按住 `Alt` 拖出参考线，无需切换顶部工具模式）、双击连线原位编辑语义关系标签（内置「支持 / 反例 / 因果 / 推导 / 对比」快捷芯片与实虚线切换）、中点拖拽弯折手柄与分组拖拽对齐吸附线。
- **全语料 `source_fts` 文献检索、`Ctrl+K` 高亮筛选、日记原子抽卡与桌面冷启动瘦身**：补齐主进程 `sourceFtsIndexer.ts` 与阅读器后台分批页面文本索引，使 `Ctrl+K` 全局检索完整覆盖全部数字 PDF 内嵌正文页、扫描版 OCR 页、导入的 `.docx`/`.pptx`/`.xlsx`/`.epub`/网页剪藏正文及全部批注摘录，支持安全的 `<mark>` 命中词高亮与 `#父/子`、`is:pdf`、`is:unplaced` 组合筛选并一键跳至命中 PDF 页码；日记视图新增「提取为白板卡片」，可将选中文本或指定小节原子拆分为当前白板新卡片并在原日记实时 Yjs 文档中无损替换为 `[[新卡片标题]]`；桌面端将 `syncClient` 移出冷启动同步包改为首帧绘制后异步加载并同步剥离冗余 `.ttf`/`.woff` 旧字体，首屏入口 JS 由 `819.11 kB` 降至 **`749.28 kB`**（净减 `69.82 kB`），构建资源净减 `816.78 kB`；全仓 `308` 个生产源码文件继续保持 `>800L = 0`（最大单文件 `770` 行）。
- **数据兼容性**：100% 向后兼容本地 SQLite（Schema v5）、四套同步通道远端文库格式与 `v0.2.1`～`v0.4.0` `.curebak` 备份包，从任意历史版本直接覆盖升级即可，无需任何手动迁移。

## [0.4.0] - 2026-12-28

### 四模用户自配置同步、对象存储直连与大附件零拷贝流式传输
- **零服务端 S3 对象存储直连同步（`@cure/sync-protocol`、`apps/desktop`、`apps/mobile`）**：新增 `S3VaultClient`、`S3SyncEngine`、零依赖 WebCrypto AWS SigV4 签名器（`buildSignedS3HttpRequest`）与连通性诊断（`diagnoseS3Endpoint`），无需部署任何服务器即可直连 Cloudflare R2（免费额度友好，自动兼容省略 `<Owner>` 节点的 XML 响应）、自建局域网 NAS MinIO、阿里云 OSS、Backblaze B2 或 AWS S3。采用与 WebDAV 一致的追加式不可变批次布局（`<prefix>/cure-vault-v1/`）与 `If-None-Match: *` 清单原子初始化；增量拉取直接利用 S3 `ListObjectsV2` `delimiter=/` 与 `start-after=<lastSeenKey>` 在服务端跳过全部历史已读批次（`O(unseen)`）；完整支持可选零知识 AES-256-GCM 端到端加密（操作日志与 HMAC 盲化文件名附件）、`x-amz-meta-sha256` 校验、严格下载 SHA-256 摘要核验（缺失或篡改如实置为 `warning` 告警态）、`.curebak` 备份恢复后同设备未读批次补拉，以及 `cure-sync://v1/` `kind: 's3'` 跨端扫码配对（常规导出默认剥离 `secretAccessKey` 与加密口令）。
- **坚果云与 Nextcloud WebDAV 专项加固及跨端加密附件兼容修复**：每次推送增量批次时同步更新轻量设备头部索引 `cure-vault-v1/heads/<sanitizedDeviceId>.json`（内置字节长度步进签名，即使精简 WebDAV 服务端未返回 `<getetag>` 或 `<getlastmodified>` 也能通过 `<getcontentlength>` 一步识别变更），使多设备文库在空闲轮询时仅需 `1` 次 `PROPFIND heads/`（`0` 次 `GET`）即可跳过全部 `ops/<deviceId>/` 扫描，同时对 `v0.3.0` 无 `heads/` 目录的旧文库自动平滑回退；针对 `*.jianguoyun.com` 自动收敛至单并发（`concurrency = 1`）并内置 `HTTP 429` / `503`（`BlockedTemporarily`）`Retry-After` 与抖动指数退避；对 WebDAV XML 解码路径统一执行 Unicode `.normalize('NFC')` 归一化以消除 macOS NFD 中文与重音路径失配；修复桌面端与手机端在开启 WebDAV 端到端加密时附件文件名约定不一致导致的跨端 `404` 问题（统一默认启用 HMAC 盲化文件名 `opaqueE2eeBlobIds: true`，并在下载或探测 `404` 时自动透明回读 `v0.3.0` 明文哈希路径旧附件）。
- **桌面端 SSRF 安全 S3 代理与大体积附件 `Uint8Array` 零 Base64 拷贝 IPC**：新增 `s3Proxy.ts` 复用局域网放行与云元数据 / DNS 重绑定拦截边界；升级主进程与渲染进程间附件读写（`readBlobBytes` / `writeBlobBytes`）及 WebDAV / S3 网络传输通道为原生 `Uint8Array` 结构化克隆直传（写入前在主进程完成 SHA-256 核验与 `.tmp` 原子重命名），消除 50 MB 级学术 PDF 同步时的多轮 Base64 字符串编解码内存膨胀。

### Android 原生系统分享接收文献/图片、离线语音速记与冷启动瘦身
- **系统级分享菜单直收 PDF 文献与图片（`apps/mobile/android`）**：扩展原生 Android Intent 过滤器支持 `ACTION_SEND` 与 `ACTION_SEND_MULTIPLE`（`text/plain`、`application/pdf`、`image/*`），从微信、浏览器、邮件或文件管理器分享 PDF 论文与图片到 Cure 时，原生层流式读取 `content://` 内容流落入本机离线 CAS 仓库并自动创建对应文献源或图片卡片，断网状态下立即可读。
- **离线语音速记卡片与全模式统一离线附件补传队列**：新增基于原生 `MediaRecorder` 的离线语音速记入口，录音自动计算 SHA-256 摘要存入本地 IndexedDB 附件库并生成内嵌音频播放卡片；打通局域网直连、自建同步服、WebDAV 与 S3 对象存储四套同步通道的离线优先附件待传队列（`pendingUploadBlobs`），断网分享导入的 PDF、图片与录音在重连后自动后台补传并校验摘要，桌面端同步后即可直接在阅读器打开手机导入的 PDF。
- **手机端核心体验对齐与首屏按需懒加载瘦身**：补齐手机端子白板点击下钻与顶部面包屑逐级返回、分组折叠显示、`#父标签/子标签` 层级筛选、卡片详情未链接「潜在提及」一键关联双链、双栏学术 PDF 选区智能拼接、GFM 表格自适应横向滚动排版、五类提示块与按需加载的离线 KaTeX 数学公式渲染；将 12 个次级抽屉与重型阅读器、编辑器、同步中心拆分为 `React.lazy()` 异步分块并在首帧绘制后 `750 ms` 空闲预热，使手机端首屏入口 JS 分块由 `1,305.41 kB` 降至 `191.22 kB`（gzip `60.35 kB`，缩减 `85.4%`）。

### 学术文献框选图表截屏、无损学术块编辑器与行内双链/标签补全
- **PDF 阅读器 `2x DPR` 高清图表/公式区域截屏与双向闪烁定位（`apps/desktop`）**：在阅读器「框选」模式下圈选论文图表、架构图或复杂多行公式时，直接从当前 `2x DPR` 渲染画布裁剪高清 PNG 位图并以 SHA-256 内容寻址存入本地附件库（`pdfAreaSnip.ts`），同时自动提取选区矩形内交集的缓存离线 OCR 字词拼合为检索题注，在右侧批注栏显示高清缩略图、一键送入白板生成图文卡片，并支持跨端同步内嵌 `cure-blob://` 截图以及从白板卡片一键跳回原 PDF 页码并对目标框选矩形执行高亮闪烁提示。
- **无损学术块编辑器（GFM 表格、离线 KaTeX 公式、内嵌图片与五类提示块双向往返）**：重构 `apps/desktop/src/renderer/src/editor/` 编解码与 ProseMirror 节点扩展（`markdownCodec.ts`、`tableExtension.ts`、`mathExtensions.tsx`、`academicExtensions.tsx`），彻底解决双击编辑含表格、公式或内嵌图片卡片时被压平或丢失标签的问题——支持保留列对齐属性的原生 GFM 表格可视化编辑（`Tab` / `Shift+Tab` 跳格与表尾自动续行、`Mod+Enter` 跳出表格）、按需动态懒加载的离线 KaTeX 行内 `$...$` 与块级 `$$...$$` 公式点击编辑（零公式卡片零额外脚本开销，自动屏蔽代码围栏与货币符号误判）、保留原始 `cure-blob://` 地址的内嵌图片渲染，以及五类语义提示块（`> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]`，对应直白中文「说明 / 提示 / 重点 / 注意 / 风险」可点击切换徽章，采用通过 WCAG AA 校验的前景语义色标）。
- **斜杠菜单学术块与 `[[` / `#` 零摩擦行内自动补全**：`/` 斜杠命令新增「公式」「表格」与「提示块」；输入 `[[` 时实时模糊检索文库卡片标题及卡片内 H1–H3 `#小节` 标题（支持上下键、`Enter` / `Tab` 补全为 `[[标题]]` 或 `[[标题#小节]]` 并自动吞并闭合括号），输入 `#` 时实时检索补全 `#父标签/子标签` 层级树且不干扰行首 Markdown 标题井号。

### 空间画布剪贴板、双链悬停预览、双向脑图拖拽与全仓零超限文件（`>800L = 0`）
- **白板跨板剪贴板、系统截图直贴、Alt 拖拽同源引用与多选拓扑重排**：白板画布新增 `Ctrl/Cmd + C / V / D` 卡片与连线复制粘贴（支持跨白板粘贴并保持组内相对坐标与内部连线）、直接 `Ctrl/Cmd + V` 将系统剪贴板中的截图或文本在当前鼠标画布坐标处落盘为本地图片卡或文本卡、按住 `Alt` 拖拽卡片一键创建指向同一底层 `Leaf` 的同源跨位引用，以及选中 3 张及以上卡片时的「水平等距分布」「垂直等距分布」与按红色顺序线拓扑自动网格对齐排布。
- **`[[卡片#小节]]` 精准定位、意图触发式双链悬停预览与脑图拖拽改父节点**：点击正文或静态卡片中的 `[[卡片#小节|别名]]` 双链可直接打开目标卡片并滚动定位至对应小节标题；鼠标悬停双链 `280 ms`（或按住 `Alt` 即时悬停）弹出无遮挡摘要预览浮卡；「脑图」视图升级支持直接拖拽节点挂载至新父节点（自动重绑底层白板顺序连线或分组归属并拦截环路）、`Delete` / `Backspace` 快捷键移除以及点击节点原位唤起右侧正文抽屉实时协同编辑。
- **全仓历史大文件清零（`270` 个生产源码文件 `>800L = 0`）**：将 `vaultStore.ts`（`2,208 -> 268` 行）、`docParser.ts`（`1,596 -> 315` 行）、`main/index.ts`（`1,521 -> 699` 行）、`DeskCanvas.tsx`、`App.tsx` 与 `sandbox.ts` 全部按内聚领域拆分为 `<= 800` 行的独立模块（全仓最大单文件降至 `792` 行），补齐 S3 SigV4 实机协议栈、无损编辑器 Yjs 往返、PDF 区域截屏、空间拓扑与手机端 `v0.4.0` 对齐等全套自动化回归测试。
- **数据兼容性**：100% 向后兼容本地 SQLite（Schema v5）、`apps/sync-server` 同步协议、既有 `v0.3.0` WebDAV 远端文库（含旧版加密附件回读）与 `.curebak` 备份包，从 `0.1.x`～`0.3.0` 直接覆盖升级即可，无需任何手动迁移。

## [0.3.0] - 2026-12-28

### 用户自配置多模式同步体系与 WebDAV 增量引擎
- **不可变追加式 WebDAV 增量同步引擎（`@cure/sync-protocol`）**：新增 `WebDavVaultClient` 与 `WebDavSyncEngine`，拒绝直接覆盖单文件 `.db` 的易冲突方案，统一在远端 `<url>/cure-vault-v1/` 目录写入 `manifest.json`、按设备隔离的 AIMD 自适应批次操作日志 `ops/<sanitizedDeviceId>/<timestampMs>-<clientBatchId>.json` 以及内容寻址附件 `blobs/<sha256>`。内置跨厂商无依赖 `PROPFIND` XML 解析器（兼容坚果云、Nextcloud、群晖 NAS 与 Alist 的 `d:` / `D:` / `lp1:` / 默认命名空间及反向代理子路径）与自动递归 `MKCOL` 目录初始化；支持可选零知识 AES-256-GCM 端到端加密（口令缺失或错误时中止拉取且绝不越过未解密游标）、从 `.curebak` 旧备份恢复后同设备未读远端批次自动补拉自愈、`-300s` 时钟回拨与冷重启单调批次保护，以及严格的附件下载 SHA-256 摘要校验（任意引用附件缺失或摘要不符均如实置于 `warning` 告警态，绝不虚报 `synced`）。
- **桌面端 SSRF 防护 WebDAV 代理与跨目标严格隔离（`apps/desktop`）**：新增主进程 `webdavProxy.ts` 原生 HTTP/HTTPS 代理，放行家庭与办公室常见的私有局域网 NAS（`192.168.x.x`、`10.x.x.x`、`172.16-31.x.x`）及 Tailscale（`100.64.0.0/10`）网段，同时严格阻断非 HTTP 协议、云主机实例元数据地址（含 IPv4 映射 IPv6 绕过）、DNS 重绑定与内部本地桥接端口，并在跨域或降级重定向时自动剥离 `Authorization` 凭据。桌面与手机端同步控制器均升级单调会话代次锁（`sessionGen`）与 `cancel()` 异步收尾栅栏，按规范化 `(origin, remotePath, username)` 或 `(serverOrigin, vaultId, userId)` 隔离同步游标与队列。
- **一键连通性诊断、Docker 部署配置生成与 `cure-sync://v1/` 跨端配对码**：桌面端与手机端同步中心均重构为「自建同步服 / WebDAV / 局域网直连」多模式面板，`apps/sync-server` `/health` 接口补充版本、注册开放状态、单附件上限与 `/v1/ws` 实时通道信息；点击「测试连接」可直观返回延迟、WebDAV 读写校验与应用专用密码排查提示；内置一键生成自托管 `docker-compose.yml` 与 `cure-sync://v1/<base64url>` 配对码 / 二维码（常规导出默认剥离所有令牌与口令，仅本机扫码配对显式携带凭证，手机端粘贴或扫码一步完成配置）。

### Android 原生客户端（`.apk`）与离线 PDF 精读
- **可安装签名 Android 原生应用与零跨域网络桥接（`apps/mobile/android`）**：基于 Capacitor 7 构建正式签名 Android 安装包（`io.github.nunupull.cure`），内置自定义 `CureNativeHttpPlugin`（OkHttp3 后台线程执行器，完整支持局域网 HTTP 桌面桥接、自建同步服、WebDAV `PROPFIND`/`MKCOL` 方法及对象存储 `307/308` 预签名重定向凭据剥离，彻底绕开浏览器跨域与混合内容拦截）；配备宣纸与朱印自适应桌面图标、深浅色系统状态栏与安全区留白适配，以及 11 层确定性实体返回键逐级收起栈（优先关闭灯箱、阅读抽屉、编辑器或全景层，避免误滑直接退出应用）。
- **Android 系统分享接收、桌面长按快捷方式与深度链接**：注册 `android.intent.action.SEND`（`text/plain`）系统分享面板入口，从任意浏览器或阅读器分享文本与链接到 Cure 直接唤起预填好的撕纸速记面板；支持桌面图标长按快捷入口（`新建纸卡`、`今日日记`）与 `cure-sync://` 配对链接直达导入（冷启动与热唤醒单次消费防重复）。
- **手机端 100% 离线原生 PDF 阅读器与页码溯源摘录**：新增 `MobilePdfViewer.tsx`（惰性加载 `pdfjs-dist` Web Worker）与 IndexedDB v2 SHA-256 校验附件仓库（`offlineVaultCache.ts`），无需连接桌面端局域网桥接即可在离线状态下清晰翻阅缓存 PDF；严格执行 `current - 1 / current / current + 1` 3 页画布 LRU 窗口、`devicePixelRatio <= 2` 上限与滑出窗口画布像素缓冲显式归零，保障数百页学术文献长时阅读不爆内存，并支持页面划词一键「摘录到白板」或「抽为旁注」（自动锚定文献与页码）。

### 空间多白板协同、层级标签看板与潜在提及双链
- **嵌套子白板入口卡片与防环面包屑导航**：支持在任意白板创建或嵌入「子白板」入口卡（兼容既有 SQLite Schema v5，无需改表），实时显示目标白板标题、卡片与分组数量及保持纵横比的微缩空间星图；内置 BFS 有向无环图（DAG）环路检测（允许合法菱形复用，阻断自嵌入与多跳循环嵌套），双击进入子课题并在顶部按需呈现 `上级白板 ▸ 子课题` 面包屑返回条（根白板零额外遮挡）。
- **同源原子卡片多白板复用、未入板筛选与白板分组折叠**：卡片库与卡片详情抽屉新增全量白板位置检索，清晰列出卡片当前「所在白板」并提供一键定位跳转与「放入当前白板」（复用同一底层 `Leaf` ID，一处修改多板实时同步），新增「未入板」与「多白板复用」筛选芯片；白板分组（`Folio`）支持一键折叠为带卡片计数的紧凑标题头，自动隐藏组内卡片与组内自环连线，同时保持一维连续长文投影顺序完整不变。
- **层级标签（`#父标签/子标签`）双视图台账与潜在提及关联**：提取卡片正文与标题中的多级 `#父标签/子标签`（自动过滤 Markdown 标题井号、代码块、URL 锚点与十六进制色值），将「表格」升级为「表格台账」与「分组看板」双视图，支持按卡片角色（正文 / 旁注 / 不入笔记 / 未入板）、层级标签钻取、所在白板或状态分列拖拽与一键切换角色；卡片详情抽屉新增「潜在提及」段落上下文嗅探，支持一键「关联双链」将纯文本提及转为 `[[卡片标题]]` 并同步更新 SQLite 与活跃 Yjs 文档。

### 长文多格式出版导出、单卡历史恢复与学术双栏 PDF 精读
- **离线多格式出版导出与专注写作视图（`apps/desktop`）**：连续笔记视图新增中英文字数、阅读时长统计与「专注写作」开关（`Alt+Z`），并内置纯本地确定性出版导出引擎（`manuscriptExport.ts`）——支持导出标准 Word OOXML `.docx`（蓝色参考线旁注与文献摘录自动生成标准 Word 页脚脚注 `<w:footnoteReference>`，并内嵌本地 `blobs` 图片）、单文件印刷级归档 `.html`（带右侧边注栏与 `@media print` 分页样式）、含重写 `assets/` 本地图片路径的便携 Markdown `.zip` 包以及纯 `.md` 文稿。
- **单卡 50 版本时间机器与冲突无损快照（`leafHistory.ts`）**：在 `<vaultDir>/history/<leafId>.jsonl` 维护零 Schema 侵入的追加式内容寻址卡片历史（原子临时文件 `fsync` 落盘、连续相同哈希去重、单卡保留最近 50 个版本），在日常编辑、远端同步覆盖相异正文（标记 `sync-conflict`）及备份恢复前自动留存快照；卡片详情抽屉内置版本列表、Myers 行级增删对比（`+` / `-`）与一键无损恢复。
- **双栏学术 PDF 智能划词、页边摘录回跳与 `cure-blob://` 分段流加固**：新增 `pdfColumnSelection.ts` 双栏版面识别与跨行拼接算法（保留通栏标题、摘要与图表题注，按左栏自上而下再右栏顺序重组选区，自动修复英文换行软连字符 `algo-\nrithm -> algorithm` 并保留 `SHA-256` 等复合连字符，消除中文换行多余空格）；在已批注 PDF 页右上角与右侧批注栏提供「已摘录 N 张卡片」一键回跳白板卡片入口；抽离主进程 `blobProtocol.ts`（`64 KiB` 可中断 `FileHandle` Web `ReadableStream`、严格 64 位 SHA-256 校验与 `206 Partial Content` 分段流）配合渲染层 `PDFDataRangeTransport`，彻底根除 `cure-blob://` 状态 `0` 报错，并在远端附件尚未下载到本机时给出直白的一键同步拉取卡片。
- **大模块拆薄与自动化测试扩充（`CURE-009`）**：将 `DeskCanvas.tsx`（`2,009 -> 1,642` 行）、`main/index.ts`、`PdfReader.tsx`（`761 -> 468` 行）、`ReadingHub.tsx`（`779 -> 498` 行）、`SyncSettingsModal.tsx`（`783 -> 250` 行）、`LedgerView.tsx`（`674 -> 316` 行）与 `mobileStore.ts`（`519 -> 483` 行）按内聚职责拆分为独立带单测子模块，补齐三设备弱网分区与 `±300s` 时钟偏移混沌同步、WebDAV 代理 SSRF 防护、子白板环路防护、双栏 PDF 划词、`.docx` 脚注结构解压校验与单卡历史等全套对抗回归测试。
- **数据兼容性**：100% 向后兼容本地 SQLite（Schema v5）、`apps/sync-server` 同步协议与 `.curebak` 备份包，从 `0.1.x` / `0.2.x` 直接覆盖升级即可，无需任何手动数据迁移。

## [0.2.1] - 2026-12-24

### 单文件离线备份恢复与数据可靠性加固
- **含附件 SHA-256 清单的单文件备份与原子恢复（`.curebak`）**：新增 `apps/desktop/src/main/vaultBackup.ts` 与设置面板 / 顶部「文件」菜单中的「导出整库备份 (.curebak)」及「从备份恢复文库」入口。导出时经由 SQLite 写工作线程 `VACUUM INTO` 生成完整一致性快照（涵盖全部卡片、多步 Yjs 历史、HLC 字段时钟、排布坐标、分组连线与 OCR 页缓存，自动剥离原机 `device_id` 以防换机后多端设备标识冲突），并以 `64 KiB` 流式分块打包 `vault/blobs/` 原文件与 `manifest.json` SHA-256 清单；恢复时先在隔离目录完成 ZIP 结构、清单与归档条目双向对齐、全量 SHA-256 摘要、`PRAGMA user_version` 降级保护与 `PRAGMA quick_check` 核验，切换时内置 Windows NTFS 瞬态文件锁退避重试与异常自动回滚，并通过 `ydocHub` 代次重绑与失效标签页清理确保界面即时无损刷新。
- **局域网手机桥接附件、`206 Range` 流媒体与文档预览修复**：修复 `mobileBridge` 与 `mobileBridgeExtras` 中 `blobs` 表主键列名（统一对齐 Schema `blob_id`）及扫描版文献 OCR 预览查询表名（对齐 `source_page_ocr` 与 `sources` 正文字段），补齐 `/api/mobile/blobs/:blobId` 的 HTTP `206 Partial Content` 分段流式响应与中断即时释放句柄，补齐手机端摘录卡片的 `sourceId` / `sourcePage` 溯源字段与初始 Yjs 状态写入。
- **SQLite WAL 并发读连接附着加固**：在 `apps/desktop/src/main/db/worker.ts` 打开连接时前置设置 `PRAGMA busy_timeout = 5000` 并由写线程初始化 WAL 共享内存头后再挂载只读线程，消除紧凑快照库重开时双读线程并发触发 `database is locked` 的竞态；`SqlitePool.open()` 失败时自动清理已派生工作线程句柄。

### 超百卡大白板性能优化与架构拆薄
- **超百卡白板缩放拖拽与批量提交加速**：`ThreadLayer` 改为向 `ThreadItem` 传递端点标量坐标与取整命中线宽，避免单卡更新或细微缩放击穿 `React.memo` 引发全量 100+ 条连线重算；`DeskCanvas` 量化缩放状态刷新步长并补齐纯缩放视口裁剪触发（`lastCullZoom`），拖拽期间预筛当前白板候选分组；`SpatialIndex` 新增 `upsertMany()` STR 批量重排，`db/worker.ts` 新增容量 `128` 的 LRU 预编译语句缓存（360 卡批量移动事务 `P50` 耗时由 `15.14 ms` 降至 `3.84 ms`）。
- **核心大模块职责拆分与体积棘轮门禁**：拆分 `vaultRepository.ts`、`syncRepository.ts`、`welcomeSeedRefresh.ts`、`mobileBridgeQueries.ts`、`mobileBridgeStore.ts`、`mobileTransport.ts`、`mobileCardActions.ts` 与 `LocalVaultStorageSection.tsx`（`mobileBridge.ts`、`mobileStore.ts`、`SyncSettingsModal.tsx` 均降至 `800` 行以内，`main/index.ts` 缩减逾 `1,350` 行），在 `scripts/check-release.mjs` 启用 `scripts/complexity-ratchet.json` 单向棘轮门禁，新增 14 项备份故障注入、渲染层恢复重绑、手机桥接、跨页同步与大白板基准回归测试（共 96 项自动化测试）。
- **数据兼容性**：从 `0.1.x` / `0.2.0` 升级时直接沿用现有本地 SQLite（Schema v5）与同步协议，无需手动迁移。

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

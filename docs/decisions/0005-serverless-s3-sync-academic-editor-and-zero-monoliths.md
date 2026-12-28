# 0005. 零服务端 S3 对象存储直连、坚果云 WebDAV 头部索引、无损学术块编辑器与全仓零超限文件

- **日期**：2026-12-28
- **状态**：已采纳

## 背景

在 `v0.3.0` 交付追加式 WebDAV 同步、Android 原生客户端与双栏 PDF 精读之后，围绕日常高频学术研究与跨设备重度自用暴露出四类深水区问题：

1. **WebDAV 网盘频控限制、跨端加密附件命名偏差与零服务端大容量同步需求**：国内常用 WebDAV 网盘（如坚果云，每 30 分钟限制约 600 次请求）在多设备空闲轮询时，若每次均对 `ops/` 及 `D` 台设备子目录发起 `O(1 + D)` 次 `PROPFIND` 会快速耗尽配额并触发 `HTTP 503 BlockedTemporarily`；此外 `v0.3.0` 桌面端与手机端在开启 WebDAV 端到端加密时对 `blobs/` 是否采用 HMAC 盲化文件名默认值不一致，导致跨端拉取加密附件返回 `404`；同时大量研究用户拥有 10 GB 免费额度的 Cloudflare R2、阿里云 OSS 或局域网 NAS MinIO，亟需无需购买云服务器、也不受网盘频控约束的对象存储直连同步，以及消除 50 MB 级 PDF 经 Electron IPC 传输时的多轮 Base64 字符串拷贝开销。
2. **学术论文图表/公式摘录断层与富文本块编辑器有损压平**：阅读理工与社科 PDF 时，除纯文本划词外还需频繁摘录架构图、实验折线图与多行公式；同时旧版卡片块编辑器基于简化 HTML/Markdown 转换，双击编辑包含 GFM 表格、LaTeX 公式（`$...$` / `$$...$$`）、`cure-blob://` 内嵌图片或 `> [!NOTE]` 提示块的卡片时会将其压平为普通段落或丢失自定义协议图片地址。
3. **Android 手机端外部文献接收断层与首屏冷启动脚本膨胀**：手机端日常收到同行发来的 PDF 文献或现场拍摄的白板照片时，需要直接从系统分享菜单（`ACTION_SEND`）流式落入本地离线库并在重连后自动补传至电脑端，同时随手记录灵感需要离线语音速记，但绝不能将 PDF 引擎、公式排版与全套抽屉同步打包进首屏同步入口导致移动端冷启动变慢。
4. **存量大文件复杂度水位清零**：随着多视图与四模式同步演进，`vaultStore.ts`、`docParser.ts`、`main/index.ts`、`DeskCanvas.tsx` 等历史核心模块曾超过 `800` 行，必须在零回归的前提下彻底拆薄并清零 `legacyCeilings`。

## 决策

1. **零依赖 WebCrypto SigV4 对象存储直连、WebDAV `heads/` `O(1)` 索引与零拷贝 `Uint8Array` IPC（`packages/sync-protocol/src/s3*.ts`、`webdavHeadsAndRetry.ts`、`apps/desktop/src/main/s3Proxy.ts`、`ipc/blobClipperIpc.ts`）**：
   - **对象存储直连（`S3VaultClient` / `S3SyncEngine`）**：不引入臃肿的官方 AWS SDK，基于标准 WebCrypto 实现零外部依赖 SigV4 签名与 `ListObjectsV2` XML 解析（兼容 Cloudflare R2 省略 `<Owner>` 节点与分页 `NextContinuationToken`）；利用 `If-None-Match: *` 实现无锁 `manifest.json` 初始化，并利用 `ListObjectsV2` `delimiter=/` 与字典序递增批次键配合 `start-after=<lastSeenKey>` 在服务端直接跳过 100% 历史已读批次，达成 `O(unseen)` 增量拉取；复用 `s3Proxy.ts` 放行局域网 MinIO 同时拦截云主机元数据地址与未替换占位符。
   - **WebDAV `heads/` 轻量头部索引与 `v0.3.0` 加密附件兼容回读**：`pushOps` 写入批次后同步更新 `cure-vault-v1/heads/<sanitizedDeviceId>.json`（附带步进字节长度填充，使未返回 `ETag` 的精简服务端也能通过 `<getcontentlength>` 反映变更），空闲轮询仅需 `1` 次 `PROPFIND heads/`（`0` 次 `GET`），遇到无 `heads/` 的 `v0.3.0` 设备目录自动回退扫描并在每 8 次快速轮询后做周期性全量校验；对 `*.jianguoyun.com` 自动限制单并发并实现 `429`/`503` `Retry-After` 指数退避与 XML 路径 `.normalize('NFC')`；将 `WebDavVaultClient` 的 `opaqueE2eeBlobIds` 默认值统一为 `true`，并在 `hasRemoteBlob` / `downloadBlob` 遇到 `404` 时透明回退读取 `blobs/<plainSha256>`，零迁移兼容 `v0.3.0` 已上传附件。
   - **二进制零 Base64 拷贝 IPC**：Electron `readBlobBytes` / `writeBlobBytes` 及 WebDAV/S3 代理 IPC 统一通过结构化克隆直接传递 `Uint8Array`，主进程核验 SHA-256 后经 `.tmp` 原子重命名落盘。
2. **PDF `2x DPR` 图表框选入库与 ProseMirror/Yjs 无损学术块编解码（`pdfAreaSnip.ts`、`apps/desktop/src/renderer/src/editor/*`）**：
   - 框选模式直接从当前页 `2x DPR` `<canvas>` 裁剪高清 PNG 字节写入本地 SHA-256 CAS 附件库，结合矩形交集内的缓存离线 `ocrWords` 按行序拼合检索题注，以标准 `![第 N 页图表摘录](cure-blob://vault/<sha256>)` 存入批注（无需修改 SQLite Schema v5），并由 `syncClient` 自动扫描内嵌 `cure-blob://` 引用实现跨设备图片同步与回跳矩形闪烁提示。
   - 编辑器引入原生 `CureTable`（保留列对齐与 `Tab` 跳格续行）、代码围栏保护的 `$inline$` / `$$block$$` 数学公式 NodeView（仅在卡片出现 `$` 时动态按需加载 `katex@0.19.1`，零公式卡片 `0 KB` 开销）、基于 `data-markdown-src` 保留原始 `cure-blob://` 地址的图片节点及五类 GFM 提示块（采用通过 WCAG AA 校验的 `--sem-success` / `--sem-warning` / `--sem-danger` 前景色标）；使用显式 `seedingRef` 替代脆弱的 `editor.isFocused` 判断，确保点击 NodeView 内部输入框或按钮提交属性时始终同步刷新 Yjs 与 SQLite 缓存。
3. **Android 原生二进制分享流式入库、离线语音速记与首屏分块懒加载（`apps/mobile/`）**：
   - 原生层接管 `ACTION_SEND` / `ACTION_SEND_MULTIPLE` 的 `application/pdf` 与 `image/*` `content://` 流，结合 `MediaRecorder` 离线录音统一写入本地 SHA-256 IndexedDB 仓库与跨四模式通用的离线待传附件队列（`pendingUploadBlobs`），断网立即可阅、联网后台补传。
   - 将 PDF 阅读器、富文本编辑器、KaTeX 公式渲染、四模式同步设置中心等 12 个初始未展开视图全部改为 `React.lazy()` 异步分块配合首屏后 `750 ms` `requestIdleCallback` 投机预热，使手机端首屏入口 JS 分块由 `1,305.41 kB` 缩减至 `191.22 kB`（gzip `60.35 kB`，`-85.4%`）。
4. **空间剪贴板、双链小节预览、脑图拖拽改父节点与全仓 `<= 800` 行棘轮收官**：
   - 在 `@cure/core` 统一实现 `[[卡片#小节|别名]]` 解析、多选拓扑排布与防环脑图改父节点纯函数；全仓 `vaultStore.ts`、`docParser.ts`（拆分为 `parsers/{epubParser,pptxParser,xlsxCsvParser,rtfParser}.ts`）、`main/index.ts`（拆分为 `ipc/*.ts`）、`DeskCanvas.tsx`、`App.tsx` 与 `sandbox.ts` 全部完成职责解耦，全仓 270 个生产源码文件实现 `>800L = 0`。

## 守护测试

- `apps/desktop/src/main/__tests__/s3Sync.test.ts`
- `packages/sync-protocol/src/__tests__/webdav.test.ts`
- `apps/desktop/src/main/__tests__/blobClipperSyncIpc.test.ts`
- `apps/desktop/src/main/__tests__/pdfAreaSnip.test.ts`
- `apps/desktop/src/main/__tests__/docParser.test.ts`
- `apps/desktop/src/renderer/src/editor/__tests__/markdownCodecRoundtrip.test.ts`
- `apps/desktop/src/renderer/src/store/vault/__tests__/vaultV040Actions.test.ts`
- `packages/core/src/__tests__/v040-spatial-core.test.ts`
- `apps/mobile/src/sync/__tests__/mobileV040Parity.test.ts`

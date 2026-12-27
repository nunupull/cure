# 0004. 不可变追加式 WebDAV 增量日志、Android 原生桥接离线 PDF 与离线多格式出版引擎

- **日期**：2026-12-28
- **状态**：已采纳

## 背景

在 `v0.3.0` 面向无自有公网服务器用户、Android 移动设备日常重度使用与学术长文定稿交付的演进中，存在四项底层架构权衡需要明确固化：

1. **WebDAV 网盘与家庭 NAS 同步的并发冲突与回滚盲区**：许多个人写作者倾向直接使用现成的 WebDAV 网盘（坚果云、Nextcloud）或局域网群晖 NAS / Alist 同步，而不额外部署云服务器。若采用常规做法把本地 SQLite `cure.db` 整文件上传覆盖，双端并发改写会直接丢失后发侧之外的全部编辑，且小修改需反复重传整库；同时不同 WebDAV 服务端的 `PROPFIND` XML 命名空间差异巨大，且在用户恢复 `.curebak` 旧备份或系统 NTP 时钟回拨后极易产生批次漏拉。
2. **`cure-blob://` 自定义协议在 Chromium Worker 中的状态 `0` 异常与双栏 PDF 串行划词**：Chromium `blob:` Web Worker 内通过 `XMLHttpRequest` 请求非标准 `cure-blob://` 协议或中途取消探测流时，旧版 `Readable.toWeb(fs.createReadStream)` 缺乏中断清理与 `stat.isFile()` 校验，易导致 `pdfjs` 报出 `Unexpected server response (0)`；此外双栏学术论文跨行划词时，原生 DOM 选区常将左右两栏同一水平高度的文本交错拼接，并保留英文换行断词连字符。
3. **Android 手机端跨域/混合内容拦截与百页 PDF 内存上限**：纯浏览器 PWA 在 HTTPS 上下文无法直接请求局域网 `http://` 桌面桥接或第三方无 CORS 头的 WebDAV 接口，且移动 WebView 若同时保留多张高倍率 PDF `<canvas>` 极易触发渲染进程内存溢出（OOM）。
4. **卡片冲突历史与长文出版导出的 Schema 零侵入原则**：多设备弱网合并或手动大改卡片时需要非破坏性历史回溯，而长文完稿后需要带标准页脚脚注与内嵌插图的 `.docx` / `.html` 交付物，但决不能破坏既有 SQLite Schema v5 的向后兼容性或引入臃肿的外部运行时依赖。

## 决策

1. **不可变追加式 WebDAV 增量操作日志 + 内容寻址附件布局（`packages/sync-protocol/src/webdav*.ts`、`apps/desktop/src/main/webdavProxy.ts`）**：
   - **拒绝整库 `.db` 覆盖**：远端统一采用 `<url>/cure-vault-v1/{manifest.json, ops/<sanitizedDeviceId>/<timestampMs>-<clientBatchId>.json, blobs/<sha256>}` 追加式不可变布局，复用与自托管同步服一致的 HLC 字段级 LWW、Yjs CRDT 与可选 WebCrypto AES-256-GCM 端到端加密。
   - **备份恢复补拉与时钟回拨单调保护**：推送阶段绝不提前跳越本设备拉取游标，而是将本轮新推批次作为 `skipBatchKeys` 传入拉取阶段，确保恢复旧 `.curebak` 备份后先做本地编辑再同步时仍能完整补拉远端未读同设备批次；首次推送前通过 `PROPFIND Depth: 1` 读取远端该设备已有最大批次时间戳并与操作 HLC 物理时间取上界，防止 `-300s` 时钟回拨产生旧序号批次。
   - **放行内网 NAS 的桌面 SSRF 与凭据安全代理**：`webdavProxy.ts` 显式放行私有局域网与 Tailscale 网段，同时在 URL 解析与自定义 `dns.lookup` 双层拦截非 HTTP 协议、云元数据地址（含 IPv4 映射 IPv6 十六进制变体）及应用内部桥接端口，并在跨域或降级重定向时剥离 `Authorization` 头。
2. **可中断 `cure-blob://` 分段流与双栏学术 PDF 选区几何重组（`blobProtocol.ts`、`pdfBlobTransport.ts`、`pdfColumnSelection.ts`）**：
   - 主进程以 `fs.promises.open` `64 KiB` 分块 Web `ReadableStream` 替代 `Readable.toWeb`，严格校验 64 位十六进制 SHA-256 标识与文件类型，支持 RFC 7233 `206 Partial Content` 并在未下载远端附件时返回 `X-Cure-Blob-Reason: missing-local` 引导前端一键拉取；渲染层通过主帧 `HEAD` 探测配合 `PDFDataRangeTransport` 分段拉取，彻底避开 `blob:` Worker `XMLHttpRequest` 限制。
   - `reconstructPdfSelectionText` 先合并基线邻近字词跨度，再识别双栏垂直中缝并保留上方或中间的通栏标题、摘要与图注，按左栏优先顺序拼接，同时修复英文软连字符断行并保留 `SHA-256` 等复合连字符与紧凑中文字符间距。
3. **Android Capacitor + OkHttp3 原生网络桥接与 3 页画布 LRU 离线 PDF（`apps/mobile/`）**：
   - 通过原生 `CureNativeHttpPlugin.java`（OkHttp3 后台线程）统一承接 HTTP/HTTPS 局域网、自建同步服与 WebDAV `PROPFIND`/`MKCOL` 请求及系统 `ACTION_SEND` 分享、`@xml/shortcuts` 快捷方式与 `cure-sync://v1/` 深度链接。
   - `MobilePdfViewer.tsx` 与 `offlineVaultCache.ts`（IndexedDB v2 SHA-256 校验存储）实现 100% 离线 PDF 渲染，硬锁 `current - 1 / current / current + 1` 3 页画布窗口与 `DPR <= 2`，淘汰页立即将 `<canvas>` 宽高归零释放显存。
4. **旁路 JSONL 单卡历史库、离线 OOXML `.docx` 出版导出与防环子白板（`leafHistory.ts`、`manuscriptExport.ts`、`subdesk.ts`）**：
   - 单卡历史以内容寻址追加式 JSONL 存于 `<vaultDir>/history/<leafId>.jsonl`（原子临时文件 `fsync` + 重命名，保留最近 50 个去重版本，自动记录 `sync-conflict`），完全不改动 SQLite Schema v5。
   - `manuscriptExport.ts` 基于工作区现有 `fflate` 纯本地构造标准 Word OOXML `.docx`（将蓝色参考线旁注与文献摘录映射为 `<w:footnoteReference>` 原生页脚脚注并内嵌本地图片）、印刷级单文件 `.html` 与重写相对资源路径的 `.zip` 包。
   - 子白板入口卡复用既有 `Leaf` `kind = 'asset'`（`assetType = 'subdesk'`）与 BFS 环路守卫 `canEmbedSubDesk`，在不新增数据表的前提下实现多层级白板下钻与面包屑返回。

## 守护测试

- `packages/sync-protocol/src/__tests__/webdav.test.ts`
- `packages/sync-protocol/src/__tests__/chaosSync.test.ts`
- `apps/desktop/src/main/__tests__/webdavProxy.test.ts`
- `apps/desktop/src/main/__tests__/blobProtocol.test.ts`
- `apps/desktop/src/main/__tests__/pdfColumnSelection.test.ts`
- `apps/desktop/src/main/__tests__/manuscriptExport.test.ts`
- `apps/desktop/src/main/__tests__/leafHistory.test.ts`
- `packages/core/src/__tests__/subdesk.test.ts`
- `packages/core/src/__tests__/graph-hierarchy-mentions.test.ts`
- `apps/mobile/src/sync/__tests__/mobileNativeAndOffline.test.ts`
- `apps/mobile/src/sync/__tests__/cloudSync.test.ts`

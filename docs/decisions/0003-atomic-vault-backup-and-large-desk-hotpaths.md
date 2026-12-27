# 0003. 单文件离线归档先验真后原子切换与超百卡白板热路径收敛

- **日期**：2026-12-24
- **状态**：已采纳

## 背景

在 `v0.2.0` 发布后，围绕本地数据迁移、局域网手机桥接与超百卡大白板日常使用暴露出三类具体问题：

1. **换机备份缺少二进制附件与恢复链路（`CURE-007`）**：原有「导出整库 JSON 备份」仅导出关系表快照，不包含 `vault/blobs/` 下的 PDF、Office 文档与图片原文件，也未提供校验恢复入口；若采用将二进制附件转 Base64 拼入单份 JSON 的常规做法，数百 MB 学术 PDF 会直接触发内存峰值膨胀，且逐表覆盖导入在中途报错时会破坏现有本地库。
2. **大白板缩放连坐重绘与批量落盘重复编译 SQL（`CURE-008`）**：
   - `DeskCanvas.tsx` 在滚轮连续缩放时按 `0.002` 步长刷新 `zoomUi`，并将全局 `placements` / `folios` Map 直接传入 `ThreadItem`，导致单卡尺寸或位置变化及每次细微缩放都会击穿 `React.memo`，触发全量 100+ 条贝塞尔连线重算；同时原点附近纯缩放未触发视口裁剪刷新。
   - `db/worker.ts` 在 `execute()` 事务循环中对每条语句重复调用 `instance.prepare(sql)`，批量移动 360 张卡片（约 1,800 条 SQL 语句、仅 3 种语句模板）时反复触发 SQLite 词法解析与字节码编译；且 `openAndMigrateDatabase` 在 `PRAGMA busy_timeout` 设置前读取 `PRAGMA user_version`，当双只读工作线程并发附着刚完成 `VACUUM` 的 WAL 数据库时存在 `database is locked` 竞态。
3. **局域网手机桥接表字段不一致**：`mobileBridge.ts` 与 `mobileBridgeExtras.ts` 将 `blobs` 表主键误写为 `id`（实际 Schema 为 `blob_id`），并查询了不存在的 `source_pages` 表（实际 OCR 页表为 `source_page_ocr`），导致手机经局域网上传或预览附件时报错。

## 决策

1. **流式 `.curebak` 归档与四阶段原子恢复（`apps/desktop/src/main/vaultBackup.ts`、`ydocHub.ts`、`CureEditor.tsx`、`uiStore.ts`）**：
   - **一致性快照与换机标识隔离**：由 SQLite 写线程通过 `VACUUM INTO` 生成包含全部卡片、`yjs_updates` 历史、`field_clocks`、排布坐标、连线与 `source_page_ocr` 的单文件快照，剥离原主机 `device_id` 与会话凭证以便新机器恢复后自动生成独立副本标识（杜绝双机共用 `device_id` 导致 HLC 与设备会话碰撞），并以 `64 KiB` 分块流式计算数据库及所有本地附件的 SHA-256 写入 `manifest.json`（预压缩媒体采用 ZIP `STORE`，数据库与文本采用 `Deflate`）。
   - **双向清单验真、NTFS 瞬态锁重试与渲染层代次重绑**：恢复时先在隔离暂存目录完成 ZIP 结构、路径安全、清单去重与实际条目集合双向一致性、全量 SHA-256 摘要、`PRAGMA user_version` 降级保护及 `PRAGMA quick_check` 核验；切换阶段对 Windows NTFS `EBUSY` / `EPERM` / `EACCES` 瞬态文件锁执行指数退避重试，异常自动从 `.pre-restore-*` 目录回滚；重开后通过 `ydocHub` 单调 `epoch` 与 `ManagedDoc.disposed` 标记使已挂载 `CureEditor` 丢弃旧缓冲并重绑新 `Y.Doc`，同时裁剪失效标签页与抽屉指针。
2. **SQLite WAL 工作线程预编译缓存与读连接附着加固（`db/worker.ts`、`db/pool.ts`）**：
   - 为每个工作线程增加容量 `128` 的 LRU `StatementSync` 预编译缓存（关闭连接前自动清空），并在打开句柄第一时间设置 `PRAGMA busy_timeout = 5000`、写线程初始化 WAL 共享内存头后再挂载双读线程，`SqlitePool.open()` 异常时自动回收已派生线程。
3. **大白板细粒度连线隔离与空间索引批量重排（`ThreadLayer.tsx`、`DeskCanvas.tsx`、`spatial.ts`）**：
   - `ThreadItem` 改为仅接收端点标量坐标与取整命中线宽，彻底移除对全局 `placements` / `folios` Map 引用的依赖；缩放 UI 状态按 `1%` 步长量化，新增 `lastCullZoom` 对数阈值触发视口裁剪，并在拖拽开始时基于 `folioIdsByDesk` 预筛当前白板候选分组。
   - `SpatialIndex` 新增 `upsertMany()`：小批量走增量更新，大批量（`>= 24` 项）走 `O(K)` 哈希表更新加单次 STR `tree.load()` 重建。
4. **修复局域网手机桥接 SQL 查询、补齐 `206 Range` 流式媒体与拆分超限大文件**：统一对齐 `blobs.blob_id` 与 `source_page_ocr`，补齐手机端摘录 `sourceId` / `sourcePage` 持久化，为 `/api/mobile/blobs/:blobId` 补齐 HTTP `206 Partial Content` 分段传输与连接中断即时释放文件句柄；将 `index.ts`、`mobileBridge.ts`、`mobileStore.ts`、`SyncSettingsModal.tsx` 拆分为职责单一的子模块，在 `scripts/check-release.mjs` 启用 `complexity-ratchet.json` 门禁。

## 实测数据与守护测试

- **SQLite 360 卡批量移动事务（1,800 条语句）**：启用 LRU 预编译缓存后，`P50` 耗时从 `15.14 ms` 降至 `3.84 ms`（提速 `3.95x`），`P95` 从 `36.98 ms` 降至 `9.12 ms`。
- **空间索引批量移动（1,500 卡画布移动 600 卡）**：`upsertMany` STR 批量重排 `P50` 从 `0.46 ms` 降至 `0.26 ms`（`1.78x`），避免反复局部删除造成 R-Tree 包围盒膨胀；360 卡 + 195 条连线视口裁剪与可见连线路由 `P50 < 1.5 ms`。
- **守护测试**：
  - `apps/desktop/src/main/__tests__/vaultBackup.test.ts`
  - `apps/desktop/src/renderer/src/store/__tests__/restoreReset.test.ts`
  - `apps/desktop/src/main/__tests__/mobileBridge.test.ts`
  - `apps/desktop/src/main/__tests__/syncRepository.test.ts`
  - `apps/desktop/src/main/__tests__/largeDeskCommitBench.test.ts`
  - `packages/core/src/__tests__/largeDeskBench.test.ts`

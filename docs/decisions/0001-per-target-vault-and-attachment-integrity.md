# 0001. 同步目标绑定防串库与附件 SHA-256 完整性纳入同步终态

- **日期**：2026-12-22
- **状态**：已采纳

## 背景

在 `v0.1.0` 中，桌面端同步客户端在切换远端服务器、文库或账号时未将 `sync_outbox` 与 `last_pulled_seq` 绑定到具体远端目标，且同步状态机缺少明确的 `warning` 告警终态与 `cancel()` 中止接口；同时 `apps/sync-server` 的二进制附件上传路由未配置高于 Fastify 默认值（1 MiB）的 `bodyLimit`，且缺少流式 SHA-256 摘要核验。

这带来两类跨设备数据风险：
1. 用户从服务器 A 退出并登录服务器 B 时，在途请求可能继续写回旧游标，或将 A 的未发队列推送给 B、带着 A 的高序号游标向 B 拉取导致跳过历史数据。
2. 超过 1 MiB 的 PDF 附件上传失败，或远端下载的附件损坏/缺失，客户端却仍显示为 `synced`，导致新设备离线打开 PDF 时失败。

## 决策

1. **同步目标绑定与切换重置（`cure:sync:bind-target` + `vault_meta.sync_target_key`）**：将远端目标规范化为 `targetKey = normalizeServerOrigin(serverUrl) | vaultId | userId`，由桌面主进程在 `apps/desktop/src/main/index.ts` 通过 `cure:sync:bind-target` 持久化到 `vault_meta.sync_target_key`。当检测到目标变更时，在同一 SQLite 事务内重置 `last_pulled_seq = '0'` 并清空旧目标遗留的 `sync_outbox` 与 `staged_remote_fields`。
2. **单调同步代次与即时中止**：`SyncEngine` 新增 `cancel()` 与 `reportWarning()`，`SyncController`（`apps/desktop/src/renderer/src/store/syncClient.ts`）在退出登录或切换账号时立即递增会话代次并调用 `SyncEngine.cancel()`，防止过期代次写回游标或继续修改同步状态。
3. **附件大小上限、流式 SHA-256 核验与告警态**：
   - `apps/sync-server/src/server.ts` 为 `PUT /v1/vaults/:vaultId/blobs/:blobId` 显式配置 `{ bodyLimit: cfg.maxBlobBytes }`，并启用服务端流式 SHA-256 校验（客户端传入 `X-Cure-Sha256` 或明文模式 `X-Cure-E2EE: 0` 时与预期摘要比对，不匹配返回 `400`）。
   - 桌面端下载附件若收到对象存储 `307` 重定向，自动剥离 `Authorization` 头再向目标地址下载，并核验下载内容的 SHA-256 摘要；任意附件上传、下载或摘要校验失败时，状态机置为 `warning` 并在 `SyncSettingsModal.tsx` 中展示告警，绝不误报 `synced`。

## 影响

- 切换同步目标时彻底阻断了队列误投与游标串用，在途网络请求可安全中止。
- 大体积 PDF 附件上传与跨设备校验闭环落地，`synced` 状态真实反映操作队列与附件完整性。

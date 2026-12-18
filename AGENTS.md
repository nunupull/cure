# AGENTS.md — Cure 开发与长期维护规范

本文件供后续接手维护的人类开发者与 AI 编程助手（Codex / Claude / Gemini / Antigravity 等）阅读。开始任何修改或跨代升级前，请先阅读全项目统一规范 **[docs/ENGINEERING_CONSTITUTION.md](./docs/ENGINEERING_CONSTITUTION.md)**，再阅读本文件、`docs/decisions/`、`BACKLOG.md` 与 `RELEASE.md`。

## 1. 产品定位与禁止破坏的边界

Cure 是一个**结合二维白板卡片排布与连续长文成稿的本地优先桌面应用**，配有可选的单容器自托管同步服务端。长期维护必须守住以下边界：

1. **本地优先与用户数据绝对安全。** 所有卡片（`leaves`）、案台（`desks`）、分组（`folios`）、落笺位置（`placements`）、连线（`threads`）、文献与剪藏（`sources` / `annotations`）默认保存在本机 SQLite WAL 数据库。即使完全断网或从不配置同步服务器，应用的全部核心功能也必须完整可用。
2. **跨账号与跨服务器文库严格隔离。** 本地 SQLite 数据库、`sync_outbox` 待发队列、附件目录与 `sync_cursors` 拉取游标必须绑定到远端目标标识 `(normalizedServerOrigin, vaultId, userId)`。退出登录或切换服务器/账号时必须立即中止在途同步任务，并默认切换至独立的本地数据库文件（`cure-vault-<hash>.db`）；未经用户显式勾选迁移，严禁将旧账号的待发编辑或游标带入新账号。
3. **跨分页与跨重启同步收敛一致性。** 远端分页拉取（如每页 400 条操作）不得假定同一实体的所有必需字段出现在同一批次。缺少骨架外键（如 `placement` 的 `deskId` 与 `leafId`）的部分字段必须暂存于 SQLite `staged_placement_fields` 表，待必需字段收齐后一次性落表并写入 `field_clocks`，不得在记录未创建前提前提交字段时钟。
4. **“已同步”状态必须覆盖附件完整性。** 被有效 `sources` 引用的本地 PDF 附件必须完成上传（`PUT /v1/vaults/:vaultId/blobs/:blobId`），远端拉取到的附件必须下载并通过 SHA-256 摘要校验后才可标记 `local_present = 1`；若任何附件上传、下载或摘要校验失败，同步状态必须停留在告警状态（`warning`）并提供重试入口，不得误报为 `synced`。
5. **数据库升级向后兼容。** `apps/desktop/src/main/db/migrations.ts` 只允许追加递增版本号的非破坏性迁移脚本（工作线程执行迁移前会自动备份 `.bak` 文件），严禁修改已发布的旧迁移版本或清空用户既有表数据。
6. **视觉对比度与平实中文文档风格。** 所有主题样式变量修改必须通过 `npm run verify:tokens` 的 WCAG 2.1 对比度校验；`README.md`、架构说明与发布记录一律使用平实、自然的人类开发者中文，不使用表情符号、不堆砌宣传词。

## 2. 核心目录与模块职责

- `packages/core/`：跨端共享的数据契约（Zod）、混合逻辑时钟（`hlc.ts`）、二维空间到一维长文的确定性投影（`flow.ts`）、R-Tree 空间索引（`spatial.ts`）、中英文 FTS5 分词（`cjk-fts.ts`）与撤销栈（`undo.ts`）。
- `packages/design-tokens/`：浅色与暗色 OKLCH 配色变量及 `verify-tokens.mjs` 自动对比度校验脚本。
- `packages/sync-protocol/`：同步协议契约（`contracts.ts`）、远端目标标识规范化（`buildSyncTargetKey`）以及支持随时中止与附件状态跟踪的 AIMD 自适应批量同步状态机（`engine.ts`）。
- `apps/desktop/src/main/vaultService.ts`：桌面主进程核心存储服务，负责 SQLite 读写、多账号本地文库注册表与切换、按 `target_key` 隔离队列和游标、`staged_placement_fields` 跨页暂存与历史孤立时钟修复、以及附件流式上传下载与 SHA-256 校验。
- `apps/desktop/src/main/db/`：`node:sqlite` WAL 读写分离工作线程池（`pool.ts` / `worker.ts`）与按版本演进的表结构迁移（`migrations.ts`）。
- `apps/desktop/src/renderer/src/store/`：前端归一化状态库（`vaultStore.ts`，所有入队操作统一刷新计数并触发同步调度）与同步控制器（`syncClient.ts`，单调会话代次中止与 2 秒防抖自动推送）。
- `apps/sync-server/`：基于 Fastify、WebSocket 与 `node:sqlite` 的单容器自托管同步服务端（`server.ts` / `db.ts`）。
- `scripts/check-release.mjs`：发版前自动核对根包、锁文件、各子包、`CHANGELOG.md` 版本号一致性、构建产物完整性及敏感路径脱敏。

## 3. 长期迭代原则（防过度修改）

1. **允许“本周不需要修改任何代码”。** 定期巡检时，如果没有经过复现验证的数据风险、同步缺陷或真实写作阻塞问题，应直接得出“本周不改代码”的结论，禁止为了发版而拼凑新视图或堆砌次要功能。
2. **数据可靠性优先于表面功能。** 任何涉及 SQLite 写入、Yjs 合并、HLC 时钟或附件传输的问题优先级高于界面微调。
3. **先写隔离回归测试，再做最小修改。** 修复缺陷前，先在 `apps/desktop/src/__tests__/`、`packages/*/` 或 `apps/sync-server/src/__tests__/` 中用临时 SQLite 目录和内存注入服务端复现问题，再提交最小必要改动。
4. **每次提交与发版必跑命令**（运行环境 Node.js 24 LTS 及以上）：
   ```bash
   npm ci
   npm run typecheck
   npm test
   npm run build
   npm run verify:release
   ```

## 4. 可直接复用的每周维护提示词

- **每周巡检指令**：
  > 读取当前仓库的 `AGENTS.md`、`BACKLOG.md`、上次发布后的提交记录、测试结果与收集到的真实使用反馈。区分已隔离复现的问题、真实用户反馈与静态推测。按对本地及跨设备数据安全的影响，推荐本周最值得处理的一件事并写出验收标准。若证据不足，列出最小复现实验步骤，允许得出“本周不需要修改任何代码”的结论，禁止为凑版本编造需求。

- **单任务开发指令**：
  > 本轮只处理我选定的这一项任务。先用临时 SQLite 数据库或模拟双端同步测试复现问题，再做最小范围的代码修改，依次运行 `npm run typecheck`、`npm test`、`npm run build` 与 `npm run verify:release`，核对 SQLite 迁移向后兼容性与版本号一致性。最后说明实际验证结果、尚未覆盖的风险、候选发布说明与回退方案。

## 5. 面向新一代大模型的全面升级着手点

Cure 是长期重点打磨的核心桌面应用。当未来由能力更强的新一代模型接手做架构与体验全面升级时，请严格遵循 `docs/ENGINEERING_CONSTITUTION.md` 第五节的接手协议，在绝对守住「多账号本地库隔离、跨分页暂存收敛、附件 SHA-256 完整性与 SQLite 只增不毁迁移」四条数据红线的基础上，优先从以下四个高价值切入点推进：

1. **多设备弱网并发同步与冲突可视化审阅（`packages/sync-protocol/`、`apps/desktop/src/main/vaultService.ts`、`apps/sync-server/`）**：
   - 着手点：构建多客户端随机断网、乱序分页重放、时钟偏移与大体积 PDF 断点续传的属性测试（Property-Based Testing）套件；在不破坏默认明文同步简单性的前提下，完善可选的客户端零知识端到端加密（E2EE）以及结构化字段冲突时的历史对比恢复能力。
2. **万级卡片画布与二维到一维长文投影质量（`packages/core/src/flow.ts`、`spatial.ts`、`apps/desktop/src/renderer/src/components/desk/`）**：
   - 着手点：基于 R-Tree 视口裁剪与细粒度订阅优化超大规模案台的缩放拖拽帧率；针对复杂多分组、交叉参考线与眉批旁注的二维拓扑结构，建立确定性的文序投影评测夹具，使「案台 ⇄ 对览 ⇄ 文卷」在复杂章节重组时更贴合人类自然写作直觉。
3. **本地学术 PDF 双栏识别与知识溯源体验（`apps/desktop/src/renderer/src/components/reading/`）**：
   - 着手点：优化双栏学术论文跨栏/跨页划词高亮的文本拼接准确度、数学公式与图表区域摘录保真度，以及从长文定稿一键回跳原文献精确坐标的响应速度。
4. **本地优先的开放工具链与跨平台安装包交付（`packages/`、`apps/desktop/`）**：
   - 着手点：在保持核心离线零外部依赖的前提下，提供清晰受控的本地命令行/自动化接口以及经过升级迁移冒烟测试的 Windows / macOS 桌面安装包构建流水线。

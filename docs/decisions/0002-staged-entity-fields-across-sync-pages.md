# 0002. 跨分页拉取采用持久化暂存表与 Yjs 增量合并投影保障收敛

- **日期**：2026-12-22
- **状态**：已采纳

## 背景

Cure 的结构化同步采用字段级 HLC 最后写入胜出（LWW），正文协同采用 Yjs CRDT 增量同步。增量拉取接口每页最多返回 400 条操作。

在 `v0.1.0` 中存在两类多设备收敛隐患：
1. 若某条 `placements`、`folios`、`threads` 或 `annotations` 记录的必需外键字段（例如 `placement` 的 `deskId` 与 `leafId`）恰好跨越 400 条分页边界，首批处理因缺少必需字段未能建行，却可能提前提交了部分 `field_clocks` 或丢弃前批字段，导致跨页后实体缺失。
2. 远端拉取到新的 `yjs_updates` 写入 SQLite 后，如果未立即把合并后的 Yjs 文档重新投影回 `leaves.content_md` / `plain_text` 与 `search_fts`，双设备并发编辑同一卡片不同段落时会出现全文检索与导出内容滞后或被旧字段覆盖。

## 决策

1. **接收端持久化暂存表（`staged_remote_fields`，Schema v5）**：在 `apps/desktop/src/main/db/migrations.ts` 的 v5 迁移中新增 `staged_remote_fields(entity_type, entity_id, field, hlc, value_json)`。当远端实体尚未建行且当前批次凑不齐必需外键时，按字段 HLC 胜出规则持久化暂存至该表，绝不提前写入 `field_clocks`；一旦后续分页批次（即使中间发生应用重启）补齐必需外键，立即在同一事务中合并全部暂存字段落盘、提交 `field_clocks` 并删除暂存行。
2. **远端 Yjs 增量重算投影（`apps/desktop/src/main/yjsReconcile.ts`）**：`cure:sync:apply-remote` 在合并完受影响卡片的 `yjs_updates` 后，调用 `reconcileYjsUpdatesToMarkdown` 重放该卡片的全部 Yjs 增量，无损合并双设备对不同段落的并发修改，并同步更新 `leaves.content_md`、`plain_text` 与 `search_fts`。

## 影响

- 无论分页边界如何切分、字段乱序到达或中途重启客户端，多字段实体最终都能无损收敛。
- 多设备并发编辑同一卡片的正文内容通过 CRDT 合并而非整字段覆盖，全文搜索与导出视图实时保持一致。

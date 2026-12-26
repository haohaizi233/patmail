# 服务端计量目录事务化热加载（Catalog Activation Consistency）

Phase 10.3-R5（R903）新增 `MeasurementCatalogService`（`patmail-telemetry-server/app/domain/catalog_service.py`）和迁移 `008_phase10_3r5_catalog_transactions.sql`，将数据库确立为活动目录状态的唯一权威来源。

## 核心表结构

- `measurement_catalog_versions`（R4）：保存按 `content_digest` 主键去重的完整目录 JSON。
- `measurement_catalog_state`（R5）：单例活动指针，记录 `revision`、`active_digest`、`previous_digest`、`updated_by`、`updated_at`。
- `measurement_catalog_history`（R5）：按 `revision` 单调递增的持久化变更历史，含 `action`（`seed` / `activate` / `rollback`）、`from_digest`、`to_digest`、`actor_id`、`organization_id`、`idempotency_key`（部分唯一索引）。

## 激活与回滚流程

1. **无副作用预校验（`validate_catalog_candidate`）**：校验载荷大小上限、`schemaVersion`、`catalogVersion`、`contentDigest`、工作流/指标唯一性、聚合与确认枚举、以及 `compatibility.legacyWorkflows` 是否与活跃工作流冲突或形成循环。失败时不触碰数据库与内存。
2. **单事务提交**：在同一数据库事务内执行：
   - 幂等键检查（同键同摘要直接重放；同键异摘要返回 `409`）
   - 读取并锁定当前 `measurement_catalog_state`（PostgreSQL 使用 `FOR UPDATE`）
   - 乐观锁 CAS（传入 `expectedRevision` 不匹配时返回 `409`）
   - 更新 `measurement_catalog_versions` 与 `measurement_catalog_state`（`revision + 1`）
   - 写入 `measurement_catalog_history` 与 `security_audit_logs`
   任一步失败整个事务回滚，运行内存保持旧快照不变。
3. **提交后原子发布**：事务提交成功后通过 `TrustedMeasurementCatalog.publish_snapshot()` 在锁下原子替换不可变 `CatalogSnapshot`。若发布失败，不尝试回滚已提交事务，而是标记 `snapshotConsistent=false`、`recoveryPending=true`、`lastReloadErrorCode='SNAPSHOT_PUBLISH_FAILED'`，并返回 `503` 提示等待 `sync_if_needed()` 自愈。
4. **多进程同步**：`/api/v1/telemetry/events/batch`、`/api/v1/measurement-catalog`、`/api/v1/measurements/reclassify`、`/api/v1/diagnostics/catalog` 在操作前调用 `sync_if_needed()`，按数据库 `revision` 自动刷新陈旧进程快照，且单批次内使用一致快照。
5. **持久化回滚**：回滚不再依赖内存 `_history`，服务经历 `A -> B -> C -> 重启 -> rollback -> 重启` 后仍准确恢复至 `B`。

# Phase 12.4 数据库迁移、灰度发布与回滚方案

## 1. 数据库增量迁移
迁移文件：`patmail-telemetry-server/migrations/018_phase12_4_remote_sync_commands.sql`（PostgreSQL 16 + SQLite 双库幂等入口 `Database.ensure_phase12_4_schema()`）。

新增表：
- `sync_command_previews`：短期预览快照（15 分钟 TTL）
- `sync_commands`：冻结命令主表与幂等约束
- `sync_command_targets`：终端目标状态机与租约代次（部分唯一索引防双执行）
- `sync_command_events`：审计与尝试时间线（不存原始事件正文）
- `sync_global_leases`：多进程共享并发槽位

新增可空列：
- `installations`：`device_alias`, `remote_sync_protocol_version`, `last_activity_state`, `last_activity_reported_at`, `last_activity_reported_at_us`, `last_sync_state`, `last_poll_at`, `last_poll_at_us`, `last_pending_count`, `last_pending_sampled_at`, `ack_retention_ms`
- `telemetry_batches` / `telemetry_sync_sessions`：`command_id`, `lease_generation`

新增性能索引（W11）：
- `idx_events_org_opened_occurred_us`（`WHERE event_type = 'workflow.opened'`）
- `idx_events_org_inelig_occurred_us`（`WHERE measurement_eligible = 0`）
- `idx_batches_org_inst_received_us`

## 2. 推荐部署顺序
1. 执行兼容性增量迁移（向后兼容旧版服务端与旧版扩展）。
2. 部署新服务端（默认 `remoteSync.enabled = false`）。
3. 发布兼容扩展（标准构建 + Chrome 108 兼容构建）。
4. 发布管理台静态资源。
5. 仅在获准的隔离环境/小范围灰度组织发布 `remoteSync.enabled = true`。

## 3. 快速关停与回滚步骤
1. 在策略中心将 `remoteSync.enabled` 设为 `false` 并发布新版本策略：扩展在批次边界立即停止后续领取与下一批发送，已发批次安全结算。
2. 核实自然午间上传、手动上传、15 分钟策略刷新与回执重试仍正常工作。
3. 回退应用时不删除本地 IndexedDB outbox、不删除服务端审计表与未完成命令记录；旧扩展未发送 `X-PatMail-Client-Capabilities: remote_sync_v1` 时自动省略 `remoteSync` 字段，确保零策略校验报错。

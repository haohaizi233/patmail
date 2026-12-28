# PatMail Phase 12.2 — 同步会话契约、重试溯源与 ACK 后队列闭环

## 1. 统一动态窗口模型（`WindowDefinition`）

- 服务端：[sync_window.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/domain/sync_window.py)
- 扩展端：[window.ts](file:///d:/Users/Administrator/Desktop/插件/patmail-extension/src/telemetry/sync/window.ts)
- 统一采用半开区间 `[windowStart, windowEnd)`，显式拒绝非法 `HH:MM`、未知 IANA 时区及跨午夜区间 `end <= start`。
- `/api/v1/telemetry/config` 动态返回组织当前已发布策略的窗口配置与 `policyRevision`（未自定义时回落至默认 `12:00-14:00 Asia/Shanghai`）。

## 2. 原始触发来源（`rootTrigger`）溯源

- `scheduler.ts` 在会话开始时固化 `syncSessionId`、`effectiveWindow`、`policyRevision` 和 `rootTrigger`：
  - `manual` 失败后的重试：`syncTrigger='retry'` + `rootTrigger='manual'` + `parentSyncSessionId`。
  - `scheduled` 失败/续传后的重试：`syncTrigger='retry'` + `rootTrigger='scheduled'`。
  - `catchup` 失败后的重试：`syncTrigger='retry'` + `rootTrigger='catchup'`。
- 服务端对账（`windowSyncEvidence`）绝不把 `manual -> retry` 误判为 `scheduled_verified`。

## 3. 固定目标样本水位（`cohortHighWaterSeq`）

- `TelemetryOutboxStore.captureCohortWatermark()` 在同步开始时锁定 `highWaterSeq`。
- `TelemetryOutboxStore.getCohortSummary(highWaterSeq)` 仅对 `sequence <= highWaterSeq` 进行互斥分类（`acknowledged` / `pending` / `in_flight` / `quarantined`）。
- 同步期间业务继续产生的新事件（`sequence > highWaterSeq`）不会污染本轮排空结论。

## 4. 发送前快照 vs ACK 提交后回执

- **发送前快照**：`telemetry_batches.queue_remaining`（仅代表请求发送前的客户端估计值）。
- **ACK 后最终状态**：`POST /api/v1/telemetry/sync-sessions` 写入 `telemetry_sync_sessions` 表（主键 `(organization_id, installation_id, sync_session_id)` 幂等）。
  - 仅在 `settleBatch()` 提交 IndexedDB ACK **之后**发送。
  - 绝不写回普通业务事件 outbox（零递归）。
  - 回执发送失败为非致命错误，不会撤销已提交的业务事件 ACK。
- **现场观察器**：[pilot.py](file:///d:/Users/Administrator/Desktop/插件/deploy/observability/pilot.py) 支持 `--window-start`/`--window-end`/`--timezone` 与自动拉取服务端动态窗口，并严格区分 `server_received_only` 与 `reported_in_window`（需 post-ACK 回执确认）。

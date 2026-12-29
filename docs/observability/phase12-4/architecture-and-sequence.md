# PatMail Phase 12.4 架构、调用链与时序设计

## 1. 现有真实调用链（事件生产 → 本地入队 → 批次上传 → 会话回执 → 窗口对账）
```text
业务页面 (21+ 注册表驱动工作流)
  └─ executeWorkflowAction() / WorkflowLifecycleBus.emit()
       ├─ [观察者 A · 业务无关] installActivityPageBridge() -> patmail-activity-v1 -> PluginActivityCoordinator (SW)
       └─ [观察者 B · 可独立关闭] createTelemetryWorkflowObserver() -> TelemetryClient.emit()
            └─ TelemetryOutboxStore.appendEvent() / appendEventsBatch() (IndexedDB v2)
                 └─ TelemetrySyncScheduler.runSync() / runRemoteFlushCommand()
                      ├─ claimPendingBatchStep() [本地事务锁定 in_flight]
                      ├─ POST /api/v1/telemetry/events/batch [服务端事务入库 + 去重 + 投影]
                      ├─ settleBatch() [ACK/dup -> acknowledged; permanent reject -> quarantined]
                      ├─ recordCohortSettlement() [先固化结算证据，早于 pruneAcknowledged]
                      └─ POST /api/v1/telemetry/sync-sessions [幂等 post-ACK 回执，冲突 HTTP 409]
                           └─ verify_window_sync_closure() [统一用于对账 / window-coverage / 告警评估]
```

## 2. 远程同步命令时序与崩溃恢复点
```mermaid
sequenceDiagram
    participant Admin as Vue 管理台
    participant Server as FastAPI 服务端 / DB
    participant SW as 扩展 SW (Poller + Activity)
    participant IDB as IndexedDB v2

    Admin->>Server: POST /api/v1/admin/sync-commands/preview (只读预览)
    Server-->>Admin: previewVersion + 冻结目标数 + 排除清单
    Admin->>Server: POST /api/v1/admin/sync-commands (Idempotency-Key)
    Server->>Server: 事务写入 sync_commands + sync_command_targets [落盘点1]
    Note over SW: 默认每30分钟到期检查，仅在IDLE≥120s发包
    SW->>Server: POST /api/v1/telemetry/sync-commands/claim (claimRequestId)
    Server-->>SW: 204 无任务 或 200 command + leaseGeneration + leaseUntil [落盘点2]
    SW->>IDB: captureFilteredCohort() [落盘点3: 冻结目标集合]
    loop 每批执行前核验 canStartBatch / 取消 / 有效期 / 策略开关
        SW->>IDB: claimPendingBatchStep(allowedEventIds, filter)
        SW->>Server: POST /api/v1/telemetry/events/batch (trigger=remote_command)
        SW->>IDB: settleBatch() + recordCohortSettlement() [落盘点4: 先固化再清理]
        SW->>Server: POST /progress (续租 / 取消 / paused_busy)
    end
    SW->>IDB: 持久化 pendingFinish [落盘点5]
    SW->>Server: POST /api/v1/telemetry/sync-commands/{id}/finish
    Server->>Server: 核对批次 accepted+duplicate > 0，提交终态 [落盘点6]
```

## 3. 单向架构边界
- `src/workflow/runtime/*` 与 `src/workflow/registry/*` 严禁导入 `src/telemetry/*`。
- `src/activity/*` 零依赖 `src/telemetry/*`；关闭日志采集不影响忙闲保护。
- 业务 Vue 页面零改动，自动适配注册表中任意动态工作流（22/50/100）。
- 远程命令仅允许 `FLUSH_PENDING` 与 `RECONCILE_RETAINED`，拒绝任意 URL、脚本、SQL 或清日志动作。

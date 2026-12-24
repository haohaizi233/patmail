# PatMail Observability 运行时架构（Phase 10.1-R）

五层解耦架构：

1. **Workflow Runtime**（`src/workflow/runtime/`）：业务中立的 `WorkflowLifecycleBus`、`executeWorkflowAction()`、`recordWorkflowVisit()`。零 `src/telemetry/` 依赖。
2. **Observability Collection Runtime**（`src/telemetry/core/collection-gate.ts`、`src/telemetry/lifecycle/observer.ts`、`src/telemetry/core/sdk.ts`）：统一订阅生命周期事件，通过 `MeasurementProfile.normalize()` 标准化业务事实，并在 `TelemetryClient.emit()` 入队前执行内存级 `CollectionGate`。
3. **Local Reliability Layer**（`src/telemetry/persistence/indexed-db.ts`、`src/telemetry/health/native-mirror.ts`）：IndexedDB 作为主可靠存储；被 `CollectionGate` 拒绝的事件不会进入队列、IndexedDB 或 Native Mirror。
4. **Policy Control Plane**（`src/telemetry/policy/manager.ts`、`TELEMETRY_POLICY_REFRESH_ALARM`）：单调版本保护、同版本诊断热开关/撤销、`chrome.storage.onChanged` 跨上下文无环路热更新。
5. **Synchronization Data Plane**（`src/telemetry/sync/scheduler.ts`、`TELEMETRY_SYNC_ALARM`、`TELEMETRY_RETRY_ALARM`）：午休窗口增量错峰上传，与策略刷新完全解耦。

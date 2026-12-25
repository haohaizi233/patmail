# PatMail 离线持久化、午休增量同步与恢复机制（Phase 10.3）

## 1. 离线优先原则

- 所有业务工作流执行均不等待遥测服务器在线；日志系统异常不会阻断邮件处理、导出、草稿保存或业务 WAL 写入。
- 普通业务事件经 `CollectionGate` 与 `sanitizeTelemetryEvent()` 双重处理后写入本地 IndexedDB（`patmail-telemetry`）。

## 2. 有界游标与容量治理

- `listPendingEvents()` 使用 `by_status_sequence` 有界游标，只读取待上传分片，禁止全表 `getAll()`。
- `listRecentEvents()` 使用 `by_sequence` 倒序有界游标。
- `enforceCapacityBudget()` 按以下优先级执行：
  1. 优先清理已确认且超过保留期（`ackRetentionMs`）的历史记录；
  2. 若仍超过软上限，仅丢弃低优先级待上传 `debug` 事件；
  3. **绝不**静默删除未确认的业务/审计/WAL 事件；空间压力下在 `storage_health` 中标记 `soft_limit_pressure`。

## 3. 午休增量同步窗口

- 默认时区 `Asia/Shanghai`，默认窗口 `12:00–14:00`（`[startMin, endMin)`，即 `11:59:59` 不在窗口内，`12:00:00` 起进入窗口，`14:00:00` 结束）。
- 基于 `(installationId, dateKey)` 计算稳定随机错峰分钟数，避免多台办公电脑瞬时打满服务端。
- 支持错过午休窗口后的补偿同步（`catchUpMissedWindow`）及指数退避重试（尊重 `Retry-After`）。

## 4. 权限竞态与在途撤权

- 调度器构造时默认 fail-closed（`enabled: false`），并在 `bootstrapTelemetryRuntime()` 及 `TelemetryPolicyManager.hydrate()` 完成后自动刷新有效策略恢复运行。
- 当本地或远端策略撤销上传权限时，`scheduler.abortActiveSync('permission_revoked')` 立即通过 `AbortController` 中止在途 `fetch()`，将批次租约安全释放回 `pending`，且不增加连续失败计数、不触发高频重试。
- HTTP `400`（仅隔离服务端明确标记 `permanent: true` 的毒事件）、`401/403`（暂停鉴权）、`409`（释放重试）、`413`（批次容量减半自适应）、`429/5xx`（退避重试）及 `200` 非法 JSON（释放重试）均保证不丢失待确认事件。

## 5. Alarm 协调、下载回执超时与多页面热加载（Phase 10.3-R2 / R605 & R606）

- **统一 Alarm 协调器**：`src/telemetry/sync/alarm-coordinator.ts`（`createTelemetryAlarmCoordinator()`）由 `src/background/index.ts` 直接调用，统一编排同步窗口 Alarm、策略刷新 Alarm（`TELEMETRY_POLICY_REFRESH_ALARM`）及回执超时检查 Alarm（`TELEMETRY_RECEIPT_CHECK_ALARM`）。
- **下载回执完全解耦**：业务页面（如 `BillingWorkflowPage.vue`）只调用公共适配器（如 `applyExportResults()`），不再硬编码 `patmail-telemetry` / `track-download-receipt`；适配器附加中性 `externalReceipt`，经 `workflowLifecycleBus` → `observer.ts` → `runtime-singleton.ts` → `DownloadReceiptCoordinator` 自动跟踪。
- **回执超时与容量治理**：`created` / `generated` / `download_started` 全部按 `timeoutMs` 自动超时，通过 `getNextCheckAtMs()` 动态安排 `TELEMETRY_RECEIPT_CHECK_ALARM`；`seenReceipts` 使用带 TTL 清理与上限的 Map（`maxSeen` / `maxPending` / `lateReceiptWindowMs`），并在落库成功后再移除待处理记录。
- **多页面策略热加载**：策略变更经 `chrome.storage.local` 广播到所有已打开扩展上下文（工作台、独立工作流页），无需手动刷新即可立即停止/恢复普通业务采集；本地总开关始终优先于远程策略。

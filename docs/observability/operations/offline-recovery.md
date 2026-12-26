# PatMail 离线同步、跨版本暂存与恢复说明（Offline Recovery Runbook）

> 适用阶段：Phase 10.3-R3
> 相关实现：
> - 客户端：`src/telemetry/sync/scheduler.ts`、`src/telemetry/sync/alarm-coordinator.ts`、`src/telemetry/persistence/indexed-db.ts`
> - 服务端：`app/domain/measurement_catalog.py`、`app/main.py`、`app/repositories/telemetry_repo.py`

## 一、永久拒绝与暂时不兼容分离

| 场景 | `errorCode` / 分类 | 是否持久化原始事件 | 是否进入正式统计 | 客户端队列动作 |
| --- | --- | --- | --- | --- |
| 敏感内容 / 密钥 / Cookie | `SENSITIVE_DATA_REJECTED` | 否 | 否 | 永久拒绝，不重试 |
| 非法数量（负数/小数/NaN） | `INVALID_ITEM_COUNT` | 否 | 否 | 永久拒绝，不重试 |
| 未携带目录版本的未知工作流 | `WORKFLOW_UNKNOWN` | 否 | 否 | 永久拒绝，不重试 |
| 携带更新 `catalogVersion`/`catalogDigest` 且数值合法但服务端尚未批准 | `CATALOG_VERSION_AHEAD` / `catalog_pending_approval` | 是（原始隔离） | 否（等待目录批准） | 服务端回执 `acceptedEventIds` + `quarantinedEventIds` |
| 历史已声明别名（如 `qihu360Proposal`、`qihu360Transfer`） | `legacy_valid` | 是 | 是（保留原始 `workflowId`，报表支持 `raw` / `canonical` 双视图） | 正常 ACK |
| 服务端目录不可用 | `CONTRACT_NOT_AVAILABLE` / `contract_unavailable` | 是（原始隔离） | 否 | 目录恢复后通过重分类晋升 |

## 二、目录身份协商协议

- `BatchRequest` 支持可选字段：`catalogSchemaVersion`、`catalogVersion`、`catalogDigest`、`extensionVersion`。
- `BatchResponse` 新增向后兼容字段：`quarantinedEventIds`、`serverCatalogVersion`、`serverCatalogDigest`、`catalogStatus`。
- 安全原则：客户端声明的 `catalogDigest` **仅用于版本差异识别与隔离分流**，绝不能作为正式统计批准依据。

## 三、暂存恢复流程（幂等）

1. 当旧目录服务端收到新扩展合法业务事件时，原始事件以 `measurement_classification = 'catalog_pending_approval'`、`measurement_eligible = 0` 安全落库。
2. 管理员通过 `GET /api/v1/metrics/overview` 监控 `catalogPendingApprovalEventCount`。
3. 管理员通过受控接口 `POST /api/v1/measurement-catalog/activate` 激活经校验的新可信目录（普通安装终端调用将被 403 拒绝）。
4. 调用 `POST /api/v1/measurements/reclassify` 重新校验并晋升合法暂存事件，重建关联业务操作投影。
5. 再次调用 `GET /api/v1/reconciliation` 校验一致。重复执行重分类不会造成重复计数。

## 四、离线断网与错过午休窗口补偿

- 业务执行始终先写入 IndexedDB Outbox，绝不阻塞业务流程。
- 服务器离线或浏览器重启时，未确认事件保持在 IndexedDB 中。
- `chrome.alarms` 驱动 `createTelemetryAlarmCoordinator()` → `TelemetrySyncScheduler.runSync('scheduled' | 'retry')`。
- 默认午休窗口 `Asia/Shanghai 12:00-14:00`；若错过窗口且 `catchUpMissedWindow: true`，启动或下次唤醒后自动触发补偿上传。
- 手动或策略禁用上传时，调度器立即放弃并中止在途请求（`AbortController`）。

## 五、扩展升级前历史积压与隔离恢复（Phase 10.3-R4）

- **目录身份缺失保护**：生产 Scheduler 启用 `requireCatalogIdentity: true`；若非历史兼容批次无法获取有效 `catalogVersion`/`catalogDigest`，调度器将批次释放回 `pending`、记录 `CATALOG_IDENTITY_UNAVAILABLE` 并退避，绝不发送无版本业务事件。
- **真正旧二进制服务端识别**：若响应缺少 `serverCatalogVersion`/`serverCatalogDigest` 且永久拒绝 `WORKFLOW_UNKNOWN`，客户端标记 `recoverableCompatibility: true` 并记录 `lastSyncErrorCode = 'CATALOG_SERVER_UPGRADE_REQUIRED'`，等待服务端升级。
- **受控隔离重新评估**：通过后台 `action: 'reevaluate-quarantined'`（支持 `dryRun`、`workflowIds`、`errorCodes`）或 `TelemetryOutboxStore.reevaluateQuarantinedEvents()` 仅恢复 `WORKFLOW_UNKNOWN` / `METRIC_UNKNOWN` / `UNSUPPORTED_MEASUREMENT_VERSION` 且保留 `recoveryAudit`；`SENSITIVE_DATA_REJECTED`、`INVALID_ITEM_COUNT`、`INVALID_CONTRACT`、`UNIT_MISMATCH`、`EVENT_TOO_LARGE` 严禁自动恢复。
- **迟到回执目录保留**：`PendingDownloadReceipt` 支持持久化 `catalogRef`，跨扩展版本到达的迟到下载回执继续关联原业务操作。
- **健康状态**：`action: 'health'` 返回脱敏 `runtimeState`（`HEALTHY` / `OFFLINE` / `WAITING_FOR_WINDOW` / `SYNC_DISABLED` / `COLLECTION_DISABLED` / `AUTH_REQUIRED` / `CATALOG_MISMATCH` / `CATALOG_IDENTITY_UNAVAILABLE` / `PENDING_RECLASSIFICATION` / `STORAGE_PRESSURE` / `DEGRADED`）及目录摘要前缀。

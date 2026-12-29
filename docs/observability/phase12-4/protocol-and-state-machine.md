# Phase 12.4 协议与状态机说明

## 1. 任务类型与范围
| 类型 | 语义 | 适用场景 |
|---|---|---|
| `FLUSH_PENDING` | 执行开始时冻结全部合规待传及到期重试目标，不含历史已确认及隔离记录 | 默认「同步全部待传日志」 |
| `RECONCILE_RETAINED` | 分页提交本机保留日志最小引用，仅补传服务端证实缺失且允许恢复的项目 | 高权限「核对并补传保留期日志」 |

设备目标选择支持 `single`、`selected`、`department`、`extension_version`、`all_authorized`；事件筛选支持 `[occurredFrom, occurredTo)` UTC 半开区间与 `workflowIds`。

## 2. 状态转换与互斥计数
目标状态：`queued` → `leased` → `running` → `succeeded` / `empty` / `partial` / `failed`。
- 等待原因：`paused_busy`、`retry_wait`
- 终止状态：`cancelled`、`expired`、`unsupported`、`revoked`
- 并发保护：服务端以 `UNIQUE PARTIAL INDEX (organization_id, installation_id) WHERE status IN ('leased','running')` 保证单设备至多一个活跃执行者；全局/组织并发由数据库 `sync_global_leases` 表保护。
- 租约：默认 5 分钟，剩余不足 2 分钟时在批次边界续租，绝不超过命令 TTL。

## 3. 互斥五分组看板口径
`frozenTargetCount = unclaimed (queued+retry_wait) + waitingIdle (paused_busy) + syncing (leased+running) + completed (succeeded+empty) + failed (failed+partial+cancelled+expired+unsupported+revoked)`。
`cumulativeClaimedCount` 作为独立辅助指标展示，不进入互斥合计。

## 4. 关键错误码与 HTTP 语义
- `204`：无待执行任务（仅更新 `lastSuccessfulPollAtMs`，不改写 `lastSyncedWindowKey`）。
- `409 IDEMPOTENCY_KEY_CONFLICT`：同幂等键不同内容。
- `409 PREVIEW_STALE_OR_CHANGED`：预览已失效或目标集合漂移。
- `409 STALE_LEASE_GENERATION`：旧租约迟到写入被拒绝。
- `409 FINISH_CONTENT_CONFLICT`：终态回执内容与已提交事实冲突。
- `429` + `Retry-After`：全局/组织并发限流或设备未结束任务达上限。

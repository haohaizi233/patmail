# Phase 12.4 插件忙闲协调与崩溃恢复规则

## 1. 状态维度（独立建模）
- `businessState`：`INITIALIZING | UNKNOWN | RECOVERING | RUNNING | BUSY | WAITING_USER | IDLE`
- `syncState`：`IDLE | POLLING | SYNCING | PAUSED_BUSY | PAUSED_AUTH | OFFLINE | DISABLED`
- `connectivity`：`ONLINE | OFFLINE | UNKNOWN`
- `policyEligibility`：布尔值，受本地总开关、组织策略及认证状态约束

## 2. 放行矩阵
| 业务状态 | `canPoll` | `canStartBatch` |
|---|---|---|
| `INITIALIZING / UNKNOWN / RECOVERING` | 否 | 否 |
| `RUNNING / BUSY / WAITING_USER` | 否 | 否 |
| `IDLE` 连续不足 120 秒 | 否 | 否 |
| `IDLE` 连续达到 120 秒 | 网络可用、策略允许且 `syncState=IDLE` | 持有效租约或 `syncState=IDLE` 时允许 |

## 3. 跨上下文与抗僵尸锁设计
- 活动键：`${contextInstanceId}:${kind}:${id}`，附单调 `generation` 与释放墓碑表 `releasedTombstones`，避免双页面并发、嵌套、重复终态与乱序晚到 start 误清或复活。
- `workflow.opened` 仅表示访问，不占用运行态。
- 租约到期或 SW 重启后先进入 `UNKNOWN`（probing），仅当上下文确认断开超过 `probeTimeoutMs`（默认 15s）或超过 `maxStaleRecoveryMs`（默认 300s）才清理，防止节流误判空闲或永久僵尸锁。
- 后台提供只读诊断入口 `activity-diagnostics`（`activeRecords`、`unknownProbingCount`、`staleRecoveryEligibleKeys`）。

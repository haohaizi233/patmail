# TelemetryEventV1 统一事件契约

定义源码：[`patmail-extension/src/telemetry/contracts/events.ts`](../../patmail-extension/src/telemetry/contracts/events.ts) 与 [`patmail-telemetry-server/app/schemas/telemetry.py`](../../patmail-telemetry-server/app/schemas/telemetry.py)。

## 1. 核心字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `schemaVersion` | `1` | 固定协议版本号 |
| `eventId` | `string` | 全局唯一事件 ID（用于幂等去重） |
| `installationId` | `string` | 扩展安装实例 ID |
| `sequence` | `number` | 单事务原子递增序列号 |
| `occurredAt` | `string` | ISO 8601 UTC 时间戳 |
| `eventType` | `TelemetryEventType` | 事件类型（工作流 / 节点 / 业务单元 / API / WAL / AI / 下载 / 同步） |
| `severity` | `debug \| info \| warning \| error \| critical` | 严重级别 |
| `source` | `extension \| background \| desktop` | 事件来源 |
| `release` | `object` | 版本、浏览器主版本、兼容目标（`chrome108` / `chrome114+`） |
| `actor` | `object?` | 伪匿名用户 ID、部门 ID、角色 ID |
| `workflow` | `object?` | `workflowId`、`categoryId`、`runId`、`parentRunId`、`attemptId` |
| `trace` | `object?` | `traceId`、`spanId`、`parentSpanId`、`requestId`、`stepId`、`capabilityId` |
| `outcome` | `object?` | 状态、耗时、错误码、错误分类、确定性、`sideEffectState` |
| `metrics` | `Record<string, number>?` | 数值指标（上限 24 项） |
| `attributes` | `Record<string, string \| number \| boolean>?` | 白名单属性（上限 32 项） |

## 2. 状态枚举（12 种）

`started`、`running`、`success`、`partial_success`、`failed`、`cancelled`、`interrupted`、`blocked`、`unknown`、`waiting_for_confirmation`、`recovered`、`skipped`。

## 3. 安全限制

- 单事件最大 `8 KB`，字符串最大长度 `256`。
- 严禁记录 Cookie、Authorization、Token、API Key、密码、邮件正文、附件、专利正文及动态 URL 查询参数。
- 源头、本地落盘前、上传前、服务端接收时均执行白名单与敏感值检查；命中敏感规则的异常事件将被永久隔离拒绝。

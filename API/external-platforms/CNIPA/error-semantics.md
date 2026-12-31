# CNIPA 错误与业务状态语义

| 来源 | HTTP | 业务 `code` | 样例 `message` / `msg` | PatMail 错误分类 | 处理动作 |
| --- | --- | --- | --- | --- | --- |
| `api` | `401` | `401` | `Not Authenticated` | `manual_intervention` (`AUTH_REQUIRED`) | 暂停队列，提示重新登录 `interactive` |
| `api` | `400` | `400` | `<sqh>无应缴费!` | 非失败（业务空结果 `NO_PAYABLE_RECORD`） | 标记无应缴记录，绝不标为已缴 |
| `api` | `400` | `939016` | `业务类型错误` | `non_retryable` (`INVALID_APPLICATION_NUMBER`) | 记录失败，不重试 |
| `cpquery` | `200` | `999998` | `警告：您无权访问相关资源，请停止你的操作！` | `manual_intervention` (`PERMISSION_DENIED`) | 暂停或标记权限受限，禁止重试绕过 |
| `cpquery` | `200` | `910400` | `调用ES检索引擎微服务时，发生异常！` | `retryable` (`UPSTREAM_ERROR`) | 有限退避重试（上限 2 次） |
| 任意 | `429` | — | — | `manual_intervention` (`RATE_LIMITED`) | 暂停队列，提示人工稍后继续 |
| 任意 | `403` | — | — | `manual_intervention` (`FORBIDDEN_OR_CHALLENGE`) | 暂停队列，禁止规避 |
| 任意 | `200` | 非 `200` / 缺失 | — | `UNKNOWN` (`UNKNOWN_BUSINESS_CODE`) | 标记解析/业务未知，绝不判定正常 |

## Annuity-R 补充分页与冷却契约（2026-12-31）

- **业务码归一化**：同时兼容数字与字符串形式业务码（如 `200`/`"200"`、`401`/`"401"`、`999998`/`"999998"`）。
- **四层解码**：HTTP 状态 → 业务 `code` → 响应 schema（`fyxx` 必须同时具备 `yingjiaofei`/`yijiaofei` 且非全 `null`；`sqxx` 非 200 不得单凭本地推断专利类型冒充成功）→ 数组逐元素有效性与未知状态统计。
- **未知状态与坏行**：存在未识别支付状态（非部分/未缴/费足/已缴）或畸形行时，绝不得判定为 `no_payable_record`、`all_paid` 或 `no_record`；`PARTIAL` 与已确认风险并存。
- **`Retry-After` 下限**：`interactive` 与 `cpquery` 四个只读执行入口均解析 delta-seconds 与 HTTP-date 两种格式。服务端要求的正等待时间作为绝对下限，绝不被本地 `maxBackoffMs`（30s）截断；超过长等待阈值（60s）时任务安全暂停并持久化 `nextEligibleAt`。

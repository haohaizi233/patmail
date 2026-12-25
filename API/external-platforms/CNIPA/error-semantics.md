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

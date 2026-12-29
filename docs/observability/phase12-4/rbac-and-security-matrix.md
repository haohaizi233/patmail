# Phase 12.4 权限矩阵与安全约束

## 1. RBAC 权限矩阵
| 权限 | `enterprise_manager` | `department_manager` | `developer` | `system_admin` | `auditor` |
|---|:---:|:---:|:---:|:---:|:---:|
| `remote_sync:summary:read` | ✓ | ✓ | ✓ | ✓ | ✓ |
| `remote_sync:devices:read` | ✗ | ✓（仅本部门） | ✓ | ✓ | ✓ |
| `remote_sync:create_single` | ✗ | ✗ | ✓ | ✓ | ✗ |
| `remote_sync:create_batch` | ✗ | ✗ | ✗ | ✓ | ✗ |
| `remote_sync:create_org_all` | ✗ | ✗ | ✗ | ✓ | ✗ |
| `remote_sync:reconcile` | ✗ | ✗ | ✗ | ✓ | ✗ |
| `remote_sync:cancel` | ✗ | ✗ | ✓ | ✓ | ✗ |
| `remote_sync:retry` | ✗ | ✗ | ✓ | ✓ | ✗ |
| `remote_sync:export` | ✗ | ✗ | ✗ | ✓ | ✓ |

## 2. 安全边界
- 所有管理端写操作强制鉴权 + `Idempotency-Key` + 原因脱敏校验（拒绝密码/令牌/敏感正则）+ `extra="forbid"`。
- 终端侧所有操作均从 Bearer 凭证推导 `organization_id` 与 `installation_id`，忽略请求体伪造身份。
- 禁止任意 URL、脚本、SQL、Shell、页面操控、插件更新或清除日志指令。
- 导出 CSV 实施公式注入转义（`=`, `+`, `-`, `@`, `\t` 前置单引号）并仅输出脱敏终端 ID。

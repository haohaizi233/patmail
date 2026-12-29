# 03 API 契约、数据库迁移与运维 CLI

## 数据库迁移

- 迁移文件：`patmail-telemetry-server/migrations/020_phase12_5_account_identity.sql`
- 运行时幂等建表/加列：`patmail-telemetry-server/app/core/database.py` (`init_schema`)，兼容 SQLite 与 PostgreSQL 16。
- 新增表：`identity_sources`、`telemetry_accounts`、`account_subject_bindings`、`account_installations`、`external_department_mappings`、`department_observations`、`account_department_history`、`identity_observation_receipts`、`event_attributions`、`business_outcome_facts`、`identity_revisions`。
- 增量列：`departments`、`workflow_runs_v2`、`workflow_runs`、`sync_commands`、`sync_command_targets`。

## 新增/扩展 API

| 方法与路径 | 鉴权 | 关键语义 |
|---|---|---|
| `POST /api/v1/telemetry/identity/observations` | 设备 Bearer | 幂等批量上报身份观测与部门观测；`OBSERVATION_CONFLICT` / `SUBJECT_REF_REBIND_DENIED` 返回 409 |
| `GET /api/v1/analytics/account-coverage` | `accounts:read` 或 `metrics:read` | 返回活跃账号、活跃终端、识别率、核验记录、唯一成果与 `dedupCapability` |
| `GET /api/v1/analytics/accounts` | `accounts:read` | 分页账号列表，按授权业务部门裁剪（不泄露越权 `currentDepartmentId`） |
| `GET /api/v1/analytics/accounts/{accountId}` | `accounts:read` | 单账号详情；非管理员不返回 `installations` 列表 |
| `GET /api/v1/analytics/department-tree` | `accounts:read` 或 `metrics:read` | 组织树，父节点按去重集合并集计算 |
| `GET /api/v1/admin/identity/issues` | `identity:issues:read` | 查看异常归属汇总与同时间部门冲突 |
| `POST /api/v1/admin/identity/resolutions` | `identity:resolutions:write` | 支持 `register_source` / `register_department` / `bind_department` / `revert_revision`，带 `previewOnly` 与 `idempotencyKey` |

## 运维与核验命令

```bash
cd patmail-telemetry-server
python -m app.cli identity-audit --org-id <ORG_ID>
python -m app.cli rebuild-projections --org-id <ORG_ID> --dry-run
python -m app.cli rebuild-projections --org-id <ORG_ID> --verify-only
```

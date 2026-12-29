# 05 账号/部门范围远程同步与 RBAC 矩阵

## 目标选择器扩展

- 保留旧字段 `department`（UI 语义为“设备登记部门”），不改变历史命令口径。
- 新增 `account`、`accounts`、`business_department`（含 `includeDescendants`），要求创建人分别具备 `remote_sync:create_account`、`remote_sync:create_business_dept`。
- 服务端按安装实例去重冻结 `sync_command_targets.identity_scope_json`：
  - `{ "scopeVersion": 1, "match": "any_clause", "clauses": [{ "subjectRef", "bindingVersion", "departmentObservationRefs", "fromInclusive", "toExclusive" }] }`
- 设备领取时必须携带 `supportedCapabilities: ["identity_scope_v1"]`；缺失该能力的目标自动标为 `unsupported`（原因：`client_missing_identity_scope_v1`），严禁降级为全机同步。
- 批次摄取与保留期对账均逐条校验 `identityScope`，越界请求整批拒绝 `400 COMMAND_IDENTITY_SCOPE_VIOLATION`，零写入、零证明增量、零他号存在性泄露。

## RBAC 权限矩阵

| 角色 | 新增权限 | 默认禁止 |
|---|---|---|
| `enterprise_manager` | `accounts:read` | 实名/别名字典、修订写、远程任务创建 |
| `department_manager` | `accounts:read`（严格裁剪至授权业务部门） | 越部门活动、当前部门泄露、安装列表、修订写 |
| `account_viewer` | `accounts:read`, `accounts:alias:read` | 跨范围活动、设备列表、远程任务 |
| `system_admin` | 全部账号/治理/账号与部门同步权限 | 不自动从知易通角色映射 |
| `auditor` | `accounts:read`, `identity:issues:read` | 修订写、远程任务创建 |

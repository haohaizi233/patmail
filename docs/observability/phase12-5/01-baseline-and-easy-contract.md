# 01 基线与知易通（EASY）会话契约

## 基线信息

- 仓库编写基线 SHA：`fb93c24053794f18557a5ad5394586d42a2f3f8d`
- 开发分支：`feat/phase12-5-account-identity`
- 目标：在既有离线优先遥测体系上实现知易通账号统一归属、跨设备去重、部门自动识别与变更历史、以及按账号/业务部门的远程同步范围控制。

## 现有复用入口与本轮改造

| 模块路径 | 现状事实 | 本轮改造 |
|---|---|---|
| `patmail-extension/src/api/session.ts` | `SessionService` 从 `Login.ashx?Call=GetUserModel` 提取 `user_id`、`Name`、`user_name`、`dept_name`、`dept_full_name`、`UserRole` | 补充可选 `deptId`（严格 GUID 校验），保留 `IsLogin`、`Result===false`、短 HTML、超时与 `generation` 防过期逻辑 |
| `patmail-extension/src/shared/connection.ts` | 已有 `easySystemKey(origin)`、`EasyConnectionController`、`connectionVersion`、`accountOffer`、`lastOperatorId` | 仅读取已确认 `operatorId` 与 `easyOrigin`；`lastOperatorId`/`accountOffer` 严禁作为归属依据 |
| `patmail-extension/src/workflow/runtime/{lifecycle-events,execution-runtime}.ts` | 业务中立运行时，无遥测依赖 | 新增业务中立 `WorkflowIdentitySnapshot` 与 `registerIdentitySnapshotProvider()`，不在 21 个工作流逐个硬编码身份 |
| `patmail-extension/src/telemetry/identity/*` | 新增模块 | `contracts.ts`、`subject-key.ts`、`department-resolver.ts`、`identity-manager.ts` |
| `patmail-extension/src/telemetry/persistence/indexed-db.ts` | DB v2 | 升级为 DB v3：新增 `identity_bindings`、`department_observations`、`identity_outbox`、`by_subject_status_seq` 索引、`matchesIdentityScope`、`quarantineForOrgChange` |
| `patmail-telemetry-server/app/repositories/identity_repo.py` | 新增 | 独立身份观测通道、并发 upsert、不可变 `subjectRef` 绑定、部门历史区间与冲突检测、人工修订审计/回滚 |
| `patmail-telemetry-server/app/repositories/account_analytics_repo.py` | 新增 | 账号覆盖率、列表、详情、组织树父子集并集去重、跨设备业务成果去重与首核验归属 |
| `patmail-telemetry-server/app/repositories/remote_sync_repo.py` | Phase 12.4/12.4-R | W0 边界反例修复 + `account`/`accounts`/`business_department` 目标与逐设备冻结 `identityScope` + `identity_scope_v1` 能力协商 |

## 字段存在性与现场待核验状态

| 字段/接口 | 文档/代码状态 | 现场状态 | 缺失策略 |
|---|---|---|---|
| `GetUserModel.UserModel.user_id` | 已确认 GUID 格式，已复用 | 代码已适配 | 非法/全零/缺失 -> `unknown` |
| `GetUserModel.UserModel.dept_id` | 适配器已预留可选提取 | **PENDING_FIELD** | 回退 `GetTreeUser`/`LoadDeptTree` 精确匹配 |
| `Common.ashx / GetTreeUser + LoadDeptTree` | `DepartmentResolver` 已实现 `TreeType`、环路、孤儿节点、多父节点保护 | **PENDING_FIELD** | 节点类型错误/孤儿 -> `unassigned`；多父/环路/仅短名 -> `ambiguous` |
| `dept_full_name` | 仅作全路径候选（`pending_review`） | 已实现 | 不作为自动权限或定向同步依据 |
| 信任级别 | 来自已登记终端的会话观测，不等于后端强认证 | 明确标注 | 不得据知易通角色自动授予管理后台权限 |

# PatMail 可观测性数据对账与投影重建 Runbook

## 1. 对账接口与权限

- API：`GET /api/v1/reconciliation`（支持 `from`、`to`、`workflowId`、`installationId`、`measurementVersion`、`metricId`、`businessUnit`）
- 权限：仅限 `system_admin`、`developer`、`auditor`（`reconciliation:read`），`enterprise_manager` 与 `department_manager` 返回 `403`，安装终端 Token 返回 `401`。
- 每次查询与重建均写入 `security_audit_logs`。

## 2. CLI 对账与重建命令

在 `patmail-telemetry-server` 目录下执行：

```powershell
# 只读对账（JSON 输出，存在漂移返回退出码 2）
python -m app.cli reconcile --org-id org-default

# 仅校验运行投影与原始事件是否一致
python -m app.cli rebuild-projections --org-id org-default --verify-only

# 预览待重建数量（不写库）
python -m app.cli rebuild-projections --org-id org-default --dry-run

# 按工作流与时间范围幂等重建（不删除原始事件）
python -m app.cli rebuild-projections --org-id org-default --workflow-id billing --date-from 2026-12-01T00:00:00Z
```

## 3. 常见差异排查

1. **`projectionDriftCount > 0`**：先运行 `--dry-run`，确认后执行 `rebuild-projections`，随后再次执行 `reconcile` 验证 `consistent: true`。
2. **`missingBusinessUnitEvents > 0`**：说明存在未携带 `businessUnit` 的历史/旧版客户端事件，系统保留为 `unknown_unit`，严禁手工修改原始事件伪造新单位。
3. **`incompatibleMeasurementVersions > 0`**：排查是否存在异常版本上报；确认版本变更时在管理看板按 `(businessUnit, measurementVersion)` 分开解读。
4. **`missingTerminalRuns > 0`**：可能是终端异常退出或尚未同步完成；结合 `lastDataSyncedAt` 与终端健康状态判断是否属于正常午休延迟。

## 4. 独立运行终态对账与快照一致性（Phase 10.3-R2 / R602 & R603）

- 服务端 `reconciliation.py` 使用单一事实来源 `TERMINAL_STATUSES` / `STATUS_RANK` 与 `reduce_workflow_run_from_events()` 独立归约原始事件，并与 `workflow_runs_v2` 逐字段比对：
  - `RUN_STATUS_MISMATCH`
  - `RUN_COMPLETENESS_MISMATCH`
  - `RUN_WORKFLOW_MISMATCH`
  - `RUN_START_TIME_MISMATCH`
  - `RUN_COMPLETION_TIME_MISMATCH`
  - `RUN_ERROR_COUNT_MISMATCH`
  - `DUPLICATE_RUN_PROJECTION`
  - `INVALID_TERMINAL_TRANSITION`
- **范围一致性**：`measurementVersion`、`metricId`、`businessUnit` 过滤器在预期集与实际投影集两侧对称生效，避免“仅含 v2 数据时筛选 v1 误报 `MISSING_OPERATION`”。
- **跨天闭包与快照水位**：对账按 `[startInclusive, endExclusive)` 加载匹配实体所需的前置/后续事件及关联 `business_operation_states`；PostgreSQL 下启用 `REPEATABLE READ READ ONLY` 事务快照与 `received_at <= watermark`，防止并发 ingestion 引起误报。
- **定向恢复**：确认诊断中的 `expected` / `actual` / `recoveryAction` 后，执行 `rebuild-projections` 或 `POST /api/v1/measurements/reclassify` 恢复，严禁直接修改历史原始事件。

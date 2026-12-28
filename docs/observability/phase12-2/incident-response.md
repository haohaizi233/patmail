# PatMail Phase 12.2 — 故障应急处置手册

1. **服务/数据库不可用**：先检查 `/healthz`、`/readyz` 与 `/api/v1/ops/health` 中的 `database.connected` 及 `database.pool`；确认 PostgreSQL 存活后再重启 uvicorn。
2. **投影漂移告警（`projection_drift_detected`）**：先执行只读 `python -m app.cli reconcile --org-id <org>` 与 `rebuild-projections --dry-run`，核对是否落在已归档时间窗（`archivedExtraRunCount`），严禁未核验直接重建生产投影。
3. **策略应用失败（`policy_apply_failure`）**：在管理后台检查失败终端 `last_error` 与 `applied_revision`，必要时调用 `POST /api/v1/policies/{id}/rollback` 回滚至上一稳定版本。
4. **磁盘空间不足（`disk_space_low`）**：先运行 `retention-dry-run` 评估体积，清理过期临时备份与日志轮转，禁止直接删除未归档业务事件。

# PatMail Phase 12.2 — 数据留存与归档保护

- **只读试算入口**：`python -m app.cli retention-dry-run --org-id <org>` 与 `GET /api/v1/admin/retention/dry-run`。
- **保护对象**：严禁自动清理审计日志（`policy_audit_logs`）及本地未确认/待传/传输中/隔离事件。
- **归档感知对账**：`reconcile_raw_vs_projections()` 读取 `retention_archive_manifests`（`table_name='telemetry_events'`, `status='active'`）。位于已核验归档时间窗内的无原始事件历史运行归类为 `ARCHIVED_RAW_EVENTS_RUN`（`INFO`），不计入 `extraRunCount` 或 `projectionDriftCount`；窗外缺失仍严格报 `EXTRA_RUN`（`ERROR`）。

# PatMail Phase 12.2 — SQL 与索引治理策略

- **核心约束**：PostgreSQL 上禁止新增前导列为 `(organization_id, started_at_us)` 的竞争索引，确保 `test_phase10_3r52f_pg16_explain.py` 中 `idx_runs_v2_org_started_us` 稳定命中。
- **迁移时机**：因新鲜 PostgreSQL 库中 `started_at_us` / `last_occurred_at_us` 由 `Database.ensure_phase10_3r52f_schema()` 补齐，全部 Phase 12.2 维度索引统一在 `Database.ensure_phase12_2_schema()` 中幂等创建，而非写入 `017_*.sql`。
- **通用索引（PG + SQLite）**：
  - `idx_runs_v2_org_wf_started_us (organization_id, workflow_id, started_at_us)`
  - `idx_runs_v2_org_dept_started_us (organization_id, department_id, started_at_us)`
  - `idx_runs_v2_org_ver_started_us (organization_id, extension_version, started_at_us)`
  - `idx_runs_v2_org_inst_started_us (organization_id, installation_id, started_at_us)`
  - `idx_biz_ops_org_last_wf_outcome (organization_id, last_occurred_at_us, workflow_id, effective_outcome)`
  - `idx_biz_ops_org_inst_run (organization_id, installation_id, run_id)`
- **SQLite 专用覆盖索引**：`idx_runs_v2_p122_analytics` 与 `idx_biz_ops_p122_cover`（前导列 `(organization_id, installation_id, run_id)`，消除 `versions_28d` 嵌套循环全扫）。
- **验证方式**：`EXPLAIN QUERY PLAN`（SQLite）、`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`（PG18）、`test_phase10_3r52f_pg16_explain.py`。

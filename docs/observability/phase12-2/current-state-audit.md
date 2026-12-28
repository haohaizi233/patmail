# PatMail Phase 12.2 — 现状审计（Current-State Audit）

> 审计基线 Git SHA：`90f9b7d843e10bcc242ee1cef5b5f9ae277bca6e`（`main`）
> 审计时间：2026-12-28
> 审计方式：基于仓库真实代码只读核查（无猜测、无虚构）

---

## 1. 当前实时写入链路

- **入口**：`POST /api/v1/telemetry/events/batch`（[main.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/main.py)）。
- **认证与限流保护**：安装终端 Bearer Token 校验（`verify_credential`）→ 有界请求体读取（`read_body_bounded`）→ 有界 gzip 解压（`decompress_gzip_bounded`）→ Pydantic `BatchRequest` 校验 → `max_batch_events` 上限（HTTP 413）。
- **业务与投影写入**：`TelemetryRepository.ingest_batch()` 在单事务内：
  1. 写入 `telemetry_batches`（记录 `received_at_us`、`sync_trigger`、`queue_remaining`）。
  2. 幂等写入 `telemetry_events`（含 `occurred_at_us`、`received_at_us`、`error_fingerprint`、目录身份字段与资格标记）。
  3. 增量更新读投影：`workflow_runs_v2`、`business_operation_states`、`error_fingerprints_v2`。
  4. 拒收事件写入 `telemetry_rejected_events`（`permanent` / `reason_code` / 安全元信息）。
- **缺口**：尚无 `sync_session_id`、`root_trigger`、`parent_sync_session_id`、`retry_of_session_id`、`cohort_high_water_seq` 及独立于业务事件队列的 ACK 后同步回执表。

---

## 2. 当前后台统计读取链路

- **分析仓储**：`AnalyticsRepository`（[analytics_repo.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/repositories/analytics_repo.py)）。
- **通用运行列表**：`TelemetryRepository.list_runs()`（[telemetry_repo.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/repositories/telemetry_repo.py)）。
- **时间边界与权限**：统一使用 `ReportTimeRange`（默认 `Asia/Shanghai` 半开区间 `[from, to)`）和 `TenantScope`（强制 `organization_id` 与部门交集）。
- **动态目录**：`_load_catalog_map()` 动态合并 `measurement_catalog` 与 `workflow_catalog`，无硬编码工作流 ID 列表。

---

## 3. 各核心 API SQL 数量与数据读取量（优化前）

| API | 关键查询函数 | 核心表扫描方式 | SQL 次数 | 数据读取特征 |
| --- | --- | --- | --- | --- |
| `GET /api/v1/analytics/overview` | `get_analytics_overview` → `_fetch_runs_and_ops` (×2) | 当前期 + 对比期各拉取一次全量 `workflow_runs_v2` 与 `business_operation_states` | ~9 次 | **全量加载**两期全部运行与业务事实到 Python 字典列表 |
| `GET /api/v1/analytics/trends` | `get_trends` → `_query_trends_sql` | Phase 12.1 已下推 SQL `GROUP BY`（`telemetry_batches` 仍全量拉取按时间过滤） | 3~4 次 | 趋势主序列已聚合；上传批次序列未加 `received_at_us` 下推 |
| `GET /api/v1/analytics/activity-heatmap` | `get_activity_heatmap` → `_query_heatmap_sql` | Phase 12.1 已下推 SQL `GROUP BY` | 1 次 | 仅返回 ≤168 格 |
| `GET /api/v1/analytics/workflow-ranking` | `get_workflow_ranking` → `_fetch_runs_and_ops` | 当前期全量拉取 `workflow_runs_v2` 与 `business_operation_states`；对比期已 `GROUP BY workflow_id` | ~5 次 | **高内存消耗**：Python 内按工作流分桶、排序求 P50/P95 |
| `GET /api/v1/analytics/departments` | `get_department_analytics` → `_fetch_runs_and_ops` | 全量拉取 `workflow_runs_v2` 与 `business_operation_states` | ~4 次 | Python 内 `O(D×W×N)` 构造部门×工作流矩阵 |
| `GET /api/v1/analytics/versions` | `get_version_comparison` → `_fetch_runs_and_ops` | 全量拉取 `workflow_runs_v2`、`business_operation_states`、`telemetry_events` 错误行 | ~4 次 | **最慢接口**：Python 内 `O(W×N)` 构造版本×工作流回归矩阵并重复算分位数 |
| `GET /api/v1/workflow-runs` | `TelemetryRepository.list_runs` | `SELECT * FROM workflow_runs_v2 WHERE ... ORDER BY started_at_us DESC` **无 LIMIT** | 1 次 | 全量拉取到 Python 后过滤 `weekday`/`hour`/`run_group` 并切片 |

---

## 4. Python 内存聚合热点

1. `_fetch_runs_and_ops()`：在 `overview`（×2）、`workflow-ranking`、`departments`、`versions`、`efficiency` 中将 10 万行运行与 10 万行业务事实完整物化为 Python `dict` 列表。
2. `get_workflow_ranking()`：对每个工作流在 Python 中收集全部 `duration_ms` 并排序求 P50/P95。
3. `get_version_comparison()`：在 Python 中对每个 `(workflow_id, version)` 反复扫描 `by_ver` 列表并计算分位数（`O(W×N)`），同时遍历 `op_rows` 过滤 `run_keys`。
4. `get_department_analytics()`：在 Python 中按 `(department_id, workflow_id)` 嵌套过滤 `rows`。
5. `TelemetryRepository.list_runs()`：拉取全量 `SELECT *` 行后在 Python 中做 `run_group` 分类、`weekday`/`hour` 过滤与分页切片，无 Keyset Cursor 支持。

---

## 5. 当前数据库索引盘点

已存在迁移 `001` ~ `016` 及 `Database.ensure_*()`：

- `workflow_runs_v2`：
  - `idx_runs_v2_org_started_us (organization_id, started_at_us)`（**PG16 EXPLAIN 门禁依赖此索引名，禁止在 PG 上创建同前导列重复索引**）
  - SQLite 专用覆盖索引 `idx_runs_v2_analytics_cover`（Phase 12.1 添加）
- `business_operation_states`：
  - `idx_biz_ops_org_unit`
  - `idx_biz_ops_org_wf_time`
  - `idx_biz_ops_org_run`
  - `idx_biz_ops_org_last_us`
  - `idx_biz_ops_org_wf_last_us`
- `telemetry_events`：
  - `idx_events_org_inst_wf_op_metric`
  - `idx_events_org_wf_time`
  - `idx_events_org_eligibility`
  - `idx_events_org_cat_time`
  - `idx_events_org_occurred_us`
  - `idx_events_org_type_occurred_us`
  - `idx_telemetry_events_org_err_fp`
  - `idx_telemetry_events_org_received_us`
- `telemetry_batches`：
  - `idx_batches_org_received_us`
  - `idx_batches_org_received_at`
- `telemetry_rejected_events`：
  - `idx_rejected_events_org_received_us`
  - `idx_rejected_events_org_inst_received_us`

**缺失维度索引**：
- `workflow_runs_v2 (organization_id, workflow_id, started_at_us)`
- `workflow_runs_v2 (organization_id, department_id, started_at_us)`
- `workflow_runs_v2 (organization_id, extension_version, started_at_us)`
- `workflow_runs_v2 (organization_id, installation_id, started_at_us)`
- `business_operation_states (organization_id, last_occurred_at_us, workflow_id, effective_outcome)`
- SQLite 专用全分析覆盖索引（含 `workflow_id`/`department_id`/`extension_version`/`category_id` 及 `business_operation_states` 覆盖索引）

---

## 6. 当前数据库连接模型

- **PostgreSQL**（[database.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/core/database.py)）：每次 `transaction()` 均调用 `psycopg2.connect(...)` 新建 TCP 连接并在结束时关闭，**无连接池**，在高并发查询或 700 终端集中上传时连接建立开销显著。
- **SQLite**：使用 `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;`，未设置 `synchronous=NORMAL` / `temp_store=MEMORY` / `cache_size`。

---

## 7. 当前同步 ACK 生命周期

- 扩展 `scheduler.ts` 在发送批次前读取 `preCounts = await store.getCounts()` 计算 `queueRemaining`（**发送前快照**，非 ACK 提交后最终队列状态）。
- `settleBatch()` 本地提交 ACK 后，**未向服务端发送独立的轻量 post-ACK 同步会话回执**。
- 失败重试时调用 `runSync('retry')` 会把 `effectiveBatchTrigger` 设为 `'retry'`，**丢失原始 `rootTrigger`（如 `manual -> retry` 与 `scheduled -> retry` 无法区分）**。
- 同步期间新产生的事件可能混入“队列总数是否为 0”的判断，缺乏**固定目标样本水位（`cohortHighWaterSeq`）**。

---

## 8. 当前策略版本与窗口绑定机制

- `/api/v1/telemetry/config` 当前硬编码返回 `windowStart: "12:00"`, `windowEnd: "14:00"`, `timezone: "Asia/Shanghai"`，未读取组织已发布的动态遥测策略。
- `deploy/observability/pilot.py` 默认使用 `_shanghai_window_bounds(target_date, "12:00", "14:00")`，未自动绑定实际生效策略版本与窗口。
- 缺乏统一的 `WindowDefinition` 领域模型（服务端与扩展端各自校验半开区间 `[start, end)`）。

---

## 9. 数据量长期增长与保留风险

- 目前尚无服务端数据保留生命周期 dry-run 评估工具和 `retention_archive_manifests` 归档清单。
- 若未来清理过期原始事件，对账器可能将已正常归档的历史运行误判为 `EXTRA_RUN` 数据损坏。
- 缺乏只读历史异常复核 CLI（`inspect-history`）与结构化修复计划（`plan-repair`）。

---

## 10. 当前生产运维缺口

- 缺少平台自身低基数运行指标（HTTP P50/P95/P99、5xx、活跃请求、接入速率、DB 连接池状态、缓存命中率、最近备份验证时间）。
- 缺少可配置、支持去重/冷却/连续确认/自动恢复/静默/确认的告警规则引擎。
- 缺少按「采集质量 / 传输质量 / 投影质量 / 管理统计质量」分层的统一数据质量 API。
- 管理端右上角缺少告警通知入口，终端详情页尚未显式区分「发送前队列快照」与「ACK 提交后队列快照」。

---

## 11. 本阶段（Phase 12.2）实施范围

严格保留 Phase 12.0/12.1 已验收的所有底层协议、口径与功能，按 Milestone A → F 推进：
1. **Milestone A**：审计、确定性企业级数据生成器（Profile A/B/C/D）、独立真值账本、优化前基准采集。
2. **Milestone B**：PG 连接池、Migration 017 维度索引与新表、核心分析 SQL 下推（`overview`/`workflow-ranking`/`versions`/`departments`/`efficiency`/`list_runs`）、Keyset 分页、有界水位缓存、等价性验证。
3. **Milestone C**：百万事件规模、多用户并发、700 终端午间上传、读写混合负载、容量计算模型。
4. **Milestone D**：统一 `WindowDefinition`、动态策略窗口同步、同步会话与 `rootTrigger` 重试溯源、固定样本水位、post-ACK 轻量回执、增强 `pilot.py`。
5. **Milestone E**：分层数据质量模型、历史只读核查与保留 dry-run、平台自监控指标与 15 条可配置告警规则、前端最小侵入式集成。
6. **Milestone F**：故障注入演练、隔离备份恢复、合成第 22/50/100 工作流自动适配、Phase 12.2 CI 门禁与 24 份结构化工件、完整文档与测试机部署。

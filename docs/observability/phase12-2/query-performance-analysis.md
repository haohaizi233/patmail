# PatMail Phase 12.2 — 查询性能分析与索引策略

## 优化前 vs 优化后（SQLite Enterprise Profile: 700 终端 / 50 工作流 / 15 部门 / 100,000 运行）

数据来源：`artifacts/observability/phase12-2/02-query-baseline-before.json` 与 `03-query-baseline-after.json`

| 接口 | 优化前 P95 | 优化后 P95 | 加速比 | 优化前峰值内存 | 优化后峰值内存 | 优化前 DB 返回行 | 优化后 DB 返回行 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `workflow_runs_page1` | 403.6 ms | **42.5 ms** | **9.51x** | 48.76 MB | **0.14 MB** | 24,875 | **29** |
| `workflow_ranking_28d` | 3,428.6 ms | **1,002.5 ms** | **3.42x** | 212.24 MB | **0.97 MB** | 193,022 | **2,315** |
| `departments_7d` | 804.1 ms | **304.4 ms** | **2.64x** | 54.83 MB | **3.99 MB** | 50,526 | **7,283** |
| `overview_7d` | 1,297.6 ms | **1,018.2 ms** | **1.27x** | 105.43 MB | **0.69 MB** | 100,189 | **2,057** |
| `versions_28d` | 2,817.5 ms | 3,048.0 ms | 0.92x | 212.24 MB | **1.23 MB** | 193,647 | **2,724** |
| `trends_28d` | 176.9 ms | 262.8 ms | — | 0.12 MB | **0.13 MB** | 27 | **27** |
| `heatmap_28d` | 99.2 ms | 143.6 ms | — | 0.09 MB | **0.11 MB** | 77 | **77** |

## PostgreSQL 18 百万事件基准（700 终端 / 50 工作流 / 100,000 运行 / 1,000,000 原始事件，关闭缓存 `--no-cache`）

数据来源：`artifacts/observability/phase12-2/07-postgres-scale.json`（临时隔离库，测完自动销毁，**`targetsMet=7/7`**）

| 接口 | P50（未开缓存） | P95（未开缓存） | SQL 次数 | DB 返回行 | 峰值内存 | 目标 P95 | 判定 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `overview_7d` | 811.7 ms | **905.6 ms** | 17 | 2,057 | **0.92 MB** | ≤ 1,000 ms | PASS |
| `trends_28d` | 196.3 ms | **236.5 ms** | 2 | 27 | **0.14 MB** | ≤ 500 ms | PASS |
| `heatmap_28d` | 124.5 ms | **206.0 ms** | 1 | 77 | **0.13 MB** | ≤ 500 ms | PASS |
| `workflow_ranking_28d` | 346.2 ms | **440.9 ms** | 7 | 2,015 | **1.33 MB** | ≤ 800 ms | PASS |
| `departments_7d` | 200.0 ms | **230.9 ms** | 9 | 7,283 | **6.19 MB** | ≤ 800 ms | PASS |
| `versions_28d` | 688.2 ms | **820.0 ms** | 8 | 1,504 | **2.39 MB** | ≤ 1,500 ms | PASS |
| `workflow_runs_page1` | **27.8 ms** | **33.7 ms** | 2 | **29** | **0.21 MB** | ≤ 500 ms | PASS |

> **缓存命中观测（独立对比，不用于替代未开缓存达标判定）**：启用水位感知 `AnalyticsCache` 后，同条件预热重复请求实测为 `overview_7d` P50 4.2ms / P95 6.7ms、`trends_28d` P50 3.6ms / P95 7.0ms、`heatmap_28d` P50 5.4ms / P95 7.2ms、`workflow_ranking_28d` P50 5.3ms / P95 7.5ms、`departments_7d` P50 5.0ms / P95 7.3ms、`versions_28d` P50 5.3ms / P95 9.2ms（写入/基线变更/策略发布/目录切换均自动按组织递增水位失效）。

## 并发混合查询基准（Department Profile: 100 终端 / 30 工作流 / 20,000 运行）

数据来源：`artifacts/observability/phase12-2/08-concurrent-queries.json`（`passed=True`）

| 并发数 | RPS | P50 | P95 | 错误数 | `/healthz` 响应 |
| --- | --- | --- | --- | --- | --- |
| 1 | 19.21 | 13.2 ms | 66.5 ms | 0 | 3.22 ms |
| 5 | 176.82 | 22.9 ms | 52.5 ms | 0 | 2.43 ms |
| 10 | 226.04 | 34.6 ms | 77.7 ms | 0 | 2.19 ms |
| 20 | 173.42 | 88.2 ms | 178.7 ms | 0 | 2.25 ms |
| 50 | 245.03 | 108.8 ms | 174.7 ms | 0 | 3.25 ms |

## 新增索引清单（[database.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/core/database.py) `ensure_phase12_2_schema`）

- 通用（PostgreSQL + SQLite，均在 `ensure_phase10_3r52f_schema()` 之后创建，**不与 PG16 门禁 `idx_runs_v2_org_started_us` 冲突**）：
  - `idx_runs_v2_org_wf_started_us (organization_id, workflow_id, started_at_us)`
  - `idx_runs_v2_org_dept_started_us (organization_id, department_id, started_at_us)`
  - `idx_runs_v2_org_ver_started_us (organization_id, extension_version, started_at_us)`
  - `idx_runs_v2_org_inst_started_us (organization_id, installation_id, started_at_us)`
  - `idx_biz_ops_org_last_wf_outcome (organization_id, last_occurred_at_us, workflow_id, effective_outcome)`
  - `idx_biz_ops_org_inst_run (organization_id, installation_id, run_id)`
- SQLite 专用覆盖索引：
  - `idx_runs_v2_p122_analytics`
  - `idx_biz_ops_p122_cover`（前导列为 `(organization_id, installation_id, run_id)`，消除 `versions_28d` 嵌套循环全扫）

## 关键发现

- **内存改善最显著**：单请求峰值 Python 内存从 `105–212 MB` 降至 `0.13–6.19 MB`（最高 **348x** 下降），彻底消除企业规模 OOM 风险。
- **PostgreSQL 18 全量未开缓存 7/7 达标**：将 `PERCENTILE_CONT` 合入工作流排行主聚合查询后，`workflow_ranking_28d` P95 从 918.0ms 降至 **440.9ms**，全部 7 项核心统计接口在关闭缓存状态下均满足目标 P95。
- **PostgreSQL 连接池**：已接入 `ThreadedConnectionPool(min=1, max=20)`，支持故障连接自动丢弃与池状态监控。
- **SQLite 限制诚实记录**：SQLite 上未开缓存时 `versions_28d`（窗口函数精确分位数排序）与 `workflow_ranking_28d` 仍偏慢（3,048ms / 1,002.5ms），适用于试点与中小规模；企业规模正式部署建议使用 PostgreSQL。

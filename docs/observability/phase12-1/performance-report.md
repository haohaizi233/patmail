# PatMail Phase 12.1 Performance & Bundle Report

## Frontend Bundle Analysis (`patmail-observability-web/dist`)

Measured directly from Vite 6 production build output:

| Asset | Raw Size | Gzip Size | Notes |
|---|---|---|---|
| `index.js` (main entry) | `38.41 kB` | `13.90 kB` | Lean app shell & router |
| `vue-vendor.js` | `108.06 kB` | `42.11 kB` | Vue 3 + Vue Router |
| `echarts.js` | `662.07 kB` | `223.89 kB` | Tree-shaken `echarts/core` + `CanvasRenderer` (isolated chunk) |
| `OverviewPage.js` | `31.43 kB` | `11.08 kB` | Lazy-loaded |
| `TelemetryPolicyPage.js` | `24.47 kB` | `7.46 kB` | Lazy-loaded |
| `RunTracePage.js` | `22.56 kB` | `8.78 kB` | Lazy-loaded |

## Isolated Scale Benchmark (700 Terminals / 50 Workflows / 100,000 Runs / 100,000 Ops)

Executed via `python patmail-telemetry-server/scripts/bench_phase12_1_scale.py` (deterministic seed `20261228`, isolated temp SQLite DB, 5 untraced timed samples after warmup + separate `tracemalloc` pass per endpoint):

| Endpoint | Before SQL Pushdown (P50) | After SQL `GROUP BY` + Covering Index (P50) | After P95 | Peak Memory | Status |
|---|---|---|---|---|---|
| `overview_7d` | `1197.9 ms` | `2199.1 ms` | `6300.4 ms` | `103.81 MB` | Measured |
| `trends_28d` | `1290.4 ms` | **`163.5 ms`** | **`168.6 ms`** | **`0.12 MB`** | **PASS (< 800 ms)** |
| `heatmap_28d` | `1071.5 ms` | **`100.2 ms`** | **`114.1 ms`** | **`0.10 MB`** | **PASS (< 800 ms)** |
| `workflow_ranking_28d` | `2322.4 ms` | `2395.3 ms` | `2648.0 ms` | `213.93 MB` | Measured |
| `departments_7d` | `666.1 ms` | **`675.8 ms`** | **`707.1 ms`** | `53.71 MB` | **PASS (< 800 ms)** |
| `versions_28d` | `2791.4 ms` | `2903.2 ms` | `3653.5 ms` | `213.92 MB` | Measured |
| `workflow_runs_page1` | `375.0 ms` | **`393.7 ms`** | **`399.0 ms`** | `45.64 MB` | **PASS (< 800 ms)** |

Query plan (SQLite `EXPLAIN QUERY PLAN` recorded in `performance-baseline.json`): both `trends_28d` and `heatmap_28d` use covering index `idx_runs_v2_analytics_cover` (PostgreSQL 16 continues to use `idx_runs_v2_org_started_us` + `to_timestamp(...) AT TIME ZONE ?` server-side `GROUP BY`).

## Unverified Boundaries

Tracked honestly in `artifacts/observability/phase12-1/performance-baseline.json`:
- `scale_1m_raw_telemetry_events_not_run_locally`
- `postgresql_16_100k_scale_benchmark_pending_ci_or_dedicated_pg`

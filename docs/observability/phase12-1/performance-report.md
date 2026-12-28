# PatMail Phase 12.1 Performance & Bundle Report

## Frontend Bundle Analysis (`patmail-observability-web/dist`)

Measured directly from Vite 6 production build output:

| Asset | Raw Size | Gzip Size | Notes |
|---|---|---|---|
| `index.js` (main entry) | `33.71 kB` | `11.92 kB` | Lean app shell & router |
| `vue-vendor.js` | `108.06 kB` | `42.11 kB` | Vue 3 + Vue Router |
| `echarts.js` | `662.07 kB` | `223.89 kB` | Tree-shaken `echarts/core` + `CanvasRenderer` (isolated chunk) |
| `OverviewPage.js` | `29.86 kB` | `10.62 kB` | Lazy-loaded |
| `TelemetryPolicyPage.js` | `24.47 kB` | `7.46 kB` | Lazy-loaded |
| `RunTracePage.js` | `22.60 kB` | `8.80 kB` | Lazy-loaded |

## Isolated Scale Benchmark (700 Terminals / 50 Workflows / 100,000 Runs / 100,000 Ops)

Executed via `python patmail-telemetry-server/scripts/bench_phase12_1_scale.py` (deterministic seed `20261228`, isolated temp SQLite DB, 5 timed samples after warmup per endpoint):

| Endpoint | Before Optimization (P50) | After Column Projection + `include_ops=False` (P50) | After P95 | Speedup |
|---|---|---|---|---|
| `overview_7d` | `1554.1 ms` | **`1197.9 ms`** | `1248.7 ms` | `-23%` |
| `trends_28d` | `3079.9 ms` | **`1290.4 ms`** | `1377.7 ms` | `-58%` |
| `heatmap_28d` | `2781.0 ms` | **`1071.5 ms`** | `1097.9 ms` | `-61%` |
| `workflow_ranking_28d` | `3019.2 ms` | **`2322.4 ms`** | `2366.5 ms` | `-23%` |
| `departments_7d` | `884.9 ms` | **`666.1 ms`** | `673.1 ms` | `-25%` |
| `versions_28d` | `3679.4 ms` | **`2791.4 ms`** | `2810.0 ms` | `-24%` |
| `workflow_runs_page1` | `378.8 ms` | **`375.0 ms`** | `381.8 ms` | `-1%` |

## Unverified Boundaries

Tracked honestly in `artifacts/observability/phase12-1/performance-baseline.json`:
- `scale_1m_raw_telemetry_events_not_run_locally`
- `postgresql_16_100k_scale_benchmark_pending_ci_or_dedicated_pg`

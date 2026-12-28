# PatMail Phase 12.1 Performance & Bundle Report

## Frontend Bundle Analysis (`patmail-observability-web/dist`)

Measured directly from Vite 6 production build output (gzip level default):

| Asset | Raw Size | Gzip Size | Notes |
|---|---|---|---|
| `index.js` (main entry) | `33.71 kB` | `11.93 kB` | Lean app shell & router |
| `vue-vendor.js` | `108.06 kB` | `42.11 kB` | Vue 3 + Vue Router |
| `echarts.js` | `662.07 kB` | `223.89 kB` | Tree-shaken `echarts/core` + `CanvasRenderer` (isolated chunk) |
| `OverviewPage.js` | `28.54 kB` | `10.24 kB` | Lazy-loaded |
| `TelemetryPolicyPage.js` | `24.47 kB` | `7.46 kB` | Lazy-loaded |
| `RunTracePage.js` | `22.60 kB` | `8.80 kB` | Lazy-loaded |

## Unverified Large-Scale Boundaries

The following enterprise scale benchmarks were **NOT_RUN** locally and are tracked honestly in `artifacts/observability/phase12-1/performance-baseline.json`:
- `scale_100k_runs_not_run_locally`
- `scale_1m_events_not_run_locally`
- `scale_700_terminals_not_run_locally`

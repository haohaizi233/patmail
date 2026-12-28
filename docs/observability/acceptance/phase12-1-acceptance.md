# PatMail Phase 12.1 Acceptance Report

- **Starting Git SHA**: `460ff65a640900193e3c64b2771483bee980d72a` (Phase 12.0 baseline `1f9219d40ea5fa6eb990642ded35d5d67e3d426f`)
- **Date**: `2026-12-28`

| Verification Item | Status | Evidence / Notes |
|---|---|---|
| Frontend `vue-tsc --noEmit` | **PASS** | 0 TypeScript errors |
| Frontend Unit Tests (`pnpm test`) | **PASS** | 20/20 passed (includes `mergeInheritedQuery` `CLEAR_FILTER` semantics & RFC3339 timestamp range validation) |
| Frontend Production Build (`pnpm build`) | **PASS** | Built in ~2.8s; `index.js` 38.41 kB (13.90 kB gzip), `echarts` chunk isolated (223.89 kB gzip) |
| Backend `ruff check` & `ruff format --check` | **PASS** | 0 errors across `app` and `tests` |
| Backend `mypy` | **PASS** | 0 issues across 22 source files |
| Backend `pytest` (SQLite full suite + Phase 12.1) | **PASS** | Verified locally (see latest commit CI for PG16 dual-backend run) |
| Backend PostgreSQL 16 dual-backend CI run | **NOT_RUN** | Local environment lacks local PG16 service; `test_p1_drilldown_filter_parity_rbac_and_strict_query_validation` marked `@pytest.mark.dual_backend` |
| Phase 12.1 Browser E2E + Visual Regression | **PASS** | 27 screenshots (`1366×768`, `1440×900`, `1920×1080`), 0 console/page/overflow errors; `overviewInteractiveMs=1169ms` |
| Phase 12.1 Real-API Full-Stack E2E (schemaVersion 2 evidence) | **PASS** | Real uvicorn + isolated SQLite DB + real Chromium; `1→1 / 2→2 / 3→3` drilldown + reload + Back, heatmap & hourly trend drilldowns, RBAC (`enterprise_manager` 403, `department_manager` 2 own / 0 cross), exact error fingerprint isolation, immutable baseline lifecycle (`null → 1h → 400 reject overwrite → 2h`), synthetic 22nd workflow chaining (`/workflows`, `/baselines`, `/policies`), negative control mismatch check; `realApiMs=12ms` |
| Phase 12.0 Web UI E2E (`observability-phase12-0-web-ui.e2e.mjs`) | **PASS** | All original assertions pass including legacy `/metrics/overview` & `/metrics/workflows` filter forwarding |
| Remote Test-Server Deploy (`remote-deploy.py deploy`) | **PASS** | `/healthz`, `/readyz`, `/api/v1/telemetry/config`, static index verified live |
| Scale Benchmark (700 terminals / 50 workflows / 100k runs / 100k ops) | **PASS** | SQL `GROUP BY` + SQLite covering index `idx_runs_v2_analytics_cover`: `trends_28d` P50 **163.5 ms** / P95 **168.6 ms** / peak **0.12 MB**; `heatmap_28d` P50 **100.2 ms** / P95 **114.1 ms** / peak **0.10 MB** |
| 1M Raw Telemetry Events & PG16 100k Scale Benchmark | **NOT_RUN** | Marked in `artifacts/observability/phase12-1/performance-baseline.json` `unverifiedBoundaries` |
| Field Employee Terminals Verification | **PENDING_FIELD** | Requires real employee pilot rollout |

## Artifacts

- `artifacts/observability/phase12-1/*.json` (14 JSON evidence files)
- `artifacts/observability/phase12-1/screenshots/*.png` (27 screenshots)

# PatMail Phase 12.1 Acceptance Report

- **Starting Git SHA**: `460ff65a640900193e3c64b2771483bee980d72a` (Phase 12.0 baseline `1f9219d40ea5fa6eb990642ded35d5d67e3d426f`)
- **Date**: `2026-12-28`

| Verification Item | Status | Evidence / Notes |
|---|---|---|
| Frontend `vue-tsc --noEmit` | **PASS** | 0 TypeScript errors |
| Frontend Unit Tests (`pnpm test`) | **PASS** | 19/19 passed (`api-contract`, `report-date`, `metric-semantics`, `catalog-fetch`, `waterfall-layout`, `phase12-1-utils`) |
| Frontend Production Build (`pnpm build`) | **PASS** | Built in ~3s; `index.js` 33.71 kB (11.92 kB gzip), `echarts` chunk isolated (223.89 kB gzip) |
| Backend `ruff check` & `ruff format --check` | **PASS** | 0 errors on all modified/new files |
| Backend `mypy` | **PASS** | 0 issues in `analytics_repo.py`, `database.py`, `main.py` |
| Backend `pytest` (SQLite full suite + Phase 12.1) | **PASS** | 147 passed, 6 skipped (`postgres_only`), 0 failed |
| Backend PostgreSQL 16 dual-backend CI run | **NOT_RUN** | Local environment lacks local PG16 service; tests marked `@pytest.mark.dual_backend` using `managed_db_url` for CI |
| Phase 12.1 Browser E2E + Visual Regression | **PASS** | 27 screenshots (`1366×768`, `1440×900`, `1920×1080`), 0 console/page/overflow errors |
| Phase 12.1 Real-API Full-Stack E2E | **PASS** | Real uvicorn + isolated SQLite DB + built frontend; `realApiMs=31ms`, `overviewInteractiveMs=1537ms` |
| Phase 12.0 Web UI E2E (`observability-phase12-0-web-ui.e2e.mjs`) | **PASS** | All original assertions pass after null-safe fallback for legacy `/metrics/overview`, `/metrics/workflows`, and `/errors` payloads |
| Remote Test-Server Deploy (`remote-deploy.py deploy`) | **PASS** | `/healthz`, `/readyz`, `/api/v1/telemetry/config`, static index verified live |
| Scale Benchmark (700 terminals / 50 workflows / 100k runs / 100k ops) | **PASS** | Isolated temp SQLite DB via `scripts/bench_phase12_1_scale.py`; `trends_28d` P50 dropped `3079.9→1290.4ms`, `heatmap_28d` `2781.0→1071.5ms` after column projection & `include_ops=False` |
| 1M Raw Telemetry Events & PG16 100k Scale Benchmark | **NOT_RUN** | Marked in `artifacts/observability/phase12-1/performance-baseline.json` `unverifiedBoundaries` |
| Field Employee Terminals Verification | **PENDING_FIELD** | Requires real employee pilot rollout |

## Artifacts

- `artifacts/observability/phase12-1/*.json` (14 JSON evidence files)
- `artifacts/observability/phase12-1/screenshots/*.png` (27 screenshots)

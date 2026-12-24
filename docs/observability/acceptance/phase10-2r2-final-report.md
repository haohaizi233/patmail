# PatMail Phase 10.2-R2 Final Engineering Acceptance Report

- Base SHA: `6902bdc20cae90118faa0ddea0c0c34760435b05`
- Environment: Node `v26.13.0`, pnpm `12.16.1`, Python `3.13.17`, PostgreSQL `18.6` (local) / `16-alpine` (CI)
- **Pilot Readiness Verdict: `DEVELOPER_PILOT`** (1–3 authorized dev/test devices). Not yet cleared for unapproved enterprise-wide `INTERNAL_PILOT` rollout without live user-facing Hague/Billing UI click-through against mocked external systems and HTTPS reverse proxy configuration.

## 1. Key Fixes & Commits (R301–R312)
- `00e99ce` — **R301–R303 (P0)**: `effective-permissions.ts` and `runtime-singleton.ts` now separate `isControlPlaneReady()` from `isDataPlaneReady()`; uploads and Native Mirror stay blocked while policy cache restore is pending, while policy refresh itself remains unblocked (no bootstrap deadlock). Regression: `phase10-2r2-upload-bootstrap-race.test.ts` (PASS).
- `8ae8131` — **R307 (P1)**: `app/domain/analytics.py` and `telemetry_repo.py` now add `no_op` to `TERMINAL_STATUSES`, expose `finishedRunCount`, `noOpRunCount`, `unknownOutcomeRunCount`, and keep `workflow.completed(status=unknown)` out of `incompleteRunCount` and out of `confirmedSuccessRate` numerator. Regression: `test_phase10_2r2_outcome_semantics.py` (PASS, SQLite + PostgreSQL 16 CI).
- **Stage 3 (R304–R306, P1)**: Added `'no_op'` to `WorkflowTerminalStatus`; snapshot-diffed `BillingWorkflowPage.vue` (`billing_workbook` unit, never mixing historical batches or equating `download_started` with `download_completed`) and `MonthlyReportWorkflowPage.vue` (`monthly_report_task` unit, never recounting historical `done` tasks); wired explicit `.complete()` on all remaining 8 standalone pages (18/18 production callers now specify `completionMode: 'explicit'`, `recordResult(`, and `.complete(`).
- **Stage 4 (R308–R311, P1)**: Strengthened `observability-fullstack.e2e.mjs` with strict non-empty IndexedDB run verification (5 real `hague` events), strict sync receipt checks (`status === 'synced'`, `uploadedBatches >= 1`, `acceptedCount >= 5`), and strict server analytics verification (`totalRuns >= 1`, `workflowPartialCount >= 1`, `verifiedItems >= 5`, `failedItems >= 2`). Updated `generate-observability-coverage.mjs` so wildcard `'*'` evidence never inflates per-workflow `browserE2E`. Added `test_phase10_2r2_outcome_semantics.py` to `telemetry-server-postgres` in `.github/workflows/observability-ci.yml`.
- **Stage 5 (R312, P2)**: Added read-only pilot preflight checker `deploy/observability/preflight-observability.py` and real FastAPI HTTP pipeline benchmark `patmail-telemetry-server/scripts/benchmark_telemetry_http.py`.

## 2. Performance Benchmarks (Strictly Separated)
| Benchmark | Method | Volume | Throughput | P50 / P95 / P99 Latency | Query Time |
| --- | --- | --- | --- | --- | --- |
| Raw DB COPY (`benchmark_postgres_1m.py`) | PostgreSQL 18.6 `COPY` | 1,000,000 events / 500 insts | 58,359.2 events/s | 317.65 / 487.47 / 703.19 ms | wf 454.75 ms, dept 267.53 ms |
| Real HTTP API (`benchmark_telemetry_http.py`) | FastAPI HTTP + Auth + Pydantic + Dedup + PG 18.6 | 10,000 sent (9,010 unique, 990 dup) / 10 insts | 322.7 events/s (3.23 req/s) | 304.07 / 461.54 / 497.23 ms | overview 385.76 ms |

## 3. Verification Matrix & Residual Items
- **Passed locally**: Vitest telemetry/architecture/integration suites, `patmail-telemetry-server` `ruff`/`mypy`/`pytest` (23 passed), `patmail-observability-web` `pnpm build`, live Windows Named Pipe + Native Host E2E (`test_native_host_live_windows.py`), strengthened real Chromium E2E (`observability-fullstack.e2e.mjs`), `preflight-observability.py` read-only check.
- **Residual / Not Claimed Complete**:
  - Real user click-through of Hague/Billing UI against mocked external patent systems in Chromium E2E (current E2E drives the real extension background/SDK/IndexedDB/HTTP/FastAPI pipeline).
  - Non-loopback HTTPS reverse proxy configuration for public extension endpoint (`http://43.138.138.200:8099` is HTTP).
  - Enterprise-wide `INTERNAL_PILOT` rollout has NOT been performed.

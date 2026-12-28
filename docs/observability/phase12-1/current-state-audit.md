# PatMail Phase 12.1 Current-State Audit

> Audit baseline commit: `460ff65a` (after Phase 12.0 baseline `1f9219d40ea5fa6eb990642ded35d5d67e3d426f`)
> Branch: `main` (clean working tree)

## 1. Current Page & Component Structure

`patmail-observability-web` is a Vue 3 + TypeScript + Vite SPA with only **1 dependency** (`vue@^3.5.0`) and **no router or charting library**:

- `src/App.vue` (1,124 lines): monolithic shell managing login, session persistence (`patmail_obs_session_v1`), navigation (`activePage` ref union of 11 PageIds), date range filters, abort controller, API fetches, all 11 views, enrollment token issuance, baseline form, error lifecycle, and a basic CSS-bar span timeline.
- `src/components/DataFreshnessPanel.vue`: freshness bar + catalog consistency warning + quality warning.
- `src/components/BusinessVolumeGrid.vue`: grouped unit volume cards.
- `src/components/ReconciliationSummary.vue`: reconciliation report cards and table.
- `src/components/PolicyCenterPanel.vue` (38.9 KB): policy draft/publish/rollback, workflow overrides, rollout status, diagnostic sessions.
- `src/services/api.ts` (445 lines): TypeScript interfaces, `fetch` wrappers (`apiLogin`, `apiLogout`, `apiGet`, `apiPost`, `apiPatch`), and dynamic workflow catalog cache (`fetchWorkflowCatalog`, `workflowLabel`, `unitLabel`).
- `src/utils/report-date.ts` (106 lines): `Asia/Shanghai` timezone-aware date formatting, Gregorian day math, quick presets (`today`, `yesterday`, `7d`, `30d`), validation, query param builder.
- `src/utils/metric-semantics.ts` (168 lines): `formatRatioPct`, `computeVerificationPassRate` (excludes skipped), `computeRunShareBreakdown`, `completenessLabelZh`, `runGroupLabelZh`, `formatIdentityCount`, `formatGroupIdentityLabel`, `summarizeMultiUnitVerification`.
- `src/style.css`: single monolithic CSS file.

## 2. Current API & Data Contracts

All endpoints live in `patmail-telemetry-server/app/main.py` (1,237 lines):

| Endpoint | Method | Permission | Purpose |
|---|---|---|---|
| `/healthz`, `/readyz` | GET | public | Health & DB readiness |
| `/api/v1/auth/login`, `/logout`, `/me` | POST/GET | public / session | Session authentication |
| `/api/v1/admin/users` | POST | `enrollment:write` | Create admin user |
| `/api/v1/enrollment-tokens` | POST | `enrollment:write` | Issue terminal enrollment token |
| `/api/v1/installations/enroll` | POST | token | Terminal enrollment |
| `/api/v1/installations/{id}/rotate`, `/revoke` | POST | `installations:write` | Credential rotation/revocation |
| `/api/v1/telemetry/config` | GET | public | Protocol & active catalog digest |
| `/api/v1/telemetry/events/batch` | POST | installation Bearer | Bounded idempotent batch ingestion |
| `/api/v1/metrics/overview` | GET | `metrics:read` | Top-level overview KPIs + `volumeByUnit` |
| `/api/v1/metrics/workflows` | GET | `metrics:read` | Workflow run/op/duration/error table |
| `/api/v1/metrics/departments` | GET | `metrics:read` | Department run/op aggregates |
| `/api/v1/metrics/efficiency` | GET | `efficiency:read` | Overview + baselines |
| `/api/v1/baselines` | GET/POST | `metrics:read` / `baselines:write` | Manual baseline list & upsert |
| `/api/v1/workflow-runs` | GET | `runs:read` | Run list with `runGroup` (`counted`/`subflow`/`orphan`/`uncounted`/`all`) |
| `/api/v1/installations/{id}/workflow-runs/{runId}` | GET | `runs:read` | Composite-key run detail |
| `/api/v1/installations/{id}/workflow-runs/{runId}/spans` | GET | `runs:read` | Run events/spans |
| `/api/v1/errors`, `/api/v1/errors/{fp}` | GET/PATCH | `errors:read` / `errors:write` | Error fingerprints & lifecycle |
| `/api/v1/releases/regressions` | GET | `releases:read` | Per-version failure rate & P50/P95 |
| `/api/v1/installations` | GET | `installations:read` | Terminal health list |
| `/api/v1/reconciliation` | GET | `reconciliation:read` | Data conservation & anomaly checks |
| `/api/v1/policies*` | GET/POST | `policy:read` / `policy:write` | Policy versioning, rollout, audit |
| `/api/v1/diagnostics/sessions*` | GET/POST | `policy:read` / `diagnostics:write` | Timed diagnostic sessions |
| `/api/v1/catalog/workflows` | GET | `metrics:read` | Dynamic workflow catalog |
| `/api/v1/measurement-catalog*` | GET/POST | `metrics:read` / `policy:write` | Trusted measurement catalog |

## 3. Real Metric Computation Logic

- **Run Eligibility**: `RunEligibilityPolicy` (`app/domain/analytics.py`) classifies every row in `workflow_runs_v2` as `VALID_RUN`, `VISIT_ONLY`, `ORPHAN_EVENT`, `INCOMPLETE_RUN`, `PENDING_VERIFICATION`, or `INVALID_TRANSITION`. Only non-child `VALID_RUN`, `PENDING_VERIFICATION`, and `INCOMPLETE_RUN` enter `totalRuns` (`counted`).
- **Business Volume**: `business_operation_states` is keyed by `(organization_id, installation_id, workflow_id, operation_id, metric_id)`. `aggregate_effective_operations` and `summarize_volume_by_unit` group strictly by `(workflowId, metricId, businessUnit, measurementVersion)`.
- **Verification Rate**: `verified / (verified + failed)`. Skipped items are strictly excluded from the denominator; zero denominator returns `null` (`暂无可核验结果`).
- **Identity Mode**: `pseudonymous_user` when `active_users` is non-empty, else `terminal_only`. Terminal counts are never presented as employee headcounts.
- **Efficiency & Labor Savings**: `baselineWorkloadHours` is summed only over `verified` operations matched against `approved` baselines effective at the operation time. `estimatedNetLaborSavedHours` and `estimatedSavedHours` remain `null` until measured human intervention time is available.

## 4. Missing Aggregation Queries (to be added in Phase 12.1)

1. `GET /api/v1/analytics/overview` — current + comparison period deltas, dynamic catalog coverage (`catalogWorkflowCount`, `activeWorkflowCount`, `newWorkflowCount`), deterministic `attentionItems`, `dataQuality`, `generatedAt`, `dataAsOf`, `effectiveFilter`, `metricDefinitionsVersion`.
2. `GET /api/v1/analytics/trends` — `hour`/`day`/`week`/`month` time-series strictly by `started_at_us` (business usage) separated from `uploadSeries` by `received_at` (batch uploads), plus optional comparison period.
3. `GET /api/v1/analytics/activity-heatmap` — 7×24 (Mon–Sun × 0–23h) matrix strictly by `started_at_us` in `report_timezone`.
4. `GET /api/v1/analytics/workflow-ranking` — dynamic catalog merged with runs/ops/errors/baselines (never drops unused registered workflows), `groupIdentityMode`, status classification, percentiles, comparison delta, `sufficientSample`.
5. `GET /api/v1/analytics/workflows/{workflow_id}` — unified workflow detail (KPIs, trend, status breakdown, percentiles, version distribution, `volumeByUnit`, baselines, top errors, recent runs).
6. `GET /api/v1/analytics/departments` — dept KPIs, dept×workflow matrix, dept terminal trends, per-dept `groupIdentityMode` (supports mixed identity).
7. `GET /api/v1/analytics/efficiency` — baseline workload, automation wall-clock, computable net savings, coverage rate, per-workflow breakdown, daily trend, missing-baseline checklist.
8. `GET /api/v1/analytics/errors` — error KPIs, trend over time, category/workflow/version distributions, enriched fingerprints with `affectedTerminalCount`.
9. `GET /api/v1/analytics/versions` — base vs target version comparison, workflow regression matrix, sample-size & confounder caveats.
10. `PATCH /api/v1/baselines/{baseline_id}` — auditable baseline lifecycle (`draft` → `pending_review` → `approved` | `rejected` | `deprecated`).
11. `GET /api/v1/installations/{installation_id}` — terminal detail with recent batches, sync history, policy rollout state, execution trend, explicit pre-ACK `queueRemaining` semantics.

## 5. Permission Model

Defined in `app/security/auth.py` (`ROLE_PERMISSIONS`):
- `enterprise_manager`: `metrics:read`, `efficiency:read`, `policy:read`
- `department_manager`: `metrics:read`, `efficiency:read` (scoped by `TenantScope.restrict_departments=True`)
- `developer`: `metrics:read`, `runs:read`, `errors:read`, `errors:write`, `releases:read`, `installations:read`, `policy:read`, `diagnostics:write`, `reconciliation:read`
- `system_admin`: full permissions including `baselines:write`, `installations:write`, `enrollment:write`, `audit:read`, `policy:write`
- `auditor`: `audit:read`, `metrics:read`, `policy:read`, `reconciliation:read`

## 6. Dynamic Workflow Catalog Loading

- Server exposes `GET /api/v1/catalog/workflows` (`metrics:read`) from `Phase10Repository.list_workflow_catalog`.
- Trusted server measurement catalog resides at `app/catalog/measurement-catalog.json` (21+ workflows).
- Frontend caches catalog in `src/services/api.ts` (`fetchWorkflowCatalog`), falling back to raw ID if missing (never swallows errors into fake empty catalog).

## 7. Time Range & Timezone Handling

- Default business timezone: `Asia/Shanghai` (`DEFAULT_REPORT_TIMEZONE`).
- `ReportTimeRange` (`app/domain/timestamps.py`) parses `YYYY-MM-DD` (local day half-open `[start, next_day)`) and strict RFC3339 timestamps into UTC epoch microseconds (`*_at_us`).
- Frontend `report-date.ts` formats dates strictly via `Intl.DateTimeFormat` with `timeZone` and pure UTC Gregorian math.

## 8. Frontend Performance Bottlenecks

- All 11 views live in one `App.vue` chunk — no lazy route loading or code splitting.
- No charting library (zero trend/heatmap/distribution/scatter visualization).
- Single global `AbortController` — navigating or switching widgets cancels unrelated queries; no per-widget partial failure isolation.
- No URL query synchronization — browser refresh and back/forward lose current view and filter state.

## 9. Technical Debt & Reusable Assets

**Reusable**: `report-date.ts`, `metric-semantics.ts`, `api.ts` catalog cache, `PolicyCenterPanel.vue`, `DataFreshnessPanel.vue`, `BusinessVolumeGrid.vue`, `ReconciliationSummary.vue`, `RunEligibilityPolicy`, `ReportTimeRange`, `TrustedMeasurementCatalog`, `Phase10Repository`, `TenantScope`, existing PostgreSQL+SQLite dual-backend test harness and Playwright E2E scripts.

**Tech debt**: Monolithic `App.vue` and `style.css`, no Vue Router, no ECharts, missing aggregated trend/heatmap/detail/version APIs, limited baseline editor UX, no interactive span waterfall.

## 10. Phase 12.1 Actual Change Scope

- **Frontend (`patmail-observability-web`)**: Add `vue-router` and `echarts`, modularize into `src/app/`, `src/pages/{management,diagnostics,administration}/`, `src/components/{dashboard,charts,filters,common}/`, `src/composables/`, `src/services/`, `src/models/`, `src/styles/`, `src/utils/`. Build all 13 routes and enterprise design system.
- **Backend (`patmail-telemetry-server`)**: Add `migrations/016_phase12_1_analytics_and_baselines.sql`, `db.ensure_phase12_1_schema()`, `app/repositories/analytics_repo.py`, and scoped `/api/v1/analytics/*`, `PATCH /api/v1/baselines/{id}`, `GET /api/v1/installations/{id}` endpoints. Keep all existing endpoints 100% compatible.
- **Tests & E2E**: Extend frontend unit tests, add `test_phase12_1_analytics.py` (`@pytest.mark.dual_backend`), add `observability-phase12-1-dashboard.e2e.mjs` (fixture visual regression + real-API E2E + 14 JSON artifacts + 13 screenshots).
- **CI & Docs**: Extend `.github/workflows/observability-ci.yml` without weakening any existing gate; publish all `docs/observability/phase12-1/*.md` and `docs/observability/acceptance/phase12-1-acceptance.md`.
- **Deploy**: Execute `python deploy/observability/remote-deploy.py deploy` per `AGENTS.md` and verify live health.

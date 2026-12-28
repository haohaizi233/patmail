# PatMail Phase 12.1 Analytics API Reference

All endpoints enforce Bearer session auth, `TenantScope`, RBAC permissions, and reject snake_case query params / invalid enums / reversed or >366-day ranges with HTTP 400. Existing `/api/v1/metrics/*` endpoints remain 100% compatible.

| Endpoint | Method | Permission | Purpose |
|---|---|---|---|
| `/api/v1/analytics/overview` | GET | `metrics:read` | Current + comparison KPIs, dynamic catalog coverage, `dataQuality`, deterministic `attentionItems`, `sparkline` |
| `/api/v1/analytics/trends` | GET | `metrics:read` | `auto`/`hour`/`day`/`week`/`month` time-series (`timeAxis=occurred_at`) + separate `uploadSeries` (`uploadTimeAxis=received_at`) |
| `/api/v1/analytics/activity-heatmap` | GET | `metrics:read` | 7×24 (Mon=0..Sun=6, hour=0..23) usage matrix strictly on `occurred_at` |
| `/api/v1/analytics/workflow-ranking` | GET | `metrics:read` | Dynamic catalog merged with run/op/duration/error/baseline stats (`includeUnused=true`) |
| `/api/v1/analytics/workflows/{workflowId}` | GET | `metrics:read` | Unified detail: trend, status distribution, version breakdown, baselines, top errors, recent runs |
| `/api/v1/analytics/departments` | GET | `metrics:read` | Department KPIs, `groupIdentityMode`, dept×workflow matrix, unassigned terminals |
| `/api/v1/analytics/efficiency` | GET | `efficiency:read` | Approved baseline workload, wall-clock hours, honest net-savings computability flag, missing-baseline checklist |
| `/api/v1/analytics/errors` | GET | `errors:read` | Error KPIs, trend, category/workflow/version distributions |
| `/api/v1/analytics/versions` | GET | `releases:read` | Multi-version comparison, workflow regression matrix, single-version & sample-size caveats |
| `/api/v1/baselines/{baselineId}` | PATCH | `baselines:write` | Auditable lifecycle transitions (`draft`/`pending_review`/`approved`/`rejected`/`deprecated`), blocks silent overwrite of approved value |
| `/api/v1/installations/{installationId}` | GET | `installations:read` | Terminal detail, recent batches, policy rollout state, execution trend, explicit pre-ACK `queueEvidenceNote` |

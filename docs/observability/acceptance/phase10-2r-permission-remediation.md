# PatMail Phase 10.2-R Baseline Audit & Permission Remediation

- Base SHA: `04c9e0e0e95f8c8de44d667f4de3a5d394e43fd1`
- Environment: Node `v26.13.0`, pnpm `12.16.1`, Python `3.13.17`
- Registered workflows (read dynamically from `buildWorkflowRegistry()`): **21** (17 standalone pages + 4 catalog workflows; count is NEVER hardcoded in production code or coverage generator).

## P0 Fixes (R201–R204) — Commit `ceb8a6e`
| ID | Defect | Fix | Verification |
| --- | --- | --- | --- |
| R201 | Storage read failure fell back to default `enabled: true` | Added discriminated `ConfigLoadResult` (`loaded` / `first_install` / `last_known_good` / `invalid` / `storage_unavailable`) and strict boolean validation; `bootstrapTelemetryRuntime()` enters `degraded` fail-closed state without persisting default `enabled: true`. | `phase10-2r-security-closure.test.ts` (PASS) |
| R202 | Ordinary collection allowed while policy cache restore still pending | `isCollectionReady()` now requires BOTH trusted local config AND restored policy cache; corrupt/unreadable policy cache enters `degraded`. | `phase10-2r-security-closure.test.ts` (PASS) |
| R203 | `reportWorkflowCatalogIfChanged()` / `reportAck()` / `scheduler.runSync()` / `background/index.ts` bypassed unified permissions | Wired `getEffectiveTelemetryPermissions()`, `canReportCatalog`, `canAutoEnroll`, pre-fetch re-checks after `claimPendingBatch`/compression/token load, `inProgress` lock before async awaits, and `NaN`/`Infinity` backoff guards. | `phase10-2r-security-closure.test.ts` (PASS) |
| R204 | Legacy V1 `syncPolicy.enabled=false` widened to `true` on upgrade | Preserved legacy `syncPolicy.enabled` when `syncEnabled` is absent; decoupled `saveTelemetryConfig` so `syncPolicy.enabled` never overwrites master `enabled` or `collectionEnabled`. | `phase10-2r-security-closure.test.ts` + updated `phase9-1r-regressions.test.ts` R05 (PASS) |

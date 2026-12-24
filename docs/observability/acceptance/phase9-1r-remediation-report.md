# PatMail Phase 9.1-R Remediation & Acceptance Report

- **Baseline Commit**: `a691b84c` (`haohaizi233/patmail` `main`)
- **Scope**: Telemetry Correctness, Reliability & Production Readiness Remediation (R01–R11)
- **Date**: 2026-12-25

## 1. Issue Tracking Matrix (R01–R11)

| ID | Severity | Root Cause | Affected Modules | Fix Summary | Regression Test | Status |
|---|---|---|---|---|---|---|
| R01 | P0 | `workflow.opened` generated fake `open_*` `runId` and projected into `workflow_runs_v2`, inflating `totalRuns`; orphan API/step/WAL events counted as valid runs | `workflow-session.ts`, `contracts/events.ts`, `schemas/telemetry.py`, `telemetry_repo.py` | Emitted `workflow.opened` with `attributes.visitId` and optional `runId`; excluded `workflow.opened` from run projection even for legacy `open_*` payloads; isolated `missing_start` orphan runs; exposed `pageVisitCount`, `workflowStartCount`, `workflowCompletedCount`, `workflowFailedCount`, `workflowCancelledCount`, `workflowBlockedCount`, `workflowInterruptedCount`, `workflowPartialCount`, `incompleteRunCount` | `phase9-1r-regressions.test.ts` (R01), `test_phase9_1r_regressions.py::test_r01_visits_do_not_inflate_workflow_runs` | VERIFIED |
| R02 | P0 | Single `currentRun` slot on `WorkflowTelemetrySession` and implicit `getActiveRunContext(workflowId)` caused same-workflow concurrent cross-contamination | `workflow-session.ts`, `shared/message.ts`, `full-page-bridge.ts`, `workflow/wal.ts` | Added `beginExecution()` returning independent `WorkflowExecutionHandle` with immutable `RunContext` and idempotent terminal guard; added explicit `ForwardTelemetryContext` on `MessageBridge.request` / `Workspace` `forward`; added optional `runContext` + `operationId` to `WorkflowWal.run` | `phase9-1r-regressions.test.ts` (R02) | VERIFIED |
| R03 | P0 | Representative pages counted historical UI rows (`rows.value.length`), pre-existing saved drafts, or returned `success` on precondition failures/cancels; recovery could double-count verified items | `PublicationIntakeWorkflowPage.vue`, `HaguePage.vue`, `FeeReduceWorkflowPage.vue`, `PctNoticeWorkflowPage.vue`, `telemetry_repo.py` | Replaced blanket `rows.value.length` with incremental confirmed/needs-review/not-publication counts; separated pre-existing saved drafts (`skipped`) from newly created (`verified`); distinguished `waiting_for_confirmation`, `skipped`, `blocked`, and `cancelled`; added `businessItemId`/`itemKey` deduplication in `_rebuild_run_projection` | `test_phase9_1r_regressions.py::test_r03_business_item_dedup_across_recovery`, `telemetry-coverage.test.ts` | VERIFIED |
| R04 | P0 | `runtime-singleton.ts` used wrong native host name (`com.patmail.desktop`) and protocol v1 `sendNativeMessage`; `native-mirror.ts` starved when first 50 pending events were already mirrored; mirroring only fired for `source === 'background'` | `runtime-singleton.ts`, `native-mirror.ts`, `indexed-db.ts` | Updated host name to `com.patmail.desktop_manager` with persistent `connectNative` Protocol v2 (`hello` handshake for `sessionNonce`, `requestId` correlation, `payload` response); added `listUnmirroredEvents(limit)` cursor query; enabled throttled mirroring for all sources | `phase9-1r-regressions.test.ts` (R04) | VERIFIED (unit/mocked port; live Windows Desktop Manager host requires desktop install) |
| R05 | P0 | `allow_auto_enroll` bypassed production fail-closed checks; `config.enabled` and `syncPolicy.enabled` could drift | `app/core/config.py`, `configuration/config-store.ts` | Made `validate_startup()` raise `SECURITY_FAIL_CLOSED` if `TELEMETRY_ALLOW_AUTO_ENROLL` is enabled in `production`; synchronized `config.enabled` and `syncPolicy.enabled` on load/save | `test_phase9_1r_regressions.py::test_r05_production_fail_closed_auto_enroll`, `phase9-1r-regressions.test.ts` (R05) | VERIFIED |
| R06 | P0 | `413` batch halving stopped at `10`; generic `400` quarantined whole batch; non-JSON `200` threw unhandled leaving batch `in_flight`; partial drain marked `lastSyncedWindowKey` complete | `sync/scheduler.ts` | Halved `413` down to `1`; only quarantined explicitly schema-rejected events on `400` JSON receipt (releasing WAF/proxy 400 to `pending`); wrapped `response.json()` in `try/catch` with release + backoff + `chrome.alarms` retry; only set `lastSyncedWindowKey` when `pendingCount === 0` | `phase9-1r-regressions.test.ts` (R06) | VERIFIED |
| R07 | P0 | `estimatedSavedHours` echoed `baselineWorkloadHours`; CLI `rebuild-projections` lacked filtering and verification modes | `telemetry_repo.py`, `app/cli.py` | Set `estimatedSavedHours: None` (unmeasured human intervention); extended `rebuild_org_projections` & CLI with `--date-from`, `--date-to`, `--workflow-id`, `--dry-run`, `--verify-only` | `test_phase9_1r_regressions.py::test_r07_cli_rebuild_projections_dry_run_and_verify_only` | VERIFIED |
| R08 | P1 | Overview metrics lacked explicit freshness/identity-mode indicators | `telemetry_repo.py` | Added `syncedInstallations`, `totalInstallations`, `unsyncedInstallations`, `lastDataSyncedAt`, and `identityMode: "pseudonymous_user" | "terminal_only"` | `test_phase9_1r_regressions.py::test_r01_visits_do_not_inflate_workflow_runs` | VERIFIED |
| R09 | P1 | Out-of-order errors overwrote `last_seen_at` / ignored earlier `first_seen_at`; legacy `/api/v1/workflow-runs/{run_id}/spans` returned mixed spans across colliding installations | `telemetry_repo.py`, `app/main.py` | Used `min(prev_first, occurredAt)` / `max(prev_last, occurredAt)` in `_project_error`; added `count_run_installations` returning HTTP `409 ambiguous_run_id_installation_required` when omitted `installationId` collides | `test_phase9_1r_regressions.py::test_r09_error_timestamps_and_legacy_spans_ambiguity` | VERIFIED |
| R10 | P0 | Observability CI missed extension workflow/bridge/background/recovery paths and lacked PostgreSQL & Docker Compose checks | `.github/workflows/observability-ci.yml` | Expanded `paths` triggers; added `telemetry-server-postgres` (PostgreSQL 16 service) and `observability-docker-smoke` jobs wired into `observability-gate` | CI workflow validation on GitHub Actions | CONFIGURED (remote CI execution on push) |
| R11 | P0 | Attribute allowlists between extension and server needed new correlation keys | `redaction/sanitizer.ts`, `app/security/auth.py` | Added `visitId`, `businessItemId`, `itemKey`, `operationId`, `contextSource`, `reason` to both allowlists | Full server + extension suites | VERIFIED |

## 2. Local Verification Results

- `patmail-telemetry-server`:
  - `python -m pytest -v`: **16/16 passed** (`3.99s`)
  - `python -m ruff check app tests`: **All checks passed**
  - `python -m ruff format --check app tests`: **18 files already formatted**
  - `python -m mypy app`: **Success: no issues found in 14 source files**
- `patmail-extension`:
  - `npx vitest run tests/unit/telemetry tests/architecture/telemetry-coverage.test.ts`: **27/27 passed** (`5` test files)
  - `pnpm architecture:check`: **759 files, 2462 runtime edges, 0 cycles, 0 hard errors, 0 tracked legacy violations; 11/11 architecture test files (29/29 tests) passed**
  - `pnpm typecheck`: **exit 0**
  - `pnpm build:ci` & `pnpm build:chrome108`: executed (see final turn summary)
- `patmail-observability-web`:
  - `pnpm build`: **exit 0** (`dist/index.html`, `542ms`)

## 3. Environment-Gated Items (Not Marked as Locally Executed)

- **Docker Compose & Image Build Smoke**: Local Windows environment does not have Docker CLI installed; automated in `.github/workflows/observability-ci.yml` (`observability-docker-smoke`).
- **PostgreSQL 16 Service Integration**: Local Windows workstation runs SQLite tests; PostgreSQL 16 migration/CLI smoke runs in CI (`telemetry-server-postgres`).
- **Live Native Messaging Host (Desktop SQLite)**: Protocol v2 client handshake verified by contract alignment and unit tests; live end-to-end mirroring requires an installed Desktop Manager binary registered as `com.patmail.desktop_manager`.

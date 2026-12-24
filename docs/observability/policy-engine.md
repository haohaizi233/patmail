# PatMail Phase 10 — Dynamic Policy Engine

## Overview

Administrators can dynamically adjust telemetry collection, sync windows, batch sizing, retry backoff, retention, and time-bounded developer diagnostics from `patmail-observability-web` without rebuilding or reinstalling the browser extension.

## Policy Model (`TelemetryPolicyV1`)

- `schemaVersion`: `1`
- `policyId`: e.g. `enterprise-default`
- `revision`: monotonically increasing integer
- `etag`: `"policy-revision-<n>"` (includes active diagnostic session ID when present)
- `collection`: lifecycle, step, business outcome, errors, WAL toggles + `performance.sampleRate` (`0..1`) & `slowThresholdMs`
- `sync`: `enabled`, `timezone`, `windowStart`, `windowEnd`, `jitterMinutes`, `maxBatchEvents` (`1..1000`), `maxBatchBytes` (`4096..5MB`), `compression`, `catchUpMissedWindow`
- `retry`: `initialDelayMs`, `maxDelayMs`, `multiplier`, `jitterRatio`
- `retention`: `acknowledgedDays`, `diagnosticDays`
- `workflowOverrides`: per-workflow `enabled` / `sampleRate` / `diagnostic` overrides
- `activeDiagnostic`: optional time-bounded diagnostic session for a single installation & workflow

## Security Constraints

`validateTelemetryPolicy()` in `src/telemetry/policy/validator.ts` strictly rejects:
- Unsupported schema versions or non-object payloads
- Out-of-range sample rates, invalid `HH:MM` windows, or `windowEnd <= windowStart`
- Forbidden keys including `endpointUrl`, `serverBaseUrl`, `token`, `authorization`, `cookie`, `script`, `code`, `eval`, `expression`, `rawBody`, `mailBody`, `captureScreenshots`, `captureKeystrokes`, `allowSensitiveFields`
- Expired `activeDiagnostic` sessions (stripped automatically even while offline)

Static boundary test `telemetry-boundaries.test.ts` ensures `src/telemetry/policy/` contains no `eval` or `new Function`.

## Incremental Refresh & Hot-Reload Consistency

- Clients send `GET /api/v1/telemetry/policies/effective` with `Authorization: Bearer <installation-credential>` and `If-None-Match: <etag>`.
- `304 Not Modified` avoids redundant downloads.
- Validated `200 OK` policies persist to `chrome.storage.local`, swap atomically, invalidate the discovery cache, notify listeners, and report `POST /api/v1/telemetry/policies/ack`.
- Validation/network failures retain the last known good policy snapshot and never interrupt business workflows.
- Server rollback creates a new monotonically increasing revision rather than replaying an old revision number.
- HTTP 413 adaptive batch reduction is preserved in `runtimeBatchCap` across ordinary policy refreshes.

## Temporary Diagnostics

Administrators/developers can create time-bounded diagnostic sessions (`5..240` minutes) via `POST /api/v1/diagnostics/sessions` and revoke them anytime via `POST /api/v1/diagnostics/sessions/{session_id}/revoke`. All operations are recorded in `policy_audit_logs`.

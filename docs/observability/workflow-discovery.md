# PatMail Phase 10 — Workflow Telemetry Auto-Discovery

## Overview

Phase 10 eliminates the legacy hardcoded 21-entry `WORKFLOW_TELEMETRY_SPECS` map in `patmail-extension/src/telemetry/adapters/workflow-coverage.ts`. All system and custom workflows are now automatically discovered from `buildWorkflowRegistry()` and compiled into an immutable, cached `DiscoverySnapshot`.

## Resolution Priority

`resolveTelemetryPlan(input)` in `src/telemetry/discovery/plan-builder.ts` resolves every workflow deterministically:

1. **Workflow Descriptor (`workflow`)** — Explicit `metadata.measurement` declared in `SYSTEM_METADATA` or `WorkflowDefinition.measurement`. Strictly domain semantics only (`profile`, `unit`, `unitLabel`, `resultContract`, `measurementVersion`, `supportedOutcomes`, `runtimeType`).
2. **Capability Contract (`capability`)** — Standard capability IDs mapped from `entry.requiredCapabilities` (populated from `flow.steps[].capabilityId`). Multiple conflicting matches resolve deterministically and record `capability_profile_conflict:*` warnings.
3. **Category Default (`category`)** — Fallback mapping by `metadata.categoryId` (e.g., `official-transfer` → `transfer`, `mail-processing` → `mail-draft`, `data-analytics` → `report-export`).
4. **Generic Safe Fallback (`default`)** — Resolves to the `generic` profile with `businessMeasurementEnabled: false`. Never fabricates `verified` counts.

## Zero-Configuration 22nd Workflow Flow

Adding a new workflow to the catalog with existing capabilities requires zero edits to:
- `src/telemetry/core/`
- `src/telemetry/sync/`
- `src/telemetry/persistence/`
- `src/telemetry/redaction/`
- `patmail-telemetry-server` workflow enums
- `patmail-observability-web` workflow display maps

The workflow is automatically discovered, assigned a `ResolvedTelemetryPlan`, observed by `WorkflowLifecycleBus`, persisted in IndexedDB, reported via `buildWorkflowCatalogSummary()` to `/api/v1/telemetry/catalog`, and displayed dynamically in the Observability Web Console.

## Measurement Profiles

Built-in declarative profiles live in `src/telemetry/profiles/registry.ts`:
`generic`, `query`, `file-download`, `file-upload`, `document-recognition`, `mail-draft`, `business-submit`, `report-export`, `validation`, `transfer`, `composite`.

Safety invariant: unconfirmed statuses (`needs-review`, `conflict`, `pending`, `unknown`, `unconfirmed`) are never promoted to `verified`.

## Dependency Boundary

`src/workflow/registry/*` MUST NEVER import from `src/telemetry/*`. Enforced by `patmail-extension/tests/architecture/telemetry-boundaries.test.ts`.

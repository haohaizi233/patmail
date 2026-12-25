"""Domain helpers for Phase 10.3-R1 reconciliation, effective operation states, and outcome progression."""

from __future__ import annotations

import json
from typing import Any

# Operation outcome precedence:
#   verified (6) > failed (5) > skipped (4) > unknown (3) > pending (2) > processed (1) > detected (0)
# Confirmed outcomes strictly override pending/unknown/failed; failure attempts are tracked separately
# so developer diagnostics are never lost.
OPERATION_OUTCOME_RANK: dict[str, int] = {
    "detected": 0,
    "processed": 1,
    "pending": 2,
    "unknown": 3,
    "skipped": 4,
    "failed": 5,
    "verified": 6,
}

VALID_OUTCOME_KINDS = frozenset(OPERATION_OUTCOME_RANK.keys())


def resolve_effective_operation_outcome(
    outcomes: list[tuple[str, str, int]],
) -> tuple[str, str, int, int, int]:
    """Compute (effective_outcome, certainty, item_count, attempt_count, failure_attempt_count).

    Given ordered (outcome_kind, certainty, delta_count) observations for a single
    (organization_id, installation_id, workflow_id, operation_id, metric_id) key.
    """
    if not outcomes:
        return "unknown", "unconfirmed", 0, 0, 0

    best_outcome = "unknown"
    best_certainty = "unconfirmed"
    best_rank = -1
    best_count = 0
    attempt_count = len(outcomes)
    failure_attempt_count = 0

    for kind, certainty, delta in outcomes:
        norm_kind = kind.strip().lower()
        if norm_kind == "failed":
            failure_attempt_count += 1
        rank = OPERATION_OUTCOME_RANK.get(norm_kind, -1)
        if rank >= best_rank:
            best_rank = rank
            best_outcome = norm_kind if norm_kind in VALID_OUTCOME_KINDS else "unknown"
            best_certainty = certainty or (
                "confirmed"
                if best_outcome in {"verified", "failed"}
                else "unconfirmed"
                if best_outcome in {"unknown", "pending"}
                else "not_applicable"
            )
            best_count = max(0, int(delta))

    return best_outcome, best_certainty, best_count, attempt_count, failure_attempt_count


def summarize_volume_by_unit(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Aggregate business_operation_states strictly grouped by (businessUnit, measurementVersion, workflowId, metricId)."""
    buckets: dict[tuple[str, int, str, str], dict[str, Any]] = {}
    for row in rows:
        unit = str(row.get("business_unit") or "unknown_unit")
        ver = int(row.get("measurement_version") or 0)
        wf_id = str(row.get("workflow_id") or "unknown")
        metric_id = str(row.get("metric_id") or "default")
        key = (unit, ver, wf_id, metric_id)
        if key not in buckets:
            buckets[key] = {
                "businessUnit": unit,
                "measurementVersion": ver,
                "workflowId": wf_id,
                "metricId": metric_id,
                "verified": 0,
                "failed": 0,
                "pending": 0,
                "skipped": 0,
                "detected": 0,
                "processed": 0,
                "unknown": 0,
                "failureAttempts": 0,
            }
        b = buckets[key]
        outcome = str(row.get("effective_outcome") or "unknown").lower()
        cnt = int(row.get("item_count") or 0)
        if outcome in VALID_OUTCOME_KINDS:
            b[outcome] += cnt
        else:
            b["unknown"] += cnt
        b["failureAttempts"] += int(row.get("failure_attempt_count") or 0)

    return [buckets[k] for k in sorted(buckets)]


def aggregate_effective_operations(op_rows: list[dict[str, Any]]) -> dict[str, int]:
    """Unified scalar summary from business_operation_states rows."""
    totals = {
        "verified": 0,
        "failed": 0,
        "pending": 0,
        "skipped": 0,
        "detected": 0,
        "processed": 0,
        "unknown": 0,
        "failureAttempts": 0,
    }
    for row in op_rows:
        outcome = str(row.get("effective_outcome") or "unknown").lower()
        cnt = int(row.get("item_count") or 0)
        if outcome in VALID_OUTCOME_KINDS:
            totals[outcome] += cnt
        else:
            totals["unknown"] += cnt
        totals["failureAttempts"] += int(row.get("failure_attempt_count") or 0)
    return totals


def _extract_event_fields(r: dict[str, Any]) -> tuple[str, str, str, int, dict[str, Any], dict[str, Any]]:
    """Extract canonical (operation_id, metric_id, business_unit, measurement_version, attrs, metrics)."""
    attrs = json.loads(str(r["attributes_json"])) if r.get("attributes_json") else {}
    metrics = json.loads(str(r["metrics_json"])) if r.get("metrics_json") else {}
    op_id = str(r.get("operation_id") or attrs.get("operationId") or attrs.get("businessItemId") or r["event_id"])
    metric_id = str(r.get("metric_id") or attrs.get("metricId") or "default")
    business_unit = str(r.get("business_unit") or attrs.get("businessUnit") or "unknown_unit")
    raw_mv = r.get("measurement_version")
    if raw_mv is None:
        raw_mv = attrs.get("measurementVersion")
    try:
        mv = int(raw_mv) if raw_mv is not None else 0
    except (TypeError, ValueError):
        mv = 0
    return op_id, metric_id, business_unit, mv, attrs, metrics


def reconcile_raw_vs_projections(
    *,
    ev_rows: list[dict[str, Any]],
    run_rows: list[dict[str, Any]],
    op_rows: list[dict[str, Any]],
    max_diagnostics: int = 100,
) -> dict[str, Any]:
    """Independently reconstruct expected runs & operations from raw events and compare to projections.

    Never reads materialized projections to compute expected values.
    """
    # Sort raw events deterministically so outcome progression matches canonical order.
    sorted_evs = sorted(ev_rows, key=lambda r: (str(r.get("occurred_at") or ""), int(r.get("sequence") or 0)))

    expected_runs: set[tuple[str, str]] = set()
    op_obs: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    missing_unit_events = 0
    incompatible_versions = 0
    unclassified_legacy_events = 0

    for r in sorted_evs:
        ev_type = str(r.get("event_type") or "")
        inst_id = str(r.get("installation_id") or "")
        wf_id = str(r.get("workflow_id") or "unknown")
        run_id = r.get("run_id")

        if run_id and ev_type != "workflow.opened":
            expected_runs.add((inst_id, str(run_id)))

        if not ev_type.startswith("business.item."):
            continue

        op_id, metric_id, b_unit, mv, attrs, metrics = _extract_event_fields(r)
        if (b_unit == "unknown_unit" or not attrs.get("businessUnit")) and (
            not r.get("business_unit") or str(r.get("business_unit")) == "unknown_unit"
        ):
            missing_unit_events += 1
            unclassified_legacy_events += 1
        raw_mv = attrs.get("measurementVersion")
        if raw_mv is not None:
            try:
                mv_check = int(raw_mv)
                if mv_check < 1 or mv_check > 100:
                    incompatible_versions += 1
            except (TypeError, ValueError):
                incompatible_versions += 1

        kind = ev_type.split(".", 2)[2].strip().lower()
        try:
            delta = int(metrics.get("itemCount", 1))
        except (TypeError, ValueError):
            delta = 1
        certainty = str(r.get("certainty") or "")

        key = (inst_id, wf_id, op_id, metric_id)
        entry = op_obs.get(key)
        if entry is None:
            entry = {
                "business_unit": b_unit,
                "measurement_version": mv,
                "observations": [],
            }
            op_obs[key] = entry
        entry["business_unit"] = b_unit
        entry["measurement_version"] = mv
        entry["observations"].append((kind, certainty, delta))

    expected_ops: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    for key, entry in op_obs.items():
        eff_outcome, eff_certainty, item_count, attempt_count, fail_attempts = resolve_effective_operation_outcome(
            entry["observations"]
        )
        expected_ops[key] = {
            "business_unit": entry["business_unit"],
            "measurement_version": entry["measurement_version"],
            "effective_outcome": eff_outcome,
            "certainty": eff_certainty,
            "item_count": item_count,
            "attempt_count": attempt_count,
            "failure_attempt_count": fail_attempts,
        }

    actual_runs: set[tuple[str, str]] = {(str(r.get("installation_id") or ""), str(r.get("run_id") or "")) for r in run_rows}
    actual_ops: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    duplicate_effective_ops = 0

    for r in op_rows:
        key = (
            str(r.get("installation_id") or ""),
            str(r.get("workflow_id") or "unknown"),
            str(r.get("operation_id") or ""),
            str(r.get("metric_id") or "default"),
        )
        if key in actual_ops:
            duplicate_effective_ops += 1
        actual_ops[key] = r

    diagnostics: list[dict[str, Any]] = []

    def add_diag(code: str, severity: str, detail: str, ref: dict[str, Any] | None = None) -> None:
        if len(diagnostics) < max_diagnostics:
            diagnostics.append({"code": code, "severity": severity, "detail": detail, **(ref or {})})

    missing_runs = sorted(expected_runs - actual_runs)
    extra_runs = sorted(actual_runs - expected_runs)
    for inst_id, run_id in missing_runs:
        add_diag(
            "MISSING_RUN", "ERROR", f"Missing workflow run projection for {run_id}", {"installationId": inst_id, "runId": run_id}
        )
    for inst_id, run_id in extra_runs:
        add_diag(
            "EXTRA_RUN",
            "ERROR",
            f"Extra workflow run projection without raw events for {run_id}",
            {"installationId": inst_id, "runId": run_id},
        )

    missing_op_count = 0
    extra_op_count = 0
    outcome_mismatch_count = 0
    item_count_mismatch_count = 0
    unit_mismatch_count = 0
    version_mismatch_count = 0

    for key, exp in expected_ops.items():
        inst_id, wf_id, op_id, metric_id = key
        act = actual_ops.get(key)
        ref = {"installationId": inst_id, "workflowId": wf_id, "operationId": op_id, "metricId": metric_id}
        if act is None:
            missing_op_count += 1
            add_diag("MISSING_OPERATION", "ERROR", f"Missing business operation projection for {op_id}/{metric_id}", ref)
            continue
        if str(act.get("effective_outcome") or "").lower() != exp["effective_outcome"]:
            outcome_mismatch_count += 1
            add_diag(
                "OUTCOME_MISMATCH",
                "ERROR",
                f"expected={exp['effective_outcome']} actual={act.get('effective_outcome')}",
                ref,
            )
        if int(act.get("item_count") or 0) != exp["item_count"]:
            item_count_mismatch_count += 1
            add_diag(
                "ITEM_COUNT_MISMATCH",
                "ERROR",
                f"expected={exp['item_count']} actual={act.get('item_count')}",
                ref,
            )
        if str(act.get("business_unit") or "unknown_unit") != exp["business_unit"]:
            unit_mismatch_count += 1
            add_diag(
                "BUSINESS_UNIT_MISMATCH",
                "ERROR",
                f"expected={exp['business_unit']} actual={act.get('business_unit')}",
                ref,
            )
        if int(act.get("measurement_version") or 0) != int(exp["measurement_version"] or 0):
            version_mismatch_count += 1
            add_diag(
                "MEASUREMENT_VERSION_MISMATCH",
                "ERROR",
                f"expected={exp['measurement_version']} actual={act.get('measurement_version')}",
                ref,
            )

    for key in actual_ops:
        if key not in expected_ops:
            inst_id, wf_id, op_id, metric_id = key
            extra_op_count += 1
            add_diag(
                "EXTRA_OPERATION",
                "ERROR",
                f"Extra business operation projection without raw events for {op_id}/{metric_id}",
                {"installationId": inst_id, "workflowId": wf_id, "operationId": op_id, "metricId": metric_id},
            )

    if duplicate_effective_ops:
        add_diag("DUPLICATE_EFFECTIVE_OPERATION", "ERROR", f"{duplicate_effective_ops} duplicate projection key(s)")
    if unclassified_legacy_events:
        add_diag("UNCLASSIFIED_LEGACY_EVENT", "INFO", f"{unclassified_legacy_events} legacy event(s) without businessUnit")

    error_drift = (
        len(missing_runs)
        + len(extra_runs)
        + missing_op_count
        + extra_op_count
        + outcome_mismatch_count
        + item_count_mismatch_count
        + unit_mismatch_count
        + version_mismatch_count
        + duplicate_effective_ops
    )

    return {
        "expectedRunCount": len(expected_runs),
        "actualRunCount": len(actual_runs),
        "expectedOperationCount": len(expected_ops),
        "actualOperationCount": len(actual_ops),
        "missingRunCount": len(missing_runs),
        "extraRunCount": len(extra_runs),
        "missingOperationCount": missing_op_count,
        "extraOperationCount": extra_op_count,
        "outcomeMismatchCount": outcome_mismatch_count,
        "itemCountMismatchCount": item_count_mismatch_count,
        "unitMismatchCount": unit_mismatch_count,
        "versionMismatchCount": version_mismatch_count,
        "duplicateEffectiveOperationCount": duplicate_effective_ops,
        "missingBusinessUnitEvents": missing_unit_events,
        "incompatibleMeasurementVersions": incompatible_versions,
        "unclassifiedLegacyEvents": unclassified_legacy_events,
        "projectionDriftCount": error_drift,
        "diagnostics": diagnostics,
        "consistent": error_drift == 0,
    }

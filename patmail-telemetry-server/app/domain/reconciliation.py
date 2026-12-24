"""Domain helpers for Phase 10.3 reconciliation and outcome progression."""

from __future__ import annotations

from typing import Any

# Operation outcome precedence: verified overrides pending/unknown/failed once confirmed;
# failure attempts are tracked separately so developer diagnostics are never lost.
OPERATION_OUTCOME_RANK: dict[str, int] = {
    "detected": 1,
    "processed": 2,
    "unknown": 3,
    "pending": 3,
    "skipped": 4,
    "failed": 5,
    "verified": 6,
}


def resolve_effective_operation_outcome(
    outcomes: list[tuple[str, str, int]],
) -> tuple[str, str, int, int, int]:
    """
    Compute (effective_outcome, certainty, item_count, attempt_count, failure_attempt_count)
    from ordered (outcome_kind, certainty, delta_count) observations for a single operation_id.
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
        rank = OPERATION_OUTCOME_RANK.get(norm_kind, 0)
        if rank >= best_rank:
            best_rank = rank
            best_outcome = norm_kind
            best_certainty = certainty or (
                "confirmed"
                if norm_kind in {"verified", "failed"}
                else "unconfirmed"
                if norm_kind in {"unknown", "pending"}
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
        if outcome in {"verified", "failed", "pending", "skipped", "detected", "processed", "unknown"}:
            b[outcome] += cnt
        else:
            b["unknown"] += cnt
        b["failureAttempts"] += int(row.get("failure_attempt_count") or 0)

    return [buckets[k] for k in sorted(buckets)]

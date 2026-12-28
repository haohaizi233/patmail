"""Domain helpers for Phase 10.3-R2 reconciliation, effective operation states, and lifecycle reduction."""

from __future__ import annotations

import json
from typing import Any

from app.domain.timestamps import parse_rfc3339_utc


def _event_sort_key(r: dict[str, Any]) -> tuple[int, int, int, str]:
    raw_us = r.get("occurred_at_us")
    if raw_us is not None:
        return (0, int(raw_us), int(r.get("sequence") or 0), str(r.get("event_id") or ""))
    raw_ts = str(r.get("occurred_at") or "")
    if raw_ts:
        try:
            _dt, _canon, epoch_us = parse_rfc3339_utc(raw_ts)
            return (0, epoch_us, int(r.get("sequence") or 0), str(r.get("event_id") or ""))
        except ValueError:
            pass
    return (1, 0, int(r.get("sequence") or 0), str(r.get("event_id") or ""))


# Single source of truth for workflow run terminal status & rank (shared with telemetry_repo).
TERMINAL_STATUSES = frozenset({"success", "partial_success", "failed", "cancelled", "interrupted", "blocked", "no_op"})
STATUS_RANK: dict[str, int] = {
    "unknown": 0,
    "started": 1,
    "running": 2,
    "waiting_for_confirmation": 3,
    "recovered": 4,
    "skipped": 5,
    "no_op": 5,
    "partial_success": 6,
    "cancelled": 6,
    "interrupted": 6,
    "blocked": 6,
    "failed": 7,
    "success": 8,
}

# Operation outcome precedence:
#   verified (6) > failed (5) > skipped (4) > unknown (3) > pending (2) > processed (1) > detected (0)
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
    """Compute (effective_outcome, certainty, item_count, attempt_count, failure_attempt_count)."""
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


def _is_event_eligible(r: dict[str, Any]) -> bool:
    """Determine whether a raw business.item.* event is eligible for official projections/metrics (R601)."""
    raw_elig = r.get("measurement_eligible")
    if raw_elig is not None:
        return bool(int(raw_elig))
    cls = str(r.get("measurement_classification") or "")
    if cls in {
        "legacy_unclassified",
        "incomplete_contract",
        "contract_unavailable",
        "unsupported_version",
        "invalid_contract",
        "rejected",
    }:
        return False
    b_unit = str(r.get("business_unit") or "")
    return bool(b_unit) and b_unit != "unknown_unit"


def reduce_workflow_run_from_events(events: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Deterministically reconstruct ExpectedWorkflowRun from raw immutable events (R602)."""
    non_visit = [r for r in events if str(r.get("event_type") or "") != "workflow.opened"]
    if not non_visit:
        return None
    sorted_rows = sorted(non_visit, key=_event_sort_key)
    first = sorted_rows[0]
    has_start = False
    has_terminal = False
    status = "started"
    status_rank = STATUS_RANK["started"]
    completed_at: str | None = None
    duration_ms: int | None = None
    error_count = 0
    wal_pending_steps: set[str] = set()
    invalid_terminal_transitions = 0
    seen_terminal_status: str | None = None

    for r in sorted_rows:
        ev_type = str(r.get("event_type") or "")
        out_status = str(r.get("outcome_status") or "")
        attrs = json.loads(str(r["attributes_json"])) if r.get("attributes_json") else {}

        if ev_type in {"workflow.started", "workflow.resumed"}:
            has_start = True
        if ev_type.startswith("workflow.") and out_status:
            rank = STATUS_RANK.get(out_status, 0)
            if out_status in TERMINAL_STATUSES:
                if seen_terminal_status and seen_terminal_status != out_status:
                    invalid_terminal_transitions += 1
                seen_terminal_status = out_status
                has_terminal = True
                completed_at = str(r.get("occurred_at") or "")
            if rank >= status_rank:
                status = out_status
                status_rank = rank
            if r.get("duration_ms") is not None:
                duration_ms = int(r["duration_ms"])

        wal_step = str(attrs.get("walStep") or "default")
        if ev_type in {"wal.intent.persisted", "wal.pending_verification"}:
            wal_pending_steps.add(wal_step)
        elif ev_type in {"wal.receipt.verified", "wal.not_sent"}:
            wal_pending_steps.discard(wal_step)

        if str(r.get("severity") or "") in {"error", "critical"}:
            error_count += 1

    if not has_start and not has_terminal:
        status = "missing_start"

    has_wal_pending = 1 if wal_pending_steps else 0
    if has_wal_pending:
        completeness_status = "pending_verification"
    elif not has_start:
        completeness_status = "missing_start"
    elif not has_terminal:
        completeness_status = "missing_terminal"
    else:
        completeness_status = "complete"

    return {
        "installation_id": str(first.get("installation_id") or ""),
        "run_id": str(first.get("run_id") or ""),
        "workflow_id": str(first.get("workflow_id") or "unknown"),
        "status": status,
        "completeness_status": completeness_status,
        "started_at": str(first.get("occurred_at") or ""),
        "completed_at": completed_at,
        "duration_ms": duration_ms,
        "error_count": error_count,
        "has_wal_pending": has_wal_pending,
        "invalid_terminal_transitions": invalid_terminal_transitions,
    }


def reconcile_raw_vs_projections(
    *,
    ev_rows: list[dict[str, Any]],
    run_rows: list[dict[str, Any]],
    op_rows: list[dict[str, Any]],
    measurement_version: int | None = None,
    metric_id_filter: str | None = None,
    business_unit_filter: str | None = None,
    max_diagnostics: int = 100,
    archived_windows: list[tuple[int, int]] | None = None,
) -> dict[str, Any]:
    """Independently reconstruct expected runs & eligible operations from raw events and compare to projections.

    Never reads materialized projections to compute expected values.
    """
    sorted_evs = sorted(ev_rows, key=_event_sort_key)

    evs_by_run: dict[tuple[str, str], list[dict[str, Any]]] = {}
    op_obs: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    missing_unit_events = 0
    incompatible_versions = 0
    unclassified_legacy_events = 0
    incomplete_contract_events = 0
    unavailable_contract_events = 0

    for r in sorted_evs:
        ev_type = str(r.get("event_type") or "")
        inst_id = str(r.get("installation_id") or "")
        wf_id = str(r.get("workflow_id") or "unknown")
        run_id = r.get("run_id")

        if run_id and ev_type != "workflow.opened":
            evs_by_run.setdefault((inst_id, str(run_id)), []).append(r)

        if not ev_type.startswith("business.item."):
            continue

        op_id, metric_id, b_unit, mv, attrs, metrics = _extract_event_fields(r)
        cls = str(r.get("measurement_classification") or "")
        if cls == "incomplete_contract":
            incomplete_contract_events += 1
        elif cls == "contract_unavailable":
            unavailable_contract_events += 1
        elif cls == "legacy_unclassified" or b_unit == "unknown_unit":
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

        # R601: Ineligible raw events are preserved for diagnostics and NEVER enter expected official operations.
        if not _is_event_eligible(r):
            continue

        # R603: Apply identical scope filters to expected operations.
        if measurement_version is not None and int(mv) != int(measurement_version):
            continue
        if metric_id_filter and metric_id != metric_id_filter:
            continue
        if business_unit_filter and b_unit != business_unit_filter:
            continue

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

    expected_runs: dict[tuple[str, str], dict[str, Any]] = {}
    for run_key, run_evs in evs_by_run.items():
        reduced = reduce_workflow_run_from_events(run_evs)
        if reduced is not None:
            expected_runs[run_key] = reduced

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

    actual_runs: dict[tuple[str, str], dict[str, Any]] = {}
    duplicate_run_projections = 0
    for r in run_rows:
        r_key = (str(r.get("installation_id") or ""), str(r.get("run_id") or ""))
        if r_key in actual_runs:
            duplicate_run_projections += 1
        actual_runs[r_key] = r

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

    def add_diag(
        code: str,
        severity: str,
        detail: str,
        *,
        expected: Any = None,
        actual: Any = None,
        category: str = "projection_drift",
        recovery_action: str = "rebuild_projections",
        ref: dict[str, Any] | None = None,
    ) -> None:
        if len(diagnostics) < max_diagnostics:
            item: dict[str, Any] = {
                "code": code,
                "severity": severity,
                "detail": detail,
                "message": detail,
                "category": category,
                "recoveryAction": recovery_action,
            }
            if expected is not None:
                item["expected"] = expected
            if actual is not None:
                item["actual"] = actual
            if ref:
                item.update(ref)
            diagnostics.append(item)

    missing_runs = sorted(set(expected_runs) - set(actual_runs))
    raw_extra_runs = sorted(set(actual_runs) - set(expected_runs))
    extra_runs: list[tuple[str, str]] = []
    archived_extra_runs: list[tuple[str, str]] = []
    if archived_windows:
        for rk in raw_extra_runs:
            run_row = actual_runs.get(rk) or {}
            s_us = run_row.get("started_at_us")
            is_archived = False
            if s_us is not None:
                try:
                    s_int = int(s_us)
                    is_archived = any(lo <= s_int <= hi for lo, hi in archived_windows)
                except (TypeError, ValueError):
                    is_archived = False
            if is_archived:
                archived_extra_runs.append(rk)
            else:
                extra_runs.append(rk)
    else:
        extra_runs = raw_extra_runs
    run_status_mismatch = 0
    run_completeness_mismatch = 0
    run_workflow_mismatch = 0
    run_start_time_mismatch = 0
    run_completion_time_mismatch = 0
    run_error_count_mismatch = 0
    invalid_terminal_transitions = 0

    for inst_id, run_id in missing_runs:
        add_diag(
            "MISSING_RUN",
            "ERROR",
            f"Missing workflow run projection for {run_id}",
            expected="present",
            actual="missing",
            category="workflow_run",
            ref={"installationId": inst_id, "runId": run_id},
        )
    for inst_id, run_id in extra_runs:
        add_diag(
            "EXTRA_RUN",
            "ERROR",
            f"Extra workflow run projection without raw events for {run_id}",
            expected="missing",
            actual="present",
            category="workflow_run",
            ref={"installationId": inst_id, "runId": run_id},
        )
    for inst_id, run_id in archived_extra_runs:
        add_diag(
            "ARCHIVED_RAW_EVENTS_RUN",
            "INFO",
            f"Workflow run {run_id} falls inside a verified raw-event archive manifest",
            expected="archived",
            actual="present",
            category="retention_archive",
            ref={"installationId": inst_id, "runId": run_id},
        )

    for r_key, exp_run in expected_runs.items():
        if exp_run.get("invalid_terminal_transitions"):
            invalid_terminal_transitions += int(exp_run["invalid_terminal_transitions"])
            add_diag(
                "INVALID_TERMINAL_TRANSITION",
                "WARNING",
                f"Run {r_key[1]} received conflicting terminal events",
                category="workflow_lifecycle",
                recovery_action="inspect_run_events",
                ref={"installationId": r_key[0], "runId": r_key[1]},
            )
        act_run = actual_runs.get(r_key)
        if act_run is None:
            continue
        ref = {"installationId": r_key[0], "runId": r_key[1], "workflowId": exp_run["workflow_id"]}
        if str(act_run.get("status") or "") != exp_run["status"]:
            run_status_mismatch += 1
            add_diag(
                "RUN_STATUS_MISMATCH",
                "ERROR",
                f"Run {r_key[1]} status expected={exp_run['status']} actual={act_run.get('status')}",
                expected=exp_run["status"],
                actual=act_run.get("status"),
                category="workflow_run",
                ref=ref,
            )
        if (
            act_run.get("completeness_status") is not None
            and str(act_run.get("completeness_status") or "") != exp_run["completeness_status"]
        ):
            run_completeness_mismatch += 1
            add_diag(
                "RUN_COMPLETENESS_MISMATCH",
                "ERROR",
                f"Run {r_key[1]} completeness expected={exp_run['completeness_status']} actual={act_run.get('completeness_status')}",
                expected=exp_run["completeness_status"],
                actual=act_run.get("completeness_status"),
                category="workflow_run",
                ref=ref,
            )
        if act_run.get("workflow_id") is not None and str(act_run.get("workflow_id") or "") != exp_run["workflow_id"]:
            run_workflow_mismatch += 1
            add_diag(
                "RUN_WORKFLOW_MISMATCH",
                "ERROR",
                f"Run {r_key[1]} workflowId expected={exp_run['workflow_id']} actual={act_run.get('workflow_id')}",
                expected=exp_run["workflow_id"],
                actual=act_run.get("workflow_id"),
                category="workflow_run",
                ref=ref,
            )
        if "started_at" in act_run and str(act_run.get("started_at") or "") != exp_run["started_at"]:
            run_start_time_mismatch += 1
            add_diag(
                "RUN_START_TIME_MISMATCH",
                "ERROR",
                f"Run {r_key[1]} started_at mismatch",
                expected=exp_run["started_at"],
                actual=act_run.get("started_at"),
                category="workflow_run",
                ref=ref,
            )
        if "completed_at" in act_run and (act_run.get("completed_at") or None) != (exp_run.get("completed_at") or None):
            run_completion_time_mismatch += 1
            add_diag(
                "RUN_COMPLETION_TIME_MISMATCH",
                "ERROR",
                f"Run {r_key[1]} completed_at mismatch",
                expected=exp_run.get("completed_at"),
                actual=act_run.get("completed_at"),
                category="workflow_run",
                ref=ref,
            )
        if "error_count" in act_run and int(act_run.get("error_count") or 0) != int(exp_run["error_count"]):
            run_error_count_mismatch += 1
            add_diag(
                "RUN_ERROR_COUNT_MISMATCH",
                "ERROR",
                f"Run {r_key[1]} error_count expected={exp_run['error_count']} actual={act_run.get('error_count')}",
                expected=exp_run["error_count"],
                actual=act_run.get("error_count"),
                category="workflow_run",
                ref=ref,
            )

    if duplicate_run_projections:
        add_diag("DUPLICATE_RUN_PROJECTION", "ERROR", f"{duplicate_run_projections} duplicate run projection key(s)")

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
            add_diag(
                "MISSING_OPERATION",
                "ERROR",
                f"Missing business operation projection for {op_id}/{metric_id}",
                expected="present",
                actual="missing",
                category="business_operation",
                ref=ref,
            )
            continue
        if str(act.get("effective_outcome") or "").lower() != exp["effective_outcome"]:
            outcome_mismatch_count += 1
            add_diag(
                "OUTCOME_MISMATCH",
                "ERROR",
                f"expected={exp['effective_outcome']} actual={act.get('effective_outcome')}",
                expected=exp["effective_outcome"],
                actual=act.get("effective_outcome"),
                category="business_operation",
                ref=ref,
            )
        if int(act.get("item_count") or 0) != exp["item_count"]:
            item_count_mismatch_count += 1
            add_diag(
                "ITEM_COUNT_MISMATCH",
                "ERROR",
                f"expected={exp['item_count']} actual={act.get('item_count')}",
                expected=exp["item_count"],
                actual=act.get("item_count"),
                category="business_operation",
                ref=ref,
            )
        if str(act.get("business_unit") or "unknown_unit") != exp["business_unit"]:
            unit_mismatch_count += 1
            add_diag(
                "BUSINESS_UNIT_MISMATCH",
                "ERROR",
                f"expected={exp['business_unit']} actual={act.get('business_unit')}",
                expected=exp["business_unit"],
                actual=act.get("business_unit"),
                category="business_operation",
                ref=ref,
            )
        if int(act.get("measurement_version") or 0) != int(exp["measurement_version"] or 0):
            version_mismatch_count += 1
            add_diag(
                "MEASUREMENT_VERSION_MISMATCH",
                "ERROR",
                f"expected={exp['measurement_version']} actual={act.get('measurement_version')}",
                expected=exp["measurement_version"],
                actual=act.get("measurement_version"),
                category="business_operation",
                ref=ref,
            )

    for key in actual_ops:
        if key not in expected_ops:
            inst_id, wf_id, op_id, metric_id = key
            extra_op_count += 1
            add_diag(
                "EXTRA_OPERATION",
                "ERROR",
                f"Extra business operation projection without raw events for {op_id}/{metric_id}",
                expected="missing",
                actual="present",
                category="business_operation",
                ref={"installationId": inst_id, "workflowId": wf_id, "operationId": op_id, "metricId": metric_id},
            )

    if duplicate_effective_ops:
        add_diag("DUPLICATE_EFFECTIVE_OPERATION", "ERROR", f"{duplicate_effective_ops} duplicate projection key(s)")
    if unclassified_legacy_events:
        add_diag(
            "UNCLASSIFIED_LEGACY_EVENT",
            "WARNING",
            f"{unclassified_legacy_events} unclassified legacy event(s) isolated from official metrics",
            category="measurement_eligibility",
            recovery_action="reclassify_events",
        )
    if incomplete_contract_events:
        add_diag(
            "INCOMPLETE_CONTRACT_EVENT",
            "WARNING",
            f"{incomplete_contract_events} incomplete contract event(s) isolated from official metrics",
            category="measurement_eligibility",
            recovery_action="fix_client_contract_and_reclassify",
        )
    if unavailable_contract_events:
        add_diag(
            "CONTRACT_UNAVAILABLE_EVENT",
            "WARNING",
            f"{unavailable_contract_events} event(s) pending measurement catalog recovery",
            category="measurement_eligibility",
            recovery_action="restore_catalog_and_reclassify",
        )

    error_drift = (
        len(missing_runs)
        + len(extra_runs)
        + duplicate_run_projections
        + run_status_mismatch
        + run_completeness_mismatch
        + run_workflow_mismatch
        + run_start_time_mismatch
        + run_completion_time_mismatch
        + run_error_count_mismatch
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
        "archivedExtraRunCount": len(archived_extra_runs),
        "duplicateRunProjectionCount": duplicate_run_projections,
        "runStatusMismatchCount": run_status_mismatch,
        "runCompletenessMismatchCount": run_completeness_mismatch,
        "runWorkflowMismatchCount": run_workflow_mismatch,
        "runStartTimeMismatchCount": run_start_time_mismatch,
        "runCompletionTimeMismatchCount": run_completion_time_mismatch,
        "runErrorCountMismatchCount": run_error_count_mismatch,
        "invalidTerminalTransitionCount": invalid_terminal_transitions,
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
        "incompleteContractEvents": incomplete_contract_events,
        "unavailableContractEvents": unavailable_contract_events,
        "projectionDriftCount": error_drift,
        "diagnostics": diagnostics,
        "consistent": error_drift == 0,
    }

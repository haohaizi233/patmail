"""Domain helpers: deterministic error fingerprinting, percentiles, health state, and RunEligibilityPolicy."""

from __future__ import annotations

import hashlib
import math
from datetime import UTC, datetime
from enum import StrEnum
from typing import Any


class RunEligibility(StrEnum):
    """Unified classification for workflow_runs_v2 rows across all analytics endpoints."""

    VALID_RUN = "VALID_RUN"
    VISIT_ONLY = "VISIT_ONLY"
    ORPHAN_EVENT = "ORPHAN_EVENT"
    INCOMPLETE_RUN = "INCOMPLETE_RUN"
    PENDING_VERIFICATION = "PENDING_VERIFICATION"
    INVALID_TRANSITION = "INVALID_TRANSITION"


class RunEligibilityPolicy:
    """Single source of truth deciding which workflow run rows enter aggregate counts."""

    TERMINAL_STATUSES = frozenset(
        {"success", "completed", "partial_success", "failed", "cancelled", "interrupted", "blocked", "no_op"}
    )
    FINISHED_EVENT_TYPES = frozenset(
        {
            "workflow.completed",
            "workflow.failed",
            "workflow.cancelled",
            "workflow.blocked",
            "workflow.interrupted",
            "workflow.partially_completed",
        }
    )
    VALID_STATUSES = TERMINAL_STATUSES | frozenset(
        {"started", "running", "waiting_for_confirmation", "recovered", "skipped", "unknown", "missing_start"}
    )

    @classmethod
    def classify_run(cls, run: dict[str, Any]) -> RunEligibility:
        status = str(run.get("status") or "").strip().lower()
        event_type = str(run.get("event_type") or "").strip().lower()
        completeness = str(run.get("completeness_status") or "").strip().lower()
        has_wal_pending = int(run.get("has_wal_pending") or 0) == 1

        if event_type == "workflow.opened" or status == "visit_only":
            return RunEligibility.VISIT_ONLY
        if status and status not in cls.VALID_STATUSES:
            return RunEligibility.INVALID_TRANSITION
        if status == "missing_start":
            return RunEligibility.ORPHAN_EVENT
        if has_wal_pending:
            return RunEligibility.PENDING_VERIFICATION
        if completeness == "missing_start":
            # Has a real terminal status (not status == 'missing_start') but lacked a start event.
            return RunEligibility.INCOMPLETE_RUN if status in cls.TERMINAL_STATUSES else RunEligibility.ORPHAN_EVENT
        return RunEligibility.VALID_RUN

    @classmethod
    def is_child_run(cls, run: dict[str, Any]) -> bool:
        parent = run.get("parent_run_id")
        return bool(parent and str(parent).strip())

    @classmethod
    def is_counted_run(cls, run: dict[str, Any], *, include_children: bool = False) -> bool:
        if not include_children and cls.is_child_run(run):
            return False
        eligibility = cls.classify_run(run)
        return eligibility in {
            RunEligibility.VALID_RUN,
            RunEligibility.PENDING_VERIFICATION,
            RunEligibility.INCOMPLETE_RUN,
        }


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def compute_error_fingerprint(
    workflow_id: str | None,
    error_category: str | None,
    error_code: str | None,
    component_id: str | None,
    stack_signature: str | None,
) -> str:
    raw = "|".join(
        [
            (workflow_id or "global").lower(),
            (error_category or "UNKNOWN").upper(),
            (error_code or "UNKNOWN").upper(),
            (component_id or "unknown").lower(),
            (stack_signature or "none")[:120],
        ]
    )
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]
    return f"err_{digest}"


def percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    rank = (len(ordered) - 1) * (pct / 100.0)
    lo = math.floor(rank)
    hi = math.ceil(rank)
    if lo == hi:
        return float(ordered[lo])
    weight = rank - lo
    return float(ordered[lo] * (1.0 - weight) + ordered[hi] * weight)


def classify_installation_status(
    last_received_at: str | None,
    last_sync_error: str | None,
    now: datetime | None = None,
) -> str:
    if last_sync_error:
        return "sync_failed"
    if not last_received_at:
        return "unknown"
    try:
        ts = datetime.fromisoformat(last_received_at.replace("Z", "+00:00"))
    except ValueError:
        return "unknown"
    ref = now or datetime.now(UTC)
    age_hours = (ref - ts).total_seconds() / 3600.0
    if age_hours <= 26:
        return "healthy"
    if age_hours <= 72:
        return "delayed"
    return "stale"

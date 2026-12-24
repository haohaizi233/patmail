"""Domain helpers: deterministic error fingerprinting, percentiles, and health state."""

from __future__ import annotations

import hashlib
import math
from datetime import UTC, datetime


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

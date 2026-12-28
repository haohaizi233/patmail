"""Unified WindowDefinition domain model for dynamic lunch-window policy consistency (Phase 12.2)."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_HHMM_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")


def _parse_hhmm_minutes(hhmm: str) -> int:
    m = _HHMM_RE.match(hhmm.strip())
    if not m:
        raise ValueError(f"INVALID_WINDOW_TIME: expected HH:MM, got {hhmm!r}")
    return int(m.group(1)) * 60 + int(m.group(2))


@dataclass(frozen=True)
class WindowDefinition:
    policy_id: str
    policy_revision: int
    timezone: str
    window_start: str
    window_end: str
    stagger_minutes: int = 90
    batch_limit: int = 250
    max_batch_bytes: int = 256 * 1024
    upload_enabled: bool = True
    effective_from: str | None = None

    def validate(self) -> WindowDefinition:
        try:
            ZoneInfo(self.timezone)
        except (ZoneInfoNotFoundError, ValueError, KeyError) as exc:
            raise ValueError(f"INVALID_WINDOW_TIMEZONE: {self.timezone!r}") from exc
        start_min = _parse_hhmm_minutes(self.window_start)
        end_min = _parse_hhmm_minutes(self.window_end)
        if end_min <= start_min:
            raise ValueError(f"CROSS_MIDNIGHT_OR_EMPTY_WINDOW_UNSUPPORTED: [{self.window_start}, {self.window_end})")
        if self.stagger_minutes < 0 or self.stagger_minutes > 720:
            raise ValueError(f"INVALID_STAGGER_MINUTES: {self.stagger_minutes}")
        if self.batch_limit < 1 or self.batch_limit > 1000:
            raise ValueError(f"INVALID_BATCH_LIMIT: {self.batch_limit}")
        return self

    def bounds_for_date(self, target_date: str) -> tuple[datetime, datetime]:
        """Return UTC half-open [start, end) datetimes for the given local business date YYYY-MM-DD."""
        self.validate()
        tz = ZoneInfo(self.timezone)
        start_local = datetime.fromisoformat(f"{target_date}T{self.window_start}:00").replace(tzinfo=tz)
        end_local = datetime.fromisoformat(f"{target_date}T{self.window_end}:00").replace(tzinfo=tz)
        return start_local.astimezone(UTC), end_local.astimezone(UTC)

    def contains(self, ts_utc: datetime, target_date: str) -> bool:
        start_utc, end_utc = self.bounds_for_date(target_date)
        eff = ts_utc.astimezone(UTC)
        return start_utc <= eff < end_utc

    def to_dict(self) -> dict[str, Any]:
        return {
            "policyId": self.policy_id,
            "policyRevision": self.policy_revision,
            "timezone": self.timezone,
            "windowStart": self.window_start,
            "windowEnd": self.window_end,
            "staggerMinutes": self.stagger_minutes,
            "batchLimit": self.batch_limit,
            "maxBatchBytes": self.max_batch_bytes,
            "uploadEnabled": self.upload_enabled,
            "effectiveFrom": self.effective_from,
            "interval": "[start, end)",
        }


DEFAULT_WINDOW_DEFINITION = WindowDefinition(
    policy_id="enterprise-default",
    policy_revision=0,
    timezone="Asia/Shanghai",
    window_start="12:00",
    window_end="14:00",
    stagger_minutes=90,
    batch_limit=250,
    max_batch_bytes=256 * 1024,
    upload_enabled=True,
)


def resolve_effective_window(
    policy_doc: dict[str, Any] | None,
    *,
    default_timezone: str = "Asia/Shanghai",
    default_batch_limit: int = 250,
    default_max_batch_bytes: int = 256 * 1024,
) -> WindowDefinition:
    """Build a validated WindowDefinition from a published policy document, falling back safely."""
    if not isinstance(policy_doc, dict):
        return WindowDefinition(
            policy_id="enterprise-default",
            policy_revision=0,
            timezone=default_timezone,
            window_start="12:00",
            window_end="14:00",
            stagger_minutes=90,
            batch_limit=default_batch_limit,
            max_batch_bytes=default_max_batch_bytes,
            upload_enabled=True,
        ).validate()
    raw_sync = policy_doc.get("sync")
    sync: dict[str, Any] = raw_sync if isinstance(raw_sync, dict) else {}
    raw_tz = str(sync.get("timezone") or default_timezone).strip() or default_timezone
    raw_start = str(sync.get("windowStart") or "12:00").strip()
    raw_end = str(sync.get("windowEnd") or "14:00").strip()
    raw_jitter = sync.get("jitterMinutes")
    raw_batch = sync.get("maxBatchEvents")
    raw_bytes = sync.get("maxBatchBytes")
    return WindowDefinition(
        policy_id=str(policy_doc.get("policyId") or "enterprise-default"),
        policy_revision=int(policy_doc.get("revision") or 0),
        timezone=raw_tz,
        window_start=raw_start,
        window_end=raw_end,
        stagger_minutes=int(raw_jitter) if raw_jitter is not None else 90,
        batch_limit=int(raw_batch) if raw_batch is not None else default_batch_limit,
        max_batch_bytes=int(raw_bytes) if raw_bytes is not None else default_max_batch_bytes,
        upload_enabled=bool(sync.get("enabled", True)),
        effective_from=str(policy_doc.get("publishedAt")) if policy_doc.get("publishedAt") else None,
    ).validate()

"""Shared strict RFC3339 timestamp parsing, epoch microsecond conversion, and filter validation (E02).

Supports explicit UTC 'Z' and '±HH:MM' offsets with optional fractional seconds across the full
datetime range (0001-01-01T00:00:00Z .. 9999-12-31T23:59:59.999999Z) using integer timedelta
arithmetic so Windows datetime.timestamp() never overflows on year 0001.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_EPOCH_UTC = datetime(1970, 1, 1, tzinfo=UTC)
_RFC3339_RE = re.compile(
    r"^(?P<y>\d{4})-(?P<m>\d{2})-(?P<d>\d{2})[Tt ]"
    r"(?P<H>\d{2}):(?P<M>\d{2}):(?P<S>\d{2})"
    r"(?:\.(?P<frac>\d{1,9}))?"
    r"(?P<tz>[Zz]|[+-]\d{2}:\d{2})$"
)
_DATE_ONLY_RE = re.compile(r"^(?P<y>\d{4})-(?P<m>\d{2})-(?P<d>\d{2})$")
_ALIAS_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*$")
_ALLOWED_TIME_COLUMNS = frozenset({"occurred_at_us", "started_at_us", "last_occurred_at_us", "received_at_us"})
DEFAULT_REPORT_TIMEZONE = "Asia/Shanghai"


class ReportTimeRangeError(ValueError):
    """Domain error for invalid report/rebuild/reconcile date or timestamp filters (F1)."""

    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(message)
        self.error_code = error_code


def validate_iana_timezone(tz_name: str) -> ZoneInfo:
    if not isinstance(tz_name, str) or not tz_name.strip():
        raise ReportTimeRangeError("INVALID_REPORT_TIMEZONE", "Report timezone must be a non-empty IANA timezone name")
    clean = tz_name.strip()
    try:
        return ZoneInfo(clean)
    except (ZoneInfoNotFoundError, ValueError, KeyError) as exc:
        raise ReportTimeRangeError("INVALID_REPORT_TIMEZONE", f"Unknown IANA timezone: {clean!r}") from exc


def epoch_us_to_datetime_utc(epoch_us: int) -> datetime:
    """Convert signed epoch microseconds back to UTC datetime across full 0001..9999 range."""
    return _EPOCH_UTC + timedelta(microseconds=int(epoch_us))


def epoch_us_to_business_date(epoch_us: int, timezone: str = DEFAULT_REPORT_TIMEZONE) -> str:
    """Convert UTC epoch microseconds to YYYY-MM-DD calendar date in the configured business timezone."""
    tz = validate_iana_timezone(timezone)
    return epoch_us_to_datetime_utc(epoch_us).astimezone(tz).date().isoformat()


def business_date_bounds_us(date_key: str, timezone: str = DEFAULT_REPORT_TIMEZONE) -> tuple[int, int]:
    """Return [start_inclusive_us, end_exclusive_us) for a local calendar day YYYY-MM-DD."""
    tz = validate_iana_timezone(timezone)
    try:
        d = date.fromisoformat(date_key)
    except ValueError as exc:
        raise ReportTimeRangeError("INVALID_DATE_RANGE", f"Invalid calendar date: {date_key!r}") from exc
    start_local = datetime(d.year, d.month, d.day, 0, 0, 0, tzinfo=tz)
    next_day = d + timedelta(days=1)
    end_local = datetime(next_day.year, next_day.month, next_day.day, 0, 0, 0, tzinfo=tz)
    try:
        start_us = datetime_to_epoch_us(start_local.astimezone(UTC))
        end_us = datetime_to_epoch_us(end_local.astimezone(UTC))
    except (ValueError, OverflowError) as exc:
        raise ReportTimeRangeError("INVALID_DATE_RANGE", f"Calendar date out of supported range: {date_key!r}") from exc
    return start_us, end_us


@dataclass(frozen=True)
class ReportTimeRange:
    """Canonical immutable report/rebuild/reconcile time range on UTC epoch-microsecond axis (F1)."""

    from_us: int | None
    to_us: int | None
    to_inclusive: bool
    timezone: str
    raw_from: str | None
    raw_to: str | None
    canonical_from: str | None
    canonical_to: str | None
    from_kind: str | None
    to_kind: str | None

    @property
    def is_bounded(self) -> bool:
        return self.from_us is not None or self.to_us is not None

    def sql_clause(self, column_key: str, *, table_alias: str | None = None) -> tuple[str, list[Any]]:
        if column_key not in _ALLOWED_TIME_COLUMNS:
            raise ValueError(f"Disallowed time column key: {column_key!r}")
        if table_alias is not None and not _ALIAS_RE.match(table_alias):
            raise ValueError(f"Disallowed SQL table alias: {table_alias!r}")
        if not self.is_bounded:
            return "", []
        col = f"{table_alias}.{column_key}" if table_alias else column_key
        parts: list[str] = [f" AND {col} IS NOT NULL"]
        params: list[Any] = []
        if self.from_us is not None:
            parts.append(f" AND {col} >= ?")
            params.append(int(self.from_us))
        if self.to_us is not None:
            op = "<=" if self.to_inclusive else "<"
            parts.append(f" AND {col} {op} ?")
            params.append(int(self.to_us))
        return "".join(parts), params

    def matches_us(self, epoch_us: int | None) -> bool:
        if not self.is_bounded:
            return True
        if epoch_us is None:
            return False
        if self.from_us is not None and epoch_us < self.from_us:
            return False
        if self.to_us is not None:
            if self.to_inclusive:
                if epoch_us > self.to_us:
                    return False
            elif epoch_us >= self.to_us:
                return False
        return True

    def audit_dict(self) -> dict[str, Any]:
        return {
            "timezone": self.timezone,
            "from": self.raw_from,
            "to": self.raw_to,
            "fromKind": self.from_kind,
            "toKind": self.to_kind,
            "canonicalFromUtc": self.canonical_from,
            "canonicalToUtc": self.canonical_to,
            "fromEpochUs": self.from_us,
            "toEpochUs": self.to_us,
            "toInclusive": self.to_inclusive,
            "bounded": self.is_bounded,
        }


def parse_report_time_range(
    date_from: str | None,
    date_to: str | None,
    *,
    timezone: str = DEFAULT_REPORT_TIMEZONE,
) -> ReportTimeRange:
    """Parse report/reconcile/rebuild boundaries accepting YYYY-MM-DD (local business TZ) or strict RFC3339."""
    validate_iana_timezone(timezone)
    from_us: int | None = None
    to_us: int | None = None
    to_inclusive = True
    canon_from: str | None = None
    canon_to: str | None = None
    from_kind: str | None = None
    to_kind: str | None = None

    if date_from is not None:
        if not isinstance(date_from, str) or not date_from.strip():
            raise ReportTimeRangeError("INVALID_DATE_RANGE", "'from' must not be empty when provided")
        text = date_from.strip()
        if _DATE_ONLY_RE.match(text):
            start_us, _end_us = business_date_bounds_us(text, timezone)
            from_us = start_us
            canon_from = epoch_us_to_datetime_utc(start_us).isoformat().replace("+00:00", "Z")
            from_kind = "date"
        else:
            try:
                _dt, canon_from, from_us = parse_rfc3339_utc(text)
            except ValueError as exc:
                raise ReportTimeRangeError("INVALID_DATE_RANGE", str(exc)) from exc
            from_kind = "timestamp"

    if date_to is not None:
        if not isinstance(date_to, str) or not date_to.strip():
            raise ReportTimeRangeError("INVALID_DATE_RANGE", "'to' must not be empty when provided")
        text = date_to.strip()
        if _DATE_ONLY_RE.match(text):
            _start_us, end_excl_us = business_date_bounds_us(text, timezone)
            to_us = end_excl_us
            to_inclusive = False
            canon_to = epoch_us_to_datetime_utc(end_excl_us).isoformat().replace("+00:00", "Z")
            to_kind = "date"
        else:
            try:
                _dt, canon_to, to_us = parse_rfc3339_utc(text)
            except ValueError as exc:
                raise ReportTimeRangeError("INVALID_DATE_RANGE", str(exc)) from exc
            to_inclusive = True
            to_kind = "timestamp"

    if from_us is not None and to_us is not None:
        if to_inclusive and from_us > to_us:
            raise ReportTimeRangeError("INVALID_DATE_RANGE", "'from' must be less than or equal to 'to'")
        if not to_inclusive and from_us >= to_us:
            raise ReportTimeRangeError("INVALID_DATE_RANGE", "'from' must be earlier than exclusive 'to' boundary")

    return ReportTimeRange(
        from_us=from_us,
        to_us=to_us,
        to_inclusive=to_inclusive,
        timezone=timezone.strip(),
        raw_from=date_from.strip() if isinstance(date_from, str) else None,
        raw_to=date_to.strip() if isinstance(date_to, str) else None,
        canonical_from=canon_from,
        canonical_to=canon_to,
        from_kind=from_kind,
        to_kind=to_kind,
    )


def datetime_to_epoch_us(dt_utc: datetime) -> int:
    """Convert timezone-aware UTC datetime to exact signed epoch microseconds without OS limits."""
    delta = dt_utc.astimezone(UTC) - _EPOCH_UTC
    return (delta.days * 86_400 + delta.seconds) * 1_000_000 + delta.microseconds


def parse_rfc3339_utc(raw: str) -> tuple[datetime, str, int]:
    """Strictly parse an RFC3339 timestamp with explicit timezone offset.

    Returns (dt_utc, canonical_utc_iso, epoch_microseconds).
    Raises ValueError on empty, naive, malformed, or out-of-range strings.
    """
    if not isinstance(raw, str):
        raise ValueError("Timestamp must be a string")
    text = raw.strip()
    if not text:
        raise ValueError("Timestamp must not be empty")
    match = _RFC3339_RE.match(text)
    if match is None:
        raise ValueError(f"Invalid RFC3339 timestamp (requires explicit timezone offset or 'Z'): {raw!r}")

    tz = match.group("tz")
    if tz not in ("Z", "z"):
        tz_h = int(tz[1:3])
        tz_m = int(tz[4:6])
        if tz_h > 23 or tz_m > 59:
            raise ValueError(f"Invalid timezone offset in RFC3339 timestamp: {raw!r}")

    norm = text.replace("Z", "+00:00").replace("z", "+00:00").replace("t", "T")
    # Truncate nanoseconds to microseconds if >6 fractional digits while preserving syntax check above.
    frac = match.group("frac")
    if frac and len(frac) > 6:
        dot_idx = norm.index(".")
        tz_start = dot_idx + 1 + len(frac)
        norm = f"{norm[:dot_idx]}.{frac[:6]}{norm[tz_start:]}"
    try:
        dt = datetime.fromisoformat(norm)
        if dt.tzinfo is None:
            raise ValueError(f"Timestamp missing timezone offset: {raw!r}")
        dt_utc = dt.astimezone(UTC)
    except (ValueError, OverflowError) as exc:
        raise ValueError(f"Invalid or out-of-range RFC3339 timestamp: {raw!r}") from exc
    canonical = dt_utc.isoformat().replace("+00:00", "Z")
    return dt_utc, canonical, datetime_to_epoch_us(dt_utc)


def validate_filter_range(
    date_from: str | None,
    date_to: str | None,
) -> tuple[str | None, str | None, int | None, int | None]:
    """Validate optional 'from' / 'to' query boundaries.

    Distinguishes omitted (None) from explicitly provided empty/whitespace strings ('', '   ').
    Returns (canonical_from, canonical_to, from_us, to_us).
    Raises ValueError on empty, naive, malformed, or reversed ranges.
    """
    norm_from: str | None = None
    norm_to: str | None = None
    from_us: int | None = None
    to_us: int | None = None

    if date_from is not None:
        if not isinstance(date_from, str) or not date_from.strip():
            raise ValueError("'from' timestamp must not be empty when provided")
        _dt_f, norm_from, from_us = parse_rfc3339_utc(date_from)

    if date_to is not None:
        if not isinstance(date_to, str) or not date_to.strip():
            raise ValueError("'to' timestamp must not be empty when provided")
        _dt_t, norm_to, to_us = parse_rfc3339_utc(date_to)

    if from_us is not None and to_us is not None and from_us > to_us:
        raise ValueError("'from' timestamp must be less than or equal to 'to'")

    return norm_from, norm_to, from_us, to_us

"""Shared strict RFC3339 timestamp parsing, epoch microsecond conversion, and filter validation (E02).

Supports explicit UTC 'Z' and '±HH:MM' offsets with optional fractional seconds across the full
datetime range (0001-01-01T00:00:00Z .. 9999-12-31T23:59:59.999999Z) using integer timedelta
arithmetic so Windows datetime.timestamp() never overflows on year 0001.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime

_EPOCH_UTC = datetime(1970, 1, 1, tzinfo=UTC)
_RFC3339_RE = re.compile(
    r"^(?P<y>\d{4})-(?P<m>\d{2})-(?P<d>\d{2})[Tt ]"
    r"(?P<H>\d{2}):(?P<M>\d{2}):(?P<S>\d{2})"
    r"(?:\.(?P<frac>\d{1,9}))?"
    r"(?P<tz>[Zz]|[+-]\d{2}:\d{2})$"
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

"""Phase 12.1 Scoped Analytics & Aggregation Repository.

Dual-backend compatible (PostgreSQL 16 + SQLite) reusing RunEligibilityPolicy,
ReportTimeRange, TenantScope, and dynamic workflow catalogs without mutating
any Phase 12.0 metric semantics.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from app.core.database import Database
from app.domain.analytics import (
    RunEligibilityPolicy,
    classify_installation_status,
    percentile,
    utc_now_iso,
)
from app.domain.reconciliation import aggregate_effective_operations, summarize_volume_by_unit
from app.domain.timestamps import (
    DEFAULT_REPORT_TIMEZONE,
    ReportTimeRange,
    ReportTimeRangeError,
    epoch_us_to_business_date,
    epoch_us_to_datetime_utc,
    parse_report_time_range,
    parse_rfc3339_utc,
    validate_iana_timezone,
)
from app.repositories.phase10_repo import Phase10Repository
from app.repositories.telemetry_repo import _baseline_applies, _dept_clause, _row_to_dict, org_has_identity_data_in_tx
from app.security.auth import TenantScope

METRIC_DEFINITIONS_VERSION = "2026.12.phase12-1"
MIN_SAMPLE_THRESHOLD = 10
MAX_RANGE_DAYS = 366

NETWORK_TERMINAL_EVENT_TYPES: tuple[str, ...] = (
    "api.request.completed",
    "api.request.failed",
    "api.request.timeout",
    "agent.request.completed",
    "agent.request.failed",
    "download.completed",
    "download.failed",
    "download.interrupted",
)

VALID_COMPARISONS = frozenset({"none", "previous_period", "previous_month", "same_days_last_month"})
VALID_GRANULARITIES = frozenset({"auto", "hour", "day", "week", "month"})


def _effective_run_dept_expr(alias: str = "", *, strict_business_only: bool = False) -> str:
    """Resolve a run's effective department SQL expression.

    CR-03: When strict_business_only=True (any org with Phase 12.5 identity/business-dept data),
    NEVER fall back to terminal registration department_id (e.g. OPS). Only resolved
    business_department_id counts toward a named business department; unknown/legacy/conflict
    runs map to NULL (unassigned).
    """
    pfx = f"{alias}." if alias else ""
    resolved_bdept = (
        f"CASE WHEN {pfx}department_state = 'resolved' "
        f"AND {pfx}business_department_id IS NOT NULL "
        f"AND TRIM({pfx}business_department_id) != '' "
        f"THEN {pfx}business_department_id ELSE NULL END"
    )
    if strict_business_only:
        return resolved_bdept
    is_identity_run = (
        f"({pfx}source_system_id IS NOT NULL "
        f"OR {pfx}subject_ref IS NOT NULL "
        f"OR {pfx}account_id IS NOT NULL "
        f"OR LOWER(COALESCE({pfx}account_state, 'unknown')) IN ('resolved', 'pending_mapping', 'conflict', 'confirmed_local'))"
    )
    legacy_dept = f"NULLIF(TRIM(COALESCE({pfx}department_id, '')), '')"
    return f"CASE WHEN {is_identity_run} THEN {resolved_bdept} ELSE {legacy_dept} END"


def _effective_event_dept_expr(te_alias: str = "te", ea_alias: str = "ea", *, strict_business_only: bool = False) -> str:
    """Same rule as _effective_run_dept_expr for telemetry_events LEFT JOIN event_attributions."""
    resolved_bdept = (
        f"CASE WHEN {ea_alias}.department_state = 'resolved' "
        f"AND {ea_alias}.business_department_id IS NOT NULL "
        f"AND TRIM({ea_alias}.business_department_id) != '' "
        f"THEN {ea_alias}.business_department_id ELSE NULL END"
    )
    if strict_business_only:
        return resolved_bdept
    is_identity_ev = (
        f"({ea_alias}.source_system_id IS NOT NULL "
        f"OR {ea_alias}.subject_ref IS NOT NULL "
        f"OR {ea_alias}.account_id IS NOT NULL "
        f"OR LOWER(COALESCE({ea_alias}.account_state, 'unknown')) IN ('resolved', 'pending_mapping', 'conflict', 'confirmed_local'))"
    )
    legacy_dept = f"NULLIF(TRIM(COALESCE({te_alias}.department_id, '')), '')"
    return f"CASE WHEN {is_identity_ev} THEN {resolved_bdept} ELSE {legacy_dept} END"


def _dept_expr_clause(dept_ids: set[str] | None, expr: str) -> tuple[str, list[Any]]:
    if dept_ids is None:
        return "", []
    if not dept_ids:
        return " AND 1 = 0", []
    has_unassigned = "unassigned" in dept_ids
    named = sorted(d for d in dept_ids if d != "unassigned")
    parts: list[str] = []
    params: list[Any] = []
    if has_unassigned:
        parts.append(f"({expr} IS NULL OR TRIM({expr}) = '' OR {expr} = ?)")
        params.append("unassigned")
    if named:
        ph = ", ".join(["?"] * len(named))
        parts.append(f"{expr} IN ({ph})")
        params.extend(named)
    return f" AND ({' OR '.join(parts)})", params


def _load_dept_tree_map_analytics(cur: Any, db: Database, org_id: str) -> dict[str, dict[str, Any]]:
    cur.execute(
        db.adapt_sql("SELECT department_id, name, parent_department_id FROM departments WHERE organization_id = ?"),
        (org_id,),
    )
    out: dict[str, dict[str, Any]] = {}
    for row in cur.fetchall():
        d = _row_to_dict(row)
        out[str(d["department_id"])] = d
    return out


def _expand_scope_dept_ids(cur: Any, db: Database, scope: TenantScope) -> tuple[dict[str, dict[str, Any]], set[str] | None]:
    dept_map = _load_dept_tree_map_analytics(cur, db, scope.organization_id)
    if not scope.restrict_departments:
        return dept_map, None
    if not scope.department_ids or scope.department_ids == ("__denied__",):
        return dept_map, set()
    children: dict[str, list[str]] = defaultdict(list)
    for did, meta in dept_map.items():
        pid = meta.get("parent_department_id")
        if pid:
            children[str(pid)].append(did)
    allowed: set[str] = set()
    stack = [str(d) for d in scope.department_ids if d]
    while stack:
        cur_id = stack.pop()
        if cur_id in allowed:
            continue
        allowed.add(cur_id)
        for ch in children.get(cur_id, ()):
            if ch not in allowed:
                stack.append(ch)
    return dept_map, allowed


def _compute_identity_mode(
    total: int, active_accounts: int, account_run_count: int, active_users: int, user_run_count: int
) -> str:
    if total == 0:
        return "none"
    if active_accounts > 0:
        return "account_identity" if account_run_count >= total else "mixed"
    if active_users == 0:
        return "terminal_only"
    if user_run_count < total:
        return "mixed"
    return "pseudonymous_user"


def _compute_delta(
    current: float | int | None,
    previous: float | int | None,
    *,
    is_ratio: bool = False,
) -> dict[str, Any]:
    if current is None:
        return {
            "previous": previous,
            "current": None,
            "absoluteDelta": None,
            "relativePct": None,
            "percentagePoints": None,
            "status": "unavailable",
            "label": "无可比较数据",
        }
    if previous is None:
        return {
            "previous": None,
            "current": current,
            "absoluteDelta": None,
            "relativePct": None,
            "percentagePoints": None,
            "status": "unavailable",
            "label": "上周期无数据",
        }
    if is_ratio:
        pp = round((float(current) - float(previous)) * 100.0, 1)
        if pp == 0:
            return {
                "previous": previous,
                "current": current,
                "absoluteDelta": 0.0,
                "relativePct": None,
                "percentagePoints": 0.0,
                "status": "flat",
                "label": "持平 (0 pp)",
            }
        sign = "+" if pp > 0 else ""
        return {
            "previous": previous,
            "current": current,
            "absoluteDelta": round(float(current) - float(previous), 4),
            "relativePct": None,
            "percentagePoints": pp,
            "status": "up" if pp > 0 else "down",
            "label": f"{sign}{pp} pp",
        }
    abs_d = round(float(current) - float(previous), 3)
    if previous == 0:
        if current == 0:
            return {
                "previous": previous,
                "current": current,
                "absoluteDelta": 0,
                "relativePct": None,
                "percentagePoints": None,
                "status": "flat",
                "label": "无变化",
            }
        return {
            "previous": previous,
            "current": current,
            "absoluteDelta": abs_d,
            "relativePct": None,
            "percentagePoints": None,
            "status": "new",
            "label": "新增",
        }
    rel = round(((float(current) - float(previous)) / abs(float(previous))) * 100.0, 1)
    if rel == 0:
        return {
            "previous": previous,
            "current": current,
            "absoluteDelta": abs_d,
            "relativePct": 0.0,
            "percentagePoints": None,
            "status": "flat",
            "label": "持平",
        }
    sign = "+" if rel > 0 else ""
    return {
        "previous": previous,
        "current": current,
        "absoluteDelta": abs_d,
        "relativePct": rel,
        "percentagePoints": None,
        "status": "up" if rel > 0 else "down",
        "label": f"{sign}{rel}%",
    }


def _auto_granularity(tr: ReportTimeRange) -> str:
    if not tr.is_bounded or tr.from_us is None or tr.to_us is None:
        return "day"
    days = (tr.to_us - tr.from_us) / 86_400_000_000.0
    if days <= 2.1:
        return "hour"
    if days <= 62:
        return "day"
    if days <= 185:
        return "week"
    return "month"


def _bucket_key(epoch_us: int, granularity: str, timezone: str) -> tuple[str, str]:
    tz = ZoneInfo(timezone)
    local_dt = epoch_us_to_datetime_utc(epoch_us).astimezone(tz)
    if granularity == "hour":
        key = local_dt.strftime("%Y-%m-%dT%H:00")
        return key, local_dt.strftime("%m-%d %H:00")
    if granularity == "week":
        monday = local_dt.date() - timedelta(days=local_dt.weekday())
        key = monday.isoformat()
        return key, f"{monday.strftime('%m-%d')} 周"
    if granularity == "month":
        key = local_dt.strftime("%Y-%m")
        return key, key
    key = local_dt.date().isoformat()
    return key, local_dt.strftime("%m-%d")


def _bucket_bounds(
    bkey: str,
    granularity: str,
    timezone: str,
    tr: ReportTimeRange | None = None,
) -> dict[str, str]:
    """Return exact UTC RFC3339 [bucketStart, bucketEnd] and optimal drilldownFrom/drilldownTo."""
    from app.domain.timestamps import datetime_to_epoch_us

    tz = ZoneInfo(timezone)
    if granularity == "hour":
        # bkey like YYYY-MM-DDTHH:00
        d_part = bkey[:10]
        h_part = int(bkey[11:13])
        dt_local = datetime.fromisoformat(f"{d_part}T{h_part:02d}:00:00").replace(tzinfo=tz)
        end_local = dt_local + timedelta(hours=1)
        start_us = datetime_to_epoch_us(dt_local.astimezone(UTC))
        end_excl_us = datetime_to_epoch_us(end_local.astimezone(UTC))
    elif granularity == "week":
        mon = date.fromisoformat(bkey)
        dt_local = datetime(mon.year, mon.month, mon.day, 0, 0, 0, tzinfo=tz)
        end_local = dt_local + timedelta(days=7)
        start_us = datetime_to_epoch_us(dt_local.astimezone(UTC))
        end_excl_us = datetime_to_epoch_us(end_local.astimezone(UTC))
    elif granularity == "month":
        year = int(bkey[:4])
        month = int(bkey[5:7])
        dt_local = datetime(year, month, 1, 0, 0, 0, tzinfo=tz)
        next_y, next_m = (year + 1, 1) if month == 12 else (year, month + 1)
        end_local = datetime(next_y, next_m, 1, 0, 0, 0, tzinfo=tz)
        start_us = datetime_to_epoch_us(dt_local.astimezone(UTC))
        end_excl_us = datetime_to_epoch_us(end_local.astimezone(UTC))
    else:
        d = date.fromisoformat(bkey[:10])
        dt_local = datetime(d.year, d.month, d.day, 0, 0, 0, tzinfo=tz)
        end_local = dt_local + timedelta(days=1)
        start_us = datetime_to_epoch_us(dt_local.astimezone(UTC))
        end_excl_us = datetime_to_epoch_us(end_local.astimezone(UTC))

    # Clamp to active range bounds so clicking boundary week/month buckets matches chart counts exactly.
    if tr is not None and tr.is_bounded:
        if tr.from_us is not None and start_us < tr.from_us:
            start_us = tr.from_us
        if tr.to_us is not None:
            tr_end_excl = tr.to_us + 1 if tr.to_inclusive else tr.to_us
            if end_excl_us > tr_end_excl:
                end_excl_us = tr_end_excl

    if end_excl_us <= start_us:
        end_excl_us = start_us + 1

    start_utc = epoch_us_to_datetime_utc(start_us)
    end_incl_utc = epoch_us_to_datetime_utc(end_excl_us - 1)
    start_iso = start_utc.isoformat().replace("+00:00", "Z")
    end_iso = end_incl_utc.isoformat().replace("+00:00", "Z")

    start_loc = start_utc.astimezone(tz)
    end_excl_loc = epoch_us_to_datetime_utc(end_excl_us).astimezone(tz)
    whole_day_aligned = (
        granularity != "hour"
        and start_loc.hour == 0
        and start_loc.minute == 0
        and start_loc.second == 0
        and start_loc.microsecond == 0
        and end_excl_loc.hour == 0
        and end_excl_loc.minute == 0
        and end_excl_loc.second == 0
        and end_excl_loc.microsecond == 0
    )
    if whole_day_aligned:
        d_from = start_loc.date().isoformat()
        d_to = (end_excl_loc.date() - timedelta(days=1)).isoformat()
    else:
        d_from = start_iso
        d_to = end_iso

    return {
        "bucketStart": start_iso,
        "bucketEnd": end_iso,
        "drilldownFrom": d_from,
        "drilldownTo": d_to,
    }


def _counted_run_sql_predicate(alias: str = "") -> str:
    """SQL equivalent of RunEligibilityPolicy.is_counted_run(run, include_children=False)."""
    pfx = f"{alias}." if alias else ""
    valid_list = ", ".join(f"'{s}'" for s in sorted(RunEligibilityPolicy.VALID_STATUSES))
    term_list = ", ".join(f"'{s}'" for s in sorted(RunEligibilityPolicy.TERMINAL_STATUSES))
    return (
        f"({pfx}parent_run_id IS NULL OR TRIM({pfx}parent_run_id) = '') "
        f"AND LOWER(TRIM(COALESCE({pfx}status, ''))) != 'visit_only' "
        f"AND (TRIM(COALESCE({pfx}status, '')) = '' OR LOWER(TRIM({pfx}status)) IN ({valid_list})) "
        f"AND LOWER(TRIM(COALESCE({pfx}status, ''))) != 'missing_start' "
        "AND ("
        f"  COALESCE({pfx}has_wal_pending, 0) = 1 "
        f"  OR LOWER(TRIM(COALESCE({pfx}completeness_status, ''))) != 'missing_start' "
        f"  OR LOWER(TRIM(COALESCE({pfx}status, ''))) IN ({term_list})"
        ")"
    )


def _fixed_tz_offset_seconds(tz_name: str, tr: ReportTimeRange) -> int | None:
    """Return constant UTC offset in seconds if timezone has no DST transitions in range, else None."""
    tz = ZoneInfo(tz_name)
    samples: list[datetime] = [datetime(2026, 1, 15, tzinfo=UTC), datetime(2026, 7, 15, tzinfo=UTC)]
    if tr.from_us is not None:
        samples.append(epoch_us_to_datetime_utc(tr.from_us))
    if tr.to_us is not None:
        samples.append(epoch_us_to_datetime_utc(tr.to_us))
    offsets = {s.astimezone(tz).utcoffset() for s in samples}
    if len(offsets) != 1:
        return None
    off = next(iter(offsets))
    return int(off.total_seconds()) if off is not None else 0


def _compute_comparison_dates(
    tr: ReportTimeRange,
    mode: str,
) -> tuple[str, str] | None:
    if mode == "none" or not tr.is_bounded or tr.from_us is None or tr.to_us is None:
        return None
    tz = ZoneInfo(tr.timezone)
    start_d = epoch_us_to_datetime_utc(tr.from_us).astimezone(tz).date()
    end_dt_utc = epoch_us_to_datetime_utc(tr.to_us - (1 if not tr.to_inclusive else 0)).astimezone(tz)
    end_d = end_dt_utc.date()
    span_days = max(1, (end_d - start_d).days + 1)

    if mode == "previous_period":
        prev_end = start_d - timedelta(days=1)
        prev_start = prev_end - timedelta(days=span_days - 1)
        return prev_start.isoformat(), prev_end.isoformat()

    if mode == "previous_month":
        first_this_month = date(start_d.year, start_d.month, 1)
        last_prev_month = first_this_month - timedelta(days=1)
        first_prev_month = date(last_prev_month.year, last_prev_month.month, 1)
        return first_prev_month.isoformat(), last_prev_month.isoformat()

    if mode == "same_days_last_month":
        first_this_month = date(start_d.year, start_d.month, 1)
        last_prev_month = first_this_month - timedelta(days=1)
        prev_start_day = min(start_d.day, last_prev_month.day)
        prev_start = date(last_prev_month.year, last_prev_month.month, prev_start_day)
        prev_end = min(last_prev_month, prev_start + timedelta(days=span_days - 1))
        return prev_start.isoformat(), prev_end.isoformat()

    return None


def _aliased_time_sql(tr: ReportTimeRange, column_key: str, alias: str = "") -> tuple[str, list[Any]]:
    sql, params = tr.sql_clause(column_key)
    if alias and sql:
        sql = sql.replace(column_key, f"{alias}.{column_key}")
    return sql, params


def _is_child_sql_predicate() -> str:
    return "(parent_run_id IS NOT NULL AND TRIM(parent_run_id) != '')"


def _interpolate_from_indexed_rows(rows: list[tuple[int, int, float]]) -> tuple[float, float]:
    """Exact linear interpolation matching app.domain.analytics.percentile() from (rn, cnt, val) rows."""
    if not rows:
        return 0.0, 0.0
    cnt = rows[0][1]
    by_rn = {rn: val for rn, _c, val in rows}
    if cnt == 1:
        v = next(iter(by_rn.values()))
        return float(v), float(v)

    def _pct(p: float) -> float:
        rank = (cnt - 1) * (p / 100.0)
        lo = int(rank)
        hi = lo if float(lo) == rank else lo + 1
        v_lo = by_rn.get(lo + 1, by_rn.get(hi + 1, 0.0))
        if lo == hi:
            return float(v_lo)
        v_hi = by_rn.get(hi + 1, v_lo)
        w = rank - lo
        return float(v_lo * (1.0 - w) + v_hi * w)

    return _pct(50.0), _pct(95.0)


def _baseline_applies_date(baseline: dict[str, Any], op_date: str) -> bool:
    eff_from = str(baseline.get("effective_from") or "")[:10]
    eff_until = str(baseline.get("effective_until") or "")[:10]
    if eff_from and op_date < eff_from:
        return False
    return not (eff_until and op_date > eff_until)


def _compute_volume_by_unit_from_agg(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Aggregate SQL-grouped business_operation_states rows into exact summarize_volume_by_unit() output."""
    from app.domain.reconciliation import VALID_OUTCOME_KINDS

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
        cnt = int(row.get("item_sum") or 0)
        if outcome in VALID_OUTCOME_KINDS:
            b[outcome] += cnt
        else:
            b["unknown"] += cnt
        b["failureAttempts"] += int(row.get("failure_sum") or 0)
    return [buckets[k] for k in sorted(buckets)]


def _group_identity_mode(runs: list[dict[str, Any]]) -> tuple[str, int, int]:
    active_terminals = len({r["installation_id"] for r in runs if r.get("installation_id")})
    if not runs:
        return "none", 0, 0
    user_ids = {r["pseudonymous_user_id"] for r in runs if r.get("pseudonymous_user_id")}
    if not user_ids:
        return "terminal_only", 0, active_terminals
    runs_with_user = sum(1 for r in runs if r.get("pseudonymous_user_id"))
    if runs_with_user < len(runs):
        return "mixed", len(user_ids), active_terminals
    return "pseudonymous_user", len(user_ids), active_terminals


class AnalyticsRepository:
    def __init__(
        self,
        db: Database,
        p10: Phase10Repository,
        *,
        report_timezone: str = DEFAULT_REPORT_TIMEZONE,
    ) -> None:
        self.db = db
        self.p10 = p10
        self.report_timezone = report_timezone

    def _resolve_range(
        self,
        date_from: str | None,
        date_to: str | None,
        timezone: str | None = None,
    ) -> ReportTimeRange:
        eff_tz = timezone or self.report_timezone
        validate_iana_timezone(eff_tz)
        tr = parse_report_time_range(date_from, date_to, timezone=eff_tz)
        if tr.from_us is not None and tr.to_us is not None:
            span_days = (tr.to_us - tr.from_us) / 86_400_000_000.0
            if span_days > MAX_RANGE_DAYS:
                raise ReportTimeRangeError(
                    "TIME_RANGE_TOO_LARGE",
                    f"Date range exceeds maximum allowed {MAX_RANGE_DAYS} days",
                )
        return tr

    def _validate_comparison(self, comparison: str | None) -> str:
        eff = (comparison or "none").strip()
        if eff not in VALID_COMPARISONS:
            raise ReportTimeRangeError("INVALID_COMPARISON", f"Unsupported comparison mode: {eff!r}")
        return eff

    def _validate_granularity(self, granularity: str | None) -> str:
        eff = (granularity or "auto").strip()
        if eff not in VALID_GRANULARITIES:
            raise ReportTimeRangeError("INVALID_GRANULARITY", f"Unsupported granularity: {eff!r}")
        return eff

    def _load_catalog_map(
        self,
        organization_id: str,
        trusted_catalog: Any | None = None,
    ) -> dict[str, dict[str, Any]]:
        catalog: dict[str, dict[str, Any]] = {}
        # 1. Start from trusted measurement catalog workflows
        if trusted_catalog is not None:
            inner = getattr(trusted_catalog, "catalog", trusted_catalog)
            wf_dict = getattr(inner, "_workflows", {})
            for wf_id, wf_meta in wf_dict.items():
                if not isinstance(wf_meta, dict):
                    continue
                metrics = wf_meta.get("metrics") or []
                catalog[wf_id] = {
                    "workflow_id": wf_id,
                    "display_name": str(wf_meta.get("displayName") or wf_meta.get("name") or wf_id),
                    "category_id": str(wf_meta.get("categoryId") or wf_meta.get("category") or "uncategorized"),
                    "status": str(wf_meta.get("status") or "active"),
                    "metrics": metrics if isinstance(metrics, list) else [],
                    "source": "measurement_catalog",
                }
        # 2. Merge org dynamic workflow_catalog entries (e.g. newly discovered / synthetic 22nd workflow)
        for entry in self.p10.list_workflow_catalog(organization_id):
            wf_id = str(entry.get("workflow_id") or "")
            if not wf_id:
                continue
            existing = catalog.get(wf_id)
            if existing is None:
                catalog[wf_id] = {
                    "workflow_id": wf_id,
                    "display_name": str(entry.get("display_name") or wf_id),
                    "category_id": str(entry.get("category_id") or "uncategorized"),
                    "status": str(entry.get("status") or "active"),
                    "metrics": [
                        {
                            "metricId": str(entry.get("business_unit") or "default"),
                            "businessUnit": str(entry.get("business_unit") or ""),
                            "businessUnitLabel": str(entry.get("business_unit_label") or entry.get("business_unit") or ""),
                            "measurementVersion": int(entry.get("measurement_version") or 1),
                            "operationType": str(entry.get("operation_type") or ""),
                        }
                    ]
                    if entry.get("business_unit")
                    else [],
                    "source": str(entry.get("source") or "dynamic"),
                }
            else:
                if entry.get("display_name"):
                    existing["display_name"] = str(entry["display_name"])
                if entry.get("category_id"):
                    existing["category_id"] = str(entry["category_id"])
                if entry.get("status") == "archived":
                    existing["status"] = "archived"
        return catalog

    def _fetch_runs_and_ops(
        self,
        scope: TenantScope,
        tr: ReportTimeRange,
        *,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
        include_ops: bool = True,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
        time_sql, time_params = tr.sql_clause("started_at_us")
        op_time_sql, op_time_params = _aliased_time_sql(tr, "last_occurred_at_us", "o")

        extra_run = ""
        extra_run_params: list[Any] = []
        extra_op = ""
        extra_op_params: list[Any] = []

        if workflow_id:
            extra_run += " AND workflow_id = ?"
            extra_run_params.append(workflow_id)
            extra_op += " AND o.workflow_id = ?"
            extra_op_params.append(workflow_id)
        if installation_id:
            extra_run += " AND installation_id = ?"
            extra_run_params.append(installation_id)
            extra_op += " AND o.installation_id = ?"
            extra_op_params.append(installation_id)
        if extension_version:
            extra_run += " AND extension_version = ?"
            extra_run_params.append(extension_version)
        if category:
            extra_run += " AND category_id = ?"
            extra_run_params.append(category)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            if scope.restrict_departments:
                strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
                _, exp_depts = _expand_scope_dept_ids(cur, self.db, scope)
                dept_sql, dept_params = _dept_expr_clause(exp_depts, _effective_run_dept_expr(strict_business_only=strict_biz))
                op_dept_expr = (
                    _effective_run_dept_expr("r", strict_business_only=True)
                    if strict_biz
                    else f"CASE WHEN r.run_id IS NOT NULL THEN {_effective_run_dept_expr('r')} "
                    "ELSE NULLIF(TRIM(COALESCE(o.department_id, '')), '') END"
                )
                op_dept_sql, op_dept_params = _dept_expr_clause(exp_depts, op_dept_expr)
            else:
                dept_sql, dept_params = "", []
                op_dept_sql, op_dept_params = "", []

            cur.execute(
                self.db.adapt_sql(
                    "SELECT installation_id, run_id, department_id, workflow_id, category_id, "
                    "extension_version, pseudonymous_user_id, status, started_at, started_at_us, "
                    "duration_ms, error_count, has_wal_pending, completeness_status, parent_run_id, "
                    "account_id, account_state, business_department_id, department_state "
                    f"FROM workflow_runs_v2 WHERE organization_id = ?{dept_sql}{extra_run}{time_sql}"
                ),
                tuple([scope.organization_id, *dept_params, *extra_run_params, *time_params]),
            )
            all_runs = [_row_to_dict(r) for r in cur.fetchall()]
            if include_ops:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT o.installation_id, o.workflow_id, o.operation_id, o.run_id, o.department_id, "
                        "o.metric_id, o.business_unit, o.measurement_version, o.effective_outcome, o.certainty, "
                        "o.item_count, o.failure_attempt_count, o.first_occurred_at, o.last_occurred_at, o.last_occurred_at_us "
                        "FROM business_operation_states o "
                        "LEFT JOIN workflow_runs_v2 r ON r.organization_id = o.organization_id "
                        "AND r.installation_id = o.installation_id AND r.run_id = o.run_id "
                        f"WHERE o.organization_id = ?{op_dept_sql}{extra_op}{op_time_sql}"
                    ),
                    tuple([scope.organization_id, *op_dept_params, *extra_op_params, *op_time_params]),
                )
                op_rows = [_row_to_dict(r) for r in cur.fetchall()]
            else:
                op_rows = []
        if include_ops and (extension_version or category):
            allowed_keys = {(str(r["installation_id"]), str(r["run_id"])) for r in all_runs}
            op_rows = [op for op in op_rows if (str(op["installation_id"]), str(op["run_id"])) in allowed_keys]

        counted = [r for r in all_runs if RunEligibilityPolicy.is_counted_run(r)]
        return all_runs, counted, op_rows

    def _build_run_base_filter_sql(
        self,
        scope: TenantScope,
        tr: ReportTimeRange,
        *,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
        alias: str = "",
        expanded_depts: set[str] | None = None,
    ) -> tuple[str, list[Any]]:
        pfx = f"{alias}." if alias else ""
        if scope.restrict_departments:
            with self.db.transaction() as conn:
                cur = conn.cursor()
                strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
                if expanded_depts is None:
                    _, expanded_depts = _expand_scope_dept_ids(cur, self.db, scope)
            dept_sql, dept_params = _dept_expr_clause(
                expanded_depts, _effective_run_dept_expr(alias, strict_business_only=strict_biz)
            )
        else:
            dept_sql, dept_params = "", []
        time_sql, time_params = _aliased_time_sql(tr, "started_at_us", alias)
        extra = ""
        extra_params: list[Any] = []
        if workflow_id:
            extra += f" AND {pfx}workflow_id = ?"
            extra_params.append(workflow_id)
        if installation_id:
            extra += f" AND {pfx}installation_id = ?"
            extra_params.append(installation_id)
        if extension_version:
            extra += f" AND {pfx}extension_version = ?"
            extra_params.append(extension_version)
        if category:
            extra += f" AND {pfx}category_id = ?"
            extra_params.append(category)
        where = f"{pfx}organization_id = ?{dept_sql}{extra}{time_sql}"
        return where, [scope.organization_id, *dept_params, *extra_params, *time_params]

    def _query_group_percentiles_sql(
        self,
        where: str,
        where_params: list[Any],
        group_exprs: list[str],
    ) -> dict[tuple[Any, ...], tuple[float, float]]:
        """Compute exact P50/P95 duration_ms per group directly in SQL (PG PERCENTILE_CONT / SQLite window CTE)."""
        sel_cols = ", ".join(f"{expr} AS g{i}" for i, expr in enumerate(group_exprs))
        grp_cols = ", ".join(f"g{i}" for i in range(len(group_exprs)))
        part_cols = ", ".join(group_exprs)
        out: dict[tuple[Any, ...], tuple[float, float]] = {}
        with self.db.transaction() as conn:
            cur = conn.cursor()
            if self.db.is_postgres:
                sql = (
                    f"SELECT {sel_cols}, "
                    "PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50, "
                    "PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95 "
                    f"FROM workflow_runs_v2 WHERE {where} AND duration_ms IS NOT NULL "
                    f"GROUP BY {grp_cols}"
                )
                cur.execute(self.db.adapt_sql(sql), tuple(where_params))
                for raw in cur.fetchall():
                    d = _row_to_dict(raw)
                    key = tuple(d[f"g{i}"] for i in range(len(group_exprs)))
                    out[key] = (float(d["p50"]), float(d["p95"]))
            else:
                sql = (
                    "WITH ranked AS ("
                    f"  SELECT {sel_cols}, CAST(duration_ms AS REAL) AS dur, "
                    f"  ROW_NUMBER() OVER (PARTITION BY {part_cols} ORDER BY duration_ms ASC) AS rn, "
                    f"  COUNT(*) OVER (PARTITION BY {part_cols}) AS cnt "
                    f"  FROM workflow_runs_v2 WHERE {where} AND duration_ms IS NOT NULL"
                    ") "
                    f"SELECT {grp_cols}, rn, cnt, dur FROM ranked "
                    "WHERE rn = 1 OR rn = cnt "
                    "OR rn IN ("
                    "  CAST(((cnt - 1) * 0.5) AS INTEGER) + 1, "
                    "  CAST(((cnt - 1) * 0.5) AS INTEGER) + 2, "
                    "  CAST(((cnt - 1) * 0.95) AS INTEGER) + 1, "
                    "  CAST(((cnt - 1) * 0.95) AS INTEGER) + 2"
                    ")"
                )
                cur.execute(sql, tuple(where_params))
                grouped: dict[tuple[Any, ...], list[tuple[int, int, float]]] = defaultdict(list)
                for raw in cur.fetchall():
                    d = _row_to_dict(raw)
                    key = tuple(d[f"g{i}"] for i in range(len(group_exprs)))
                    grouped[key].append((int(d["rn"]), int(d["cnt"]), float(d["dur"])))
                for key, rows in grouped.items():
                    out[key] = _interpolate_from_indexed_rows(rows)
        return out

    def _compute_period_core_sql(
        self,
        scope: TenantScope,
        tr: ReportTimeRange,
        baselines: list[dict[str, Any]],
        *,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
        include_volume_details: bool = True,
    ) -> dict[str, Any]:
        """Pure SQL GROUP BY implementation of _compute_period_core (zero full-table Python dicts)."""
        counted_pred = _counted_run_sql_predicate()
        child_pred = _is_child_sql_predicate()
        base_where, base_params = self._build_run_base_filter_sql(
            scope,
            tr,
            workflow_id=workflow_id,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
        )
        valid_list = ", ".join(f"'{s}'" for s in sorted(RunEligibilityPolicy.VALID_STATUSES))
        term_list = ", ".join(f"'{s}'" for s in sorted(RunEligibilityPolicy.TERMINAL_STATUSES))
        child_counted_pred = (
            "LOWER(TRIM(COALESCE(status, ''))) != 'visit_only' "
            f"AND (TRIM(COALESCE(status, '')) = '' OR LOWER(TRIM(status)) IN ({valid_list})) "
            "AND LOWER(TRIM(COALESCE(status, ''))) != 'missing_start' "
            "AND ("
            "  COALESCE(has_wal_pending, 0) = 1 "
            "  OR LOWER(TRIM(COALESCE(completeness_status, ''))) != 'missing_start' "
            f"  OR LOWER(TRIM(COALESCE(status, ''))) IN ({term_list})"
            ")"
        )
        op_time_sql, op_time_params = _aliased_time_sql(tr, "last_occurred_at_us", "o")
        op_extra = ""
        op_extra_params: list[Any] = []
        if workflow_id:
            op_extra += " AND o.workflow_id = ?"
            op_extra_params.append(workflow_id)
        if installation_id:
            op_extra += " AND o.installation_id = ?"
            op_extra_params.append(installation_id)
        op_from = (
            "business_operation_states o "
            "LEFT JOIN workflow_runs_v2 r ON r.organization_id = o.organization_id "
            "AND r.installation_id = o.installation_id AND r.run_id = o.run_id"
        )
        if scope.restrict_departments:
            with self.db.transaction() as conn:
                cur = conn.cursor()
                strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
                _, exp_depts = _expand_scope_dept_ids(cur, self.db, scope)
            op_dept_expr = (
                _effective_run_dept_expr("r", strict_business_only=True)
                if strict_biz
                else f"CASE WHEN r.run_id IS NOT NULL THEN {_effective_run_dept_expr('r')} ELSE NULLIF(TRIM(COALESCE(o.department_id, '')), '') END"
            )
            op_dept_sql, op_dept_params = _dept_expr_clause(exp_depts, op_dept_expr)
        else:
            op_dept_sql, op_dept_params = "", []
        if extension_version or category:
            r_where, r_params = self._build_run_base_filter_sql(
                scope,
                tr,
                workflow_id=workflow_id,
                installation_id=installation_id,
                extension_version=extension_version,
                category=category,
                alias="r",
            )
            op_where = f"o.organization_id = ?{op_dept_sql}{op_extra}{op_time_sql} AND r.run_id IS NOT NULL AND {r_where}"
            op_params: list[Any] = [scope.organization_id, *op_dept_params, *op_extra_params, *op_time_params, *r_params]
        else:
            op_where = f"o.organization_id = ?{op_dept_sql}{op_extra}{op_time_sql}"
            op_params = [scope.organization_id, *op_dept_params, *op_extra_params, *op_time_params]

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT "
                    f"SUM(CASE WHEN {counted_pred} THEN 1 ELSE 0 END) AS total_runs, "
                    f"SUM(CASE WHEN {counted_pred} AND LOWER(COALESCE(status,'')) IN ('success','completed') THEN 1 ELSE 0 END) AS wf_completed, "
                    f"SUM(CASE WHEN {counted_pred} AND LOWER(COALESCE(status,'')) = 'partial_success' THEN 1 ELSE 0 END) AS wf_partial, "
                    f"SUM(CASE WHEN {counted_pred} AND LOWER(COALESCE(status,'')) = 'failed' THEN 1 ELSE 0 END) AS wf_failed, "
                    f"SUM(CASE WHEN {counted_pred} AND LOWER(COALESCE(status,'')) = 'cancelled' THEN 1 ELSE 0 END) AS wf_cancelled, "
                    f"SUM(CASE WHEN {counted_pred} AND LOWER(COALESCE(status,'')) = 'blocked' THEN 1 ELSE 0 END) AS wf_blocked, "
                    f"SUM(CASE WHEN {counted_pred} AND LOWER(COALESCE(status,'')) = 'interrupted' THEN 1 ELSE 0 END) AS wf_interrupted, "
                    f"SUM(CASE WHEN {counted_pred} AND LOWER(COALESCE(status,'')) = 'no_op' THEN 1 ELSE 0 END) AS wf_no_op, "
                    f"SUM(CASE WHEN {counted_pred} AND LOWER(COALESCE(status,'')) = 'unknown' THEN 1 ELSE 0 END) AS wf_unknown, "
                    f"SUM(CASE WHEN {child_pred} AND {child_counted_pred} THEN 1 ELSE 0 END) AS sub_count, "
                    f"SUM(CASE WHEN NOT {child_pred} AND NOT ({counted_pred}) THEN 1 ELSE 0 END) AS incomplete_count, "
                    f"SUM(CASE WHEN {counted_pred} AND COALESCE(completeness_status,'') = 'missing_terminal' THEN 1 ELSE 0 END) AS missing_term, "
                    f"COUNT(DISTINCT CASE WHEN {counted_pred} THEN installation_id END) AS active_terminals, "
                    f"COUNT(DISTINCT CASE WHEN {counted_pred} AND account_id IS NOT NULL AND account_state = 'resolved' THEN account_id END) AS active_accounts, "
                    f"SUM(CASE WHEN {counted_pred} AND account_id IS NOT NULL AND account_state = 'resolved' THEN 1 ELSE 0 END) AS account_run_count, "
                    f"COUNT(DISTINCT CASE WHEN {counted_pred} AND pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN pseudonymous_user_id END) AS active_users, "
                    f"SUM(CASE WHEN {counted_pred} AND pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN 1 ELSE 0 END) AS user_run_count, "
                    f"SUM(CASE WHEN {counted_pred} THEN COALESCE(duration_ms, 0) ELSE 0 END) AS wall_ms "
                    f"FROM workflow_runs_v2 WHERE {base_where}"
                ),
                tuple(base_params),
            )
            rr = _row_to_dict(cur.fetchone())

            cur.execute(
                self.db.adapt_sql(
                    "SELECT workflow_id, COUNT(*) AS cnt, "
                    "SUM(CASE WHEN LOWER(COALESCE(status,'')) = 'failed' THEN 1 ELSE 0 END) AS fail_cnt "
                    f"FROM workflow_runs_v2 WHERE {base_where} AND {counted_pred} GROUP BY workflow_id"
                ),
                tuple(base_params),
            )
            wf_stats = [_row_to_dict(r) for r in cur.fetchall()]

            if include_volume_details:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT o.workflow_id, o.metric_id, o.business_unit, o.measurement_version, "
                        "o.effective_outcome, o.certainty, "
                        "COUNT(*) AS op_cnt, SUM(COALESCE(o.item_count, 0)) AS item_sum, "
                        "SUM(COALESCE(o.failure_attempt_count, 0)) AS failure_sum "
                        f"FROM {op_from} WHERE {op_where} "
                        "GROUP BY o.workflow_id, o.metric_id, o.business_unit, o.measurement_version, o.effective_outcome, o.certainty"
                    ),
                    tuple(op_params),
                )
                op_agg_rows = [_row_to_dict(r) for r in cur.fetchall()]

                cur.execute(
                    self.db.adapt_sql(
                        "SELECT COUNT(DISTINCT CASE WHEN LOWER(COALESCE(o.effective_outcome,'')) = 'verified' "
                        "THEN o.installation_id || ':' || o.workflow_id || ':' || o.operation_id END) AS conf_ops "
                        f"FROM {op_from} WHERE {op_where}"
                    ),
                    tuple(op_params),
                )
                conf_ops = int(_row_to_dict(cur.fetchone()).get("conf_ops") or 0)
            else:
                op_agg_rows = []
                conf_ops = 0

            cur.execute(
                self.db.adapt_sql(
                    "SELECT o.workflow_id, "
                    "SUBSTR(COALESCE(NULLIF(o.first_occurred_at, ''), o.last_occurred_at), 1, 10) AS op_day, "
                    "SUM(COALESCE(o.item_count, 0)) AS item_sum "
                    f"FROM {op_from} WHERE {op_where} AND LOWER(COALESCE(o.effective_outcome,'')) = 'verified' "
                    "GROUP BY o.workflow_id, op_day"
                ),
                tuple(op_params),
            )
            bl_rows = [_row_to_dict(r) for r in cur.fetchall()]

        total = int(rr.get("total_runs") or 0)
        wf_completed = int(rr.get("wf_completed") or 0)
        wf_partial = int(rr.get("wf_partial") or 0)
        wf_failed = int(rr.get("wf_failed") or 0)
        active_accounts = int(rr.get("active_accounts") or 0)
        account_run_count = int(rr.get("account_run_count") or 0)
        active_users = int(rr.get("active_users") or 0)
        user_run_count = int(rr.get("user_run_count") or 0)
        active_terminals = int(rr.get("active_terminals") or 0)
        identity_mode = _compute_identity_mode(total, active_accounts, account_run_count, active_users, user_run_count)

        active_wfs = {str(w["workflow_id"]) for w in wf_stats if w.get("workflow_id")}
        vol_by_unit = _compute_volume_by_unit_from_agg(op_agg_rows)
        verified_items = sum(int(v["verified"]) for v in vol_by_unit)
        failed_items = sum(int(v["failed"]) for v in vol_by_unit)
        pending_items = sum(int(v["pending"]) for v in vol_by_unit)
        skipped_items = sum(int(v["skipped"]) for v in vol_by_unit)
        unknown_items = sum(int(v["unknown"]) for v in vol_by_unit)
        fact_count = sum(int(r.get("op_cnt") or 0) for r in op_agg_rows)

        baseline_sec = 0.0
        matched_any = False
        bl_by_wf: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for b in baselines:
            bl_by_wf[str(b["workflow_id"])].append(b)
        for br in bl_rows:
            wid = str(br.get("workflow_id") or "")
            op_day = str(br.get("op_day") or "")
            wf_bl = [b for b in bl_by_wf.get(wid, []) if _baseline_applies_date(b, op_day)]
            if wf_bl:
                matched_any = True
                chosen = max(wf_bl, key=lambda b: str(b["effective_from"]))
                baseline_sec += int(br.get("item_sum") or 0) * float(chosen["baseline_seconds_per_unit"])

        return {
            "totalRuns": total,
            "workflowCompletedCount": wf_completed,
            "workflowPartialCount": wf_partial,
            "workflowFailedCount": wf_failed,
            "workflowCancelledCount": int(rr.get("wf_cancelled") or 0),
            "workflowBlockedCount": int(rr.get("wf_blocked") or 0),
            "workflowInterruptedCount": int(rr.get("wf_interrupted") or 0),
            "noOpRunCount": int(rr.get("wf_no_op") or 0),
            "unknownOutcomeRunCount": int(rr.get("wf_unknown") or 0),
            "incompleteRunCount": int(rr.get("incomplete_count") or 0),
            "subWorkflowRunCount": int(rr.get("sub_count") or 0),
            "missingTerminalRuns": int(rr.get("missing_term") or 0),
            "identityMode": identity_mode,
            "activeAccounts": active_accounts,
            "activeUsers": active_users,
            "activeTerminals": active_terminals,
            "activeWorkflowIds": active_wfs,
            "activeWorkflowCount": len(active_wfs),
            "confirmedOperationCount": conf_ops,
            "measurementFactCount": fact_count,
            "verifiedItems": verified_items,
            "failedItems": failed_items,
            "pendingItems": pending_items,
            "skippedItems": skipped_items,
            "unknownItems": unknown_items,
            "volumeByUnit": vol_by_unit,
            "automationWallClockHours": round(int(rr.get("wall_ms") or 0) / 3_600_000.0, 3),
            "baselineWorkloadHours": round(baseline_sec / 3600.0, 2) if matched_any else None,
            "humanInterventionHours": None,
            "estimatedNetLaborSavedHours": None,
            "estimatedSavedHours": None,
            "completedRate": round(wf_completed / total, 4) if total > 0 else None,
            "partialRate": round(wf_partial / total, 4) if total > 0 else None,
            "failedRate": round(wf_failed / total, 4) if total > 0 else None,
            "_wfStats": wf_stats,
        }

    def _build_run_filter_sql(
        self,
        scope: TenantScope,
        tr: ReportTimeRange,
        *,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
        alias: str = "",
    ) -> tuple[str, list[Any]]:
        pfx = f"{alias}." if alias else ""
        base_where, params = self._build_run_base_filter_sql(
            scope,
            tr,
            workflow_id=workflow_id,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
            alias=alias,
        )
        counted = _counted_run_sql_predicate(alias)
        where = f"{base_where} AND {counted} AND {pfx}started_at_us IS NOT NULL"
        return where, params

    def _query_trends_sql(
        self,
        scope: TenantScope,
        tr: ReportTimeRange,
        granularity: str,
        *,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
    ) -> list[dict[str, Any]]:
        """Aggregate counted workflow runs directly in SQL GROUP BY (SQLite + PostgreSQL 16)."""
        where, where_params = self._build_run_filter_sql(
            scope,
            tr,
            workflow_id=workflow_id,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
        )
        buckets: dict[str, dict[str, Any]] = {}

        if self.db.is_postgres:
            offset_sec = _fixed_tz_offset_seconds(tr.timezone, tr)
            non_neg = tr.from_us is not None and tr.from_us >= 0
            if offset_sec is not None and non_neg and granularity in ("day", "hour"):
                divisor = 86400 if granularity == "day" else 3600
                sql = (
                    f"SELECT ((started_at_us / 1000000) + ?) / {divisor} AS bnum, "
                    "COUNT(*) AS total_runs, "
                    "SUM(CASE WHEN LOWER(status) IN ('success','completed') THEN 1 ELSE 0 END) AS completed_runs, "
                    "SUM(CASE WHEN LOWER(status) = 'partial_success' THEN 1 ELSE 0 END) AS partial_runs, "
                    "SUM(CASE WHEN LOWER(status) = 'failed' THEN 1 ELSE 0 END) AS failed_runs, "
                    "COUNT(DISTINCT installation_id) AS active_terminals, "
                    "COUNT(DISTINCT CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN account_id END) AS active_accounts, "
                    "COUNT(DISTINCT CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN pseudonymous_user_id END) AS active_users, "
                    "SUM(CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN 1 ELSE 0 END) AS user_run_count, "
                    "SUM(COALESCE(duration_ms, 0)) AS automation_duration_ms "
                    f"FROM workflow_runs_v2 WHERE {where} "
                    "GROUP BY bnum ORDER BY bnum ASC"
                )
                with self.db.transaction() as conn:
                    cur = conn.cursor()
                    cur.execute(self.db.adapt_sql(sql), tuple([offset_sec, *where_params]))
                    rows = [_row_to_dict(r) for r in cur.fetchall()]
                for row in rows:
                    if granularity == "day":
                        bkey = (date(1970, 1, 1) + timedelta(days=int(row["bnum"]))).isoformat()
                    else:
                        dt_loc = datetime(1970, 1, 1, tzinfo=UTC) + timedelta(hours=int(row["bnum"]))
                        bkey = dt_loc.strftime("%Y-%m-%dT%H:00")
                    total = int(row["total_runs"] or 0)
                    comp = int(row["completed_runs"] or 0)
                    part = int(row["partial_runs"] or 0)
                    fail = int(row["failed_runs"] or 0)
                    has_u = int(row["user_run_count"] or 0) > 0
                    buckets[bkey] = {
                        "bucket": bkey,
                        "totalRuns": total,
                        "completedRuns": comp,
                        "partialRuns": part,
                        "failedRuns": fail,
                        "otherRuns": max(0, total - comp - part - fail),
                        "activeTerminals": int(row["active_terminals"] or 0),
                        "activeAccounts": int(row["active_accounts"] or 0),
                        "activeUsers": int(row["active_users"] or 0) if has_u else None,
                        "automationDurationMs": int(row["automation_duration_ms"] or 0),
                    }
            else:
                if granularity == "hour":
                    b_expr = "to_char(to_timestamp(started_at_us / 1000000.0) AT TIME ZONE ?, 'YYYY-MM-DD\"T\"HH24:00')"
                elif granularity == "week":
                    b_expr = "to_char(date_trunc('week', to_timestamp(started_at_us / 1000000.0) AT TIME ZONE ?), 'YYYY-MM-DD')"
                elif granularity == "month":
                    b_expr = "to_char(to_timestamp(started_at_us / 1000000.0) AT TIME ZONE ?, 'YYYY-MM')"
                else:
                    b_expr = "to_char(to_timestamp(started_at_us / 1000000.0) AT TIME ZONE ?, 'YYYY-MM-DD')"
                sql = (
                    f"SELECT {b_expr} AS bkey, "
                    "COUNT(*) AS total_runs, "
                    "SUM(CASE WHEN LOWER(status) IN ('success','completed') THEN 1 ELSE 0 END) AS completed_runs, "
                    "SUM(CASE WHEN LOWER(status) = 'partial_success' THEN 1 ELSE 0 END) AS partial_runs, "
                    "SUM(CASE WHEN LOWER(status) = 'failed' THEN 1 ELSE 0 END) AS failed_runs, "
                    "COUNT(DISTINCT installation_id) AS active_terminals, "
                    "COUNT(DISTINCT CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN account_id END) AS active_accounts, "
                    "COUNT(DISTINCT CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN pseudonymous_user_id END) AS active_users, "
                    "SUM(CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN 1 ELSE 0 END) AS user_run_count, "
                    "SUM(COALESCE(duration_ms, 0)) AS automation_duration_ms "
                    f"FROM workflow_runs_v2 WHERE {where} "
                    "GROUP BY bkey ORDER BY bkey ASC"
                )
                params: tuple[Any, ...] = tuple([tr.timezone, *where_params])
                with self.db.transaction() as conn:
                    cur = conn.cursor()
                    cur.execute(self.db.adapt_sql(sql), params)
                    rows = [_row_to_dict(r) for r in cur.fetchall()]
                for row in rows:
                    bkey = str(row["bkey"])
                    total = int(row["total_runs"] or 0)
                    comp = int(row["completed_runs"] or 0)
                    part = int(row["partial_runs"] or 0)
                    fail = int(row["failed_runs"] or 0)
                    has_u = int(row["user_run_count"] or 0) > 0
                    buckets[bkey] = {
                        "bucket": bkey,
                        "totalRuns": total,
                        "completedRuns": comp,
                        "partialRuns": part,
                        "failedRuns": fail,
                        "otherRuns": max(0, total - comp - part - fail),
                        "activeTerminals": int(row["active_terminals"] or 0),
                        "activeAccounts": int(row["active_accounts"] or 0),
                        "activeUsers": int(row["active_users"] or 0) if has_u else None,
                        "automationDurationMs": int(row["automation_duration_ms"] or 0),
                    }
        else:
            offset_sec = _fixed_tz_offset_seconds(tr.timezone, tr)
            if offset_sec is not None:
                # SQLite: group by day (or hour/month) in SQL; for week roll up <=366 daily buckets to Monday.
                if granularity == "hour":
                    fmt = "%Y-%m-%dT%H:00"
                elif granularity == "month":
                    fmt = "%Y-%m"
                else:
                    fmt = "%Y-%m-%d"
                # Note: for week granularity on SQLite, COUNT(DISTINCT installation_id) across days of a week
                # would overcount if summed, so group by (week_monday, installation_id) or fall back to Python
                # when exact distinct terminals per week are needed; daily/hourly/monthly stay pure SQL GROUP BY.
                sql_b_expr = f"strftime('{fmt}', (started_at_us / 1000000) + ?, 'unixepoch')"
                if granularity == "week":
                    sql = (
                        f"SELECT {sql_b_expr} AS bkey, "
                        "COUNT(*) AS total_runs, "
                        "SUM(CASE WHEN LOWER(status) IN ('success','completed') THEN 1 ELSE 0 END) AS completed_runs, "
                        "SUM(CASE WHEN LOWER(status) = 'partial_success' THEN 1 ELSE 0 END) AS partial_runs, "
                        "SUM(CASE WHEN LOWER(status) = 'failed' THEN 1 ELSE 0 END) AS failed_runs, "
                        "SUM(CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN 1 ELSE 0 END) AS user_run_count, "
                        "SUM(COALESCE(duration_ms, 0)) AS automation_duration_ms "
                        f"FROM workflow_runs_v2 WHERE {where} "
                        "GROUP BY bkey ORDER BY bkey ASC"
                    )
                    term_sql = (
                        f"SELECT {sql_b_expr} AS bkey, installation_id, pseudonymous_user_id, account_id, account_state "
                        f"FROM workflow_runs_v2 WHERE {where} "
                        "GROUP BY bkey, installation_id, pseudonymous_user_id, account_id, account_state"
                    )
                    with self.db.transaction() as conn:
                        cur = conn.cursor()
                        cur.execute(sql, tuple([offset_sec, *where_params]))
                        rows = [_row_to_dict(r) for r in cur.fetchall()]
                        cur.execute(term_sql, tuple([offset_sec, *where_params]))
                        id_rows = [_row_to_dict(r) for r in cur.fetchall()]
                    week_terms: dict[str, set[str]] = defaultdict(set)
                    week_users: dict[str, set[str]] = defaultdict(set)
                    week_accounts: dict[str, set[str]] = defaultdict(set)
                    for ir in id_rows:
                        d = date.fromisoformat(str(ir["bkey"]))
                        mon = (d - timedelta(days=d.weekday())).isoformat()
                        if ir.get("installation_id"):
                            week_terms[mon].add(str(ir["installation_id"]))
                        if ir.get("pseudonymous_user_id"):
                            week_users[mon].add(str(ir["pseudonymous_user_id"]))
                        if ir.get("account_id") and str(ir.get("account_state")) == "resolved":
                            week_accounts[mon].add(str(ir["account_id"]))
                    for row in rows:
                        d = date.fromisoformat(str(row["bkey"]))
                        mon = (d - timedelta(days=d.weekday())).isoformat()
                        cur_b = buckets.setdefault(
                            mon,
                            {
                                "bucket": mon,
                                "totalRuns": 0,
                                "completedRuns": 0,
                                "partialRuns": 0,
                                "failedRuns": 0,
                                "otherRuns": 0,
                                "activeTerminals": len(week_terms.get(mon, set())),
                                "activeAccounts": len(week_accounts.get(mon, set())),
                                "activeUsers": None,
                                "automationDurationMs": 0,
                                "_hasUser": False,
                            },
                        )
                        total = int(row["total_runs"] or 0)
                        comp = int(row["completed_runs"] or 0)
                        part = int(row["partial_runs"] or 0)
                        fail = int(row["failed_runs"] or 0)
                        cur_b["totalRuns"] += total
                        cur_b["completedRuns"] += comp
                        cur_b["partialRuns"] += part
                        cur_b["failedRuns"] += fail
                        cur_b["otherRuns"] += max(0, total - comp - part - fail)
                        cur_b["automationDurationMs"] += int(row["automation_duration_ms"] or 0)
                        if int(row["user_run_count"] or 0) > 0:
                            cur_b["_hasUser"] = True
                    for mon, cur_b in buckets.items():
                        has_u = bool(cur_b.pop("_hasUser", False))
                        cur_b["activeUsers"] = len(week_users.get(mon, set())) if has_u else None
                else:
                    # Pure integer-bucket arithmetic avoids per-row strftime() overhead in SQLite.
                    non_neg = tr.from_us is not None and tr.from_us >= 0
                    if non_neg and granularity == "day":
                        int_b_expr = "((started_at_us / 1000000) + ?) / 86400"
                        sql = (
                            f"SELECT {int_b_expr} AS bnum, "
                            "COUNT(*) AS total_runs, "
                            "SUM(CASE WHEN LOWER(status) IN ('success','completed') THEN 1 ELSE 0 END) AS completed_runs, "
                            "SUM(CASE WHEN LOWER(status) = 'partial_success' THEN 1 ELSE 0 END) AS partial_runs, "
                            "SUM(CASE WHEN LOWER(status) = 'failed' THEN 1 ELSE 0 END) AS failed_runs, "
                            "COUNT(DISTINCT installation_id) AS active_terminals, "
                            "COUNT(DISTINCT CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN account_id END) AS active_accounts, "
                            "COUNT(DISTINCT CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN pseudonymous_user_id END) AS active_users, "
                            "SUM(CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN 1 ELSE 0 END) AS user_run_count, "
                            "SUM(COALESCE(duration_ms, 0)) AS automation_duration_ms "
                            f"FROM workflow_runs_v2 WHERE {where} "
                            "GROUP BY bnum ORDER BY bnum ASC"
                        )
                        with self.db.transaction() as conn:
                            cur = conn.cursor()
                            cur.execute(sql, tuple([offset_sec, *where_params]))
                            rows = [_row_to_dict(r) for r in cur.fetchall()]
                        for row in rows:
                            bkey = (date(1970, 1, 1) + timedelta(days=int(row["bnum"]))).isoformat()
                            total = int(row["total_runs"] or 0)
                            comp = int(row["completed_runs"] or 0)
                            part = int(row["partial_runs"] or 0)
                            fail = int(row["failed_runs"] or 0)
                            has_u = int(row["user_run_count"] or 0) > 0
                            buckets[bkey] = {
                                "bucket": bkey,
                                "totalRuns": total,
                                "completedRuns": comp,
                                "partialRuns": part,
                                "failedRuns": fail,
                                "otherRuns": max(0, total - comp - part - fail),
                                "activeTerminals": int(row["active_terminals"] or 0),
                                "activeAccounts": int(row["active_accounts"] or 0),
                                "activeUsers": int(row["active_users"] or 0) if has_u else None,
                                "automationDurationMs": int(row["automation_duration_ms"] or 0),
                            }
                    elif non_neg and granularity == "hour":
                        int_b_expr = "((started_at_us / 1000000) + ?) / 3600"
                        sql = (
                            f"SELECT {int_b_expr} AS bnum, "
                            "COUNT(*) AS total_runs, "
                            "SUM(CASE WHEN LOWER(status) IN ('success','completed') THEN 1 ELSE 0 END) AS completed_runs, "
                            "SUM(CASE WHEN LOWER(status) = 'partial_success' THEN 1 ELSE 0 END) AS partial_runs, "
                            "SUM(CASE WHEN LOWER(status) = 'failed' THEN 1 ELSE 0 END) AS failed_runs, "
                            "COUNT(DISTINCT installation_id) AS active_terminals, "
                            "COUNT(DISTINCT CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN account_id END) AS active_accounts, "
                            "COUNT(DISTINCT CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN pseudonymous_user_id END) AS active_users, "
                            "SUM(CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN 1 ELSE 0 END) AS user_run_count, "
                            "SUM(COALESCE(duration_ms, 0)) AS automation_duration_ms "
                            f"FROM workflow_runs_v2 WHERE {where} "
                            "GROUP BY bnum ORDER BY bnum ASC"
                        )
                        with self.db.transaction() as conn:
                            cur = conn.cursor()
                            cur.execute(sql, tuple([offset_sec, *where_params]))
                            rows = [_row_to_dict(r) for r in cur.fetchall()]
                        for row in rows:
                            dt_loc = datetime(1970, 1, 1, tzinfo=UTC) + timedelta(hours=int(row["bnum"]))
                            bkey = dt_loc.strftime("%Y-%m-%dT%H:00")
                            total = int(row["total_runs"] or 0)
                            comp = int(row["completed_runs"] or 0)
                            part = int(row["partial_runs"] or 0)
                            fail = int(row["failed_runs"] or 0)
                            has_u = int(row["user_run_count"] or 0) > 0
                            buckets[bkey] = {
                                "bucket": bkey,
                                "totalRuns": total,
                                "completedRuns": comp,
                                "partialRuns": part,
                                "failedRuns": fail,
                                "otherRuns": max(0, total - comp - part - fail),
                                "activeTerminals": int(row["active_terminals"] or 0),
                                "activeAccounts": int(row["active_accounts"] or 0),
                                "activeUsers": int(row["active_users"] or 0) if has_u else None,
                                "automationDurationMs": int(row["automation_duration_ms"] or 0),
                            }
                    else:
                        sql = (
                            f"SELECT {sql_b_expr} AS bkey, "
                            "COUNT(*) AS total_runs, "
                            "SUM(CASE WHEN LOWER(status) IN ('success','completed') THEN 1 ELSE 0 END) AS completed_runs, "
                            "SUM(CASE WHEN LOWER(status) = 'partial_success' THEN 1 ELSE 0 END) AS partial_runs, "
                            "SUM(CASE WHEN LOWER(status) = 'failed' THEN 1 ELSE 0 END) AS failed_runs, "
                            "COUNT(DISTINCT installation_id) AS active_terminals, "
                            "COUNT(DISTINCT CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN account_id END) AS active_accounts, "
                            "COUNT(DISTINCT CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN pseudonymous_user_id END) AS active_users, "
                            "SUM(CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN 1 ELSE 0 END) AS user_run_count, "
                            "SUM(COALESCE(duration_ms, 0)) AS automation_duration_ms "
                            f"FROM workflow_runs_v2 WHERE {where} "
                            "GROUP BY bkey ORDER BY bkey ASC"
                        )
                        with self.db.transaction() as conn:
                            cur = conn.cursor()
                            cur.execute(sql, tuple([offset_sec, *where_params]))
                            rows = [_row_to_dict(r) for r in cur.fetchall()]
                        for row in rows:
                            bkey = str(row["bkey"])
                            total = int(row["total_runs"] or 0)
                            comp = int(row["completed_runs"] or 0)
                            part = int(row["partial_runs"] or 0)
                            fail = int(row["failed_runs"] or 0)
                            has_u = int(row["user_run_count"] or 0) > 0
                            buckets[bkey] = {
                                "bucket": bkey,
                                "totalRuns": total,
                                "completedRuns": comp,
                                "partialRuns": part,
                                "failedRuns": fail,
                                "otherRuns": max(0, total - comp - part - fail),
                                "activeTerminals": int(row["active_terminals"] or 0),
                                "activeAccounts": int(row["active_accounts"] or 0),
                                "activeUsers": int(row["active_users"] or 0) if has_u else None,
                                "automationDurationMs": int(row["automation_duration_ms"] or 0),
                            }
            else:
                # Fallback for DST timezones on SQLite only
                _all, counted, _ops = self._fetch_runs_and_ops(
                    scope,
                    tr,
                    workflow_id=workflow_id,
                    installation_id=installation_id,
                    extension_version=extension_version,
                    category=category,
                    include_ops=False,
                )
                py_buckets: dict[str, dict[str, Any]] = {}
                for r in counted:
                    us = r.get("started_at_us")
                    if us is None:
                        continue
                    bkey, _blabel = _bucket_key(int(us), granularity, tr.timezone)
                    b = py_buckets.setdefault(
                        bkey,
                        {
                            "bucket": bkey,
                            "totalRuns": 0,
                            "completedRuns": 0,
                            "partialRuns": 0,
                            "failedRuns": 0,
                            "otherRuns": 0,
                            "terminals": set(),
                            "accounts": set(),
                            "users": set(),
                            "hasUser": False,
                            "automationDurationMs": 0,
                        },
                    )
                    b["totalRuns"] += 1
                    st = str(r.get("status") or "").lower()
                    if st in {"success", "completed"}:
                        b["completedRuns"] += 1
                    elif st == "partial_success":
                        b["partialRuns"] += 1
                    elif st == "failed":
                        b["failedRuns"] += 1
                    else:
                        b["otherRuns"] += 1
                    if r.get("installation_id"):
                        b["terminals"].add(str(r["installation_id"]))
                    if r.get("account_id") and str(r.get("account_state")) == "resolved":
                        b["accounts"].add(str(r["account_id"]))
                    if r.get("pseudonymous_user_id"):
                        b["users"].add(str(r["pseudonymous_user_id"]))
                        b["hasUser"] = True
                    b["automationDurationMs"] += int(r.get("duration_ms") or 0)
                for bkey, b in py_buckets.items():
                    buckets[bkey] = {
                        "bucket": bkey,
                        "totalRuns": b["totalRuns"],
                        "completedRuns": b["completedRuns"],
                        "partialRuns": b["partialRuns"],
                        "failedRuns": b["failedRuns"],
                        "otherRuns": b["otherRuns"],
                        "activeTerminals": len(b["terminals"]),
                        "activeAccounts": len(b["accounts"]),
                        "activeUsers": len(b["users"]) if b["hasUser"] else None,
                        "automationDurationMs": b["automationDurationMs"],
                    }

        now_key, _ = _bucket_key(int(datetime.now(UTC).timestamp() * 1_000_000), granularity, tr.timezone)
        if granularity == "day" and tr.is_bounded and tr.from_us is not None and tr.to_us is not None:
            tz = ZoneInfo(tr.timezone)
            start_d = epoch_us_to_datetime_utc(tr.from_us).astimezone(tz).date()
            end_d = epoch_us_to_datetime_utc(tr.to_us - (1 if not tr.to_inclusive else 0)).astimezone(tz).date()
            span = (end_d - start_d).days + 1
            if 1 <= span <= MAX_RANGE_DAYS:
                keys = [(start_d + timedelta(days=i)).isoformat() for i in range(span)]
            else:
                keys = sorted(buckets.keys())
        else:
            keys = sorted(buckets.keys())

        def _format_label(k: str) -> str:
            if granularity == "hour" and len(k) >= 16:
                return f"{k[5:10]} {k[11:16]}"
            if granularity == "week" and len(k) == 10:
                return f"{k[5:10]} 周"
            if granularity == "day" and len(k) == 10:
                return k[5:]
            return k

        out: list[dict[str, Any]] = []
        for k in keys:
            bounds = _bucket_bounds(k, granularity, tr.timezone, tr)
            b_opt = buckets.get(k)
            is_future = k > now_key
            label = _format_label(k)
            if b_opt is None:
                out.append(
                    {
                        "bucket": k,
                        "label": label,
                        **bounds,
                        "totalRuns": None if is_future else 0,
                        "completedRuns": None if is_future else 0,
                        "partialRuns": None if is_future else 0,
                        "failedRuns": None if is_future else 0,
                        "otherRuns": None if is_future else 0,
                        "activeTerminals": None if is_future else 0,
                        "activeUsers": None,
                        "automationDurationMs": None if is_future else 0,
                        "estimatedSavedHours": None,
                        "isComplete": k < now_key,
                        "isFuture": is_future,
                    }
                )
            else:
                out.append(
                    {
                        **b_opt,
                        "label": label,
                        **bounds,
                        "estimatedSavedHours": None,
                        "isComplete": k < now_key,
                        "isFuture": is_future,
                    }
                )
        return out

    def _query_heatmap_sql(
        self,
        scope: TenantScope,
        tr: ReportTimeRange,
        *,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
    ) -> tuple[dict[tuple[int, int], int], int]:
        """Aggregate (weekday 0=Mon..6=Sun, hour 0..23) counts directly in SQL GROUP BY."""
        where, where_params = self._build_run_filter_sql(
            scope,
            tr,
            workflow_id=workflow_id,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
        )
        grid: dict[tuple[int, int], int] = {(w, h): 0 for w in range(7) for h in range(24)}
        if self.db.is_postgres:
            sql = (
                "SELECT "
                "EXTRACT(ISODOW FROM (to_timestamp(started_at_us / 1000000.0) AT TIME ZONE ?))::int - 1 AS wd, "
                "EXTRACT(HOUR FROM (to_timestamp(started_at_us / 1000000.0) AT TIME ZONE ?))::int AS hr, "
                "COUNT(*) AS cnt "
                f"FROM workflow_runs_v2 WHERE {where} "
                "GROUP BY wd, hr"
            )
            with self.db.transaction() as conn:
                cur = conn.cursor()
                cur.execute(self.db.adapt_sql(sql), tuple([tr.timezone, tr.timezone, *where_params]))
                rows = [_row_to_dict(r) for r in cur.fetchall()]
        else:
            offset_sec = _fixed_tz_offset_seconds(tr.timezone, tr)
            if offset_sec is not None:
                non_neg = tr.from_us is not None and tr.from_us >= 0
                if non_neg:
                    # 1970-01-01 was Thursday (weekday=3 in 0=Mon..6=Sun).
                    sql = (
                        "SELECT "
                        "((((started_at_us / 1000000) + ?) / 86400) + 3) % 7 AS wd, "
                        "(((started_at_us / 1000000) + ?) / 3600) % 24 AS hr, "
                        "COUNT(*) AS cnt "
                        f"FROM workflow_runs_v2 WHERE {where} "
                        "GROUP BY wd, hr"
                    )
                else:
                    sql = (
                        "SELECT "
                        "((CAST(strftime('%w', (started_at_us / 1000000) + ?, 'unixepoch') AS INTEGER) + 6) % 7) AS wd, "
                        "CAST(strftime('%H', (started_at_us / 1000000) + ?, 'unixepoch') AS INTEGER) AS hr, "
                        "COUNT(*) AS cnt "
                        f"FROM workflow_runs_v2 WHERE {where} "
                        "GROUP BY wd, hr"
                    )
                with self.db.transaction() as conn:
                    cur = conn.cursor()
                    cur.execute(sql, tuple([offset_sec, offset_sec, *where_params]))
                    rows = [_row_to_dict(r) for r in cur.fetchall()]
            else:
                _all, counted, _ops = self._fetch_runs_and_ops(
                    scope,
                    tr,
                    workflow_id=workflow_id,
                    installation_id=installation_id,
                    extension_version=extension_version,
                    category=category,
                    include_ops=False,
                )
                tz = ZoneInfo(tr.timezone)
                for r in counted:
                    us = r.get("started_at_us")
                    if us is None:
                        continue
                    local_dt = epoch_us_to_datetime_utc(int(us)).astimezone(tz)
                    grid[(local_dt.weekday(), local_dt.hour)] += 1
                return grid, sum(grid.values())

        total = 0
        for row in rows:
            wd = int(row["wd"])
            hr = int(row["hr"])
            cnt = int(row["cnt"] or 0)
            if 0 <= wd <= 6 and 0 <= hr <= 23:
                grid[(wd, hr)] = cnt
                total += cnt
        return grid, total

    def _compute_period_core(
        self,
        counted_runs: list[dict[str, Any]],
        all_runs: list[dict[str, Any]],
        op_rows: list[dict[str, Any]],
        baselines: list[dict[str, Any]],
        timezone: str,
    ) -> dict[str, Any]:
        total = len(counted_runs)
        wf_completed = sum(1 for r in counted_runs if r.get("status") in {"success", "completed"})
        wf_partial = sum(1 for r in counted_runs if r.get("status") == "partial_success")
        wf_failed = sum(1 for r in counted_runs if r.get("status") == "failed")
        wf_cancelled = sum(1 for r in counted_runs if r.get("status") == "cancelled")
        wf_blocked = sum(1 for r in counted_runs if r.get("status") == "blocked")
        wf_interrupted = sum(1 for r in counted_runs if r.get("status") == "interrupted")
        wf_no_op = sum(1 for r in counted_runs if r.get("status") == "no_op")
        wf_unknown = sum(1 for r in counted_runs if r.get("status") == "unknown")
        sub_count = sum(
            1
            for r in all_runs
            if RunEligibilityPolicy.is_child_run(r) and RunEligibilityPolicy.is_counted_run(r, include_children=True)
        )
        incomplete_count = sum(
            1 for r in all_runs if not RunEligibilityPolicy.is_child_run(r) and not RunEligibilityPolicy.is_counted_run(r)
        )
        identity_mode, active_users, active_terminals = _group_identity_mode(counted_runs)
        active_accounts = len(
            {str(r["account_id"]) for r in counted_runs if r.get("account_id") and str(r.get("account_state")) == "resolved"}
        )
        if active_accounts > 0:
            acct_runs = sum(1 for r in counted_runs if r.get("account_id") and str(r.get("account_state")) == "resolved")
            identity_mode = "account_identity" if acct_runs >= total else "mixed"
        active_wfs = {str(r["workflow_id"]) for r in counted_runs if r.get("workflow_id")}
        wall_ms = sum(int(r.get("duration_ms") or 0) for r in counted_runs)

        op_totals = aggregate_effective_operations(op_rows)
        baseline_sec = 0.0
        matched_any = False
        for op in op_rows:
            if str(op.get("effective_outcome") or "").lower() != "verified":
                continue
            wf_id = str(op["workflow_id"])
            op_time = str(op.get("first_occurred_at") or op.get("last_occurred_at") or "")
            wf_bl = [b for b in baselines if b["workflow_id"] == wf_id and _baseline_applies(b, op_time, timezone)]
            if wf_bl:
                matched_any = True
                chosen = max(wf_bl, key=lambda b: str(b["effective_from"]))
                baseline_sec += int(op.get("item_count") or 0) * float(chosen["baseline_seconds_per_unit"])

        return {
            "totalRuns": total,
            "workflowCompletedCount": wf_completed,
            "workflowPartialCount": wf_partial,
            "workflowFailedCount": wf_failed,
            "workflowCancelledCount": wf_cancelled,
            "workflowBlockedCount": wf_blocked,
            "workflowInterruptedCount": wf_interrupted,
            "noOpRunCount": wf_no_op,
            "unknownOutcomeRunCount": wf_unknown,
            "incompleteRunCount": incomplete_count,
            "subWorkflowRunCount": sub_count,
            "identityMode": identity_mode,
            "activeAccounts": active_accounts,
            "activeUsers": active_users,
            "activeTerminals": active_terminals,
            "activeWorkflowIds": active_wfs,
            "activeWorkflowCount": len(active_wfs),
            "confirmedOperationCount": len(
                {
                    (str(op["installation_id"]), str(op["workflow_id"]), str(op["operation_id"]))
                    for op in op_rows
                    if str(op.get("effective_outcome")) == "verified"
                }
            ),
            "measurementFactCount": len(op_rows),
            "verifiedItems": op_totals["verified"],
            "failedItems": op_totals["failed"],
            "pendingItems": op_totals["pending"],
            "skippedItems": op_totals["skipped"],
            "unknownItems": op_totals["unknown"],
            "volumeByUnit": summarize_volume_by_unit(op_rows),
            "automationWallClockHours": round(wall_ms / 3_600_000.0, 3),
            "baselineWorkloadHours": round(baseline_sec / 3600.0, 2) if matched_any else None,
            "humanInterventionHours": None,
            "estimatedNetLaborSavedHours": None,
            "estimatedSavedHours": None,
            "completedRate": round(wf_completed / total, 4) if total > 0 else None,
            "partialRate": round(wf_partial / total, 4) if total > 0 else None,
            "failedRate": round(wf_failed / total, 4) if total > 0 else None,
        }

    def get_analytics_overview(
        self,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        timezone: str | None = None,
        comparison: str = "previous_period",
        workflow_id: str | None = None,
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
        trusted_catalog: Any | None = None,
        catalog_health: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        tr = self._resolve_range(date_from, date_to, timezone)
        comp_mode = self._validate_comparison(comparison)
        dept_sql, dept_params = _dept_clause(scope)
        visit_time_sql, visit_time_params = _aliased_time_sql(tr, "occurred_at_us", "te")

        extra_ev = ""
        extra_ev_params: list[Any] = []
        if workflow_id:
            extra_ev += " AND te.workflow_id = ?"
            extra_ev_params.append(workflow_id)
        if installation_id:
            extra_ev += " AND te.installation_id = ?"
            extra_ev_params.append(installation_id)
        if extension_version:
            extra_ev += " AND te.extension_version = ?"
            extra_ev_params.append(extension_version)
        if category:
            extra_ev += " AND te.category_id = ?"
            extra_ev_params.append(category)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
            _, exp_depts = _expand_scope_dept_ids(cur, self.db, scope)
            ev_dept_expr = _effective_event_dept_expr("te", "ea", strict_business_only=strict_biz)
            ev_dept_sql, ev_dept_params = _dept_expr_clause(exp_depts, ev_dept_expr)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT COUNT(*) AS cnt FROM telemetry_events te "
                    "LEFT JOIN event_attributions ea ON ea.organization_id = te.organization_id AND ea.event_id = te.event_id "
                    f"WHERE te.organization_id = ? AND te.event_type = 'workflow.opened'{ev_dept_sql}{extra_ev}{visit_time_sql}"
                ),
                tuple([scope.organization_id, *ev_dept_params, *extra_ev_params, *visit_time_params]),
            )
            page_visits = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT te.measurement_classification, COUNT(*) AS cnt FROM telemetry_events te "
                    "LEFT JOIN event_attributions ea ON ea.organization_id = te.organization_id AND ea.event_id = te.event_id "
                    "WHERE te.organization_id = ? AND te.measurement_eligible = 0 "
                    "AND te.event_type IN ("
                    "'business.item.detected', 'business.item.processed', 'business.item.verified', "
                    "'business.item.failed', 'business.item.skipped', 'business.item.pending', 'business.item.unknown'"
                    f"){ev_dept_sql}{extra_ev}{visit_time_sql} "
                    "GROUP BY te.measurement_classification"
                ),
                tuple([scope.organization_id, *ev_dept_params, *extra_ev_params, *visit_time_params]),
            )
            inelig: dict[str, int] = {}
            for row in cur.fetchall():
                d = _row_to_dict(row)
                inelig[str(d.get("measurement_classification") or "legacy_unclassified")] = int(d.get("cnt") or 0)
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT installation_id, last_received_at, last_sync_error FROM installations WHERE organization_id = ?{dept_sql}"
                ),
                tuple([scope.organization_id, *dept_params]),
            )
            installations = [_row_to_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT workflow_id, baseline_seconds_per_unit, effective_from, effective_until "
                    "FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
                ),
                (scope.organization_id,),
            )
            baselines = [_row_to_dict(r) for r in cur.fetchall()]
            if scope.restrict_departments:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT COUNT(DISTINCT ef.fingerprint) AS cnt FROM error_fingerprints ef "
                        "WHERE ef.organization_id = ? AND ef.status = 'open' "
                        "AND EXISTS (SELECT 1 FROM telemetry_events te "
                        "LEFT JOIN event_attributions ea ON ea.organization_id = te.organization_id AND ea.event_id = te.event_id "
                        "WHERE te.organization_id = ef.organization_id "
                        f"AND te.error_fingerprint = ef.fingerprint{ev_dept_sql})"
                    ),
                    tuple([scope.organization_id, *ev_dept_params]),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT COUNT(*) AS cnt FROM error_fingerprints WHERE organization_id = ? AND status = 'open'"
                    ),
                    (scope.organization_id,),
                )
            open_errors = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

        current = self._compute_period_core_sql(
            scope,
            tr,
            baselines,
            workflow_id=workflow_id,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
        )
        current["pageVisitCount"] = page_visits
        active_wfs: set[str] = current.pop("activeWorkflowIds")
        missing_term = int(current.pop("missingTerminalRuns", 0))
        wf_stats_cur: list[dict[str, Any]] = current.pop("_wfStats", [])

        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)
        all_known_wf_ids = set(catalog_map.keys()) | active_wfs
        catalog_count = len(all_known_wf_ids)
        measured_count = sum(1 for wf_id, m in catalog_map.items() if m.get("metrics"))
        baselined_wfs = {str(b["workflow_id"]) for b in baselines}

        # Comparison period (SQL GROUP BY pushdown)
        comp_dates = _compute_comparison_dates(tr, comp_mode)
        comp_range_meta = None
        deltas = None
        new_wf_count = 0
        if comp_dates:
            comp_tr = self._resolve_range(comp_dates[0], comp_dates[1], tr.timezone)
            prev = self._compute_period_core_sql(
                scope,
                comp_tr,
                baselines,
                workflow_id=workflow_id,
                installation_id=installation_id,
                extension_version=extension_version,
                category=category,
                include_volume_details=False,
            )
            prev_wfs: set[str] = prev.pop("activeWorkflowIds")
            prev.pop("missingTerminalRuns", None)
            prev.pop("_wfStats", None)
            new_wf_count = len(active_wfs - prev_wfs)
            comp_range_meta = {"from": comp_dates[0], "to": comp_dates[1], "mode": comp_mode}
            deltas = {
                "totalRuns": _compute_delta(current["totalRuns"], prev["totalRuns"]),
                "completedRate": _compute_delta(current["completedRate"], prev["completedRate"], is_ratio=True),
                "failedRate": _compute_delta(current["failedRate"], prev["failedRate"], is_ratio=True),
                "activeTerminals": _compute_delta(current["activeTerminals"], prev["activeTerminals"]),
                "activeAccounts": _compute_delta(current["activeAccounts"], prev["activeAccounts"]),
                "activeUsers": _compute_delta(
                    current["activeUsers"] if current["identityMode"] not in ("terminal_only", "account_identity") else None,
                    prev["activeUsers"] if prev["identityMode"] not in ("terminal_only", "account_identity") else None,
                ),
                "activeWorkflows": _compute_delta(len(active_wfs), len(prev_wfs)),
                "baselineWorkloadHours": _compute_delta(current["baselineWorkloadHours"], prev["baselineWorkloadHours"]),
            }

        # Sparkline buckets (reuses SQL GROUP BY daily trends)
        spark_rows = self._query_trends_sql(
            scope,
            tr,
            "day",
            workflow_id=workflow_id,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
        )
        sparkline = [{"bucket": s["bucket"], "totalRuns": s["totalRuns"] or 0} for s in spark_rows[-14:]]

        # Installation health
        healthy = 0
        sync_failed = 0
        offline = 0
        for inst in installations:
            st = classify_installation_status(inst.get("last_received_at"), inst.get("last_sync_error"))
            if st == "healthy":
                healthy += 1
            elif st == "sync_failed":
                sync_failed += 1
            else:
                offline += 1
        latest_sync = max((i["last_received_at"] for i in installations if i.get("last_received_at")), default=None)

        cat_health = catalog_health or {}
        cat_consistent = bool(cat_health.get("snapshotConsistent", True))
        cat_pending = bool(cat_health.get("recoveryPending", False))
        notes: list[str] = []
        if offline > 0:
            notes.append(f"{offline} 台终端处于延迟/未同步状态，离线不代表无业务使用。")
        if missing_term > 0:
            notes.append(f"当前周期有 {missing_term} 次有效运行缺少终态事件。")
        if inelig.get("legacy_unclassified", 0) > 0:
            notes.append(f"已隔离 {inelig['legacy_unclassified']} 条未分类历史业务事件。")

        dq_status = "good"
        if not cat_consistent or cat_pending or sync_failed > 0:
            dq_status = "degraded"
        elif offline > 0 or missing_term > 0 or inelig.get("legacy_unclassified", 0) > 0:
            dq_status = "warning"

        # Deterministic explainable attention items (from SQL GROUP BY workflow_id rows)
        attention: list[dict[str, Any]] = []
        wf_fail_counts = {
            str(w["workflow_id"]): (int(w.get("fail_cnt") or 0), int(w.get("cnt") or 0))
            for w in wf_stats_cur
            if w.get("workflow_id")
        }
        for wid, (f_c, t_c) in sorted(wf_fail_counts.items(), key=lambda kv: -kv[1][0]):
            if t_c >= 5 and f_c > 0 and (f_c / t_c) >= 0.15:
                name = catalog_map.get(wid, {}).get("display_name", wid)
                attention.append(
                    {
                        "ruleId": f"high_failure_rate:{wid}",
                        "severity": "critical" if (f_c / t_c) >= 0.3 else "warning",
                        "title": f"{name} 失败率偏高",
                        "detail": f"当前周期失败 {f_c} 次 / 有效运行 {t_c} 次（{round(f_c * 100 / t_c, 1)}%）。",
                        "evidence": "样本 ≥ 5 且失败率 ≥ 15%",
                        "sampleSize": t_c,
                        "drilldown": {"path": "/runs", "query": {"workflowId": wid, "status": "failed", "runGroup": "counted"}},
                    }
                )
        if sync_failed > 0 or offline > 0:
            attention.append(
                {
                    "ruleId": "installations_unsynced",
                    "severity": "warning" if sync_failed == 0 else "critical",
                    "title": f"{sync_failed + offline} 台终端尚未正常同步",
                    "detail": f"同步异常 {sync_failed} 台，延迟或从未上报 {offline} 台。",
                    "evidence": "基于最近接收时间与同步错误状态判定",
                    "sampleSize": len(installations),
                    "drilldown": {"path": "/installations"},
                }
            )
        if open_errors > 0:
            attention.append(
                {
                    "ruleId": "open_error_fingerprints",
                    "severity": "warning",
                    "title": f"存在 {open_errors} 个未解决错误指纹",
                    "detail": "建议开发者按影响运行数和受影响终端数优先排查。",
                    "evidence": "error_fingerprints.status = open",
                    "sampleSize": open_errors,
                    "drilldown": {"path": "/errors"},
                }
            )
        missing_bl = [wid for wid in active_wfs if wid not in baselined_wfs]
        if missing_bl:
            attention.append(
                {
                    "ruleId": "missing_approved_baseline",
                    "severity": "info",
                    "title": f"{len(missing_bl)} 个活跃工作流缺少已审批人工基线",
                    "detail": "未配置基线的工作流暂不计入预计人工等效工作量与节省工时。",
                    "evidence": "已审批基线表比对",
                    "sampleSize": len(active_wfs),
                    "drilldown": {"path": "/baselines"},
                }
            )
        if missing_term > 0:
            attention.append(
                {
                    "ruleId": "missing_terminal_runs",
                    "severity": "info",
                    "title": f"{missing_term} 次运行缺少终态事件",
                    "detail": "可能是中断、页面关闭或后续补传尚未到达。",
                    "evidence": "completeness_status = missing_terminal",
                    "sampleSize": current["totalRuns"],
                    "drilldown": {"path": "/runs", "query": {"runGroup": "counted"}},
                }
            )

        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "metricDefinitionsVersion": METRIC_DEFINITIONS_VERSION,
            "generatedAt": utc_now_iso(),
            "dataAsOf": latest_sync,
            "effectiveFilter": {
                **tr.audit_dict(),
                "workflowId": workflow_id,
                "departmentId": list(scope.department_ids) if scope.restrict_departments else None,
                "installationId": installation_id,
                "extensionVersion": extension_version,
                "category": category,
                "comparison": comp_mode,
            },
            "comparisonRange": comp_range_meta,
            "identityMode": current["identityMode"],
            "dataQuality": {
                "status": dq_status,
                "unclassifiedEventCount": inelig.get("legacy_unclassified", 0),
                "incompleteContractEventCount": inelig.get("incomplete_contract", 0),
                "unavailableContractEventCount": inelig.get("contract_unavailable", 0),
                "catalogPendingApprovalEventCount": inelig.get("catalog_pending_approval", 0),
                "catalogSnapshotConsistent": cat_consistent,
                "catalogRecoveryPending": cat_pending,
                "missingTerminalRuns": missing_term,
                "projectionDriftCount": None,
                "syncedInstallations": healthy,
                "totalInstallations": len(installations),
                "unsyncedInstallations": sync_failed + offline,
                "offlineInstallations": offline,
                "syncFailedInstallations": sync_failed,
                "notes": notes,
            },
            "coverage": {
                "catalogWorkflowCount": catalog_count,
                "activeWorkflowCount": len(active_wfs),
                "newWorkflowCount": new_wf_count,
                "coverageRate": round(len(active_wfs) / catalog_count, 4) if catalog_count > 0 else None,
                "measuredWorkflowCount": measured_count,
                "baselinedWorkflowCount": len(baselined_wfs & all_known_wf_ids),
            },
            "current": current,
            "deltas": deltas,
            "attentionItems": attention[:8],
            "sparkline": sparkline,
        }

    def get_trends(
        self,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        timezone: str | None = None,
        granularity: str = "auto",
        comparison: str = "none",
        workflow_id: str | None = None,
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
    ) -> dict[str, Any]:
        tr = self._resolve_range(date_from, date_to, timezone)
        raw_g = self._validate_granularity(granularity)
        eff_g = _auto_granularity(tr) if raw_g == "auto" else raw_g
        comp_mode = self._validate_comparison(comparison)

        series = self._query_trends_sql(
            scope,
            tr,
            eff_g,
            workflow_id=workflow_id,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
        )

        # Separate upload series strictly by server received_at_us (pushed down to SQL range scan!)
        dept_sql, dept_params = _dept_clause(scope, "i.department_id")
        recv_time_sql, recv_time_params = _aliased_time_sql(tr, "received_at_us", "b")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT b.received_at, b.received_at_us, b.event_count FROM telemetry_batches b "
                    "JOIN installations i ON i.installation_id = b.installation_id "
                    f"WHERE b.organization_id = ?{dept_sql}{recv_time_sql} "
                    "ORDER BY b.received_at_us ASC"
                ),
                tuple([scope.organization_id, *dept_params, *recv_time_params]),
            )
            batch_rows = [_row_to_dict(r) for r in cur.fetchall()]

        upload_buckets: dict[str, dict[str, Any]] = {}
        for br in batch_rows:
            raw_us = br.get("received_at_us")
            if raw_us is not None:
                recv_us = int(raw_us)
            else:
                raw_recv = br.get("received_at")
                if not raw_recv:
                    continue
                try:
                    _dt, _c, recv_us = parse_rfc3339_utc(str(raw_recv))
                except ValueError:
                    continue
                if not tr.matches_us(recv_us):
                    continue
            bkey, blabel = _bucket_key(recv_us, eff_g, tr.timezone)
            if bkey not in upload_buckets:
                upload_buckets[bkey] = {"bucket": bkey, "label": blabel, "receivedEvents": 0, "batchCount": 0}
            upload_buckets[bkey]["receivedEvents"] += int(br.get("event_count") or 0)
            upload_buckets[bkey]["batchCount"] += 1
        upload_series = [upload_buckets[k] for k in sorted(upload_buckets.keys())]

        # Comparison series (pushed down to SQL GROUP BY)
        comp_dates = _compute_comparison_dates(tr, comp_mode)
        comp_series: list[dict[str, Any]] = []
        comp_meta = None
        if comp_dates:
            comp_tr = self._resolve_range(comp_dates[0], comp_dates[1], tr.timezone)
            comp_series = self._query_trends_sql(
                scope,
                comp_tr,
                eff_g,
                workflow_id=workflow_id,
                installation_id=installation_id,
                extension_version=extension_version,
                category=category,
            )
            comp_meta = {"from": comp_dates[0], "to": comp_dates[1], "mode": comp_mode}

        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "granularity": eff_g,
            "timeAxis": "occurred_at",
            "uploadTimeAxis": "received_at",
            "generatedAt": utc_now_iso(),
            "dataAsOf": None,
            "effectiveFilter": tr.audit_dict(),
            "comparisonRange": comp_meta,
            "series": series,
            "comparisonSeries": comp_series,
            "uploadSeries": upload_series,
        }

    def get_activity_heatmap(
        self,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        timezone: str | None = None,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
    ) -> dict[str, Any]:
        tr = self._resolve_range(date_from, date_to, timezone)
        grid, total_runs = self._query_heatmap_sql(
            scope,
            tr,
            workflow_id=workflow_id,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
        )
        max_count = max(grid.values()) if grid else 0
        cells = [{"weekday": w, "hour": h, "count": cnt} for (w, h), cnt in sorted(grid.items())]
        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "timeAxis": "occurred_at",
            "generatedAt": utc_now_iso(),
            "totalRuns": total_runs,
            "maxCount": max_count,
            "cells": cells,
        }

    def get_workflow_ranking(
        self,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        timezone: str | None = None,
        comparison: str = "previous_period",
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
        include_unused: bool = True,
        trusted_catalog: Any | None = None,
        sort_by: str = "runCount",
        sort_order: str = "desc",
        limit: int | None = None,
        offset: int = 0,
    ) -> dict[str, Any]:
        tr = self._resolve_range(date_from, date_to, timezone)
        comp_mode = self._validate_comparison(comparison)
        run_where, run_params = self._build_run_filter_sql(
            scope,
            tr,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
        )

        op_time_sql, op_time_params = _aliased_time_sql(tr, "last_occurred_at_us", "o")
        op_extra = ""
        op_extra_params: list[Any] = []
        if installation_id:
            op_extra += " AND o.installation_id = ?"
            op_extra_params.append(installation_id)
        op_from = (
            "business_operation_states o "
            "LEFT JOIN workflow_runs_v2 r ON r.organization_id = o.organization_id "
            "AND r.installation_id = o.installation_id AND r.run_id = o.run_id"
        )
        if scope.restrict_departments:
            with self.db.transaction() as conn:
                cur = conn.cursor()
                strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
                _, exp_depts = _expand_scope_dept_ids(cur, self.db, scope)
            op_dept_expr = (
                _effective_run_dept_expr("r", strict_business_only=True)
                if strict_biz
                else f"CASE WHEN r.run_id IS NOT NULL THEN {_effective_run_dept_expr('r')} ELSE NULLIF(TRIM(COALESCE(o.department_id, '')), '') END"
            )
            op_dept_sql, op_dept_params = _dept_expr_clause(exp_depts, op_dept_expr)
        else:
            op_dept_sql, op_dept_params = "", []
        if extension_version or category:
            r_where, r_params = self._build_run_base_filter_sql(
                scope,
                tr,
                installation_id=installation_id,
                extension_version=extension_version,
                category=category,
                alias="r",
            )
            op_where = f"o.organization_id = ?{op_dept_sql}{op_extra}{op_time_sql} AND r.run_id IS NOT NULL AND {r_where}"
            op_params: list[Any] = [scope.organization_id, *op_dept_params, *op_extra_params, *op_time_params, *r_params]
        else:
            op_where = f"o.organization_id = ?{op_dept_sql}{op_extra}{op_time_sql}"
            op_params = [scope.organization_id, *op_dept_params, *op_extra_params, *op_time_params]

        with self.db.transaction() as conn:
            cur = conn.cursor()
            pg_pct_cols = (
                ", PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE duration_ms IS NOT NULL) AS p50_dur"
                ", PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE duration_ms IS NOT NULL) AS p95_dur "
                if self.db.is_postgres
                else " "
            )
            cur.execute(
                self.db.adapt_sql(
                    "SELECT workflow_id, MAX(category_id) AS category_id, "
                    "COUNT(*) AS run_count, "
                    "SUM(CASE WHEN LOWER(COALESCE(status,'')) IN ('success','completed') THEN 1 ELSE 0 END) AS completed_cnt, "
                    "SUM(CASE WHEN LOWER(COALESCE(status,'')) = 'partial_success' THEN 1 ELSE 0 END) AS partial_cnt, "
                    "SUM(CASE WHEN LOWER(COALESCE(status,'')) = 'failed' THEN 1 ELSE 0 END) AS failed_cnt, "
                    "COUNT(DISTINCT installation_id) AS active_terms, "
                    "COUNT(DISTINCT CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN account_id END) AS active_accounts, "
                    "SUM(CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN 1 ELSE 0 END) AS account_run_cnt, "
                    "COUNT(DISTINCT CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN pseudonymous_user_id END) AS active_users, "
                    "SUM(CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN 1 ELSE 0 END) AS user_run_cnt, "
                    "AVG(CASE WHEN duration_ms IS NOT NULL THEN duration_ms END) AS avg_dur_ms, "
                    "SUM(CASE WHEN COALESCE(error_count, 0) > 0 THEN 1 ELSE 0 END) AS err_affected, "
                    f"SUM(COALESCE(error_count, 0)) AS err_total{pg_pct_cols}"
                    f"FROM workflow_runs_v2 WHERE {run_where} GROUP BY workflow_id"
                ),
                tuple(run_params),
            )
            wf_agg_rows = [_row_to_dict(r) for r in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    "SELECT o.workflow_id, o.metric_id, o.business_unit, o.measurement_version, "
                    "o.effective_outcome, o.certainty, "
                    "COUNT(*) AS op_cnt, SUM(COALESCE(o.item_count, 0)) AS item_sum, "
                    "SUM(COALESCE(o.failure_attempt_count, 0)) AS failure_sum "
                    f"FROM {op_from} WHERE {op_where} "
                    "GROUP BY o.workflow_id, o.metric_id, o.business_unit, o.measurement_version, o.effective_outcome, o.certainty"
                ),
                tuple(op_params),
            )
            op_agg_rows = [_row_to_dict(r) for r in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    "SELECT o.workflow_id, "
                    "SUBSTR(COALESCE(NULLIF(o.first_occurred_at, ''), o.last_occurred_at), 1, 10) AS op_day, "
                    "SUM(COALESCE(o.item_count, 0)) AS item_sum "
                    f"FROM {op_from} WHERE {op_where} AND LOWER(COALESCE(o.effective_outcome,'')) = 'verified' "
                    "GROUP BY o.workflow_id, op_day"
                ),
                tuple(op_params),
            )
            bl_agg_rows = [_row_to_dict(r) for r in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    "SELECT workflow_id, baseline_seconds_per_unit, effective_from, effective_until "
                    "FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
                ),
                (scope.organization_id,),
            )
            baselines = [_row_to_dict(r) for r in cur.fetchall()]

        if self.db.is_postgres:
            pcts_by_wf = {
                (str(r["workflow_id"]),): (float(r["p50_dur"]), float(r["p95_dur"]))
                for r in wf_agg_rows
                if r.get("workflow_id") and r.get("p50_dur") is not None and r.get("p95_dur") is not None
            }
        else:
            pcts_by_wf = self._query_group_percentiles_sql(run_where, run_params, ["workflow_id"])
        bl_wfs = {str(b["workflow_id"]) for b in baselines}
        bl_by_wf: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for b in baselines:
            bl_by_wf[str(b["workflow_id"])].append(b)
        bl_sec_by_wf: dict[str, float] = defaultdict(float)
        for br in bl_agg_rows:
            wid = str(br.get("workflow_id") or "")
            op_day = str(br.get("op_day") or "")
            wf_bl = [b for b in bl_by_wf.get(wid, []) if _baseline_applies_date(b, op_day)]
            if wf_bl:
                chosen = max(wf_bl, key=lambda b: str(b["effective_from"]))
                bl_sec_by_wf[wid] += int(br.get("item_sum") or 0) * float(chosen["baseline_seconds_per_unit"])

        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)
        wf_agg_map = {str(r["workflow_id"]): r for r in wf_agg_rows if r.get("workflow_id")}
        ops_by_wf: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for op in op_agg_rows:
            if op.get("workflow_id"):
                ops_by_wf[str(op["workflow_id"])].append(op)

        # Previous period counts for delta (pushed down to SQL GROUP BY)
        prev_counts: dict[str, int] = {}
        comp_dates = _compute_comparison_dates(tr, comp_mode)
        if comp_dates:
            comp_tr = self._resolve_range(comp_dates[0], comp_dates[1], tr.timezone)
            p_where, p_params = self._build_run_filter_sql(
                scope,
                comp_tr,
                installation_id=installation_id,
                extension_version=extension_version,
                category=category,
            )
            with self.db.transaction() as conn:
                cur = conn.cursor()
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT workflow_id, COUNT(*) AS cnt FROM workflow_runs_v2 WHERE {p_where} GROUP BY workflow_id"
                    ),
                    tuple(p_params),
                )
                for row in cur.fetchall():
                    rd = _row_to_dict(row)
                    if rd.get("workflow_id"):
                        prev_counts[str(rd["workflow_id"])] = int(rd["cnt"] or 0)

        all_ids = sorted(set(catalog_map.keys()) | set(wf_agg_map.keys()) | set(ops_by_wf.keys()))
        items: list[dict[str, Any]] = []
        active_count = 0
        measured_count = 0
        baselined_count = 0
        anomalous_count = 0
        pending_config_count = 0

        for wf_id in all_ids:
            meta = catalog_map.get(wf_id)
            agg = wf_agg_map.get(wf_id)
            cat_id = meta["category_id"] if meta else (agg.get("category_id") if agg else "uncategorized")
            if category and cat_id != category:
                continue
            w_op_aggs = ops_by_wf.get(wf_id, [])
            run_count = int(agg.get("run_count") or 0) if agg else 0
            if not include_unused and run_count == 0 and not w_op_aggs:
                continue
            has_meas = bool(meta and meta.get("metrics")) or bool(w_op_aggs)
            has_bl = wf_id in bl_wfs
            if meta and meta.get("status") == "archived":
                usage_status = "archived"
            elif run_count > 0:
                usage_status = "active_used"
                active_count += 1
            elif not has_meas:
                usage_status = "no_business_measurement"
            else:
                usage_status = "registered_unused"
            if has_meas:
                measured_count += 1
            else:
                pending_config_count += 1
            if has_bl:
                baselined_count += 1

            completed = int(agg.get("completed_cnt") or 0) if agg else 0
            partial = int(agg.get("partial_cnt") or 0) if agg else 0
            failed = int(agg.get("failed_cnt") or 0) if agg else 0
            other = max(0, run_count - completed - partial - failed)
            active_terms = int(agg.get("active_terms") or 0) if agg else 0
            active_accounts = int(agg.get("active_accounts") or 0) if agg else 0
            account_run_cnt = int(agg.get("account_run_cnt") or 0) if agg else 0
            active_users = int(agg.get("active_users") or 0) if agg else 0
            user_run_cnt = int(agg.get("user_run_cnt") or 0) if agg else 0
            id_mode = _compute_identity_mode(run_count, active_accounts, account_run_cnt, active_users, user_run_cnt)
            avg_dur = float(agg["avg_dur_ms"]) if agg and agg.get("avg_dur_ms") is not None else None
            pct_pair = pcts_by_wf.get((wf_id,))
            err_affected = int(agg.get("err_affected") or 0) if agg else 0
            err_total = int(agg.get("err_total") or 0) if agg else 0
            op_count = sum(int(o.get("op_cnt") or 0) for o in w_op_aggs)

            if run_count >= 5 and failed > 0 and (failed / run_count) >= 0.15:
                anomalous_count += 1

            items.append(
                {
                    "workflowId": wf_id,
                    "displayName": meta["display_name"] if meta else wf_id,
                    "categoryId": str(cat_id or "uncategorized"),
                    "status": usage_status,
                    "runCount": run_count,
                    "activeTerminals": active_terms,
                    "activeAccounts": active_accounts,
                    "activeUsers": active_users,
                    "groupIdentityMode": id_mode,
                    "completedCount": completed,
                    "partialCount": partial,
                    "failedCount": failed,
                    "otherCount": other,
                    "completedRate": round(completed / run_count, 4) if run_count > 0 else None,
                    "partialRate": round(partial / run_count, 4) if run_count > 0 else None,
                    "failedRate": round(failed / run_count, 4) if run_count > 0 else None,
                    "avgDurationMs": round(avg_dur, 1) if avg_dur is not None else None,
                    "p50DurationMs": round(pct_pair[0], 1) if pct_pair is not None else None,
                    "p95DurationMs": round(pct_pair[1], 1) if pct_pair is not None else None,
                    "errorAffectedRuns": err_affected,
                    "errorCount": err_total,
                    "operationCount": op_count,
                    "volumeByUnit": _compute_volume_by_unit_from_agg(w_op_aggs),
                    "hasMeasurementConfig": has_meas,
                    "hasApprovedBaseline": has_bl,
                    "baselineWorkloadHours": round(bl_sec_by_wf[wf_id] / 3600.0, 2) if wf_id in bl_sec_by_wf else None,
                    "estimatedSavedHours": None,
                    "comparisonDelta": _compute_delta(run_count, prev_counts.get(wf_id, 0)) if comp_dates else None,
                    "sufficientSample": run_count >= MIN_SAMPLE_THRESHOLD,
                }
            )

        allowed_sorts = {
            "runCount",
            "activeTerminals",
            "activeUsers",
            "completedRate",
            "failedCount",
            "avgDurationMs",
            "p95DurationMs",
            "baselineWorkloadHours",
            "displayName",
        }
        eff_sort = sort_by if sort_by in allowed_sorts else "runCount"
        reverse = sort_order.lower() != "asc"
        if eff_sort == "displayName":
            items.sort(key=lambda x: str(x["displayName"]), reverse=reverse)
        else:
            items.sort(
                key=lambda x: (
                    x.get(eff_sort) is None,
                    -(float(x.get(eff_sort) or 0.0)) if reverse else float(x.get(eff_sort) or 0.0),
                    str(x["displayName"]),
                )
            )
        total_items = len(items)
        if limit is not None:
            safe_lim = max(1, min(int(limit), 200))
            safe_off = max(0, int(offset))
            paged_items = items[safe_off : safe_off + safe_lim]
        else:
            paged_items = items
        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "generatedAt": utc_now_iso(),
            "dataAsOf": None,
            "total": total_items,
            "summary": {
                "catalogCount": len(all_ids),
                "activeCount": active_count,
                "measuredCount": measured_count,
                "baselinedCount": baselined_count,
                "anomalousCount": anomalous_count,
                "pendingConfigCount": pending_config_count,
            },
            "items": paged_items,
        }

    def get_workflow_detail(
        self,
        scope: TenantScope,
        workflow_id: str,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        timezone: str | None = None,
        extension_version: str | None = None,
        trusted_catalog: Any | None = None,
    ) -> dict[str, Any]:
        tr = self._resolve_range(date_from, date_to, timezone)
        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)
        meta = catalog_map.get(workflow_id)
        ev_time_sql, ev_time_params = _aliased_time_sql(tr, "occurred_at_us", "te")

        _all, counted, w_ops = self._fetch_runs_and_ops(scope, tr, workflow_id=workflow_id, extension_version=extension_version)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            if scope.restrict_departments:
                strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
                _, exp_depts = _expand_scope_dept_ids(cur, self.db, scope)
                ev_dept_sql, ev_dept_params = _dept_expr_clause(
                    exp_depts, _effective_event_dept_expr("te", "ea", strict_business_only=strict_biz)
                )
            else:
                ev_dept_sql, ev_dept_params = "", []
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM manual_efficiency_baselines "
                    "WHERE organization_id = ? AND workflow_id = ? ORDER BY effective_from DESC"
                ),
                (scope.organization_id, workflow_id),
            )
            baselines = [_row_to_dict(r) for r in cur.fetchall()]
            approved_bl = [b for b in baselines if b.get("review_status") == "approved"]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT fingerprint, error_code, error_category, component_id, occurrence_count, "
                    "last_seen_at, status FROM error_fingerprints "
                    "WHERE organization_id = ? AND workflow_id = ? ORDER BY occurrence_count DESC LIMIT 10"
                ),
                (scope.organization_id, workflow_id),
            )
            top_errors = [_row_to_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT te.error_fingerprint, te.installation_id, te.run_id FROM telemetry_events te "
                    "LEFT JOIN event_attributions ea ON ea.organization_id = te.organization_id AND ea.event_id = te.event_id "
                    "WHERE te.organization_id = ? AND te.workflow_id = ? AND te.error_fingerprint IS NOT NULL"
                    f"{ev_dept_sql}{ev_time_sql}"
                ),
                tuple([scope.organization_id, workflow_id, *ev_dept_params, *ev_time_params]),
            )
            fp_runs: dict[str, set[tuple[str, str]]] = defaultdict(set)
            for er in cur.fetchall():
                ed = _row_to_dict(er)
                fp = ed.get("error_fingerprint")
                rid = ed.get("run_id")
                if fp and rid:
                    fp_runs[str(fp)].add((str(ed.get("installation_id") or ""), str(rid)))
            for err in top_errors:
                err["affected_run_count"] = len(fp_runs.get(str(err.get("fingerprint") or ""), set()))

        run_count = len(counted)
        completed = sum(1 for r in counted if r.get("status") in {"success", "completed"})
        partial = sum(1 for r in counted if r.get("status") == "partial_success")
        failed = sum(1 for r in counted if r.get("status") == "failed")
        other = max(0, run_count - completed - partial - failed)
        durations = [float(r["duration_ms"]) for r in counted if r.get("duration_ms") is not None]
        _legacy_mode, active_users, active_terms = _group_identity_mode(counted)
        active_acct_set = {
            str(r["account_id"]) for r in counted if r.get("account_id") and str(r.get("account_state")) == "resolved"
        }
        acct_run_cnt = sum(1 for r in counted if r.get("account_id") and str(r.get("account_state")) == "resolved")
        user_run_cnt = sum(1 for r in counted if r.get("pseudonymous_user_id"))
        active_accounts = len(active_acct_set)
        id_mode = _compute_identity_mode(run_count, active_accounts, acct_run_cnt, active_users or 0, user_run_cnt)
        err_affected = sum(1 for r in counted if int(r.get("error_count") or 0) > 0)
        err_total = sum(int(r.get("error_count") or 0) for r in counted)
        has_meas = bool(meta and meta.get("metrics")) or bool(w_ops)
        bl_sec = 0.0
        matched_bl = False
        for op in w_ops:
            if str(op.get("effective_outcome") or "").lower() != "verified":
                continue
            op_time = str(op.get("first_occurred_at") or op.get("last_occurred_at") or "")
            wf_bl = [b for b in approved_bl if _baseline_applies(b, op_time, tr.timezone)]
            if wf_bl:
                matched_bl = True
                chosen = max(wf_bl, key=lambda b: str(b["effective_from"]))
                bl_sec += int(op.get("item_count") or 0) * float(chosen["baseline_seconds_per_unit"])
        wf_item = {
            "workflowId": workflow_id,
            "displayName": meta["display_name"] if meta else workflow_id,
            "categoryId": meta["category_id"] if meta else "uncategorized",
            "status": (
                "archived"
                if meta and meta.get("status") == "archived"
                else ("active_used" if run_count > 0 else ("registered_unused" if meta else "catalog_unknown"))
            ),
            "runCount": run_count,
            "activeTerminals": active_terms,
            "activeAccounts": active_accounts,
            "activeUsers": active_users,
            "groupIdentityMode": id_mode,
            "completedCount": completed,
            "partialCount": partial,
            "failedCount": failed,
            "otherCount": other,
            "completedRate": round(completed / run_count, 4) if run_count > 0 else None,
            "partialRate": round(partial / run_count, 4) if run_count > 0 else None,
            "failedRate": round(failed / run_count, 4) if run_count > 0 else None,
            "avgDurationMs": round(sum(durations) / len(durations), 1) if durations else None,
            "p50DurationMs": round(percentile(durations, 50), 1) if durations else None,
            "p95DurationMs": round(percentile(durations, 95), 1) if durations else None,
            "errorAffectedRuns": err_affected,
            "errorCount": err_total,
            "operationCount": len(w_ops),
            "volumeByUnit": summarize_volume_by_unit(w_ops),
            "hasMeasurementConfig": has_meas,
            "hasApprovedBaseline": bool(approved_bl),
            "baselineWorkloadHours": round(bl_sec / 3600.0, 2) if matched_bl else None,
            "estimatedSavedHours": None,
            "comparisonDelta": None,
            "sufficientSample": run_count >= MIN_SAMPLE_THRESHOLD,
        }

        status_dist: dict[str, int] = defaultdict(int)
        ver_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
        trend_buckets: dict[str, dict[str, Any]] = {}
        eff_g = _auto_granularity(tr)
        for r in counted:
            status_dist[str(r.get("status") or "unknown")] += 1
            ver_groups[str(r.get("extension_version") or "unknown")].append(r)
            us = r.get("started_at_us")
            if us is not None:
                bkey, blabel = _bucket_key(int(us), eff_g, tr.timezone)
                if bkey not in trend_buckets:
                    trend_buckets[bkey] = {
                        "bucket": bkey,
                        "label": blabel,
                        "totalRuns": 0,
                        "completedRuns": 0,
                        "partialRuns": 0,
                        "failedRuns": 0,
                        "otherRuns": 0,
                        "terminals": set(),
                        "accounts": set(),
                        "users": set(),
                        "automationDurationMs": 0,
                        "hasUser": False,
                    }
                tb = trend_buckets[bkey]
                tb["totalRuns"] += 1
                st = str(r.get("status") or "")
                if st in {"success", "completed"}:
                    tb["completedRuns"] += 1
                elif st == "partial_success":
                    tb["partialRuns"] += 1
                elif st == "failed":
                    tb["failedRuns"] += 1
                else:
                    tb["otherRuns"] += 1
                if r.get("installation_id"):
                    tb["terminals"].add(str(r["installation_id"]))
                if r.get("account_id") and str(r.get("account_state")) == "resolved":
                    tb["accounts"].add(str(r["account_id"]))
                if r.get("pseudonymous_user_id"):
                    tb["users"].add(str(r["pseudonymous_user_id"]))
                    tb["hasUser"] = True
                tb["automationDurationMs"] += int(r.get("duration_ms") or 0)
        now_key, _ = _bucket_key(int(datetime.now(UTC).timestamp() * 1_000_000), eff_g, tr.timezone)
        trend_series = [
            {
                "bucket": b["bucket"],
                "label": b["label"],
                "totalRuns": b["totalRuns"],
                "completedRuns": b["completedRuns"],
                "partialRuns": b["partialRuns"],
                "failedRuns": b["failedRuns"],
                "otherRuns": b["otherRuns"],
                "activeTerminals": len(b["terminals"]),
                "activeAccounts": len(b["accounts"]),
                "activeUsers": len(b["users"]) if b["hasUser"] else None,
                "automationDurationMs": b["automationDurationMs"],
                "estimatedSavedHours": None,
                "isComplete": b["bucket"] < now_key,
                "isFuture": b["bucket"] > now_key,
            }
            for _k, b in sorted(trend_buckets.items())
        ]

        recent_runs = sorted(counted, key=lambda r: str(r.get("started_at") or ""), reverse=True)[:15]
        ver_dist = [
            {
                "extensionVersion": ver,
                "runCount": len(vrows),
                "failedCount": sum(1 for r in vrows if r.get("status") == "failed"),
                "p95DurationMs": round(
                    percentile([float(r["duration_ms"]) for r in vrows if r.get("duration_ms") is not None], 95), 1
                )
                if any(r.get("duration_ms") is not None for r in vrows)
                else None,
            }
            for ver, vrows in sorted(ver_groups.items(), key=lambda kv: -len(kv[1]))
        ]
        meta_metrics = catalog_map.get(workflow_id, {}).get("metrics", [])
        network_apis = self.get_network_apis(
            scope,
            date_from=date_from,
            date_to=date_to,
            timezone=timezone,
            workflow_id=workflow_id,
            extension_version=extension_version,
            include_unscoped=False,
            include_bridge_rpc=False,
            limit=30,
        )["items"]
        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "generatedAt": utc_now_iso(),
            "workflow": wf_item,
            "metricDefinitions": meta_metrics,
            "statusDistribution": [{"status": k, "count": v} for k, v in sorted(status_dist.items(), key=lambda kv: -kv[1])],
            "trend": trend_series,
            "versionDistribution": ver_dist,
            "baselines": baselines,
            "topErrors": top_errors,
            "networkApis": network_apis,
            "recentRuns": [
                {
                    "installation_id": str(r.get("installation_id") or ""),
                    "run_id": str(r.get("run_id") or ""),
                    "status": str(r.get("status") or ""),
                    "started_at": str(r.get("started_at") or ""),
                    "duration_ms": r.get("duration_ms"),
                    "extension_version": r.get("extension_version"),
                    "error_count": int(r.get("error_count") or 0),
                    "completeness_status": r.get("completeness_status"),
                }
                for r in recent_runs
            ],
        }

    def get_network_apis(
        self,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        timezone: str | None = None,
        workflow_id: str | None = None,
        extension_version: str | None = None,
        api_host: str | None = None,
        transport: str | None = None,
        status_class: str | None = None,
        search: str | None = None,
        only_errors: bool = False,
        include_unscoped: bool = True,
        include_bridge_rpc: bool = False,
        sort_by: str = "errors",
        limit: int = 100,
        offset: int = 0,
    ) -> dict[str, Any]:
        """Dynamically auto-discover and aggregate all observed network APIs across workflows (zero hardcoding)."""
        import json as _json

        from app.core.database import extract_network_columns

        tr = self._resolve_range(date_from, date_to, timezone)
        safe_limit = max(1, min(int(limit), 500))
        safe_offset = max(0, int(offset))
        ph = ", ".join(["?"] * len(NETWORK_TERMINAL_EVENT_TYPES))
        time_sql, time_params = _aliased_time_sql(tr, "occurred_at_us", "te")

        with self.db.transaction() as conn:
            cur = conn.cursor()
            if scope.restrict_departments:
                strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
                _, exp_depts = _expand_scope_dept_ids(cur, self.db, scope)
                dept_sql, dept_params = _dept_expr_clause(
                    exp_depts, _effective_event_dept_expr("te", "ea", strict_business_only=strict_biz)
                )
            else:
                dept_sql, dept_params = "", []

            extra_sql = ""
            extra_params: list[Any] = []
            if workflow_id:
                if workflow_id == "__unscoped__":
                    extra_sql += " AND (te.workflow_id IS NULL OR TRIM(te.workflow_id) = '')"
                else:
                    extra_sql += " AND te.workflow_id = ?"
                    extra_params.append(workflow_id)
            elif not include_unscoped:
                extra_sql += " AND te.workflow_id IS NOT NULL AND TRIM(te.workflow_id) != ''"
            if extension_version and extension_version.strip():
                extra_sql += " AND te.extension_version = ?"
                extra_params.append(extension_version.strip())

            max_scan_rows = 20000
            ea_join = (
                "LEFT JOIN event_attributions ea ON ea.organization_id = te.organization_id AND ea.event_id = te.event_id "
                if scope.restrict_departments
                else ""
            )
            slow_threshold_ms = 3000
            cur.execute(
                self.db.adapt_sql(
                    "SELECT policy_json FROM telemetry_policy_versions "
                    "WHERE organization_id = ? AND policy_id = 'enterprise-default' AND status = 'published' "
                    "ORDER BY revision DESC LIMIT 1"
                ),
                (scope.organization_id,),
            )
            pol_row = cur.fetchone()
            if pol_row is not None:
                try:
                    pol_raw = pol_row["policy_json"] if hasattr(pol_row, "keys") else pol_row[0]
                    pol_obj = _json.loads(str(pol_raw)) if pol_raw else {}
                    raw_slow = (pol_obj.get("collection") or {}).get("networkRequests", {}).get("slowThresholdMs")
                    if isinstance(raw_slow, (int, float)) and not isinstance(raw_slow, bool):
                        slow_threshold_ms = max(100, min(300000, int(raw_slow)))
                except Exception:
                    slow_threshold_ms = 3000
            cur.execute(
                self.db.adapt_sql(
                    "SELECT te.event_id, te.event_type, te.severity, te.occurred_at, te.installation_id, "
                    "te.workflow_id, te.run_id, te.outcome_status, te.duration_ms, te.error_code, te.error_category, "
                    "te.api_host, te.api_path, te.api_action, te.http_method, te.http_status, te.transport, "
                    "te.attributes_json "
                    "FROM telemetry_events te "
                    f"{ea_join}"
                    f"WHERE te.organization_id = ? AND te.event_type IN ({ph}){dept_sql}{extra_sql}{time_sql} "
                    f"ORDER BY te.occurred_at_us DESC LIMIT {max_scan_rows + 1}"
                ),
                tuple([scope.organization_id, *NETWORK_TERMINAL_EVENT_TYPES, *dept_params, *extra_params, *time_params]),
            )
            fetched_rows = [_row_to_dict(r) for r in cur.fetchall()]
            truncated = len(fetched_rows) > max_scan_rows
            raw_rows = fetched_rows[:max_scan_rows]

            extra_wf_facets: list[dict[str, Any]] | None = None
            if workflow_id:
                wf_extra_sql = ""
                wf_extra_params: list[Any] = []
                if not include_unscoped:
                    wf_extra_sql += " AND te.workflow_id IS NOT NULL AND TRIM(te.workflow_id) != ''"
                if not include_bridge_rpc:
                    wf_extra_sql += " AND COALESCE(te.transport, '') != 'extension-bridge'"
                if extension_version and extension_version.strip():
                    wf_extra_sql += " AND te.extension_version = ?"
                    wf_extra_params.append(extension_version.strip())
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT COALESCE(NULLIF(TRIM(te.workflow_id), ''), '__unscoped__') AS wf_key, "
                        "COUNT(*) AS cnt, "
                        "SUM(CASE WHEN te.event_type LIKE '%.failed' OR te.event_type LIKE '%.timeout' "
                        "OR te.event_type LIKE '%.interrupted' OR te.outcome_status = 'failed' "
                        "OR (te.http_status IS NOT NULL AND te.http_status >= 400) THEN 1 ELSE 0 END) AS err_cnt "
                        "FROM telemetry_events te "
                        f"{ea_join}"
                        f"WHERE te.organization_id = ? AND te.event_type IN ({ph}){dept_sql}{wf_extra_sql}{time_sql} "
                        "GROUP BY wf_key"
                    ),
                    tuple(
                        [
                            scope.organization_id,
                            *NETWORK_TERMINAL_EVENT_TYPES,
                            *dept_params,
                            *wf_extra_params,
                            *time_params,
                        ]
                    ),
                )
                extra_wf_facets = [
                    {
                        "workflowId": str(_row_to_dict(rw).get("wf_key") or "__unscoped__"),
                        "count": int(_row_to_dict(rw).get("cnt") or 0),
                        "errorCount": int(_row_to_dict(rw).get("err_cnt") or 0),
                    }
                    for rw in cur.fetchall()
                ]

        norm_host_filter = api_host.strip().lower() if api_host and api_host.strip() else None
        norm_transport_filter = transport.strip().lower() if transport and transport.strip() else None
        norm_status_class = status_class.strip().lower() if status_class and status_class.strip() else None
        norm_search = search.strip().lower() if search and search.strip() else None

        host_facets: dict[str, dict[str, Any]] = {}
        transport_facets: dict[str, int] = defaultdict(int)
        workflow_facets: dict[str, dict[str, Any]] = {}

        groups: dict[tuple[str, str, str, str, str], dict[str, Any]] = {}
        total_requests = 0
        total_success = 0
        total_failed = 0
        total_timeout = 0
        total_slow = 0
        all_durations: list[float] = []
        unique_hosts: set[str] = set()
        unique_workflows: set[str] = set()
        data_as_of: str | None = None

        for r in raw_rows:
            ev_type = str(r.get("event_type") or "")
            attrs: dict[str, Any] = {}
            raw_attrs = r.get("attributes_json")
            if raw_attrs:
                try:
                    parsed = _json.loads(str(raw_attrs)) if isinstance(raw_attrs, str) else raw_attrs
                    if isinstance(parsed, dict):
                        attrs = parsed
                except Exception:
                    attrs = {}

            host_val = r.get("api_host")
            path_val = r.get("api_path")
            action_val = r.get("api_action")
            method_val = r.get("http_method")
            status_val = r.get("http_status")
            transport_val = r.get("transport")
            if host_val is None and path_val is None and transport_val is None:
                host_val, path_val, action_val, method_val, status_val, transport_val = extract_network_columns(ev_type, attrs)

            eff_transport = str(transport_val or "unknown").strip()
            if not include_bridge_rpc and eff_transport == "extension-bridge":
                continue

            eff_host = str(host_val or "unknown").strip().lower()
            eff_path = str(path_val or "/").strip()
            eff_action = str(action_val or "").strip()
            eff_method = str(method_val or ("GET" if eff_transport == "chrome-download" else "POST")).upper()
            eff_status: int | None = (
                int(status_val) if isinstance(status_val, (int, float)) and not isinstance(status_val, bool) else None
            )
            eff_req_kind = str(attrs.get("requestKind") or "").strip() or None

            wf_raw = str(r.get("workflow_id") or "").strip()
            wf_key = wf_raw if wf_raw else "__unscoped__"

            is_timeout = ev_type.endswith(".timeout") or str(r.get("error_category") or "") == "TIMEOUT"
            is_failed = (
                is_timeout
                or ev_type.endswith(".failed")
                or ev_type.endswith(".interrupted")
                or str(r.get("outcome_status") or "") == "failed"
                or (eff_status is not None and eff_status >= 400)
            )

            # Populate dynamic facets before applying host/transport/status/search filters
            hf = host_facets.setdefault(eff_host, {"host": eff_host, "count": 0, "errorCount": 0})
            hf["count"] += 1
            if is_failed:
                hf["errorCount"] += 1
            transport_facets[eff_transport] += 1
            wff = workflow_facets.setdefault(wf_key, {"workflowId": wf_key, "count": 0, "errorCount": 0})
            wff["count"] += 1
            if is_failed:
                wff["errorCount"] += 1

            # Apply filters
            if norm_host_filter and eff_host != norm_host_filter:
                continue
            if norm_transport_filter and eff_transport.lower() != norm_transport_filter:
                continue
            if norm_status_class:
                if norm_status_class == "2xx" and not (eff_status is not None and 200 <= eff_status < 300):
                    continue
                if norm_status_class == "3xx" and not (eff_status is not None and 300 <= eff_status < 400):
                    continue
                if norm_status_class == "4xx" and not (eff_status is not None and 400 <= eff_status < 500):
                    continue
                if norm_status_class == "5xx" and not (eff_status is not None and 500 <= eff_status < 600):
                    continue
                if norm_status_class == "timeout" and not is_timeout:
                    continue
                if norm_status_class == "error" and not is_failed:
                    continue
            if only_errors and not is_failed:
                continue
            if norm_search:
                hay = f"{eff_host} {eff_method} {eff_path} {eff_action} {wf_key} {eff_transport}".lower()
                if norm_search not in hay:
                    continue

            occ_at = str(r.get("occurred_at") or "")
            if occ_at and (data_as_of is None or occ_at > data_as_of):
                data_as_of = occ_at
            dur_raw = r.get("duration_ms")
            dur_val: float | None = float(dur_raw) if dur_raw is not None else None
            if dur_val is not None:
                all_durations.append(dur_val)
                if dur_val >= slow_threshold_ms:
                    total_slow += 1

            total_requests += 1
            if is_timeout:
                total_timeout += 1
            if is_failed:
                total_failed += 1
            else:
                total_success += 1
            unique_hosts.add(eff_host)
            unique_workflows.add(wf_key)

            gkey = (eff_host, eff_method, eff_path, eff_action, eff_transport)
            g = groups.get(gkey)
            if g is None:
                g = {
                    "endpointKey": f"{eff_host}|{eff_method}|{eff_path}|{eff_action}|{eff_transport}",
                    "apiHost": eff_host,
                    "httpMethod": eff_method,
                    "apiPath": eff_path,
                    "apiAction": eff_action or None,
                    "transport": eff_transport,
                    "requestKind": eff_req_kind,
                    "totalCount": 0,
                    "successCount": 0,
                    "failedCount": 0,
                    "timeoutCount": 0,
                    "durations": [],
                    "statusCodes": defaultdict(int),
                    "workflows": {},
                    "lastSeenAt": occ_at,
                    "lastErrorCode": None,
                    "lastErrorCategory": None,
                    "sampleRun": None,
                    "sampleErrorRun": None,
                }
                groups[gkey] = g

            g["totalCount"] += 1
            if is_timeout:
                g["timeoutCount"] += 1
            if is_failed:
                g["failedCount"] += 1
                if g["lastErrorCode"] is None and r.get("error_code"):
                    g["lastErrorCode"] = str(r["error_code"])
                    g["lastErrorCategory"] = str(r["error_category"]) if r.get("error_category") else None
            else:
                g["successCount"] += 1

            if occ_at > g["lastSeenAt"]:
                g["lastSeenAt"] = occ_at
            if dur_val is not None:
                g["durations"].append(dur_val)
            sc_key = str(eff_status) if eff_status is not None else ("timeout" if is_timeout else ("err" if is_failed else "ok"))
            g["statusCodes"][sc_key] += 1

            wg = g["workflows"].setdefault(wf_key, {"workflowId": wf_key, "count": 0, "errorCount": 0})
            wg["count"] += 1
            if is_failed:
                wg["errorCount"] += 1

            run_id = str(r.get("run_id") or "").strip()
            inst_id = str(r.get("installation_id") or "").strip()
            if run_id and inst_id:
                sample_obj = {
                    "installationId": inst_id,
                    "runId": run_id,
                    "workflowId": wf_raw or None,
                    "occurredAt": occ_at,
                }
                if g["sampleRun"] is None:
                    g["sampleRun"] = sample_obj
                if is_failed and g["sampleErrorRun"] is None:
                    g["sampleErrorRun"] = sample_obj

        items: list[dict[str, Any]] = []
        for g in groups.values():
            durs: list[float] = g["durations"]
            wf_list = sorted(g["workflows"].values(), key=lambda x: (-x["count"], x["workflowId"]))
            total_c = int(g["totalCount"])
            succ_c = int(g["successCount"])
            fail_c = int(g["failedCount"])
            items.append(
                {
                    "endpointKey": g["endpointKey"],
                    "apiHost": g["apiHost"],
                    "httpMethod": g["httpMethod"],
                    "apiPath": g["apiPath"],
                    "apiAction": g["apiAction"],
                    "transport": g["transport"],
                    "requestKind": g["requestKind"],
                    "workflows": wf_list,
                    "primaryWorkflowId": wf_list[0]["workflowId"] if wf_list else "__unscoped__",
                    "totalCount": total_c,
                    "successCount": succ_c,
                    "failedCount": fail_c,
                    "timeoutCount": int(g["timeoutCount"]),
                    "successRate": round(succ_c / total_c, 4) if total_c > 0 else None,
                    "errorRate": round(fail_c / total_c, 4) if total_c > 0 else None,
                    "avgDurationMs": round(sum(durs) / len(durs), 1) if durs else None,
                    "p50DurationMs": round(percentile(durs, 50), 1) if durs else None,
                    "p95DurationMs": round(percentile(durs, 95), 1) if durs else None,
                    "maxDurationMs": round(max(durs), 1) if durs else None,
                    "statusCodes": dict(g["statusCodes"]),
                    "lastSeenAt": g["lastSeenAt"] or None,
                    "lastErrorCode": g["lastErrorCode"],
                    "lastErrorCategory": g["lastErrorCategory"],
                    "sampleRun": g["sampleErrorRun"] or g["sampleRun"],
                }
            )

        sort_key = (sort_by or "errors").strip().lower()
        if sort_key == "count":
            items.sort(key=lambda x: (-x["totalCount"], -x["failedCount"], x["apiHost"], x["apiPath"]))
        elif sort_key == "errorrate":
            items.sort(key=lambda x: (-(x["errorRate"] or 0.0), -x["failedCount"], -x["totalCount"]))
        elif sort_key == "p95":
            items.sort(key=lambda x: (-(x["p95DurationMs"] or -1.0), -x["totalCount"]))
        elif sort_key == "lastseen":
            items.sort(key=lambda x: x["lastSeenAt"] or "", reverse=True)
        else:
            items.sort(key=lambda x: (-x["failedCount"], -x["totalCount"], x["apiHost"], x["apiPath"]))

        total_endpoints = len(items)
        paged = items[safe_offset : safe_offset + safe_limit]

        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "generatedAt": utc_now_iso(),
            "dataAsOf": data_as_of,
            "effectiveFilter": {
                "from": date_from,
                "to": date_to,
                "workflowId": workflow_id,
                "extensionVersion": extension_version,
                "apiHost": norm_host_filter,
                "transport": norm_transport_filter,
                "statusClass": norm_status_class,
                "search": norm_search,
                "onlyErrors": bool(only_errors),
                "includeUnscoped": bool(include_unscoped),
                "includeBridgeRpc": bool(include_bridge_rpc),
            },
            "truncated": truncated,
            "sampledRowCount": len(raw_rows),
            "maxScanRows": max_scan_rows,
            "summary": {
                "totalRequests": total_requests,
                "successCount": total_success,
                "failedCount": total_failed,
                "timeoutCount": total_timeout,
                "successRate": round(total_success / total_requests, 4) if total_requests > 0 else None,
                "errorRate": round(total_failed / total_requests, 4) if total_requests > 0 else None,
                "uniqueHosts": len(unique_hosts),
                "uniqueEndpoints": total_endpoints,
                "uniqueWorkflows": len(unique_workflows),
                "p50DurationMs": round(percentile(all_durations, 50), 1) if all_durations else None,
                "p95DurationMs": round(percentile(all_durations, 95), 1) if all_durations else None,
                "slowCount": total_slow,
                "slowThresholdMs": slow_threshold_ms,
            },
            "facets": {
                "hosts": sorted(host_facets.values(), key=lambda x: (-x["count"], x["host"]))[:100],
                "transports": [
                    {"transport": k, "count": v} for k, v in sorted(transport_facets.items(), key=lambda kv: (-kv[1], kv[0]))
                ],
                "workflows": sorted(
                    extra_wf_facets if extra_wf_facets is not None else workflow_facets.values(),
                    key=lambda x: (-x["count"], x["workflowId"]),
                )[:100],
            },
            "total": total_endpoints,
            "limit": safe_limit,
            "offset": safe_offset,
            "items": paged,
        }

    def get_department_analytics(
        self,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        timezone: str | None = None,
        workflow_id: str | None = None,
        extension_version: str | None = None,
        trusted_catalog: Any | None = None,
    ) -> dict[str, Any]:
        tr = self._resolve_range(date_from, date_to, timezone)
        dept_sql, dept_params = _dept_clause(scope)
        run_where, run_params = self._build_run_filter_sql(
            scope,
            tr,
            workflow_id=workflow_id,
            extension_version=extension_version,
        )
        op_time_sql, op_time_params = _aliased_time_sql(tr, "last_occurred_at_us", "o")
        op_extra = " AND o.workflow_id = ?" if workflow_id else ""
        op_extra_params = [workflow_id] if workflow_id else []
        op_from = (
            "business_operation_states o "
            "LEFT JOIN workflow_runs_v2 r ON r.organization_id = o.organization_id "
            "AND r.installation_id = o.installation_id AND r.run_id = o.run_id"
        )
        with self.db.transaction() as conn:
            cur = conn.cursor()
            strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
            eff_run_dept = _effective_run_dept_expr(strict_business_only=strict_biz)
            op_dept_expr = (
                _effective_run_dept_expr("r", strict_business_only=True)
                if strict_biz
                else f"CASE WHEN r.run_id IS NOT NULL THEN {_effective_run_dept_expr('r')} ELSE NULLIF(TRIM(COALESCE(o.department_id, '')), '') END"
            )
            dept_map, exp_depts = _expand_scope_dept_ids(cur, self.db, scope)
            op_dept_sql, op_dept_params = _dept_expr_clause(exp_depts, op_dept_expr)
            if extension_version:
                r_where, r_params = self._build_run_base_filter_sql(
                    scope, tr, workflow_id=workflow_id, extension_version=extension_version, alias="r", expanded_depts=exp_depts
                )
                op_where = f"o.organization_id = ?{op_dept_sql}{op_extra}{op_time_sql} AND r.run_id IS NOT NULL AND {r_where}"
                op_params: list[Any] = [scope.organization_id, *op_dept_params, *op_extra_params, *op_time_params, *r_params]
            else:
                op_where = f"o.organization_id = ?{op_dept_sql}{op_extra}{op_time_sql}"
                op_params = [scope.organization_id, *op_dept_params, *op_extra_params, *op_time_params]

            offset_sec = _fixed_tz_offset_seconds(tr.timezone, tr)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT COALESCE(NULLIF(department_id, ''), 'unassigned') AS dept_id, COUNT(*) AS cnt "
                    f"FROM installations WHERE organization_id = ?{dept_sql} GROUP BY dept_id"
                ),
                tuple([scope.organization_id, *dept_params]),
            )
            inst_by_dept = {str(r["dept_id"]): int(r["cnt"] or 0) for r in (_row_to_dict(x) for x in cur.fetchall())}

            cur.execute(
                self.db.adapt_sql(
                    f"SELECT COALESCE({eff_run_dept}, 'unassigned') AS dept_id, "
                    "COUNT(*) AS run_count, "
                    "SUM(CASE WHEN LOWER(COALESCE(status,'')) IN ('success','completed') THEN 1 ELSE 0 END) AS completed_cnt, "
                    "SUM(CASE WHEN LOWER(COALESCE(status,'')) = 'partial_success' THEN 1 ELSE 0 END) AS partial_cnt, "
                    "SUM(CASE WHEN LOWER(COALESCE(status,'')) = 'failed' THEN 1 ELSE 0 END) AS failed_cnt, "
                    "COUNT(DISTINCT installation_id) AS active_terms, "
                    "COUNT(DISTINCT CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN account_id END) AS active_accounts, "
                    "SUM(CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN 1 ELSE 0 END) AS account_run_cnt, "
                    "COUNT(DISTINCT CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN pseudonymous_user_id END) AS active_users, "
                    "SUM(CASE WHEN pseudonymous_user_id IS NOT NULL AND pseudonymous_user_id != '' THEN 1 ELSE 0 END) AS user_run_cnt, "
                    "COUNT(DISTINCT workflow_id) AS wf_cnt, "
                    "SUM(CASE WHEN COALESCE(completeness_status,'') IN ('missing_terminal','missing_start') THEN 1 ELSE 0 END) AS incomplete_cnt "
                    f"FROM workflow_runs_v2 WHERE {run_where} GROUP BY dept_id"
                ),
                tuple(run_params),
            )
            dept_agg_map = {str(r["dept_id"]): r for r in (_row_to_dict(x) for x in cur.fetchall())}

            cur.execute(
                self.db.adapt_sql(
                    f"SELECT COALESCE({eff_run_dept}, 'unassigned') AS dept_id, workflow_id, "
                    "COUNT(*) AS run_count, "
                    "SUM(CASE WHEN LOWER(COALESCE(status,'')) IN ('success','completed') THEN 1 ELSE 0 END) AS ok_cnt "
                    f"FROM workflow_runs_v2 WHERE {run_where} GROUP BY dept_id, workflow_id"
                ),
                tuple(run_params),
            )
            matrix_rows = [_row_to_dict(r) for r in cur.fetchall()]

            if self.db.is_postgres:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT to_char(to_timestamp(started_at_us / 1000000.0) AT TIME ZONE ?, 'YYYY-MM-DD') AS bkey, "
                        f"COALESCE({eff_run_dept}, 'unassigned') AS dept_id, "
                        "COUNT(DISTINCT installation_id) AS active_terms "
                        f"FROM workflow_runs_v2 WHERE {run_where} GROUP BY bkey, dept_id ORDER BY bkey ASC"
                    ),
                    tuple([tr.timezone, *run_params]),
                )
                trend_rows = [_row_to_dict(r) for r in cur.fetchall()]
            elif offset_sec is not None and tr.from_us is not None and tr.from_us >= 0:
                cur.execute(
                    "SELECT ((started_at_us / 1000000) + ?) / 86400 AS bnum, "
                    f"COALESCE({eff_run_dept}, 'unassigned') AS dept_id, "
                    "COUNT(DISTINCT installation_id) AS active_terms "
                    f"FROM workflow_runs_v2 WHERE {run_where} GROUP BY bnum, dept_id ORDER BY bnum ASC",
                    tuple([offset_sec, *run_params]),
                )
                trend_rows = [
                    {
                        "bkey": (date(1970, 1, 1) + timedelta(days=int(d["bnum"]))).isoformat(),
                        "dept_id": d["dept_id"],
                        "active_terms": d["active_terms"],
                    }
                    for d in (_row_to_dict(r) for r in cur.fetchall())
                ]
            else:
                trend_rows = []

            cur.execute(
                self.db.adapt_sql(
                    f"SELECT COALESCE({op_dept_expr}, 'unassigned') AS dept_id, "
                    "o.workflow_id, o.metric_id, o.business_unit, o.measurement_version, "
                    "o.effective_outcome, o.certainty, "
                    "COUNT(*) AS op_cnt, SUM(COALESCE(o.item_count, 0)) AS item_sum, "
                    "SUM(COALESCE(o.failure_attempt_count, 0)) AS failure_sum "
                    f"FROM {op_from} WHERE {op_where} "
                    "GROUP BY dept_id, o.workflow_id, o.metric_id, o.business_unit, o.measurement_version, o.effective_outcome, o.certainty"
                ),
                tuple(op_params),
            )
            op_agg_rows = [_row_to_dict(r) for r in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    f"SELECT COALESCE({op_dept_expr}, 'unassigned') AS dept_id, o.workflow_id, "
                    "SUBSTR(COALESCE(NULLIF(o.first_occurred_at, ''), o.last_occurred_at), 1, 10) AS op_day, "
                    "SUM(COALESCE(o.item_count, 0)) AS item_sum "
                    f"FROM {op_from} WHERE {op_where} AND LOWER(COALESCE(o.effective_outcome,'')) = 'verified' "
                    "GROUP BY dept_id, o.workflow_id, op_day"
                ),
                tuple(op_params),
            )
            bl_agg_rows = [_row_to_dict(r) for r in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    "SELECT workflow_id, baseline_seconds_per_unit, effective_from, effective_until "
                    "FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
                ),
                (scope.organization_id,),
            )
            baselines = [_row_to_dict(r) for r in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    "SELECT COUNT(DISTINCT CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN account_id END) AS total_accts, "
                    "SUM(CASE WHEN account_id IS NOT NULL AND account_state = 'resolved' THEN 1 ELSE 0 END) AS acct_runs "
                    f"FROM workflow_runs_v2 WHERE {run_where}"
                ),
                tuple(run_params),
            )
            tot_acct_row = _row_to_dict(cur.fetchone())

        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)
        bl_by_wf: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for b in baselines:
            bl_by_wf[str(b["workflow_id"])].append(b)
        bl_sec_by_dept: dict[str, float] = defaultdict(float)
        for br in bl_agg_rows:
            did = str(br.get("dept_id") or "unassigned")
            wid = str(br.get("workflow_id") or "")
            op_day = str(br.get("op_day") or "")
            wf_bl = [b for b in bl_by_wf.get(wid, []) if _baseline_applies_date(b, op_day)]
            if wf_bl:
                chosen = max(wf_bl, key=lambda b: str(b["effective_from"]))
                bl_sec_by_dept[did] += int(br.get("item_sum") or 0) * float(chosen["baseline_seconds_per_unit"])

        ops_by_dept: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for op in op_agg_rows:
            ops_by_dept[str(op.get("dept_id") or "unassigned")].append(op)

        total_accts_all = int(tot_acct_row.get("total_accts") or 0)
        total_acct_runs_all = int(tot_acct_row.get("acct_runs") or 0)
        if total_acct_runs_all > 0:
            # Identity-enabled org: show business departments from runs, NOT empty registration buckets like OPS.
            all_depts = sorted(dept_agg_map.keys())
        else:
            all_depts = sorted(set(inst_by_dept.keys()) | set(dept_agg_map.keys()))

        items: list[dict[str, Any]] = []
        total_runs_all = 0
        total_user_runs_all = 0
        total_users_seen = 0
        for d_id in all_depts:
            agg = dept_agg_map.get(d_id)
            run_count = int(agg.get("run_count") or 0) if agg else 0
            completed = int(agg.get("completed_cnt") or 0) if agg else 0
            partial = int(agg.get("partial_cnt") or 0) if agg else 0
            failed = int(agg.get("failed_cnt") or 0) if agg else 0
            active_terms = int(agg.get("active_terms") or 0) if agg else 0
            active_accounts = int(agg.get("active_accounts") or 0) if agg else 0
            account_run_cnt = int(agg.get("account_run_cnt") or 0) if agg else 0
            active_users = int(agg.get("active_users") or 0) if agg else 0
            user_run_cnt = int(agg.get("user_run_cnt") or 0) if agg else 0
            total_runs_all += run_count
            total_user_runs_all += user_run_cnt
            total_users_seen += active_users
            id_mode = _compute_identity_mode(run_count, active_accounts, account_run_cnt, active_users, user_run_cnt)
            has_incomplete = int(agg.get("incomplete_cnt") or 0) > 0 if agg else False
            display_name = "未分配部门" if d_id == "unassigned" else str(dept_map.get(d_id, {}).get("name") or d_id)
            items.append(
                {
                    "departmentId": d_id,
                    "displayName": display_name,
                    "enrolledTerminals": inst_by_dept.get(d_id, 0),
                    "activeTerminals": active_terms,
                    "activeAccounts": active_accounts,
                    "activeUsers": active_users,
                    "groupIdentityMode": id_mode,
                    "workflowCount": int(agg.get("wf_cnt") or 0) if agg else 0,
                    "runCount": run_count,
                    "completedCount": completed,
                    "partialCount": partial,
                    "failedCount": failed,
                    "completedRate": round(completed / run_count, 4) if run_count > 0 else None,
                    "volumeByUnit": _compute_volume_by_unit_from_agg(ops_by_dept.get(d_id, [])),
                    "baselineWorkloadHours": round(bl_sec_by_dept[d_id] / 3600.0, 2) if d_id in bl_sec_by_dept else None,
                    "estimatedSavedHours": None,
                    "dataCompleteness": "none" if run_count == 0 else ("partial" if has_incomplete else "complete"),
                }
            )

        matrix = [
            {
                "departmentId": str(m["dept_id"]),
                "workflowId": str(m["workflow_id"]),
                "displayName": catalog_map.get(str(m["workflow_id"]), {}).get("display_name", str(m["workflow_id"])),
                "runCount": int(m.get("run_count") or 0),
                "completedRate": round(int(m.get("ok_cnt") or 0) / int(m["run_count"]), 4)
                if int(m.get("run_count") or 0) > 0
                else None,
            }
            for m in matrix_rows
        ]
        trend_map: dict[str, dict[str, int]] = defaultdict(dict)
        for tr_r in trend_rows:
            trend_map[str(tr_r["bkey"])][str(tr_r["dept_id"])] = int(tr_r["active_terms"] or 0)

        total_inst = sum(inst_by_dept.values())
        unassigned_inst = inst_by_dept.get("unassigned", 0)
        assigned_inst = max(0, total_inst - unassigned_inst)
        overall_id = _compute_identity_mode(
            total_runs_all, total_accts_all, total_acct_runs_all, total_users_seen, total_user_runs_all
        )

        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "generatedAt": utc_now_iso(),
            "summary": {
                "identifiedDepartments": sum(1 for d in all_depts if d != "unassigned"),
                "activeDepartments": sum(1 for i in items if i["runCount"] > 0),
                "activeAccounts": total_accts_all,
                "totalTerminals": total_inst,
                "assignedTerminals": assigned_inst,
                "unassignedTerminals": unassigned_inst,
                "assignedTerminalRatio": round(assigned_inst / total_inst, 4) if total_inst > 0 else None,
                "userIdentityCoverage": overall_id,
            },
            "items": items,
            "workflowMatrix": matrix,
            "terminalTrend": [{"bucket": b, "label": b[5:], "departments": dmap} for b, dmap in sorted(trend_map.items())],
        }

    def get_efficiency_analytics(
        self,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        timezone: str | None = None,
        workflow_id: str | None = None,
        trusted_catalog: Any | None = None,
    ) -> dict[str, Any]:
        tr = self._resolve_range(date_from, date_to, timezone)
        run_where, run_params = self._build_run_filter_sql(scope, tr, workflow_id=workflow_id)
        op_time_sql, op_time_params = _aliased_time_sql(tr, "last_occurred_at_us", "o")
        op_wf_sql = " AND o.workflow_id = ?" if workflow_id else ""
        op_wf_params = [workflow_id] if workflow_id else []
        op_from = (
            "business_operation_states o "
            "LEFT JOIN workflow_runs_v2 r ON r.organization_id = o.organization_id "
            "AND r.installation_id = o.installation_id AND r.run_id = o.run_id"
        )
        with self.db.transaction() as conn:
            cur = conn.cursor()
            if scope.restrict_departments:
                strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
                _, exp_depts = _expand_scope_dept_ids(cur, self.db, scope)
                op_dept_expr = (
                    _effective_run_dept_expr("r", strict_business_only=True)
                    if strict_biz
                    else f"CASE WHEN r.run_id IS NOT NULL THEN {_effective_run_dept_expr('r')} ELSE NULLIF(TRIM(COALESCE(o.department_id, '')), '') END"
                )
                op_dept_sql, op_dept_params = _dept_expr_clause(exp_depts, op_dept_expr)
            else:
                op_dept_sql, op_dept_params = "", []
            op_where = f"o.organization_id = ?{op_dept_sql}{op_wf_sql}{op_time_sql}"
            op_params: list[Any] = [scope.organization_id, *op_dept_params, *op_wf_params, *op_time_params]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT workflow_id, COUNT(*) AS run_cnt, SUM(COALESCE(duration_ms, 0)) AS wall_ms "
                    f"FROM workflow_runs_v2 WHERE {run_where} GROUP BY workflow_id"
                ),
                tuple(run_params),
            )
            wf_run_rows = [_row_to_dict(r) for r in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    "SELECT o.workflow_id, MAX(o.business_unit) AS business_unit, "
                    "SUBSTR(COALESCE(NULLIF(o.first_occurred_at, ''), o.last_occurred_at), 1, 10) AS op_day, "
                    "COUNT(*) AS op_cnt, SUM(COALESCE(o.item_count, 0)) AS item_sum "
                    f"FROM {op_from} WHERE {op_where} AND LOWER(COALESCE(o.effective_outcome,'')) = 'verified' "
                    "GROUP BY o.workflow_id, op_day"
                ),
                tuple(op_params),
            )
            op_day_rows = [_row_to_dict(r) for r in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    "SELECT workflow_id, baseline_seconds_per_unit, effective_from, effective_until "
                    "FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
                ),
                (scope.organization_id,),
            )
            baselines = [_row_to_dict(r) for r in cur.fetchall()]

        daily_trend_sql = self._query_trends_sql(scope, tr, "day", workflow_id=workflow_id)
        daily_auto = {
            str(s["bucket"]): float(s.get("automationDurationMs") or 0) / 3_600_000.0
            for s in daily_trend_sql
            if (s.get("totalRuns") or 0) > 0
        }
        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)

        wall_by_wf = {
            str(r["workflow_id"]): float(r.get("wall_ms") or 0) / 3_600_000.0 for r in wf_run_rows if r.get("workflow_id")
        }
        run_counts = {str(r["workflow_id"]): int(r.get("run_cnt") or 0) for r in wf_run_rows if r.get("workflow_id")}

        bl_by_wf: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for b in baselines:
            bl_by_wf[str(b["workflow_id"])].append(b)

        by_wf_sec: dict[str, float] = defaultdict(float)
        by_wf_cnt: dict[str, int] = defaultdict(int)
        by_wf_unit: dict[str, str] = {}
        by_wf_bsec: dict[str, float | None] = {}
        daily_bl: dict[str, float] = defaultdict(float)
        verified_ops = 0
        baselined_ops = 0
        total_bl_sec = 0.0
        matched_any = False

        for op in op_day_rows:
            wid = str(op.get("workflow_id") or "")
            op_day = str(op.get("op_day") or "")
            op_cnt = int(op.get("op_cnt") or 0)
            item_sum = int(op.get("item_sum") or 0)
            verified_ops += op_cnt
            by_wf_cnt[wid] += item_sum
            if op.get("business_unit"):
                by_wf_unit[wid] = str(op["business_unit"])
            wf_bl = [b for b in bl_by_wf.get(wid, []) if _baseline_applies_date(b, op_day)]
            if wf_bl:
                matched_any = True
                baselined_ops += op_cnt
                chosen = max(wf_bl, key=lambda b: str(b["effective_from"]))
                sec = float(chosen["baseline_seconds_per_unit"])
                by_wf_bsec[wid] = sec
                add_sec = item_sum * sec
                by_wf_sec[wid] += add_sec
                total_bl_sec += add_sec
                if op_day:
                    daily_bl[op_day] += add_sec / 3600.0
            else:
                by_wf_bsec.setdefault(wid, None)

        all_wfs = sorted(set(by_wf_cnt.keys()) | set(wall_by_wf.keys()))
        by_workflow = [
            {
                "workflowId": wid,
                "displayName": catalog_map.get(wid, {}).get("display_name", wid),
                "businessUnit": by_wf_unit.get(wid, "—"),
                "verifiedCount": by_wf_cnt.get(wid, 0),
                "baselineSecondsPerUnit": by_wf_bsec.get(wid),
                "baselineWorkloadHours": round(by_wf_sec[wid] / 3600.0, 2) if wid in by_wf_sec else None,
                "automationWallClockHours": round(wall_by_wf.get(wid, 0.0), 3),
                "netSavedHours": None,
                "hasApprovedBaseline": by_wf_bsec.get(wid) is not None,
            }
            for wid in all_wfs
        ]
        all_days = sorted(set(daily_bl.keys()) | set(daily_auto.keys()))
        bl_wfs = set(bl_by_wf.keys())
        missing = [
            {
                "workflowId": wid,
                "displayName": catalog_map.get(wid, {}).get("display_name", wid),
                "categoryId": catalog_map.get(wid, {}).get("category_id", "uncategorized"),
                "runCount": run_counts[wid],
            }
            for wid in sorted(run_counts.keys())
            if wid not in bl_wfs
        ]
        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "generatedAt": utc_now_iso(),
            "summary": {
                "baselineWorkloadHours": round(total_bl_sec / 3600.0, 2) if matched_any else None,
                "automationWallClockHours": round(sum(wall_by_wf.values()), 3),
                "humanInterventionHours": None,
                "estimatedNetLaborSavedHours": None,
                "netSavingsComputable": False,
                "netSavingsReason": "尚未采集人工介入耗时，且需确保自动化墙钟耗时与人工基线口径可比后方可核算净节省。",
                "baselineCoverageRate": round(baselined_ops / verified_ops, 4) if verified_ops > 0 else None,
                "verifiedOperationCount": verified_ops,
                "baselinedOperationCount": baselined_ops,
            },
            "byWorkflow": by_workflow,
            "dailyTrend": [
                {
                    "bucket": d,
                    "label": d[5:],
                    "baselineWorkloadHours": round(daily_bl[d], 2) if d in daily_bl else None,
                    "automationWallClockHours": round(daily_auto.get(d, 0.0), 3),
                }
                for d in all_days
            ],
            "missingBaselineWorkflows": missing,
        }

    def get_error_analytics(
        self,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        timezone: str | None = None,
        workflow_id: str | None = None,
        extension_version: str | None = None,
        trusted_catalog: Any | None = None,
    ) -> dict[str, Any]:
        tr = self._resolve_range(date_from, date_to, timezone)
        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)
        ev_time_sql, ev_time_params = _aliased_time_sql(tr, "occurred_at_us", "te")
        ev_extra = ""
        ev_extra_params: list[Any] = []
        if workflow_id:
            ev_extra += " AND te.workflow_id = ?"
            ev_extra_params.append(workflow_id)
        if extension_version:
            ev_extra += " AND te.extension_version = ?"
            ev_extra_params.append(extension_version)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            if scope.restrict_departments:
                strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
                _, exp_depts = _expand_scope_dept_ids(cur, self.db, scope)
                ev_dept_sql, ev_dept_params = _dept_expr_clause(
                    exp_depts, _effective_event_dept_expr("te", "ea", strict_business_only=strict_biz)
                )
            else:
                ev_dept_sql, ev_dept_params = "", []
            cur.execute(
                self.db.adapt_sql(
                    "SELECT te.event_id, te.installation_id, te.run_id, te.workflow_id, te.extension_version, "
                    "te.error_category, te.error_code, te.error_fingerprint, te.occurred_at_us "
                    "FROM telemetry_events te "
                    "LEFT JOIN event_attributions ea ON ea.organization_id = te.organization_id AND ea.event_id = te.event_id "
                    "WHERE te.organization_id = ? AND (te.error_code IS NOT NULL OR te.event_type LIKE ?)"
                    f"{ev_dept_sql}{ev_extra}{ev_time_sql}"
                ),
                tuple([scope.organization_id, "%.failed", *ev_dept_params, *ev_extra_params, *ev_time_params]),
            )
            err_events = [_row_to_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT fingerprint, workflow_id, primary_version, status, first_seen_at "
                    "FROM error_fingerprints WHERE organization_id = ?"
                ),
                (scope.organization_id,),
            )
            fps = [_row_to_dict(r) for r in cur.fetchall()]

        if workflow_id:
            fps = [f for f in fps if f.get("workflow_id") == workflow_id]
        if extension_version:
            fps = [f for f in fps if f.get("primary_version") == extension_version]

        observed_fps = {str(e["error_fingerprint"]) for e in err_events if e.get("error_fingerprint")}
        if scope.restrict_departments:
            fps = [f for f in fps if str(f.get("fingerprint") or "") in observed_fps]

        open_fps = [f for f in fps if f.get("status") == "open"]
        resolved_fps = [f for f in fps if f.get("status") == "resolved"]
        new_fps = 0
        for f in fps:
            fs = f.get("first_seen_at")
            if fs:
                try:
                    _d, _c, us = parse_rfc3339_utc(str(fs))
                    if tr.matches_us(us):
                        new_fps += 1
                except ValueError:
                    pass

        by_cat_ev: dict[str, int] = defaultdict(int)
        by_cat_fp: dict[str, set[str]] = defaultdict(set)
        by_wf_ev: dict[str, int] = defaultdict(int)
        by_wf_fp: dict[str, set[str]] = defaultdict(set)
        by_ver_ev: dict[str, int] = defaultdict(int)
        by_ver_fp: dict[str, set[str]] = defaultdict(set)
        trend_ev: dict[str, int] = defaultdict(int)
        trend_runs: dict[str, set[tuple[str, str]]] = defaultdict(set)
        all_runs_set: set[tuple[str, str]] = set()
        all_terms_set: set[str] = set()

        for e in err_events:
            cat = str(e.get("error_category") or "UNKNOWN")
            wid = str(e.get("workflow_id") or "global")
            ver = str(e.get("extension_version") or "unknown")
            fp_key = str(e.get("error_fingerprint") or f"{wid}|{cat}|{e.get('error_code') or 'UNKNOWN'}")
            inst_id = str(e.get("installation_id") or "")
            run_id = str(e.get("run_id") or "")

            by_cat_ev[cat] += 1
            by_cat_fp[cat].add(fp_key)
            by_wf_ev[wid] += 1
            by_wf_fp[wid].add(fp_key)
            by_ver_ev[ver] += 1
            by_ver_fp[ver].add(fp_key)
            if inst_id:
                all_terms_set.add(inst_id)
            if run_id:
                all_runs_set.add((inst_id, run_id))
            ev_us = e.get("occurred_at_us")
            if ev_us is not None:
                err_day = epoch_us_to_business_date(int(ev_us), tr.timezone)
                trend_ev[err_day] += 1
                if run_id:
                    trend_runs[err_day].add((inst_id, run_id))

        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "generatedAt": utc_now_iso(),
            "summary": {
                "openFingerprints": len(open_fps),
                "newFingerprints": new_fps,
                "totalErrorEvents": len(err_events),
                "affectedRuns": len(all_runs_set),
                "affectedTerminals": len(all_terms_set),
                "resolvedFingerprints": len(resolved_fps),
            },
            "trend": [
                {"bucket": b, "label": b[5:], "errorEvents": trend_ev[b], "affectedRuns": len(trend_runs[b])}
                for b in sorted(trend_ev.keys())
            ],
            "byCategory": [
                {"category": k, "count": cnt, "fingerprints": len(by_cat_fp[k])}
                for k, cnt in sorted(by_cat_ev.items(), key=lambda kv: -kv[1])
            ],
            "byWorkflow": [
                {
                    "workflowId": k,
                    "displayName": catalog_map.get(k, {}).get("display_name", k),
                    "count": cnt,
                    "fingerprints": len(by_wf_fp[k]),
                }
                for k, cnt in sorted(by_wf_ev.items(), key=lambda kv: -kv[1])
            ],
            "byVersion": [
                {"extensionVersion": k, "count": cnt, "fingerprints": len(by_ver_fp[k])}
                for k, cnt in sorted(by_ver_ev.items(), key=lambda kv: -kv[1])
            ],
        }

    def get_version_comparison(
        self,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        timezone: str | None = None,
        base_version: str | None = None,
        target_version: str | None = None,
        workflow_id: str | None = None,
        compatibility_target: str | None = None,
        trusted_catalog: Any | None = None,
    ) -> dict[str, Any]:
        tr = self._resolve_range(date_from, date_to, timezone)
        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)
        dept_sql, dept_params = _dept_clause(scope)
        ev_time_sql, ev_time_params = tr.sql_clause("occurred_at_us")
        ev_wf_sql = " AND workflow_id = ?" if workflow_id else ""
        ev_wf_params = [workflow_id] if workflow_id else []

        r_where, r_params = self._build_run_filter_sql(scope, tr, workflow_id=workflow_id, alias="r")

        if compatibility_target:
            join_clause = (
                "workflow_runs_v2 r LEFT JOIN installations i ON i.organization_id = r.organization_id "
                "AND i.installation_id = r.installation_id"
            )
            full_where = f"{r_where} AND i.compatibility_target = ?"
            full_params = [*r_params, compatibility_target]
        else:
            join_clause = "workflow_runs_v2 r"
            full_where = r_where
            full_params = list(r_params)

        pg_pct_ver = (
            ", PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.duration_ms IS NOT NULL) AS p50_dur"
            ", PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.duration_ms IS NOT NULL) AS p95_dur "
            if self.db.is_postgres
            else " "
        )
        pg_pct_wf_ver = (
            ", PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.duration_ms IS NOT NULL) AS p95_dur "
            if self.db.is_postgres
            else " "
        )

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT DISTINCT compatibility_target FROM installations WHERE organization_id = ?{dept_sql} "
                    "AND compatibility_target IS NOT NULL"
                ),
                tuple([scope.organization_id, *dept_params]),
            )
            available_targets = sorted(str(_row_to_dict(x)["compatibility_target"]) for x in cur.fetchall())

            cur.execute(
                self.db.adapt_sql(
                    "SELECT COALESCE(NULLIF(r.extension_version, ''), 'unknown') AS ver, "
                    "COUNT(*) AS n, "
                    "SUM(CASE WHEN LOWER(COALESCE(r.status,'')) IN ('success','completed') THEN 1 ELSE 0 END) AS completed_cnt, "
                    "SUM(CASE WHEN LOWER(COALESCE(r.status,'')) = 'partial_success' THEN 1 ELSE 0 END) AS partial_cnt, "
                    "SUM(CASE WHEN LOWER(COALESCE(r.status,'')) = 'failed' THEN 1 ELSE 0 END) AS failed_cnt, "
                    "SUM(CASE WHEN COALESCE(r.has_wal_pending, 0) = 1 THEN 1 ELSE 0 END) AS wal_pending, "
                    f"COUNT(DISTINCT r.installation_id) AS affected_terms{pg_pct_ver}"
                    f"FROM {join_clause} WHERE {full_where} GROUP BY ver"
                ),
                tuple(full_params),
            )
            ver_aggs = {str(r["ver"]): r for r in (_row_to_dict(x) for x in cur.fetchall())}

            cur.execute(
                self.db.adapt_sql(
                    "SELECT COALESCE(NULLIF(r.extension_version, ''), 'unknown') AS ver, "
                    "i.compatibility_target AS tgt "
                    "FROM workflow_runs_v2 r LEFT JOIN installations i "
                    "ON i.organization_id = r.organization_id AND i.installation_id = r.installation_id "
                    f"WHERE {full_where} AND i.compatibility_target IS NOT NULL "
                    "GROUP BY ver, tgt"
                ),
                tuple(full_params),
            )
            ver_targets_map: dict[str, set[str]] = defaultdict(set)
            for row in cur.fetchall():
                d = _row_to_dict(row)
                ver_targets_map[str(d["ver"])].add(str(d["tgt"]))

            cur.execute(
                self.db.adapt_sql(
                    "SELECT r.workflow_id, COALESCE(NULLIF(r.extension_version, ''), 'unknown') AS ver, "
                    "COUNT(*) AS n, "
                    f"SUM(CASE WHEN LOWER(COALESCE(r.status,'')) = 'failed' THEN 1 ELSE 0 END) AS failed_cnt{pg_pct_wf_ver}"
                    f"FROM {join_clause} WHERE {full_where} GROUP BY r.workflow_id, ver"
                ),
                tuple(full_params),
            )
            wf_ver_rows = [_row_to_dict(x) for x in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    "SELECT COALESCE(NULLIF(extension_version, ''), 'unknown') AS ver, "
                    "COUNT(DISTINCT COALESCE(NULLIF(error_fingerprint, ''), "
                    "COALESCE(workflow_id,'') || '|' || COALESCE(error_category,'') || '|' || COALESCE(error_code,''))) AS fp_cnt "
                    "FROM telemetry_events "
                    "WHERE organization_id = ? AND (error_code IS NOT NULL OR error_fingerprint IS NOT NULL)"
                    f"{dept_sql}{ev_wf_sql}{ev_time_sql} GROUP BY ver"
                ),
                tuple([scope.organization_id, *dept_params, *ev_wf_params, *ev_time_params]),
            )
            ev_fp_cnt_by_ver = {str(r["ver"]): int(r["fp_cnt"] or 0) for r in (_row_to_dict(x) for x in cur.fetchall())}

            # Per-version business volume aggregated directly in SQL via composite PK join (no 1:N fanout!)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT COALESCE(NULLIF(r.extension_version, ''), 'unknown') AS ver, "
                    "o.workflow_id, o.metric_id, o.business_unit, o.measurement_version, "
                    "o.effective_outcome, o.certainty, "
                    "COUNT(*) AS op_cnt, SUM(COALESCE(o.item_count, 0)) AS item_sum, "
                    "SUM(COALESCE(o.failure_attempt_count, 0)) AS failure_sum "
                    "FROM workflow_runs_v2 r "
                    "JOIN business_operation_states o ON o.organization_id = r.organization_id "
                    "AND o.installation_id = r.installation_id AND o.run_id = r.run_id "
                    f"{'LEFT JOIN installations i ON i.organization_id = r.organization_id AND i.installation_id = r.installation_id ' if compatibility_target else ''}"
                    f"WHERE {full_where} "
                    "GROUP BY ver, o.workflow_id, o.metric_id, o.business_unit, o.measurement_version, o.effective_outcome, o.certainty"
                ),
                tuple(full_params),
            )
            ops_by_ver: dict[str, list[dict[str, Any]]] = defaultdict(list)
            for row in cur.fetchall():
                d = _row_to_dict(row)
                ops_by_ver[str(d["ver"])].append(d)

        # Exact SQL percentiles per version and per (workflow_id, version)
        if self.db.is_postgres:
            ver_pcts = {
                (ver,): (float(agg["p50_dur"]), float(agg["p95_dur"]))
                for ver, agg in ver_aggs.items()
                if agg.get("p50_dur") is not None and agg.get("p95_dur") is not None
            }
            wf_ver_pcts = {
                (str(r["workflow_id"]), str(r["ver"])): (float(r["p95_dur"]), float(r["p95_dur"]))
                for r in wf_ver_rows
                if r.get("workflow_id") and r.get("p95_dur") is not None
            }
        else:
            pct_where = r_where
            pct_params = list(r_params)
            if compatibility_target:
                pct_where += " AND r.installation_id IN (SELECT installation_id FROM installations WHERE organization_id = ? AND compatibility_target = ?)"
                pct_params.extend([scope.organization_id, compatibility_target])
            pct_where_plain = pct_where.replace("r.", "")
            ver_pcts = self._query_group_percentiles_sql(
                pct_where_plain, pct_params, ["COALESCE(NULLIF(extension_version, ''), 'unknown')"]
            )
            wf_ver_pcts = self._query_group_percentiles_sql(
                pct_where_plain, pct_params, ["workflow_id", "COALESCE(NULLIF(extension_version, ''), 'unknown')"]
            )

        available_versions = sorted(ver_aggs.keys(), reverse=True)
        single_only = len(available_versions) <= 1
        eff_target = target_version if target_version in ver_aggs else (available_versions[0] if available_versions else None)
        eff_base = base_version if base_version in ver_aggs else (available_versions[1] if len(available_versions) >= 2 else None)

        caveats: list[str] = []
        if single_only:
            caveats.append("当前统计范围仅包含单个扩展版本，缺少对照版本，无法判断回归。")
        caveats.append("版本对比需同时考量工作流构成、终端分布、批量大小与时间范围差异，样本不足时不可断言回归。")

        versions_out: list[dict[str, Any]] = []
        for ver in available_versions:
            agg = ver_aggs[ver]
            n = int(agg.get("n") or 0)
            completed = int(agg.get("completed_cnt") or 0)
            partial = int(agg.get("partial_cnt") or 0)
            failed = int(agg.get("failed_cnt") or 0)
            wal_pending = int(agg.get("wal_pending") or 0)
            ppair = ver_pcts.get((ver,))
            versions_out.append(
                {
                    "extensionVersion": ver,
                    "compatibilityTargets": sorted(ver_targets_map.get(ver, set())),
                    "sampleSize": n,
                    "sufficientSample": n >= MIN_SAMPLE_THRESHOLD,
                    "completedRate": round(completed / n, 4) if n > 0 else None,
                    "partialRate": round(partial / n, 4) if n > 0 else None,
                    "failedRunRate": round(failed / n, 4) if n > 0 else None,
                    "p50DurationMs": round(ppair[0], 1) if ppair is not None else None,
                    "p95DurationMs": round(ppair[1], 1) if ppair is not None else None,
                    "errorFingerprintCount": ev_fp_cnt_by_ver.get(ver, 0),
                    "newErrorCount": 0,
                    "affectedTerminals": int(agg.get("affected_terms") or 0),
                    "walPendingCount": wal_pending,
                    "syncErrorRate": None,
                    "totalVolumeByUnit": _compute_volume_by_unit_from_agg(ops_by_ver.get(ver, [])),
                }
            )

        wf_ver_map: dict[tuple[str, str], dict[str, Any]] = {
            (str(r["workflow_id"]), str(r["ver"])): r for r in wf_ver_rows if r.get("workflow_id")
        }
        wf_ids = sorted({str(r["workflow_id"]) for r in wf_ver_rows if r.get("workflow_id")})
        matrix: list[dict[str, Any]] = []
        for wid in wf_ids:
            b_agg = wf_ver_map.get((wid, eff_base or ""))
            t_agg = wf_ver_map.get((wid, eff_target or ""))
            b_n = int(b_agg.get("n") or 0) if b_agg else 0
            t_n = int(t_agg.get("n") or 0) if t_agg else 0
            b_fr = round(int(b_agg.get("failed_cnt") or 0) / b_n, 4) if b_agg and b_n > 0 else None
            t_fr = round(int(t_agg.get("failed_cnt") or 0) / t_n, 4) if t_agg and t_n > 0 else None
            b_pp = wf_ver_pcts.get((wid, eff_base or ""))
            t_pp = wf_ver_pcts.get((wid, eff_target or ""))
            if single_only or not eff_base:
                st = "single_version"
            elif b_n < MIN_SAMPLE_THRESHOLD or t_n < MIN_SAMPLE_THRESHOLD:
                st = "insufficient_sample"
            elif t_fr is not None and b_fr is not None and t_fr - b_fr >= 0.05:
                st = "regressed"
            elif t_fr is not None and b_fr is not None and b_fr - t_fr >= 0.05:
                st = "improved"
            else:
                st = "stable"
            matrix.append(
                {
                    "workflowId": wid,
                    "displayName": catalog_map.get(wid, {}).get("display_name", wid),
                    "baseSampleSize": b_n,
                    "targetSampleSize": t_n,
                    "baseFailedRate": b_fr,
                    "targetFailedRate": t_fr,
                    "baseP95Ms": round(b_pp[1], 1) if b_pp is not None else None,
                    "targetP95Ms": round(t_pp[1], 1) if t_pp is not None else None,
                    "status": st,
                }
            )

        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "generatedAt": utc_now_iso(),
            "availableVersions": available_versions,
            "availableTargets": available_targets,
            "singleVersionOnly": single_only,
            "baseVersion": eff_base,
            "targetVersion": eff_target,
            "caveats": caveats,
            "versions": versions_out,
            "workflowMatrix": matrix,
        }

    def update_baseline_lifecycle(
        self,
        organization_id: str,
        baseline_id: str,
        updates: dict[str, Any],
        actor_id: str,
    ) -> dict[str, Any] | None:
        allowed_statuses = {"draft", "pending_review", "approved", "rejected", "deprecated"}
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM manual_efficiency_baselines WHERE organization_id = ? AND baseline_id = ?"),
                (organization_id, baseline_id),
            )
            row = cur.fetchone()
            if row is None:
                return None
            existing = _row_to_dict(row)
            cur_status = str(existing.get("review_status") or "draft")
            new_status = updates.get("reviewStatus")
            if new_status is not None:
                if new_status not in allowed_statuses:
                    raise ValueError(f"Invalid baseline status: {new_status}")
                if cur_status == "approved" and new_status not in {"approved", "deprecated"}:
                    raise ValueError("已审批基线不可直接回退为草稿，请新建版本或标记停用")

            # Prevent silent overwrite of approved baseline numeric value
            if cur_status == "approved" and "baselineSecondsPerUnit" in updates:
                new_sec = float(updates["baselineSecondsPerUnit"])
                if new_sec != float(existing["baseline_seconds_per_unit"]):
                    raise ValueError("已审批基线不可静默修改数值，请新建草稿版本并关联上一版本")

            set_parts = ["updated_at = ?", "updated_by = ?"]
            params: list[Any] = [utc_now_iso(), actor_id]
            field_map = {
                "reviewStatus": "review_status",
                "notes": "notes",
                "effectiveUntil": "effective_until",
                "baselineSecondsPerUnit": "baseline_seconds_per_unit",
                "sampleSize": "sample_size",
                "sourceDescription": "source_description",
            }
            for api_key, col in field_map.items():
                if api_key in updates and updates[api_key] is not None:
                    set_parts.append(f"{col} = ?")
                    params.append(updates[api_key])
            params.extend([organization_id, baseline_id])
            cur.execute(
                self.db.adapt_sql(
                    f"UPDATE manual_efficiency_baselines SET {', '.join(set_parts)} WHERE organization_id = ? AND baseline_id = ?"
                ),
                tuple(params),
            )
            cur.execute(
                self.db.adapt_sql("SELECT * FROM manual_efficiency_baselines WHERE organization_id = ? AND baseline_id = ?"),
                (organization_id, baseline_id),
            )
            return _row_to_dict(cur.fetchone())

    def get_installation_detail(
        self,
        scope: TenantScope,
        installation_id: str,
    ) -> dict[str, Any] | None:
        dept_sql, dept_params = _dept_clause(scope)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(f"SELECT * FROM installations WHERE organization_id = ? AND installation_id = ?{dept_sql}"),
                tuple([scope.organization_id, installation_id, *dept_params]),
            )
            row = cur.fetchone()
            if row is None:
                return None
            inst = _row_to_dict(row)
            inst.pop("credential_hash", None)
            inst["healthStatus"] = classify_installation_status(inst.get("last_received_at"), inst.get("last_sync_error"))

            cur.execute(
                self.db.adapt_sql(
                    "SELECT batch_id, event_count, accepted_count, duplicate_count, rejected_count, "
                    "received_at, sync_trigger, root_trigger, policy_revision, queue_remaining, "
                    "sync_session_id, cohort_high_water_seq FROM telemetry_batches "
                    "WHERE organization_id = ? AND installation_id = ? ORDER BY received_at DESC LIMIT 20"
                ),
                (scope.organization_id, installation_id),
            )
            batches = [_row_to_dict(r) for r in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    "SELECT sync_session_id, policy_id, policy_revision, trigger, root_trigger, "
                    "parent_sync_session_id, retry_of_session_id, window_date, window_start, window_end, "
                    "window_timezone, cohort_high_water_seq, cohort_target_count, cohort_acked_count, "
                    "cohort_pending_count, cohort_quarantined_count, pending_count, in_flight_count, "
                    "quarantined_count, dead_letter_count, locally_acknowledged_count, queue_snapshot_stage, "
                    "queue_snapshot_at, queue_state, result, error_code, received_at "
                    "FROM telemetry_sync_sessions "
                    "WHERE organization_id = ? AND installation_id = ? ORDER BY received_at_us DESC LIMIT 15"
                ),
                (scope.organization_id, installation_id),
            )
            sync_sessions = [_row_to_dict(r) for r in cur.fetchall()]

            cur.execute(
                self.db.adapt_sql(
                    "SELECT run_id, workflow_id, status, started_at, started_at_us, duration_ms, error_count "
                    "FROM workflow_runs_v2 WHERE organization_id = ? AND installation_id = ? "
                    "ORDER BY started_at_us DESC LIMIT 20"
                ),
                (scope.organization_id, installation_id),
            )
            recent_runs = [_row_to_dict(r) for r in cur.fetchall()]

        rollout = self.p10.list_policy_rollout(scope.organization_id)
        p_state = next((r for r in rollout if r.get("installation_id") == installation_id), None)

        trend_buckets: dict[str, dict[str, int]] = defaultdict(lambda: {"runCount": 0, "failedCount": 0})
        for r in recent_runs:
            us = r.get("started_at_us")
            if us is not None:
                b = epoch_us_to_business_date(int(us), self.report_timezone)
                trend_buckets[b]["runCount"] += 1
                if r.get("status") == "failed":
                    trend_buckets[b]["failedCount"] += 1

        return {
            "installation": inst,
            "queueEvidenceNote": "严格区分发送前队列快照（telemetry_batches.queue_remaining）与 ACK 提交后同步会话回执（telemetry_sync_sessions.queue_state）；未收到 post-ACK 回执时显示为未知。",
            "policyState": {
                "appliedRevision": p_state.get("applied_revision") if p_state else None,
                "targetRevision": p_state.get("target_revision") if p_state else None,
                "state": str(p_state.get("state") or "unknown") if p_state else "unknown",
                "lastCheckedAt": p_state.get("last_checked_at") if p_state else None,
                "lastAppliedAt": p_state.get("last_applied_at") if p_state else None,
                "lastError": p_state.get("last_error") if p_state else None,
            },
            "recentBatches": batches,
            "recentSyncSessions": sync_sessions,
            "executionTrend": [{"bucket": b, "label": b[5:], **v} for b, v in sorted(trend_buckets.items())],
            "recentRuns": [
                {
                    "run_id": str(r.get("run_id") or ""),
                    "workflow_id": str(r.get("workflow_id") or ""),
                    "status": str(r.get("status") or ""),
                    "started_at": str(r.get("started_at") or ""),
                    "duration_ms": r.get("duration_ms"),
                    "error_count": int(r.get("error_count") or 0),
                }
                for r in recent_runs
            ],
        }

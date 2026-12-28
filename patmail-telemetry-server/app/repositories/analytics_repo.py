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
from app.repositories.telemetry_repo import _baseline_applies, _dept_clause, _row_to_dict
from app.security.auth import TenantScope

METRIC_DEFINITIONS_VERSION = "2026.12.phase12-1"
MIN_SAMPLE_THRESHOLD = 10
MAX_RANGE_DAYS = 366

VALID_COMPARISONS = frozenset({"none", "previous_period", "previous_month", "same_days_last_month"})
VALID_GRANULARITIES = frozenset({"auto", "hour", "day", "week", "month"})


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


def _counted_run_sql_predicate() -> str:
    """SQL equivalent of RunEligibilityPolicy.is_counted_run(run, include_children=False)."""
    valid_list = ", ".join(f"'{s}'" for s in sorted(RunEligibilityPolicy.VALID_STATUSES))
    term_list = ", ".join(f"'{s}'" for s in sorted(RunEligibilityPolicy.TERMINAL_STATUSES))
    return (
        "(parent_run_id IS NULL OR TRIM(parent_run_id) = '') "
        "AND LOWER(TRIM(COALESCE(status, ''))) != 'visit_only' "
        f"AND (TRIM(COALESCE(status, '')) = '' OR LOWER(TRIM(status)) IN ({valid_list})) "
        "AND LOWER(TRIM(COALESCE(status, ''))) != 'missing_start' "
        "AND ("
        "  COALESCE(has_wal_pending, 0) = 1 "
        "  OR LOWER(TRIM(COALESCE(completeness_status, ''))) != 'missing_start' "
        f"  OR LOWER(TRIM(COALESCE(status, ''))) IN ({term_list})"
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
        dept_sql, dept_params = _dept_clause(scope)
        time_sql, time_params = tr.sql_clause("started_at_us")
        op_time_sql, op_time_params = tr.sql_clause("last_occurred_at_us")

        extra_run = ""
        extra_run_params: list[Any] = []
        extra_op = ""
        extra_op_params: list[Any] = []

        if workflow_id:
            extra_run += " AND workflow_id = ?"
            extra_run_params.append(workflow_id)
            extra_op += " AND workflow_id = ?"
            extra_op_params.append(workflow_id)
        if installation_id:
            extra_run += " AND installation_id = ?"
            extra_run_params.append(installation_id)
            extra_op += " AND installation_id = ?"
            extra_op_params.append(installation_id)
        if extension_version:
            extra_run += " AND extension_version = ?"
            extra_run_params.append(extension_version)
        if category:
            extra_run += " AND category_id = ?"
            extra_run_params.append(category)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT installation_id, run_id, department_id, workflow_id, category_id, "
                    "extension_version, pseudonymous_user_id, status, started_at, started_at_us, "
                    "duration_ms, error_count, has_wal_pending, completeness_status, parent_run_id "
                    f"FROM workflow_runs_v2 WHERE organization_id = ?{dept_sql}{extra_run}{time_sql}"
                ),
                tuple([scope.organization_id, *dept_params, *extra_run_params, *time_params]),
            )
            all_runs = [_row_to_dict(r) for r in cur.fetchall()]
            if include_ops:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT installation_id, workflow_id, operation_id, run_id, department_id, "
                        "metric_id, business_unit, measurement_version, effective_outcome, certainty, "
                        "item_count, failure_attempt_count, first_occurred_at, last_occurred_at, last_occurred_at_us "
                        f"FROM business_operation_states WHERE organization_id = ?{dept_sql}{extra_op}{op_time_sql}"
                    ),
                    tuple([scope.organization_id, *dept_params, *extra_op_params, *op_time_params]),
                )
                op_rows = [_row_to_dict(r) for r in cur.fetchall()]
            else:
                op_rows = []
        if include_ops and (extension_version or category):
            allowed_keys = {(str(r["installation_id"]), str(r["run_id"])) for r in all_runs}
            op_rows = [op for op in op_rows if (str(op["installation_id"]), str(op["run_id"])) in allowed_keys]

        counted = [r for r in all_runs if RunEligibilityPolicy.is_counted_run(r)]
        return all_runs, counted, op_rows

    def _build_run_filter_sql(
        self,
        scope: TenantScope,
        tr: ReportTimeRange,
        *,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        extension_version: str | None = None,
        category: str | None = None,
    ) -> tuple[str, list[Any]]:
        dept_sql, dept_params = _dept_clause(scope)
        time_sql, time_params = tr.sql_clause("started_at_us")
        extra = ""
        extra_params: list[Any] = []
        if workflow_id:
            extra += " AND workflow_id = ?"
            extra_params.append(workflow_id)
        if installation_id:
            extra += " AND installation_id = ?"
            extra_params.append(installation_id)
        if extension_version:
            extra += " AND extension_version = ?"
            extra_params.append(extension_version)
        if category:
            extra += " AND category_id = ?"
            extra_params.append(category)
        where = f"organization_id = ?{dept_sql}{extra}{time_sql} AND {_counted_run_sql_predicate()} AND started_at_us IS NOT NULL"
        return where, [scope.organization_id, *dept_params, *extra_params, *time_params]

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
                        f"SELECT {sql_b_expr} AS bkey, installation_id, pseudonymous_user_id "
                        f"FROM workflow_runs_v2 WHERE {where} "
                        "GROUP BY bkey, installation_id, pseudonymous_user_id"
                    )
                    with self.db.transaction() as conn:
                        cur = conn.cursor()
                        cur.execute(sql, tuple([offset_sec, *where_params]))
                        rows = [_row_to_dict(r) for r in cur.fetchall()]
                        cur.execute(term_sql, tuple([offset_sec, *where_params]))
                        id_rows = [_row_to_dict(r) for r in cur.fetchall()]
                    week_terms: dict[str, set[str]] = defaultdict(set)
                    week_users: dict[str, set[str]] = defaultdict(set)
                    for ir in id_rows:
                        d = date.fromisoformat(str(ir["bkey"]))
                        mon = (d - timedelta(days=d.weekday())).isoformat()
                        if ir.get("installation_id"):
                            week_terms[mon].add(str(ir["installation_id"]))
                        if ir.get("pseudonymous_user_id"):
                            week_users[mon].add(str(ir["pseudonymous_user_id"]))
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
        visit_time_sql, visit_time_params = tr.sql_clause("occurred_at_us")

        all_runs, counted, op_rows = self._fetch_runs_and_ops(
            scope,
            tr,
            workflow_id=workflow_id,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
        )

        extra_ev = ""
        extra_ev_params: list[Any] = []
        if workflow_id:
            extra_ev += " AND workflow_id = ?"
            extra_ev_params.append(workflow_id)
        if installation_id:
            extra_ev += " AND installation_id = ?"
            extra_ev_params.append(installation_id)
        if extension_version:
            extra_ev += " AND extension_version = ?"
            extra_ev_params.append(extension_version)
        if category:
            extra_ev += " AND category_id = ?"
            extra_ev_params.append(category)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT COUNT(*) AS cnt FROM telemetry_events "
                    f"WHERE organization_id = ? AND event_type = 'workflow.opened'{dept_sql}{extra_ev}{visit_time_sql}"
                ),
                tuple([scope.organization_id, *dept_params, *extra_ev_params, *visit_time_params]),
            )
            page_visits = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT measurement_classification, COUNT(*) AS cnt FROM telemetry_events "
                    f"WHERE organization_id = ? AND event_type LIKE ? AND COALESCE(measurement_eligible, 0) = 0{dept_sql}{extra_ev}{visit_time_sql} "
                    "GROUP BY measurement_classification"
                ),
                tuple([scope.organization_id, "business.item.%", *dept_params, *extra_ev_params, *visit_time_params]),
            )
            inelig: dict[str, int] = {}
            for row in cur.fetchall():
                d = _row_to_dict(row)
                inelig[str(d.get("measurement_classification") or "legacy_unclassified")] = int(d.get("cnt") or 0)
            cur.execute(
                self.db.adapt_sql(f"SELECT * FROM installations WHERE organization_id = ?{dept_sql}"),
                tuple([scope.organization_id, *dept_params]),
            )
            installations = [_row_to_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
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
                        "WHERE te.organization_id = ef.organization_id "
                        "AND te.error_fingerprint = ef.fingerprint"
                        f"{dept_sql.replace('department_id', 'te.department_id')})"
                    ),
                    tuple([scope.organization_id, *dept_params]),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT COUNT(*) AS cnt FROM error_fingerprints WHERE organization_id = ? AND status = 'open'"
                    ),
                    (scope.organization_id,),
                )
            open_errors = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

        current = self._compute_period_core(counted, all_runs, op_rows, baselines, tr.timezone)
        current["pageVisitCount"] = page_visits
        active_wfs: set[str] = current.pop("activeWorkflowIds")

        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)
        all_known_wf_ids = set(catalog_map.keys()) | active_wfs
        catalog_count = len(all_known_wf_ids)
        measured_count = sum(1 for wf_id, m in catalog_map.items() if m.get("metrics"))
        baselined_wfs = {str(b["workflow_id"]) for b in baselines}

        # Comparison period
        comp_dates = _compute_comparison_dates(tr, comp_mode)
        comp_range_meta = None
        deltas = None
        new_wf_count = 0
        if comp_dates:
            comp_tr = self._resolve_range(comp_dates[0], comp_dates[1], tr.timezone)
            p_all, p_counted, p_ops = self._fetch_runs_and_ops(
                scope,
                comp_tr,
                workflow_id=workflow_id,
                installation_id=installation_id,
                extension_version=extension_version,
                category=category,
            )
            prev = self._compute_period_core(p_counted, p_all, p_ops, baselines, tr.timezone)
            prev_wfs: set[str] = prev.pop("activeWorkflowIds")
            new_wf_count = len(active_wfs - prev_wfs)
            comp_range_meta = {"from": comp_dates[0], "to": comp_dates[1], "mode": comp_mode}
            deltas = {
                "totalRuns": _compute_delta(current["totalRuns"], prev["totalRuns"]),
                "completedRate": _compute_delta(current["completedRate"], prev["completedRate"], is_ratio=True),
                "failedRate": _compute_delta(current["failedRate"], prev["failedRate"], is_ratio=True),
                "activeTerminals": _compute_delta(current["activeTerminals"], prev["activeTerminals"]),
                "activeUsers": _compute_delta(
                    current["activeUsers"] if current["identityMode"] != "terminal_only" else None,
                    prev["activeUsers"] if prev["identityMode"] != "terminal_only" else None,
                ),
                "activeWorkflows": _compute_delta(len(active_wfs), len(prev_wfs)),
                "baselineWorkloadHours": _compute_delta(current["baselineWorkloadHours"], prev["baselineWorkloadHours"]),
            }

        # Sparkline buckets (daily within range)
        spark_buckets: dict[str, int] = defaultdict(int)
        for r in counted:
            us = r.get("started_at_us")
            if us is not None:
                spark_buckets[epoch_us_to_business_date(int(us), tr.timezone)] += 1
        sparkline = [{"bucket": k, "totalRuns": v} for k, v in sorted(spark_buckets.items())[-14:]]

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
        missing_term = sum(1 for r in counted if str(r.get("completeness_status") or "") == "missing_terminal")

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

        # Deterministic explainable attention items
        attention: list[dict[str, Any]] = []
        wf_fail_counts: dict[str, tuple[int, int]] = defaultdict(lambda: (0, 0))
        for r in counted:
            wid = str(r["workflow_id"])
            f_c, t_c = wf_fail_counts[wid]
            wf_fail_counts[wid] = (f_c + (1 if r.get("status") == "failed" else 0), t_c + 1)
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
                    "sampleSize": len(counted),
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

        # Separate upload series strictly by server received_at (never mixed with occurred_at!)
        dept_sql, dept_params = _dept_clause(scope, "i.department_id")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT b.received_at, b.event_count FROM telemetry_batches b "
                    "JOIN installations i ON i.installation_id = b.installation_id "
                    f"WHERE b.organization_id = ?{dept_sql} "
                    "ORDER BY b.received_at ASC"
                ),
                tuple([scope.organization_id, *dept_params]),
            )
            batch_rows = [_row_to_dict(r) for r in cur.fetchall()]

        upload_buckets: dict[str, dict[str, Any]] = {}
        for br in batch_rows:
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
    ) -> dict[str, Any]:
        tr = self._resolve_range(date_from, date_to, timezone)
        comp_mode = self._validate_comparison(comparison)
        _all, counted, op_rows = self._fetch_runs_and_ops(
            scope,
            tr,
            installation_id=installation_id,
            extension_version=extension_version,
            category=category,
        )
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
                ),
                (scope.organization_id,),
            )
            baselines = [_row_to_dict(r) for r in cur.fetchall()]
        bl_wfs = {str(b["workflow_id"]) for b in baselines}

        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)
        runs_by_wf: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in counted:
            runs_by_wf[str(r["workflow_id"])].append(r)
        ops_by_wf: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for op in op_rows:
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

        all_ids = sorted(set(catalog_map.keys()) | set(runs_by_wf.keys()) | set(ops_by_wf.keys()))
        items: list[dict[str, Any]] = []
        active_count = 0
        measured_count = 0
        baselined_count = 0
        anomalous_count = 0
        pending_config_count = 0

        for wf_id in all_ids:
            meta = catalog_map.get(wf_id)
            cat_id = (
                meta["category_id"]
                if meta
                else (runs_by_wf[wf_id][0].get("category_id") if runs_by_wf[wf_id] else "uncategorized")
            )
            if category and cat_id != category:
                continue
            rows = runs_by_wf.get(wf_id, [])
            w_ops = ops_by_wf.get(wf_id, [])
            if not include_unused and not rows and not w_ops:
                continue
            run_count = len(rows)
            has_meas = bool(meta and meta.get("metrics")) or bool(w_ops)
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

            completed = sum(1 for r in rows if r.get("status") in {"success", "completed"})
            partial = sum(1 for r in rows if r.get("status") == "partial_success")
            failed = sum(1 for r in rows if r.get("status") == "failed")
            other = max(0, run_count - completed - partial - failed)
            durations = [float(r["duration_ms"]) for r in rows if r.get("duration_ms") is not None]
            id_mode, active_users, active_terms = _group_identity_mode(rows)
            err_affected = sum(1 for r in rows if int(r.get("error_count") or 0) > 0)
            err_total = sum(int(r.get("error_count") or 0) for r in rows)

            if run_count >= 5 and failed > 0 and (failed / run_count) >= 0.15:
                anomalous_count += 1

            # Baseline workload
            bl_sec = 0.0
            matched_bl = False
            for op in w_ops:
                if str(op.get("effective_outcome") or "").lower() != "verified":
                    continue
                op_time = str(op.get("first_occurred_at") or op.get("last_occurred_at") or "")
                wf_bl = [b for b in baselines if b["workflow_id"] == wf_id and _baseline_applies(b, op_time, tr.timezone)]
                if wf_bl:
                    matched_bl = True
                    chosen = max(wf_bl, key=lambda b: str(b["effective_from"]))
                    bl_sec += int(op.get("item_count") or 0) * float(chosen["baseline_seconds_per_unit"])

            items.append(
                {
                    "workflowId": wf_id,
                    "displayName": meta["display_name"] if meta else wf_id,
                    "categoryId": str(cat_id or "uncategorized"),
                    "status": usage_status,
                    "runCount": run_count,
                    "activeTerminals": active_terms,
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
                    "hasApprovedBaseline": has_bl,
                    "baselineWorkloadHours": round(bl_sec / 3600.0, 2) if matched_bl else None,
                    "estimatedSavedHours": None,
                    "comparisonDelta": _compute_delta(run_count, prev_counts.get(wf_id, 0)) if comp_dates else None,
                    "sufficientSample": run_count >= MIN_SAMPLE_THRESHOLD,
                }
            )

        items.sort(key=lambda x: (-x["runCount"], x["displayName"]))
        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "generatedAt": utc_now_iso(),
            "dataAsOf": None,
            "summary": {
                "catalogCount": len(all_ids),
                "activeCount": active_count,
                "measuredCount": measured_count,
                "baselinedCount": baselined_count,
                "anomalousCount": anomalous_count,
                "pendingConfigCount": pending_config_count,
            },
            "items": items,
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
        dept_sql, dept_params = _dept_clause(scope)
        ev_time_sql, ev_time_params = tr.sql_clause("occurred_at_us")

        _all, counted, w_ops = self._fetch_runs_and_ops(scope, tr, workflow_id=workflow_id, extension_version=extension_version)
        with self.db.transaction() as conn:
            cur = conn.cursor()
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
                    "SELECT error_fingerprint, installation_id, run_id FROM telemetry_events "
                    "WHERE organization_id = ? AND workflow_id = ? AND error_fingerprint IS NOT NULL"
                    f"{dept_sql}{ev_time_sql}"
                ),
                tuple([scope.organization_id, workflow_id, *dept_params, *ev_time_params]),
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
        id_mode, active_users, active_terms = _group_identity_mode(counted)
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
        _all, counted, op_rows = self._fetch_runs_and_ops(scope, tr, workflow_id=workflow_id, extension_version=extension_version)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(f"SELECT * FROM installations WHERE organization_id = ?{dept_sql}"),
                tuple([scope.organization_id, *dept_params]),
            )
            installations = [_row_to_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
                ),
                (scope.organization_id,),
            )
            baselines = [_row_to_dict(r) for r in cur.fetchall()]
        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)

        inst_by_dept: dict[str, int] = defaultdict(int)
        for i in installations:
            inst_by_dept[str(i.get("department_id") or "unassigned")] += 1

        runs_by_dept: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in counted:
            runs_by_dept[str(r.get("department_id") or "unassigned")].append(r)

        ops_by_dept: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for op in op_rows:
            ops_by_dept[str(op.get("department_id") or "unassigned")].append(op)

        all_depts = sorted(set(inst_by_dept.keys()) | set(runs_by_dept.keys()))
        items: list[dict[str, Any]] = []
        matrix: list[dict[str, Any]] = []
        trend_map: dict[str, dict[str, set[str]]] = defaultdict(lambda: defaultdict(set))

        for d_id in all_depts:
            rows = runs_by_dept.get(d_id, [])
            d_ops = ops_by_dept.get(d_id, [])
            id_mode, active_users, active_terms = _group_identity_mode(rows)
            completed = sum(1 for r in rows if r.get("status") in {"success", "completed"})
            partial = sum(1 for r in rows if r.get("status") == "partial_success")
            failed = sum(1 for r in rows if r.get("status") == "failed")
            wfs = sorted({str(r["workflow_id"]) for r in rows if r.get("workflow_id")})
            has_incomplete = any(str(r.get("completeness_status") or "") in {"missing_terminal", "missing_start"} for r in rows)
            bl_sec = 0.0
            matched_bl = False
            for op in d_ops:
                if str(op.get("effective_outcome") or "").lower() != "verified":
                    continue
                wid = str(op["workflow_id"])
                op_time = str(op.get("first_occurred_at") or op.get("last_occurred_at") or "")
                wf_bl = [b for b in baselines if b["workflow_id"] == wid and _baseline_applies(b, op_time, tr.timezone)]
                if wf_bl:
                    matched_bl = True
                    chosen = max(wf_bl, key=lambda b: str(b["effective_from"]))
                    bl_sec += int(op.get("item_count") or 0) * float(chosen["baseline_seconds_per_unit"])

            items.append(
                {
                    "departmentId": d_id,
                    "displayName": "未分配部门" if d_id == "unassigned" else d_id,
                    "enrolledTerminals": inst_by_dept.get(d_id, 0),
                    "activeTerminals": active_terms,
                    "activeUsers": active_users,
                    "groupIdentityMode": id_mode,
                    "workflowCount": len(wfs),
                    "runCount": len(rows),
                    "completedCount": completed,
                    "partialCount": partial,
                    "failedCount": failed,
                    "completedRate": round(completed / len(rows), 4) if rows else None,
                    "volumeByUnit": summarize_volume_by_unit(d_ops),
                    "baselineWorkloadHours": round(bl_sec / 3600.0, 2) if matched_bl else None,
                    "estimatedSavedHours": None,
                    "dataCompleteness": "none" if not rows else ("partial" if has_incomplete else "complete"),
                }
            )
            for wf_id in wfs:
                w_rows = [r for r in rows if r.get("workflow_id") == wf_id]
                w_ok = sum(1 for r in w_rows if r.get("status") in {"success", "completed"})
                matrix.append(
                    {
                        "departmentId": d_id,
                        "workflowId": wf_id,
                        "displayName": catalog_map.get(wf_id, {}).get("display_name", wf_id),
                        "runCount": len(w_rows),
                        "completedRate": round(w_ok / len(w_rows), 4) if w_rows else None,
                    }
                )
            for r in rows:
                us = r.get("started_at_us")
                if us is not None and r.get("installation_id"):
                    b = epoch_us_to_business_date(int(us), tr.timezone)
                    trend_map[b][d_id].add(str(r["installation_id"]))

        total_inst = len(installations)
        unassigned_inst = inst_by_dept.get("unassigned", 0)
        assigned_inst = max(0, total_inst - unassigned_inst)
        overall_id, _u, _t = _group_identity_mode(counted)

        return {
            "organizationId": scope.organization_id,
            "reportTimezone": tr.timezone,
            "generatedAt": utc_now_iso(),
            "summary": {
                "identifiedDepartments": sum(1 for d in all_depts if d != "unassigned"),
                "activeDepartments": sum(1 for i in items if i["runCount"] > 0),
                "totalTerminals": total_inst,
                "assignedTerminals": assigned_inst,
                "unassignedTerminals": unassigned_inst,
                "assignedTerminalRatio": round(assigned_inst / total_inst, 4) if total_inst > 0 else None,
                "userIdentityCoverage": overall_id,
            },
            "items": items,
            "workflowMatrix": matrix,
            "terminalTrend": [
                {"bucket": b, "label": b[5:], "departments": {d: len(ts) for d, ts in dmap.items()}}
                for b, dmap in sorted(trend_map.items())
            ],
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
        _all, counted, op_rows = self._fetch_runs_and_ops(scope, tr, workflow_id=workflow_id)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
                ),
                (scope.organization_id,),
            )
            baselines = [_row_to_dict(r) for r in cur.fetchall()]
        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)

        by_wf_sec: dict[str, float] = defaultdict(float)
        by_wf_cnt: dict[str, int] = defaultdict(int)
        by_wf_unit: dict[str, str] = {}
        by_wf_bsec: dict[str, float | None] = {}
        daily_bl: dict[str, float] = defaultdict(float)
        daily_auto: dict[str, float] = defaultdict(float)
        verified_ops = 0
        baselined_ops = 0
        total_bl_sec = 0.0
        matched_any = False

        for r in counted:
            us = r.get("started_at_us")
            if us is not None:
                b = epoch_us_to_business_date(int(us), tr.timezone)
                daily_auto[b] += float(r.get("duration_ms") or 0) / 3_600_000.0

        wall_by_wf: dict[str, float] = defaultdict(float)
        for r in counted:
            wall_by_wf[str(r["workflow_id"])] += float(r.get("duration_ms") or 0) / 3_600_000.0

        for op in op_rows:
            if str(op.get("effective_outcome") or "").lower() != "verified":
                continue
            verified_ops += 1
            wid = str(op["workflow_id"])
            cnt = int(op.get("item_count") or 0)
            by_wf_cnt[wid] += cnt
            by_wf_unit[wid] = str(op.get("business_unit") or "—")
            op_time = str(op.get("first_occurred_at") or op.get("last_occurred_at") or "")
            wf_bl = [b for b in baselines if b["workflow_id"] == wid and _baseline_applies(b, op_time, tr.timezone)]
            if wf_bl:
                matched_any = True
                baselined_ops += 1
                chosen = max(wf_bl, key=lambda b: str(b["effective_from"]))
                sec = float(chosen["baseline_seconds_per_unit"])
                by_wf_bsec[wid] = sec
                add_sec = cnt * sec
                by_wf_sec[wid] += add_sec
                total_bl_sec += add_sec
                us = op.get("last_occurred_at_us")
                if us is not None:
                    daily_bl[epoch_us_to_business_date(int(us), tr.timezone)] += add_sec / 3600.0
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
        bl_wfs = {str(b["workflow_id"]) for b in baselines}
        run_counts: dict[str, int] = defaultdict(int)
        for r in counted:
            run_counts[str(r["workflow_id"])] += 1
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
        dept_sql, dept_params = _dept_clause(scope)
        ev_time_sql, ev_time_params = tr.sql_clause("occurred_at_us")
        ev_extra = ""
        ev_extra_params: list[Any] = []
        if workflow_id:
            ev_extra += " AND workflow_id = ?"
            ev_extra_params.append(workflow_id)
        if extension_version:
            ev_extra += " AND extension_version = ?"
            ev_extra_params.append(extension_version)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT event_id, installation_id, run_id, workflow_id, extension_version, "
                    "error_category, error_code, error_fingerprint, occurred_at_us "
                    "FROM telemetry_events "
                    "WHERE organization_id = ? AND (error_code IS NOT NULL OR event_type LIKE ?)"
                    f"{dept_sql}{ev_extra}{ev_time_sql}"
                ),
                tuple([scope.organization_id, "%.failed", *dept_params, *ev_extra_params, *ev_time_params]),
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
        _all, counted, op_rows = self._fetch_runs_and_ops(scope, tr, workflow_id=workflow_id)
        catalog_map = self._load_catalog_map(scope.organization_id, trusted_catalog)
        dept_sql, dept_params = _dept_clause(scope)
        ev_time_sql, ev_time_params = tr.sql_clause("occurred_at_us")

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT installation_id, compatibility_target FROM installations WHERE organization_id = ?{dept_sql}"
                ),
                tuple([scope.organization_id, *dept_params]),
            )
            inst_targets = {
                str(r["installation_id"]): str(r["compatibility_target"])
                for r in (_row_to_dict(x) for x in cur.fetchall())
                if r.get("compatibility_target")
            }
            cur.execute(
                self.db.adapt_sql(
                    "SELECT extension_version, error_fingerprint, workflow_id, error_category, error_code "
                    "FROM telemetry_events "
                    "WHERE organization_id = ? AND (error_code IS NOT NULL OR error_fingerprint IS NOT NULL)"
                    f"{dept_sql}{ev_time_sql}"
                ),
                tuple([scope.organization_id, *dept_params, *ev_time_params]),
            )
            ev_fp_by_ver: dict[str, set[str]] = defaultdict(set)
            for er in cur.fetchall():
                ed = _row_to_dict(er)
                if workflow_id and ed.get("workflow_id") != workflow_id:
                    continue
                v = str(ed.get("extension_version") or "unknown")
                fp = ed.get("error_fingerprint") or f"{ed.get('workflow_id')}|{ed.get('error_category')}|{ed.get('error_code')}"
                ev_fp_by_ver[v].add(str(fp))

        available_targets = sorted(set(inst_targets.values()))
        if compatibility_target:
            counted = [r for r in counted if inst_targets.get(str(r.get("installation_id") or "")) == compatibility_target]

        by_ver: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in counted:
            by_ver[str(r.get("extension_version") or "unknown")].append(r)

        available_versions = sorted(by_ver.keys(), reverse=True)
        single_only = len(available_versions) <= 1
        eff_target = target_version if target_version in by_ver else (available_versions[0] if available_versions else None)
        eff_base = base_version if base_version in by_ver else (available_versions[1] if len(available_versions) >= 2 else None)

        caveats: list[str] = []
        if single_only:
            caveats.append("当前统计范围仅包含单个扩展版本，缺少对照版本，无法判断回归。")
        caveats.append("版本对比需同时考量工作流构成、终端分布、批量大小与时间范围差异，样本不足时不可断言回归。")

        versions_out: list[dict[str, Any]] = []
        for ver in available_versions:
            rows = by_ver[ver]
            n = len(rows)
            durs = [float(r["duration_ms"]) for r in rows if r.get("duration_ms") is not None]
            completed = sum(1 for r in rows if r.get("status") in {"success", "completed"})
            partial = sum(1 for r in rows if r.get("status") == "partial_success")
            failed = sum(1 for r in rows if r.get("status") == "failed")
            wal_pending = sum(1 for r in rows if int(r.get("has_wal_pending") or 0) == 1)
            run_keys = {(str(r["installation_id"]), str(r["run_id"])) for r in rows}
            v_ops = [op for op in op_rows if (str(op["installation_id"]), str(op["run_id"])) in run_keys]
            ver_targets = sorted(
                {inst_targets[str(r["installation_id"])] for r in rows if str(r.get("installation_id") or "") in inst_targets}
            )
            versions_out.append(
                {
                    "extensionVersion": ver,
                    "compatibilityTargets": ver_targets,
                    "sampleSize": n,
                    "sufficientSample": n >= MIN_SAMPLE_THRESHOLD,
                    "completedRate": round(completed / n, 4) if n > 0 else None,
                    "partialRate": round(partial / n, 4) if n > 0 else None,
                    "failedRunRate": round(failed / n, 4) if n > 0 else None,
                    "p50DurationMs": round(percentile(durs, 50), 1) if durs else None,
                    "p95DurationMs": round(percentile(durs, 95), 1) if durs else None,
                    "errorFingerprintCount": len(ev_fp_by_ver.get(ver, set())),
                    "newErrorCount": 0,
                    "affectedTerminals": len({r["installation_id"] for r in rows if r.get("installation_id")}),
                    "walPendingCount": wal_pending,
                    "syncErrorRate": None,
                    "totalVolumeByUnit": summarize_volume_by_unit(v_ops),
                }
            )

        matrix: list[dict[str, Any]] = []
        wf_ids = sorted({str(r["workflow_id"]) for r in counted if r.get("workflow_id")})
        for wid in wf_ids:
            b_rows = [r for r in by_ver.get(eff_base or "", []) if r.get("workflow_id") == wid]
            t_rows = [r for r in by_ver.get(eff_target or "", []) if r.get("workflow_id") == wid]
            b_n, t_n = len(b_rows), len(t_rows)
            b_fr = round(sum(1 for r in b_rows if r.get("status") == "failed") / b_n, 4) if b_n > 0 else None
            t_fr = round(sum(1 for r in t_rows if r.get("status") == "failed") / t_n, 4) if t_n > 0 else None
            b_d = [float(r["duration_ms"]) for r in b_rows if r.get("duration_ms") is not None]
            t_d = [float(r["duration_ms"]) for r in t_rows if r.get("duration_ms") is not None]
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
                    "baseP95Ms": round(percentile(b_d, 95), 1) if b_d else None,
                    "targetP95Ms": round(percentile(t_d, 95), 1) if t_d else None,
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
                    "received_at, sync_trigger, queue_remaining FROM telemetry_batches "
                    "WHERE organization_id = ? AND installation_id = ? ORDER BY received_at DESC LIMIT 20"
                ),
                (scope.organization_id, installation_id),
            )
            batches = [_row_to_dict(r) for r in cur.fetchall()]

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
            "queueEvidenceNote": "此处展示的队列数量仅代表服务端在批次接收时获得的客户端上报快照（发送前或 ACK 后快照），未上报显示为未知，不代表经过服务端独立验证的终端实时队列。",
            "policyState": {
                "appliedRevision": p_state.get("applied_revision") if p_state else None,
                "targetRevision": p_state.get("target_revision") if p_state else None,
                "state": str(p_state.get("state") or "unknown") if p_state else "unknown",
                "lastCheckedAt": p_state.get("last_checked_at") if p_state else None,
                "lastAppliedAt": p_state.get("last_applied_at") if p_state else None,
                "lastError": p_state.get("last_error") if p_state else None,
            },
            "recentBatches": batches,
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

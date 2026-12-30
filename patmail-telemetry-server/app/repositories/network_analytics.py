"""Modular Network API Observability analytics query engine (SQLite + PostgreSQL 16).

Features:
- SQL pushdown for workflow/version/host/transport/bridge-rpc/statusClass/search/only-errors filters BEFORE LIMIT
- Automatic fallback to Python filtering when startup backfill is incomplete (CR-06)
- Complete dynamic facets computed via lightweight indexed GROUP BY queries
- Lazy JSON parsing (zero json.loads on modern indexed rows)
- Explicit cancelled vs failed separation (CR-05)
- Sampling transparency (isSampled, effectiveSampleRate, rateBasis) from active policy & event attrs (CR-05)
- Dynamic slowThresholdMs read from the organization's active published policy
- Deterministic ordering (occurred_at_us DESC, event_id DESC) and global bidirectional endpoint sorting (CR-08)
"""

from __future__ import annotations

import json as _json
from collections import defaultdict
from typing import Any

from app.core.database import Database, extract_network_columns
from app.domain.analytics import percentile, utc_now_iso
from app.security.auth import TenantScope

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

_CANCELLED_SQL_PREDICATE = (
    "(COALESCE(te.outcome_status, '') = 'cancelled' "
    "OR COALESCE(te.error_category, '') = 'USER_CANCELLED' "
    "OR COALESCE(te.error_code, '') IN ('USER_CANCELLED', 'ABORTED'))"
)

_ERROR_SQL_PREDICATE = (
    "((te.event_type IN ('api.request.failed', 'api.request.timeout', 'agent.request.failed', "
    "'download.failed', 'download.interrupted') OR te.outcome_status = 'failed' "
    "OR (te.http_status IS NOT NULL AND te.http_status >= 400)) "
    f"AND NOT {_CANCELLED_SQL_PREDICATE})"
)

_TIMEOUT_SQL_PREDICATE = "(te.event_type = 'api.request.timeout' OR COALESCE(te.error_category, '') = 'TIMEOUT')"


def _row_to_dict(row: Any) -> dict[str, Any]:
    return dict(row) if row is not None else {}


def _escape_like_term(raw: str) -> str:
    return raw.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _infer_request_kind(ev_type: str, transport: str, attrs: dict[str, Any]) -> str:
    raw = str(attrs.get("requestKind") or "").strip() if attrs else ""
    if raw:
        return raw
    if transport == "extension-bridge":
        return "bridge-rpc"
    if ev_type.startswith("agent.request."):
        return "llm"
    if ev_type.startswith("download."):
        return "download"
    return "http"


def _load_network_policy_meta(cur: Any, db: Database, org_id: str) -> tuple[int, float]:
    slow_threshold_ms = 3000
    policy_sample_rate = 1.0
    cur.execute(
        db.adapt_sql(
            "SELECT policy_json FROM telemetry_policy_versions "
            "WHERE organization_id = ? AND policy_id = 'enterprise-default' AND status = 'published' "
            "ORDER BY revision DESC LIMIT 1"
        ),
        (org_id,),
    )
    pol_row = cur.fetchone()
    if pol_row is not None:
        try:
            pol_raw = pol_row["policy_json"] if hasattr(pol_row, "keys") else pol_row[0]
            pol_obj = _json.loads(str(pol_raw)) if pol_raw else {}
            net_cfg = (pol_obj.get("collection") or {}).get("networkRequests") or {}
            raw_slow = net_cfg.get("slowThresholdMs")
            if isinstance(raw_slow, (int, float)) and not isinstance(raw_slow, bool):
                slow_threshold_ms = max(100, min(300000, int(raw_slow)))
            raw_rate = net_cfg.get("sampleRate")
            if isinstance(raw_rate, (int, float)) and not isinstance(raw_rate, bool):
                policy_sample_rate = max(0.0, min(1.0, float(raw_rate)))
        except Exception:
            slow_threshold_ms = 3000
            policy_sample_rate = 1.0
    return slow_threshold_ms, policy_sample_rate


def _build_base_clauses(
    *,
    workflow_id: str | None,
    extension_version: str | None,
    include_unscoped: bool,
    include_bridge_rpc: bool,
    allow_indexed_pushdown: bool,
) -> tuple[str, list[Any]]:
    sql = ""
    params: list[Any] = []
    if workflow_id:
        if workflow_id == "__unscoped__":
            sql += " AND (te.workflow_id IS NULL OR TRIM(te.workflow_id) = '')"
        else:
            sql += " AND te.workflow_id = ?"
            params.append(workflow_id)
    elif not include_unscoped:
        sql += " AND te.workflow_id IS NOT NULL AND TRIM(te.workflow_id) != ''"
    if extension_version and extension_version.strip():
        sql += " AND te.extension_version = ?"
        params.append(extension_version.strip())
    if not include_bridge_rpc and allow_indexed_pushdown:
        sql += " AND COALESCE(te.transport, '') != 'extension-bridge'"
    return sql, params


def query_network_apis(
    *,
    db: Database,
    scope: TenantScope,
    tr: Any,
    dept_sql: str,
    dept_params: list[Any],
    ea_join: str,
    time_sql: str,
    time_params: list[Any],
    date_from: str | None = None,
    date_to: str | None = None,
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
    sort_dir: str = "desc",
    limit: int = 100,
    offset: int = 0,
) -> dict[str, Any]:
    safe_limit = max(1, min(int(limit), 500))
    safe_offset = max(0, int(offset))
    ph = ", ".join(["?"] * len(NETWORK_TERMINAL_EVENT_TYPES))
    max_scan_rows = 20000

    norm_host_filter = api_host.strip().lower() if api_host and api_host.strip() else None
    norm_transport_filter = transport.strip().lower() if transport and transport.strip() else None
    norm_status_class = status_class.strip().lower() if status_class and status_class.strip() else None
    norm_search = search.strip().lower() if search and search.strip() else None
    norm_sort_by = (sort_by or "errors").strip().lower()
    norm_sort_dir = "asc" if (sort_dir or "desc").strip().lower() == "asc" else "desc"

    with db.transaction() as conn:
        cur = conn.cursor()
        slow_threshold_ms, policy_sample_rate = _load_network_policy_meta(cur, db, scope.organization_id)

        # CR-06: Check whether any un-backfilled legacy rows exist for this organization.
        cur.execute(
            db.adapt_sql(
                f"SELECT 1 FROM telemetry_events "
                f"WHERE organization_id = ? AND event_type IN ({ph}) "
                f"AND (COALESCE(network_indexed_v, 0) < 1 "
                f"OR (api_host IS NULL AND api_path IS NULL AND api_action IS NULL "
                f"AND http_method IS NULL AND http_status IS NULL AND transport IS NULL)) LIMIT 1"
            ),
            tuple([scope.organization_id, *NETWORK_TERMINAL_EVENT_TYPES]),
        )
        backfill_incomplete = cur.fetchone() is not None
        allow_indexed_pushdown = not backfill_incomplete

        base_sql, base_params = _build_base_clauses(
            workflow_id=workflow_id,
            extension_version=extension_version,
            include_unscoped=include_unscoped,
            include_bridge_rpc=include_bridge_rpc,
            allow_indexed_pushdown=allow_indexed_pushdown,
        )

        data_sql = base_sql
        data_params = list(base_params)
        if allow_indexed_pushdown:
            if norm_host_filter:
                data_sql += " AND LOWER(COALESCE(NULLIF(TRIM(te.api_host), ''), 'unknown')) = ?"
                data_params.append(norm_host_filter)
            if norm_transport_filter:
                data_sql += " AND LOWER(COALESCE(NULLIF(TRIM(te.transport), ''), 'unknown')) = ?"
                data_params.append(norm_transport_filter)
            if norm_status_class == "2xx":
                data_sql += " AND te.http_status >= 200 AND te.http_status < 300"
            elif norm_status_class == "3xx":
                data_sql += " AND te.http_status >= 300 AND te.http_status < 400"
            elif norm_status_class == "4xx":
                data_sql += " AND te.http_status >= 400 AND te.http_status < 500"
            elif norm_status_class == "5xx":
                data_sql += " AND te.http_status >= 500 AND te.http_status < 600"
            elif norm_status_class == "timeout":
                data_sql += f" AND {_TIMEOUT_SQL_PREDICATE}"
            elif norm_status_class == "cancelled":
                data_sql += f" AND {_CANCELLED_SQL_PREDICATE}"
            elif norm_status_class == "error":
                data_sql += f" AND {_ERROR_SQL_PREDICATE}"
            if only_errors:
                data_sql += f" AND {_ERROR_SQL_PREDICATE}"
            if norm_search:
                like_pat = f"%{_escape_like_term(norm_search)}%"
                data_sql += (
                    " AND (LOWER(COALESCE(te.api_host, '')) LIKE ? ESCAPE '\\'"
                    " OR LOWER(COALESCE(te.http_method, '')) LIKE ? ESCAPE '\\'"
                    " OR LOWER(COALESCE(te.api_path, '')) LIKE ? ESCAPE '\\'"
                    " OR LOWER(COALESCE(te.api_action, '')) LIKE ? ESCAPE '\\'"
                    " OR LOWER(COALESCE(te.workflow_id, '__unscoped__')) LIKE ? ESCAPE '\\'"
                    " OR LOWER(COALESCE(te.transport, '')) LIKE ? ESCAPE '\\')"
                )
                data_params.extend([like_pat] * 6)
        elif only_errors:
            data_sql += f" AND {_ERROR_SQL_PREDICATE}"

        cur.execute(
            db.adapt_sql(
                "SELECT te.event_id, te.event_type, te.severity, te.occurred_at, te.installation_id, "
                "te.workflow_id, te.run_id, te.outcome_status, te.duration_ms, te.error_code, te.error_category, "
                "te.api_host, te.api_path, te.api_action, te.http_method, te.http_status, te.transport, "
                "te.attributes_json "
                "FROM telemetry_events te "
                f"{ea_join}"
                f"WHERE te.organization_id = ? AND te.event_type IN ({ph}){dept_sql}{data_sql}{time_sql} "
                f"ORDER BY te.occurred_at_us DESC, te.event_id DESC LIMIT {max_scan_rows + 1}"
            ),
            tuple([scope.organization_id, *NETWORK_TERMINAL_EVENT_TYPES, *dept_params, *data_params, *time_params]),
        )
        fetched_rows = [_row_to_dict(r) for r in cur.fetchall()]
        truncated = len(fetched_rows) > max_scan_rows
        raw_rows = fetched_rows[:max_scan_rows]

        # Complete dynamic facets via lightweight SQL GROUP BY when indexed columns are complete.
        wf_facets: list[dict[str, Any]] = []
        host_facets_sql: list[dict[str, Any]] = []
        transport_facets_sql: list[dict[str, Any]] = []
        if not backfill_incomplete:
            facet_sql, facet_params = _build_base_clauses(
                workflow_id=None,
                extension_version=extension_version,
                include_unscoped=include_unscoped,
                include_bridge_rpc=include_bridge_rpc,
                allow_indexed_pushdown=allow_indexed_pushdown,
            )
            cur.execute(
                db.adapt_sql(
                    "SELECT COALESCE(NULLIF(TRIM(te.workflow_id), ''), '__unscoped__') AS wf_key, "
                    "COUNT(*) AS cnt, "
                    f"SUM(CASE WHEN {_ERROR_SQL_PREDICATE} THEN 1 ELSE 0 END) AS err_cnt "
                    "FROM telemetry_events te "
                    f"{ea_join}"
                    f"WHERE te.organization_id = ? AND te.event_type IN ({ph}){dept_sql}{facet_sql}{time_sql} "
                    "GROUP BY wf_key"
                ),
                tuple([scope.organization_id, *NETWORK_TERMINAL_EVENT_TYPES, *dept_params, *facet_params, *time_params]),
            )
            wf_facets = [
                {
                    "workflowId": str(_row_to_dict(rw).get("wf_key") or "__unscoped__"),
                    "count": int(_row_to_dict(rw).get("cnt") or 0),
                    "errorCount": int(_row_to_dict(rw).get("err_cnt") or 0),
                }
                for rw in cur.fetchall()
            ]

            cur.execute(
                db.adapt_sql(
                    "SELECT COALESCE(NULLIF(LOWER(TRIM(te.api_host)), ''), 'unknown') AS host_key, "
                    "COUNT(*) AS cnt, "
                    f"SUM(CASE WHEN {_ERROR_SQL_PREDICATE} THEN 1 ELSE 0 END) AS err_cnt "
                    "FROM telemetry_events te "
                    f"{ea_join}"
                    f"WHERE te.organization_id = ? AND te.event_type IN ({ph}){dept_sql}{base_sql}{time_sql} "
                    "GROUP BY host_key"
                ),
                tuple([scope.organization_id, *NETWORK_TERMINAL_EVENT_TYPES, *dept_params, *base_params, *time_params]),
            )
            host_facets_sql = [
                {
                    "host": str(_row_to_dict(rw).get("host_key") or "unknown"),
                    "count": int(_row_to_dict(rw).get("cnt") or 0),
                    "errorCount": int(_row_to_dict(rw).get("err_cnt") or 0),
                }
                for rw in cur.fetchall()
            ]

            cur.execute(
                db.adapt_sql(
                    "SELECT COALESCE(NULLIF(TRIM(te.transport), ''), 'unknown') AS tr_key, "
                    "COUNT(*) AS cnt "
                    "FROM telemetry_events te "
                    f"{ea_join}"
                    f"WHERE te.organization_id = ? AND te.event_type IN ({ph}){dept_sql}{base_sql}{time_sql} "
                    "GROUP BY tr_key"
                ),
                tuple([scope.organization_id, *NETWORK_TERMINAL_EVENT_TYPES, *dept_params, *base_params, *time_params]),
            )
            transport_facets_sql = [
                {
                    "transport": str(_row_to_dict(rw).get("tr_key") or "unknown"),
                    "count": int(_row_to_dict(rw).get("cnt") or 0),
                }
                for rw in cur.fetchall()
            ]

    groups: dict[tuple[str, str, str, str, str], dict[str, Any]] = {}
    total_requests = 0
    total_success = 0
    total_failed = 0
    total_cancelled = 0
    total_timeout = 0
    total_slow = 0
    all_durations: list[float] = []
    unique_hosts: set[str] = set()
    unique_workflows: set[str] = set()
    py_wf_facets: dict[str, dict[str, Any]] = {}
    py_host_facets: dict[str, dict[str, Any]] = {}
    py_transport_facets: dict[str, dict[str, Any]] = {}
    data_as_of: str | None = None
    saw_sampled_event = False
    min_observed_sample_rate: float | None = None

    for r in raw_rows:
        ev_type = str(r.get("event_type") or "")
        host_val = r.get("api_host")
        path_val = r.get("api_path")
        action_val = r.get("api_action")
        method_val = r.get("http_method")
        status_val = r.get("http_status")
        transport_val = r.get("transport")
        attrs: dict[str, Any] = {}

        # Lazy JSON parse on indexed rows; parse only when indexed columns missing or checking sampling metadata.
        raw_attrs = r.get("attributes_json")
        need_json = (host_val is None and path_val is None and transport_val is None) or (
            isinstance(raw_attrs, str) and "samplingMode" in raw_attrs
        )
        if need_json and raw_attrs:
            try:
                parsed = _json.loads(str(raw_attrs)) if isinstance(raw_attrs, str) else raw_attrs
                if isinstance(parsed, dict):
                    attrs = parsed
            except Exception:
                attrs = {}
        if host_val is None and path_val is None and transport_val is None:
            host_val, path_val, action_val, method_val, status_val, transport_val = extract_network_columns(ev_type, attrs)

        if attrs:
            raw_sr = attrs.get("sampleRate")
            if isinstance(raw_sr, (int, float)) and not isinstance(raw_sr, bool):
                sr_val = max(0.0, min(1.0, float(raw_sr)))
                if min_observed_sample_rate is None or sr_val < min_observed_sample_rate:
                    min_observed_sample_rate = sr_val
                if sr_val < 1.0:
                    saw_sampled_event = True
            s_mode = str(attrs.get("samplingMode") or "")
            if s_mode and s_mode != "full":
                saw_sampled_event = True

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
        eff_req_kind = _infer_request_kind(ev_type, eff_transport, attrs)

        wf_raw = str(r.get("workflow_id") or "").strip()
        wf_key = wf_raw if wf_raw else "__unscoped__"

        outcome_str = str(r.get("outcome_status") or "")
        err_cat_str = str(r.get("error_category") or "")
        err_code_str = str(r.get("error_code") or "")

        is_cancelled = (
            outcome_str == "cancelled" or err_cat_str == "USER_CANCELLED" or err_code_str in ("USER_CANCELLED", "ABORTED")
        )
        is_timeout = (not is_cancelled) and (ev_type.endswith(".timeout") or err_cat_str == "TIMEOUT")
        is_failed = (not is_cancelled) and (
            is_timeout
            or ev_type.endswith(".failed")
            or ev_type.endswith(".interrupted")
            or outcome_str == "failed"
            or (eff_status is not None and eff_status >= 400)
        )

        if backfill_incomplete:
            wf_f = py_wf_facets.setdefault(wf_key, {"workflowId": wf_key, "count": 0, "errorCount": 0})
            wf_f["count"] += 1
            if is_failed:
                wf_f["errorCount"] += 1
            host_f = py_host_facets.setdefault(eff_host, {"host": eff_host, "count": 0, "errorCount": 0})
            host_f["count"] += 1
            if is_failed:
                host_f["errorCount"] += 1
            tr_f = py_transport_facets.setdefault(eff_transport, {"transport": eff_transport, "count": 0})
            tr_f["count"] += 1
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
            if norm_status_class == "cancelled" and not is_cancelled:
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
        if dur_val is not None and not is_cancelled:
            all_durations.append(dur_val)
            if dur_val >= slow_threshold_ms:
                total_slow += 1

        total_requests += 1
        if is_cancelled:
            total_cancelled += 1
        elif is_failed:
            total_failed += 1
            if is_timeout:
                total_timeout += 1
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
                "cancelledCount": 0,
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
        if is_cancelled:
            g["cancelledCount"] += 1
        elif is_failed:
            g["failedCount"] += 1
            if is_timeout:
                g["timeoutCount"] += 1
            if g["lastErrorCode"] is None and r.get("error_code"):
                g["lastErrorCode"] = str(r["error_code"])
                g["lastErrorCategory"] = str(r["error_category"]) if r.get("error_category") else None
        else:
            g["successCount"] += 1

        if occ_at > g["lastSeenAt"]:
            g["lastSeenAt"] = occ_at
        if dur_val is not None and not is_cancelled:
            g["durations"].append(dur_val)
        sc_key = (
            "cancelled"
            if is_cancelled
            else (str(eff_status) if eff_status is not None else ("timeout" if is_timeout else ("err" if is_failed else "ok")))
        )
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
        cancel_c = int(g["cancelledCount"])
        completed_c = succ_c + fail_c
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
                "cancelledCount": cancel_c,
                "timeoutCount": int(g["timeoutCount"]),
                "successRate": round(succ_c / completed_c, 4) if completed_c > 0 else None,
                "errorRate": round(fail_c / completed_c, 4) if completed_c > 0 else None,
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

    reverse = norm_sort_dir != "asc"
    if norm_sort_by == "count":
        items.sort(key=lambda x: (x["totalCount"], x["failedCount"], x["apiHost"], x["apiPath"]), reverse=reverse)
    elif norm_sort_by == "errorrate":
        items.sort(key=lambda x: (x["errorRate"] or 0.0, x["failedCount"], x["totalCount"]), reverse=reverse)
    elif norm_sort_by == "successrate":
        items.sort(
            key=lambda x: (x["successRate"] if x["successRate"] is not None else -1.0, x["totalCount"]),
            reverse=reverse,
        )
    elif norm_sort_by == "p95":
        items.sort(
            key=lambda x: (x["p95DurationMs"] if x["p95DurationMs"] is not None else -1.0, x["totalCount"]), reverse=reverse
        )
    elif norm_sort_by == "apihost":
        items.sort(key=lambda x: (x["apiHost"], x["apiPath"]), reverse=reverse)
    elif norm_sort_by == "apipath":
        items.sort(key=lambda x: (x["apiPath"], x["apiHost"]), reverse=reverse)
    elif norm_sort_by == "lastseen":
        items.sort(key=lambda x: x["lastSeenAt"] or "", reverse=reverse)
    else:
        items.sort(key=lambda x: (x["failedCount"], x["totalCount"], x["apiHost"], x["apiPath"]), reverse=reverse)

    total_endpoints = len(items)
    paged = items[safe_offset : safe_offset + safe_limit]

    effective_sample_rate = min_observed_sample_rate if min_observed_sample_rate is not None else policy_sample_rate
    is_sampled = saw_sampled_event or policy_sample_rate < 1.0
    total_completed = total_success + total_failed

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
            "sortBy": norm_sort_by,
            "sortDir": norm_sort_dir,
        },
        "truncated": truncated,
        "backfillIncomplete": backfill_incomplete,
        "sampledRowCount": len(raw_rows),
        "maxScanRows": max_scan_rows,
        "summary": {
            "totalRequests": total_requests,
            "sampledCount": total_requests,
            "completedCount": total_completed,
            "successCount": total_success,
            "failedCount": total_failed,
            "cancelledCount": total_cancelled,
            "timeoutCount": total_timeout,
            "successRate": round(total_success / total_completed, 4) if total_completed > 0 else None,
            "errorRate": round(total_failed / total_completed, 4) if total_completed > 0 else None,
            "isSampled": is_sampled,
            "effectiveSampleRate": round(effective_sample_rate, 4),
            "rateBasis": "sampled_events_only" if is_sampled else "full_capture",
            "uniqueHosts": len(unique_hosts),
            "uniqueEndpoints": total_endpoints,
            "uniqueWorkflows": len(unique_workflows),
            "p50DurationMs": round(percentile(all_durations, 50), 1) if all_durations else None,
            "p95DurationMs": round(percentile(all_durations, 95), 1) if all_durations else None,
            "slowCount": total_slow,
            "slowThresholdMs": slow_threshold_ms,
        },
        "facets": {
            "hosts": sorted(
                list(py_host_facets.values()) if backfill_incomplete else host_facets_sql,
                key=lambda x: (-x["count"], x["host"]),
            )[:100],
            "transports": sorted(
                list(py_transport_facets.values()) if backfill_incomplete else transport_facets_sql,
                key=lambda x: (-x["count"], x["transport"]),
            ),
            "workflows": sorted(
                list(py_wf_facets.values()) if backfill_incomplete else wf_facets,
                key=lambda x: (-x["count"], x["workflowId"]),
            )[:100],
        },
        "total": total_endpoints,
        "limit": safe_limit,
        "offset": safe_offset,
        "items": paged,
    }

"""Modular Network API Observability analytics query engine (SQLite + PostgreSQL 16).

Features:
- SQL pushdown for workflow/version/host/transport/bridge-rpc/only-errors filters
- Complete dynamic facets computed via lightweight indexed GROUP BY queries
- Lazy JSON parsing (zero json.loads on modern indexed rows)
- Dynamic slowThresholdMs read from the organization's active published policy
- Global bidirectional sorting across endpoints before pagination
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

_ERROR_SQL_PREDICATE = (
    "(te.event_type IN ('api.request.failed', 'api.request.timeout', 'agent.request.failed', "
    "'download.failed', 'download.interrupted') OR te.outcome_status = 'failed' "
    "OR (te.http_status IS NOT NULL AND te.http_status >= 400))"
)


def _row_to_dict(row: Any) -> dict[str, Any]:
    return dict(row) if row is not None else {}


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


def _load_slow_threshold_ms(cur: Any, db: Database, org_id: str) -> int:
    slow_threshold_ms = 3000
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
            raw_slow = (pol_obj.get("collection") or {}).get("networkRequests", {}).get("slowThresholdMs")
            if isinstance(raw_slow, (int, float)) and not isinstance(raw_slow, bool):
                slow_threshold_ms = max(100, min(300000, int(raw_slow)))
        except Exception:
            slow_threshold_ms = 3000
    return slow_threshold_ms


def _build_base_clauses(
    *,
    workflow_id: str | None,
    extension_version: str | None,
    include_unscoped: bool,
    include_bridge_rpc: bool,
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
    if not include_bridge_rpc:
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

    base_sql, base_params = _build_base_clauses(
        workflow_id=workflow_id,
        extension_version=extension_version,
        include_unscoped=include_unscoped,
        include_bridge_rpc=include_bridge_rpc,
    )

    data_sql = base_sql
    data_params = list(base_params)
    if norm_host_filter:
        data_sql += " AND LOWER(COALESCE(NULLIF(TRIM(te.api_host), ''), 'unknown')) = ?"
        data_params.append(norm_host_filter)
    if norm_transport_filter:
        data_sql += " AND LOWER(COALESCE(NULLIF(TRIM(te.transport), ''), 'unknown')) = ?"
        data_params.append(norm_transport_filter)
    if only_errors:
        data_sql += f" AND {_ERROR_SQL_PREDICATE}"

    with db.transaction() as conn:
        cur = conn.cursor()
        slow_threshold_ms = _load_slow_threshold_ms(cur, db, scope.organization_id)

        cur.execute(
            db.adapt_sql(
                "SELECT te.event_id, te.event_type, te.severity, te.occurred_at, te.installation_id, "
                "te.workflow_id, te.run_id, te.outcome_status, te.duration_ms, te.error_code, te.error_category, "
                "te.api_host, te.api_path, te.api_action, te.http_method, te.http_status, te.transport, "
                "te.attributes_json "
                "FROM telemetry_events te "
                f"{ea_join}"
                f"WHERE te.organization_id = ? AND te.event_type IN ({ph}){dept_sql}{data_sql}{time_sql} "
                f"ORDER BY te.occurred_at_us DESC LIMIT {max_scan_rows + 1}"
            ),
            tuple([scope.organization_id, *NETWORK_TERMINAL_EVENT_TYPES, *dept_params, *data_params, *time_params]),
        )
        fetched_rows = [_row_to_dict(r) for r in cur.fetchall()]
        truncated = len(fetched_rows) > max_scan_rows
        raw_rows = fetched_rows[:max_scan_rows]

        # Complete dynamic facets via lightweight SQL GROUP BY (independent of single-dimension filters).
        facet_sql, facet_params = _build_base_clauses(
            workflow_id=None,
            extension_version=extension_version,
            include_unscoped=include_unscoped,
            include_bridge_rpc=include_bridge_rpc,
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
        wf_facets: list[dict[str, Any]] = [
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
        host_facets_sql: list[dict[str, Any]] = [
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
        transport_facets_sql: list[dict[str, Any]] = [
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
    total_timeout = 0
    total_slow = 0
    all_durations: list[float] = []
    unique_hosts: set[str] = set()
    unique_workflows: set[str] = set()
    data_as_of: str | None = None

    for r in raw_rows:
        ev_type = str(r.get("event_type") or "")
        host_val = r.get("api_host")
        path_val = r.get("api_path")
        action_val = r.get("api_action")
        method_val = r.get("http_method")
        status_val = r.get("http_status")
        transport_val = r.get("transport")
        attrs: dict[str, Any] = {}

        # Lazy JSON parse: skip json.loads entirely on modern indexed rows.
        if host_val is None and path_val is None and transport_val is None:
            raw_attrs = r.get("attributes_json")
            if raw_attrs:
                try:
                    parsed = _json.loads(str(raw_attrs)) if isinstance(raw_attrs, str) else raw_attrs
                    if isinstance(parsed, dict):
                        attrs = parsed
                except Exception:
                    attrs = {}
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
        eff_req_kind = _infer_request_kind(ev_type, eff_transport, attrs)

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
            "hosts": sorted(host_facets_sql, key=lambda x: (-x["count"], x["host"]))[:100],
            "transports": sorted(transport_facets_sql, key=lambda x: (-x["count"], x["transport"])),
            "workflows": sorted(wf_facets, key=lambda x: (-x["count"], x["workflowId"]))[:100],
        },
        "total": total_endpoints,
        "limit": safe_limit,
        "offset": safe_offset,
        "items": paged,
    }

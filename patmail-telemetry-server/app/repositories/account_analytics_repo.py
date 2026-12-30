"""Phase 12.5 Account Analytics, Department Tree & Cross-Device Outcome Deduplication (Dual-Backend)."""

from __future__ import annotations

from collections import defaultdict
from datetime import UTC, datetime
from typing import Any

from app.core.database import Database
from app.domain.timestamps import DEFAULT_REPORT_TIMEZONE, parse_report_time_range
from app.repositories.telemetry_repo import is_valid_outcome_key
from app.security.auth import TenantScope

COUNTED_STATUSES = frozenset(
    {"success", "partial_success", "failed", "cancelled", "blocked", "interrupted", "no_op", "unknown", "completed"}
)


def _row_dict(row: Any) -> dict[str, Any]:
    if row is None:
        return {}
    if isinstance(row, dict):
        return dict(row)
    if hasattr(row, "keys"):
        return {str(k): row[k] for k in row.keys()}  # noqa: SIM118
    return {}


def _load_dept_tree_map(cur: Any, db: Database, org_id: str) -> dict[str, dict[str, Any]]:
    cur.execute(
        db.adapt_sql(
            "SELECT department_id, name, parent_department_id, source_system_id, external_dept_key, status "
            "FROM departments WHERE organization_id = ?"
        ),
        (org_id,),
    )
    out: dict[str, dict[str, Any]] = {}
    for row in cur.fetchall():
        d = _row_dict(row)
        out[str(d["department_id"])] = d
    return out


def _descendants_of(dept_map: dict[str, dict[str, Any]], root_id: str) -> set[str]:
    children: dict[str, list[str]] = defaultdict(list)
    for did, meta in dept_map.items():
        pid = meta.get("parent_department_id")
        if pid:
            children[str(pid)].append(did)
    seen: set[str] = set()
    stack = [root_id]
    while stack:
        cur_id = stack.pop()
        if cur_id in seen:
            continue
        seen.add(cur_id)
        for ch in children.get(cur_id, ()):
            if ch not in seen:
                stack.append(ch)
    return seen


def _expand_allowed_depts(dept_map: dict[str, dict[str, Any]], scope: TenantScope) -> set[str] | None:
    if not scope.restrict_departments:
        return None
    if not scope.department_ids or scope.department_ids == ("__denied__",):
        return set()
    allowed: set[str] = set()
    for did in scope.department_ids:
        allowed.update(_descendants_of(dept_map, did))
    return allowed


def _time_bounds(
    from_date: str | None,
    to_date: str | None,
    timezone: str,
) -> tuple[int | None, int | None, str]:
    tz = timezone or DEFAULT_REPORT_TIMEZONE
    if not from_date and not to_date:
        return None, None, tz
    tr = parse_report_time_range(from_date, to_date, timezone=tz)
    return tr.from_us, tr.to_us, tz


class AccountAnalyticsRepository:
    def __init__(self, db: Database) -> None:
        self.db = db

    def _query_runs(
        self,
        cur: Any,
        *,
        org_id: str,
        from_us: int | None,
        to_us: int | None,
        source_system_id: str | None = None,
        workflow_id: str | None = None,
        account_id: str | None = None,
        allowed_depts: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        clauses = ["organization_id = ?"]
        params: list[Any] = [org_id]
        if from_us is not None:
            clauses.append("started_at_us >= ?")
            params.append(from_us)
        if to_us is not None:
            clauses.append("started_at_us < ?")
            params.append(to_us)
        if source_system_id:
            clauses.append("source_system_id = ?")
            params.append(source_system_id.strip().lower())
        if workflow_id:
            clauses.append("workflow_id = ?")
            params.append(workflow_id)
        if account_id:
            clauses.append("account_id = ?")
            params.append(account_id)
        if allowed_depts is not None:
            if not allowed_depts:
                return []
            ph = ", ".join(["?"] * len(allowed_depts))
            clauses.append(f"department_state = 'resolved' AND business_department_id IN ({ph})")
            params.extend(sorted(allowed_depts))
        sql = (
            "SELECT installation_id, run_id, workflow_id, status, started_at, started_at_us, "
            "duration_ms, error_count, item_verified, account_id, business_department_id, "
            "account_state, department_state, source_system_id "
            f"FROM workflow_runs_v2 WHERE {' AND '.join(clauses)}"
        )
        cur.execute(self.db.adapt_sql(sql), tuple(params))
        rows = [_row_dict(r) for r in cur.fetchall()]
        # Keep only valid counted runs (exclude orphan missing_start diagnostic-only rows)
        return [r for r in rows if str(r.get("status") or "") != "missing_start"]

    def _query_outcomes(
        self,
        cur: Any,
        *,
        org_id: str,
        from_us: int | None,
        to_us: int | None,
        source_system_id: str | None = None,
        workflow_id: str | None = None,
        account_id: str | None = None,
        allowed_depts: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        clauses = ["bof.organization_id = ?"]
        params: list[Any] = [org_id]
        if from_us is not None:
            clauses.append("bof.occurred_at_us >= ?")
            params.append(from_us)
        if to_us is not None:
            clauses.append("bof.occurred_at_us < ?")
            params.append(to_us)
        if source_system_id:
            clauses.append("bof.source_system_id = ?")
            params.append(source_system_id.strip().lower())
        if workflow_id:
            clauses.append("bof.workflow_id = ?")
            params.append(workflow_id)
        if account_id:
            clauses.append("bof.account_id = ?")
            params.append(account_id)
        if allowed_depts is not None:
            if not allowed_depts:
                return []
            ph = ", ".join(["?"] * len(allowed_depts))
            clauses.append(f"ea.department_state = 'resolved' AND bof.business_department_id IN ({ph})")
            params.extend(sorted(allowed_depts))
        sql = (
            "SELECT bof.outcome_fact_id, bof.source_system_id, bof.outcome_key, bof.workflow_id, bof.metric_id, "
            "bof.business_unit, bof.measurement_version, bof.operation_semantic, bof.business_period, "
            "bof.account_id, bof.business_department_id, bof.installation_id, bof.run_id, bof.event_id, "
            "bof.occurred_at, bof.occurred_at_us, bof.has_stable_key, COALESCE(bof.item_count, 1) AS item_count "
            "FROM business_outcome_facts bof "
            "LEFT JOIN event_attributions ea ON ea.organization_id = bof.organization_id AND ea.event_id = bof.event_id "
            f"WHERE {' AND '.join(clauses)} "
            "ORDER BY bof.occurred_at_us ASC, bof.installation_id ASC, bof.event_id ASC"
        )
        cur.execute(self.db.adapt_sql(sql), tuple(params))
        return [_row_dict(r) for r in cur.fetchall()]

    @staticmethod
    def _compute_outcome_stats(outcomes: list[dict[str, Any]]) -> dict[str, Any]:
        verified_records = len(outcomes)
        verified_item_count = sum(max(1, int(o.get("item_count") or 1)) for o in outcomes)
        # CR-07: Only single-item facts with format-valid outcomeKey participate in deduplication.
        keyed = [
            o
            for o in outcomes
            if int(o.get("has_stable_key") or 0) == 1
            and is_valid_outcome_key(o.get("outcome_key"))
            and max(1, int(o.get("item_count") or 1)) == 1
        ]
        keyed_item_count = len(keyed)
        outcome_key_coverage: float | None = round(keyed_item_count / verified_item_count, 4) if verified_item_count > 0 else None

        if verified_records == 0:
            return {
                "verifiedRecords": 0,
                "verifiedItemCount": 0,
                "uniqueOutcomes": 0,
                "repeatedVerifications": 0,
                "sharedOutcomes": 0,
                "dedupCapability": "full",
                "outcomeKeyCoverage": None,
                "accountDistinctParticipation": {},
                "departmentFirstCredit": {},
            }

        if keyed_item_count == 0:
            return {
                "verifiedRecords": verified_records,
                "verifiedItemCount": verified_item_count,
                "uniqueOutcomes": None,
                "repeatedVerifications": None,
                "sharedOutcomes": None,
                "dedupCapability": "unavailable",
                "outcomeKeyCoverage": 0.0,
                "accountDistinctParticipation": {},
                "departmentFirstCredit": {},
            }

        dedup_cap = "full" if keyed_item_count == verified_item_count else "partial"
        # Composite logical outcome key: (source_system_id, business_unit, measurement_version, operation_semantic, business_period, outcome_key)
        seen_first: dict[tuple[str, str, str, str, str, str], dict[str, Any]] = {}
        acct_sets: dict[str, set[tuple[str, str, str, str, str, str]]] = defaultdict(set)
        key_accts: dict[tuple[str, str, str, str, str, str], set[str]] = defaultdict(set)
        for o in keyed:
            ckey = (
                str(o.get("source_system_id") or ""),
                str(o.get("business_unit") or ""),
                str(o.get("measurement_version") or ""),
                str(o.get("operation_semantic") or ""),
                str(o.get("business_period") or ""),
                str(o["outcome_key"]),
            )
            if ckey not in seen_first:
                seen_first[ckey] = o
            aid = o.get("account_id")
            if aid:
                acct_sets[str(aid)].add(ckey)
                key_accts[ckey].add(str(aid))

        unique_outcomes = len(seen_first)
        repeated = keyed_item_count - unique_outcomes
        shared_outcomes = sum(1 for s in key_accts.values() if len(s) > 1)
        dept_first_credit: dict[str, int] = defaultdict(int)
        for first_o in seen_first.values():
            bd = first_o.get("business_department_id")
            if bd:
                dept_first_credit[str(bd)] += 1
        return {
            "verifiedRecords": verified_records,
            "verifiedItemCount": verified_item_count,
            "uniqueOutcomes": unique_outcomes,
            "repeatedVerifications": repeated,
            "sharedOutcomes": shared_outcomes,
            "dedupCapability": dedup_cap,
            "outcomeKeyCoverage": outcome_key_coverage,
            "accountDistinctParticipation": {k: len(v) for k, v in acct_sets.items()},
            "departmentFirstCredit": dict(dept_first_credit),
        }

    def get_account_coverage(
        self,
        scope: TenantScope,
        *,
        from_date: str | None = None,
        to_date: str | None = None,
        timezone: str = DEFAULT_REPORT_TIMEZONE,
        source_system_id: str | None = None,
        business_department_id: str | None = None,
        include_descendants: bool = True,
        workflow_id: str | None = None,
    ) -> dict[str, Any]:
        from_us, to_us, tz = _time_bounds(from_date, to_date, timezone)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            dept_map = _load_dept_tree_map(cur, self.db, scope.organization_id)
            allowed_depts = _expand_allowed_depts(dept_map, scope)
            if business_department_id:
                req_set = _descendants_of(dept_map, business_department_id) if include_descendants else {business_department_id}
                allowed_depts = req_set if allowed_depts is None else (allowed_depts & req_set)
            runs = self._query_runs(
                cur,
                org_id=scope.organization_id,
                from_us=from_us,
                to_us=to_us,
                source_system_id=source_system_id,
                workflow_id=workflow_id,
                allowed_depts=allowed_depts,
            )
            outcomes = self._query_outcomes(
                cur,
                org_id=scope.organization_id,
                from_us=from_us,
                to_us=to_us,
                source_system_id=source_system_id,
                workflow_id=workflow_id,
                allowed_depts=allowed_depts,
            )

            executions = len(runs)
            active_accounts = {
                str(r["account_id"]) for r in runs if r.get("account_id") and str(r.get("account_state")) == "resolved"
            }
            active_installations = {str(r["installation_id"]) for r in runs if r.get("installation_id")}
            identified_runs = sum(1 for r in runs if r.get("account_id") and str(r.get("account_state")) == "resolved")
            dept_resolved_runs = sum(
                1 for r in runs if r.get("business_department_id") and str(r.get("department_state")) == "resolved"
            )

            unresolved_by_state: dict[str, int] = defaultdict(int)
            for r in runs:
                st = str(r.get("account_state") or "unknown")
                if st != "resolved" or not r.get("account_id"):
                    unresolved_by_state[st] += 1

            # Page visits strictly scoped by org, time, workflow, sourceSystemId, and authorized resolved business department.
            if allowed_depts is not None and not allowed_depts:
                page_visits = 0
            else:
                visit_clauses = ["te.organization_id = ?", "te.event_type = 'workflow.opened'"]
                visit_params: list[Any] = [scope.organization_id]
                if from_us is not None:
                    visit_clauses.append("te.occurred_at_us >= ?")
                    visit_params.append(from_us)
                if to_us is not None:
                    visit_clauses.append("te.occurred_at_us < ?")
                    visit_params.append(to_us)
                if workflow_id:
                    visit_clauses.append("te.workflow_id = ?")
                    visit_params.append(workflow_id)
                if source_system_id:
                    visit_clauses.append("ea.source_system_id = ?")
                    visit_params.append(source_system_id.strip().lower())
                if allowed_depts is not None:
                    ph_v = ", ".join(["?"] * len(allowed_depts))
                    visit_clauses.append(f"ea.department_state = 'resolved' AND ea.business_department_id IN ({ph_v})")
                    visit_params.extend(sorted(allowed_depts))
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT COUNT(*) AS cnt FROM telemetry_events te "
                        "LEFT JOIN event_attributions ea ON ea.organization_id = te.organization_id AND ea.event_id = te.event_id "
                        f"WHERE {' AND '.join(visit_clauses)}"
                    ),
                    tuple(visit_params),
                )
                page_visits = int(_row_dict(cur.fetchone()).get("cnt") or 0)

            outcome_stats = self._compute_outcome_stats(outcomes)
            identity_cov: float | None = round(identified_runs / executions, 4) if executions > 0 else None
            dept_cov: float | None = round(dept_resolved_runs / executions, 4) if executions > 0 else None

            observed_accounts_count = 0
            try:
                obs_clauses = ["organization_id = ?"]
                obs_params: list[Any] = [scope.organization_id]
                if source_system_id:
                    obs_clauses.append("source_system_id = ?")
                    obs_params.append(source_system_id.strip().lower())
                if allowed_depts is not None:
                    if allowed_depts:
                        ph_o = ", ".join(["?"] * len(allowed_depts))
                        obs_clauses.append(f"current_business_department_id IN ({ph_o})")
                        obs_params.extend(sorted(allowed_depts))
                    else:
                        obs_clauses.append("1 = 0")
                cur.execute(
                    self.db.adapt_sql(f"SELECT COUNT(*) AS cnt FROM telemetry_accounts WHERE {' AND '.join(obs_clauses)}"),
                    tuple(obs_params),
                )
                observed_accounts_count = int(_row_dict(cur.fetchone()).get("cnt") or 0)
            except Exception:
                observed_accounts_count = 0

            return {
                "organizationId": scope.organization_id,
                "timezone": tz,
                "activeAccounts": len(active_accounts),
                "observedAccountsCount": observed_accounts_count,
                "activeInstallations": len(active_installations),
                "executions": executions,
                "identifiedRuns": identified_runs,
                "departmentResolvedRuns": dept_resolved_runs,
                "identityCoverage": identity_cov,
                "departmentCoverage": dept_cov,
                "unresolvedByState": dict(unresolved_by_state),
                "pageVisits": page_visits,
                **outcome_stats,
                "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            }

    def list_accounts(
        self,
        scope: TenantScope,
        *,
        from_date: str | None = None,
        to_date: str | None = None,
        timezone: str = DEFAULT_REPORT_TIMEZONE,
        source_system_id: str | None = None,
        business_department_id: str | None = None,
        include_descendants: bool = True,
        workflow_id: str | None = None,
        include_aliases: bool = False,
        search: str | None = None,
        page: int = 1,
        page_size: int = 20,
    ) -> dict[str, Any]:
        from_us, to_us, tz = _time_bounds(from_date, to_date, timezone)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            dept_map = _load_dept_tree_map(cur, self.db, scope.organization_id)
            allowed_depts = _expand_allowed_depts(dept_map, scope)
            if business_department_id:
                req_set = _descendants_of(dept_map, business_department_id) if include_descendants else {business_department_id}
                allowed_depts = req_set if allowed_depts is None else (allowed_depts & req_set)

            runs = self._query_runs(
                cur,
                org_id=scope.organization_id,
                from_us=from_us,
                to_us=to_us,
                source_system_id=source_system_id,
                workflow_id=workflow_id,
                allowed_depts=allowed_depts,
            )
            outcomes = self._query_outcomes(
                cur,
                org_id=scope.organization_id,
                from_us=from_us,
                to_us=to_us,
                source_system_id=source_system_id,
                workflow_id=workflow_id,
                allowed_depts=allowed_depts,
            )

            by_acct: dict[str, dict[str, Any]] = {}
            for r in runs:
                aid = r.get("account_id")
                if not aid or str(r.get("account_state")) != "resolved":
                    continue
                ak = str(aid)
                rec = by_acct.setdefault(
                    ak,
                    {
                        "accountId": ak,
                        "sourceSystemId": r.get("source_system_id"),
                        "installations": set(),
                        "departmentsInRange": set(),
                        "executions": 0,
                        "errorRuns": 0,
                        "lastBusinessAt": None,
                        "lastBusinessAtUs": -1,
                    },
                )
                rec["installations"].add(str(r["installation_id"]))
                if r.get("business_department_id") and str(r.get("department_state")) == "resolved":
                    rec["departmentsInRange"].add(str(r["business_department_id"]))
                rec["executions"] += 1
                if int(r.get("error_count") or 0) > 0 or str(r.get("status")) == "failed":
                    rec["errorRuns"] += 1
                sus = int(r.get("started_at_us") or 0)
                if sus > rec["lastBusinessAtUs"]:
                    rec["lastBusinessAtUs"] = sus
                    rec["lastBusinessAt"] = r.get("started_at")

            outcomes_by_acct: dict[str, list[dict[str, Any]]] = defaultdict(list)
            for o in outcomes:
                if o.get("account_id"):
                    outcomes_by_acct[str(o["account_id"])].append(o)

            acct_meta: dict[str, dict[str, Any]] = {}
            if by_acct:
                ph = ", ".join(["?"] * len(by_acct))
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT account_id, display_alias, source_system_id, current_business_department_id, status "
                        f"FROM telemetry_accounts WHERE organization_id = ? AND account_id IN ({ph})"
                    ),
                    tuple([scope.organization_id, *by_acct.keys()]),
                )
                for ar in cur.fetchall():
                    ad = _row_dict(ar)
                    acct_meta[str(ad["account_id"])] = ad

            # Include observed accounts without workflow runs yet (unrestricted org view or admin dept filter;
            # NEVER relax restricted department_manager isolation).
            if not scope.restrict_departments and not workflow_id:
                obs_clauses = ["organization_id = ?"]
                obs_params: list[Any] = [scope.organization_id]
                if source_system_id:
                    obs_clauses.append("source_system_id = ?")
                    obs_params.append(source_system_id.strip().lower())
                if from_us is not None:
                    obs_clauses.append("last_observed_at_us >= ?")
                    obs_params.append(from_us)
                if to_us is not None:
                    obs_clauses.append("last_observed_at_us < ?")
                    obs_params.append(to_us)
                if allowed_depts is not None:
                    if allowed_depts:
                        ph_d = ", ".join(["?"] * len(allowed_depts))
                        obs_clauses.append(f"current_business_department_id IN ({ph_d})")
                        obs_params.extend(sorted(allowed_depts))
                    else:
                        obs_clauses.append("1 = 0")
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT account_id, display_alias, source_system_id, current_business_department_id, "
                        "status, last_observed_at "
                        f"FROM telemetry_accounts WHERE {' AND '.join(obs_clauses)}"
                    ),
                    tuple(obs_params),
                )
                obs_rows = [_row_dict(r) for r in cur.fetchall()]
                if obs_rows:
                    bound_insts_map: dict[str, set[str]] = defaultdict(set)
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT account_id, installation_id FROM account_installations WHERE organization_id = ?"
                        ),
                        (scope.organization_id,),
                    )
                    for bi in cur.fetchall():
                        bd = _row_dict(bi)
                        if bd.get("account_id") and bd.get("installation_id"):
                            bound_insts_map[str(bd["account_id"])].add(str(bd["installation_id"]))
                    for ob in obs_rows:
                        ak = str(ob["account_id"])
                        acct_meta.setdefault(ak, ob)
                        if ak not in by_acct:
                            cur_d = ob.get("current_business_department_id")
                            by_acct[ak] = {
                                "accountId": ak,
                                "sourceSystemId": ob.get("source_system_id"),
                                "installations": bound_insts_map.get(ak, set()),
                                "departmentsInRange": {str(cur_d)} if cur_d else set(),
                                "executions": 0,
                                "errorRuns": 0,
                                "lastBusinessAt": None,
                                "lastBusinessAtUs": -1,
                                "lastObservedAt": ob.get("last_observed_at"),
                            }
                        else:
                            by_acct[ak].setdefault("lastObservedAt", ob.get("last_observed_at"))

            items: list[dict[str, Any]] = []
            for ak, rec in by_acct.items():
                meta = acct_meta.get(ak, {})
                ost = self._compute_outcome_stats(outcomes_by_acct.get(ak, []))
                # Do NOT leak out-of-scope current department to restricted department managers (T47)
                cur_dept = meta.get("current_business_department_id")
                if allowed_depts is not None and cur_dept and str(cur_dept) not in allowed_depts:
                    cur_dept = None
                short_alias = f"账号-{ak.replace('acct_', '')[:6].upper()}"
                sorted_depts = sorted(rec["departmentsInRange"])
                cur_dept_name = str(dept_map.get(str(cur_dept), {}).get("name") or cur_dept) if cur_dept else None
                dept_names = {d: str(dept_map.get(d, {}).get("name") or d) for d in sorted_depts}
                items.append(
                    {
                        "accountId": ak,
                        "displayAlias": str(meta.get("display_alias") or short_alias) if include_aliases else short_alias,
                        "sourceSystemId": meta.get("source_system_id") or rec["sourceSystemId"],
                        "currentDepartmentId": cur_dept,
                        "currentDepartmentName": cur_dept_name,
                        "departmentsInRange": sorted_depts,
                        "departmentsInRangeNames": dept_names,
                        "activeInstallations": len(rec["installations"]),
                        "executions": rec["executions"],
                        "errorRuns": rec["errorRuns"],
                        "verifiedRecords": ost["verifiedRecords"],
                        "verifiedItemCount": ost["verifiedItemCount"],
                        "uniqueOutcomes": ost["uniqueOutcomes"],
                        "dedupCapability": ost["dedupCapability"],
                        "lastBusinessAt": rec["lastBusinessAt"],
                        "lastObservedAt": rec.get("lastObservedAt") or meta.get("last_observed_at"),
                    }
                )
            q_norm = (search or "").strip().lower()
            if q_norm:
                items = [
                    it
                    for it in items
                    if q_norm in str(it.get("accountId") or "").lower()
                    or q_norm in str(it.get("displayAlias") or "").lower()
                    or q_norm in str(it.get("sourceSystemId") or "").lower()
                    or q_norm in str(it.get("currentDepartmentId") or "").lower()
                    or q_norm in str(it.get("currentDepartmentName") or "").lower()
                    or any(q_norm in str(d).lower() for d in (it.get("departmentsInRange") or []))
                    or any(q_norm in str(n).lower() for n in (it.get("departmentsInRangeNames") or {}).values())
                ]
            items.sort(key=lambda x: (-int(x["executions"]), -int(x["activeInstallations"]), str(x["accountId"])))
            total = len(items)
            safe_page = max(1, page)
            safe_size = max(1, min(page_size, 200))
            start = (safe_page - 1) * safe_size
            return {
                "items": items[start : start + safe_size],
                "total": total,
                "page": safe_page,
                "pageSize": safe_size,
                "timezone": tz,
            }

    def get_account_detail(
        self,
        scope: TenantScope,
        account_id: str,
        *,
        from_date: str | None = None,
        to_date: str | None = None,
        timezone: str = DEFAULT_REPORT_TIMEZONE,
        include_aliases: bool = False,
        include_devices: bool = False,
    ) -> dict[str, Any] | None:
        from_us, to_us, tz = _time_bounds(from_date, to_date, timezone)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM telemetry_accounts WHERE organization_id = ? AND account_id = ?"),
                (scope.organization_id, account_id),
            )
            meta = _row_dict(cur.fetchone())
            if not meta:
                return None

            dept_map = _load_dept_tree_map(cur, self.db, scope.organization_id)
            allowed_depts = _expand_allowed_depts(dept_map, scope)
            runs = self._query_runs(
                cur,
                org_id=scope.organization_id,
                from_us=from_us,
                to_us=to_us,
                account_id=account_id,
                allowed_depts=allowed_depts,
            )
            if allowed_depts is not None and not runs:
                # Restricted manager cannot probe an account with zero authorized facts (T45/T47)
                return None
            outcomes = self._query_outcomes(
                cur,
                org_id=scope.organization_id,
                from_us=from_us,
                to_us=to_us,
                account_id=account_id,
                allowed_depts=allowed_depts,
            )
            ost = self._compute_outcome_stats(outcomes)

            by_wf: dict[str, dict[str, Any]] = {}
            by_inst: dict[str, dict[str, Any]] = {}
            depts_in_range: set[str] = set()
            for r in runs:
                wf = str(r.get("workflow_id") or "unknown")
                wr = by_wf.setdefault(wf, {"workflowId": wf, "executions": 0, "errorRuns": 0})
                wr["executions"] += 1
                if int(r.get("error_count") or 0) > 0 or str(r.get("status")) == "failed":
                    wr["errorRuns"] += 1
                inst = str(r["installation_id"])
                ir = by_inst.setdefault(inst, {"installationId": inst, "executions": 0, "lastBusinessAt": None})
                ir["executions"] += 1
                if not ir["lastBusinessAt"] or str(r.get("started_at") or "") > str(ir["lastBusinessAt"]):
                    ir["lastBusinessAt"] = r.get("started_at")
                if r.get("business_department_id") and str(r.get("department_state")) == "resolved":
                    depts_in_range.add(str(r["business_department_id"]))

            if allowed_depts is None and include_devices:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT installation_id, last_observed_at FROM account_installations "
                        "WHERE organization_id = ? AND account_id = ?"
                    ),
                    (scope.organization_id, account_id),
                )
                for bi in cur.fetchall():
                    bd = _row_dict(bi)
                    iid = str(bd.get("installation_id") or "")
                    if iid and iid not in by_inst:
                        by_inst[iid] = {
                            "installationId": iid,
                            "executions": 0,
                            "lastBusinessAt": None,
                            "lastObservedAt": bd.get("last_observed_at"),
                        }

            cur.execute(
                self.db.adapt_sql(
                    "SELECT department_id, valid_from, valid_to, source, confidence, status "
                    "FROM account_department_history "
                    "WHERE organization_id = ? AND account_id = ? ORDER BY valid_from_us ASC"
                ),
                (scope.organization_id, account_id),
            )
            all_hist_rows = [_row_dict(hr) for hr in cur.fetchall()]
            if allowed_depts is not None:
                all_hist_rows = [h for h in all_hist_rows if h.get("department_id") and str(h["department_id"]) in allowed_depts]
            for h in all_hist_rows:
                hdid = h.get("department_id")
                h["department_name"] = str(dept_map.get(str(hdid), {}).get("name") or hdid) if hdid else None
            hist_rows = [h for h in all_hist_rows if str(h.get("status") or "active") != "reverted"]
            reverted_hist_rows = [h for h in all_hist_rows if str(h.get("status") or "") == "reverted"]

            cur_dept = meta.get("current_business_department_id")
            if allowed_depts is not None and cur_dept and str(cur_dept) not in allowed_depts:
                cur_dept = None
            cur_dept_name = str(dept_map.get(str(cur_dept), {}).get("name") or cur_dept) if cur_dept else None
            sorted_depts = sorted(depts_in_range)
            dept_names = {d: str(dept_map.get(d, {}).get("name") or d) for d in sorted_depts}
            short_alias = f"账号-{account_id.replace('acct_', '')[:6].upper()}"
            return {
                "accountId": account_id,
                "displayAlias": str(meta.get("display_alias") or short_alias) if include_aliases else short_alias,
                "sourceSystemId": meta.get("source_system_id"),
                "currentDepartmentId": cur_dept,
                "currentDepartmentName": cur_dept_name,
                "departmentsInRange": sorted_depts,
                "departmentsInRangeNames": dept_names,
                "activeInstallations": len(by_inst),
                "executions": len(runs),
                "verifiedRecords": ost["verifiedRecords"],
                "verifiedItemCount": ost["verifiedItemCount"],
                "uniqueOutcomes": ost["uniqueOutcomes"],
                "repeatedVerifications": ost["repeatedVerifications"],
                "dedupCapability": ost["dedupCapability"],
                "workflowBreakdown": sorted(by_wf.values(), key=lambda x: -int(x["executions"])),
                "departmentHistory": hist_rows,
                "revertedDepartmentHistory": reverted_hist_rows,
                "installations": (sorted(by_inst.values(), key=lambda x: -int(x["executions"])) if include_devices else []),
                "timezone": tz,
            }

    def get_department_tree(
        self,
        scope: TenantScope,
        *,
        from_date: str | None = None,
        to_date: str | None = None,
        timezone: str = DEFAULT_REPORT_TIMEZONE,
        source_system_id: str | None = None,
        include_descendants: bool = True,
    ) -> dict[str, Any]:
        from_us, to_us, tz = _time_bounds(from_date, to_date, timezone)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            dept_map = _load_dept_tree_map(cur, self.db, scope.organization_id)
            allowed_depts = _expand_allowed_depts(dept_map, scope)
            runs = self._query_runs(
                cur,
                org_id=scope.organization_id,
                from_us=from_us,
                to_us=to_us,
                source_system_id=source_system_id,
                allowed_depts=allowed_depts,
            )
            outcomes = self._query_outcomes(
                cur,
                org_id=scope.organization_id,
                from_us=from_us,
                to_us=to_us,
                source_system_id=source_system_id,
                allowed_depts=allowed_depts,
            )
            ost = self._compute_outcome_stats(outcomes)
            first_credit: dict[str, int] = ost["departmentFirstCredit"]

            direct_accts: dict[str, set[str]] = defaultdict(set)
            direct_execs: dict[str, int] = defaultdict(int)
            direct_insts: dict[str, set[str]] = defaultdict(set)
            unassigned_runs = 0
            conflict_runs = 0
            for r in runs:
                bd = r.get("business_department_id") if str(r.get("department_state")) == "resolved" else None
                if not bd:
                    if str(r.get("department_state")) == "conflict":
                        conflict_runs += 1
                    else:
                        unassigned_runs += 1
                    continue
                bdk = str(bd)
                direct_execs[bdk] += 1
                direct_insts[bdk].add(str(r["installation_id"]))
                if r.get("account_id") and str(r.get("account_state")) == "resolved":
                    direct_accts[bdk].add(str(r["account_id"]))

            # Include all departments in allowed_depts (or whole org if unrestricted)
            node_ids = sorted(dept_map.keys()) if allowed_depts is None else sorted(allowed_depts)
            nodes: list[dict[str, Any]] = []
            for did in node_ids:
                meta = dept_map.get(did, {"department_id": did, "name": did, "parent_department_id": None})
                scope_ids = _descendants_of(dept_map, did) if include_descendants else {did}
                if allowed_depts is not None:
                    scope_ids &= allowed_depts
                agg_accts: set[str] = set()
                agg_insts: set[str] = set()
                agg_execs = 0
                agg_first_credit = 0
                for sid in scope_ids:
                    agg_accts.update(direct_accts.get(sid, set()))
                    agg_insts.update(direct_insts.get(sid, set()))
                    agg_execs += direct_execs.get(sid, 0)
                    agg_first_credit += first_credit.get(sid, 0)
                nodes.append(
                    {
                        "departmentId": did,
                        "name": str(meta.get("name") or did),
                        "parentDepartmentId": meta.get("parent_department_id"),
                        "activeAccounts": len(agg_accts),
                        "activeInstallations": len(agg_insts),
                        "executions": agg_execs,
                        "uniqueOutcomesFirstCredit": agg_first_credit,
                        "directExecutions": direct_execs.get(did, 0),
                    }
                )
            return {
                "organizationId": scope.organization_id,
                "timezone": tz,
                "includeDescendants": include_descendants,
                "nodes": nodes,
                "unassignedRuns": unassigned_runs if allowed_depts is None else 0,
                "conflictRuns": conflict_runs if allowed_depts is None else 0,
                "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            }

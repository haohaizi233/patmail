"""Dual-backend repository for Phase 12.4 remote sync commands, leases, audits, and reconciliation."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

from app.core.database import Database
from app.domain.remote_sync import (
    DEFAULT_REMOTE_SYNC_POLICY,
    REMOTE_SYNC_DEFAULT_GLOBAL_CONCURRENCY,
    REMOTE_SYNC_DEFAULT_ORG_CONCURRENCY,
    REMOTE_SYNC_LARGE_SCOPE_THRESHOLD,
    REMOTE_SYNC_LEASE_SECONDS,
    REMOTE_SYNC_MAX_CREATE_PER_MINUTE,
    REMOTE_SYNC_MAX_OPEN_COMMANDS_PER_DEVICE,
    REMOTE_SYNC_MAX_TARGETS,
    REMOTE_SYNC_PREVIEW_TTL_SECONDS,
    TARGET_STATUS_LABELS_ZH,
    TERMINAL_TARGET_STATUSES,
    RemoteSyncError,
    aggregate_command_status,
    escape_csv_cell,
    mask_device_id,
    sha256_digest,
    validate_safe_reason,
)
from app.domain.timestamps import parse_rfc3339_utc
from app.security.auth import AuthPrincipal, TenantScope


def _now_utc() -> tuple[datetime, str, int]:
    dt = datetime.now(UTC)
    return dt, dt.isoformat().replace("+00:00", "Z"), int(dt.timestamp() * 1_000_000)


def _row_dict(row: Any) -> dict[str, Any]:
    return dict(row) if row is not None else {}


class RemoteSyncRepository:
    def __init__(self, db: Database) -> None:
        self.db = db

    def _audit(
        self,
        cur: Any,
        *,
        org_id: str,
        command_id: str,
        installation_id: str | None,
        event_kind: str,
        actor_type: str,
        actor_id: str | None,
        from_status: str | None = None,
        to_status: str | None = None,
        lease_generation: int | None = None,
        sync_session_id: str | None = None,
        reason_code: str | None = None,
        detail: dict[str, Any] | None = None,
    ) -> None:
        _dt, iso, us = _now_utc()
        cur.execute(
            self.db.adapt_sql(
                "INSERT INTO sync_command_events ("
                "event_id, organization_id, command_id, installation_id, event_kind, "
                "actor_type, actor_id, from_status, to_status, lease_generation, "
                "sync_session_id, reason_code, detail_json, created_at, created_at_us"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ),
            (
                f"sce_{uuid4().hex[:16]}",
                org_id,
                command_id,
                installation_id,
                event_kind,
                actor_type,
                actor_id,
                from_status,
                to_status,
                lease_generation,
                sync_session_id,
                reason_code,
                json.dumps(detail, ensure_ascii=False) if detail else None,
                iso,
                us,
            ),
        )

    def _get_org_remote_sync_policy(self, cur: Any, org_id: str) -> tuple[dict[str, Any], int]:
        cur.execute(
            self.db.adapt_sql(
                "SELECT policy_json, revision FROM telemetry_policy_versions "
                "WHERE organization_id = ? AND policy_id = 'enterprise-default' AND status = 'published' "
                "ORDER BY revision DESC LIMIT 1"
            ),
            (org_id,),
        )
        row = cur.fetchone()
        if not row:
            return dict(DEFAULT_REMOTE_SYNC_POLICY), 0
        rd = _row_dict(row)
        try:
            body = json.loads(str(rd.get("policy_json") or "{}"))
        except ValueError:
            body = {}
        raw_rs = body.get("remoteSync") if isinstance(body, dict) else None
        merged = dict(DEFAULT_REMOTE_SYNC_POLICY)
        if isinstance(raw_rs, dict):
            merged.update(raw_rs)
        return merged, int(rd.get("revision") or 0)

    def _resolve_target_candidates(
        self,
        cur: Any,
        principal: AuthPrincipal,
        target: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], list[dict[str, str]], int, int | None]:
        """Resolve authorized target installations, excluded items, unknown capability count, and estimated pending."""
        scope: TenantScope = principal.tenant_scope()
        kind = str(target.get("kind") or "")
        params: list[Any] = [principal.organization_id]
        clauses = ["organization_id = ?"]
        is_identity_target = kind in ("account", "accounts", "business_department")
        if scope.restrict_departments and not is_identity_target:
            if scope.department_ids:
                dp = ", ".join(["?"] * len(scope.department_ids))
                clauses.append(f"department_id IN ({dp})")
                params.extend(scope.department_ids)
            else:
                clauses.append("1 = 0")

        if kind == "single":
            ids = [str(x).strip() for x in (target.get("installationIds") or []) if str(x).strip()]
            if len(ids) != 1:
                raise RemoteSyncError(400, "INVALID_TARGET", "single 模式必须且只能指定一台终端")
            clauses.append("installation_id = ?")
            params.append(ids[0])
        elif kind == "selected":
            ids = sorted({str(x).strip() for x in (target.get("installationIds") or []) if str(x).strip()})
            if not ids:
                raise RemoteSyncError(400, "INVALID_TARGET", "selected 模式至少选择一台终端")
            ph = ", ".join(["?"] * len(ids))
            clauses.append(f"installation_id IN ({ph})")
            params.extend(ids)
        elif kind == "department":
            dept = str(target.get("departmentId") or "").strip()
            if not dept:
                raise RemoteSyncError(400, "INVALID_TARGET", "department 模式必须指定部门")
            clauses.append("department_id = ?")
            params.append(dept)
        elif kind == "extension_version":
            ver = str(target.get("extensionVersion") or "").strip()
            if not ver:
                raise RemoteSyncError(400, "INVALID_TARGET", "extension_version 模式必须指定扩展版本")
            clauses.append("extension_version = ?")
            params.append(ver)
        elif kind == "all_authorized":
            pass
        elif kind in ("account", "accounts", "business_department"):
            # Phase 12.5-R: resolve target installations strictly from verified resolved evidence.
            scope_by_inst: dict[str, list[dict[str, Any]]] = {}
            target_account_ids: set[str] = set()
            allowed_bdept_ids: set[str] = set()
            cur.execute(
                self.db.adapt_sql("SELECT department_id, parent_department_id FROM departments WHERE organization_id = ?"),
                (principal.organization_id,),
            )
            dept_children: dict[str, list[str]] = {}
            for dr in cur.fetchall():
                dd = _row_dict(dr)
                pid = dd.get("parent_department_id")
                if pid:
                    dept_children.setdefault(str(pid), []).append(str(dd["department_id"]))

            def _expand_depts(roots: list[str] | tuple[str, ...]) -> set[str]:
                out: set[str] = set()
                stack = [str(x).strip() for x in roots if str(x).strip()]
                while stack:
                    cur_d = stack.pop()
                    if cur_d in out:
                        continue
                    out.add(cur_d)
                    stack.extend(dept_children.get(cur_d, ()))
                return out

            manager_allowed_depts: set[str] | None = None
            if scope.restrict_departments:
                if not scope.department_ids or scope.department_ids == ("__denied__",):
                    return [], [], 0, None
                manager_allowed_depts = _expand_depts(scope.department_ids)

            if kind in ("account", "accounts"):
                raw_accts = [str(x).strip() for x in (target.get("accountIds") or []) if str(x).strip()]
                if not raw_accts:
                    raise RemoteSyncError(400, "INVALID_TARGET", f"{kind} 模式必须指定至少一个 accountId")
                if kind == "account" and len(raw_accts) != 1:
                    raise RemoteSyncError(400, "INVALID_TARGET", "account 模式只能指定一个 accountId")
                target_account_ids = set(raw_accts)
                ph_a = ", ".join(["?"] * len(target_account_ids))
                if manager_allowed_depts is not None:
                    if not manager_allowed_depts:
                        return [], [], 0, None
                    ph_md = ", ".join(["?"] * len(manager_allowed_depts))
                    cur.execute(
                        self.db.adapt_sql(
                            f"SELECT DISTINCT ea.installation_id, ea.subject_ref, ea.binding_version, ea.department_observation_ref "
                            f"FROM event_attributions ea "
                            f"JOIN department_observations dobs ON dobs.organization_id = ea.organization_id "
                            f"AND dobs.installation_id = ea.installation_id "
                            f"AND dobs.observation_ref = ea.department_observation_ref "
                            f"AND dobs.source_system_id = ea.source_system_id "
                            f"AND dobs.subject_ref = ea.subject_ref "
                            f"WHERE ea.organization_id = ? AND ea.account_state = 'resolved' "
                            f"AND ea.department_state = 'resolved' AND dobs.resolution_state = 'resolved' "
                            f"AND (dobs.binding_version IS NULL OR ea.binding_version IS NULL OR dobs.binding_version = ea.binding_version) "
                            f"AND ea.account_id IN ({ph_a}) "
                            f"AND ea.business_department_id IN ({ph_md}) "
                            f"AND dobs.resolved_department_id IN ({ph_md}) "
                            f"AND ea.subject_ref IS NOT NULL AND ea.department_observation_ref IS NOT NULL"
                        ),
                        tuple(
                            [
                                principal.organization_id,
                                *sorted(target_account_ids),
                                *sorted(manager_allowed_depts),
                                *sorted(manager_allowed_depts),
                            ]
                        ),
                    )
                    grouped_acct_refs: dict[tuple[str, str, int], set[str]] = {}
                    for ar in cur.fetchall():
                        ad = _row_dict(ar)
                        iid = str(ad["installation_id"])
                        sref = str(ad["subject_ref"])
                        bver = int(ad.get("binding_version") or 1)
                        dref = str(ad["department_observation_ref"])
                        grouped_acct_refs.setdefault((iid, sref, bver), set()).add(dref)
                    for (iid, sref, bver), drefs in sorted(grouped_acct_refs.items()):
                        if drefs:
                            scope_by_inst.setdefault(iid, []).append(
                                {
                                    "subjectRef": sref,
                                    "bindingVersion": bver,
                                    "departmentObservationRefs": sorted(drefs),
                                }
                            )
                else:
                    cur.execute(
                        self.db.adapt_sql(
                            f"SELECT installation_id, subject_ref, binding_version FROM account_subject_bindings "
                            f"WHERE organization_id = ? AND status = 'active' AND account_id IN ({ph_a}) "
                            f"ORDER BY installation_id ASC, subject_ref ASC"
                        ),
                        tuple([principal.organization_id, *sorted(target_account_ids)]),
                    )
                    for br in cur.fetchall():
                        bd = _row_dict(br)
                        iid = str(bd["installation_id"])
                        scope_by_inst.setdefault(iid, []).append(
                            {
                                "subjectRef": str(bd["subject_ref"]),
                                "bindingVersion": int(bd["binding_version"]),
                            }
                        )
            else:
                bdept = str(target.get("businessDepartmentId") or "").strip()
                if not bdept:
                    raise RemoteSyncError(400, "INVALID_TARGET", "business_department 模式必须指定 businessDepartmentId")
                include_desc = bool(target.get("includeDescendants", True))
                allowed_bdept_ids = _expand_depts([bdept]) if include_desc else {bdept}
                if manager_allowed_depts is not None:
                    allowed_bdept_ids &= manager_allowed_depts
                if not allowed_bdept_ids:
                    return [], [], 0, None

                ph_d = ", ".join(["?"] * len(allowed_bdept_ids))
                # Resolve ONLY verified resolved historical event/department observation clauses
                # joined with department_observations matching (org, inst, ref, source, subject, bindingVersion).
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT DISTINCT ea.installation_id, ea.subject_ref, ea.binding_version, ea.department_observation_ref "
                        f"FROM event_attributions ea "
                        f"JOIN department_observations dobs ON dobs.organization_id = ea.organization_id "
                        f"AND dobs.installation_id = ea.installation_id "
                        f"AND dobs.observation_ref = ea.department_observation_ref "
                        f"AND dobs.source_system_id = ea.source_system_id "
                        f"AND dobs.subject_ref = ea.subject_ref "
                        f"WHERE ea.organization_id = ? AND ea.account_state = 'resolved' "
                        f"AND ea.department_state = 'resolved' AND dobs.resolution_state = 'resolved' "
                        f"AND (dobs.binding_version IS NULL OR ea.binding_version IS NULL OR dobs.binding_version = ea.binding_version) "
                        f"AND ea.subject_ref IS NOT NULL AND ea.department_observation_ref IS NOT NULL "
                        f"AND ea.business_department_id IN ({ph_d}) "
                        f"AND dobs.resolved_department_id IN ({ph_d})"
                    ),
                    tuple([principal.organization_id, *sorted(allowed_bdept_ids), *sorted(allowed_bdept_ids)]),
                )
                grouped_refs: dict[tuple[str, str, int], set[str]] = {}
                for ar in cur.fetchall():
                    ad = _row_dict(ar)
                    iid = str(ad["installation_id"])
                    sref = str(ad["subject_ref"])
                    bver = int(ad.get("binding_version") or 1)
                    dref_raw = ad.get("department_observation_ref")
                    if not dref_raw:
                        continue
                    grouped_refs.setdefault((iid, sref, bver), set()).add(str(dref_raw))
                for (iid, sref, bver), drefs in sorted(grouped_refs.items()):
                    if not drefs:
                        continue
                    scope_by_inst.setdefault(iid, []).append(
                        {
                            "subjectRef": sref,
                            "bindingVersion": bver,
                            "departmentObservationRefs": sorted(drefs),
                        }
                    )

            if not scope_by_inst:
                return [], [], 0, None
            ph_i = ", ".join(["?"] * len(scope_by_inst))
            clauses.append(f"installation_id IN ({ph_i})")
            params.extend(sorted(scope_by_inst.keys()))
            cur.execute(
                self.db.adapt_sql(
                    "SELECT installation_id, department_id, extension_version, credential_revoked, "
                    "remote_sync_protocol_version, last_pending_count "
                    "FROM installations WHERE " + " AND ".join(clauses) + " ORDER BY installation_id ASC"
                ),
                tuple(params),
            )
            rows = [_row_dict(r) for r in cur.fetchall()]
            eligible_s: list[dict[str, Any]] = []
            excluded_s: list[dict[str, str]] = []
            unknown_cap_s = 0
            est_vals_s: list[int] = []
            for r in rows:
                iid = str(r["installation_id"])
                if int(r.get("credential_revoked") or 0) == 1:
                    excluded_s.append({"installationId": iid, "maskedInstallationId": mask_device_id(iid), "reason": "revoked"})
                    continue
                r["_identity_scope"] = {
                    "scopeVersion": 1,
                    "match": "any_clause",
                    "clauses": scope_by_inst.get(iid, []),
                }
                proto = r.get("remote_sync_protocol_version")
                if proto is None:
                    unknown_cap_s += 1
                elif int(proto) < 1:
                    excluded_s.append(
                        {"installationId": iid, "maskedInstallationId": mask_device_id(iid), "reason": "unsupported"}
                    )
                    continue
                eligible_s.append(r)
                if r.get("last_pending_count") is not None:
                    est_vals_s.append(int(r["last_pending_count"]))
            est_s = sum(est_vals_s) if (eligible_s and len(est_vals_s) == len(eligible_s)) else None
            return eligible_s, excluded_s, unknown_cap_s, est_s
        else:
            raise RemoteSyncError(400, "INVALID_TARGET_KIND", f"不支持的目标类型: {kind}")

        cur.execute(
            self.db.adapt_sql(
                "SELECT installation_id, department_id, extension_version, credential_revoked, "
                "remote_sync_protocol_version, last_pending_count "
                "FROM installations WHERE " + " AND ".join(clauses) + " ORDER BY installation_id ASC"
            ),
            tuple(params),
        )
        rows = [_row_dict(r) for r in cur.fetchall()]
        eligible: list[dict[str, Any]] = []
        excluded: list[dict[str, str]] = []
        unknown_cap = 0
        est_pending_vals: list[int] = []

        for r in rows:
            iid = str(r["installation_id"])
            if int(r.get("credential_revoked") or 0) == 1:
                excluded.append({"installationId": iid, "maskedInstallationId": mask_device_id(iid), "reason": "revoked"})
                continue
            proto = r.get("remote_sync_protocol_version")
            if proto is None:
                unknown_cap += 1
            elif int(proto) < 1:
                excluded.append({"installationId": iid, "maskedInstallationId": mask_device_id(iid), "reason": "unsupported"})
                continue
            eligible.append(r)
            if r.get("last_pending_count") is not None:
                est_pending_vals.append(int(r["last_pending_count"]))

        if kind in ("single", "selected"):
            found_ids = {str(r["installation_id"]) for r in rows}
            for req_id in target.get("installationIds") or []:
                rid = str(req_id).strip()
                if rid and rid not in found_ids:
                    excluded.append(
                        {"installationId": rid, "maskedInstallationId": mask_device_id(rid), "reason": "out_of_scope_or_missing"}
                    )

        est_pending = sum(est_pending_vals) if (eligible and len(est_pending_vals) == len(eligible)) else None
        return eligible, excluded, unknown_cap, est_pending

    def _validate_filter(self, event_filter: dict[str, Any]) -> dict[str, Any]:
        occ_from = event_filter.get("occurredFrom")
        occ_to = event_filter.get("occurredTo")
        if occ_from:
            try:
                _d, occ_from, f_us = parse_rfc3339_utc(str(occ_from))
            except ValueError as exc:
                raise RemoteSyncError(400, "INVALID_FILTER_TIME", "occurredFrom 必须是合法 RFC3339 UTC 时间") from exc
        else:
            f_us = None
        if occ_to:
            try:
                _d, occ_to, t_us = parse_rfc3339_utc(str(occ_to))
            except ValueError as exc:
                raise RemoteSyncError(400, "INVALID_FILTER_TIME", "occurredTo 必须是合法 RFC3339 UTC 时间") from exc
        else:
            t_us = None
        if f_us is not None and t_us is not None and t_us <= f_us:
            raise RemoteSyncError(400, "INVALID_FILTER_RANGE", "occurredTo 必须晚于 occurredFrom（半开区间）")
        wf_ids = sorted({str(w).strip() for w in (event_filter.get("workflowIds") or []) if str(w).strip()})
        return {
            "occurredFrom": occ_from,
            "occurredTo": occ_to,
            "timezone": str(event_filter.get("timezone") or "Asia/Shanghai"),
            "workflowIds": wf_ids,
        }

    def preview_command(self, principal: AuthPrincipal, payload: dict[str, Any]) -> dict[str, Any]:
        reason = validate_safe_reason(str(payload.get("reason") or ""))
        cmd_type = str(payload.get("type") or "")
        target = dict(payload.get("target") or {})
        norm_filter = self._validate_filter(dict(payload.get("filter") or {}))
        ttl_minutes = int(payload.get("ttlMinutes") or 240)
        now_dt, now_iso, _now_us = _now_utc()
        exp_dt = now_dt + timedelta(seconds=REMOTE_SYNC_PREVIEW_TTL_SECONDS)
        exp_iso = exp_dt.isoformat().replace("+00:00", "Z")
        exp_us = int(exp_dt.timestamp() * 1_000_000)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            eligible, excluded, unknown_cap, est_pending = self._resolve_target_candidates(cur, principal, target)
            target_ids = [str(r["installation_id"]) for r in eligible]
            req_digest = sha256_digest(
                {
                    "type": cmd_type,
                    "target": target,
                    "filter": norm_filter,
                    "targetIds": target_ids,
                }
            )
            preview_ver = f"prv_{uuid4().hex[:16]}"
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO sync_command_previews ("
                    "preview_version, organization_id, actor_id, command_type, target_json, filter_json, "
                    "target_ids_json, excluded_json, target_count, unknown_capability_count, "
                    "estimated_pending_events, request_digest, created_at, expires_at, expires_at_us"
                    ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    preview_ver,
                    principal.organization_id,
                    principal.actor_id,
                    cmd_type,
                    json.dumps(target, ensure_ascii=False),
                    json.dumps(norm_filter, ensure_ascii=False),
                    json.dumps(target_ids, ensure_ascii=False),
                    json.dumps(excluded, ensure_ascii=False),
                    len(target_ids),
                    unknown_cap,
                    est_pending,
                    req_digest,
                    now_iso,
                    exp_iso,
                    exp_us,
                ),
            )
        return {
            "previewVersion": preview_ver,
            "type": cmd_type,
            "target": target,
            "filter": norm_filter,
            "reason": reason,
            "ttlMinutes": ttl_minutes,
            "targetCount": len(target_ids),
            "excludedCount": len(excluded),
            "excluded": excluded[:50],
            "unknownCapabilityCount": unknown_cap,
            "estimatedPendingEvents": est_pending,
            "requiresLargeScopeConfirm": len(target_ids) >= REMOTE_SYNC_LARGE_SCOPE_THRESHOLD
            or target.get("kind") == "all_authorized",
            "expiresAt": exp_iso,
            "filterExclusionNote": (
                "已按指定工作流过滤，没有工作流归属的全局/系统事件将被排除" if norm_filter["workflowIds"] else None
            ),
            "deliveryNotice": "终端下次空闲检查（默认每 30 分钟且空闲满 120 秒）时领取，浏览器关闭或设备离线会延迟",
        }

    def create_command(
        self,
        principal: AuthPrincipal,
        payload: dict[str, Any],
        idempotency_key: str,
    ) -> dict[str, Any]:
        idem = idempotency_key.strip()
        if not idem or len(idem) > 128:
            raise RemoteSyncError(400, "MISSING_IDEMPOTENCY_KEY", "必须提供有效的 Idempotency-Key 请求头")
        reason = validate_safe_reason(str(payload.get("reason") or ""))
        cmd_type = str(payload.get("type") or "")
        target = dict(payload.get("target") or {})
        norm_filter = self._validate_filter(dict(payload.get("filter") or {}))
        ttl_minutes = max(5, min(int(payload.get("ttlMinutes") or 240), 1440))
        preview_ver = str(payload.get("previewVersion") or "").strip()
        priority = int(payload.get("priority") or 100)
        confirm_large = bool(payload.get("confirmLargeScope"))
        req_digest = sha256_digest(
            {
                "type": cmd_type,
                "target": target,
                "filter": norm_filter,
                "reason": reason,
                "ttlMinutes": ttl_minutes,
                "previewVersion": preview_ver,
            }
        )

        now_dt, now_iso, now_us = _now_utc()
        exp_dt = now_dt + timedelta(minutes=ttl_minutes)
        exp_iso = exp_dt.isoformat().replace("+00:00", "Z")
        exp_us = int(exp_dt.timestamp() * 1_000_000)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            # 1. Idempotency check
            cur.execute(
                self.db.adapt_sql(
                    "SELECT command_id, request_digest FROM sync_commands WHERE organization_id = ? AND idempotency_key = ?"
                ),
                (principal.organization_id, idem),
            )
            existing = cur.fetchone()
            if existing:
                ex = _row_dict(existing)
                if ex.get("request_digest") != req_digest:
                    raise RemoteSyncError(409, "IDEMPOTENCY_KEY_CONFLICT", "相同 Idempotency-Key 携带了不同请求内容")
                return self._get_command_detail_in_tx(cur, principal.organization_id, str(ex["command_id"]), replayed=True)

            # 1b. Organization-level command creation rate limit (per minute)
            cur.execute(
                self.db.adapt_sql("SELECT COUNT(*) AS cnt FROM sync_commands WHERE organization_id = ? AND created_at_us >= ?"),
                (principal.organization_id, now_us - 60_000_000),
            )
            recent_created = int(_row_dict(cur.fetchone()).get("cnt") or 0)
            if recent_created >= REMOTE_SYNC_MAX_CREATE_PER_MINUTE:
                raise RemoteSyncError(
                    429,
                    "COMMAND_CREATE_RATE_LIMIT",
                    f"创建任务过于频繁，每分钟最多允许 {REMOTE_SYNC_MAX_CREATE_PER_MINUTE} 次",
                    {"retryAfterSeconds": 60},
                )

            # 2. Verify preview snapshot & target drift
            cur.execute(
                self.db.adapt_sql("SELECT * FROM sync_command_previews WHERE preview_version = ? AND organization_id = ?"),
                (preview_ver, principal.organization_id),
            )
            prv_row = cur.fetchone()
            if not prv_row:
                raise RemoteSyncError(409, "PREVIEW_NOT_FOUND", "预览版本不存在或已失效，请重新预览")
            prv = _row_dict(prv_row)
            if int(prv.get("expires_at_us") or 0) < now_us:
                raise RemoteSyncError(409, "PREVIEW_EXPIRED", "预览已过期，请重新预览")

            eligible, _excluded, _unknown_cap, _est = self._resolve_target_candidates(cur, principal, target)
            if len(eligible) > REMOTE_SYNC_MAX_TARGETS:
                raise RemoteSyncError(400, "TARGET_LIMIT_EXCEEDED", f"单次任务最多允许 {REMOTE_SYNC_MAX_TARGETS} 台终端")
            if len(eligible) == 0:
                raise RemoteSyncError(400, "NO_ELIGIBLE_TARGETS", "当前授权范围内没有可下发的终端")
            cur_ids = [str(r["installation_id"]) for r in eligible]
            prv_ids = json.loads(str(prv.get("target_ids_json") or "[]"))
            if cur_ids != prv_ids or str(prv.get("command_type")) != cmd_type:
                raise RemoteSyncError(409, "PREVIEW_STALE_OR_CHANGED", "目标名单或任务类型已变化，请重新预览")

            if (
                len(cur_ids) >= REMOTE_SYNC_LARGE_SCOPE_THRESHOLD or target.get("kind") == "all_authorized"
            ) and not confirm_large:
                raise RemoteSyncError(400, "LARGE_SCOPE_CONFIRM_REQUIRED", "大范围或全组织任务必须显式确认 confirmLargeScope")

            # Enforce per-device open command cap
            ph = ", ".join(["?"] * len(cur_ids))
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT installation_id, COUNT(*) AS cnt FROM sync_command_targets "
                    f"WHERE organization_id = ? AND installation_id IN ({ph}) "
                    "AND status IN ('queued', 'leased', 'running', 'paused_busy', 'retry_wait') "
                    "GROUP BY installation_id"
                ),
                tuple([principal.organization_id, *cur_ids]),
            )
            overloaded = [
                str(r["installation_id"])
                for r in cur.fetchall()
                if int(r["cnt"] or 0) >= REMOTE_SYNC_MAX_OPEN_COMMANDS_PER_DEVICE
            ]
            if overloaded:
                raise RemoteSyncError(
                    429,
                    "DEVICE_OPEN_COMMAND_LIMIT",
                    f"部分终端未结束任务已达上限 ({REMOTE_SYNC_MAX_OPEN_COMMANDS_PER_DEVICE})",
                    {"overloadedCount": len(overloaded)},
                )

            _policy, pol_rev = self._get_org_remote_sync_policy(cur, principal.organization_id)
            command_id = f"cmd_{uuid4().hex[:16]}"
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO sync_commands ("
                    "command_id, organization_id, parent_command_id, command_type, protocol_version, "
                    "target_snapshot_json, filter_snapshot_json, created_by, created_by_role, reason, "
                    "priority, ttl_minutes, issued_at, issued_at_us, expires_at, expires_at_us, "
                    "idempotency_key, request_digest, policy_revision, frozen_target_count, created_at_us"
                    ") VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    command_id,
                    principal.organization_id,
                    None,
                    cmd_type,
                    json.dumps(target, ensure_ascii=False),
                    json.dumps(norm_filter, ensure_ascii=False),
                    principal.actor_id,
                    principal.primary_role,
                    reason,
                    priority,
                    ttl_minutes,
                    now_iso,
                    now_us,
                    exp_iso,
                    exp_us,
                    idem,
                    req_digest,
                    pol_rev,
                    len(eligible),
                    now_us,
                ),
            )
            for inst in eligible:
                iid = str(inst["installation_id"])
                proto = inst.get("remote_sync_protocol_version")
                init_status = "queued" if (proto is None or int(proto) >= 1) else "unsupported"
                id_scope_json = (
                    json.dumps(inst["_identity_scope"], ensure_ascii=False) if inst.get("_identity_scope") is not None else None
                )
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO sync_command_targets ("
                        "organization_id, command_id, installation_id, department_id, extension_version, "
                        "protocol_version, status, identity_scope_json, updated_at, updated_at_us"
                        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                    ),
                    (
                        principal.organization_id,
                        command_id,
                        iid,
                        inst.get("department_id"),
                        inst.get("extension_version"),
                        int(proto) if proto is not None else None,
                        init_status,
                        id_scope_json,
                        now_iso,
                        now_us,
                    ),
                )
            self._audit(
                cur,
                org_id=principal.organization_id,
                command_id=command_id,
                installation_id=None,
                event_kind="command_created",
                actor_type="admin",
                actor_id=principal.actor_id,
                to_status="queued",
                detail={"type": cmd_type, "frozenTargetCount": len(eligible), "reason": reason},
            )
            return self._get_command_detail_in_tx(cur, principal.organization_id, command_id)

    def _reclaim_expired_leases_in_tx(self, cur: Any, org_id: str, now_iso: str, now_us: int) -> None:
        # Clean global concurrency slots first
        cur.execute(
            self.db.adapt_sql("DELETE FROM sync_global_leases WHERE expires_at_us <= ?"),
            (now_us,),
        )
        # Expire commands past TTL for non-terminal targets
        cur.execute(
            self.db.adapt_sql(
                "SELECT t.command_id, t.installation_id, t.status, t.lease_generation "
                "FROM sync_command_targets t "
                "JOIN sync_commands c ON c.command_id = t.command_id AND c.organization_id = t.organization_id "
                "WHERE t.organization_id = ? AND c.expires_at_us <= ? "
                "AND t.status IN ('queued', 'leased', 'running', 'paused_busy', 'retry_wait')"
            ),
            (org_id, now_us),
        )
        for raw in cur.fetchall():
            r = _row_dict(raw)
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE sync_command_targets SET status = 'expired', lease_until = NULL, lease_until_us = NULL, "
                    "updated_at = ?, updated_at_us = ?, terminal_at = ? "
                    "WHERE organization_id = ? AND command_id = ? AND installation_id = ?"
                ),
                (now_iso, now_us, now_iso, org_id, r["command_id"], r["installation_id"]),
            )
            self._audit(
                cur,
                org_id=org_id,
                command_id=str(r["command_id"]),
                installation_id=str(r["installation_id"]),
                event_kind="target_expired",
                actor_type="system",
                actor_id="lease-reaper",
                from_status=str(r["status"]),
                to_status="expired",
                lease_generation=int(r["lease_generation"] or 0),
            )
        # Reclaim active targets whose lease expired (command still valid)
        cur.execute(
            self.db.adapt_sql(
                "SELECT command_id, installation_id, status, lease_generation FROM sync_command_targets "
                "WHERE organization_id = ? AND status IN ('leased', 'running') AND lease_until_us IS NOT NULL AND lease_until_us <= ?"
            ),
            (org_id, now_us),
        )
        for raw in cur.fetchall():
            r = _row_dict(raw)
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE sync_command_targets SET status = 'retry_wait', wait_reason = 'lease_expired', "
                    "lease_until = NULL, lease_until_us = NULL, updated_at = ?, updated_at_us = ? "
                    "WHERE organization_id = ? AND command_id = ? AND installation_id = ?"
                ),
                (now_iso, now_us, org_id, r["command_id"], r["installation_id"]),
            )
            self._audit(
                cur,
                org_id=org_id,
                command_id=str(r["command_id"]),
                installation_id=str(r["installation_id"]),
                event_kind="lease_reclaimed",
                actor_type="system",
                actor_id="lease-reaper",
                from_status=str(r["status"]),
                to_status="retry_wait",
                lease_generation=int(r["lease_generation"] or 0),
                reason_code="lease_expired",
            )

    def _update_installation_activity(
        self,
        cur: Any,
        org_id: str,
        inst_id: str,
        now_iso: str,
        now_us: int,
        protocol_version: int | None = None,
        activity: dict[str, Any] | None = None,
    ) -> None:
        sets = ["last_poll_at = ?", "last_poll_at_us = ?"]
        params: list[Any] = [now_iso, now_us]
        if protocol_version is not None:
            sets.append("remote_sync_protocol_version = ?")
            params.append(protocol_version)
        if isinstance(activity, dict):
            sets.append("last_activity_state = ?")
            params.append(str(activity.get("businessState") or "UNKNOWN"))
            sets.append("last_activity_reported_at = ?")
            params.append(str(activity.get("observedAt") or now_iso))
            sets.append("last_activity_reported_at_us = ?")
            params.append(now_us)
            sets.append("last_sync_state = ?")
            params.append(str(activity.get("syncState") or "IDLE"))
            if activity.get("pendingCount") is not None:
                sets.append("last_pending_count = ?")
                params.append(int(activity["pendingCount"]))
                sets.append("last_pending_sampled_at = ?")
                params.append(str(activity.get("pendingSampledAt") or now_iso))
            if activity.get("ackRetentionMs") is not None:
                sets.append("ack_retention_ms = ?")
                params.append(int(activity["ackRetentionMs"]))
        params.extend([org_id, inst_id])
        cur.execute(
            self.db.adapt_sql(f"UPDATE installations SET {', '.join(sets)} WHERE organization_id = ? AND installation_id = ?"),
            tuple(params),
        )

    def claim_command(
        self,
        inst: dict[str, Any],
        payload: dict[str, Any],
        *,
        global_concurrency_cap: int = REMOTE_SYNC_DEFAULT_GLOBAL_CONCURRENCY,
        org_concurrency_cap: int = REMOTE_SYNC_DEFAULT_ORG_CONCURRENCY,
    ) -> dict[str, Any] | None:
        org_id = str(inst["organization_id"])
        inst_id = str(inst["installation_id"])
        claim_req_id = str(payload["claimRequestId"])
        proto_ver = int(payload.get("protocolVersion") or 1)
        supported_types = [str(x) for x in (payload.get("supportedCommandTypes") or ["FLUSH_PENDING"])]
        activity = payload.get("activity")
        now_dt, now_iso, now_us = _now_utc()

        with self.db.transaction() as conn:
            cur = conn.cursor()
            self._reclaim_expired_leases_in_tx(cur, org_id, now_iso, now_us)
            self._update_installation_activity(cur, org_id, inst_id, now_iso, now_us, proto_ver, activity)

            # Check org remoteSync policy toggle
            policy, pol_rev = self._get_org_remote_sync_policy(cur, org_id)
            if not bool(policy.get("enabled", False)):
                return None

            # Idempotent replay check: lost claim response returns existing active lease
            cur.execute(
                self.db.adapt_sql(
                    "SELECT t.*, c.command_type, c.filter_snapshot_json, c.issued_at, c.expires_at, c.expires_at_us, c.protocol_version AS cmd_proto "
                    "FROM sync_command_targets t "
                    "JOIN sync_commands c ON c.command_id = t.command_id AND c.organization_id = t.organization_id "
                    "WHERE t.organization_id = ? AND t.installation_id = ? AND t.claim_request_id = ? "
                    "AND t.status IN ('leased', 'running') AND c.cancelled_at IS NULL AND c.expires_at_us > ? LIMIT 1"
                ),
                (org_id, inst_id, claim_req_id, now_us),
            )
            replay_row = cur.fetchone()
            if replay_row:
                return self._build_claim_response(_row_dict(replay_row), pol_rev)

            # Refuse second active command on same device
            cur.execute(
                self.db.adapt_sql(
                    "SELECT 1 FROM sync_command_targets WHERE organization_id = ? AND installation_id = ? "
                    "AND status IN ('leased', 'running') LIMIT 1"
                ),
                (org_id, inst_id),
            )
            if cur.fetchone():
                return None

            # Check DB-backed global & org concurrency slots (multi-process safe)
            cur.execute(
                self.db.adapt_sql("SELECT COUNT(*) AS cnt FROM sync_global_leases WHERE expires_at_us > ?"),
                (now_us,),
            )
            g_cnt = int(_row_dict(cur.fetchone()).get("cnt") or 0)
            if g_cnt >= global_concurrency_cap:
                raise RemoteSyncError(429, "GLOBAL_CONCURRENCY_LIMIT", "全局并发已达上限，请稍后重试", {"retryAfterSeconds": 60})
            cur.execute(
                self.db.adapt_sql(
                    "SELECT COUNT(*) AS cnt FROM sync_global_leases WHERE organization_id = ? AND expires_at_us > ?"
                ),
                (org_id, now_us),
            )
            o_cnt = int(_row_dict(cur.fetchone()).get("cnt") or 0)
            if o_cnt >= org_concurrency_cap:
                raise RemoteSyncError(429, "ORG_CONCURRENCY_LIMIT", "组织并发已达上限，请稍后重试", {"retryAfterSeconds": 60})

            # Pick oldest highest-priority claimable command
            allowed_by_policy = set(policy.get("allowedCommandTypes") or ["FLUSH_PENDING"])

            # Mark queued targets explicitly unsupported when client lacks command type, protocol version,
            # or identity_scope_v1 capability for account/business_department scoped commands (T39).
            client_caps = {str(c).strip() for c in (payload.get("supportedCapabilities") or []) if str(c).strip()}
            cur.execute(
                self.db.adapt_sql(
                    "SELECT t.command_id, t.status, t.identity_scope_json, c.command_type, c.protocol_version AS cmd_proto "
                    "FROM sync_command_targets t "
                    "JOIN sync_commands c ON c.command_id = t.command_id AND c.organization_id = t.organization_id "
                    "WHERE t.organization_id = ? AND t.installation_id = ? "
                    "AND t.status = 'queued' AND c.cancelled_at IS NULL AND c.expires_at_us > ?"
                ),
                (org_id, inst_id, now_us),
            )
            for raw_q in cur.fetchall():
                q_row = _row_dict(raw_q)
                q_type = str(q_row.get("command_type") or "")
                q_proto = int(q_row.get("cmd_proto") or 1)
                needs_id_scope = bool(q_row.get("identity_scope_json"))
                lacks_cap = needs_id_scope and ("identity_scope_v1" not in client_caps)
                if q_type in allowed_by_policy and (q_type not in supported_types or q_proto > proto_ver or lacks_cap):
                    reason_c = "client_missing_identity_scope_v1" if lacks_cap else "client_unsupported_command_or_protocol"
                    cur.execute(
                        self.db.adapt_sql(
                            "UPDATE sync_command_targets SET status = 'unsupported', "
                            "wait_reason = ?, "
                            "last_contact_at = ?, last_contact_at_us = ?, "
                            "updated_at = ?, updated_at_us = ?, terminal_at = ? "
                            "WHERE organization_id = ? AND command_id = ? AND installation_id = ? AND status = 'queued'"
                        ),
                        (reason_c, now_iso, now_us, now_iso, now_us, now_iso, org_id, q_row["command_id"], inst_id),
                    )
                    if cur.rowcount > 0:
                        self._audit(
                            cur,
                            org_id=org_id,
                            command_id=str(q_row["command_id"]),
                            installation_id=inst_id,
                            event_kind="target_unsupported",
                            actor_type="device",
                            actor_id=inst_id,
                            from_status="queued",
                            to_status="unsupported",
                            reason_code=reason_c,
                            detail={
                                "commandType": q_type,
                                "requiredProtocol": q_proto,
                                "clientProtocol": proto_ver,
                                "needsIdentityScope": needs_id_scope,
                            },
                        )

            effective_types = [t for t in supported_types if t in allowed_by_policy]
            if not effective_types:
                return None
            ph = ", ".join(["?"] * len(effective_types))
            cur.execute(
                self.db.adapt_sql(
                    "SELECT t.*, c.command_type, c.filter_snapshot_json, c.issued_at, c.expires_at, c.expires_at_us, "
                    "c.protocol_version AS cmd_proto, c.priority, c.created_at_us "
                    "FROM sync_command_targets t "
                    "JOIN sync_commands c ON c.command_id = t.command_id AND c.organization_id = t.organization_id "
                    f"WHERE t.organization_id = ? AND t.installation_id = ? "
                    f"AND t.status IN ('queued', 'paused_busy', 'retry_wait') "
                    f"AND t.next_retry_at_us <= ? AND c.cancelled_at IS NULL AND c.expires_at_us > ? "
                    f"AND c.command_type IN ({ph}) "
                    "ORDER BY c.priority ASC, c.created_at_us ASC LIMIT 1"
                ),
                tuple([org_id, inst_id, now_us, now_us, *effective_types]),
            )
            cand_row = cur.fetchone()
            if not cand_row:
                return None
            cand = _row_dict(cand_row)
            cmd_id = str(cand["command_id"])
            prev_status = str(cand["status"])
            new_gen = int(cand.get("lease_generation") or 0) + 1
            new_attempt = int(cand.get("attempt") or 0) + 1
            cmd_exp_us = int(cand["expires_at_us"])
            lease_exp_us = min(now_us + REMOTE_SYNC_LEASE_SECONDS * 1_000_000, cmd_exp_us)
            lease_exp_iso = datetime.fromtimestamp(lease_exp_us / 1_000_000, tz=UTC).isoformat().replace("+00:00", "Z")

            cur.execute(
                self.db.adapt_sql(
                    "UPDATE sync_command_targets SET "
                    "status = 'leased', wait_reason = NULL, attempt = ?, lease_generation = ?, "
                    "lease_until = ?, lease_until_us = ?, claim_request_id = ?, "
                    "last_contact_at = ?, last_contact_at_us = ?, updated_at = ?, updated_at_us = ? "
                    "WHERE organization_id = ? AND command_id = ? AND installation_id = ? "
                    "AND status IN ('queued', 'paused_busy', 'retry_wait') AND lease_generation = ?"
                ),
                (
                    new_attempt,
                    new_gen,
                    lease_exp_iso,
                    lease_exp_us,
                    claim_req_id,
                    now_iso,
                    now_us,
                    now_iso,
                    now_us,
                    org_id,
                    cmd_id,
                    inst_id,
                    int(cand.get("lease_generation") or 0),
                ),
            )
            if cur.rowcount == 0:
                return None

            slot_key = f"{org_id}:{inst_id}"
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO sync_global_leases (slot_key, organization_id, installation_id, command_id, lease_generation, expires_at_us) "
                    "VALUES (?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT (slot_key) DO UPDATE SET "
                    "command_id = excluded.command_id, lease_generation = excluded.lease_generation, expires_at_us = excluded.expires_at_us"
                ),
                (slot_key, org_id, inst_id, cmd_id, new_gen, lease_exp_us),
            )
            self._audit(
                cur,
                org_id=org_id,
                command_id=cmd_id,
                installation_id=inst_id,
                event_kind="target_leased",
                actor_type="device",
                actor_id=inst_id,
                from_status=prev_status,
                to_status="leased",
                lease_generation=new_gen,
                detail={"attempt": new_attempt, "claimRequestId": claim_req_id},
            )
            cand["lease_generation"] = new_gen
            cand["attempt"] = new_attempt
            cand["lease_until"] = lease_exp_iso
            return self._build_claim_response(cand, pol_rev)

    def _build_claim_response(self, row: dict[str, Any], policy_rev: int) -> dict[str, Any]:
        flt = json.loads(str(row.get("filter_snapshot_json") or "{}"))
        id_scope_raw = row.get("identity_scope_json")
        if id_scope_raw:
            flt["identityScope"] = json.loads(str(id_scope_raw))
        return {
            "commandId": str(row["command_id"]),
            "type": str(row["command_type"]),
            "protocolVersion": int(row.get("cmd_proto") or 1),
            "filter": flt,
            "issuedAt": str(row["issued_at"]),
            "expiresAt": str(row["expires_at"]),
            "leaseGeneration": int(row["lease_generation"]),
            "leaseUntil": str(row["lease_until"]),
            "attempt": int(row["attempt"]),
            "policyRevision": policy_rev,
        }

    def validate_command_access_in_tx(
        self,
        cur: Any,
        *,
        org_id: str,
        inst_id: str,
        command_id: str,
        lease_generation: int | None,
        operation: str,
        now_us: int,
        now_iso: str,
        events: list[tuple[Any, dict[str, Any]]] | None = None,
        finish_digest: str | None = None,
    ) -> dict[str, Any]:
        """Shared transactional admission check for batch ingest, reconcile, progress, and finish.

        Locks sync_commands BEFORE sync_command_targets on PostgreSQL to match cancel_command
        and eliminate AB-BA deadlocks across concurrent workers.
        """
        cur.execute(
            self.db.adapt_sql("SELECT organization_id, credential_revoked FROM installations WHERE installation_id = ?"),
            (inst_id,),
        )
        inst_row = cur.fetchone()
        if not inst_row:
            raise RemoteSyncError(403, "DEVICE_REVOKED", "终端不存在或凭证已撤销")
        inst_d = _row_dict(inst_row)
        if str(inst_d.get("organization_id") or "") != org_id:
            raise RemoteSyncError(403, "COMMAND_ORG_MISMATCH", "终端组织与命令组织不一致")
        if int(inst_d.get("credential_revoked") or 0) == 1:
            raise RemoteSyncError(403, "DEVICE_REVOKED", "终端凭证已被撤销，拒绝远程同步操作")

        for_update = " FOR UPDATE" if self.db.is_postgres else ""
        cur.execute(
            self.db.adapt_sql(f"SELECT * FROM sync_commands WHERE organization_id = ? AND command_id = ?{for_update}"),
            (org_id, command_id),
        )
        cmd_row = cur.fetchone()
        if not cmd_row:
            raise RemoteSyncError(404, "COMMAND_NOT_FOUND", "命令不存在或无权访问")
        cmd = _row_dict(cmd_row)

        cur.execute(
            self.db.adapt_sql(
                f"SELECT * FROM sync_command_targets "
                f"WHERE organization_id = ? AND command_id = ? AND installation_id = ?{for_update}"
            ),
            (org_id, command_id, inst_id),
        )
        tgt_row = cur.fetchone()
        if not tgt_row:
            raise RemoteSyncError(404, "COMMAND_TARGET_NOT_FOUND", "命令目标不存在或无权访问")
        target = _row_dict(tgt_row)

        policy, _pol_rev = self._get_org_remote_sync_policy(cur, org_id)
        cmd_type = str(cmd.get("command_type") or "")
        allowed_types = set(policy.get("allowedCommandTypes") or [])
        policy_enabled = bool(policy.get("enabled", False)) and cmd_type in allowed_types

        if lease_generation is None or int(lease_generation) < 1:
            raise RemoteSyncError(400, "MISSING_LEASE_GENERATION", "必须提供合法的 leaseGeneration")
        gen = int(lease_generation)

        if operation == "finish":
            if target.get("finish_digest"):
                if finish_digest is not None and str(target["finish_digest"]) == finish_digest:
                    if int(target.get("lease_generation") or 0) == gen:
                        return {
                            "command": cmd,
                            "target": target,
                            "policy": policy,
                            "policyEnabled": policy_enabled,
                            "filter": json.loads(str(cmd.get("filter_snapshot_json") or "{}")),
                            "idempotentReplay": True,
                        }
                    raise RemoteSyncError(409, "STALE_LEASE_GENERATION", "租约代次已过期，拒绝覆盖终态")
                raise RemoteSyncError(409, "FINISH_CONTENT_CONFLICT", "同命令终态回执内容与已提交事实冲突")
            if int(target.get("lease_generation") or 0) != gen:
                raise RemoteSyncError(409, "STALE_LEASE_GENERATION", "租约代次已过期，拒绝覆盖终态")
            t_status = str(target.get("status") or "")
            if t_status in TERMINAL_TARGET_STATUSES:
                raise RemoteSyncError(409, "TARGET_ALREADY_TERMINAL", "目标已处于终态")
            if t_status not in ("leased", "running", "paused_busy"):
                raise RemoteSyncError(409, "TARGET_NOT_LEASED", "目标当前未持有有效租约")
            lease_until_us = target.get("lease_until_us")
            if lease_until_us is not None and int(lease_until_us) <= now_us:
                raise RemoteSyncError(409, "LEASE_EXPIRED", "当前租约已过期，请重新领取")
            return {
                "command": cmd,
                "target": target,
                "policy": policy,
                "policyEnabled": policy_enabled,
                "filter": json.loads(str(cmd.get("filter_snapshot_json") or "{}")),
                "idempotentReplay": False,
            }

        if int(target.get("lease_generation") or 0) != gen:
            raise RemoteSyncError(409, "STALE_LEASE_GENERATION", "租约代次已过期，请停止继续发送")

        t_status = str(target.get("status") or "")
        if operation == "progress":
            if t_status in TERMINAL_TARGET_STATUSES:
                raise RemoteSyncError(409, "TARGET_ALREADY_TERMINAL", "目标已处于终态，拒绝旧进度回退")
            if t_status not in ("leased", "running"):
                raise RemoteSyncError(409, "TARGET_NOT_LEASED", "目标当前未处于可执行租约状态")
            lease_until_us = target.get("lease_until_us")
            if lease_until_us is not None and int(lease_until_us) <= now_us:
                raise RemoteSyncError(409, "LEASE_EXPIRED", "当前租约已过期，请停止继续发送")
            return {
                "command": cmd,
                "target": target,
                "policy": policy,
                "policyEnabled": policy_enabled,
                "filter": json.loads(str(cmd.get("filter_snapshot_json") or "{}")),
                "idempotentReplay": False,
            }

        # Strict admission gates for ingest_batch & reconcile_page
        if cmd.get("cancelled_at") or t_status == "cancelled":
            raise RemoteSyncError(409, "COMMAND_CANCELLED", "命令已取消，拒绝接收新批次或对账请求")
        if t_status == "revoked":
            raise RemoteSyncError(403, "DEVICE_REVOKED", "目标终端已撤销")
        if t_status in TERMINAL_TARGET_STATUSES:
            raise RemoteSyncError(409, "TARGET_ALREADY_TERMINAL", "目标已处于终态，拒绝继续写入")
        if t_status not in ("leased", "running"):
            raise RemoteSyncError(409, "TARGET_NOT_LEASED", "目标当前未持有有效租约")
        if not policy_enabled:
            raise RemoteSyncError(409, "REMOTE_SYNC_POLICY_DISABLED", "远程同步策略已关闭或不允许该命令类型")
        if int(cmd["expires_at_us"]) <= now_us:
            raise RemoteSyncError(409, "COMMAND_EXPIRED", "命令已过期，拒绝继续写入")
        lease_until_us = target.get("lease_until_us")
        if lease_until_us is None or int(lease_until_us) <= now_us:
            raise RemoteSyncError(409, "LEASE_EXPIRED", "租约已过期，请重新领取后重试")
        if operation == "reconcile_page" and cmd_type != "RECONCILE_RETAINED":
            raise RemoteSyncError(400, "COMMAND_TYPE_MISMATCH", "仅 RECONCILE_RETAINED 命令支持对账接口")

        flt = json.loads(str(cmd.get("filter_snapshot_json") or "{}"))
        id_scope_raw = target.get("identity_scope_json")
        id_scope: dict[str, Any] | None = json.loads(str(id_scope_raw)) if id_scope_raw else None
        if id_scope is not None:
            flt["identityScope"] = id_scope

        def _matches_identity_clauses(
            subj_ref: str | None,
            bver: int | None,
            dept_obs_ref: str | None,
            attr_state: str | None,
            ev_us: int,
        ) -> bool:
            if id_scope is None:
                return True
            clauses_list = id_scope.get("clauses") or []
            if not clauses_list or not subj_ref:
                return False
            if attr_state in ("unknown", "conflict", "legacy"):
                return False
            for cl in clauses_list:
                if str(cl.get("subjectRef") or "") != subj_ref:
                    continue
                if cl.get("bindingVersion") is not None and int(cl["bindingVersion"]) != int(bver or -1):
                    continue
                drefs = cl.get("departmentObservationRefs")
                if drefs and (not dept_obs_ref or dept_obs_ref not in drefs):
                    continue
                if cl.get("fromInclusive") and ev_us < parse_rfc3339_utc(str(cl["fromInclusive"]))[2]:
                    continue
                if cl.get("toExclusive") and ev_us >= parse_rfc3339_utc(str(cl["toExclusive"]))[2]:
                    continue
                return True
            return False

        # Guard: when clause specifies departmentObservationRefs, verify ownership, binding_version, source, and resolved state.
        require_dept_obs = bool(
            id_scope and any(bool(cl.get("departmentObservationRefs")) for cl in (id_scope.get("clauses") or []))
        )

        def _verify_dept_obs_owner(
            sref: str,
            dref: str,
            bver: int | None,
            src: str | None,
            *,
            require_exists: bool,
        ) -> bool:
            cur.execute(
                self.db.adapt_sql(
                    "SELECT source_system_id, subject_ref, binding_version, resolution_state "
                    "FROM department_observations "
                    "WHERE organization_id = ? AND installation_id = ? AND observation_ref = ?"
                ),
                (org_id, inst_id, dref),
            )
            row = cur.fetchone()
            if not row:
                return not require_exists
            d = _row_dict(row)
            if str(d.get("subject_ref") or "") != sref:
                return False
            if str(d.get("resolution_state") or "") != "resolved":
                return False
            if src and d.get("source_system_id") and str(d["source_system_id"]).strip().lower() != src.strip().lower():
                return False
            return d.get("binding_version") is None or bver is None or int(d["binding_version"]) == int(bver)

        if operation == "ingest_batch" and events:
            f_from_us = parse_rfc3339_utc(str(flt["occurredFrom"]))[2] if flt.get("occurredFrom") else None
            f_to_us = parse_rfc3339_utc(str(flt["occurredTo"]))[2] if flt.get("occurredTo") else None
            allowed_wfs = set(flt.get("workflowIds") or [])
            for ev_obj, _raw in events:
                try:
                    _d, _c, ev_us = parse_rfc3339_utc(str(ev_obj.occurredAt))
                except ValueError as exc:
                    raise RemoteSyncError(400, "COMMAND_FILTER_SCOPE_VIOLATION", "事件时间无效，超出冻结过滤范围") from exc
                if (f_from_us is not None and ev_us < f_from_us) or (f_to_us is not None and ev_us >= f_to_us):
                    raise RemoteSyncError(
                        400, "COMMAND_FILTER_SCOPE_VIOLATION", f"事件 {ev_obj.eventId} 时间超出命令冻结过滤范围"
                    )
                ev_wf = ev_obj.workflow.workflowId if ev_obj.workflow else None
                if allowed_wfs and (not ev_wf or ev_wf not in allowed_wfs):
                    raise RemoteSyncError(
                        400, "COMMAND_FILTER_SCOPE_VIOLATION", f"事件 {ev_obj.eventId} 工作流超出命令冻结过滤范围"
                    )
                if id_scope is not None:
                    act = ev_obj.actor
                    sref_v = act.subjectRef if act else None
                    dref_v = act.departmentObservationRef if act else None
                    bver_v = act.bindingVersion if act else None
                    src_v = act.sourceSystemId if act else None
                    if not _matches_identity_clauses(
                        sref_v,
                        bver_v,
                        dref_v,
                        act.attributionState if act else None,
                        ev_us,
                    ) or (
                        sref_v
                        and dref_v
                        and not _verify_dept_obs_owner(sref_v, dref_v, bver_v, src_v, require_exists=require_dept_obs)
                    ):
                        raise RemoteSyncError(
                            400,
                            "COMMAND_IDENTITY_SCOPE_VIOLATION",
                            "批次包含超出命令授权账号或部门范围的事件",
                        )

        return {
            "command": cmd,
            "target": target,
            "policy": policy,
            "policyEnabled": policy_enabled,
            "filter": flt,
            "idempotentReplay": False,
        }

    def record_target_event_proof_in_tx(
        self,
        cur: Any,
        *,
        org_id: str,
        command_id: str,
        inst_id: str,
        event_id: str,
        source_kind: str,
        lease_generation: int,
        now_us: int,
    ) -> None:
        cur.execute(
            self.db.adapt_sql(
                "INSERT INTO sync_command_target_events ("
                "organization_id, command_id, installation_id, event_id, source_kind, lease_generation, recorded_at_us"
                ") VALUES (?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT (organization_id, command_id, installation_id, event_id, source_kind) DO NOTHING"
            ),
            (org_id, command_id, inst_id, event_id, source_kind, int(lease_generation), int(now_us)),
        )

    def report_progress(self, inst: dict[str, Any], command_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        org_id = str(inst["organization_id"])
        inst_id = str(inst["installation_id"])
        gen = int(payload["leaseGeneration"])
        attempt = int(payload["attempt"])
        seq = int(payload["progressSeq"])
        status = str(payload.get("status") or "running")
        now_dt, now_iso, now_us = _now_utc()

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            self._update_installation_activity(cur, org_id, inst_id, now_iso, now_us, None, payload.get("activity"))
            checked = self.validate_command_access_in_tx(
                cur,
                org_id=org_id,
                inst_id=inst_id,
                command_id=command_id,
                lease_generation=gen,
                operation="progress",
                now_us=now_us,
                now_iso=now_iso,
            )
            cur_t = checked["target"]
            cmd = checked["command"]
            policy_enabled = bool(checked["policyEnabled"])
            cancelled = bool(cmd.get("cancelled_at"))
            if attempt < int(cur_t["attempt"]) or (attempt == int(cur_t["attempt"]) and seq <= int(cur_t["last_progress_seq"])):
                return {
                    "ok": True,
                    "duplicate": True,
                    "cancelRequested": cancelled,
                    "policyDisabled": not policy_enabled,
                    "expired": int(cmd["expires_at_us"]) <= now_us,
                    "leaseUntil": cur_t.get("lease_until"),
                }

            cmd_exp_us = int(cmd["expires_at_us"])
            expired = cmd_exp_us <= now_us
            lease_exp_iso = cur_t.get("lease_until")
            lease_exp_us = int(cur_t.get("lease_until_us") or now_us)
            if payload.get("renewLease") and not expired and not cancelled and policy_enabled and status == "running":
                lease_exp_us = min(now_us + REMOTE_SYNC_LEASE_SECONDS * 1_000_000, cmd_exp_us)
                lease_exp_iso = datetime.fromtimestamp(lease_exp_us / 1_000_000, tz=UTC).isoformat().replace("+00:00", "Z")
                cur.execute(
                    self.db.adapt_sql("UPDATE sync_global_leases SET expires_at_us = ? WHERE slot_key = ?"),
                    (lease_exp_us, f"{org_id}:{inst_id}"),
                )
            if status in ("paused_busy", "retry_wait"):
                cur.execute(
                    self.db.adapt_sql("DELETE FROM sync_global_leases WHERE slot_key = ? AND lease_generation = ?"),
                    (f"{org_id}:{inst_id}", gen),
                )

            cur.execute(
                self.db.adapt_sql(
                    "UPDATE sync_command_targets SET "
                    "status = ?, wait_reason = ?, last_progress_seq = ?, lease_until = ?, lease_until_us = ?, "
                    "high_water_seq = COALESCE(?, high_water_seq), target_count = COALESCE(?, target_count), "
                    "accepted_count = ?, duplicate_count = ?, pending_count = ?, in_flight_count = ?, "
                    "quarantined_count = ?, dead_letter_count = ?, missing_count = ?, "
                    "sync_session_id = COALESCE(?, sync_session_id), last_error_code = COALESCE(?, last_error_code), "
                    "last_contact_at = ?, last_contact_at_us = ?, updated_at = ?, updated_at_us = ? "
                    "WHERE organization_id = ? AND command_id = ? AND installation_id = ? AND lease_generation = ?"
                ),
                (
                    status,
                    payload.get("waitReason"),
                    seq,
                    lease_exp_iso,
                    lease_exp_us,
                    payload.get("highWaterSeq"),
                    payload.get("targetCount"),
                    int(payload.get("acceptedCount") or 0),
                    int(payload.get("duplicateCount") or 0),
                    payload.get("pendingCount"),
                    payload.get("inFlightCount"),
                    int(payload.get("quarantinedCount") or 0),
                    int(payload.get("deadLetterCount") or 0),
                    int(payload.get("missingCount") or 0),
                    payload.get("syncSessionId"),
                    payload.get("lastErrorCode"),
                    now_iso,
                    now_us,
                    now_iso,
                    now_us,
                    org_id,
                    command_id,
                    inst_id,
                    gen,
                ),
            )
            self._audit(
                cur,
                org_id=org_id,
                command_id=command_id,
                installation_id=inst_id,
                event_kind="target_progress" if status == "running" else f"target_{status}",
                actor_type="device",
                actor_id=inst_id,
                from_status=str(cur_t["status"]),
                to_status=status,
                lease_generation=gen,
                sync_session_id=payload.get("syncSessionId"),
                reason_code=payload.get("waitReason") or payload.get("lastErrorCode"),
            )
        return {
            "ok": True,
            "duplicate": False,
            "cancelRequested": cancelled,
            "policyDisabled": not policy_enabled,
            "expired": expired,
            "leaseUntil": lease_exp_iso,
        }

    def finish_command(self, inst: dict[str, Any], command_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        org_id = str(inst["organization_id"])
        inst_id = str(inst["installation_id"])
        gen = int(payload["leaseGeneration"])
        result_status = str(payload["resultStatus"])
        reconcile_summary_in = payload.get("reconcileSummary") if isinstance(payload.get("reconcileSummary"), dict) else None
        finish_digest = sha256_digest(
            {
                "resultStatus": result_status,
                "targetCount": int(payload.get("targetCount") or 0),
                "acceptedCount": int(payload.get("acceptedCount") or 0),
                "duplicateCount": int(payload.get("duplicateCount") or 0),
                "pendingCount": int(payload.get("pendingCount") or 0),
                "inFlightCount": int(payload.get("inFlightCount") or 0),
                "quarantinedCount": int(payload.get("quarantinedCount") or 0),
                "deadLetterCount": int(payload.get("deadLetterCount") or 0),
                "missingCount": int(payload.get("missingCount") or 0),
                "syncSessionId": payload.get("syncSessionId"),
                "errorCode": payload.get("errorCode"),
                "waitReason": payload.get("waitReason"),
                "reconcileSummary": reconcile_summary_in,
            }
        )
        now_dt, now_iso, now_us = _now_utc()

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            self._update_installation_activity(cur, org_id, inst_id, now_iso, now_us, None, payload.get("activity"))
            checked = self.validate_command_access_in_tx(
                cur,
                org_id=org_id,
                inst_id=inst_id,
                command_id=command_id,
                lease_generation=gen,
                operation="finish",
                now_us=now_us,
                now_iso=now_iso,
                finish_digest=finish_digest,
            )
            cur_t = checked["target"]
            cmd = checked["command"]
            if checked.get("idempotentReplay"):
                return {
                    "ok": True,
                    "duplicate": True,
                    "status": str(cur_t["status"]),
                    "commandId": command_id,
                    "errorCode": cur_t.get("last_error_code"),
                }

            cmd_type = str(cmd.get("command_type") or "")
            target_count = int(payload.get("targetCount") or 0)
            accepted_count = int(payload.get("acceptedCount") or 0)
            duplicate_count = int(payload.get("duplicateCount") or 0)
            pending_count = int(payload.get("pendingCount") or 0)
            in_flight_count = int(payload.get("inFlightCount") or 0)
            quarantined_count = int(payload.get("quarantinedCount") or 0)
            dead_letter_count = int(payload.get("deadLetterCount") or 0)
            missing_count = int(payload.get("missingCount") or 0)
            error_code = payload.get("errorCode")
            reconcile_summary_out: dict[str, Any] | None = (
                dict(reconcile_summary_in) if reconcile_summary_in is not None else None
            )

            # Cancellation and expiration strictly override optimistic terminal claims
            if cmd.get("cancelled_at") and result_status in ("succeeded", "empty"):
                result_status = "cancelled"
                error_code = error_code or "COMMAND_CANCELLED"
            elif int(cmd["expires_at_us"]) <= now_us and result_status in ("succeeded", "empty"):
                result_status = "expired"
                error_code = error_code or "COMMAND_EXPIRED"

            if cmd_type == "FLUSH_PENDING":
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT COUNT(DISTINCT event_id) AS cnt FROM sync_command_target_events "
                        "WHERE organization_id = ? AND command_id = ? AND installation_id = ? "
                        "AND source_kind IN ('batch_accepted', 'batch_duplicate')"
                    ),
                    (org_id, command_id, inst_id),
                )
                verified_unique = int(_row_dict(cur.fetchone()).get("cnt") or 0)
                confirmed = accepted_count + duplicate_count
                unresolved = pending_count + in_flight_count + quarantined_count + dead_letter_count + missing_count

                if result_status == "succeeded":
                    if target_count == 0:
                        if unresolved == 0 and verified_unique == 0 and confirmed == 0:
                            result_status = "empty"
                            error_code = error_code or "EMPTY_TARGET_DECLARED_SUCCEEDED"
                        else:
                            result_status = "partial"
                            error_code = error_code or "NON_EMPTY_TARGET_ZERO_MISMATCH"
                    elif verified_unique == 0:
                        result_status = "failed"
                        error_code = error_code or "SERVER_BATCH_ZERO_ACCEPTED"
                    elif unresolved > 0:
                        result_status = "partial"
                        error_code = error_code or "INCOMPLETE_TARGETS_REMAINING"
                    elif verified_unique > confirmed:
                        result_status = "partial"
                        error_code = error_code or "SERVER_PROVED_EXCEEDS_CLIENT_CLAIMED"
                    elif confirmed != target_count:
                        result_status = "partial"
                        error_code = error_code or "COUNT_CONSERVATION_MISMATCH"
                    elif confirmed > verified_unique:
                        result_status = "failed"
                        error_code = error_code or "UNVERIFIED_COMPLETION_COUNT"
                elif result_status == "empty":
                    if quarantined_count > 0:
                        result_status = "partial"
                        error_code = error_code or "QUARANTINED_TARGET_DECLARED_EMPTY"
                    elif (
                        target_count > 0
                        or verified_unique > 0
                        or confirmed > 0
                        or pending_count > 0
                        or in_flight_count > 0
                        or dead_letter_count > 0
                        or missing_count > 0
                    ):
                        result_status = "partial"
                        error_code = error_code or "NON_EMPTY_DECLARED_EMPTY"

            elif cmd_type == "RECONCILE_RETAINED":
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT source_kind, event_id FROM sync_command_target_events "
                        "WHERE organization_id = ? AND command_id = ? AND installation_id = ?"
                    ),
                    (org_id, command_id, inst_id),
                )
                by_kind: dict[str, set[str]] = {}
                for pr in cur.fetchall():
                    pd = _row_dict(pr)
                    by_kind.setdefault(str(pd["source_kind"]), set()).add(str(pd["event_id"]))
                srv_existing_ids = by_kind.get("reconcile_existing", set())
                srv_missing_ids = by_kind.get("reconcile_missing", set())
                srv_unrec_ids = by_kind.get("reconcile_unrecoverable", set())
                srv_excl_ids = by_kind.get("reconcile_excluded", set())
                srv_batch_ids = by_kind.get("batch_accepted", set()) | by_kind.get("batch_duplicate", set())
                srv_recovered_ids = srv_missing_ids & srv_batch_ids
                srv_remaining_missing = len(srv_missing_ids - srv_recovered_ids)
                srv_scanned = len(srv_existing_ids | srv_missing_ids | srv_unrec_ids | srv_excl_ids)
                srv_existing = len(srv_existing_ids)
                srv_initial_missing = len(srv_missing_ids)
                srv_recovered = len(srv_recovered_ids)
                srv_unrecoverable = len(srv_unrec_ids)
                srv_excluded = len(srv_excl_ids)

                rec = reconcile_summary_in or {}
                claimed_scanned = int(rec.get("scannedCount") or target_count or 0)
                claimed_existing = int(rec.get("existingCount") or 0)
                claimed_initial_missing = int(
                    rec["initialMissingCount"]
                    if "initialMissingCount" in rec and rec["initialMissingCount"] is not None
                    else rec.get("missingRecoverableCount") or 0
                )
                claimed_recovered = int(
                    rec["recoveredCount"]
                    if "recoveredCount" in rec and rec["recoveredCount"] is not None
                    else int(rec.get("backfilledAcceptedCount") or 0) + int(rec.get("backfilledDuplicateCount") or 0)
                )
                claimed_remaining_missing = int(
                    rec["remainingMissingCount"]
                    if "remainingMissingCount" in rec and rec["remainingMissingCount"] is not None
                    else max(0, claimed_initial_missing - claimed_recovered, missing_count)
                )
                claimed_unrecoverable = int(
                    rec["unrecoverableCount"]
                    if "unrecoverableCount" in rec and rec["unrecoverableCount"] is not None
                    else int(rec.get("contentConflictCount") or 0)
                    + int(rec.get("evidenceInsufficientCount") or 0)
                    + int(rec.get("incompatibleVersionCount") or 0)
                )
                missing_count = max(missing_count, srv_remaining_missing)

                if result_status == "succeeded":
                    if srv_scanned == 0 and claimed_scanned == 0:
                        if rec.get("limitedRetentionNotice"):
                            result_status = "partial"
                            error_code = error_code or "ack_retention_zero_limited_scope"
                        else:
                            result_status = "empty"
                            error_code = error_code or "EMPTY_RECONCILE_DECLARED_SUCCEEDED"
                    elif (
                        srv_scanned == 0
                        or claimed_scanned > srv_scanned
                        or claimed_existing > srv_existing
                        or claimed_recovered > srv_recovered
                    ):
                        result_status = "failed"
                        error_code = error_code or "UNVERIFIED_RECONCILE_SUMMARY"
                    elif (
                        srv_remaining_missing > 0
                        or claimed_remaining_missing > 0
                        or missing_count > 0
                        or pending_count > 0
                        or in_flight_count > 0
                        or quarantined_count > 0
                        or dead_letter_count > 0
                    ):
                        result_status = "partial"
                        error_code = error_code or "RECONCILE_MISSING_REMAINING"
                    elif srv_unrecoverable > 0 or claimed_unrecoverable > 0:
                        result_status = "partial"
                        error_code = error_code or "RECONCILE_UNRECOVERABLE_ITEMS"
                    elif claimed_existing + claimed_recovered + srv_excluded < claimed_scanned:
                        result_status = "partial"
                        error_code = error_code or "COUNT_CONSERVATION_MISMATCH"

                if reconcile_summary_out is None:
                    reconcile_summary_out = {}
                reconcile_summary_out["serverVerified"] = {
                    "scannedCount": srv_scanned,
                    "existingCount": srv_existing,
                    "initialMissingCount": srv_initial_missing,
                    "recoveredCount": srv_recovered,
                    "remainingMissingCount": srv_remaining_missing,
                    "unrecoverableCount": srv_unrecoverable,
                    "excludedCount": srv_excluded,
                }

            cur.execute(
                self.db.adapt_sql("DELETE FROM sync_global_leases WHERE slot_key = ? AND lease_generation = ?"),
                (f"{org_id}:{inst_id}", gen),
            )
            is_terminal = result_status in TERMINAL_TARGET_STATUSES
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE sync_command_targets SET "
                    "status = ?, wait_reason = ?, high_water_seq = COALESCE(?, high_water_seq), "
                    "target_count = ?, accepted_count = ?, duplicate_count = ?, pending_count = ?, "
                    "in_flight_count = ?, quarantined_count = ?, dead_letter_count = ?, missing_count = ?, "
                    "reconcile_summary_json = ?, sync_session_id = COALESCE(?, sync_session_id), "
                    "last_error_code = ?, finish_digest = ?, last_contact_at = ?, last_contact_at_us = ?, "
                    "lease_until = NULL, lease_until_us = NULL, updated_at = ?, updated_at_us = ?, "
                    "terminal_at = CASE WHEN ? = 1 THEN ? ELSE terminal_at END "
                    "WHERE organization_id = ? AND command_id = ? AND installation_id = ? AND lease_generation = ?"
                ),
                (
                    result_status,
                    payload.get("waitReason"),
                    payload.get("highWaterSeq"),
                    target_count,
                    accepted_count,
                    duplicate_count,
                    pending_count,
                    in_flight_count,
                    quarantined_count,
                    dead_letter_count,
                    missing_count,
                    json.dumps(reconcile_summary_out, ensure_ascii=False) if reconcile_summary_out else None,
                    payload.get("syncSessionId"),
                    error_code,
                    finish_digest if is_terminal else None,
                    now_iso,
                    now_us,
                    now_iso,
                    now_us,
                    1 if is_terminal else 0,
                    now_iso,
                    org_id,
                    command_id,
                    inst_id,
                    gen,
                ),
            )
            self._audit(
                cur,
                org_id=org_id,
                command_id=command_id,
                installation_id=inst_id,
                event_kind="target_finished" if is_terminal else "target_paused",
                actor_type="device",
                actor_id=inst_id,
                from_status=str(cur_t["status"]),
                to_status=result_status,
                lease_generation=gen,
                sync_session_id=payload.get("syncSessionId"),
                reason_code=error_code or payload.get("waitReason"),
            )
        return {"ok": True, "duplicate": False, "status": result_status, "commandId": command_id, "errorCode": error_code}

    def reconcile_retained_page(self, inst: dict[str, Any], command_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Classify a page of retained event references strictly scoped to org + installation + command filter."""
        org_id = str(inst["organization_id"])
        inst_id = str(inst["installation_id"])
        gen = int(payload["leaseGeneration"])
        page_index = int(payload["pageIndex"])
        refs: list[dict[str, Any]] = list(payload.get("eventRefs") or [])
        now_dt, now_iso, now_us = _now_utc()

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            checked = self.validate_command_access_in_tx(
                cur,
                org_id=org_id,
                inst_id=inst_id,
                command_id=command_id,
                lease_generation=gen,
                operation="reconcile_page",
                now_us=now_us,
                now_iso=now_iso,
            )
            cur_t = checked["target"]
            cmd = checked["command"]
            flt = checked["filter"]
            f_from_us = parse_rfc3339_utc(str(flt["occurredFrom"]))[2] if flt.get("occurredFrom") else None
            f_to_us = parse_rfc3339_utc(str(flt["occurredTo"]))[2] if flt.get("occurredTo") else None
            allowed_wfs = set(flt.get("workflowIds") or [])
            rec_id_scope = flt.get("identityScope")
            if isinstance(rec_id_scope, dict):
                rec_clauses = rec_id_scope.get("clauses") or []
                for ref_item in refs:
                    r_sref = ref_item.get("subjectRef")
                    r_bver = ref_item.get("bindingVersion")
                    r_dref = ref_item.get("departmentObservationRef")
                    try:
                        _rd, _rc, r_us = parse_rfc3339_utc(str(ref_item.get("occurredAt") or ""))
                    except ValueError as exc:
                        raise RemoteSyncError(
                            400, "COMMAND_IDENTITY_SCOPE_VIOLATION", "对账引用缺少有效时间，超出授权范围"
                        ) from exc
                    matched_clause = False
                    if r_sref and rec_clauses:
                        for cl in rec_clauses:
                            if str(cl.get("subjectRef") or "") != str(r_sref):
                                continue
                            if cl.get("bindingVersion") is not None and int(cl["bindingVersion"]) != int(r_bver or -1):
                                continue
                            drefs = cl.get("departmentObservationRefs")
                            if drefs:
                                if not r_dref or str(r_dref) not in drefs:
                                    continue
                                cur.execute(
                                    self.db.adapt_sql(
                                        "SELECT subject_ref, binding_version, resolution_state "
                                        "FROM department_observations "
                                        "WHERE organization_id = ? AND installation_id = ? AND observation_ref = ?"
                                    ),
                                    (org_id, inst_id, str(r_dref)),
                                )
                                drow = cur.fetchone()
                                if not drow:
                                    continue
                                dd = _row_dict(drow)
                                if str(dd.get("subject_ref") or "") != str(r_sref):
                                    continue
                                if str(dd.get("resolution_state") or "") != "resolved":
                                    continue
                                if (
                                    dd.get("binding_version") is not None
                                    and r_bver is not None
                                    and int(dd["binding_version"]) != int(r_bver)
                                ):
                                    continue
                            if cl.get("fromInclusive") and r_us < parse_rfc3339_utc(str(cl["fromInclusive"]))[2]:
                                continue
                            if cl.get("toExclusive") and r_us >= parse_rfc3339_utc(str(cl["toExclusive"]))[2]:
                                continue
                            matched_clause = True
                            break
                    if not matched_clause:
                        raise RemoteSyncError(
                            400,
                            "COMMAND_IDENTITY_SCOPE_VIOLATION",
                            "对账引用包含超出命令授权账号或部门范围的记录",
                        )

            # Load active archive manifests to avoid resurrecting archived/purged data
            cur.execute(
                self.db.adapt_sql(
                    "SELECT range_from_us, range_to_us FROM retention_archive_manifests "
                    "WHERE organization_id = ? AND table_name = 'telemetry_events' AND status = 'active'"
                ),
                (org_id,),
            )
            archive_ranges = [(int(r["range_from_us"]), int(r["range_to_us"])) for r in cur.fetchall()]

            # Org retention cutoff (default 90 days if unspecified)
            retention_days = 90
            cur.execute(
                self.db.adapt_sql(
                    "SELECT policy_json FROM telemetry_policy_versions "
                    "WHERE organization_id = ? AND policy_id = 'enterprise-default' AND status = 'published' "
                    "ORDER BY revision DESC LIMIT 1"
                ),
                (org_id,),
            )
            pol_row = cur.fetchone()
            if pol_row:
                try:
                    pol_obj = json.loads(str(_row_dict(pol_row).get("policy_json") or "{}"))
                    ret_obj = pol_obj.get("retention") or {}
                    if isinstance(ret_obj.get("acknowledgedDays"), int) and ret_obj["acknowledgedDays"] >= 1:
                        retention_days = max(retention_days, int(ret_obj["acknowledgedDays"]))
                except ValueError:
                    pass
            retention_cutoff_us = now_us - retention_days * 86_400 * 1_000_000

            ev_ids = [str(r["eventId"]) for r in refs if r.get("eventId")]
            existing_map: dict[str, dict[str, Any]] = {}
            if ev_ids:
                ph = ", ".join(["?"] * len(ev_ids))
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT e.event_id, d.payload_sha256 AS event_digest "
                        f"FROM telemetry_events e "
                        f"LEFT JOIN telemetry_event_digests d ON d.event_id = e.event_id "
                        f"AND d.organization_id = e.organization_id AND d.installation_id = e.installation_id "
                        f"WHERE e.organization_id = ? AND e.installation_id = ? AND e.event_id IN ({ph})"
                    ),
                    tuple([org_id, inst_id, *ev_ids]),
                )
                for er in cur.fetchall():
                    d = _row_dict(er)
                    existing_map[str(d["event_id"])] = d

            # Load permanent rejection records for this device to avoid treating permanently rejected items as recoverable
            cur.execute(
                self.db.adapt_sql(
                    "SELECT workflow_id, reason_code, received_at_us FROM telemetry_rejected_events "
                    "WHERE organization_id = ? AND installation_id = ? AND permanent = 1"
                ),
                (org_id, inst_id),
            )
            rejected_by_wf: dict[str, list[int]] = {}
            for rej_row in cur.fetchall():
                rr = _row_dict(rej_row)
                r_wf = str(rr.get("workflow_id") or "")
                r_ts = rr.get("received_at_us")
                if r_ts is not None:
                    rejected_by_wf.setdefault(r_wf, []).append(int(r_ts))

            classifications: list[dict[str, str]] = []
            recoverable: list[str] = []
            counts: dict[str, int] = {
                "existing": 0,
                "missingRecoverable": 0,
                "contentConflict": 0,
                "archived": 0,
                "prunedByPolicy": 0,
                "previouslyRejected": 0,
                "incompatibleVersion": 0,
                "evidenceInsufficient": 0,
                "outOfFilter": 0,
            }

            seven_days_us = 7 * 86_400 * 1_000_000
            for item in refs:
                eid = str(item.get("eventId") or "")
                occ_raw = str(item.get("occurredAt") or "")
                wf_id = item.get("workflowId")
                digest = item.get("payloadDigest")
                schema_ver = item.get("schemaVersion")
                if schema_ver is not None and int(schema_ver) != 1:
                    classifications.append({"eventId": eid, "status": "incompatible_version"})
                    counts["incompatibleVersion"] += 1
                    continue
                try:
                    _d, _c, occ_us = parse_rfc3339_utc(occ_raw)
                except ValueError:
                    classifications.append({"eventId": eid, "status": "evidence_insufficient"})
                    counts["evidenceInsufficient"] += 1
                    continue

                if (f_from_us is not None and occ_us < f_from_us) or (f_to_us is not None and occ_us >= f_to_us):
                    classifications.append({"eventId": eid, "status": "out_of_filter"})
                    counts["outOfFilter"] += 1
                    continue
                if allowed_wfs and (not wf_id or wf_id not in allowed_wfs):
                    classifications.append({"eventId": eid, "status": "out_of_filter"})
                    counts["outOfFilter"] += 1
                    continue

                if eid in existing_map:
                    srv_digest = existing_map[eid].get("event_digest")
                    if digest and srv_digest and str(digest) != str(srv_digest):
                        classifications.append({"eventId": eid, "status": "content_conflict"})
                        counts["contentConflict"] += 1
                    else:
                        classifications.append({"eventId": eid, "status": "existing"})
                        counts["existing"] += 1
                    continue

                in_archive = any(a_from <= occ_us < a_to for a_from, a_to in archive_ranges)
                if in_archive:
                    classifications.append({"eventId": eid, "status": "archived"})
                    counts["archived"] += 1
                    continue

                if occ_us < retention_cutoff_us:
                    classifications.append({"eventId": eid, "status": "pruned_by_policy"})
                    counts["prunedByPolicy"] += 1
                    continue

                wf_rej_times = rejected_by_wf.get(str(wf_id or ""), [])
                if any(occ_us <= rt <= occ_us + seven_days_us for rt in wf_rej_times):
                    classifications.append({"eventId": eid, "status": "previously_rejected"})
                    counts["previouslyRejected"] += 1
                    continue

                # Proven absent inside active retention window with no archive/rejection covering it -> recoverable
                classifications.append({"eventId": eid, "status": "missing_recoverable"})
                recoverable.append(eid)
                counts["missingRecoverable"] += 1

            # Persist server-side reconciliation event proofs for finish_command verification.
            for cls_item in classifications:
                c_eid = cls_item["eventId"]
                c_st = cls_item["status"]
                if not c_eid:
                    continue
                if c_st == "existing":
                    src_kind = "reconcile_existing"
                elif c_st == "missing_recoverable":
                    src_kind = "reconcile_missing"
                elif c_st in ("content_conflict", "incompatible_version", "evidence_insufficient"):
                    src_kind = "reconcile_unrecoverable"
                else:
                    src_kind = "reconcile_excluded"
                self.record_target_event_proof_in_tx(
                    cur,
                    org_id=org_id,
                    command_id=command_id,
                    inst_id=inst_id,
                    event_id=c_eid,
                    source_kind=src_kind,
                    lease_generation=gen,
                    now_us=now_us,
                )

            self._audit(
                cur,
                org_id=org_id,
                command_id=command_id,
                installation_id=inst_id,
                event_kind="reconcile_page",
                actor_type="device",
                actor_id=inst_id,
                lease_generation=gen,
                detail={"pageIndex": page_index, "scanned": len(refs), "counts": counts},
            )
            return {
                "pageIndex": page_index,
                "scanned": len(refs),
                "counts": counts,
                "recoverableMissingEventIds": recoverable,
                "classifications": classifications,
                "cancelRequested": bool(cmd.get("cancelled_at")),
                "expired": int(cmd["expires_at_us"]) <= now_us,
                "leaseUntil": cur_t.get("lease_until"),
            }

    def cancel_command(self, principal: AuthPrincipal, command_id: str, reason: str) -> dict[str, Any]:
        clean_reason = validate_safe_reason(reason)
        _dt, now_iso, now_us = _now_utc()
        for_update = " FOR UPDATE" if self.db.is_postgres else ""
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(f"SELECT * FROM sync_commands WHERE organization_id = ? AND command_id = ?{for_update}"),
                (principal.organization_id, command_id),
            )
            cmd_row = cur.fetchone()
            if not cmd_row:
                raise RemoteSyncError(404, "COMMAND_NOT_FOUND", "命令不存在")
            cmd = _row_dict(cmd_row)
            if not cmd.get("cancelled_at"):
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE sync_commands SET cancelled_at = ?, cancelled_by = ?, cancel_reason = ? "
                        "WHERE organization_id = ? AND command_id = ?"
                    ),
                    (now_iso, principal.actor_id, clean_reason, principal.organization_id, command_id),
                )
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE sync_command_targets SET status = 'cancelled', wait_reason = 'admin_cancelled', "
                    "updated_at = ?, updated_at_us = ?, terminal_at = ? "
                    "WHERE organization_id = ? AND command_id = ? "
                    "AND status IN ('queued', 'paused_busy', 'retry_wait')"
                ),
                (now_iso, now_us, now_iso, principal.organization_id, command_id),
            )
            cancelled_queued = cur.rowcount
            self._audit(
                cur,
                org_id=principal.organization_id,
                command_id=command_id,
                installation_id=None,
                event_kind="command_cancelled",
                actor_type="admin",
                actor_id=principal.actor_id,
                to_status="cancelled",
                detail={"cancelledQueued": cancelled_queued, "reason": clean_reason},
            )
            return self._get_command_detail_in_tx(cur, principal.organization_id, command_id)

    def delete_command(self, principal: AuthPrincipal, command_id: str) -> dict[str, Any]:
        for_update = " FOR UPDATE" if self.db.is_postgres else ""
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT command_id FROM sync_commands WHERE organization_id = ? AND command_id = ?{for_update}"
                ),
                (principal.organization_id, command_id),
            )
            if not cur.fetchone():
                raise RemoteSyncError(404, "COMMAND_NOT_FOUND", "命令不存在")
            cur.execute(
                self.db.adapt_sql(
                    "SELECT COUNT(*) AS cnt FROM sync_command_targets "
                    "WHERE organization_id = ? AND command_id = ? AND status IN ('running', 'leased')"
                ),
                (principal.organization_id, command_id),
            )
            active_cnt = int(_row_dict(cur.fetchone()).get("cnt") or 0)
            if active_cnt > 0:
                raise RemoteSyncError(
                    409,
                    "COMMAND_ACTIVE_DELETE_BLOCKED",
                    "有终端正在同步中，请先取消任务并等待结束后再删除",
                )
            cur.execute(
                self.db.adapt_sql("DELETE FROM sync_command_events WHERE organization_id = ? AND command_id = ?"),
                (principal.organization_id, command_id),
            )
            cur.execute(
                self.db.adapt_sql("DELETE FROM sync_command_targets WHERE organization_id = ? AND command_id = ?"),
                (principal.organization_id, command_id),
            )
            cur.execute(
                self.db.adapt_sql("DELETE FROM sync_commands WHERE organization_id = ? AND command_id = ?"),
                (principal.organization_id, command_id),
            )
        return {"ok": True, "deleted": True, "commandId": command_id}

    def retry_failed_command(
        self,
        principal: AuthPrincipal,
        command_id: str,
        reason: str,
        ttl_minutes: int = 240,
    ) -> dict[str, Any]:
        clean_reason = validate_safe_reason(reason)
        safe_ttl = max(5, min(ttl_minutes, 1440))
        now_dt, now_iso, now_us = _now_utc()
        exp_dt = now_dt + timedelta(minutes=safe_ttl)
        exp_iso = exp_dt.isoformat().replace("+00:00", "Z")
        exp_us = int(exp_dt.timestamp() * 1_000_000)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM sync_commands WHERE organization_id = ? AND command_id = ?"),
                (principal.organization_id, command_id),
            )
            parent_row = cur.fetchone()
            if not parent_row:
                raise RemoteSyncError(404, "COMMAND_NOT_FOUND", "原命令不存在")
            parent = _row_dict(parent_row)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT installation_id, department_id, extension_version, protocol_version "
                    "FROM sync_command_targets "
                    "WHERE organization_id = ? AND command_id = ? AND status IN ('failed', 'partial', 'expired')"
                ),
                (principal.organization_id, command_id),
            )
            retry_targets = [_row_dict(r) for r in cur.fetchall()]
            if not retry_targets:
                raise RemoteSyncError(400, "NO_RETRYABLE_TARGETS", "原任务中没有可重试的失败目标")

            new_cmd_id = f"cmd_{uuid4().hex[:16]}"
            target_snapshot = {"kind": "selected", "installationIds": [str(t["installation_id"]) for t in retry_targets]}
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO sync_commands ("
                    "command_id, organization_id, parent_command_id, command_type, protocol_version, "
                    "target_snapshot_json, filter_snapshot_json, created_by, created_by_role, reason, "
                    "priority, ttl_minutes, issued_at, issued_at_us, expires_at, expires_at_us, "
                    "idempotency_key, request_digest, policy_revision, frozen_target_count, created_at_us"
                    ") VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)"
                ),
                (
                    new_cmd_id,
                    principal.organization_id,
                    command_id,
                    parent["command_type"],
                    json.dumps(target_snapshot, ensure_ascii=False),
                    parent["filter_snapshot_json"],
                    principal.actor_id,
                    principal.primary_role,
                    clean_reason,
                    int(parent.get("priority") or 100),
                    safe_ttl,
                    now_iso,
                    now_us,
                    exp_iso,
                    exp_us,
                    sha256_digest({"parent": command_id, "targets": target_snapshot["installationIds"], "at": now_iso}),
                    int(parent.get("policy_revision") or 0),
                    len(retry_targets),
                    now_us,
                ),
            )
            for rt in retry_targets:
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO sync_command_targets ("
                        "organization_id, command_id, installation_id, department_id, extension_version, "
                        "protocol_version, status, updated_at, updated_at_us"
                        ") VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)"
                    ),
                    (
                        principal.organization_id,
                        new_cmd_id,
                        rt["installation_id"],
                        rt.get("department_id"),
                        rt.get("extension_version"),
                        rt.get("protocol_version"),
                        now_iso,
                        now_us,
                    ),
                )
            self._audit(
                cur,
                org_id=principal.organization_id,
                command_id=new_cmd_id,
                installation_id=None,
                event_kind="command_retry_created",
                actor_type="admin",
                actor_id=principal.actor_id,
                to_status="queued",
                detail={"parentCommandId": command_id, "retryTargetCount": len(retry_targets)},
            )
            return self._get_command_detail_in_tx(cur, principal.organization_id, new_cmd_id)

    def _get_command_detail_in_tx(
        self,
        cur: Any,
        org_id: str,
        command_id: str,
        *,
        replayed: bool = False,
    ) -> dict[str, Any]:
        cur.execute(
            self.db.adapt_sql("SELECT * FROM sync_commands WHERE organization_id = ? AND command_id = ?"),
            (org_id, command_id),
        )
        cmd_row = cur.fetchone()
        if not cmd_row:
            raise RemoteSyncError(404, "COMMAND_NOT_FOUND", "命令不存在")
        cmd = _row_dict(cmd_row)

        cur.execute(
            self.db.adapt_sql(
                "SELECT status, COUNT(*) AS cnt, "
                "SUM(CASE WHEN attempt > 0 THEN 1 ELSE 0 END) AS claimed_devices, "
                "COALESCE(SUM(accepted_count), 0) AS acc, "
                "COALESCE(SUM(duplicate_count), 0) AS dup, "
                "COALESCE(SUM(quarantined_count), 0) AS quar, "
                "COALESCE(SUM(missing_count), 0) AS miss "
                "FROM sync_command_targets WHERE organization_id = ? AND command_id = ? GROUP BY status"
            ),
            (org_id, command_id),
        )
        status_counts: dict[str, int] = {}
        cumulative_claimed = 0
        total_acc = 0
        total_dup = 0
        total_quar = 0
        total_miss = 0
        for raw in cur.fetchall():
            r = _row_dict(raw)
            st = str(r["status"])
            cnt = int(r["cnt"] or 0)
            status_counts[st] = cnt
            cumulative_claimed += int(r.get("claimed_devices") or 0)
            total_acc += int(r.get("acc") or 0)
            total_dup += int(r.get("dup") or 0)
            total_quar += int(r.get("quar") or 0)
            total_miss += int(r.get("miss") or 0)

        frozen_total = int(cmd.get("frozen_target_count") or sum(status_counts.values()))
        completed_count = status_counts.get("succeeded", 0) + status_counts.get("empty", 0)
        unverified_count = max(0, frozen_total - completed_count)

        # Phase 12.5: Compute per-account aggregated statuses (T43: 2/3 devices succeeded != account succeeded).
        account_statuses: list[dict[str, Any]] = []
        cur.execute(
            self.db.adapt_sql(
                "SELECT installation_id, status, identity_scope_json FROM sync_command_targets "
                "WHERE organization_id = ? AND command_id = ? AND identity_scope_json IS NOT NULL"
            ),
            (org_id, command_id),
        )
        scoped_targets = [_row_dict(r) for r in cur.fetchall()]
        if scoped_targets:
            # Map (installation_id, subject_ref, binding_version) -> account_id
            inst_ids = sorted({str(t["installation_id"]) for t in scoped_targets})
            ph_si = ", ".join(["?"] * len(inst_ids))
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT installation_id, subject_ref, binding_version, account_id FROM account_subject_bindings "
                    f"WHERE organization_id = ? AND installation_id IN ({ph_si})"
                ),
                tuple([org_id, *inst_ids]),
            )
            bind_map: dict[tuple[str, str, int], str] = {}
            for br in cur.fetchall():
                bd = _row_dict(br)
                bind_map[(str(bd["installation_id"]), str(bd["subject_ref"]), int(bd["binding_version"]))] = str(bd["account_id"])
            acct_target_statuses: dict[str, list[str]] = {}
            for t in scoped_targets:
                iid = str(t["installation_id"])
                tst = str(t["status"])
                try:
                    sc = json.loads(str(t["identity_scope_json"]))
                except Exception:
                    continue
                seen_for_target: set[str] = set()
                for cl in sc.get("clauses") or []:
                    aid = bind_map.get((iid, str(cl.get("subjectRef") or ""), int(cl.get("bindingVersion") or 1)))
                    if aid and aid not in seen_for_target:
                        seen_for_target.add(aid)
                        acct_target_statuses.setdefault(aid, []).append(tst)
            for aid, sts in sorted(acct_target_statuses.items()):
                total_d = len(sts)
                done_d = sum(1 for s in sts if s in ("succeeded", "empty"))
                failed_d = sum(1 for s in sts if s in ("failed", "unsupported", "revoked", "expired"))
                if total_d > 0 and done_d == total_d:
                    agg_st = "succeeded"
                elif done_d == 0 and failed_d == total_d:
                    agg_st = "failed"
                elif done_d > 0 and done_d < total_d:
                    agg_st = "partial"
                elif any(s in ("leased", "running", "paused_busy") for s in sts):
                    agg_st = "running"
                else:
                    agg_st = "queued"
                account_statuses.append(
                    {
                        "accountId": aid,
                        "status": agg_st,
                        "targetDeviceCount": total_d,
                        "completedDeviceCount": done_d,
                        "failedDeviceCount": failed_d,
                    }
                )

        # Mutually exclusive 5-group summary matching W7 spec + full raw breakdown
        return {
            "commandId": str(cmd["command_id"]),
            "parentCommandId": cmd.get("parent_command_id"),
            "type": str(cmd["command_type"]),
            "protocolVersion": int(cmd.get("protocol_version") or 1),
            "status": aggregate_command_status(status_counts, frozen_total, bool(cmd.get("cancelled_at"))),
            "target": json.loads(str(cmd.get("target_snapshot_json") or "{}")),
            "filter": json.loads(str(cmd.get("filter_snapshot_json") or "{}")),
            **({"accountStatuses": account_statuses} if account_statuses else {}),
            "createdBy": str(cmd["created_by"]),
            "createdByRole": str(cmd["created_by_role"]),
            "reason": str(cmd["reason"]),
            "ttlMinutes": int(cmd.get("ttl_minutes") or 240),
            "issuedAt": str(cmd["issued_at"]),
            "expiresAt": str(cmd["expires_at"]),
            "cancelledAt": cmd.get("cancelled_at"),
            "cancelledBy": cmd.get("cancelled_by"),
            "policyRevision": int(cmd.get("policy_revision") or 0),
            "frozenTargetCount": frozen_total,
            "completedCount": completed_count,
            "unverifiedCount": unverified_count,
            "cumulativeClaimedCount": cumulative_claimed,
            "statusCounts": status_counts,
            "eventCounts": {
                "accepted": total_acc,
                "duplicate": total_dup,
                "quarantined": total_quar,
                "missing": total_miss,
            },
            "replayed": replayed,
        }

    def get_command_detail(self, principal: AuthPrincipal, command_id: str) -> dict[str, Any]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            return self._get_command_detail_in_tx(cur, principal.organization_id, command_id)

    def list_commands(
        self,
        principal: AuthPrincipal,
        *,
        command_type: str | None = None,
        target_kind: str | None = None,
        status_filter: str | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
        created_by: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        safe_lim = max(1, min(limit, 200))
        safe_off = max(0, offset)
        clauses = ["organization_id = ?"]
        params: list[Any] = [principal.organization_id]
        if command_type:
            clauses.append("command_type = ?")
            params.append(command_type)
        if created_by:
            clauses.append("created_by = ?")
            params.append(created_by)
        if date_from:
            try:
                _d, _iso, from_us = parse_rfc3339_utc(date_from)
                clauses.append("created_at_us >= ?")
                params.append(from_us)
            except ValueError as exc:
                raise RemoteSyncError(400, "INVALID_DATE_FROM", "dateFrom 必须是合法 RFC3339 时间") from exc
        if date_to:
            try:
                _d, _iso, to_us = parse_rfc3339_utc(date_to)
                clauses.append("created_at_us < ?")
                params.append(to_us)
            except ValueError as exc:
                raise RemoteSyncError(400, "INVALID_DATE_TO", "dateTo 必须是合法 RFC3339 时间") from exc
        with self.db.transaction() as conn:
            cur = conn.cursor()
            if status_filter or target_kind:
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT command_id FROM sync_commands WHERE {' AND '.join(clauses)} ORDER BY created_at_us DESC LIMIT 500"
                    ),
                    tuple(params),
                )
                all_ids = [str(r["command_id"]) for r in cur.fetchall()]
                matched = [self._get_command_detail_in_tx(cur, principal.organization_id, cid) for cid in all_ids]
                if target_kind:
                    matched = [i for i in matched if i["target"].get("kind") == target_kind]
                if status_filter:
                    matched = [i for i in matched if i["status"] == status_filter]
                total = len(matched)
                items = matched[safe_off : safe_off + safe_lim]
            else:
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT command_id FROM sync_commands WHERE {' AND '.join(clauses)} "
                        "ORDER BY created_at_us DESC LIMIT ? OFFSET ?"
                    ),
                    tuple([*params, safe_lim, safe_off]),
                )
                cmd_ids = [str(r["command_id"]) for r in cur.fetchall()]
                cur.execute(
                    self.db.adapt_sql(f"SELECT COUNT(*) AS cnt FROM sync_commands WHERE {' AND '.join(clauses)}"),
                    tuple(params),
                )
                total = int(_row_dict(cur.fetchone()).get("cnt") or 0)
                items = [self._get_command_detail_in_tx(cur, principal.organization_id, cid) for cid in cmd_ids]
        return {"items": items, "total": total, "limit": safe_lim, "offset": safe_off}

    def list_command_events(
        self,
        principal: AuthPrincipal,
        command_id: str,
        *,
        installation_id: str | None = None,
        limit: int = 100,
    ) -> dict[str, Any]:
        safe_lim = max(1, min(limit, 500))
        scope = principal.tenant_scope()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT command_id FROM sync_commands WHERE organization_id = ? AND command_id = ?"),
                (principal.organization_id, command_id),
            )
            if not cur.fetchone():
                raise RemoteSyncError(404, "COMMAND_NOT_FOUND", "命令不存在")
            if scope.restrict_departments and installation_id:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT department_id FROM sync_command_targets "
                        "WHERE organization_id = ? AND command_id = ? AND installation_id = ?"
                    ),
                    (principal.organization_id, command_id, installation_id),
                )
                t_row = cur.fetchone()
                if not t_row or str(_row_dict(t_row).get("department_id") or "") not in scope.department_ids:
                    return {"items": [], "total": 0}
            clauses = ["e.organization_id = ?", "e.command_id = ?"]
            params: list[Any] = [principal.organization_id, command_id]
            if installation_id:
                clauses.append("e.installation_id = ?")
                params.append(installation_id)
            if scope.restrict_departments:
                if scope.department_ids:
                    dp = ", ".join(["?"] * len(scope.department_ids))
                    clauses.append(
                        "(e.installation_id IS NULL OR EXISTS ("
                        "SELECT 1 FROM sync_command_targets t "
                        "WHERE t.organization_id = e.organization_id AND t.command_id = e.command_id "
                        f"AND t.installation_id = e.installation_id AND t.department_id IN ({dp})))"
                    )
                    params.extend(scope.department_ids)
                else:
                    clauses.append("1 = 0")
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT e.* FROM sync_command_events e WHERE {' AND '.join(clauses)} ORDER BY e.created_at_us DESC LIMIT ?"
                ),
                tuple([*params, safe_lim]),
            )
            rows = [_row_dict(r) for r in cur.fetchall()]
        items = [
            {
                "eventId": str(r["event_id"]),
                "installationId": str(r["installation_id"]) if r.get("installation_id") else None,
                "maskedInstallationId": mask_device_id(str(r["installation_id"])) if r.get("installation_id") else None,
                "eventKind": str(r["event_kind"]),
                "actorType": str(r["actor_type"]),
                "actorId": r.get("actor_id"),
                "fromStatus": r.get("from_status"),
                "toStatus": r.get("to_status"),
                "leaseGeneration": int(r["lease_generation"]) if r.get("lease_generation") is not None else None,
                "syncSessionId": r.get("sync_session_id"),
                "reasonCode": r.get("reason_code"),
                "detail": json.loads(str(r["detail_json"])) if r.get("detail_json") else None,
                "createdAt": str(r["created_at"]),
            }
            for r in rows
        ]
        return {"items": items, "total": len(items)}

    def list_command_targets(
        self,
        principal: AuthPrincipal,
        command_id: str,
        *,
        status_filter: str | None = None,
        error_code: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> dict[str, Any]:
        safe_lim = max(1, min(limit, 500))
        safe_off = max(0, offset)
        scope = principal.tenant_scope()
        clauses = ["t.organization_id = ?", "t.command_id = ?"]
        params: list[Any] = [principal.organization_id, command_id]
        if scope.restrict_departments:
            if scope.department_ids:
                dp = ", ".join(["?"] * len(scope.department_ids))
                clauses.append(f"t.department_id IN ({dp})")
                params.extend(scope.department_ids)
            else:
                clauses.append("1 = 0")
        if status_filter:
            clauses.append("t.status = ?")
            params.append(status_filter)
        if error_code:
            clauses.append("t.last_error_code = ?")
            params.append(error_code)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT t.*, i.device_alias, i.last_activity_state, i.last_activity_reported_at, "
                    f"i.last_pending_count, i.last_pending_sampled_at "
                    f"FROM sync_command_targets t "
                    f"LEFT JOIN installations i ON i.organization_id = t.organization_id AND i.installation_id = t.installation_id "
                    f"WHERE {' AND '.join(clauses)} "
                    "ORDER BY t.updated_at_us DESC LIMIT ? OFFSET ?"
                ),
                tuple([*params, safe_lim, safe_off]),
            )
            rows = [_row_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql(f"SELECT COUNT(*) AS cnt FROM sync_command_targets t WHERE {' AND '.join(clauses)}"),
                tuple(params),
            )
            total = int(_row_dict(cur.fetchone()).get("cnt") or 0)

            include_aliases = principal.has_permission("accounts:alias:read")
            dept_name_map: dict[str, str] = {}
            latest_account_by_inst: dict[str, dict[str, Any]] = {}
            if rows:
                try:
                    cur.execute(
                        self.db.adapt_sql("SELECT department_id, name FROM departments WHERE organization_id = ?"),
                        (principal.organization_id,),
                    )
                    for dr in cur.fetchall():
                        dd = _row_dict(dr)
                        did = str(dd.get("department_id") or "")
                        if did:
                            dept_name_map[did] = str(dd.get("name") or did)
                except Exception:
                    pass

                inst_ids = sorted({str(r["installation_id"]) for r in rows})
                ip = ", ".join(["?"] * len(inst_ids))
                try:
                    cur.execute(
                        self.db.adapt_sql(
                            f"SELECT ai.installation_id, ai.account_id, ai.last_observed_at, "
                            f"a.display_alias, a.source_system_id, a.current_business_department_id "
                            f"FROM account_installations ai "
                            f"JOIN telemetry_accounts a "
                            f"ON a.organization_id = ai.organization_id AND a.account_id = ai.account_id "
                            f"WHERE ai.organization_id = ? AND ai.installation_id IN ({ip}) "
                            f"ORDER BY ai.last_observed_at DESC"
                        ),
                        tuple([principal.organization_id, *inst_ids]),
                    )
                    for ar in cur.fetchall():
                        ad = _row_dict(ar)
                        iid = str(ad.get("installation_id") or "")
                        acct_id = str(ad.get("account_id") or "")
                        if not iid or not acct_id or iid in latest_account_by_inst:
                            continue
                        bdept = str(ad["current_business_department_id"]) if ad.get("current_business_department_id") else None
                        short_alias = f"账号-{acct_id.replace('acct_', '')[:6].upper()}"
                        latest_account_by_inst[iid] = {
                            "accountId": acct_id,
                            "accountDisplayAlias": str(ad.get("display_alias") or short_alias)
                            if include_aliases
                            else short_alias,
                            "sourceSystemId": str(ad["source_system_id"]) if ad.get("source_system_id") else None,
                            "businessDepartmentId": bdept,
                            "businessDepartmentName": dept_name_map.get(bdept, bdept) if bdept else None,
                        }
                except Exception:
                    pass

        items = []
        for r in rows:
            iid = str(r["installation_id"])
            raw_dept = str(r.get("department_id") or "unassigned")
            acct_info = latest_account_by_inst.get(iid)
            items.append(
                {
                    "installationId": iid,
                    "maskedInstallationId": mask_device_id(iid),
                    "deviceAlias": r.get("device_alias"),
                    "departmentId": raw_dept,
                    "departmentName": dept_name_map.get(raw_dept, raw_dept) if raw_dept and raw_dept != "unassigned" else None,
                    "accountId": acct_info["accountId"] if acct_info else None,
                    "accountDisplayAlias": acct_info["accountDisplayAlias"] if acct_info else None,
                    "sourceSystemId": acct_info["sourceSystemId"] if acct_info else None,
                    "businessDepartmentId": acct_info["businessDepartmentId"] if acct_info else None,
                    "businessDepartmentName": acct_info["businessDepartmentName"] if acct_info else None,
                    "extensionVersion": r.get("extension_version"),
                    "status": str(r["status"]),
                    "statusLabelZh": TARGET_STATUS_LABELS_ZH.get(str(r["status"]), str(r["status"])),
                    "waitReason": r.get("wait_reason"),
                    "attempt": int(r.get("attempt") or 0),
                    "leaseGeneration": int(r.get("lease_generation") or 0),
                    "leaseUntil": r.get("lease_until"),
                    "targetCount": r.get("target_count"),
                    "acceptedCount": int(r.get("accepted_count") or 0),
                    "duplicateCount": int(r.get("duplicate_count") or 0),
                    "pendingCount": r.get("pending_count"),
                    "inFlightCount": r.get("in_flight_count"),
                    "quarantinedCount": int(r.get("quarantined_count") or 0),
                    "missingCount": int(r.get("missing_count") or 0),
                    "syncSessionId": r.get("sync_session_id"),
                    "lastErrorCode": r.get("last_error_code"),
                    "lastContactAt": r.get("last_contact_at"),
                    "lastActivityState": r.get("last_activity_state"),
                    "lastActivityReportedAt": r.get("last_activity_reported_at"),
                    "reconcileSummary": json.loads(str(r["reconcile_summary_json"])) if r.get("reconcile_summary_json") else None,
                    "terminalAt": r.get("terminal_at"),
                    "updatedAt": str(r["updated_at"]),
                }
            )
        return {"items": items, "total": total, "limit": safe_lim, "offset": safe_off}

    def export_command_csv(self, principal: AuthPrincipal, command_id: str) -> str:
        res = self.list_command_targets(principal, command_id, limit=500, offset=0)
        headers = [
            "maskedInstallationId",
            "departmentId",
            "extensionVersion",
            "status",
            "statusLabelZh",
            "waitReason",
            "attempt",
            "targetCount",
            "acceptedCount",
            "duplicateCount",
            "pendingCount",
            "quarantinedCount",
            "missingCount",
            "lastErrorCode",
            "lastContactAt",
            "terminalAt",
        ]
        lines = [",".join(headers)]
        for item in res["items"]:
            lines.append(",".join(escape_csv_cell(item.get(h)) for h in headers))
        return "\n".join(lines) + "\n"

    def get_active_command_summary_for_installations(self, org_id: str) -> dict[str, dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT installation_id, command_id, status, wait_reason, updated_at "
                    "FROM sync_command_targets WHERE organization_id = ? "
                    "AND status IN ('queued', 'leased', 'running', 'paused_busy', 'retry_wait') "
                    "ORDER BY updated_at_us DESC"
                ),
                (org_id,),
            )
            out: dict[str, dict[str, Any]] = {}
            for raw in cur.fetchall():
                r = _row_dict(raw)
                iid = str(r["installation_id"])
                if iid not in out:
                    out[iid] = {
                        "commandId": str(r["command_id"]),
                        "status": str(r["status"]),
                        "statusLabelZh": TARGET_STATUS_LABELS_ZH.get(str(r["status"]), str(r["status"])),
                        "waitReason": r.get("wait_reason"),
                        "updatedAt": str(r["updated_at"]),
                    }
            return out

"""Repository layer: tenant-scoped atomic persistence, order-independent projections, and trusted analytics."""

from __future__ import annotations

import json
import re
from collections import defaultdict
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

from app.core.database import Database, extract_network_columns
from app.domain.analytics import (
    RunEligibilityPolicy,
    classify_installation_status,
    compute_error_fingerprint,
    percentile,
    utc_now_iso,
)
from app.domain.reconciliation import (
    STATUS_RANK,
    TERMINAL_STATUSES,
    _is_event_eligible,
    aggregate_effective_operations,
    reconcile_raw_vs_projections,
    resolve_effective_operation_outcome,
    summarize_volume_by_unit,
)
from app.domain.timestamps import (
    DEFAULT_REPORT_TIMEZONE,
    ReportTimeRange,
    ReportTimeRangeError,
    epoch_us_to_business_date,
    parse_report_time_range,
    parse_rfc3339_utc,
)
from app.schemas.telemetry import BaselineUpsert, RejectedEvent, TelemetryEventV1
from app.security.auth import (
    AuthPrincipal,
    TenantScope,
    canonical_event_digest,
    generate_credential,
    hash_credential,
    hash_password,
    verify_password,
)

# STATUS_RANK & TERMINAL_STATUSES imported from app.domain.reconciliation (single source of truth).


def _row_to_dict(row: Any) -> dict[str, Any]:
    return dict(row) if row is not None else {}


def _dept_clause(scope: TenantScope, column: str = "department_id") -> tuple[str, list[Any]]:
    if not scope.restrict_departments:
        return "", []
    if not scope.department_ids:
        return " AND 1 = 0", []
    has_unassigned = "unassigned" in scope.department_ids
    named = [d for d in scope.department_ids if d != "unassigned"]
    parts: list[str] = []
    params: list[Any] = []
    if has_unassigned:
        parts.append(f"({column} IS NULL OR TRIM({column}) = '' OR {column} = ?)")
        params.append("unassigned")
    if named:
        placeholders = ", ".join(["?"] * len(named))
        parts.append(f"{column} IN ({placeholders})")
        params.extend(named)
    return f" AND ({' OR '.join(parts)})", params


def _time_clause(
    date_from: str | None,
    date_to: str | None,
    column: str = "started_at",
) -> tuple[str, list[Any]]:
    sql = ""
    params: list[Any] = []
    if date_from:
        sql += f" AND {column} >= ?"
        params.append(date_from)
    if date_to:
        end_val = date_to if "T" in date_to else f"{date_to}T23:59:59Z"
        sql += f" AND {column} <= ?"
        params.append(end_val)
    return sql, params


def _safe_epoch_us(raw: Any) -> int | None:
    if raw is None:
        return None
    try:
        _dt, _canon, us = parse_rfc3339_utc(str(raw))
        return us
    except ValueError:
        return None


def _row_event_sort_key(r: dict[str, Any]) -> tuple[int, int, int, str]:
    raw_us = r.get("occurred_at_us")
    if raw_us is not None:
        return (0, int(raw_us), int(r.get("sequence") or 0), str(r.get("event_id") or ""))
    parsed = _safe_epoch_us(r.get("occurred_at"))
    if parsed is not None:
        return (0, parsed, int(r.get("sequence") or 0), str(r.get("event_id") or ""))
    return (1, 0, int(r.get("sequence") or 0), str(r.get("event_id") or ""))


def _baseline_applies(bl: dict[str, Any], op_time: str, timezone: str = DEFAULT_REPORT_TIMEZONE) -> bool:
    eff_from = str(bl.get("effective_from") or "")
    eff_until = bl.get("effective_until")
    op_us = _safe_epoch_us(op_time)
    day = epoch_us_to_business_date(op_us, timezone) if op_us is not None else op_time[:10]
    if eff_from and day < eff_from[:10]:
        return False
    return not (eff_until and day >= str(eff_until)[:10])


_OUTCOME_KEY_V1_RE = re.compile(r"^ok_v[1-9]\d*_[0-9a-f]{16,64}$")
_OUTCOME_KEY_LEGACY_CANON_RE = re.compile(r"^[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+){4,12}$")


def _is_usable_operation_key(raw: Any) -> bool:
    if raw is None:
        return False
    val = str(raw).strip()
    if not val:
        return False
    upper = val.upper()
    return not ("[REDACTED]" in upper or "REDACTED" in upper or "***" in val)


def is_valid_outcome_key(raw: Any) -> bool:
    """CR-07: Validate outcomeKey against versioned opaque (ok_v1_...) or legacy structured canonical contract."""
    if not isinstance(raw, str):
        return False
    val = raw.strip()
    if not val or len(val) > 200:
        return False
    return bool(_OUTCOME_KEY_V1_RE.match(val) or _OUTCOME_KEY_LEGACY_CANON_RE.match(val))


def org_has_identity_data_in_tx(cur: Any, db: Database, org_id: str) -> bool:
    """CR-03: Return True if this org uses Phase 12.5 identity/business-department attribution."""
    for table in ("telemetry_accounts", "account_subject_bindings", "department_observations", "account_department_history"):
        cur.execute(db.adapt_sql(f"SELECT 1 FROM {table} WHERE organization_id = ? LIMIT 1"), (org_id,))
        if cur.fetchone() is not None:
            return True
    cur.execute(
        db.adapt_sql(
            "SELECT 1 FROM event_attributions WHERE organization_id = ? "
            "AND (account_id IS NOT NULL OR business_department_id IS NOT NULL OR subject_ref IS NOT NULL "
            "OR department_observation_ref IS NOT NULL OR account_state NOT IN ('legacy', 'unknown')) LIMIT 1"
        ),
        (org_id,),
    )
    if cur.fetchone() is not None:
        return True
    cur.execute(
        db.adapt_sql(
            "SELECT 1 FROM workflow_runs_v2 WHERE organization_id = ? "
            "AND (account_id IS NOT NULL OR business_department_id IS NOT NULL OR subject_ref IS NOT NULL) LIMIT 1"
        ),
        (org_id,),
    )
    return cur.fetchone() is not None


def _strict_run_bdept_expr(alias: str = "") -> str:
    pfx = f"{alias}." if alias else ""
    return (
        f"CASE WHEN {pfx}department_state = 'resolved' "
        f"AND {pfx}business_department_id IS NOT NULL "
        f"AND TRIM({pfx}business_department_id) != '' "
        f"THEN {pfx}business_department_id ELSE NULL END"
    )


def _strict_event_bdept_expr(ea_alias: str = "ea") -> str:
    return (
        f"CASE WHEN {ea_alias}.department_state = 'resolved' "
        f"AND {ea_alias}.business_department_id IS NOT NULL "
        f"AND TRIM({ea_alias}.business_department_id) != '' "
        f"THEN {ea_alias}.business_department_id ELSE NULL END"
    )


def _dept_expr_clause_sql(dept_ids: set[str] | None, expr: str) -> tuple[str, list[Any]]:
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


def _expand_scope_depts_in_tx(cur: Any, db: Database, scope: TenantScope) -> set[str] | None:
    if not scope.restrict_departments:
        return None
    if not scope.department_ids:
        return set()
    cur.execute(
        db.adapt_sql("SELECT department_id, parent_department_id FROM departments WHERE organization_id = ?"),
        (scope.organization_id,),
    )
    children: dict[str, list[str]] = defaultdict(list)
    for row in cur.fetchall():
        d = _row_to_dict(row)
        pid = d.get("parent_department_id")
        if pid:
            children[str(pid)].append(str(d["department_id"]))
    out: set[str] = set()
    stack = list(scope.department_ids)
    while stack:
        cur_id = stack.pop()
        if cur_id in out:
            continue
        out.add(cur_id)
        if cur_id != "unassigned":
            for ch in children.get(cur_id, []):
                if ch not in out:
                    stack.append(ch)
    return out


def recompute_run_attribution_in_tx(
    cur: Any,
    db: Database,
    organization_id: str,
    installation_id: str,
    run_id: str,
    *,
    override_ev_attr: dict[str, dict[str, Any]] | None = None,
) -> tuple[str | None, str | None, str, str, str | None, str | None]:
    """Deterministically compute run attribution from event_attributions.

    Returns (account_id, business_department_id, account_state, department_state, source_system_id, subject_ref).
    """
    cur.execute(
        db.adapt_sql(
            "SELECT event_id, event_type, occurred_at_us, sequence FROM telemetry_events "
            "WHERE organization_id = ? AND installation_id = ? AND run_id = ? "
            "AND event_type != 'workflow.opened' "
            "ORDER BY occurred_at_us ASC, sequence ASC, event_id ASC"
        ),
        (organization_id, installation_id, run_id),
    )
    ev_rows = [_row_to_dict(r) for r in cur.fetchall()]
    ev_ids = [str(r["event_id"]) for r in ev_rows if r.get("event_id")]
    if not ev_ids:
        return None, None, "unknown", "unassigned", None, None

    ph_r = ", ".join(["?"] * len(ev_ids))
    cur.execute(
        db.adapt_sql(
            f"SELECT event_id, account_id, business_department_id, account_state, department_state, "
            f"source_system_id, subject_ref FROM event_attributions "
            f"WHERE organization_id = ? AND event_id IN ({ph_r})"
        ),
        tuple([organization_id, *ev_ids]),
    )
    attr_by_ev = {str(_row_to_dict(ar)["event_id"]): _row_to_dict(ar) for ar in cur.fetchall()}
    if override_ev_attr:
        for ev_id in ev_ids:
            if ev_id in override_ev_attr:
                attr_by_ev[ev_id] = override_ev_attr[ev_id]
    if not attr_by_ev:
        return None, None, "unknown", "unassigned", None, None

    distinct_accts = {
        str(a["account_id"]) for a in attr_by_ev.values() if a.get("account_id") and str(a.get("account_state")) == "resolved"
    }
    has_explicit_conflict = any(str(a.get("account_state")) == "conflict" for a in attr_by_ev.values())
    if has_explicit_conflict or len(distinct_accts) > 1:
        return None, None, "conflict", "conflict", None, None

    # Prefer workflow.started row's attribution if present
    ordered_attrs: list[dict[str, Any]] = []
    for rr in ev_rows:
        if str(rr.get("event_type")) == "workflow.started" and str(rr["event_id"]) in attr_by_ev:
            ordered_attrs.append(attr_by_ev[str(rr["event_id"])])
    for rr in ev_rows:
        if str(rr.get("event_type")) != "workflow.started" and str(rr["event_id"]) in attr_by_ev:
            ordered_attrs.append(attr_by_ev[str(rr["event_id"])])
    if not ordered_attrs:
        return None, None, "unknown", "unassigned", None, None

    picked = next(
        (a for a in ordered_attrs if a.get("account_id") and str(a.get("account_state")) == "resolved"),
        ordered_attrs[0],
    )
    run_acct_id = str(picked["account_id"]) if picked.get("account_id") else None
    run_acct_state = str(picked.get("account_state") or "unknown")
    run_src_sys = str(picked["source_system_id"]) if picked.get("source_system_id") else None
    run_subj_ref = str(picked["subject_ref"]) if picked.get("subject_ref") else None

    # Only accept a department with department_state == 'resolved' (never promote candidate/pending_review/conflict).
    has_dept_conflict = any(str(a.get("department_state")) == "conflict" for a in attr_by_ev.values())
    if has_dept_conflict:
        run_bdept_id: str | None = None
        run_dept_state = "conflict"
    else:
        dept_picked = next(
            (a for a in ordered_attrs if a.get("business_department_id") and str(a.get("department_state")) == "resolved"),
            None,
        )
        if dept_picked is not None:
            run_bdept_id = str(dept_picked["business_department_id"])
            run_dept_state = "resolved"
        else:
            run_bdept_id = None
            run_dept_state = str(ordered_attrs[0].get("department_state") or picked.get("department_state") or "unassigned")
    return run_acct_id, run_bdept_id, run_acct_state, run_dept_state, run_src_sys, run_subj_ref


class TelemetryRepository:
    def __init__(self, db: Database, *, report_timezone: str = DEFAULT_REPORT_TIMEZONE) -> None:
        self.db = db
        self.report_timezone = report_timezone

    def _resolve_report_range(
        self,
        date_from: str | None,
        date_to: str | None,
        *,
        timezone: str | None = None,
    ) -> ReportTimeRange:
        return parse_report_time_range(date_from, date_to, timezone=timezone or self.report_timezone)

    def ensure_org(self, org_id: str, name: str | None = None) -> None:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO organizations (organization_id, name, created_at) VALUES (?, ?, ?) "
                    "ON CONFLICT (organization_id) DO NOTHING"
                ),
                (org_id, name or org_id, utc_now_iso()),
            )

    # --- Enrollment tokens & Installation lifecycle (P0-05) ---

    def create_enrollment_token(
        self,
        organization_id: str,
        department_id: str | None,
        purpose: str,
        expires_in_hours: int,
        issued_by: str,
    ) -> tuple[str, str]:
        self.ensure_org(organization_id)
        raw_token = generate_credential("pmenr")
        expires_at = (datetime.now(UTC) + timedelta(hours=expires_in_hours)).isoformat().replace("+00:00", "Z")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO enrollment_tokens (token_hash, organization_id, authorized_department_id, "
                    "purpose, expires_at, revoked, issued_by, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)"
                ),
                (
                    hash_credential(raw_token),
                    organization_id,
                    department_id,
                    purpose,
                    expires_at,
                    issued_by,
                    utc_now_iso(),
                ),
            )
        return raw_token, expires_at

    def enroll_installation_with_token(
        self,
        installation_id: str,
        enrollment_token: str | None,
        extension_version: str,
        desktop_version: str | None,
        browser_major_version: int | None,
        compatibility_target: str | None,
        allow_public_enroll: bool = False,
        default_org_id: str = "org-default",
    ) -> tuple[str, str | None, str] | tuple[None, None, str]:
        """Returns (organization_id, department_id, raw_credential) on success or (None, None, error_code) on denial."""
        now_dt = datetime.now(UTC)
        now_iso = now_dt.isoformat().replace("+00:00", "Z")

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT installation_id, organization_id, credential_revoked FROM installations WHERE installation_id = ?"
                ),
                (installation_id,),
            )
            existing_inst = cur.fetchone()
            if existing_inst:
                existing_dict = _row_to_dict(existing_inst)
                if int(existing_dict.get("credential_revoked") or 0) == 1:
                    return None, None, "installation_revoked"
                return None, None, "installation_already_enrolled"

            if not enrollment_token:
                if not allow_public_enroll:
                    return None, None, "enrollment_token_required"
                org_id = default_org_id
                dept_id: str | None = None
            else:
                tok_hash = hash_credential(enrollment_token)
                cur.execute(
                    self.db.adapt_sql("SELECT * FROM enrollment_tokens WHERE token_hash = ?"),
                    (tok_hash,),
                )
                tok_row = cur.fetchone()
                if not tok_row:
                    return None, None, "invalid_enrollment_token"
                tok = _row_to_dict(tok_row)
                if int(tok.get("revoked") or 0) == 1:
                    return None, None, "enrollment_token_revoked"
                if tok.get("consumed_at"):
                    return None, None, "enrollment_token_consumed"
                try:
                    exp_dt = datetime.fromisoformat(str(tok["expires_at"]).replace("Z", "+00:00"))
                except ValueError:
                    return None, None, "enrollment_token_expired"
                if now_dt > exp_dt:
                    return None, None, "enrollment_token_expired"

                org_id = str(tok["organization_id"])
                dept_id = tok.get("authorized_department_id")
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE enrollment_tokens SET consumed_at = ?, consumed_by_installation_id = ? "
                        "WHERE token_hash = ? AND consumed_at IS NULL"
                    ),
                    (now_iso, installation_id, tok_hash),
                )
                if not cur.rowcount:
                    return None, None, "enrollment_token_consumed"

            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO organizations (organization_id, name, created_at) VALUES (?, ?, ?) "
                    "ON CONFLICT (organization_id) DO NOTHING"
                ),
                (org_id, org_id, now_iso),
            )
            raw_cred = generate_credential("pmt")
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO installations (installation_id, organization_id, department_id, extension_version, "
                    "desktop_version, browser_major_version, compatibility_target, credential_hash, credential_revoked, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)"
                ),
                (
                    installation_id,
                    org_id,
                    dept_id,
                    extension_version,
                    desktop_version,
                    browser_major_version,
                    compatibility_target,
                    hash_credential(raw_cred),
                    now_iso,
                ),
            )
            return org_id, dept_id, raw_cred

    def rotate_installation_credential(self, installation_id: str, organization_id: str) -> str | None:
        new_cred = generate_credential("pmt")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE installations SET credential_hash = ? "
                    "WHERE installation_id = ? AND organization_id = ? AND credential_revoked = 0"
                ),
                (hash_credential(new_cred), installation_id, organization_id),
            )
            if not cur.rowcount:
                return None
        return new_cred

    def get_installation(self, installation_id: str) -> dict[str, Any] | None:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM installations WHERE installation_id = ?"),
                (installation_id,),
            )
            row = cur.fetchone()
            return _row_to_dict(row) if row else None

    def revoke_installation(self, installation_id: str, organization_id: str) -> bool:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE installations SET credential_revoked = 1 WHERE installation_id = ? AND organization_id = ?"
                ),
                (installation_id, organization_id),
            )
            return bool(cur.rowcount)

    # --- Real admin auth (PBKDF2 users & session tokens) ---

    def create_admin_user(
        self,
        username: str,
        password: str,
        organization_id: str,
        department_ids: list[str],
        roles: list[str],
    ) -> dict[str, Any]:
        self.ensure_org(organization_id)
        user_id = f"usr_{uuid4().hex[:12]}"
        now_iso = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO admin_users (user_id, username, password_hash, organization_id, "
                    "department_ids_json, roles_json, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)"
                ),
                (
                    user_id,
                    username,
                    hash_password(password),
                    organization_id,
                    json.dumps(department_ids),
                    json.dumps(roles),
                    now_iso,
                ),
            )
        return {
            "userId": user_id,
            "username": username,
            "organizationId": organization_id,
            "departmentIds": department_ids,
            "roles": roles,
        }

    def authenticate_user(self, username: str, password: str, ttl_hours: int = 12) -> dict[str, Any] | None:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(self.db.adapt_sql("SELECT * FROM admin_users WHERE username = ? AND active = 1"), (username,))
            row = cur.fetchone()
            if not row:
                return None
            user = _row_to_dict(row)
            if not verify_password(password, str(user["password_hash"])):
                return None
            session_token = generate_credential("pms")
            expires_at = (datetime.now(UTC) + timedelta(hours=ttl_hours)).isoformat().replace("+00:00", "Z")
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO admin_sessions (session_hash, user_id, organization_id, department_ids_json, "
                    "roles_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    hash_credential(session_token),
                    user["user_id"],
                    user["organization_id"],
                    user["department_ids_json"],
                    user["roles_json"],
                    expires_at,
                    utc_now_iso(),
                ),
            )
            from app.security.auth import resolve_role_permissions

            roles = json.loads(str(user["roles_json"] or "[]"))
            return {
                "token": session_token,
                "expiresAt": expires_at,
                "userId": str(user["user_id"]),
                "organizationId": str(user["organization_id"]),
                "roles": roles,
                "departmentIds": json.loads(str(user["department_ids_json"] or "[]")),
                "permissions": resolve_role_permissions(roles),
            }

    def revoke_session(self, raw_token: str) -> bool:
        sess_hash = hash_credential(raw_token)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(self.db.adapt_sql("DELETE FROM admin_sessions WHERE session_hash = ?"), (sess_hash,))
            return int(cur.rowcount or 0) > 0

    def resolve_session_principal(self, raw_token: str) -> AuthPrincipal | None:
        sess_hash = hash_credential(raw_token)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(self.db.adapt_sql("SELECT * FROM admin_sessions WHERE session_hash = ?"), (sess_hash,))
            row = cur.fetchone()
            if not row:
                return None
            sess = _row_to_dict(row)
            try:
                exp = datetime.fromisoformat(str(sess["expires_at"]).replace("Z", "+00:00"))
            except ValueError:
                return None
            if datetime.now(UTC) > exp:
                return None
            # Verify live user status, roles, and departments on every request (Phase 9E).
            cur.execute(self.db.adapt_sql("SELECT * FROM admin_users WHERE user_id = ?"), (sess["user_id"],))
            user_row = cur.fetchone()
            if user_row:
                user = _row_to_dict(user_row)
                if int(user.get("active") or 0) != 1:
                    return None
                return AuthPrincipal(
                    actor_id=str(user["user_id"]),
                    organization_id=str(user["organization_id"]),
                    roles=tuple(json.loads(str(user["roles_json"] or "[]"))),
                    department_ids=tuple(json.loads(str(user["department_ids_json"] or "[]"))),
                )
            return AuthPrincipal(
                actor_id=str(sess["user_id"]),
                organization_id=str(sess["organization_id"]),
                roles=tuple(json.loads(str(sess["roles_json"] or "[]"))),
                department_ids=tuple(json.loads(str(sess["department_ids_json"] or "[]"))),
            )

    # --- Atomic idempotent ingestion with conflict detection & order-independent projection (P0-06/07/08) ---

    @staticmethod
    def _compute_event_error_fingerprint(ev: TelemetryEventV1) -> str | None:
        if ev.severity not in {"error", "critical"} or not ev.outcome or ev.outcome.errorCategory == "USER_CANCELLED":
            return None
        attrs = ev.attributes or {}
        wf_id = ev.workflow.workflowId if ev.workflow else "global"
        comp = str(attrs.get("componentId") or (ev.trace.capabilityId if ev.trace else None) or "unknown")
        stack_sig = str(attrs.get("stackSignature") or "none")
        return compute_error_fingerprint(wf_id, ev.outcome.errorCategory, ev.outcome.errorCode, comp, stack_sig)

    def ingest_events_atomic(
        self,
        batch_id: str,
        installation_id: str,
        organization_id: str,
        department_id: str | None,
        first_sequence: int,
        last_sequence: int,
        events: list[tuple[TelemetryEventV1, dict[str, Any]]],
        pre_rejected: list[RejectedEvent],
        event_eligibility: dict[str, dict[str, Any]] | None = None,
        rejection_meta: dict[str, dict[str, str | None]] | None = None,
        sync_trigger: str | None = None,
        queue_remaining: int | None = None,
        sync_session_id: str | None = None,
        root_trigger: str | None = None,
        parent_sync_session_id: str | None = None,
        retry_of_session_id: str | None = None,
        policy_revision: int | None = None,
        effective_window_start: str | None = None,
        effective_window_end: str | None = None,
        effective_timezone: str | None = None,
        cohort_high_water_seq: int | None = None,
        command_id: str | None = None,
        lease_generation: int | None = None,
        is_remote_command: bool = False,
        remote_command_validator: Any | None = None,
    ) -> tuple[list[str], list[str], list[RejectedEvent]]:
        from app.domain.remote_sync import RemoteSyncError, sha256_digest

        now = utc_now_iso()
        now_us = parse_rfc3339_utc(now)[2]
        remote_mode = bool(
            is_remote_command
            or command_id
            or lease_generation is not None
            or (sync_trigger or "").strip().lower() == "remote_command"
            or (root_trigger or "").strip().lower() == "remote_command"
        )
        batch_request_digest: str | None = None
        if remote_mode:
            if not command_id or lease_generation is None:
                raise RemoteSyncError(400, "MISSING_COMMAND_CONTEXT", "远程同步批次必须同时提供 commandId 和 leaseGeneration")
            batch_request_digest = sha256_digest(
                {
                    "installationId": installation_id,
                    "commandId": command_id,
                    "leaseGeneration": int(lease_generation),
                    "firstSequence": int(first_sequence),
                    "lastSequence": int(last_sequence),
                    "events": sorted((ev.eventId, canonical_event_digest(raw_ev)) for ev, raw_ev in events),
                    "preRejected": sorted((r.eventId, r.errorCode) for r in pre_rejected),
                }
            )

        accepted: list[str] = []
        duplicates: list[str] = []
        rejected: list[RejectedEvent] = list(pre_rejected)
        rej_meta_map: dict[str, dict[str, str | None]] = dict(rejection_meta or {})
        touched_runs: set[tuple[str, str, str]] = set()
        touched_ops: set[tuple[str, str, str, str, str]] = set()

        with self.db.transaction(immediate=remote_mode) as conn:
            cur = conn.cursor()
            if remote_mode:
                # 1. Exact replay of an already-committed remote batch returns the original immutable facts.
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT organization_id, installation_id, command_id, lease_generation, "
                        "request_digest, response_snapshot_json FROM telemetry_batches WHERE batch_id = ?"
                    ),
                    (batch_id,),
                )
                existing_batch_row = cur.fetchone()
                if existing_batch_row is not None:
                    eb = _row_to_dict(existing_batch_row)
                    same_context = (
                        str(eb.get("organization_id") or "") == organization_id
                        and str(eb.get("installation_id") or "") == installation_id
                        and str(eb.get("command_id") or "") == str(command_id)
                        and eb.get("lease_generation") is not None
                        and int(eb["lease_generation"]) == int(lease_generation)  # type: ignore[arg-type]
                        and eb.get("request_digest") == batch_request_digest
                        and bool(eb.get("response_snapshot_json"))
                    )
                    if same_context:
                        snap = json.loads(str(eb["response_snapshot_json"]))
                        snap_accepted = [str(x) for x in (snap.get("acceptedEventIds") or [])]
                        snap_duplicates = [str(x) for x in (snap.get("duplicateEventIds") or [])]
                        snap_rejected = [
                            RejectedEvent.model_validate(r) if isinstance(r, dict) else r
                            for r in (snap.get("rejectedEvents") or [])
                        ]
                        return snap_accepted, snap_duplicates, snap_rejected
                    raise RemoteSyncError(409, "BATCH_ID_CONFLICT", "批次编号已被不同内容或命令上下文占用")

                # 2. New remote batch must pass shared transactional command admission check BEFORE writing any event.
                if remote_command_validator is not None:
                    remote_command_validator(
                        cur,
                        org_id=organization_id,
                        inst_id=installation_id,
                        command_id=str(command_id),
                        lease_generation=int(lease_generation),  # type: ignore[arg-type]
                        operation="ingest_batch",
                        now_us=now_us,
                        now_iso=now,
                        events=events,
                    )

            # Phase 12.5: Prefetch identity bindings and department observations once per batch (zero N+1 SQL).
            prefetched_bindings: dict[tuple[str, str, int], str] = {}
            prefetched_dept_obs: dict[str, dict[str, Any]] = {}
            batch_subject_refs: set[str] = set()
            batch_dept_refs: set[str] = set()
            for ev, _raw_ev in events:
                if ev.actor:
                    if ev.actor.subjectRef:
                        batch_subject_refs.add(str(ev.actor.subjectRef))
                    if ev.actor.departmentObservationRef:
                        batch_dept_refs.add(str(ev.actor.departmentObservationRef))
            if batch_subject_refs:
                ph = ", ".join(["?"] * len(batch_subject_refs))
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT source_system_id, subject_ref, binding_version, account_id "
                        f"FROM account_subject_bindings "
                        f"WHERE organization_id = ? AND installation_id = ? AND status = 'active' "
                        f"AND subject_ref IN ({ph})"
                    ),
                    tuple([organization_id, installation_id, *batch_subject_refs]),
                )
                for brow in cur.fetchall():
                    bd = _row_to_dict(brow)
                    prefetched_bindings[(str(bd["source_system_id"]), str(bd["subject_ref"]), int(bd["binding_version"]))] = str(
                        bd["account_id"]
                    )
            if batch_dept_refs:
                ph_d = ", ".join(["?"] * len(batch_dept_refs))
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT observation_ref, source_system_id, subject_ref, binding_version, "
                        f"resolved_department_id, resolution_state "
                        f"FROM department_observations "
                        f"WHERE organization_id = ? AND installation_id = ? "
                        f"AND observation_ref IN ({ph_d})"
                    ),
                    tuple([organization_id, installation_id, *batch_dept_refs]),
                )
                for drow in cur.fetchall():
                    dd = _row_to_dict(drow)
                    prefetched_dept_obs[str(dd["observation_ref"])] = {
                        "source_system_id": str(dd["source_system_id"]).strip().lower() if dd.get("source_system_id") else None,
                        "subject_ref": str(dd["subject_ref"]).strip() if dd.get("subject_ref") else None,
                        "binding_version": int(dd["binding_version"]) if dd.get("binding_version") is not None else None,
                        "resolved_department_id": str(dd["resolved_department_id"]) if dd.get("resolved_department_id") else None,
                        "resolution_state": str(dd.get("resolution_state") or "unassigned"),
                    }

            for ev, raw_ev in events:
                digest = canonical_event_digest(raw_ev)

                # Atomic insert into digest ledger prevents concurrent race conditions
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO telemetry_event_digests (event_id, organization_id, installation_id, sequence, payload_sha256, recorded_at) "
                        "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING"
                    ),
                    (ev.eventId, organization_id, installation_id, ev.sequence, digest, now),
                )
                if cur.rowcount == 0:
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT organization_id, installation_id, payload_sha256 FROM telemetry_event_digests WHERE event_id = ?"
                        ),
                        (ev.eventId,),
                    )
                    existing_digest = _row_to_dict(cur.fetchone())
                    if (
                        existing_digest.get("organization_id") == organization_id
                        and existing_digest.get("installation_id") == installation_id
                        and existing_digest.get("payload_sha256") == digest
                    ):
                        duplicates.append(ev.eventId)
                    else:
                        rejected.append(
                            RejectedEvent(
                                eventId=ev.eventId,
                                reason="event_id_payload_conflict",
                                errorCode="EVENT_CONFLICT",
                                permanent=True,
                            )
                        )
                        rej_meta_map[ev.eventId] = {
                            "event_type": ev.eventType,
                            "extension_version": ev.release.extensionVersion,
                            "workflow_id": ev.workflow.workflowId if ev.workflow else None,
                        }
                    continue

                # Also guard sequence conflict under same installation
                cur.execute(
                    self.db.adapt_sql("SELECT event_id FROM telemetry_events WHERE installation_id = ? AND sequence = ?"),
                    (installation_id, ev.sequence),
                )
                seq_hit = cur.fetchone()
                if seq_hit:
                    rejected.append(
                        RejectedEvent(
                            eventId=ev.eventId,
                            reason="sequence_already_used_by_different_event",
                            errorCode="SEQUENCE_CONFLICT",
                            permanent=True,
                        )
                    )
                    rej_meta_map[ev.eventId] = {
                        "event_type": ev.eventType,
                        "extension_version": ev.release.extensionVersion,
                        "workflow_id": ev.workflow.workflowId if ev.workflow else None,
                    }
                    cur.execute(self.db.adapt_sql("DELETE FROM telemetry_event_digests WHERE event_id = ?"), (ev.eventId,))
                    continue

                ev_attrs = ev.attributes or {}
                is_biz = ev.eventType.startswith("business.item.")
                elig_info = (event_eligibility or {}).get(ev.eventId) or {}
                meas_cls = str(elig_info.get("classification") or ("valid" if is_biz else "non_business")) if is_biz else None
                meas_elig: int | None = int(bool(elig_info.get("eligible", True))) if is_biz else None
                if is_biz and meas_elig and not (elig_info.get("normalized_business_unit") or ev_attrs.get("businessUnit")):
                    meas_cls = "legacy_unclassified"
                    meas_elig = 0
                if is_biz:
                    raw_op_id = ev_attrs.get("operationId")
                    raw_biz_id = ev_attrs.get("businessItemId")
                    raw_ok = ev_attrs.get("outcomeKey")
                    if _is_usable_operation_key(raw_op_id):
                        op_id_col = str(raw_op_id).strip()
                    elif _is_usable_operation_key(raw_biz_id):
                        op_id_col = str(raw_biz_id).strip()
                    elif is_valid_outcome_key(raw_ok):
                        op_id_col = str(raw_ok).strip()
                    else:
                        op_id_col = ev.eventId
                else:
                    op_id_col = None
                metric_id_col = (
                    str(elig_info.get("normalized_metric_id") or ev_attrs.get("metricId") or "default") if is_biz else None
                )
                b_unit_col = (
                    str(elig_info.get("normalized_business_unit") or ev_attrs.get("businessUnit") or "unknown_unit")
                    if is_biz
                    else None
                )
                raw_mv_col = elig_info.get("normalized_measurement_version")
                if raw_mv_col is None:
                    raw_mv_col = ev_attrs.get("measurementVersion")
                mv_col: int | None
                try:
                    mv_col = int(raw_mv_col) if raw_mv_col is not None else None
                except (TypeError, ValueError):
                    mv_col = None
                b_item_id_col = str(ev_attrs["businessItemId"]) if ev_attrs.get("businessItemId") else None
                conf_id_col = str(ev_attrs["confirmationId"]) if ev_attrs.get("confirmationId") else None

                err_fp = self._compute_event_error_fingerprint(ev)
                api_host_col, api_path_col, api_action_col, http_method_col, http_status_col, transport_col = (
                    extract_network_columns(ev.eventType, ev_attrs)
                )
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO telemetry_events ("
                        "event_id, organization_id, department_id, installation_id, sequence, schema_version, "
                        "event_type, event_class, severity, source, occurred_at, received_at, received_at_us, "
                        "extension_version, compatibility_target, pseudonymous_user_id, workflow_id, category_id, "
                        "run_id, attempt_id, trace_id, span_id, parent_span_id, step_id, capability_id, "
                        "outcome_status, duration_ms, error_code, error_category, error_fingerprint, certainty, side_effect_state, "
                        "metrics_json, attributes_json, "
                        "operation_id, metric_id, business_unit, measurement_version, business_item_id, confirmation_id, "
                        "measurement_classification, measurement_eligible, "
                        "catalog_identity_state, original_catalog_version, original_catalog_digest, classification_reason, "
                        "occurred_at_us, timestamp_quality, "
                        "api_host, api_path, api_action, http_method, http_status, transport, network_indexed_v"
                        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                    ),
                    (
                        ev.eventId,
                        organization_id,
                        department_id or "unassigned",
                        installation_id,
                        ev.sequence,
                        ev.schemaVersion,
                        ev.eventType,
                        ev.eventClass,
                        ev.severity,
                        ev.source,
                        ev.occurredAt,
                        now,
                        now_us,
                        ev.release.extensionVersion,
                        ev.release.compatibilityTarget,
                        ev.actor.pseudonymousUserId if ev.actor else None,
                        ev.workflow.workflowId if ev.workflow else None,
                        ev.workflow.categoryId if ev.workflow else None,
                        ev.workflow.runId if ev.workflow else None,
                        ev.workflow.attemptId if ev.workflow else None,
                        ev.trace.traceId if ev.trace else None,
                        ev.trace.spanId if ev.trace else None,
                        ev.trace.parentSpanId if ev.trace else None,
                        ev.trace.stepId if ev.trace else None,
                        ev.trace.capabilityId if ev.trace else None,
                        ev.outcome.status if ev.outcome else None,
                        ev.outcome.durationMs if ev.outcome else None,
                        ev.outcome.errorCode if ev.outcome else None,
                        ev.outcome.errorCategory if ev.outcome else None,
                        err_fp,
                        ev.outcome.certainty if ev.outcome else None,
                        ev.outcome.sideEffectState if ev.outcome else None,
                        json.dumps(ev.metrics) if ev.metrics else None,
                        json.dumps(ev.attributes) if ev.attributes else None,
                        op_id_col,
                        metric_id_col,
                        b_unit_col,
                        mv_col,
                        b_item_id_col,
                        conf_id_col,
                        meas_cls,
                        meas_elig,
                        elig_info.get("catalog_identity_state"),
                        elig_info.get("original_catalog_version"),
                        elig_info.get("original_catalog_digest"),
                        elig_info.get("classification_reason"),
                        elig_info.get("occurred_at_us"),
                        elig_info.get("timestamp_quality") or "valid",
                        api_host_col,
                        api_path_col,
                        api_action_col,
                        http_method_col,
                        http_status_col,
                        transport_col,
                        1,
                    ),
                )
                accepted.append(ev.eventId)
                # Phase 12.5: Persist event attribution & business outcome fact (never fallback to installation dept).
                ev_occ_us = (
                    int(elig_info["occurred_at_us"])
                    if elig_info.get("occurred_at_us") is not None
                    else (_safe_epoch_us(ev.occurredAt) or now_us)
                )
                ev_actor = ev.actor
                a_src = str(ev_actor.sourceSystemId).strip().lower() if (ev_actor and ev_actor.sourceSystemId) else None
                a_ref = str(ev_actor.subjectRef).strip() if (ev_actor and ev_actor.subjectRef) else None
                a_bver = (
                    int(ev_actor.bindingVersion) if (ev_actor and ev_actor.bindingVersion is not None) else (1 if a_ref else None)
                )
                a_dref = (
                    str(ev_actor.departmentObservationRef).strip() if (ev_actor and ev_actor.departmentObservationRef) else None
                )
                a_in_state = str(ev_actor.attributionState) if (ev_actor and ev_actor.attributionState) else None

                resolved_acct_id: str | None = None
                acct_state = "unknown"
                if a_in_state in ("conflict", "legacy", "system", "unknown"):
                    acct_state = a_in_state
                elif a_ref and a_src and a_bver is not None:
                    bound = prefetched_bindings.get((a_src, a_ref, a_bver))
                    if bound:
                        resolved_acct_id = bound
                        acct_state = "resolved"
                    else:
                        acct_state = "pending_mapping"
                elif a_in_state == "pending_mapping":
                    acct_state = "pending_mapping"
                else:
                    acct_state = "legacy" if (ev_actor and ev_actor.pseudonymousUserId) else "unknown"

                resolved_bdept_id: str | None = None
                dept_state = "unassigned"
                if a_dref and a_dref in prefetched_dept_obs:
                    dobs = prefetched_dept_obs[a_dref]
                    d_src_ok = bool(a_src) and dobs["source_system_id"] == a_src
                    d_ref_ok = bool(a_ref) and dobs["subject_ref"] == a_ref
                    d_ver_ok = dobs["binding_version"] is None or a_bver is None or int(dobs["binding_version"]) == int(a_bver)
                    if d_src_ok and d_ref_ok and d_ver_ok:
                        dept_state = str(dobs["resolution_state"] or "unassigned")
                        resolved_bdept_id = dobs["resolved_department_id"] if dept_state == "resolved" else None
                    else:
                        resolved_bdept_id = None
                        dept_state = "conflict"

                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO event_attributions ("
                        "organization_id, event_id, installation_id, source_system_id, subject_ref, "
                        "binding_version, department_observation_ref, account_id, business_department_id, "
                        "account_state, department_state, evidence_version, revision_source, occurred_at_us, updated_at"
                        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'ingest', ?, ?) "
                        "ON CONFLICT (organization_id, event_id) DO NOTHING"
                    ),
                    (
                        organization_id,
                        ev.eventId,
                        installation_id,
                        a_src,
                        a_ref,
                        a_bver,
                        a_dref,
                        resolved_acct_id,
                        resolved_bdept_id,
                        acct_state,
                        dept_state,
                        ev_occ_us,
                        now,
                    ),
                )
                if resolved_acct_id and not ev.eventType.startswith("sync.") and ev.eventType != "workflow.opened":
                    cur.execute(
                        self.db.adapt_sql(
                            "UPDATE telemetry_accounts SET "
                            "last_business_at = CASE WHEN last_business_at_us IS NULL OR ? > last_business_at_us THEN ? ELSE last_business_at END, "
                            "last_business_at_us = CASE WHEN last_business_at_us IS NULL OR ? > last_business_at_us THEN ? ELSE last_business_at_us END, "
                            "updated_at = ? WHERE account_id = ?"
                        ),
                        (ev_occ_us, ev.occurredAt, ev_occ_us, ev_occ_us, now, resolved_acct_id),
                    )
                if ev.eventType == "business.item.verified" and meas_elig == 1:
                    raw_okey = ev_attrs.get("outcomeKey")
                    raw_item_count = (ev.metrics or {}).get("itemCount", 1)
                    try:
                        item_count_val = max(1, int(raw_item_count))
                    except (TypeError, ValueError):
                        item_count_val = 1
                    # CR-07: Only accept a format-valid outcomeKey for single-item facts (item_count == 1).
                    has_stable_key = 1 if (item_count_val == 1 and is_valid_outcome_key(raw_okey)) else 0
                    okey_val = str(raw_okey).strip()[:200] if has_stable_key else None
                    cur.execute(
                        self.db.adapt_sql(
                            "INSERT INTO business_outcome_facts ("
                            "outcome_fact_id, organization_id, source_system_id, outcome_key, workflow_id, "
                            "metric_id, business_unit, measurement_version, operation_semantic, business_period, "
                            "account_id, business_department_id, installation_id, run_id, event_id, "
                            "occurred_at, occurred_at_us, has_stable_key, item_count, item_count_source, created_at"
                            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ingest', ?) "
                            "ON CONFLICT (organization_id, event_id) DO NOTHING"
                        ),
                        (
                            f"bof_{ev.eventId}"[:96],
                            organization_id,
                            a_src
                            or (str(ev_attrs.get("sourceSystemId")).strip().lower() if ev_attrs.get("sourceSystemId") else None),
                            okey_val,
                            ev.workflow.workflowId if ev.workflow else "unknown",
                            str(metric_id_col or "default"),
                            str(b_unit_col or "unknown_unit"),
                            f"v{mv_col}" if mv_col is not None else "v1",
                            str(ev_attrs.get("operationSemantic") or "verified"),
                            str(ev_attrs.get("businessPeriod") or ev.occurredAt[:7]),
                            resolved_acct_id,
                            resolved_bdept_id if dept_state == "resolved" else None,
                            installation_id,
                            ev.workflow.runId if ev.workflow else None,
                            ev.eventId,
                            ev.occurredAt,
                            ev_occ_us,
                            has_stable_key,
                            item_count_val,
                            now,
                        ),
                    )
                if ev.workflow and ev.workflow.runId and ev.eventType != "workflow.opened":
                    touched_runs.add((organization_id, installation_id, ev.workflow.runId))
                if is_biz and meas_elig == 1 and op_id_col is not None and metric_id_col is not None:
                    wf_id = ev.workflow.workflowId if ev.workflow else "unknown"
                    touched_ops.add((organization_id, installation_id, wf_id, op_id_col, metric_id_col))
                if err_fp is not None:
                    self._project_error(cur, ev, organization_id, installation_id, fingerprint=err_fp)

            for org_id, inst_id, wf_id, op_id, metric_id in touched_ops:
                self._rebuild_operation_projection(cur, org_id, inst_id, wf_id, op_id, metric_id, now)
            for org_id, inst_id, run_id in touched_runs:
                self._rebuild_run_projection(cur, org_id, inst_id, run_id, now)

            response_snapshot_json = (
                json.dumps(
                    {
                        "acceptedEventIds": accepted,
                        "duplicateEventIds": duplicates,
                        "rejectedEvents": [r.model_dump() for r in rejected],
                    },
                    ensure_ascii=False,
                )
                if remote_mode
                else None
            )
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO telemetry_batches (batch_id, organization_id, installation_id, first_sequence, "
                    "last_sequence, event_count, accepted_count, duplicate_count, rejected_count, received_at, "
                    "received_at_us, sync_trigger, queue_remaining, sync_session_id, root_trigger, "
                    "parent_sync_session_id, retry_of_session_id, policy_revision, effective_window_start, "
                    "effective_window_end, effective_timezone, cohort_high_water_seq, command_id, lease_generation, "
                    "request_digest, response_snapshot_json) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT (batch_id) DO NOTHING"
                ),
                (
                    batch_id,
                    organization_id,
                    installation_id,
                    first_sequence,
                    last_sequence,
                    len(events) + len(pre_rejected),
                    len(accepted),
                    len(duplicates),
                    len(rejected),
                    now,
                    now_us,
                    sync_trigger,
                    queue_remaining,
                    sync_session_id,
                    root_trigger,
                    parent_sync_session_id,
                    retry_of_session_id,
                    policy_revision,
                    effective_window_start,
                    effective_window_end,
                    effective_timezone,
                    cohort_high_water_seq,
                    command_id,
                    lease_generation,
                    batch_request_digest,
                    response_snapshot_json,
                ),
            )
            is_new_batch = cur.rowcount > 0
            if remote_mode and is_new_batch and command_id and lease_generation is not None:
                for eid in accepted:
                    cur.execute(
                        self.db.adapt_sql(
                            "INSERT INTO sync_command_target_events ("
                            "organization_id, command_id, installation_id, event_id, source_kind, lease_generation, recorded_at_us"
                            ") VALUES (?, ?, ?, ?, 'batch_accepted', ?, ?) "
                            "ON CONFLICT (organization_id, command_id, installation_id, event_id, source_kind) DO NOTHING"
                        ),
                        (organization_id, str(command_id), installation_id, eid, int(lease_generation), now_us),
                    )
                for eid in duplicates:
                    cur.execute(
                        self.db.adapt_sql(
                            "INSERT INTO sync_command_target_events ("
                            "organization_id, command_id, installation_id, event_id, source_kind, lease_generation, recorded_at_us"
                            ") VALUES (?, ?, ?, ?, 'batch_duplicate', ?, ?) "
                            "ON CONFLICT (organization_id, command_id, installation_id, event_id, source_kind) DO NOTHING"
                        ),
                        (organization_id, str(command_id), installation_id, eid, int(lease_generation), now_us),
                    )
            if is_new_batch and rejected:
                rej_groups: dict[tuple[str, int, str | None, str | None, str | None], int] = {}
                for rj in rejected:
                    rcode = str(getattr(rj, "errorCode", None) or getattr(rj, "reason", None) or "UNKNOWN")[:64]
                    perm = 1 if bool(getattr(rj, "permanent", True)) else 0
                    rm = rej_meta_map.get(str(getattr(rj, "eventId", ""))) or {}
                    key = (rcode, perm, rm.get("event_type"), rm.get("extension_version"), rm.get("workflow_id"))
                    rej_groups[key] = rej_groups.get(key, 0) + 1
                for (rcode, perm, ev_type, ext_ver, _wf_id_rej), cnt in rej_groups.items():
                    cur.execute(
                        self.db.adapt_sql(
                            "INSERT INTO telemetry_rejected_events ("
                            "organization_id, installation_id, batch_id, received_at, received_at_us, "
                            "reason_code, permanent, event_type, extension_version, workflow_id, rejected_count"
                            ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                        ),
                        (
                            organization_id,
                            installation_id,
                            batch_id,
                            now,
                            now_us,
                            rcode,
                            perm,
                            ev_type,
                            ext_ver,
                            _wf_id_rej,
                            cnt,
                        ),
                    )
            if is_new_batch:
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE installations SET last_received_at = ?, last_sync_at = ?, last_sync_error = NULL, "
                        "last_sync_trigger = ?, last_queue_remaining = ? WHERE installation_id = ?"
                    ),
                    (now, now, sync_trigger, queue_remaining, installation_id),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE installations SET last_received_at = ?, last_sync_at = ?, last_sync_error = NULL "
                        "WHERE installation_id = ?"
                    ),
                    (now, now, installation_id),
                )
        return accepted, duplicates, rejected

    def _rebuild_operation_projection(
        self,
        cur: Any,
        organization_id: str,
        installation_id: str,
        workflow_id: str,
        operation_id: str,
        metric_id: str,
        now: str,
    ) -> None:
        """Idempotently project a single (operation_id, metric_id) using the indexed hot path (zero full-workflow scan)."""
        cur.execute(
            self.db.adapt_sql(
                "SELECT event_id, event_type, department_id, run_id, occurred_at, occurred_at_us, sequence, "
                "outcome_status, certainty, metrics_json, attributes_json, "
                "business_unit, measurement_version, business_item_id, confirmation_id, "
                "measurement_classification, measurement_eligible "
                "FROM telemetry_events "
                "WHERE organization_id = ? AND installation_id = ? AND workflow_id = ? "
                "AND operation_id = ? AND metric_id = ? "
                "ORDER BY occurred_at_us ASC, sequence ASC, event_id ASC"
            ),
            (organization_id, installation_id, workflow_id, operation_id, metric_id),
        )
        matched: list[dict[str, Any]] = []
        for raw_row in cur.fetchall():
            r = _row_to_dict(raw_row)
            if not _is_event_eligible(r):
                continue
            r["_attrs"] = json.loads(str(r["attributes_json"])) if r.get("attributes_json") else {}
            matched.append(r)
        matched.sort(key=_row_event_sort_key)

        if not matched:
            cur.execute(
                self.db.adapt_sql(
                    "DELETE FROM business_operation_states "
                    "WHERE organization_id = ? AND installation_id = ? AND workflow_id = ? "
                    "AND operation_id = ? AND metric_id = ?"
                ),
                (organization_id, installation_id, workflow_id, operation_id, metric_id),
            )
            return

        first = matched[0]
        last = matched[-1]
        first_attrs = first["_attrs"]
        last_attrs = last["_attrs"]
        dept_id = last.get("department_id") or first.get("department_id")
        run_id = str(last.get("run_id") or first.get("run_id") or "unknown")
        business_unit = str(
            last.get("business_unit")
            or last_attrs.get("businessUnit")
            or first.get("business_unit")
            or first_attrs.get("businessUnit")
            or "unknown_unit"
        )
        raw_mv = (
            last.get("measurement_version")
            if last.get("measurement_version") is not None
            else (
                last_attrs.get("measurementVersion")
                or first.get("measurement_version")
                or first_attrs.get("measurementVersion")
                or 0
            )
        )
        try:
            measurement_version = int(str(raw_mv)) if raw_mv is not None else 0
        except (TypeError, ValueError):
            measurement_version = 0
        business_item_id = (
            last.get("business_item_id")
            or last_attrs.get("businessItemId")
            or first.get("business_item_id")
            or first_attrs.get("businessItemId")
        )
        confirmation_id = (
            last.get("confirmation_id")
            or last_attrs.get("confirmationId")
            or first.get("confirmation_id")
            or first_attrs.get("confirmationId")
        )

        observations: list[tuple[str, str, int]] = []
        confirmed_at: str | None = None
        for r in matched:
            ev_type = str(r["event_type"])
            kind = ev_type.split(".", 2)[2]
            metrics = json.loads(str(r["metrics_json"])) if r.get("metrics_json") else {}
            delta = int(metrics.get("itemCount", 1))
            certainty = str(r.get("certainty") or "")
            observations.append((kind, certainty, delta))
            if kind in {"verified", "failed"} and confirmed_at is None:
                confirmed_at = str(r["occurred_at"])

        eff_outcome, eff_certainty, item_count, attempt_count, failure_attempts = resolve_effective_operation_outcome(
            observations
        )

        first_us = (
            int(first["occurred_at_us"]) if first.get("occurred_at_us") is not None else _safe_epoch_us(first.get("occurred_at"))
        )
        last_us = (
            int(last["occurred_at_us"]) if last.get("occurred_at_us") is not None else _safe_epoch_us(last.get("occurred_at"))
        )
        ts_quality = "valid" if (first_us is not None and last_us is not None) else "invalid_legacy"

        cur.execute(
            self.db.adapt_sql(
                "INSERT INTO business_operation_states ("
                "organization_id, installation_id, workflow_id, operation_id, run_id, department_id, "
                "metric_id, business_unit, measurement_version, business_item_id, confirmation_id, "
                "effective_outcome, certainty, item_count, attempt_count, failure_attempt_count, "
                "first_occurred_at, last_occurred_at, first_occurred_at_us, last_occurred_at_us, "
                "timestamp_quality, confirmed_at, updated_at"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT (organization_id, installation_id, workflow_id, operation_id, metric_id) DO UPDATE SET "
                "run_id = excluded.run_id, department_id = excluded.department_id, "
                "business_unit = excluded.business_unit, measurement_version = excluded.measurement_version, "
                "business_item_id = excluded.business_item_id, confirmation_id = excluded.confirmation_id, "
                "effective_outcome = excluded.effective_outcome, certainty = excluded.certainty, "
                "item_count = excluded.item_count, attempt_count = excluded.attempt_count, "
                "failure_attempt_count = excluded.failure_attempt_count, "
                "first_occurred_at = excluded.first_occurred_at, last_occurred_at = excluded.last_occurred_at, "
                "first_occurred_at_us = excluded.first_occurred_at_us, last_occurred_at_us = excluded.last_occurred_at_us, "
                "timestamp_quality = excluded.timestamp_quality, "
                "confirmed_at = excluded.confirmed_at, updated_at = excluded.updated_at"
            ),
            (
                organization_id,
                installation_id,
                workflow_id,
                operation_id,
                run_id,
                dept_id,
                metric_id,
                business_unit,
                measurement_version,
                str(business_item_id) if business_item_id else None,
                str(confirmation_id) if confirmation_id else None,
                eff_outcome,
                eff_certainty,
                item_count,
                attempt_count,
                failure_attempts,
                str(first["occurred_at"]),
                str(last["occurred_at"]),
                first_us,
                last_us,
                ts_quality,
                confirmed_at,
                now,
            ),
        )

    def _rebuild_run_projection(
        self,
        cur: Any,
        organization_id: str,
        installation_id: str,
        run_id: str,
        now: str,
    ) -> None:
        cur.execute(
            self.db.adapt_sql(
                "SELECT * FROM telemetry_events "
                "WHERE organization_id = ? AND installation_id = ? AND run_id = ? "
                "ORDER BY occurred_at_us ASC, sequence ASC, event_id ASC"
            ),
            (organization_id, installation_id, run_id),
        )
        rows = [_row_to_dict(r) for r in cur.fetchall()]
        # Exclude page visits (workflow.opened) from run projections even for legacy clients sending open_* runIds (R01).
        rows = [r for r in rows if str(r.get("event_type")) != "workflow.opened"]
        rows.sort(key=_row_event_sort_key)
        if not rows:
            cur.execute(
                self.db.adapt_sql(
                    "DELETE FROM workflow_runs_v2 WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                ),
                (organization_id, installation_id, run_id),
            )
            return

        first = rows[0]
        has_start = False
        has_terminal = False
        status = "started"
        status_rank = STATUS_RANK["started"]
        completed_at: str | None = None
        duration_ms: int | None = None
        item_detected = item_processed = item_verified = item_failed = item_skipped = item_unknown = 0
        # Deduplicate business items per (operation_id, metric_id) using the exact same reducer as business_operation_states (P0-501/504).
        op_metric_obs: dict[tuple[str, str], list[tuple[str, str, int]]] = defaultdict(list)
        error_count = 0
        wal_pending_steps: set[str] = set()

        for r in rows:
            ev_type = str(r["event_type"])
            out_status = str(r["outcome_status"] or "")
            metrics = json.loads(str(r["metrics_json"])) if r.get("metrics_json") else {}
            attrs = json.loads(str(r["attributes_json"])) if r.get("attributes_json") else {}
            delta = int(metrics.get("itemCount", 1))

            if ev_type in {"workflow.started", "workflow.resumed"}:
                has_start = True
            if ev_type.startswith("workflow.") and out_status:
                rank = STATUS_RANK.get(out_status, 0)
                if rank >= status_rank:
                    status = out_status
                    status_rank = rank
                if out_status in TERMINAL_STATUSES:
                    has_terminal = True
                    completed_at = str(r["occurred_at"])
                if r.get("duration_ms") is not None:
                    duration_ms = int(r["duration_ms"])

            if ev_type.startswith("business.item."):
                if not _is_event_eligible(r):
                    continue
                item_kind = ev_type.split(".", 2)[2]
                op_id = str(
                    r.get("operation_id")
                    or attrs.get("operationId")
                    or attrs.get("businessItemId")
                    or attrs.get("itemKey")
                    or r["event_id"]
                )
                metric_id = str(r.get("metric_id") or attrs.get("metricId") or "default")
                certainty = str(r.get("certainty") or "")
                op_metric_obs[(op_id, metric_id)].append((item_kind, certainty, delta))

            wal_step = str(attrs.get("walStep") or "default")
            if ev_type in {"wal.intent.persisted", "wal.pending_verification"}:
                wal_pending_steps.add(wal_step)
            elif ev_type in {"wal.receipt.verified", "wal.not_sent"}:
                wal_pending_steps.discard(wal_step)

            if str(r.get("severity")) in {"error", "critical"}:
                error_count += 1

        for obs in op_metric_obs.values():
            eff_kind, _cert, eff_cnt, _att, _fail_att = resolve_effective_operation_outcome(obs)
            if eff_kind == "detected":
                item_detected += eff_cnt
            elif eff_kind == "processed":
                item_processed += eff_cnt
            elif eff_kind == "verified":
                item_verified += eff_cnt
            elif eff_kind == "failed":
                item_failed += eff_cnt
            elif eff_kind == "skipped":
                item_skipped += eff_cnt
            elif eff_kind == "unknown":
                item_unknown += eff_cnt

        # Orphan non-workflow events (e.g. API/step/WAL without start or terminal) are diagnostic-only (R01).
        if not has_start and not has_terminal:
            status = "missing_start"

        has_wal_pending = 1 if wal_pending_steps else 0
        if has_wal_pending:
            completeness_status = "pending_verification"
            data_complete = 0
        elif not has_start:
            completeness_status = "missing_start"
            data_complete = 0
        elif not has_terminal:
            completeness_status = "missing_terminal"
            data_complete = 0
        else:
            completeness_status = "complete"
            data_complete = 1

        started_us = (
            int(first["occurred_at_us"]) if first.get("occurred_at_us") is not None else _safe_epoch_us(first.get("occurred_at"))
        )
        completed_us = _safe_epoch_us(completed_at) if completed_at else None
        run_ts_quality = "valid" if started_us is not None else "invalid_legacy"

        # Phase 12.5: Resolve run attribution from event_attributions (detect multi-account conflicts, prefer start fact).
        run_acct_id, run_bdept_id, run_acct_state, run_dept_state, run_src_sys, run_subj_ref = recompute_run_attribution_in_tx(
            cur,
            self.db,
            organization_id,
            installation_id,
            run_id,
        )

        cur.execute(
            self.db.adapt_sql(
                "INSERT INTO workflow_runs_v2 ("
                "organization_id, installation_id, run_id, department_id, workflow_id, category_id, trace_id, "
                "extension_version, pseudonymous_user_id, status, started_at, completed_at, "
                "started_at_us, completed_at_us, timestamp_quality, duration_ms, "
                "item_detected, item_processed, item_verified, item_failed, item_skipped, item_unknown, "
                "error_count, has_wal_pending, data_complete, completeness_status, updated_at, "
                "account_id, business_department_id, account_state, department_state, source_system_id, subject_ref"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT (organization_id, installation_id, run_id) DO UPDATE SET "
                "department_id=excluded.department_id, workflow_id=excluded.workflow_id, category_id=excluded.category_id, "
                "status=excluded.status, started_at=excluded.started_at, completed_at=excluded.completed_at, "
                "started_at_us=excluded.started_at_us, completed_at_us=excluded.completed_at_us, "
                "timestamp_quality=excluded.timestamp_quality, "
                "duration_ms=excluded.duration_ms, item_detected=excluded.item_detected, "
                "item_processed=excluded.item_processed, item_verified=excluded.item_verified, "
                "item_failed=excluded.item_failed, item_skipped=excluded.item_skipped, "
                "item_unknown=excluded.item_unknown, error_count=excluded.error_count, "
                "has_wal_pending=excluded.has_wal_pending, data_complete=excluded.data_complete, "
                "completeness_status=excluded.completeness_status, updated_at=excluded.updated_at, "
                "account_id=excluded.account_id, business_department_id=excluded.business_department_id, "
                "account_state=excluded.account_state, department_state=excluded.department_state, "
                "source_system_id=excluded.source_system_id, subject_ref=excluded.subject_ref"
            ),
            (
                organization_id,
                installation_id,
                run_id,
                first.get("department_id"),
                str(first.get("workflow_id") or "unknown"),
                first.get("category_id"),
                str(first.get("trace_id") or run_id),
                first.get("extension_version"),
                first.get("pseudonymous_user_id"),
                status,
                str(first["occurred_at"]),
                completed_at,
                started_us,
                completed_us,
                run_ts_quality,
                duration_ms,
                item_detected,
                item_processed,
                item_verified,
                item_failed,
                item_skipped,
                item_unknown,
                error_count,
                has_wal_pending,
                data_complete,
                completeness_status,
                now,
                run_acct_id,
                run_bdept_id,
                run_acct_state,
                run_dept_state,
                run_src_sys,
                run_subj_ref,
            ),
        )

    def _project_error(
        self,
        cur: Any,
        ev: TelemetryEventV1,
        organization_id: str,
        installation_id: str,
        *,
        fingerprint: str | None = None,
    ) -> None:
        attrs = ev.attributes or {}
        wf_id = ev.workflow.workflowId if ev.workflow else "global"
        comp = str(attrs.get("componentId") or (ev.trace.capabilityId if ev.trace else None) or "unknown")
        stack_sig = str(attrs.get("stackSignature") or "none")
        assert ev.outcome is not None
        fp = fingerprint or compute_error_fingerprint(wf_id, ev.outcome.errorCategory, ev.outcome.errorCode, comp, stack_sig)

        cur.execute(
            self.db.adapt_sql("SELECT * FROM error_fingerprints_v2 WHERE organization_id = ? AND fingerprint = ?"),
            (organization_id, fp),
        )
        ex = cur.fetchone()
        if ex:
            d = _row_to_dict(ex)
            insts = set(json.loads(str(d["affected_installations_json"] or "[]")))
            insts.add(installation_id)
            prev_first = str(d.get("first_seen_at") or ev.occurredAt)
            prev_last = str(d.get("last_seen_at") or ev.occurredAt)
            new_first = min(prev_first, ev.occurredAt)
            new_last = max(prev_last, ev.occurredAt)
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE error_fingerprints_v2 SET occurrence_count = occurrence_count + 1, "
                    "first_seen_at = ?, last_seen_at = ?, affected_installations_json = ?, primary_version = ? "
                    "WHERE organization_id = ? AND fingerprint = ?"
                ),
                (new_first, new_last, json.dumps(sorted(insts)), ev.release.extensionVersion, organization_id, fp),
            )
        else:
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO error_fingerprints_v2 (organization_id, fingerprint, workflow_id, error_category, "
                    "error_code, component_id, status, occurrence_count, first_seen_at, last_seen_at, "
                    "affected_installations_json, primary_version, sample_run_id, severity, recoverable) "
                    "VALUES (?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    organization_id,
                    fp,
                    wf_id,
                    ev.outcome.errorCategory or "UNKNOWN",
                    ev.outcome.errorCode or "UNKNOWN",
                    comp,
                    ev.occurredAt,
                    ev.occurredAt,
                    json.dumps([installation_id]),
                    ev.release.extensionVersion,
                    ev.workflow.runId if ev.workflow else None,
                    ev.severity,
                    1 if attrs.get("recoverable") is True else 0,
                ),
            )

    def _run_business_date(self, run: dict[str, Any]) -> str | None:
        raw_us = run.get("started_at_us")
        if raw_us is not None:
            return epoch_us_to_business_date(int(raw_us), self.report_timezone)
        parsed = _safe_epoch_us(run.get("started_at"))
        if parsed is not None:
            return epoch_us_to_business_date(parsed, self.report_timezone)
        return None

    def _recompute_daily_buckets_in_tx(
        self,
        cur: Any,
        organization_id: str,
        affected_buckets: set[tuple[str, str, str]],
    ) -> int:
        """Recompute only the specified (metric_date, department_id, workflow_id) daily buckets in-transaction."""
        from app.domain.timestamps import business_date_bounds_us

        written = 0
        for date_key, dept, wf in sorted(affected_buckets):
            cur.execute(
                self.db.adapt_sql(
                    "DELETE FROM workflow_daily_metrics "
                    "WHERE organization_id = ? AND metric_date = ? AND department_id = ? AND workflow_id = ?"
                ),
                (organization_id, date_key, dept, wf),
            )
            start_us, end_excl_us = business_date_bounds_us(date_key, self.report_timezone)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM workflow_runs_v2 "
                    "WHERE organization_id = ? AND workflow_id = ? "
                    "AND COALESCE(department_id, 'unassigned') = ? "
                    "AND started_at_us IS NOT NULL AND started_at_us >= ? AND started_at_us < ?"
                ),
                (organization_id, wf, dept, start_us, end_excl_us),
            )
            runs = [_row_to_dict(r) for r in cur.fetchall() if RunEligibilityPolicy.is_counted_run(_row_to_dict(r))]
            if not runs:
                continue
            users = {r["pseudonymous_user_id"] for r in runs if r.get("pseudonymous_user_id")}
            durations = [float(r["duration_ms"]) for r in runs if r.get("duration_ms") is not None]
            avg_dur = sum(durations) / len(durations) if durations else 0.0
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO workflow_daily_metrics (metric_date, organization_id, department_id, workflow_id, "
                    "run_count, active_users, verified_items, failed_items, unknown_items, error_events, avg_duration_ms) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    date_key,
                    organization_id,
                    dept,
                    wf,
                    len(runs),
                    len(users),
                    sum(int(r["item_verified"] or 0) for r in runs),
                    sum(int(r["item_failed"] or 0) for r in runs),
                    sum(int(r["item_unknown"] or 0) for r in runs),
                    sum(int(r["error_count"] or 0) for r in runs),
                    round(avg_dur, 2),
                ),
            )
            written += 1
        return written

    def _rebuild_all_daily_metrics_in_tx(self, cur: Any, organization_id: str) -> int:
        cur.execute(self.db.adapt_sql("DELETE FROM workflow_daily_metrics WHERE organization_id = ?"), (organization_id,))
        cur.execute(
            self.db.adapt_sql("SELECT * FROM workflow_runs_v2 WHERE organization_id = ?"),
            (organization_id,),
        )
        runs = [_row_to_dict(r) for r in cur.fetchall() if RunEligibilityPolicy.is_counted_run(_row_to_dict(r))]
        buckets: dict[tuple[str, str, str], dict[str, Any]] = defaultdict(
            lambda: {
                "run_count": 0,
                "users": set(),
                "verified_items": 0,
                "failed_items": 0,
                "unknown_items": 0,
                "error_events": 0,
                "durations": [],
            }
        )
        for run in runs:
            date_key = self._run_business_date(run)
            if not date_key:
                continue
            dept = str(run["department_id"] or "unassigned")
            wf = str(run["workflow_id"])
            b = buckets[(date_key, dept, wf)]
            b["run_count"] += 1
            if run.get("pseudonymous_user_id"):
                b["users"].add(run["pseudonymous_user_id"])
            b["verified_items"] += int(run["item_verified"] or 0)
            b["failed_items"] += int(run["item_failed"] or 0)
            b["unknown_items"] += int(run["item_unknown"] or 0)
            b["error_events"] += int(run["error_count"] or 0)
            if run.get("duration_ms") is not None:
                b["durations"].append(float(run["duration_ms"]))

        for (date_key, dept, wf), b in buckets.items():
            avg_dur = sum(b["durations"]) / len(b["durations"]) if b["durations"] else 0.0
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO workflow_daily_metrics (metric_date, organization_id, department_id, workflow_id, "
                    "run_count, active_users, verified_items, failed_items, unknown_items, error_events, avg_duration_ms) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    date_key,
                    organization_id,
                    dept,
                    wf,
                    b["run_count"],
                    len(b["users"]),
                    b["verified_items"],
                    b["failed_items"],
                    b["unknown_items"],
                    b["error_events"],
                    round(avg_dur, 2),
                ),
            )
        return len(buckets)

    def rebuild_daily_metrics(self, organization_id: str) -> int:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            return self._rebuild_all_daily_metrics_in_tx(cur, organization_id)

    # --- Tenant-scoped analytics queries (P1-06) ---

    def get_overview_metrics(
        self,
        scope: TenantScope,
        date_from: str | None = None,
        date_to: str | None = None,
    ) -> dict[str, Any]:
        dept_sql, dept_params = _dept_clause(scope)
        tr = self._resolve_report_range(date_from, date_to)
        time_sql, time_params = tr.sql_clause("started_at_us")
        op_time_sql, op_time_params = tr.sql_clause("last_occurred_at_us")
        visit_time_sql, visit_time_params = tr.sql_clause("occurred_at_us")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
            if strict_biz and scope.restrict_departments:
                exp_depts = _expand_scope_depts_in_tx(cur, self.db, scope)
                r_dept_sql, r_dept_params = _dept_expr_clause_sql(exp_depts, _strict_run_bdept_expr())
                op_dept_sql, op_dept_params = _dept_expr_clause_sql(exp_depts, _strict_run_bdept_expr("wr"))
                ev_dept_sql, ev_dept_params = _dept_expr_clause_sql(exp_depts, _strict_event_bdept_expr("ea"))
                cur.execute(
                    self.db.adapt_sql(f"SELECT * FROM workflow_runs_v2 WHERE organization_id = ?{r_dept_sql}{time_sql}"),
                    tuple([scope.organization_id, *r_dept_params, *time_params]),
                )
                all_runs = [_row_to_dict(r) for r in cur.fetchall()]
                bos_time_sql, bos_time_params = tr.sql_clause("last_occurred_at_us", table_alias="bos")
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT bos.* FROM business_operation_states bos "
                        "LEFT JOIN workflow_runs_v2 wr ON wr.organization_id = bos.organization_id "
                        "AND wr.installation_id = bos.installation_id AND wr.run_id = bos.run_id "
                        f"WHERE bos.organization_id = ?{op_dept_sql}{bos_time_sql}"
                    ),
                    tuple([scope.organization_id, *op_dept_params, *bos_time_params]),
                )
                op_rows = [_row_to_dict(r) for r in cur.fetchall()]
                te_time_sql, te_time_params = tr.sql_clause("occurred_at_us", table_alias="te")
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT COUNT(*) AS cnt FROM telemetry_events te "
                        "LEFT JOIN event_attributions ea ON ea.organization_id = te.organization_id AND ea.event_id = te.event_id "
                        f"WHERE te.organization_id = ? AND te.event_type = 'workflow.opened'{ev_dept_sql}{te_time_sql}"
                    ),
                    tuple([scope.organization_id, *ev_dept_params, *te_time_params]),
                )
                page_visit_count = int(_row_to_dict(cur.fetchone()).get("cnt", 0))
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT te.measurement_classification, COUNT(*) AS cnt FROM telemetry_events te "
                        "LEFT JOIN event_attributions ea ON ea.organization_id = te.organization_id AND ea.event_id = te.event_id "
                        f"WHERE te.organization_id = ? AND te.event_type LIKE ? AND COALESCE(te.measurement_eligible, 0) = 0{ev_dept_sql}{te_time_sql} "
                        "GROUP BY te.measurement_classification"
                    ),
                    tuple([scope.organization_id, "business.item.%", *ev_dept_params, *te_time_params]),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(f"SELECT * FROM workflow_runs_v2 WHERE organization_id = ?{dept_sql}{time_sql}"),
                    tuple([scope.organization_id, *dept_params, *time_params]),
                )
                all_runs = [_row_to_dict(r) for r in cur.fetchall()]
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT * FROM business_operation_states WHERE organization_id = ?{dept_sql}{op_time_sql}"
                    ),
                    tuple([scope.organization_id, *dept_params, *op_time_params]),
                )
                op_rows = [_row_to_dict(r) for r in cur.fetchall()]
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT COUNT(*) AS cnt FROM telemetry_events "
                        f"WHERE organization_id = ? AND event_type = 'workflow.opened'{dept_sql}{visit_time_sql}"
                    ),
                    tuple([scope.organization_id, *dept_params, *visit_time_params]),
                )
                page_visit_count = int(_row_to_dict(cur.fetchone()).get("cnt", 0))
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT measurement_classification, COUNT(*) AS cnt FROM telemetry_events "
                        f"WHERE organization_id = ? AND event_type LIKE ? AND COALESCE(measurement_eligible, 0) = 0{dept_sql}{visit_time_sql} "
                        "GROUP BY measurement_classification"
                    ),
                    tuple([scope.organization_id, "business.item.%", *dept_params, *visit_time_params]),
                )
            inelig_counts: dict[str, int] = {}
            for ir in cur.fetchall():
                d_ir = _row_to_dict(ir)
                inelig_counts[str(d_ir.get("measurement_classification") or "legacy_unclassified")] = int(d_ir.get("cnt") or 0)
            unclassified_event_count = inelig_counts.get("legacy_unclassified", 0)
            incomplete_contract_event_count = inelig_counts.get("incomplete_contract", 0)
            unavailable_contract_event_count = inelig_counts.get("contract_unavailable", 0)
            catalog_pending_approval_event_count = inelig_counts.get("catalog_pending_approval", 0)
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

        # Unified RunEligibilityPolicy: exclude orphan/visit-only/invalid/child runs from top-level counts.
        runs = [r for r in all_runs if RunEligibilityPolicy.is_counted_run(r)]
        sub_workflow_run_count = sum(
            1
            for r in all_runs
            if RunEligibilityPolicy.is_child_run(r) and RunEligibilityPolicy.is_counted_run(r, include_children=True)
        )
        incomplete_run_count = sum(
            1 for r in all_runs if not RunEligibilityPolicy.is_child_run(r) and not RunEligibilityPolicy.is_counted_run(r)
        )
        active_users = {r["pseudonymous_user_id"] for r in runs if r.get("pseudonymous_user_id")}
        active_terminals = {r["installation_id"] for r in runs if r.get("installation_id")}
        op_totals = aggregate_effective_operations(op_rows)
        verified = op_totals["verified"]
        failed = op_totals["failed"]
        unknown = op_totals["unknown"]
        pending_items = op_totals["pending"]
        skipped_items = op_totals["skipped"]
        detected_items = op_totals["detected"]
        processed_items = op_totals["processed"]
        denom = verified + failed
        success_rate = round(verified / denom, 4) if denom > 0 else None
        total_outcomes = verified + failed + unknown
        verification_coverage = round(denom / total_outcomes, 4) if total_outcomes > 0 else None
        automation_wall_ms = sum(int(r["duration_ms"] or 0) for r in runs)

        wf_completed = sum(1 for r in runs if r.get("status") in {"success", "completed"})
        wf_failed = sum(1 for r in runs if r.get("status") == "failed")
        wf_cancelled = sum(1 for r in runs if r.get("status") == "cancelled")
        wf_blocked = sum(1 for r in runs if r.get("status") == "blocked")
        wf_interrupted = sum(1 for r in runs if r.get("status") == "interrupted")
        wf_partial = sum(1 for r in runs if r.get("status") == "partial_success")
        wf_no_op = sum(1 for r in runs if r.get("status") == "no_op")
        wf_unknown = sum(1 for r in runs if r.get("status") == "unknown")
        finished_runs = wf_completed + wf_failed + wf_cancelled + wf_blocked + wf_interrupted + wf_partial + wf_no_op + wf_unknown

        volume_by_unit: dict[str, dict[str, int]] = defaultdict(lambda: {"verified": 0, "failed": 0, "unknown": 0})
        baseline_workload_seconds = 0.0
        matched_any_baseline = False
        for op in op_rows:
            wf_id = str(op["workflow_id"])
            out_kind = str(op.get("effective_outcome") or "unknown").lower()
            cnt = int(op.get("item_count") or 0)
            if out_kind in {"verified", "failed", "unknown"}:
                volume_by_unit[wf_id][out_kind] += cnt
            if out_kind == "verified":
                op_time = str(op.get("first_occurred_at") or op.get("last_occurred_at") or "")
                wf_baselines = [
                    b for b in baselines if b["workflow_id"] == wf_id and _baseline_applies(b, op_time, self.report_timezone)
                ]
                if wf_baselines:
                    matched_any_baseline = True
                    chosen = max(wf_baselines, key=lambda b: str(b["effective_from"]))
                    baseline_workload_seconds += cnt * float(chosen["baseline_seconds_per_unit"])

        unsynced = sum(
            1
            for i in installations
            if classify_installation_status(i.get("last_received_at"), i.get("last_sync_error")) != "healthy"
        )
        synced_installations = len(installations) - unsynced
        latest_sync = max((i["last_received_at"] for i in installations if i.get("last_received_at")), default=None)
        baseline_hours = round(baseline_workload_seconds / 3600.0, 2) if matched_any_baseline else None

        volume_by_unit_list = summarize_volume_by_unit(op_rows)

        return {
            "organizationId": scope.organization_id,
            "reportTimezone": self.report_timezone,
            "timeRange": tr.audit_dict(),
            "pageVisitCount": page_visit_count,
            "workflowStartCount": len(runs),
            "finishedRunCount": finished_runs,
            "workflowCompletedCount": wf_completed,
            "workflowFailedCount": wf_failed,
            "workflowCancelledCount": wf_cancelled,
            "workflowBlockedCount": wf_blocked,
            "workflowInterruptedCount": wf_interrupted,
            "workflowPartialCount": wf_partial,
            "noOpRunCount": wf_no_op,
            "unknownOutcomeRunCount": wf_unknown,
            "incompleteRunCount": incomplete_run_count,
            "subWorkflowRunCount": sub_workflow_run_count,
            "totalRuns": len(runs),
            "activeUsers": len(active_users),
            "activeTerminals": len(active_terminals),
            "identityMode": "pseudonymous_user" if active_users else "terminal_only",
            "effectiveOperationCount": len(op_rows),
            "confirmedOperationCount": len(
                {
                    (str(op["installation_id"]), str(op["workflow_id"]), str(op["operation_id"]))
                    for op in op_rows
                    if str(op.get("effective_outcome")) == "verified"
                }
            ),
            "measurementFactCount": len(op_rows),
            "unclassifiedEventCount": unclassified_event_count,
            "incompleteContractEventCount": incomplete_contract_event_count,
            "unavailableContractEventCount": unavailable_contract_event_count,
            "catalogPendingApprovalEventCount": catalog_pending_approval_event_count,
            "verifiedItems": verified,
            "failedItems": failed,
            "unknownItems": unknown,
            "pendingItems": pending_items,
            "skippedItems": skipped_items,
            "detectedItems": detected_items,
            "processedItems": processed_items,
            "failureAttemptCount": op_totals["failureAttempts"],
            "confirmedSuccessRate": success_rate,
            "verificationCoverageRate": verification_coverage,
            "volumeByWorkflow": dict(volume_by_unit),
            "volumeByUnit": volume_by_unit_list,
            "automationWallClockHours": round(automation_wall_ms / 3_600_000.0, 3),
            "baselineWorkloadHours": baseline_hours,
            "humanInterventionHours": None,
            # Never equate baselineWorkloadHours to net labor saved without measured human intervention time (R07.4).
            "estimatedNetLaborSavedHours": None,
            "estimatedSavedHours": None,
            "totalInstallations": len(installations),
            "syncedInstallations": synced_installations,
            "unsyncedInstallations": unsynced,
            "lastDataSyncedAt": latest_sync,
        }

    def get_workflow_metrics(
        self,
        scope: TenantScope,
        date_from: str | None = None,
        date_to: str | None = None,
        *,
        legacy_map: dict[str, dict[str, Any]] | None = None,
        group_by: str = "raw",
    ) -> list[dict[str, Any]]:
        dept_sql, dept_params = _dept_clause(scope)
        tr = self._resolve_report_range(date_from, date_to)
        time_sql, time_params = tr.sql_clause("started_at_us")
        op_time_sql, op_time_params = tr.sql_clause("last_occurred_at_us")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
            if strict_biz and scope.restrict_departments:
                exp_depts = _expand_scope_depts_in_tx(cur, self.db, scope)
                r_dept_sql, r_dept_params = _dept_expr_clause_sql(exp_depts, _strict_run_bdept_expr())
                op_dept_sql, op_dept_params = _dept_expr_clause_sql(exp_depts, _strict_run_bdept_expr("wr"))
                cur.execute(
                    self.db.adapt_sql(f"SELECT * FROM workflow_runs_v2 WHERE organization_id = ?{r_dept_sql}{time_sql}"),
                    tuple([scope.organization_id, *r_dept_params, *time_params]),
                )
                all_runs = [_row_to_dict(r) for r in cur.fetchall()]
                bos_time_sql, bos_time_params = tr.sql_clause("last_occurred_at_us", table_alias="bos")
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT bos.* FROM business_operation_states bos "
                        "LEFT JOIN workflow_runs_v2 wr ON wr.organization_id = bos.organization_id "
                        "AND wr.installation_id = bos.installation_id AND wr.run_id = bos.run_id "
                        f"WHERE bos.organization_id = ?{op_dept_sql}{bos_time_sql}"
                    ),
                    tuple([scope.organization_id, *op_dept_params, *bos_time_params]),
                )
                all_ops = [_row_to_dict(r) for r in cur.fetchall()]
            else:
                cur.execute(
                    self.db.adapt_sql(f"SELECT * FROM workflow_runs_v2 WHERE organization_id = ?{dept_sql}{time_sql}"),
                    tuple([scope.organization_id, *dept_params, *time_params]),
                )
                all_runs = [_row_to_dict(r) for r in cur.fetchall()]
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT * FROM business_operation_states WHERE organization_id = ?{dept_sql}{op_time_sql}"
                    ),
                    tuple([scope.organization_id, *dept_params, *op_time_params]),
                )
                all_ops = [_row_to_dict(r) for r in cur.fetchall()]
        runs = [r for r in all_runs if RunEligibilityPolicy.is_counted_run(r)]
        lmap = legacy_map or {}

        def _key(wf_id: str) -> str:
            if group_by == "canonical" and wf_id in lmap:
                return str(lmap[wf_id].get("canonicalWorkflowId") or wf_id)
            return wf_id

        grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in runs:
            grouped[_key(str(r["workflow_id"]))].append(r)
        ops_by_wf: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for op in all_ops:
            ops_by_wf[_key(str(op["workflow_id"]))].append(op)

        all_keys = sorted(set(grouped.keys()) | set(ops_by_wf.keys()))
        items: list[dict[str, Any]] = []
        for wf_id in all_keys:
            rows = grouped.get(wf_id, [])
            wf_ops = ops_by_wf.get(wf_id, [])
            durations = [float(r["duration_ms"]) for r in rows if r.get("duration_ms") is not None]
            op_totals = aggregate_effective_operations(wf_ops)
            verified = op_totals["verified"]
            failed = op_totals["failed"]
            unknown = op_totals["unknown"]
            denom = verified + failed
            legacy_info = lmap.get(wf_id) if group_by != "canonical" else None
            items.append(
                {
                    "workflowId": wf_id,
                    "canonicalWorkflowId": str(legacy_info.get("canonicalWorkflowId")) if legacy_info else wf_id,
                    "legacyAlias": legacy_info is not None,
                    "categoryId": (rows[0].get("category_id") if rows else None) or "uncategorized",
                    "runCount": len(rows),
                    "activeUsers": len({r["pseudonymous_user_id"] for r in rows if r.get("pseudonymous_user_id")}),
                    "verifiedItems": verified,
                    "failedItems": failed,
                    "unknownItems": unknown,
                    "pendingItems": op_totals["pending"],
                    "skippedItems": op_totals["skipped"],
                    "failureAttempts": op_totals["failureAttempts"],
                    "confirmedSuccessRate": round(verified / denom, 4) if denom > 0 else None,
                    "volumeByUnit": summarize_volume_by_unit(wf_ops),
                    "avgDurationMs": round(sum(durations) / len(durations), 1) if durations else 0.0,
                    "p50DurationMs": round(percentile(durations, 50), 1),
                    "p95DurationMs": round(percentile(durations, 95), 1),
                    "errorCount": sum(int(r["error_count"] or 0) for r in rows),
                }
            )
        return items

    def get_department_metrics(
        self,
        scope: TenantScope,
        date_from: str | None = None,
        date_to: str | None = None,
    ) -> list[dict[str, Any]]:
        dept_sql, dept_params = _dept_clause(scope)
        tr = self._resolve_report_range(date_from, date_to)
        time_sql, time_params = tr.sql_clause("started_at_us")
        op_time_sql, op_time_params = tr.sql_clause("last_occurred_at_us")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            strict_biz = org_has_identity_data_in_tx(cur, self.db, scope.organization_id)
            if strict_biz:
                exp_depts = _expand_scope_depts_in_tx(cur, self.db, scope)
                r_dept_sql, r_dept_params = _dept_expr_clause_sql(exp_depts, _strict_run_bdept_expr())
                op_dept_sql, op_dept_params = _dept_expr_clause_sql(exp_depts, _strict_run_bdept_expr("wr"))
                cur.execute(
                    self.db.adapt_sql(f"SELECT * FROM workflow_runs_v2 WHERE organization_id = ?{r_dept_sql}{time_sql}"),
                    tuple([scope.organization_id, *r_dept_params, *time_params]),
                )
                all_runs = [_row_to_dict(r) for r in cur.fetchall()]
                bos_time_sql, bos_time_params = tr.sql_clause("last_occurred_at_us", table_alias="bos")
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT bos.*, {_strict_run_bdept_expr('wr')} AS _eff_bdept "
                        "FROM business_operation_states bos "
                        "LEFT JOIN workflow_runs_v2 wr ON wr.organization_id = bos.organization_id "
                        "AND wr.installation_id = bos.installation_id AND wr.run_id = bos.run_id "
                        f"WHERE bos.organization_id = ?{op_dept_sql}{bos_time_sql}"
                    ),
                    tuple([scope.organization_id, *op_dept_params, *bos_time_params]),
                )
                all_ops = [_row_to_dict(r) for r in cur.fetchall()]
            else:
                cur.execute(
                    self.db.adapt_sql(f"SELECT * FROM workflow_runs_v2 WHERE organization_id = ?{dept_sql}{time_sql}"),
                    tuple([scope.organization_id, *dept_params, *time_params]),
                )
                all_runs = [_row_to_dict(r) for r in cur.fetchall()]
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT * FROM business_operation_states WHERE organization_id = ?{dept_sql}{op_time_sql}"
                    ),
                    tuple([scope.organization_id, *dept_params, *op_time_params]),
                )
                all_ops = [_row_to_dict(r) for r in cur.fetchall()]
        runs = [r for r in all_runs if RunEligibilityPolicy.is_counted_run(r)]
        grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in runs:
            if strict_biz:
                dept_key = (
                    str(r["business_department_id"])
                    if str(r.get("department_state")) == "resolved" and r.get("business_department_id")
                    else "unassigned"
                )
            else:
                dept_key = str(r.get("department_id") or "unassigned")
            grouped[dept_key].append(r)
        ops_by_dept: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for op in all_ops:
            dept_key = str(op.get("_eff_bdept") or "unassigned") if strict_biz else str(op.get("department_id") or "unassigned")
            ops_by_dept[dept_key].append(op)

        results: list[dict[str, Any]] = []
        for dept_id, rows in sorted(grouped.items()):
            op_totals = aggregate_effective_operations(ops_by_dept.get(dept_id, []))
            verified = op_totals["verified"]
            failed = op_totals["failed"]
            denom = verified + failed
            results.append(
                {
                    "departmentId": dept_id,
                    "runCount": len(rows),
                    "activeUsers": len({r["pseudonymous_user_id"] for r in rows if r.get("pseudonymous_user_id")}),
                    "workflowCount": len({r["workflow_id"] for r in rows}),
                    "verifiedItems": verified,
                    "failedItems": failed,
                    "unknownItems": op_totals["unknown"],
                    "pendingItems": op_totals["pending"],
                    "skippedItems": op_totals["skipped"],
                    "confirmedSuccessRate": round(verified / denom, 4) if denom > 0 else None,
                    "volumeByUnit": summarize_volume_by_unit(ops_by_dept.get(dept_id, [])),
                }
            )
        return results

    def reclassify_events(
        self,
        organization_id: str,
        catalog: Any,
        *,
        dry_run: bool = False,
    ) -> dict[str, Any]:
        """Re-evaluate recoverable / unclassified business.item.* raw events against the active trusted catalog."""
        now_ts = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT event_id, installation_id, workflow_id, event_type, metrics_json, attributes_json, "
                    "measurement_classification, measurement_eligible, "
                    "catalog_identity_state, original_catalog_version, original_catalog_digest "
                    "FROM telemetry_events "
                    "WHERE organization_id = ? AND event_type LIKE ? "
                    "AND (COALESCE(measurement_eligible, 0) = 0 OR measurement_classification IN (?, ?, ?, ?, ?, ?))"
                ),
                (
                    organization_id,
                    "business.item.%",
                    "contract_unavailable",
                    "legacy_unclassified",
                    "incomplete_contract",
                    "catalog_pending_approval",
                    "historical_contract_required",
                    "invalid_catalog_reference",
                ),
            )
            candidates = [_row_to_dict(r) for r in cur.fetchall()]
            promoted = 0
            still_isolated = 0
            rejected_count = 0
            touched_ops: set[tuple[str, str, str, str, str]] = set()
            for r in candidates:
                metrics = json.loads(str(r["metrics_json"])) if r.get("metrics_json") else None
                attrs = json.loads(str(r["attributes_json"])) if r.get("attributes_json") else None
                # B01: Never auto-promote legacy_unknown / capture_unavailable / invalid_reference on ordinary reclassify!
                stored_state = str(r.get("catalog_identity_state") or "") or None
                if stored_state in {"legacy_unknown", "capture_unavailable", "invalid_reference"}:
                    still_isolated += 1
                    continue
                res = catalog.validate_business_event(
                    event_type=str(r["event_type"]),
                    workflow_id=str(r["workflow_id"]) if r.get("workflow_id") else None,
                    metrics=metrics,
                    attributes=attrs,
                    catalog_version=str(r["original_catalog_version"]) if r.get("original_catalog_version") else None,
                    catalog_digest=str(r["original_catalog_digest"]) if r.get("original_catalog_digest") else None,
                    catalog_identity_state=stored_state,
                )
                if not res.ok:
                    rejected_count += 1
                    continue
                if not res.eligible_for_business_projection:
                    still_isolated += 1
                    continue
                promoted += 1
                if not dry_run:
                    ev_attrs = attrs or {}
                    op_id = str(ev_attrs.get("operationId") or ev_attrs.get("businessItemId") or r["event_id"])
                    m_id = str(res.normalized_metric_id or ev_attrs.get("metricId") or "default")
                    b_unit = str(res.normalized_business_unit or ev_attrs.get("businessUnit") or "unknown_unit")
                    mv = res.normalized_measurement_version
                    if mv is None:
                        try:
                            mv = int(ev_attrs["measurementVersion"]) if ev_attrs.get("measurementVersion") is not None else None
                        except (TypeError, ValueError):
                            mv = None
                    old_eligible = int(r.get("measurement_eligible") or 0)
                    old_classification = str(r.get("measurement_classification") or "")
                    cur.execute(
                        self.db.adapt_sql(
                            "UPDATE telemetry_events SET measurement_classification = ?, measurement_eligible = 1, "
                            "metric_id = ?, business_unit = ?, measurement_version = ? WHERE event_id = ?"
                        ),
                        (res.classification, m_id, b_unit, mv, r["event_id"]),
                    )
                    if old_eligible == 0:
                        cur.execute(
                            self.db.adapt_sql(
                                "INSERT INTO telemetry_catalog_identity_audit "
                                "(id, organization_id, event_id, previous_state, new_state, "
                                "resolved_catalog_version, resolved_catalog_digest, resolution_source, actor_id, created_at) "
                                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                            ),
                            (
                                f"ida_{uuid4().hex[:12]}",
                                organization_id,
                                str(r["event_id"]),
                                old_classification or None,
                                res.classification,
                                str(r.get("original_catalog_version") or "") or None,
                                str(r.get("original_catalog_digest") or "") or None,
                                "measurements.reclassify",
                                "system",
                                now_ts,
                            ),
                        )
                    touched_ops.add((organization_id, str(r["installation_id"]), str(r["workflow_id"] or "unknown"), op_id, m_id))
            if not dry_run:
                for org_id, inst_id, wf_id, op_id, m_id in sorted(touched_ops):
                    self._rebuild_operation_projection(cur, org_id, inst_id, wf_id, op_id, m_id, now_ts)
        return {
            "organizationId": organization_id,
            "dryRun": dry_run,
            "scanned": len(candidates),
            "promoted": promoted,
            "stillIsolated": still_isolated,
            "rejected": rejected_count,
            "rebuiltOperations": len(touched_ops) if not dry_run else 0,
        }

    def _enrich_runs_with_identity_in_tx(
        self,
        cur: Any,
        scope: TenantScope,
        rows: list[dict[str, Any]],
        *,
        include_aliases: bool = False,
    ) -> None:
        if not rows:
            return
        dept_name_map: dict[str, str] = {}
        cur.execute(
            self.db.adapt_sql("SELECT department_id, name, parent_department_id FROM departments WHERE organization_id = ?"),
            (scope.organization_id,),
        )
        dept_rows = [_row_to_dict(r) for r in cur.fetchall()]
        children_by_parent: dict[str, list[str]] = defaultdict(list)
        for dr in dept_rows:
            did = str(dr.get("department_id") or "")
            if did:
                dept_name_map[did] = str(dr.get("name") or did)
                pid = str(dr.get("parent_department_id") or "").strip()
                if pid:
                    children_by_parent[pid].append(did)

        allowed_depts: set[str] | None = None
        if scope.restrict_departments:
            if not scope.department_ids or scope.department_ids == ("__denied__",):
                allowed_depts = set()
            else:
                allowed_depts = set()
                stack = list(scope.department_ids)
                while stack:
                    cur_d = stack.pop()
                    if cur_d in allowed_depts:
                        continue
                    allowed_depts.add(cur_d)
                    for ch in children_by_parent.get(cur_d, ()):
                        if ch not in allowed_depts:
                            stack.append(ch)

        resolved_acct_ids = sorted(
            {str(r["account_id"]) for r in rows if r.get("account_id") and str(r.get("account_state") or "") == "resolved"}
        )
        acct_meta_map: dict[str, dict[str, Any]] = {}
        if resolved_acct_ids:
            ph = ", ".join(["?"] * len(resolved_acct_ids))
            try:
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT account_id, display_alias FROM telemetry_accounts "
                        f"WHERE organization_id = ? AND account_id IN ({ph})"
                    ),
                    tuple([scope.organization_id, *resolved_acct_ids]),
                )
                for ar in cur.fetchall():
                    ad = _row_to_dict(ar)
                    acct_meta_map[str(ad["account_id"])] = ad
            except Exception:
                pass

        fallback_inst_ids = sorted(
            {
                str(r["installation_id"])
                for r in rows
                if r.get("installation_id") and not (r.get("account_id") and str(r.get("account_state") or "") == "resolved")
            }
        )
        inst_fallback_map: dict[str, dict[str, Any]] = {}
        if fallback_inst_ids:
            ph_i = ", ".join(["?"] * len(fallback_inst_ids))
            try:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT ai.installation_id, ai.account_id, a.display_alias, a.current_business_department_id "
                        "FROM account_installations ai "
                        "JOIN telemetry_accounts a "
                        "ON a.organization_id = ai.organization_id AND a.account_id = ai.account_id "
                        f"WHERE ai.organization_id = ? AND ai.installation_id IN ({ph_i}) "
                        "ORDER BY ai.last_observed_at DESC"
                    ),
                    tuple([scope.organization_id, *fallback_inst_ids]),
                )
                for ir in cur.fetchall():
                    id_row = _row_to_dict(ir)
                    iid = str(id_row.get("installation_id") or "")
                    if not iid or iid in inst_fallback_map:
                        continue
                    bdept = (
                        str(id_row["current_business_department_id"]) if id_row.get("current_business_department_id") else None
                    )
                    if allowed_depts is not None and bdept and bdept not in allowed_depts:
                        continue
                    inst_fallback_map[iid] = id_row
            except Exception:
                pass

        for r in rows:
            acct_id = str(r["account_id"]) if r.get("account_id") else None
            is_acct_resolved = bool(acct_id and str(r.get("account_state") or "") == "resolved")
            bdept_id = str(r["business_department_id"]) if r.get("business_department_id") else None
            is_dept_resolved = bool(bdept_id and str(r.get("department_state") or "") == "resolved")

            if is_acct_resolved and acct_id:
                short_alias = f"账号-{acct_id.replace('acct_', '')[:6].upper()}"
                meta = acct_meta_map.get(acct_id, {})
                r["account_display_alias"] = str(meta.get("display_alias") or short_alias) if include_aliases else short_alias
                r["business_department_name"] = dept_name_map.get(bdept_id, bdept_id) if (is_dept_resolved and bdept_id) else None
                r["installation_account_id"] = None
                r["installation_account_alias"] = None
                r["installation_department_id"] = None
                r["installation_department_name"] = None
                r["identity_attribution_source"] = "run"
            else:
                r["account_display_alias"] = None
                r["business_department_name"] = dept_name_map.get(bdept_id, bdept_id) if (is_dept_resolved and bdept_id) else None
                fb = inst_fallback_map.get(str(r.get("installation_id") or ""))
                if fb and fb.get("account_id"):
                    fb_acct_id = str(fb["account_id"])
                    fb_short = f"账号-{fb_acct_id.replace('acct_', '')[:6].upper()}"
                    fb_dept = str(fb["current_business_department_id"]) if fb.get("current_business_department_id") else None
                    r["installation_account_id"] = fb_acct_id
                    r["installation_account_alias"] = str(fb.get("display_alias") or fb_short) if include_aliases else fb_short
                    r["installation_department_id"] = fb_dept
                    r["installation_department_name"] = dept_name_map.get(fb_dept, fb_dept) if fb_dept else None
                    r["identity_attribution_source"] = "installation_fallback"
                else:
                    r["installation_account_id"] = None
                    r["installation_account_alias"] = None
                    r["installation_department_id"] = None
                    r["installation_department_name"] = None
                    r["identity_attribution_source"] = "none"

    def list_runs(
        self,
        scope: TenantScope,
        workflow_id: str | None = None,
        status: str | None = None,
        version: str | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
        limit: int = 50,
        offset: int = 0,
        installation_id: str | None = None,
        run_group: str = "all",
        category: str | None = None,
        timezone: str | None = None,
        weekday: int | None = None,
        hour: int | None = None,
        cursor: str | None = None,
        include_aliases: bool = False,
    ) -> dict[str, Any]:
        import base64
        import hashlib
        from datetime import UTC, datetime
        from zoneinfo import ZoneInfo

        from app.domain.timestamps import epoch_us_to_datetime_utc

        valid_groups = {"all", "counted", "subflow", "orphan", "uncounted"}
        if run_group not in valid_groups:
            raise ReportTimeRangeError("INVALID_RUN_GROUP", f"Unsupported runGroup: {run_group!r}")
        if weekday is not None and not (0 <= int(weekday) <= 6):
            raise ReportTimeRangeError("INVALID_TIME_FILTER", f"weekday must be between 0 and 6, got {weekday!r}")
        if hour is not None and not (0 <= int(hour) <= 23):
            raise ReportTimeRangeError("INVALID_TIME_FILTER", f"hour must be between 0 and 23, got {hour!r}")
        dept_sql, dept_params = _dept_clause(scope)
        tr = self._resolve_report_range(date_from, date_to, timezone=timezone)
        time_sql, time_params = tr.sql_clause("started_at_us")
        clauses = ["organization_id = ?"]
        params: list[Any] = [scope.organization_id]
        if workflow_id:
            clauses.append("workflow_id = ?")
            params.append(workflow_id)
        if installation_id:
            clauses.append("installation_id = ?")
            params.append(installation_id)
        if status:
            clauses.append("status = ?")
            params.append(status)
        if version:
            clauses.append("extension_version = ?")
            params.append(version)
        if category:
            clauses.append("category_id = ?")
            params.append(category)

        # Push weekday/hour filter directly into SQL when timezone has fixed offset (or PG AT TIME ZONE).
        tz_time_sql = ""
        tz_time_params: list[Any] = []
        python_time_filter = False
        if weekday is not None or hour is not None:
            if self.db.is_postgres:
                if weekday is not None:
                    tz_time_sql += " AND started_at_us IS NOT NULL AND (EXTRACT(ISODOW FROM (to_timestamp(started_at_us / 1000000.0) AT TIME ZONE ?))::int - 1) = ?"
                    tz_time_params.extend([tr.timezone, int(weekday)])
                if hour is not None:
                    tz_time_sql += " AND started_at_us IS NOT NULL AND EXTRACT(HOUR FROM (to_timestamp(started_at_us / 1000000.0) AT TIME ZONE ?))::int = ?"
                    tz_time_params.extend([tr.timezone, int(hour)])
            else:
                tz = ZoneInfo(tr.timezone)
                samples = [datetime(2026, 1, 15, tzinfo=UTC), datetime(2026, 7, 15, tzinfo=UTC)]
                if tr.from_us is not None:
                    samples.append(epoch_us_to_datetime_utc(tr.from_us))
                if tr.to_us is not None:
                    samples.append(epoch_us_to_datetime_utc(tr.to_us))
                offsets = {s.astimezone(tz).utcoffset() for s in samples}
                if len(offsets) == 1:
                    off = next(iter(offsets))
                    off_sec = int(off.total_seconds()) if off is not None else 0
                    non_neg = tr.from_us is not None and tr.from_us >= 0
                    if weekday is not None:
                        if non_neg:
                            tz_time_sql += (
                                " AND started_at_us IS NOT NULL AND ((((started_at_us / 1000000) + ?) / 86400) + 3) % 7 = ?"
                            )
                        else:
                            tz_time_sql += " AND started_at_us IS NOT NULL AND ((CAST(strftime('%w', (started_at_us / 1000000) + ?, 'unixepoch') AS INTEGER) + 6) % 7) = ?"
                        tz_time_params.extend([off_sec, int(weekday)])
                    if hour is not None:
                        if non_neg:
                            tz_time_sql += " AND started_at_us IS NOT NULL AND (((started_at_us / 1000000) + ?) / 3600) % 24 = ?"
                        else:
                            tz_time_sql += " AND started_at_us IS NOT NULL AND CAST(strftime('%H', (started_at_us / 1000000) + ?, 'unixepoch') AS INTEGER) = ?"
                        tz_time_params.extend([off_sec, int(hour)])
                else:
                    python_time_filter = True

        # Exact SQL mirror of RunEligibilityPolicy.is_counted_run / is_child_run / missing_start
        valid_list = ", ".join(f"'{s}'" for s in sorted(RunEligibilityPolicy.VALID_STATUSES))
        term_list = ", ".join(f"'{s}'" for s in sorted(RunEligibilityPolicy.TERMINAL_STATUSES))
        is_child_expr = "(parent_run_id IS NOT NULL AND TRIM(parent_run_id) != '')"
        is_counted_expr = (
            f"NOT {is_child_expr} "
            "AND LOWER(TRIM(COALESCE(status, ''))) != 'visit_only' "
            f"AND (TRIM(COALESCE(status, '')) = '' OR LOWER(TRIM(status)) IN ({valid_list})) "
            "AND LOWER(TRIM(COALESCE(status, ''))) != 'missing_start' "
            "AND ("
            "  COALESCE(has_wal_pending, 0) = 1 "
            "  OR LOWER(TRIM(COALESCE(completeness_status, ''))) != 'missing_start' "
            f"  OR LOWER(TRIM(COALESCE(status, ''))) IN ({term_list})"
            ")"
        )
        grp_case = (
            f"CASE WHEN {is_counted_expr} THEN 'counted' "
            f"WHEN {is_child_expr} THEN 'subflow' "
            "WHEN LOWER(TRIM(COALESCE(completeness_status, ''))) = 'missing_start' THEN 'orphan' "
            "ELSE 'uncounted' END"
        )

        base_where = " AND ".join(clauses) + dept_sql + time_sql + tz_time_sql
        base_params = [*params, *dept_params, *time_params, *tz_time_params]
        safe_limit = max(1, min(limit, 200))
        safe_offset = max(0, offset)
        valid_group = run_group

        filter_digest = hashlib.sha256(
            json.dumps(
                {
                    "org": scope.organization_id,
                    "dept": sorted(scope.department_ids) if scope.restrict_departments else None,
                    "wf": workflow_id,
                    "inst": installation_id,
                    "st": status,
                    "ver": version,
                    "cat": category,
                    "grp": valid_group,
                    "from": date_from,
                    "to": date_to,
                    "tz": tr.timezone,
                    "wd": weekday,
                    "hr": hour,
                },
                sort_keys=True,
            ).encode("utf-8")
        ).hexdigest()[:16]

        cursor_tuple: tuple[int, str, str] | None = None
        if cursor:
            try:
                raw_c = json.loads(base64.urlsafe_b64decode(cursor.encode("ascii")).decode("utf-8"))
                if raw_c.get("org") != scope.organization_id or raw_c.get("fd") != filter_digest:
                    raise ValueError("cursor_scope_mismatch")
                cursor_tuple = (int(raw_c["ts"]), str(raw_c["inst"]), str(raw_c["rid"]))
            except Exception as exc:
                raise ReportTimeRangeError("INVALID_CURSOR", "Malformed or mismatched pagination cursor") from exc

        if python_time_filter:
            with self.db.transaction() as conn:
                cur = conn.cursor()
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT *, ({grp_case}) AS run_group FROM workflow_runs_v2 WHERE {base_where} "
                        "ORDER BY started_at_us DESC, installation_id DESC, run_id DESC"
                    ),
                    tuple(base_params),
                )
                all_rows = [_row_to_dict(r) for r in cur.fetchall()]
            tz = ZoneInfo(tr.timezone)
            kept: list[dict[str, Any]] = []
            for rd in all_rows:
                raw_us = rd.get("started_at_us")
                if raw_us is None:
                    continue
                local_dt = epoch_us_to_datetime_utc(int(raw_us)).astimezone(tz)
                if weekday is not None and local_dt.weekday() != int(weekday):
                    continue
                if hour is not None and local_dt.hour != int(hour):
                    continue
                kept.append(rd)
            group_counts = {"counted": 0, "subflow": 0, "orphan": 0, "uncounted": 0}
            for rd in kept:
                group_counts[str(rd["run_group"])] += 1
            all_total = len(kept)
            filtered = kept if valid_group == "all" else [r for r in kept if r["run_group"] == valid_group]
            total = len(filtered)
            items = filtered[safe_offset : safe_offset + safe_limit]
            return {
                "total": total,
                "allTotal": all_total,
                "runGroup": valid_group,
                "groupCounts": group_counts,
                "limit": safe_limit,
                "offset": safe_offset,
                "nextCursor": None,
                "items": items,
            }

        page_where = base_where
        page_params = list(base_params)
        if valid_group == "counted":
            page_where += f" AND ({is_counted_expr})"
        elif valid_group == "subflow":
            page_where += f" AND ({is_child_expr}) AND NOT ({is_counted_expr})"
        elif valid_group == "orphan":
            page_where += f" AND NOT ({is_child_expr}) AND NOT ({is_counted_expr}) AND LOWER(TRIM(COALESCE(completeness_status, ''))) = 'missing_start'"
        elif valid_group == "uncounted":
            page_where += f" AND NOT ({is_child_expr}) AND NOT ({is_counted_expr}) AND LOWER(TRIM(COALESCE(completeness_status, ''))) != 'missing_start'"

        if cursor_tuple is not None:
            c_ts, c_inst, c_rid = cursor_tuple
            page_where += (
                " AND (started_at_us < ? OR (started_at_us = ? AND installation_id < ?) "
                "OR (started_at_us = ? AND installation_id = ? AND run_id < ?))"
            )
            page_params.extend([c_ts, c_ts, c_inst, c_ts, c_inst, c_rid])
            limit_clause = "LIMIT ?"
            page_params.append(safe_limit + 1)
        else:
            limit_clause = "LIMIT ? OFFSET ?"
            page_params.extend([safe_limit + 1, safe_offset])

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT ({grp_case}) AS rg, COUNT(*) AS cnt FROM workflow_runs_v2 WHERE {base_where} GROUP BY rg"
                ),
                tuple(base_params),
            )
            group_counts = {"counted": 0, "subflow": 0, "orphan": 0, "uncounted": 0}
            for gr in cur.fetchall():
                gd = _row_to_dict(gr)
                rg_key = str(gd.get("rg") or "uncounted")
                if rg_key in group_counts:
                    group_counts[rg_key] = int(gd.get("cnt") or 0)

            cur.execute(
                self.db.adapt_sql(
                    f"SELECT *, ({grp_case}) AS run_group FROM workflow_runs_v2 WHERE {page_where} "
                    f"ORDER BY started_at_us DESC, installation_id DESC, run_id DESC {limit_clause}"
                ),
                tuple(page_params),
            )
            page_rows = [_row_to_dict(r) for r in cur.fetchall()]
            items_in_tx = page_rows[:safe_limit]
            self._enrich_runs_with_identity_in_tx(cur, scope, items_in_tx, include_aliases=include_aliases)

        has_more = len(page_rows) > safe_limit
        items = items_in_tx
        next_cursor: str | None = None
        if has_more and items and items[-1].get("started_at_us") is not None:
            last = items[-1]
            c_payload = json.dumps(
                {
                    "org": scope.organization_id,
                    "fd": filter_digest,
                    "ts": int(last["started_at_us"]),
                    "inst": str(last.get("installation_id") or ""),
                    "rid": str(last.get("run_id") or ""),
                },
                separators=(",", ":"),
            ).encode("utf-8")
            next_cursor = base64.urlsafe_b64encode(c_payload).decode("ascii")

        all_total = sum(group_counts.values())
        total = all_total if valid_group == "all" else group_counts[valid_group]
        return {
            "total": total,
            "allTotal": all_total,
            "runGroup": valid_group,
            "groupCounts": group_counts,
            "limit": safe_limit,
            "offset": safe_offset,
            "nextCursor": next_cursor,
            "items": items,
        }

    def get_run_detail(
        self,
        scope: TenantScope,
        installation_id: str,
        run_id: str,
        *,
        include_aliases: bool = False,
    ) -> dict[str, Any] | None:
        dept_sql, dept_params = _dept_clause(scope)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT * FROM workflow_runs_v2 WHERE organization_id = ? AND installation_id = ? AND run_id = ?{dept_sql}"
                ),
                tuple([scope.organization_id, installation_id, run_id, *dept_params]),
            )
            row = cur.fetchone()
            if not row:
                return None
            detail = _row_to_dict(row)
            self._enrich_runs_with_identity_in_tx(cur, scope, [detail], include_aliases=include_aliases)
            return detail

    def get_run_spans(self, scope: TenantScope, run_id: str, installation_id: str | None = None) -> list[dict[str, Any]]:
        dept_sql, dept_params = _dept_clause(scope)
        inst_sql = " AND installation_id = ?" if installation_id else ""
        inst_params = [installation_id] if installation_id else []
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT event_id, event_type, severity, occurred_at, installation_id, trace_id, span_id, parent_span_id, "
                    "step_id, capability_id, outcome_status, duration_ms, error_code, error_category, "
                    "side_effect_state, attributes_json, "
                    "api_host, api_path, api_action, http_method, http_status, transport FROM telemetry_events "
                    f"WHERE organization_id = ? AND run_id = ?{inst_sql}{dept_sql} ORDER BY occurred_at ASC, sequence ASC"
                ),
                tuple([scope.organization_id, run_id, *inst_params, *dept_params]),
            )
            return [_row_to_dict(r) for r in cur.fetchall()]

    def count_run_installations(self, scope: TenantScope, run_id: str) -> int:
        dept_sql, dept_params = _dept_clause(scope)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT COUNT(DISTINCT installation_id) AS cnt FROM telemetry_events "
                    f"WHERE organization_id = ? AND run_id = ?{dept_sql}"
                ),
                tuple([scope.organization_id, run_id, *dept_params]),
            )
            return int(_row_to_dict(cur.fetchone()).get("cnt", 0))

    def _select_rebuild_scope_in_tx(
        self,
        cur: Any,
        organization_id: str,
        *,
        tr: ReportTimeRange,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        operation_id: str | None = None,
        metric_id: str | None = None,
    ) -> tuple[list[tuple[str, str]], list[tuple[str, str, str, str]], bool]:
        """Shared selection logic for dry_run, verify_only, and real scoped rebuild (F1)."""
        scoped = bool(workflow_id or installation_id or tr.is_bounded or operation_id or metric_id)

        op_clauses = ["organization_id = ?", "event_type LIKE ?", "COALESCE(measurement_eligible, 0) = 1"]
        op_params: list[Any] = [organization_id, "business.item.%"]
        if workflow_id:
            op_clauses.append("workflow_id = ?")
            op_params.append(workflow_id)
        if installation_id:
            op_clauses.append("installation_id = ?")
            op_params.append(installation_id)
        if operation_id:
            op_clauses.append("operation_id = ?")
            op_params.append(operation_id)
        if metric_id:
            op_clauses.append("metric_id = ?")
            op_params.append(metric_id)
        ev_time_sql, ev_time_params = tr.sql_clause("occurred_at_us")
        cur.execute(
            self.db.adapt_sql(
                "SELECT event_id, installation_id, workflow_id, run_id, operation_id, metric_id, attributes_json "
                "FROM telemetry_events WHERE " + " AND ".join(op_clauses) + ev_time_sql
            ),
            tuple([*op_params, *ev_time_params]),
        )
        op_keys: set[tuple[str, str, str, str]] = set()
        op_run_pairs: set[tuple[str, str]] = set()
        for row in cur.fetchall():
            d = _row_to_dict(row)
            attrs = json.loads(str(d["attributes_json"])) if d.get("attributes_json") else {}
            wf = str(d.get("workflow_id") or "unknown")
            op_id = str(d.get("operation_id") or attrs.get("operationId") or attrs.get("businessItemId") or d["event_id"])
            m_id = str(d.get("metric_id") or attrs.get("metricId") or "default")
            inst_id = str(d["installation_id"])
            op_keys.add((inst_id, wf, op_id, m_id))
            if d.get("run_id"):
                op_run_pairs.add((inst_id, str(d["run_id"])))

        if operation_id or metric_id:
            # When filtering by operation_id / metric_id, affected runs are strictly those tied to matching operations.
            pairs = sorted(op_run_pairs)
        else:
            clauses = ["organization_id = ?", "run_id IS NOT NULL", "event_type != 'workflow.opened'"]
            params: list[Any] = [organization_id]
            if workflow_id:
                clauses.append("workflow_id = ?")
                params.append(workflow_id)
            if installation_id:
                clauses.append("installation_id = ?")
                params.append(installation_id)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT DISTINCT installation_id, run_id FROM telemetry_events WHERE " + " AND ".join(clauses) + ev_time_sql
                ),
                tuple([*params, *ev_time_params]),
            )
            pairs = sorted({(str(r["installation_id"]), str(r["run_id"])) for r in cur.fetchall()} | op_run_pairs)
        return pairs, sorted(op_keys), scoped

    def _compute_key_scoped_reconciliation_in_tx(
        self,
        cur: Any,
        organization_id: str,
        *,
        target_run_keys: list[tuple[str, str]],
        target_op_keys: list[tuple[str, str, str, str]],
        op_filter_active: bool,
        tr: ReportTimeRange,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        operation_id: str | None = None,
        metric_id: str | None = None,
    ) -> dict[str, Any]:
        """Reconcile strictly against the frozen rebuild target keys (CR P1-2)."""
        run_key_set: set[tuple[str, str]] = set(target_run_keys)
        op_key_set: set[tuple[str, str, str, str]] = set(target_op_keys)

        ev_rows: list[dict[str, Any]] = []
        run_rows: list[dict[str, Any]] = []
        op_rows: list[dict[str, Any]] = []
        seen_ev_ids: set[str] = set()
        seen_run_keys: set[tuple[str, str]] = set()
        seen_op_keys: set[tuple[str, str, str, str]] = set()

        if op_filter_active:
            # Catch orphan business_operation_states matching the exact op/metric filter.
            orphan_clauses = ["organization_id = ?"]
            orphan_params: list[Any] = [organization_id]
            if workflow_id:
                orphan_clauses.append("workflow_id = ?")
                orphan_params.append(workflow_id)
            if installation_id:
                orphan_clauses.append("installation_id = ?")
                orphan_params.append(installation_id)
            if operation_id:
                orphan_clauses.append("operation_id = ?")
                orphan_params.append(operation_id)
            if metric_id:
                orphan_clauses.append("metric_id = ?")
                orphan_params.append(metric_id)
            cur.execute(
                self.db.adapt_sql("SELECT * FROM business_operation_states WHERE " + " AND ".join(orphan_clauses)),
                tuple(orphan_params),
            )
            for raw in cur.fetchall():
                od = _row_to_dict(raw)
                okey = (
                    str(od["installation_id"]),
                    str(od["workflow_id"]),
                    str(od["operation_id"]),
                    str(od["metric_id"]),
                )
                if okey not in seen_op_keys:
                    op_rows.append(od)
                    seen_op_keys.add(okey)

            if not run_key_set and not op_key_set and not op_rows:
                return {
                    "expectedRunCount": 0,
                    "actualRunCount": 0,
                    "expectedOperationCount": 0,
                    "actualOperationCount": 0,
                    "projectionDriftCount": 0,
                    "diagnostics": [],
                    "consistent": True,
                }

            for inst_id_m, run_id_m in sorted(run_key_set):
                ev_c = ["organization_id = ?", "installation_id = ?", "run_id = ?"]
                ev_p: list[Any] = [organization_id, inst_id_m, run_id_m]
                if workflow_id:
                    ev_c.append("workflow_id = ?")
                    ev_p.append(workflow_id)
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT event_id, installation_id, sequence, event_type, run_id, workflow_id, occurred_at, occurred_at_us, "
                        "received_at, outcome_status, duration_ms, severity, certainty, metrics_json, attributes_json, "
                        "operation_id, metric_id, business_unit, measurement_version, "
                        "measurement_classification, measurement_eligible "
                        "FROM telemetry_events WHERE " + " AND ".join(ev_c)
                    ),
                    tuple(ev_p),
                )
                for raw in cur.fetchall():
                    ed = _row_to_dict(raw)
                    eid = str(ed["event_id"])
                    if eid in seen_ev_ids:
                        continue
                    if str(ed.get("event_type") or "").startswith("business.item."):
                        attrs = json.loads(str(ed["attributes_json"])) if ed.get("attributes_json") else {}
                        wf = str(ed.get("workflow_id") or "unknown")
                        op_id = str(ed.get("operation_id") or attrs.get("operationId") or attrs.get("businessItemId") or eid)
                        m_id = str(ed.get("metric_id") or attrs.get("metricId") or "default")
                        if (str(ed["installation_id"]), wf, op_id, m_id) not in op_key_set:
                            continue
                    ev_rows.append(ed)
                    seen_ev_ids.add(eid)

                r_c = ["organization_id = ?", "installation_id = ?", "run_id = ?"]
                r_p: list[Any] = [organization_id, inst_id_m, run_id_m]
                if workflow_id:
                    r_c.append("workflow_id = ?")
                    r_p.append(workflow_id)
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT installation_id, run_id, workflow_id, status, completeness_status, "
                        "started_at, started_at_us, completed_at, completed_at_us, duration_ms, error_count "
                        "FROM workflow_runs_v2 WHERE " + " AND ".join(r_c)
                    ),
                    tuple(r_p),
                )
                for raw in cur.fetchall():
                    rd = _row_to_dict(raw)
                    rk = (str(rd["installation_id"]), str(rd["run_id"]))
                    if rk not in seen_run_keys:
                        run_rows.append(rd)
                        seen_run_keys.add(rk)

            for inst_id_m, wf_m, op_id_m, m_id_m in sorted(op_key_set):
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT * FROM business_operation_states "
                        "WHERE organization_id = ? AND installation_id = ? AND workflow_id = ? AND operation_id = ? AND metric_id = ?"
                    ),
                    (organization_id, inst_id_m, wf_m, op_id_m, m_id_m),
                )
                for raw in cur.fetchall():
                    od = _row_to_dict(raw)
                    okey = (
                        str(od["installation_id"]),
                        str(od["workflow_id"]),
                        str(od["operation_id"]),
                        str(od["metric_id"]),
                    )
                    if okey not in seen_op_keys:
                        op_rows.append(od)
                        seen_op_keys.add(okey)

            return reconcile_raw_vs_projections(
                ev_rows=ev_rows,
                run_rows=run_rows,
                op_rows=op_rows,
                metric_id_filter=metric_id,
            )

        # Date / workflow / installation scoped rebuild (no operation_id / metric_id filter):
        # union frozen run keys with any workflow_runs_v2 rows matching the filter to detect orphan runs.
        run_c = ["organization_id = ?"]
        run_p: list[Any] = [organization_id]
        if workflow_id:
            run_c.append("workflow_id = ?")
            run_p.append(workflow_id)
        if installation_id:
            run_c.append("installation_id = ?")
            run_p.append(installation_id)
        rt_sql, rt_params = tr.sql_clause("started_at_us")
        cur.execute(
            self.db.adapt_sql(
                "SELECT DISTINCT installation_id, run_id FROM workflow_runs_v2 WHERE " + " AND ".join(run_c) + rt_sql
            ),
            tuple([*run_p, *rt_params]),
        )
        for raw in cur.fetchall():
            rd = _row_to_dict(raw)
            run_key_set.add((str(rd["installation_id"]), str(rd["run_id"])))

        if not run_key_set:
            return {
                "expectedRunCount": 0,
                "actualRunCount": 0,
                "expectedOperationCount": 0,
                "actualOperationCount": 0,
                "projectionDriftCount": 0,
                "diagnostics": [],
                "consistent": True,
            }

        for inst_id_m, run_id_m in sorted(run_key_set):
            ev_c2 = ["organization_id = ?", "installation_id = ?", "run_id = ?"]
            ev_p2: list[Any] = [organization_id, inst_id_m, run_id_m]
            if workflow_id:
                ev_c2.append("workflow_id = ?")
                ev_p2.append(workflow_id)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT event_id, installation_id, sequence, event_type, run_id, workflow_id, occurred_at, occurred_at_us, "
                    "received_at, outcome_status, duration_ms, severity, certainty, metrics_json, attributes_json, "
                    "operation_id, metric_id, business_unit, measurement_version, "
                    "measurement_classification, measurement_eligible "
                    "FROM telemetry_events WHERE " + " AND ".join(ev_c2)
                ),
                tuple(ev_p2),
            )
            for raw in cur.fetchall():
                ed = _row_to_dict(raw)
                eid = str(ed["event_id"])
                if eid not in seen_ev_ids:
                    ev_rows.append(ed)
                    seen_ev_ids.add(eid)

            r_c2 = ["organization_id = ?", "installation_id = ?", "run_id = ?"]
            r_p2: list[Any] = [organization_id, inst_id_m, run_id_m]
            if workflow_id:
                r_c2.append("workflow_id = ?")
                r_p2.append(workflow_id)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT installation_id, run_id, workflow_id, status, completeness_status, "
                    "started_at, started_at_us, completed_at, completed_at_us, duration_ms, error_count "
                    "FROM workflow_runs_v2 WHERE " + " AND ".join(r_c2)
                ),
                tuple(r_p2),
            )
            for raw in cur.fetchall():
                rd = _row_to_dict(raw)
                rk = (str(rd["installation_id"]), str(rd["run_id"]))
                if rk not in seen_run_keys:
                    run_rows.append(rd)
                    seen_run_keys.add(rk)

            o_c = ["organization_id = ?", "installation_id = ?", "run_id = ?"]
            o_p: list[Any] = [organization_id, inst_id_m, run_id_m]
            if workflow_id:
                o_c.append("workflow_id = ?")
                o_p.append(workflow_id)
            cur.execute(
                self.db.adapt_sql("SELECT * FROM business_operation_states WHERE " + " AND ".join(o_c)),
                tuple(o_p),
            )
            for raw in cur.fetchall():
                od = _row_to_dict(raw)
                okey = (
                    str(od["installation_id"]),
                    str(od["workflow_id"]),
                    str(od["operation_id"]),
                    str(od["metric_id"]),
                )
                if okey not in seen_op_keys:
                    op_rows.append(od)
                    seen_op_keys.add(okey)

        return reconcile_raw_vs_projections(
            ev_rows=ev_rows,
            run_rows=run_rows,
            op_rows=op_rows,
        )

    def rebuild_org_projections(
        self,
        organization_id: str,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        operation_id: str | None = None,
        metric_id: str | None = None,
        dry_run: bool = False,
        verify_only: bool = False,
    ) -> dict[str, Any]:
        """Idempotently rebuild workflow_runs_v2, business_operation_states, and daily metrics in one transaction."""
        tr = self._resolve_report_range(date_from, date_to)
        op_filter_active = bool(operation_id or metric_id)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            pairs, op_keys, scoped = self._select_rebuild_scope_in_tx(
                cur,
                organization_id,
                tr=tr,
                workflow_id=workflow_id,
                installation_id=installation_id,
                operation_id=operation_id,
                metric_id=metric_id,
            )
            if verify_only or dry_run:
                if scoped:
                    report = self._compute_key_scoped_reconciliation_in_tx(
                        cur,
                        organization_id,
                        target_run_keys=pairs,
                        target_op_keys=op_keys,
                        op_filter_active=op_filter_active,
                        tr=tr,
                        workflow_id=workflow_id,
                        installation_id=installation_id,
                        operation_id=operation_id,
                        metric_id=metric_id,
                    )
                else:
                    report = self._compute_reconciliation_in_tx(
                        cur,
                        TenantScope(organization_id=organization_id, department_ids=(), restrict_departments=False),
                        date_from=date_from,
                        date_to=date_to,
                        workflow_id=workflow_id,
                        installation_id=installation_id,
                        metric_id=metric_id,
                    )
                return {
                    "rebuiltRuns": len(pairs),
                    "existingRuns": report["actualRunCount"],
                    "rebuiltOperations": len(op_keys),
                    "existingOperations": report["actualOperationCount"],
                    "dailyMetricRows": 0,
                    "consistent": report["consistent"],
                    "driftCount": report["projectionDriftCount"],
                    "diagnostics": report["diagnostics"],
                    "timeRange": tr.audit_dict(),
                    "dryRun": dry_run,
                    "verifyOnly": verify_only,
                }

            affected_buckets: set[tuple[str, str, str]] = set()
            if scoped:
                target_pairs = pairs
                for inst_id, run_id in target_pairs:
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT started_at, started_at_us, department_id, workflow_id "
                            "FROM workflow_runs_v2 WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                        ),
                        (organization_id, inst_id, run_id),
                    )
                    prev = cur.fetchone()
                    if prev is not None:
                        pd = _row_to_dict(prev)
                        b_date = self._run_business_date(pd)
                        if b_date:
                            affected_buckets.add((b_date, str(pd.get("department_id") or "unassigned"), str(pd["workflow_id"])))
            else:
                cur.execute(
                    self.db.adapt_sql("SELECT DISTINCT installation_id, run_id FROM workflow_runs_v2 WHERE organization_id = ?"),
                    (organization_id,),
                )
                existing_pairs = [(str(r["installation_id"]), str(r["run_id"])) for r in cur.fetchall()]
                target_pairs = sorted(set(pairs) | set(existing_pairs))

            now_ts = utc_now_iso()
            for inst_id, run_id in target_pairs:
                self._rebuild_run_projection(cur, organization_id, inst_id, run_id, now_ts)
                if scoped:
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT started_at, started_at_us, department_id, workflow_id "
                            "FROM workflow_runs_v2 WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                        ),
                        (organization_id, inst_id, run_id),
                    )
                    after = cur.fetchone()
                    if after is not None:
                        ad = _row_to_dict(after)
                        b_date = self._run_business_date(ad)
                        if b_date:
                            affected_buckets.add((b_date, str(ad.get("department_id") or "unassigned"), str(ad["workflow_id"])))

            if not scoped:
                cur.execute(
                    self.db.adapt_sql("DELETE FROM business_operation_states WHERE organization_id = ?"),
                    (organization_id,),
                )
            for inst_id, wf, op_id, m_id in op_keys:
                self._rebuild_operation_projection(cur, organization_id, inst_id, wf, op_id, m_id, now_ts)

            if scoped:
                daily_rows = self._recompute_daily_buckets_in_tx(cur, organization_id, affected_buckets)
            else:
                daily_rows = self._rebuild_all_daily_metrics_in_tx(cur, organization_id)

            if scoped:
                post_report = self._compute_key_scoped_reconciliation_in_tx(
                    cur,
                    organization_id,
                    target_run_keys=pairs,
                    target_op_keys=op_keys,
                    op_filter_active=op_filter_active,
                    tr=tr,
                    workflow_id=workflow_id,
                    installation_id=installation_id,
                    operation_id=operation_id,
                    metric_id=metric_id,
                )
            else:
                post_report = self._compute_reconciliation_in_tx(
                    cur,
                    TenantScope(organization_id=organization_id, department_ids=(), restrict_departments=False),
                    date_from=date_from,
                    date_to=date_to,
                    workflow_id=workflow_id,
                    installation_id=installation_id,
                    metric_id=metric_id,
                )
        return {
            "rebuiltRuns": len(pairs),
            "rebuiltOperations": len(op_keys),
            "dailyMetricRows": daily_rows,
            "affectedDailyBuckets": len(affected_buckets) if scoped else daily_rows,
            "consistent": bool(post_report["consistent"]),
            "driftCount": int(post_report["projectionDriftCount"]),
            "diagnostics": post_report.get("diagnostics", []),
            "timeRange": tr.audit_dict(),
            "dryRun": False,
            "verifyOnly": False,
        }

    def _compute_reconciliation_in_tx(
        self,
        cur: Any,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        measurement_version: int | None = None,
        metric_id: str | None = None,
        business_unit: str | None = None,
        window_from: str | None = None,
        window_to: str | None = None,
        expected_window_date: str | None = None,
        expected_window_start: str | None = None,
        expected_window_end: str | None = None,
        expected_timezone: str | None = None,
        expected_policy_revision: int | None = None,
    ) -> dict[str, Any]:
        dept_sql, dept_params = _dept_clause(scope)
        tr = self._resolve_report_range(date_from, date_to)
        ev_clauses = ["organization_id = ?"]
        ev_params: list[Any] = [scope.organization_id]
        if workflow_id:
            ev_clauses.append("workflow_id = ?")
            ev_params.append(workflow_id)
        if installation_id:
            ev_clauses.append("installation_id = ?")
            ev_params.append(installation_id)
        t_sql, t_params = tr.sql_clause("occurred_at_us")
        ev_where = " AND ".join(ev_clauses) + dept_sql + t_sql
        ev_all_params = [*ev_params, *dept_params, *t_params]

        cur.execute(
            self.db.adapt_sql(
                "SELECT event_id, installation_id, sequence, event_type, run_id, workflow_id, occurred_at, occurred_at_us, "
                "received_at, outcome_status, duration_ms, severity, certainty, metrics_json, attributes_json, "
                "operation_id, metric_id, business_unit, measurement_version, "
                "measurement_classification, measurement_eligible "
                f"FROM telemetry_events WHERE {ev_where}"
            ),
            tuple(ev_all_params),
        )
        ev_rows = [_row_to_dict(r) for r in cur.fetchall()]
        watermark = max((str(r.get("received_at") or "") for r in ev_rows), default="") or ""
        if watermark:
            ev_rows = [r for r in ev_rows if str(r.get("received_at") or "") <= watermark]

        batch_scope_supported = not (
            workflow_id or metric_id or business_unit or measurement_version is not None or scope.restrict_departments
        )
        batch_clauses = ["organization_id = ?"]
        batch_params: list[Any] = [scope.organization_id]
        if installation_id:
            batch_clauses.append("installation_id = ?")
            batch_params.append(installation_id)
        bt_sql, bt_params = tr.sql_clause("received_at_us")
        if batch_scope_supported:
            cur.execute(
                self.db.adapt_sql(
                    "SELECT COALESCE(SUM(event_count), 0) AS recv, COALESCE(SUM(accepted_count), 0) AS acc, "
                    "COALESCE(SUM(duplicate_count), 0) AS dups, COALESCE(SUM(rejected_count), 0) AS rej "
                    "FROM telemetry_batches WHERE " + " AND ".join(batch_clauses) + bt_sql
                ),
                tuple([*batch_params, *bt_params]),
            )
            batch_stats = _row_to_dict(cur.fetchone())
            recv_batch_events = int(batch_stats.get("recv") or 0)
            acc_batch_events = int(batch_stats.get("acc") or 0)
            dup_batch_events = int(batch_stats.get("dups") or 0)
            rej_batch_events = int(batch_stats.get("rej") or 0)
            batch_conservation_ok = recv_batch_events == acc_batch_events + dup_batch_events + rej_batch_events
            cur.execute(
                self.db.adapt_sql(
                    "SELECT reason_code, permanent, extension_version, workflow_id, COALESCE(SUM(rejected_count), 0) AS cnt "
                    "FROM telemetry_rejected_events WHERE " + " AND ".join(batch_clauses) + bt_sql + " "
                    "GROUP BY reason_code, permanent, extension_version, workflow_id ORDER BY cnt DESC"
                ),
                tuple([*batch_params, *bt_params]),
            )
            rej_breakdown: list[dict[str, Any]] = [
                {
                    "reasonCode": str(rd["reason_code"]),
                    "permanent": bool(int(rd.get("permanent") or 0)),
                    "extensionVersion": rd.get("extension_version"),
                    "workflowId": rd.get("workflow_id"),
                    "count": int(rd.get("cnt") or 0),
                }
                for rd in (_row_to_dict(r) for r in cur.fetchall())
            ]
            attributed_rej = sum(int(x["count"]) for x in rej_breakdown)
            unattributed_rej = max(0, rej_batch_events - attributed_rej)
            window_scoped = bool(window_from and window_to)
            if window_scoped:
                _wfs, _wfc, wf_us = parse_rfc3339_utc(str(window_from))
                _wts, _wtc, wt_us = parse_rfc3339_utc(str(window_to))
                win_sql = " AND received_at_us >= ? AND received_at_us < ?"
                win_params: list[Any] = [wf_us, wt_us]
            else:
                win_sql = bt_sql
                win_params = list(bt_params)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT organization_id, installation_id, batch_id, sync_session_id, sync_trigger, root_trigger, "
                    "first_sequence, last_sequence, queue_remaining, "
                    "policy_revision, cohort_high_water_seq, effective_window_start, effective_window_end, "
                    "received_at_us, accepted_count, duplicate_count, rejected_count "
                    "FROM telemetry_batches WHERE " + " AND ".join(batch_clauses) + win_sql + " "
                    "ORDER BY received_at_us DESC, batch_id DESC"
                ),
                tuple([*batch_params, *win_params]),
            )
            w_batches = [_row_to_dict(r) for r in cur.fetchall()]

            sess_clauses = ["organization_id = ?"]
            sess_params: list[Any] = [scope.organization_id]
            if installation_id:
                sess_clauses.append("installation_id = ?")
                sess_params.append(installation_id)
            if window_scoped and wf_us is not None and wt_us is not None:
                sess_win_sql = " AND received_at_us >= ? AND received_at_us < ?"
                sess_win_params: list[Any] = [wf_us, wt_us]
            else:
                sess_win_sql = ""
                sess_win_params = []
            cur.execute(
                self.db.adapt_sql(
                    "SELECT organization_id, installation_id, sync_session_id, policy_revision, trigger, root_trigger, "
                    "parent_sync_session_id, retry_of_session_id, queue_state, "
                    "window_date, window_start, window_end, window_timezone, "
                    "pending_count, in_flight_count, cohort_high_water_seq, cohort_target_count, "
                    "cohort_acked_count, cohort_pending_count, cohort_quarantined_count, "
                    "dead_letter_count, permanently_rejected_count, conflict_count, "
                    "queue_snapshot_at, queue_snapshot_stage, result, received_at_us "
                    "FROM telemetry_sync_sessions WHERE " + " AND ".join(sess_clauses) + sess_win_sql + " "
                    "ORDER BY received_at_us DESC, sync_session_id DESC"
                ),
                tuple([*sess_params, *sess_win_params]),
            )
            window_sessions = [_row_to_dict(r) for r in cur.fetchall()]

            from app.domain.receipt_verifier import verify_window_sync_closure

            closure = verify_window_sync_closure(
                w_batches,
                window_sessions,
                expected_window_date=expected_window_date,
                expected_window_start=expected_window_start,
                expected_window_end=expected_window_end,
                expected_timezone=expected_timezone,
                expected_policy_revision=expected_policy_revision,
            )
            window_sync_evidence: dict[str, Any] = {
                "windowScoped": window_scoped,
                "windowFrom": window_from,
                "windowTo": window_to,
                **closure,
            }
        else:
            recv_batch_events = 0
            acc_batch_events = 0
            dup_batch_events = 0
            rej_batch_events = 0
            batch_conservation_ok = True
            rej_breakdown = []
            unattributed_rej = 0
            window_sync_evidence = {
                "windowScoped": bool(window_from and window_to),
                "windowFrom": window_from,
                "windowTo": window_to,
                "batchCount": 0,
                "scheduledBatchCount": 0,
                "catchupBatchCount": 0,
                "manualBatchCount": 0,
                "unknownTriggerBatchCount": 0,
                "hasScheduledSync": False,
                "manualOnly": False,
                "triggerEvidenceStatus": "scope_unsupported",
                "latestQueueRemaining": None,
                "preSendQueueRemaining": None,
                "queueState": "unknown",
                "targetSessionIds": [],
                "matchedSessionId": None,
                "sessionReceiptMatched": False,
                "sessionReceiptMismatch": False,
                "postAckReceiptVerified": False,
                "postAckQueueState": "unknown",
                "postAckPendingCount": None,
                "postAckCohortDrained": None,
                "postAckPermanentRejections": 0,
            }

        run_clauses = ["organization_id = ?"]
        run_params: list[Any] = [scope.organization_id]
        if workflow_id:
            run_clauses.append("workflow_id = ?")
            run_params.append(workflow_id)
        if installation_id:
            run_clauses.append("installation_id = ?")
            run_params.append(installation_id)
        rt_sql, rt_params = tr.sql_clause("started_at_us")
        cur.execute(
            self.db.adapt_sql(
                "SELECT installation_id, run_id, workflow_id, status, completeness_status, "
                "started_at, started_at_us, completed_at, completed_at_us, duration_ms, error_count "
                "FROM workflow_runs_v2 WHERE " + " AND ".join(run_clauses) + dept_sql + rt_sql
            ),
            tuple([*run_params, *dept_params, *rt_params]),
        )
        run_rows = [_row_to_dict(r) for r in cur.fetchall()]

        op_clauses = ["organization_id = ?"]
        op_params: list[Any] = [scope.organization_id]
        if workflow_id:
            op_clauses.append("workflow_id = ?")
            op_params.append(workflow_id)
        if installation_id:
            op_clauses.append("installation_id = ?")
            op_params.append(installation_id)
        if measurement_version is not None:
            op_clauses.append("measurement_version = ?")
            op_params.append(measurement_version)
        if metric_id:
            op_clauses.append("metric_id = ?")
            op_params.append(metric_id)
        if business_unit:
            op_clauses.append("business_unit = ?")
            op_params.append(business_unit)
        ot_sql, ot_params = tr.sql_clause("last_occurred_at_us")
        cur.execute(
            self.db.adapt_sql("SELECT * FROM business_operation_states WHERE " + " AND ".join(op_clauses) + dept_sql + ot_sql),
            tuple([*op_params, *dept_params, *ot_params]),
        )
        scoped_op_rows = [_row_to_dict(r) for r in cur.fetchall()]
        check_ev_rows = list(ev_rows)
        check_run_rows = list(run_rows)
        check_op_rows = list(scoped_op_rows)

        # CR P1-1 / R603: Keep business-date volume (scoped_op_rows) strictly separate from the
        # entity-closed integrity-check set so cross-day runs retain full history AND actual run projections.
        if tr.is_bounded:
            matched_run_ids = {(str(r["installation_id"]), str(r["run_id"])) for r in run_rows}
            matched_run_ids.update(
                (str(r["installation_id"]), str(r["run_id"]))
                for r in ev_rows
                if r.get("run_id") and str(r.get("event_type") or "") != "workflow.opened"
            )
            matched_run_ids.update((str(o["installation_id"]), str(o["run_id"])) for o in scoped_op_rows if o.get("run_id"))
            if matched_run_ids:
                existing_ev_ids = {str(r["event_id"]) for r in check_ev_rows}
                existing_run_keys = {(str(r["installation_id"]), str(r["run_id"])) for r in check_run_rows}
                existing_op_keys = {
                    (str(o["installation_id"]), str(o["workflow_id"]), str(o["operation_id"]), str(o["metric_id"]))
                    for o in check_op_rows
                }
                for inst_id_m, run_id_m in matched_run_ids:
                    extra_ev_clauses = ["organization_id = ?", "installation_id = ?", "run_id = ?"]
                    extra_ev_params: list[Any] = [scope.organization_id, inst_id_m, run_id_m]
                    if workflow_id:
                        extra_ev_clauses.append("workflow_id = ?")
                        extra_ev_params.append(workflow_id)
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT event_id, installation_id, sequence, event_type, run_id, workflow_id, occurred_at, occurred_at_us, "
                            "received_at, outcome_status, duration_ms, severity, certainty, metrics_json, attributes_json, "
                            "operation_id, metric_id, business_unit, measurement_version, "
                            "measurement_classification, measurement_eligible "
                            "FROM telemetry_events WHERE " + " AND ".join(extra_ev_clauses) + dept_sql
                        ),
                        tuple([*extra_ev_params, *dept_params]),
                    )
                    for extra_raw in cur.fetchall():
                        extra = _row_to_dict(extra_raw)
                        eid = str(extra["event_id"])
                        if eid not in existing_ev_ids and (not watermark or str(extra.get("received_at") or "") <= watermark):
                            check_ev_rows.append(extra)
                            existing_ev_ids.add(eid)

                    extra_run_clauses = ["organization_id = ?", "installation_id = ?", "run_id = ?"]
                    extra_run_params: list[Any] = [scope.organization_id, inst_id_m, run_id_m]
                    if workflow_id:
                        extra_run_clauses.append("workflow_id = ?")
                        extra_run_params.append(workflow_id)
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT installation_id, run_id, workflow_id, status, completeness_status, "
                            "started_at, started_at_us, completed_at, completed_at_us, duration_ms, error_count "
                            "FROM workflow_runs_v2 WHERE " + " AND ".join(extra_run_clauses) + dept_sql
                        ),
                        tuple([*extra_run_params, *dept_params]),
                    )
                    for extra_run_raw in cur.fetchall():
                        extra_run = _row_to_dict(extra_run_raw)
                        rkey = (str(extra_run["installation_id"]), str(extra_run["run_id"]))
                        if rkey not in existing_run_keys:
                            check_run_rows.append(extra_run)
                            existing_run_keys.add(rkey)

                    extra_op_clauses = ["organization_id = ?", "installation_id = ?", "run_id = ?"]
                    extra_op_params: list[Any] = [scope.organization_id, inst_id_m, run_id_m]
                    if workflow_id:
                        extra_op_clauses.append("workflow_id = ?")
                        extra_op_params.append(workflow_id)
                    if measurement_version is not None:
                        extra_op_clauses.append("measurement_version = ?")
                        extra_op_params.append(measurement_version)
                    if metric_id:
                        extra_op_clauses.append("metric_id = ?")
                        extra_op_params.append(metric_id)
                    if business_unit:
                        extra_op_clauses.append("business_unit = ?")
                        extra_op_params.append(business_unit)
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT * FROM business_operation_states WHERE " + " AND ".join(extra_op_clauses) + dept_sql
                        ),
                        tuple([*extra_op_params, *dept_params]),
                    )
                    for extra_op_raw in cur.fetchall():
                        extra_op = _row_to_dict(extra_op_raw)
                        okey = (
                            str(extra_op["installation_id"]),
                            str(extra_op["workflow_id"]),
                            str(extra_op["operation_id"]),
                            str(extra_op["metric_id"]),
                        )
                        if okey not in existing_op_keys:
                            check_op_rows.append(extra_op)
                            existing_op_keys.add(okey)

        cur.execute(
            self.db.adapt_sql(
                "SELECT range_from_us, range_to_us FROM retention_archive_manifests "
                "WHERE organization_id = ? AND table_name = 'telemetry_events' AND status = 'active'"
            ),
            (scope.organization_id,),
        )
        archived_windows: list[tuple[int, int]] = []
        for am_raw in cur.fetchall():
            am = _row_to_dict(am_raw)
            if am.get("range_from_us") is not None and am.get("range_to_us") is not None:
                archived_windows.append((int(am["range_from_us"]), int(am["range_to_us"])))

        cmp = reconcile_raw_vs_projections(
            ev_rows=check_ev_rows,
            run_rows=check_run_rows,
            op_rows=check_op_rows,
            measurement_version=measurement_version,
            metric_id_filter=metric_id,
            business_unit_filter=business_unit,
            archived_windows=archived_windows,
        )
        missing_terminal = sum(1 for r in check_run_rows if r.get("completeness_status") == "missing_terminal")
        op_totals = aggregate_effective_operations(scoped_op_rows)

        # Compute deduplicated cross-day backfill events received in the queried window whose business occurrence date differs.
        bf_clauses = ["organization_id = ?", "occurred_at_us IS NOT NULL", "received_at_us IS NOT NULL"]
        bf_params: list[Any] = [scope.organization_id]
        if workflow_id:
            bf_clauses.append("workflow_id = ?")
            bf_params.append(workflow_id)
        if installation_id:
            bf_clauses.append("installation_id = ?")
            bf_params.append(installation_id)
        bf_t_sql, bf_t_params = tr.sql_clause("received_at_us")
        cur.execute(
            self.db.adapt_sql(
                "SELECT occurred_at_us, received_at_us FROM telemetry_events WHERE "
                + " AND ".join(bf_clauses)
                + dept_sql
                + bf_t_sql
            ),
            tuple([*bf_params, *dept_params, *bf_t_params]),
        )
        cross_day_backfill = 0
        for bf_raw in cur.fetchall():
            bf_row = _row_to_dict(bf_raw)
            occ_date = epoch_us_to_business_date(int(bf_row["occurred_at_us"]), self.report_timezone)
            recv_date = epoch_us_to_business_date(int(bf_row["received_at_us"]), self.report_timezone)
            if occ_date != recv_date:
                cross_day_backfill += 1

        return {
            "scope": {
                "organizationId": scope.organization_id,
                "installationId": installation_id,
                "workflowId": workflow_id,
                "measurementVersion": measurement_version,
                "metricId": metric_id,
                "businessUnit": business_unit,
                "dateFrom": date_from,
                "dateTo": date_to,
                "timezone": self.report_timezone,
            },
            "effectiveFilter": {
                "organizationId": scope.organization_id,
                "departmentIds": list(scope.department_ids) if scope.restrict_departments else None,
                "installationId": installation_id,
                "workflowId": workflow_id,
                "measurementVersion": measurement_version,
                "metricId": metric_id,
                "businessUnit": business_unit,
                "from": date_from,
                "to": date_to,
                "reportTimezone": self.report_timezone,
            },
            "reportTimezone": self.report_timezone,
            "timeRange": tr.audit_dict(),
            "status": "consistent" if cmp["consistent"] else "inconsistent",
            "consistent": cmp["consistent"],
            "complete": True,
            "checkedAt": utc_now_iso(),
            "watermark": watermark,
            "rawEventCount": len(check_ev_rows),
            "organizationId": scope.organization_id,
            "batchScopeSupported": batch_scope_supported,
            "batchConservationConsistent": batch_conservation_ok,
            "receivedEvents": recv_batch_events,
            "receivedBatchEvents": recv_batch_events,
            "acceptedBatchEvents": acc_batch_events,
            "occurredUniqueEvents": len(ev_rows),
            "uniqueEvents": len(ev_rows),
            "verificationExpansionEvents": max(0, len(check_ev_rows) - len(ev_rows)),
            "crossDayBackfillEvents": cross_day_backfill,
            "crossDayBackfillDateBasis": "received_date",
            "duplicateEvents": dup_batch_events,
            "rejectedEvents": rej_batch_events,
            "rejectionBreakdown": rej_breakdown,
            "unattributedHistoricalRejections": unattributed_rej,
            "windowSyncEvidence": window_sync_evidence,
            "runCount": len(run_rows),
            "integrityCheckRunCount": len(check_run_rows),
            "archivedExtraRunCount": int(cmp.get("archivedExtraRunCount") or 0),
            "operationCount": len(scoped_op_rows),
            "verifiedCount": op_totals["verified"],
            "pendingCount": op_totals["pending"],
            "failedCount": op_totals["failed"],
            "skippedCount": op_totals["skipped"],
            "unknownCount": op_totals["unknown"],
            "missingTerminalRuns": missing_terminal,
            "volumeByUnit": summarize_volume_by_unit(scoped_op_rows),
            **cmp,
        }

    def get_reconciliation_report(
        self,
        scope: TenantScope,
        *,
        date_from: str | None = None,
        date_to: str | None = None,
        workflow_id: str | None = None,
        installation_id: str | None = None,
        measurement_version: int | None = None,
        metric_id: str | None = None,
        business_unit: str | None = None,
        window_from: str | None = None,
        window_to: str | None = None,
        expected_window_date: str | None = None,
        expected_window_start: str | None = None,
        expected_window_end: str | None = None,
        expected_timezone: str | None = None,
        expected_policy_revision: int | None = None,
    ) -> dict[str, Any]:
        """Strictly read-only tenant-scoped independent raw-event vs projection reconciliation report."""
        with self.db.transaction() as conn:
            cur = conn.cursor()
            if self.db.is_postgres:
                cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            return self._compute_reconciliation_in_tx(
                cur,
                scope,
                date_from=date_from,
                date_to=date_to,
                workflow_id=workflow_id,
                installation_id=installation_id,
                measurement_version=measurement_version,
                metric_id=metric_id,
                business_unit=business_unit,
                window_from=window_from,
                window_to=window_to,
                expected_window_date=expected_window_date,
                expected_window_start=expected_window_start,
                expected_window_end=expected_window_end,
                expected_timezone=expected_timezone,
                expected_policy_revision=expected_policy_revision,
            )

    def list_errors(self, scope: TenantScope, status: str | None = None) -> list[dict[str, Any]]:
        dept_sql, dept_params = _dept_clause(scope)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            if status:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT * FROM error_fingerprints_v2 WHERE organization_id = ? AND status = ? ORDER BY occurrence_count DESC"
                    ),
                    (scope.organization_id, status),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT * FROM error_fingerprints_v2 WHERE organization_id = ? ORDER BY occurrence_count DESC"
                    ),
                    (scope.organization_id,),
                )
            rows = [_row_to_dict(r) for r in cur.fetchall()]
            for row in rows:
                fp = str(row.get("fingerprint") or "")
                wf_id = str(row.get("workflow_id") or "")
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT COUNT(*) AS ev_cnt, "
                        "COUNT(DISTINCT CASE WHEN run_id IS NOT NULL AND run_id != '' THEN installation_id || ':' || run_id END) AS run_cnt "
                        f"FROM telemetry_events WHERE organization_id = ? AND error_fingerprint = ?{dept_sql}"
                    ),
                    tuple([scope.organization_id, fp, *dept_params]),
                )
                cnt_row = _row_to_dict(cur.fetchone())
                ev_cnt = int(cnt_row.get("ev_cnt") or 0)
                run_cnt = int(cnt_row.get("run_cnt") or 0)
                if ev_cnt > 0:
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT installation_id, run_id, workflow_id, MAX(occurred_at) AS occurred_at "
                            f"FROM telemetry_events WHERE organization_id = ? AND error_fingerprint = ? "
                            f"AND run_id IS NOT NULL AND run_id != ''{dept_sql} "
                            "GROUP BY installation_id, run_id, workflow_id ORDER BY occurred_at DESC LIMIT 5"
                        ),
                        tuple([scope.organization_id, fp, *dept_params]),
                    )
                    row["eventCount"] = ev_cnt
                    row["affectedRunCount"] = run_cnt
                    row["attributionEvidence"] = "exact_fingerprint"
                    row["sampleRuns"] = [
                        {
                            "installationId": str(sr["installation_id"]),
                            "runId": str(sr["run_id"]),
                            "workflowId": str(sr["workflow_id"]),
                            "occurredAt": str(sr["occurred_at"]),
                        }
                        for sr in (_row_to_dict(x) for x in cur.fetchall())
                    ]
                else:
                    # Fallback strictly for legacy rows ingested before migration 014 (error_fingerprint IS NULL).
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT installation_id, run_id, workflow_id, error_category, error_code, "
                            "capability_id, attributes_json, occurred_at "
                            "FROM telemetry_events WHERE organization_id = ? AND error_fingerprint IS NULL "
                            "AND severity IN ('error', 'critical') AND workflow_id = ? "
                            f"AND (error_category IS NULL OR error_category != 'USER_CANCELLED'){dept_sql}"
                        ),
                        tuple([scope.organization_id, wf_id, *dept_params]),
                    )
                    matched_legacy: list[dict[str, Any]] = []
                    for leg_raw in cur.fetchall():
                        leg = _row_to_dict(leg_raw)
                        attrs = json.loads(str(leg["attributes_json"])) if leg.get("attributes_json") else {}
                        comp = str(attrs.get("componentId") or leg.get("capability_id") or "unknown")
                        stack_sig = str(attrs.get("stackSignature") or "none")
                        recomp_fp = compute_error_fingerprint(
                            wf_id, leg.get("error_category"), leg.get("error_code"), comp, stack_sig
                        )
                        if recomp_fp == fp:
                            matched_legacy.append(leg)
                    if matched_legacy:
                        run_latest: dict[tuple[str, str, str], str] = {}
                        for leg in matched_legacy:
                            rid = str(leg.get("run_id") or "")
                            if not rid:
                                continue
                            rk = (str(leg["installation_id"]), rid, str(leg["workflow_id"]))
                            occ = str(leg["occurred_at"])
                            if rk not in run_latest or occ > run_latest[rk]:
                                run_latest[rk] = occ
                        top_runs = sorted(run_latest.items(), key=lambda kv: kv[1], reverse=True)[:5]
                        row["eventCount"] = len(matched_legacy)
                        row["affectedRunCount"] = len(run_latest)
                        row["attributionEvidence"] = "recomputed_exact"
                        row["sampleRuns"] = [
                            {"installationId": rk[0], "runId": rk[1], "workflowId": rk[2], "occurredAt": occ}
                            for rk, occ in top_runs
                        ]
                    else:
                        row["eventCount"] = 0
                        row["affectedRunCount"] = 0
                        row["attributionEvidence"] = "EVIDENCE_MISSING"
                        row["sampleRuns"] = []
            return rows

    def update_error_status(self, scope: TenantScope, fingerprint: str, status: str) -> bool:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("UPDATE error_fingerprints_v2 SET status = ? WHERE organization_id = ? AND fingerprint = ?"),
                (status, scope.organization_id, fingerprint),
            )
            return bool(cur.rowcount)

    def upsert_sync_session_receipt(
        self,
        organization_id: str,
        installation_id: str,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        """Idempotently record a post-ACK sync session receipt without touching business metrics."""
        now_iso = utc_now_iso()
        now_us = int(datetime.now(UTC).timestamp() * 1_000_000)
        sync_session_id = str(payload["syncSessionId"])
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO telemetry_sync_sessions ("
                    "organization_id, installation_id, sync_session_id, policy_id, policy_revision, "
                    "trigger, root_trigger, parent_sync_session_id, retry_of_session_id, window_date, "
                    "window_start, window_end, window_timezone, started_at, completed_at, "
                    "cohort_high_water_seq, cohort_target_count, cohort_acked_count, cohort_pending_count, "
                    "cohort_quarantined_count, claimed_count, accepted_count, duplicate_count, "
                    "permanently_rejected_count, retryable_rejected_count, pending_count, in_flight_count, "
                    "quarantined_count, dead_letter_count, locally_acknowledged_count, queue_snapshot_stage, "
                    "queue_snapshot_at, queue_state, result, error_code, command_id, lease_generation, received_at, received_at_us"
                    ") VALUES (" + ", ".join(["?"] * 39) + ") "
                    "ON CONFLICT (organization_id, installation_id, sync_session_id) DO NOTHING"
                ),
                (
                    organization_id,
                    installation_id,
                    sync_session_id,
                    payload.get("policyId"),
                    payload.get("policyRevision"),
                    str(payload.get("trigger") or "unknown"),
                    payload.get("rootTrigger"),
                    payload.get("parentSyncSessionId"),
                    payload.get("retryOfSessionId"),
                    payload.get("windowDate"),
                    payload.get("windowStart"),
                    payload.get("windowEnd"),
                    payload.get("windowTimezone"),
                    payload.get("startedAt"),
                    payload.get("completedAt"),
                    payload.get("cohortHighWaterSeq"),
                    payload.get("cohortTargetCount"),
                    payload.get("cohortAckedCount"),
                    payload.get("cohortPendingCount"),
                    payload.get("cohortQuarantinedCount"),
                    int(payload.get("claimedCount") or 0),
                    int(payload.get("acceptedCount") or 0),
                    int(payload.get("duplicateCount") or 0),
                    int(payload.get("permanentlyRejectedCount") or 0),
                    int(payload.get("retryableRejectedCount") or 0),
                    payload.get("pendingCount"),
                    payload.get("inFlightCount"),
                    payload.get("quarantinedCount"),
                    payload.get("deadLetterCount"),
                    payload.get("locallyAcknowledgedCount"),
                    str(payload.get("queueSnapshotStage") or "after_ack_commit"),
                    payload.get("queueSnapshotAt"),
                    str(payload.get("queueState") or "unknown"),
                    str(payload.get("result") or "unknown"),
                    payload.get("errorCode"),
                    payload.get("commandId"),
                    payload.get("leaseGeneration"),
                    now_iso,
                    now_us,
                ),
            )
            inserted = cur.rowcount > 0
            conflict = False
            conflict_fields: list[str] = []
            if not inserted:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT trigger, root_trigger, result, queue_state, queue_snapshot_stage, "
                        "cohort_target_count, cohort_acked_count, cohort_pending_count, "
                        "pending_count, in_flight_count, cohort_high_water_seq, policy_revision, window_date "
                        "FROM telemetry_sync_sessions "
                        "WHERE organization_id = ? AND installation_id = ? AND sync_session_id = ?"
                    ),
                    (organization_id, installation_id, sync_session_id),
                )
                existing_row = cur.fetchone()
                if existing_row is not None:
                    ex = _row_to_dict(existing_row)
                    comparisons = (
                        ("trigger", ex.get("trigger"), str(payload.get("trigger") or "unknown")),
                        ("rootTrigger", ex.get("root_trigger"), payload.get("rootTrigger")),
                        ("result", ex.get("result"), str(payload.get("result") or "unknown")),
                        ("queueState", ex.get("queue_state"), str(payload.get("queueState") or "unknown")),
                        (
                            "queueSnapshotStage",
                            ex.get("queue_snapshot_stage"),
                            str(payload.get("queueSnapshotStage") or "after_ack_commit"),
                        ),
                        ("cohortTargetCount", ex.get("cohort_target_count"), payload.get("cohortTargetCount")),
                        ("cohortAckedCount", ex.get("cohort_acked_count"), payload.get("cohortAckedCount")),
                        ("cohortPendingCount", ex.get("cohort_pending_count"), payload.get("cohortPendingCount")),
                        ("pendingCount", ex.get("pending_count"), payload.get("pendingCount")),
                        ("inFlightCount", ex.get("in_flight_count"), payload.get("inFlightCount")),
                        ("cohortHighWaterSeq", ex.get("cohort_high_water_seq"), payload.get("cohortHighWaterSeq")),
                        ("policyRevision", ex.get("policy_revision"), payload.get("policyRevision")),
                        ("windowDate", ex.get("window_date"), payload.get("windowDate")),
                    )
                    for fname, old_val, new_val in comparisons:
                        if old_val != new_val:
                            conflict_fields.append(fname)
                    if conflict_fields:
                        conflict = True
                        detail = json.dumps(
                            {"conflictingFields": conflict_fields, "detectedAt": now_iso},
                            ensure_ascii=False,
                        )
                        cur.execute(
                            self.db.adapt_sql(
                                "UPDATE telemetry_sync_sessions "
                                "SET conflict_count = COALESCE(conflict_count, 0) + 1, last_conflict_detail = ? "
                                "WHERE organization_id = ? AND installation_id = ? AND sync_session_id = ?"
                            ),
                            (detail, organization_id, installation_id, sync_session_id),
                        )
        return {
            "ok": not conflict,
            "syncSessionId": sync_session_id,
            "duplicate": not inserted,
            "conflict": conflict,
            "conflictingFields": conflict_fields,
            "receivedAt": now_iso,
        }

    def list_sync_sessions(
        self,
        scope: TenantScope,
        installation_id: str | None = None,
        *,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        safe_lim = max(1, min(limit, 100))
        with self.db.transaction() as conn:
            cur = conn.cursor()
            if installation_id:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT * FROM telemetry_sync_sessions "
                        "WHERE organization_id = ? AND installation_id = ? "
                        "ORDER BY received_at_us DESC LIMIT ?"
                    ),
                    (scope.organization_id, installation_id, safe_lim),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT * FROM telemetry_sync_sessions WHERE organization_id = ? ORDER BY received_at_us DESC LIMIT ?"
                    ),
                    (scope.organization_id, safe_lim),
                )
            return [_row_to_dict(r) for r in cur.fetchall()]

    def list_installations(self, scope: TenantScope, *, include_aliases: bool = False) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM installations WHERE organization_id = ? ORDER BY created_at DESC"),
                (scope.organization_id,),
            )
            rows = [_row_to_dict(r) for r in cur.fetchall()]
            dept_name_map: dict[str, str] = {}
            accts_by_inst: dict[str, list[dict[str, Any]]] = defaultdict(list)
            if rows:
                cur.execute(
                    self.db.adapt_sql("SELECT department_id, name FROM departments WHERE organization_id = ?"),
                    (scope.organization_id,),
                )
                for dr in cur.fetchall():
                    dd = _row_to_dict(dr)
                    did = str(dd.get("department_id") or "")
                    if did:
                        dept_name_map[did] = str(dd.get("name") or did)
                try:
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT ai.installation_id, ai.account_id, ai.last_observed_at, "
                            "a.display_alias, a.source_system_id, a.current_business_department_id "
                            "FROM account_installations ai "
                            "JOIN telemetry_accounts a "
                            "ON a.organization_id = ai.organization_id AND a.account_id = ai.account_id "
                            "WHERE ai.organization_id = ? "
                            "ORDER BY ai.last_observed_at DESC"
                        ),
                        (scope.organization_id,),
                    )
                    for ar in cur.fetchall():
                        ad = _row_to_dict(ar)
                        iid = str(ad.get("installation_id") or "")
                        acct_id = str(ad.get("account_id") or "")
                        if not iid or not acct_id or len(accts_by_inst[iid]) >= 10:
                            continue
                        bdept = str(ad["current_business_department_id"]) if ad.get("current_business_department_id") else None
                        short_alias = f"账号-{acct_id.replace('acct_', '')[:6].upper()}"
                        accts_by_inst[iid].append(
                            {
                                "accountId": acct_id,
                                "displayAlias": str(ad.get("display_alias") or short_alias) if include_aliases else short_alias,
                                "sourceSystemId": ad.get("source_system_id"),
                                "businessDepartmentId": bdept,
                                "businessDepartmentName": dept_name_map.get(bdept, bdept) if bdept else None,
                                "lastObservedAt": ad.get("last_observed_at"),
                            }
                        )
                except Exception:
                    pass
        for row in rows:
            row.pop("credential_hash", None)
            row["healthStatus"] = classify_installation_status(row.get("last_received_at"), row.get("last_sync_error"))
            iid = str(row.get("installation_id") or "")
            raw_dept = str(row["department_id"]) if row.get("department_id") else None
            assoc = accts_by_inst.get(iid, [])
            latest = assoc[0] if assoc else None
            row["department_name"] = dept_name_map.get(raw_dept, raw_dept) if raw_dept else None
            row["associatedAccounts"] = assoc
            row["latestAccount"] = latest
            row["businessDepartmentId"] = latest["businessDepartmentId"] if latest else None
            row["businessDepartmentName"] = latest["businessDepartmentName"] if latest else None
        return rows

    def upsert_baseline(self, organization_id: str, payload: BaselineUpsert, actor_id: str | None = None) -> dict[str, Any]:
        baseline_id = f"bl_{uuid4().hex[:12]}"
        now = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO manual_efficiency_baselines (baseline_id, organization_id, workflow_id, business_unit, "
                    "baseline_seconds_per_unit, hourly_cost_cny, sample_size, measurement_method, confidence_level, "
                    "review_status, effective_from, effective_until, notes, source_description, scope_type, "
                    "previous_baseline_id, updated_by, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    baseline_id,
                    organization_id,
                    payload.workflowId,
                    payload.businessUnit,
                    payload.baselineSecondsPerUnit,
                    payload.hourlyCostCny,
                    payload.sampleSize,
                    payload.measurementMethod,
                    payload.confidenceLevel,
                    payload.reviewStatus,
                    payload.effectiveFrom,
                    payload.effectiveUntil,
                    payload.notes,
                    payload.sourceDescription,
                    payload.scopeType,
                    payload.previousBaselineId,
                    actor_id,
                    now,
                ),
            )
        return {"baselineId": baseline_id, **payload.model_dump(), "updatedAt": now}

    def list_baselines(self, scope: TenantScope) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM manual_efficiency_baselines WHERE organization_id = ? ORDER BY updated_at DESC"),
                (scope.organization_id,),
            )
            return [_row_to_dict(r) for r in cur.fetchall()]

    def get_release_regressions(self, scope: TenantScope) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM workflow_runs_v2 WHERE organization_id = ?"),
                (scope.organization_id,),
            )
            all_runs = [_row_to_dict(r) for r in cur.fetchall()]
        runs = [r for r in all_runs if RunEligibilityPolicy.is_counted_run(r)]
        by_version: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in runs:
            by_version[str(r.get("extension_version") or "unknown")].append(r)

        results: list[dict[str, Any]] = []
        for ver, rows in sorted(by_version.items()):
            durations = [float(r["duration_ms"]) for r in rows if r.get("duration_ms") is not None]
            failed_runs = sum(1 for r in rows if r["status"] == "failed")
            sample_size = len(rows)
            results.append(
                {
                    "extensionVersion": ver,
                    "sampleSize": sample_size,
                    "sufficientSample": sample_size >= 20,
                    "failedRunRate": round(failed_runs / sample_size, 4) if sample_size else 0.0,
                    "p50DurationMs": round(percentile(durations, 50), 1),
                    "p95DurationMs": round(percentile(durations, 95), 1),
                    "walPendingCount": sum(int(r.get("has_wal_pending") or 0) for r in rows),
                }
            )
        return results

    def save_active_catalog(self, catalog_data: dict[str, Any], activated_by: str) -> None:
        """Persist an activated or rolled-back trusted catalog so server restarts preserve it."""
        digest = str(catalog_data.get("contentDigest") or "")
        version = str(catalog_data.get("catalogVersion") or "unknown")
        schema_ver = int(catalog_data.get("schemaVersion") or 2)
        if not digest:
            return
        now = utc_now_iso()
        serialized = json.dumps(catalog_data, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(self.db.adapt_sql("UPDATE measurement_catalog_versions SET is_active = 0 WHERE is_active = 1"))
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO measurement_catalog_versions "
                    "(content_digest, catalog_version, schema_version, catalog_json, is_active, activated_by, activated_at) "
                    "VALUES (?, ?, ?, ?, 1, ?, ?) "
                    "ON CONFLICT (content_digest) DO UPDATE SET "
                    "catalog_version = excluded.catalog_version, "
                    "schema_version = excluded.schema_version, "
                    "catalog_json = excluded.catalog_json, "
                    "is_active = 1, "
                    "activated_by = excluded.activated_by, "
                    "activated_at = excluded.activated_at"
                ),
                (digest, version, schema_ver, serialized, activated_by, now),
            )

    def load_active_catalog(self) -> dict[str, Any] | None:
        """Load the most recently activated trusted catalog persisted in the database."""
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT catalog_json FROM measurement_catalog_versions WHERE is_active = 1 ORDER BY activated_at DESC LIMIT 1"
                )
            )
            row = cur.fetchone()
        if not row:
            return None
        raw = row["catalog_json"] if isinstance(row, dict) else row[0]
        try:
            parsed = json.loads(str(raw))
        except Exception:
            return None
        return parsed if isinstance(parsed, dict) else None

    def get_catalog_diagnostics(
        self,
        scope: TenantScope,
        catalog_summary: dict[str, Any],
    ) -> dict[str, Any]:
        """Tenant-scoped operational diagnostics for catalog versions, quarantine, and rejections."""
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT extension_version, COUNT(*) AS cnt FROM installations "
                    "WHERE organization_id = ? GROUP BY extension_version"
                ),
                (scope.organization_id,),
            )
            ext_dist = {str(r["extension_version"] or "unknown"): int(r["cnt"]) for r in cur.fetchall()}

            cur.execute(
                self.db.adapt_sql(
                    "SELECT COUNT(*) AS cnt, MIN(occurred_at) AS oldest_at FROM telemetry_events "
                    "WHERE organization_id = ? AND measurement_classification = ?"
                ),
                (scope.organization_id, "catalog_pending_approval"),
            )
            q_row = cur.fetchone()
            pending_reclass = int(q_row["cnt"] or 0) if q_row else 0
            oldest_quarantined = str(q_row["oldest_at"]) if (q_row and q_row["oldest_at"]) else None

            cur.execute(
                self.db.adapt_sql(
                    "SELECT COUNT(*) AS cnt FROM telemetry_events WHERE organization_id = ? AND measurement_classification = ?"
                ),
                (scope.organization_id, "legacy_unclassified"),
            )
            lu_row = cur.fetchone()
            legacy_unclassified = int(lu_row["cnt"] or 0) if lu_row else 0

            cur.execute(
                self.db.adapt_sql(
                    "SELECT measurement_classification, COUNT(*) AS cnt FROM telemetry_events "
                    "WHERE organization_id = ? AND event_type LIKE ? GROUP BY measurement_classification"
                ),
                (scope.organization_id, "business.item.%"),
            )
            class_dist = {str(r["measurement_classification"] or "unclassified"): int(r["cnt"]) for r in cur.fetchall()}

            cur.execute(
                self.db.adapt_sql(
                    "SELECT action, target_resource, outcome, created_at FROM security_audit_logs "
                    "WHERE organization_id = ? AND action IN (?, ?, ?) "
                    "ORDER BY created_at DESC LIMIT 5"
                ),
                (
                    scope.organization_id,
                    "measurement_catalog.activate",
                    "measurement_catalog.rollback",
                    "measurements.reclassify",
                ),
            )
            recent_actions = [_row_to_dict(r) for r in cur.fetchall()]

        return {
            "organizationId": scope.organization_id,
            "activeCatalog": {
                "schemaVersion": catalog_summary.get("schemaVersion"),
                "catalogVersion": catalog_summary.get("catalogVersion"),
                "contentDigestPrefix": str(catalog_summary.get("contentDigest") or "")[:12],
                "workflowCount": catalog_summary.get("workflowCount", 0),
                "metricCount": catalog_summary.get("metricCount", 0),
                "legacyWorkflowCount": catalog_summary.get("legacyWorkflowCount", 0),
            },
            "extensionVersionDistribution": ext_dist,
            "pendingReclassificationCount": pending_reclass,
            "oldestQuarantinedAt": oldest_quarantined,
            "legacyUnclassifiedCount": legacy_unclassified,
            "measurementClassificationCounts": class_dist,
            "recentCatalogActions": recent_actions,
        }

    def write_audit_log(
        self, organization_id: str, actor_id: str, actor_role: str, action: str, target_resource: str, outcome: str
    ) -> None:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO security_audit_logs (audit_id, organization_id, actor_id, actor_role, action, "
                    "target_resource, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    f"aud_{uuid4().hex[:12]}",
                    organization_id,
                    actor_id,
                    actor_role,
                    action,
                    target_resource,
                    outcome,
                    utc_now_iso(),
                ),
            )

"""Dual-backend transactional repository & service for Phase 15.0 Enterprise Authorization Control Plane.

Consistent lock ordering (PostgreSQL FOR UPDATE / SQLite BEGIN IMMEDIATE):
  ocean_control_org_state -> ocean_policy_revisions -> ocean_submissions -> ocean_authorizations

All authorizations issued in Phase 15.0 are synthetic-only (`executionAllowed: false`).
Raw JWS tokens and raw client session tokens are NEVER persisted in DB or audit logs.
"""

from __future__ import annotations

import json
import secrets
import time
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

from app.core.config import Settings
from app.core.database import Database
from app.ocean_control.canonical import (
    canonicalize_json,
    compute_approval_set_digest,
    compute_auth_payload_digest,
    compute_decision_digest,
    compute_receipt_digest,
    compute_request_digest,
    compute_submission_digest,
)
from app.ocean_control.contracts import (
    PRODUCTION_EXEC_PURPOSE,
    SYNTHETIC_AUTH_PURPOSE,
    ApprovalArtifactV1,
    ApprovalDecisionRequest,
    ArtifactRegisterRequest,
    GateDisableRequest,
    IssueAuthorizationRequest,
    OceanControlError,
    PolicyPublishRequest,
    RedeemAuthorizationRequest,
    SubmissionActionRequest,
    SubmissionCreateRequest,
    assert_no_sensitive_payload,
    validate_approval_artifact,
)
from app.ocean_control.crypto import (
    OceanSigningKeyProvider,
    sha256_hex,
    sign_es256_jws,
    verify_es256_jws,
)
from app.ocean_control.policy import (
    DEFAULT_POLICY,
    DEFAULT_SYNTHETIC_PILOT_CAPABILITIES,
    HARD_LIMITS,
    OceanPolicySnapshot,
    evaluate_artifact_against_policy,
)
from app.ocean_control.rbac import (
    OCEAN_ALL_ROLES,
    OceanControlPrincipal,
    assert_distinct_quorum,
    assert_not_self_issue,
    assert_not_self_registered_approval,
    assert_not_self_review,
    assert_permission,
    assert_scope_access,
    resolve_ocean_permissions,
)
from app.repositories.telemetry_repo import TelemetryRepository

CLIENT_SESSION_AUDIENCE = "ocean-control-client"
CLIENT_SESSION_PURPOSE = "ocean_control_session"
ISSUER_ID = "patmail-ocean-control-v1"
AUTH_AUDIENCE = "patmail-ocean-synthetic-redemption"


def _row_dict(row: Any) -> dict[str, Any]:
    if row is None:
        return {}
    if isinstance(row, dict):
        return row
    return dict(row)


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _utc_iso(dt: datetime | None = None) -> str:
    val = dt or _utc_now()
    return val.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _parse_iso(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)
    except ValueError:
        return None


def _now_ms() -> int:
    return int(time.time() * 1000)


class OceanControlService:
    """Enterprise workflow release approval & synthetic authorization control plane service."""

    def __init__(
        self,
        db: Database,
        telemetry_repo: TelemetryRepository,
        settings: Settings,
        key_provider: OceanSigningKeyProvider | None = None,
    ) -> None:
        self.db = db
        self.telemetry_repo = telemetry_repo
        self.settings = settings
        self.key_provider = key_provider or OceanSigningKeyProvider.from_config(
            environment=settings.environment,
            key_id=settings.ocean_signing_key_id,
            key_pem=settings.ocean_signing_key_pem,
            key_file=settings.ocean_signing_key_file,
            is_test_key=settings.ocean_signing_key_is_test,
        )

    def _for_update(self) -> str:
        return " FOR UPDATE" if self.db.is_postgres else ""

    def _sql(self, sql: str) -> str:
        return self.db.adapt_sql(sql)

    def _require_server_control_enabled(self) -> None:
        if not self.settings.ocean_control_enabled:
            raise OceanControlError("OCEAN_CONTROL_DISABLED", "ocean_control_disabled_by_server_config")

    def _require_server_synthetic_auth_enabled(self) -> None:
        self._require_server_control_enabled()
        if not self.settings.ocean_synthetic_auth_enabled:
            raise OceanControlError("OCEAN_CONTROL_DISABLED", "ocean_synthetic_auth_disabled_by_server_config")
        if self.settings.environment.lower() == "production":
            raise OceanControlError("OCEAN_CONTROL_DISABLED", "ocean_synthetic_auth_forbidden_in_production")

    def _append_audit(
        self,
        cur: Any,
        *,
        org_id: str,
        event_type: str,
        actor_id: str,
        role: str,
        department_id: str | None,
        target_type: str,
        target_id: str,
        revision: int,
        reason_code: str,
        status: str,
        digest: str,
    ) -> None:
        event_id = f"eaud_{uuid4().hex[:16]}"
        now = _utc_iso()
        cur.execute(
            self._sql("SELECT COALESCE(MAX(event_seq), 0) AS m FROM ocean_control_audit WHERE organization_id = ?"),
            (org_id,),
        )
        row = _row_dict(cur.fetchone())
        next_seq = int(row.get("m") or 0) + 1
        cur.execute(
            self._sql(
                "INSERT INTO ocean_control_audit "
                "(organization_id, event_id, event_seq, event_type, actor_id, role, department_id, "
                "target_type, target_id, revision, reason_code, status, digest, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ),
            (
                org_id,
                event_id,
                next_seq,
                event_type,
                actor_id,
                role,
                department_id,
                target_type,
                target_id,
                revision,
                reason_code,
                status,
                digest,
                now,
            ),
        )

    def _check_idempotency(
        self,
        cur: Any,
        *,
        org_id: str,
        actor_id: str,
        op_kind: str,
        idempotency_key: str,
        request_digest: str,
    ) -> dict[str, Any] | None:
        cur.execute(
            self._sql(
                "SELECT request_digest, response_json FROM ocean_control_operations "
                "WHERE organization_id = ? AND actor_id = ? AND operation_kind = ? AND idempotency_key = ?"
            ),
            (org_id, actor_id, op_kind, idempotency_key),
        )
        row = cur.fetchone()
        if not row:
            return None
        d = _row_dict(row)
        if str(d["request_digest"]) != request_digest:
            raise OceanControlError("OCEAN_APPROVAL_CONFLICT", "idempotency_key_payload_mismatch")
        replay: dict[str, Any] = json.loads(str(d["response_json"]))
        replay["idempotentReplay"] = True
        return replay

    def _store_idempotency(
        self,
        cur: Any,
        *,
        org_id: str,
        actor_id: str,
        op_kind: str,
        idempotency_key: str,
        request_digest: str,
        status_code: int,
        result_ref_id: str,
        response_payload: dict[str, Any],
    ) -> None:
        cur.execute(
            self._sql(
                "INSERT INTO ocean_control_operations "
                "(organization_id, actor_id, operation_kind, idempotency_key, request_digest, "
                "status_code, result_ref_id, response_json, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ),
            (
                org_id,
                actor_id,
                op_kind,
                idempotency_key,
                request_digest,
                status_code,
                result_ref_id,
                canonicalize_json(response_payload),
                _utc_iso(),
            ),
        )

    def _get_or_init_org_state(self, cur: Any, org_id: str, *, lock: bool = False) -> dict[str, Any]:
        suffix = self._for_update() if lock else ""
        cur.execute(
            self._sql(f"SELECT * FROM ocean_control_org_state WHERE organization_id = ?{suffix}"),
            (org_id,),
        )
        row = cur.fetchone()
        if row:
            return _row_dict(row)
        return {
            "organization_id": org_id,
            "control_enabled": 1 if self.settings.ocean_control_enabled else 0,
            "submission_enabled": 1 if self.settings.ocean_submission_enabled else 0,
            "synthetic_auth_enabled": 1 if self.settings.ocean_synthetic_auth_enabled else 0,
            "gate_epoch": 1,
            "updated_by": "system",
            "updated_at": _utc_iso(),
        }

    def _get_active_policy(self, cur: Any, org_id: str, *, lock: bool = False) -> OceanPolicySnapshot:
        suffix = self._for_update() if lock else ""
        cur.execute(
            self._sql(
                "SELECT * FROM ocean_policy_revisions "
                "WHERE organization_id = ? AND status = 'active' "
                f"ORDER BY policy_revision DESC LIMIT 1{suffix}"
            ),
            (org_id,),
        )
        row = cur.fetchone()
        if not row:
            return DEFAULT_POLICY
        d = _row_dict(row)
        raw_caps = json.loads(str(d["allowed_capabilities_json"]))
        caps = tuple((str(c["id"]), int(c["version"])) for c in raw_caps)
        return OceanPolicySnapshot(
            policy_revision=int(d["policy_revision"]),
            required_approvals=int(d["required_approvals"]),
            allowed_capabilities=caps,
            auth_ttl_seconds=int(d["auth_ttl_seconds"]),
            max_submissions_per_artifact=int(d["max_submissions_per_artifact"]),
            max_commands_per_minute=int(d["max_commands_per_minute"]),
            max_unredeemed_per_actor=int(d["max_unredeemed_per_actor"]),
            max_unredeemed_per_org=int(d["max_unredeemed_per_org"]),
        )

    def _load_membership(self, cur: Any, org_id: str, actor_id: str) -> dict[str, Any] | None:
        cur.execute(
            self._sql("SELECT * FROM ocean_control_memberships WHERE organization_id = ? AND actor_id = ? AND status = 'active'"),
            (org_id, actor_id),
        )
        row = cur.fetchone()
        if not row:
            return None
        d = _row_dict(row)
        exp = _parse_iso(d.get("expires_at"))
        if exp is not None and _utc_now() >= exp:
            return None
        return d

    def resolve_user_ocean_permissions(self, org_id: str, actor_id: str) -> list[str]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            mem = self._load_membership(cur, org_id, actor_id)
            if not mem:
                return []
            roles = [str(r) for r in json.loads(str(mem["roles_json"])) if str(r) in OCEAN_ALL_ROLES]
            return resolve_ocean_permissions(roles)

    def resolve_ocean_principal(self, authorization: str | None, *, require_membership: bool = True) -> OceanControlPrincipal:
        """Strictly authenticate via real Bearer user session or dedicated control-plane client session."""
        if not authorization or not authorization.lower().startswith("bearer "):
            raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "authentication_required")
        raw_tok = authorization.split(" ", 1)[1].strip()
        if not raw_tok:
            raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "empty_bearer_token")

        sess_hash = sha256_hex(raw_tok)
        user_principal = self.telemetry_repo.resolve_session_principal(raw_tok)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            if user_principal is not None:
                org_id = user_principal.organization_id
                actor_id = user_principal.actor_id
                mem = self._load_membership(cur, org_id, actor_id)
                if not mem:
                    if require_membership:
                        raise OceanControlError("OCEAN_SCOPE_DENIED", "ocean_membership_required")
                    return OceanControlPrincipal(
                        actor_id=actor_id,
                        organization_id=org_id,
                        department_ids=(),
                        roles=(),
                        membership_revision=0,
                        session_hash=sess_hash,
                        is_org_wide=False,
                    )
                roles = tuple(str(r) for r in json.loads(str(mem["roles_json"])) if str(r) in OCEAN_ALL_ROLES)
                depts = tuple(str(d) for d in json.loads(str(mem["department_ids_json"])))
                return OceanControlPrincipal(
                    actor_id=actor_id,
                    organization_id=org_id,
                    department_ids=depts,
                    roles=roles,
                    membership_revision=int(mem["revision"]),
                    session_hash=sess_hash,
                    is_org_wide=bool(int(mem["is_org_wide"])),
                )

            # Fallback: dedicated control-plane client session (NOT telemetry installation token!)
            cur.execute(
                self._sql("SELECT * FROM ocean_control_client_sessions WHERE session_hash = ? AND revoked = 0"),
                (sess_hash,),
            )
            c_row = cur.fetchone()
            if not c_row:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "invalid_or_expired_session")
            cs = _row_dict(c_row)
            if str(cs["audience"]) != CLIENT_SESSION_AUDIENCE or str(cs["purpose"]) != CLIENT_SESSION_PURPOSE:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "invalid_client_session_purpose")
            exp = _parse_iso(str(cs["expires_at"]))
            if exp is None or _utc_now() >= exp:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "client_session_expired")

            org_id = str(cs["organization_id"])
            actor_id = str(cs["actor_id"])
            inst_id = str(cs["installation_id"])
            binding_id = str(cs["binding_id"])
            binding_rev = int(cs["binding_revision"])

            # Verify live installation is active & not revoked
            cur.execute(
                self._sql("SELECT credential_revoked FROM installations WHERE installation_id = ? AND organization_id = ?"),
                (inst_id, org_id),
            )
            i_row = cur.fetchone()
            if not i_row or int(_row_dict(i_row).get("credential_revoked") or 0) != 0:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "installation_not_active")

            # Verify live device-actor binding matches revision
            cur.execute(
                self._sql(
                    "SELECT status, revision, expires_at FROM ocean_device_actor_bindings "
                    "WHERE organization_id = ? AND binding_id = ? AND actor_id = ? AND installation_id = ?"
                ),
                (org_id, binding_id, actor_id, inst_id),
            )
            b_row = cur.fetchone()
            if not b_row:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "device_binding_missing")
            bd = _row_dict(b_row)
            b_exp = _parse_iso(bd.get("expires_at"))
            if str(bd["status"]) != "active" or int(bd["revision"]) != binding_rev or (b_exp and _utc_now() >= b_exp):
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "device_binding_revoked_or_stale")

            mem = self._load_membership(cur, org_id, actor_id)
            if not mem:
                raise OceanControlError("OCEAN_SCOPE_DENIED", "ocean_membership_required")
            roles = tuple(str(r) for r in json.loads(str(mem["roles_json"])) if str(r) in OCEAN_ALL_ROLES)
            depts = tuple(str(d) for d in json.loads(str(mem["department_ids_json"])))
            return OceanControlPrincipal(
                actor_id=actor_id,
                organization_id=org_id,
                department_ids=depts,
                roles=roles,
                membership_revision=int(mem["revision"]),
                installation_id=inst_id,
                verified_binding_id=binding_id,
                verified_binding_revision=binding_rev,
                session_hash=sess_hash,
                is_org_wide=bool(int(mem["is_org_wide"])),
            )

    def get_capabilities(self, principal: OceanControlPrincipal) -> dict[str, Any]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            org_state = self._get_or_init_org_state(cur, principal.organization_id)
            policy = self._get_active_policy(cur, principal.organization_id)
        return {
            "schemaVersion": 1,
            "controlEnabled": bool(self.settings.ocean_control_enabled and int(org_state["control_enabled"])),
            "submissionEnabled": bool(self.settings.ocean_submission_enabled and int(org_state["submission_enabled"])),
            "syntheticAuthEnabled": bool(
                self.settings.ocean_synthetic_auth_enabled
                and self.settings.environment.lower() != "production"
                and int(org_state["synthetic_auth_enabled"])
            ),
            "productionExecutionEnabled": False,
            "organizationId": principal.organization_id,
            "gateEpoch": int(org_state["gate_epoch"]),
            "policyRevision": policy.policy_revision,
            "policyDigest": policy.policy_digest,
            "requiredApprovals": policy.required_approvals,
            "authTtlSeconds": policy.auth_ttl_seconds,
            "allowedCapabilities": [{"id": c, "version": v} for c, v in policy.allowed_capabilities],
            "permissions": resolve_ocean_permissions(principal.roles),
        }

    # --- Governance: org state, memberships, device bindings, client sessions, keys ---

    def configure_org_state(
        self,
        principal: OceanControlPrincipal,
        *,
        control_enabled: bool,
        submission_enabled: bool,
        synthetic_auth_enabled: bool,
        bump_epoch: bool = False,
    ) -> dict[str, Any]:
        assert_permission(principal, "ocean_control:manage")
        if synthetic_auth_enabled and self.settings.environment.lower() == "production":
            raise OceanControlError("OCEAN_CONTROL_DISABLED", "synthetic_auth_forbidden_in_production")
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            existing = self._get_or_init_org_state(cur, principal.organization_id, lock=True)
            next_epoch = int(existing["gate_epoch"]) + (1 if bump_epoch else 0)
            now = _utc_iso()
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_control_org_state "
                    "(organization_id, control_enabled, submission_enabled, synthetic_auth_enabled, gate_epoch, updated_by, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT (organization_id) DO UPDATE SET "
                    "control_enabled = excluded.control_enabled, "
                    "submission_enabled = excluded.submission_enabled, "
                    "synthetic_auth_enabled = excluded.synthetic_auth_enabled, "
                    "gate_epoch = excluded.gate_epoch, "
                    "updated_by = excluded.updated_by, "
                    "updated_at = excluded.updated_at"
                ),
                (
                    principal.organization_id,
                    1 if control_enabled else 0,
                    1 if submission_enabled else 0,
                    1 if synthetic_auth_enabled else 0,
                    next_epoch,
                    principal.actor_id,
                    now,
                ),
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="gate.configured",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=None,
                target_type="org_state",
                target_id=principal.organization_id,
                revision=next_epoch,
                reason_code="GATE_STATE_UPDATED",
                status="ok",
                digest=compute_request_digest(
                    {
                        "controlEnabled": control_enabled,
                        "submissionEnabled": submission_enabled,
                        "syntheticAuthEnabled": synthetic_auth_enabled,
                        "gateEpoch": next_epoch,
                    }
                ),
            )
        return {
            "organizationId": principal.organization_id,
            "controlEnabled": control_enabled,
            "submissionEnabled": submission_enabled,
            "syntheticAuthEnabled": synthetic_auth_enabled,
            "gateEpoch": next_epoch,
            "productionExecutionEnabled": False,
        }

    def disable_org_gate(self, principal: OceanControlPrincipal, req: GateDisableRequest) -> dict[str, Any]:
        assert_permission(principal, "ocean_control:manage")
        assert_no_sensitive_payload(req.reason, "reason")
        return self.configure_org_state(
            principal,
            control_enabled=False,
            submission_enabled=False,
            synthetic_auth_enabled=False,
            bump_epoch=True,
        )

    def upsert_membership(
        self,
        *,
        org_id: str,
        actor_id: str,
        roles: list[str],
        department_ids: list[str],
        is_org_wide: bool,
        granted_by: str,
        status: str = "active",
        expires_at: str | None = None,
    ) -> dict[str, Any]:
        invalid_roles = [r for r in roles if r not in OCEAN_ALL_ROLES]
        if invalid_roles:
            raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"invalid_ocean_roles:{','.join(sorted(invalid_roles))}")
        if status not in {"active", "revoked"}:
            raise OceanControlError("OCEAN_INVALID_PAYLOAD", "invalid_membership_status")
        now = _utc_iso()
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql("SELECT revision FROM ocean_control_memberships WHERE organization_id = ? AND actor_id = ?"),
                (org_id, actor_id),
            )
            row = cur.fetchone()
            next_rev = int(_row_dict(row)["revision"]) + 1 if row else 1
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_control_memberships "
                    "(organization_id, actor_id, roles_json, department_ids_json, is_org_wide, status, revision, expires_at, granted_by, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT (organization_id, actor_id) DO UPDATE SET "
                    "roles_json = excluded.roles_json, "
                    "department_ids_json = excluded.department_ids_json, "
                    "is_org_wide = excluded.is_org_wide, "
                    "status = excluded.status, "
                    "revision = excluded.revision, "
                    "expires_at = excluded.expires_at, "
                    "granted_by = excluded.granted_by, "
                    "updated_at = excluded.updated_at"
                ),
                (
                    org_id,
                    actor_id,
                    json.dumps(sorted(set(roles))),
                    json.dumps(sorted(set(department_ids))),
                    1 if is_org_wide else 0,
                    status,
                    next_rev,
                    expires_at,
                    granted_by,
                    now,
                ),
            )
            self._append_audit(
                cur,
                org_id=org_id,
                event_type="membership.updated",
                actor_id=granted_by,
                role="ocean_governance_admin",
                department_id=None,
                target_type="membership",
                target_id=actor_id,
                revision=next_rev,
                reason_code=status.upper(),
                status="ok",
                digest=compute_request_digest(
                    {"actorId": actor_id, "roles": sorted(set(roles)), "status": status, "rev": next_rev}
                ),
            )
        return {
            "organizationId": org_id,
            "actorId": actor_id,
            "roles": sorted(set(roles)),
            "departmentIds": sorted(set(department_ids)),
            "isOrgWide": is_org_wide,
            "status": status,
            "revision": next_rev,
        }

    def list_memberships(self, principal: OceanControlPrincipal) -> list[dict[str, Any]]:
        assert_permission(principal, "ocean_control:manage")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql(
                    "SELECT actor_id, roles_json, department_ids_json, is_org_wide, status, revision, expires_at, updated_at "
                    "FROM ocean_control_memberships WHERE organization_id = ? ORDER BY actor_id ASC"
                ),
                (principal.organization_id,),
            )
            return [
                {
                    "actorId": str(d["actor_id"]),
                    "roles": json.loads(str(d["roles_json"])),
                    "departmentIds": json.loads(str(d["department_ids_json"])),
                    "isOrgWide": bool(int(d["is_org_wide"])),
                    "status": str(d["status"]),
                    "revision": int(d["revision"]),
                    "expiresAt": d.get("expires_at"),
                    "updatedAt": str(d["updated_at"]),
                }
                for d in (_row_dict(r) for r in cur.fetchall())
            ]

    def create_device_actor_binding(
        self,
        principal: OceanControlPrincipal,
        *,
        actor_id: str,
        installation_id: str,
        expires_in_hours: int = 24,
    ) -> dict[str, Any]:
        assert_permission(principal, "ocean_control:manage")
        if actor_id == principal.actor_id:
            raise OceanControlError("OCEAN_SELF_REVIEW_FORBIDDEN", "cannot_self_approve_device_binding")
        now_dt = _utc_now()
        exp_dt = now_dt + timedelta(hours=max(1, min(720, expires_in_hours)))
        binding_id = f"bnd_{uuid4().hex[:16]}"
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql("SELECT credential_revoked FROM installations WHERE installation_id = ? AND organization_id = ?"),
                (installation_id, principal.organization_id),
            )
            i_row = cur.fetchone()
            if not i_row or int(_row_dict(i_row).get("credential_revoked") or 0) != 0:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "installation_not_registered_or_revoked")
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_device_actor_bindings "
                    "(organization_id, binding_id, actor_id, installation_id, status, revision, approved_by, expires_at, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, 'active', 1, ?, ?, ?, ?)"
                ),
                (
                    principal.organization_id,
                    binding_id,
                    actor_id,
                    installation_id,
                    principal.actor_id,
                    _utc_iso(exp_dt),
                    _utc_iso(now_dt),
                    _utc_iso(now_dt),
                ),
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="device_binding.created",
                actor_id=principal.actor_id,
                role="ocean_governance_admin",
                department_id=None,
                target_type="device_binding",
                target_id=binding_id,
                revision=1,
                reason_code="DEVICE_BOUND",
                status="ok",
                digest=compute_request_digest({"bindingId": binding_id, "actorId": actor_id, "installationId": installation_id}),
            )
        return {
            "bindingId": binding_id,
            "organizationId": principal.organization_id,
            "actorId": actor_id,
            "installationId": installation_id,
            "status": "active",
            "revision": 1,
            "expiresAt": _utc_iso(exp_dt),
        }

    def revoke_device_actor_binding(self, principal: OceanControlPrincipal, binding_id: str) -> dict[str, Any]:
        assert_permission(principal, "ocean_control:manage")
        now = _utc_iso()
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql(
                    "UPDATE ocean_device_actor_bindings SET status = 'revoked', revision = revision + 1, updated_at = ? "
                    "WHERE organization_id = ? AND binding_id = ? AND status = 'active'"
                ),
                (now, principal.organization_id, binding_id),
            )
            if cur.rowcount == 0:
                raise OceanControlError("OCEAN_NOT_FOUND", "binding_not_found")
            cur.execute(
                self._sql("UPDATE ocean_control_client_sessions SET revoked = 1 WHERE organization_id = ? AND binding_id = ?"),
                (principal.organization_id, binding_id),
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="device_binding.revoked",
                actor_id=principal.actor_id,
                role="ocean_governance_admin",
                department_id=None,
                target_type="device_binding",
                target_id=binding_id,
                revision=1,
                reason_code="REVOKED",
                status="ok",
                digest=compute_request_digest({"bindingId": binding_id, "action": "revoke"}),
            )
        return {"bindingId": binding_id, "status": "revoked"}

    def exchange_client_session(
        self,
        principal: OceanControlPrincipal,
        *,
        installation_id: str,
        ttl_seconds: int = 900,
    ) -> dict[str, Any]:
        self._require_server_control_enabled()
        now_dt = _utc_now()
        exp_dt = now_dt + timedelta(seconds=max(60, min(3600, ttl_seconds)))
        raw_tok = f"pocs_{secrets.token_urlsafe(32)}"
        sess_hash = sha256_hex(raw_tok)
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql(
                    "SELECT binding_id, revision, expires_at FROM ocean_device_actor_bindings "
                    "WHERE organization_id = ? AND actor_id = ? AND installation_id = ? AND status = 'active' "
                    "ORDER BY revision DESC LIMIT 1"
                ),
                (principal.organization_id, principal.actor_id, installation_id),
            )
            b_row = cur.fetchone()
            if not b_row:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "device_binding_required")
            bd = _row_dict(b_row)
            b_exp = _parse_iso(bd.get("expires_at"))
            if b_exp and now_dt >= b_exp:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "device_binding_expired")
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_control_client_sessions "
                    "(session_hash, organization_id, actor_id, installation_id, binding_id, binding_revision, "
                    "audience, purpose, revoked, expires_at, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)"
                ),
                (
                    sess_hash,
                    principal.organization_id,
                    principal.actor_id,
                    installation_id,
                    str(bd["binding_id"]),
                    int(bd["revision"]),
                    CLIENT_SESSION_AUDIENCE,
                    CLIENT_SESSION_PURPOSE,
                    _utc_iso(exp_dt),
                    _utc_iso(now_dt),
                ),
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="client_session.issued",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=None,
                target_type="device_binding",
                target_id=str(bd["binding_id"]),
                revision=int(bd["revision"]),
                reason_code="CLIENT_SESSION_ISSUED",
                status="ok",
                digest=compute_request_digest({"bindingId": str(bd["binding_id"]), "sessionHash": sess_hash}),
            )
        return {
            "clientToken": raw_tok,
            "audience": CLIENT_SESSION_AUDIENCE,
            "purpose": CLIENT_SESSION_PURPOSE,
            "bindingId": str(bd["binding_id"]),
            "bindingRevision": int(bd["revision"]),
            "expiresAt": _utc_iso(exp_dt),
        }

    def revoke_client_session(self, principal: OceanControlPrincipal) -> dict[str, bool]:
        if principal.session_hash:
            with self.db.transaction(immediate=True) as conn:
                cur = conn.cursor()
                cur.execute(
                    self._sql(
                        "UPDATE ocean_control_client_sessions SET revoked = 1 WHERE session_hash = ? AND organization_id = ?"
                    ),
                    (principal.session_hash, principal.organization_id),
                )
        return {"ok": True}

    def register_signing_key(
        self,
        principal: OceanControlPrincipal,
        *,
        kid: str,
        public_key_pem: str,
        is_test_key: bool = False,
        status: str = "ACTIVE",
    ) -> dict[str, Any]:
        assert_permission(principal, "ocean_control:manage")
        if self.settings.environment.lower() == "production" and is_test_key:
            raise OceanControlError("OCEAN_AUTH_UNAVAILABLE", "synthetic_test_key_forbidden_in_production")
        if status not in {"ACTIVE", "VERIFY_ONLY", "REVOKED"}:
            raise OceanControlError("OCEAN_INVALID_PAYLOAD", "invalid_key_status")
        now = _utc_iso()
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql("SELECT COALESCE(MAX(key_revision), 0) AS m FROM ocean_signing_keys WHERE organization_id = ?"),
                (principal.organization_id,),
            )
            next_rev = int(_row_dict(cur.fetchone()).get("m") or 0) + 1
            if status == "ACTIVE":
                cur.execute(
                    self._sql(
                        "UPDATE ocean_signing_keys SET status = 'VERIFY_ONLY' WHERE organization_id = ? AND status = 'ACTIVE'"
                    ),
                    (principal.organization_id,),
                )
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_signing_keys "
                    "(organization_id, kid, algorithm, public_key_pem, status, key_revision, is_test_key, created_by, created_at) "
                    "VALUES (?, ?, 'ES256', ?, ?, ?, ?, ?, ?)"
                ),
                (
                    principal.organization_id,
                    kid,
                    public_key_pem,
                    status,
                    next_rev,
                    1 if is_test_key else 0,
                    principal.actor_id,
                    now,
                ),
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="signing_key.registered",
                actor_id=principal.actor_id,
                role="ocean_governance_admin",
                department_id=None,
                target_type="signing_key",
                target_id=kid,
                revision=next_rev,
                reason_code=status,
                status="ok",
                digest=compute_request_digest({"kid": kid, "status": status, "keyRevision": next_rev}),
            )
        return {"kid": kid, "algorithm": "ES256", "status": status, "keyRevision": next_rev, "isTestKey": is_test_key}

    def revoke_signing_key(self, principal: OceanControlPrincipal, kid: str) -> dict[str, Any]:
        assert_permission(principal, "ocean_control:manage")
        now = _utc_iso()
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql(
                    "UPDATE ocean_signing_keys SET status = 'REVOKED', revoked_at = ? WHERE organization_id = ? AND kid = ?"
                ),
                (now, principal.organization_id, kid),
            )
            if cur.rowcount == 0:
                raise OceanControlError("OCEAN_NOT_FOUND", "signing_key_not_found")
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="signing_key.revoked",
                actor_id=principal.actor_id,
                role="ocean_governance_admin",
                department_id=None,
                target_type="signing_key",
                target_id=kid,
                revision=1,
                reason_code="KEY_REVOKED",
                status="ok",
                digest=compute_request_digest({"kid": kid, "action": "revoke"}),
            )
        return {"kid": kid, "status": "REVOKED"}

    # --- Artifact Registry & Policy Revisions ---

    def register_artifact(self, principal: OceanControlPrincipal, req: ArtifactRegisterRequest) -> dict[str, Any]:
        assert_permission(principal, "ocean_artifact:register")
        artifact: ApprovalArtifactV1 = validate_approval_artifact(req.artifact.model_dump(mode="json"))
        art_digest = artifact.digest()
        req_digest = compute_request_digest(req.model_dump(mode="json"))

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            replay = self._check_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="register_artifact",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
            )
            if replay is not None:
                return replay
            policy = self._get_active_policy(cur, principal.organization_id, lock=True)
            _elig, risk_level, blocking, _notes = evaluate_artifact_against_policy(artifact, policy)
            cur.execute(
                self._sql(
                    "SELECT COALESCE(MAX(artifact_revision), 0) AS m FROM ocean_artifact_registry "
                    "WHERE organization_id = ? AND artifact_id = ?"
                ),
                (principal.organization_id, artifact.artifactId),
            )
            next_rev = int(_row_dict(cur.fetchone()).get("m") or 0) + 1
            now = _utc_iso()
            cap_matrix = [{"id": s.capabilityId, "version": s.capabilityVersion, "stepId": s.stepId} for s in artifact.steps]
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_artifact_registry "
                    "(organization_id, artifact_id, artifact_revision, schema_version, artifact_digest, canonical_json, "
                    "capability_matrix_json, graph_content_id, catalog_signature, rules_version, risk_level, status, "
                    "registered_by, verified_by, created_at) "
                    "VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)"
                ),
                (
                    principal.organization_id,
                    artifact.artifactId,
                    next_rev,
                    art_digest,
                    canonicalize_json(artifact.model_dump(mode="json")),
                    json.dumps(cap_matrix),
                    artifact.graphContentId,
                    artifact.catalogSignature,
                    artifact.rulesVersion,
                    risk_level,
                    principal.actor_id,
                    principal.actor_id,
                    now,
                ),
            )
            resp = {
                "artifactId": artifact.artifactId,
                "artifactRevision": next_rev,
                "artifactDigest": art_digest,
                "riskLevel": risk_level,
                "blockingCodes": blocking,
                "status": "active",
                "registeredBy": principal.actor_id,
                "createdAt": now,
            }
            self._store_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="register_artifact",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
                status_code=201,
                result_ref_id=artifact.artifactId,
                response_payload=resp,
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="artifact.registered",
                actor_id=principal.actor_id,
                role="ocean_registry_steward",
                department_id=None,
                target_type="artifact",
                target_id=artifact.artifactId,
                revision=next_rev,
                reason_code="ARTIFACT_REGISTERED",
                status="ok",
                digest=art_digest,
            )
            return resp

    def revoke_artifact(self, principal: OceanControlPrincipal, artifact_id: str) -> dict[str, Any]:
        assert_permission(principal, "ocean_artifact:register")
        now = _utc_iso()
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql(
                    "UPDATE ocean_artifact_registry SET status = 'revoked', revoked_at = ? "
                    "WHERE organization_id = ? AND artifact_id = ? AND status = 'active'"
                ),
                (now, principal.organization_id, artifact_id),
            )
            if cur.rowcount == 0:
                raise OceanControlError("OCEAN_NOT_FOUND", "artifact_not_found")
            cur.execute(
                self._sql(
                    "UPDATE ocean_submissions SET validity_status = 'STALE', updated_at = ? "
                    "WHERE organization_id = ? AND artifact_id = ? AND validity_status = 'CURRENT'"
                ),
                (now, principal.organization_id, artifact_id),
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="artifact.revoked",
                actor_id=principal.actor_id,
                role="ocean_registry_steward",
                department_id=None,
                target_type="artifact",
                target_id=artifact_id,
                revision=1,
                reason_code="ARTIFACT_REVOKED",
                status="ok",
                digest=compute_request_digest({"artifactId": artifact_id, "action": "revoke"}),
            )
        return {"artifactId": artifact_id, "status": "revoked"}

    def list_artifacts(self, principal: OceanControlPrincipal) -> list[dict[str, Any]]:
        assert_permission(principal, "ocean_release:read")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql(
                    "SELECT artifact_id, artifact_revision, artifact_digest, risk_level, status, registered_by, created_at "
                    "FROM ocean_artifact_registry WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100"
                ),
                (principal.organization_id,),
            )
            return [
                {
                    "artifactId": str(d["artifact_id"]),
                    "artifactRevision": int(d["artifact_revision"]),
                    "artifactDigest": str(d["artifact_digest"]),
                    "riskLevel": str(d["risk_level"]),
                    "status": str(d["status"]),
                    "registeredBy": str(d["registered_by"]),
                    "createdAt": str(d["created_at"]),
                }
                for d in (_row_dict(r) for r in cur.fetchall())
            ]

    def publish_policy(self, principal: OceanControlPrincipal, req: PolicyPublishRequest) -> dict[str, Any]:
        assert_permission(principal, "ocean_policy:manage")
        allowed_master = set(DEFAULT_SYNTHETIC_PILOT_CAPABILITIES)
        caps: list[tuple[str, int]] = []
        for item in req.allowedCapabilities:
            cap_id = str(item.get("id") or "")
            ver = int(item.get("version") or 0)
            if (cap_id, ver) not in allowed_master:
                raise OceanControlError("OCEAN_INVALID_PAYLOAD", f"capability_outside_pilot_allowlist:{cap_id}@{ver}")
            caps.append((cap_id, ver))
        req_digest = compute_request_digest(req.model_dump(mode="json"))

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            replay = self._check_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="publish_policy",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
            )
            if replay is not None:
                return replay
            cur.execute(
                self._sql("SELECT COALESCE(MAX(policy_revision), 0) AS m FROM ocean_policy_revisions WHERE organization_id = ?"),
                (principal.organization_id,),
            )
            next_rev = int(_row_dict(cur.fetchone()).get("m") or 0) + 1
            snap = OceanPolicySnapshot(
                policy_revision=next_rev,
                required_approvals=req.requiredApprovals,
                allowed_capabilities=tuple(sorted(set(caps))),
                auth_ttl_seconds=min(req.authTtlSeconds, HARD_LIMITS.max_auth_ttl_seconds),
                max_submissions_per_artifact=HARD_LIMITS.max_submissions_per_artifact,
                max_commands_per_minute=HARD_LIMITS.max_commands_per_minute,
                max_unredeemed_per_actor=HARD_LIMITS.max_unredeemed_per_actor,
                max_unredeemed_per_org=HARD_LIMITS.max_unredeemed_per_org,
            )
            cur.execute(
                self._sql(
                    "UPDATE ocean_policy_revisions SET status = 'superseded' WHERE organization_id = ? AND status = 'active'"
                ),
                (principal.organization_id,),
            )
            now = _utc_iso()
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_policy_revisions "
                    "(organization_id, policy_revision, policy_digest, allowed_capabilities_json, required_approvals, "
                    "auth_ttl_seconds, max_submissions_per_artifact, max_commands_per_minute, max_unredeemed_per_actor, "
                    "max_unredeemed_per_org, status, published_by, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)"
                ),
                (
                    principal.organization_id,
                    snap.policy_revision,
                    snap.policy_digest,
                    json.dumps([{"id": c, "version": v} for c, v in snap.allowed_capabilities]),
                    snap.required_approvals,
                    snap.auth_ttl_seconds,
                    snap.max_submissions_per_artifact,
                    snap.max_commands_per_minute,
                    snap.max_unredeemed_per_actor,
                    snap.max_unredeemed_per_org,
                    principal.actor_id,
                    now,
                ),
            )
            resp = {**snap.to_canonical_payload(), "policyDigest": snap.policy_digest, "status": "active", "createdAt": now}
            self._store_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="publish_policy",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
                status_code=201,
                result_ref_id=f"pol_{next_rev}",
                response_payload=resp,
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="policy.published",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=None,
                target_type="policy",
                target_id=f"policy:{next_rev}",
                revision=next_rev,
                reason_code="POLICY_PUBLISHED",
                status="ok",
                digest=snap.policy_digest,
            )
            return resp

    def get_current_policy(self, principal: OceanControlPrincipal) -> dict[str, Any]:
        assert_permission(principal, "ocean_release:read")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            snap = self._get_active_policy(cur, principal.organization_id)
        return {**snap.to_canonical_payload(), "policyDigest": snap.policy_digest, "executionAllowed": False}

    # --- Submissions & Approval Decisions ---

    def _serialize_submission_row(
        self,
        cur: Any,
        d: dict[str, Any],
        active_policy: OceanPolicySnapshot,
    ) -> dict[str, Any]:
        validity = str(d["validity_status"])
        if validity == "CURRENT":
            if int(d["policy_revision"]) != active_policy.policy_revision:
                validity = "STALE"
            elif d.get("artifact_revision") is not None:
                cur.execute(
                    self._sql(
                        "SELECT status FROM ocean_artifact_registry "
                        "WHERE organization_id = ? AND artifact_id = ? AND artifact_revision = ?"
                    ),
                    (str(d["organization_id"]), str(d["artifact_id"]), int(d["artifact_revision"])),
                )
                ar = cur.fetchone()
                if not ar or str(_row_dict(ar).get("status")) != "active":
                    validity = "STALE"
        return {
            "schemaVersion": 1,
            "kind": "ocean-enterprise-submission",
            "submissionId": str(d["submission_id"]),
            "organizationId": str(d["organization_id"]),
            "departmentId": str(d["department_id"]),
            "submitterActorId": str(d["submitter_actor_id"]),
            "revision": int(d["current_revision"]),
            "status": str(d["status"]),
            "validityStatus": validity,
            "evidenceTier": str(d["evidence_tier"]),
            "executionAllowed": False,
            "sourceReleaseId": str(d["source_release_id"]),
            "sourceCandidateVersion": int(d["source_candidate_version"]),
            "sourceCandidateRevision": int(d["source_candidate_revision"]),
            "sourceDesignId": str(d["source_design_id"]),
            "sourceDesignVersion": int(d["source_design_version"]),
            "sourceDesignRevision": int(d["source_design_revision"]),
            "sourceDesignContentDigest": str(d["source_design_content_digest"]),
            "frozenPlanDigest": str(d["frozen_plan_digest"]),
            "evidenceDigest": str(d["evidence_digest"]),
            "artifactId": str(d["artifact_id"]),
            "artifactDigest": str(d["artifact_digest"]),
            "policyRevision": int(d["policy_revision"]),
            "policyDigest": str(d["policy_digest"]),
            "riskLevel": str(d["risk_level"]),
            "requiredApprovals": int(d["required_approvals"]),
            "blockingCodes": json.loads(str(d["blocking_codes_json"])),
            "createdAt": str(d["created_at"]),
            "updatedAt": str(d["updated_at"]),
        }

    def create_submission(self, principal: OceanControlPrincipal, req: SubmissionCreateRequest) -> dict[str, Any]:
        self._require_server_control_enabled()
        assert_permission(principal, "ocean_release:submit")
        assert_scope_access(principal, principal.organization_id, req.departmentId)
        assert_no_sensitive_payload(req.departmentId, "departmentId")
        req_digest = compute_request_digest(req.model_dump(mode="json"))

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            org_state = self._get_or_init_org_state(cur, principal.organization_id, lock=True)
            if not int(org_state["control_enabled"]) or not int(org_state["submission_enabled"]):
                raise OceanControlError("OCEAN_CONTROL_DISABLED", "org_submission_disabled")
            replay = self._check_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="create_submission",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
            )
            if replay is not None:
                return replay
            policy = self._get_active_policy(cur, principal.organization_id, lock=True)

            cur.execute(
                self._sql("SELECT COUNT(*) AS cnt FROM ocean_submissions WHERE organization_id = ? AND artifact_id = ?"),
                (principal.organization_id, req.artifactId),
            )
            if int(_row_dict(cur.fetchone()).get("cnt") or 0) >= policy.max_submissions_per_artifact:
                raise OceanControlError("OCEAN_RATE_LIMITED", "max_submissions_per_artifact_reached")

            # Server-side authoritative artifact verification (never trust client evidenceTier!).
            cur.execute(
                self._sql(
                    "SELECT * FROM ocean_artifact_registry "
                    "WHERE organization_id = ? AND artifact_id = ? AND artifact_digest = ? AND status = 'active' "
                    "ORDER BY artifact_revision DESC LIMIT 1"
                ),
                (principal.organization_id, req.artifactId, req.artifactDigest),
            )
            art_row = cur.fetchone()
            if art_row:
                art_d = _row_dict(art_row)
                parsed_art = validate_approval_artifact(json.loads(str(art_d["canonical_json"])))
                eligible, risk_level, blocking, _notes = evaluate_artifact_against_policy(parsed_art, policy)
                evidence_tier = "server_verified_artifact"
                artifact_rev: int | None = int(art_d["artifact_revision"])
                if not eligible and risk_level == "denied":
                    blocking = list(dict.fromkeys(blocking))
            else:
                evidence_tier = "client_reported_synthetic"
                artifact_rev = None
                risk_level = "high"
                blocking = ["OCEAN_ARTIFACT_UNVERIFIED"]

            submission_id = f"ers_{uuid4().hex[:16]}"
            now = _utc_iso()
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_submissions "
                    "(organization_id, submission_id, department_id, submitter_actor_id, "
                    "source_release_id, source_candidate_version, source_candidate_revision, "
                    "source_design_id, source_design_version, source_design_revision, "
                    "source_design_content_digest, frozen_plan_digest, evidence_digest, "
                    "artifact_id, artifact_revision, artifact_digest, evidence_tier, "
                    "policy_revision, policy_digest, risk_level, required_approvals, blocking_codes_json, "
                    "status, validity_status, current_revision, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', 'CURRENT', 1, ?, ?)"
                ),
                (
                    principal.organization_id,
                    submission_id,
                    req.departmentId,
                    principal.actor_id,
                    req.sourceReleaseId,
                    req.sourceCandidateVersion,
                    req.sourceCandidateRevision,
                    req.sourceDesignId,
                    req.sourceDesignVersion,
                    req.sourceDesignRevision,
                    req.sourceDesignContentDigest,
                    req.frozenPlanDigest,
                    req.evidenceDigest,
                    req.artifactId,
                    artifact_rev,
                    req.artifactDigest,
                    evidence_tier,
                    policy.policy_revision,
                    policy.policy_digest,
                    risk_level,
                    policy.required_approvals,
                    json.dumps(blocking),
                    now,
                    now,
                ),
            )
            snapshot = {
                "submissionId": submission_id,
                "revision": 1,
                "artifactId": req.artifactId,
                "artifactDigest": req.artifactDigest,
                "evidenceTier": evidence_tier,
                "policyRevision": policy.policy_revision,
                "riskLevel": risk_level,
                "blockingCodes": blocking,
                "executionAllowed": False,
            }
            sub_digest = compute_submission_digest(snapshot)
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_submission_versions "
                    "(organization_id, submission_id, revision, snapshot_json, submission_digest, artifact_digest, "
                    "evidence_digest, policy_revision, created_by, created_at) "
                    "VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    principal.organization_id,
                    submission_id,
                    canonicalize_json(snapshot),
                    sub_digest,
                    req.artifactDigest,
                    req.evidenceDigest,
                    policy.policy_revision,
                    principal.actor_id,
                    now,
                ),
            )
            cur.execute(
                self._sql("SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?"),
                (principal.organization_id, submission_id),
            )
            resp = self._serialize_submission_row(cur, _row_dict(cur.fetchone()), policy)
            self._store_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="create_submission",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
                status_code=201,
                result_ref_id=submission_id,
                response_payload=resp,
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="submission.created",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=req.departmentId,
                target_type="submission",
                target_id=submission_id,
                revision=1,
                reason_code=evidence_tier.upper(),
                status="ok",
                digest=sub_digest,
            )
            return resp

    def list_submissions(
        self,
        principal: OceanControlPrincipal,
        *,
        status: str | None = None,
        department_id: str | None = None,
        page: int = 1,
        page_size: int = 20,
    ) -> dict[str, Any]:
        assert_permission(principal, "ocean_release:read")
        safe_page = max(1, page)
        safe_size = max(1, min(100, page_size))
        clauses = ["organization_id = ?"]
        params: list[Any] = [principal.organization_id]

        if not principal.is_org_wide and "*" not in principal.department_ids:
            if not principal.department_ids:
                return {"items": [], "total": 0, "page": safe_page, "pageSize": safe_size}
            ph = ",".join("?" for _ in principal.department_ids)
            clauses.append(f"department_id IN ({ph})")
            params.extend(principal.department_ids)
        if department_id:
            if not principal.can_access_department(department_id):
                return {"items": [], "total": 0, "page": safe_page, "pageSize": safe_size}
            clauses.append("department_id = ?")
            params.append(department_id)
        if status:
            clauses.append("status = ?")
            params.append(status)

        where_sql = " AND ".join(clauses)
        offset = (safe_page - 1) * safe_size
        with self.db.transaction() as conn:
            cur = conn.cursor()
            policy = self._get_active_policy(cur, principal.organization_id)
            cur.execute(self._sql(f"SELECT COUNT(*) AS cnt FROM ocean_submissions WHERE {where_sql}"), tuple(params))
            total = int(_row_dict(cur.fetchone()).get("cnt") or 0)
            cur.execute(
                self._sql(
                    f"SELECT * FROM ocean_submissions WHERE {where_sql} "
                    "ORDER BY updated_at DESC, submission_id DESC LIMIT ? OFFSET ?"
                ),
                tuple([*params, safe_size, offset]),
            )
            items = [self._serialize_submission_row(cur, _row_dict(r), policy) for r in cur.fetchall()]
        return {"items": items, "total": total, "page": safe_page, "pageSize": safe_size}

    def get_submission_detail(self, principal: OceanControlPrincipal, submission_id: str) -> dict[str, Any]:
        assert_permission(principal, "ocean_release:read")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            policy = self._get_active_policy(cur, principal.organization_id)
            cur.execute(
                self._sql("SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?"),
                (principal.organization_id, submission_id),
            )
            row = cur.fetchone()
            if not row:
                raise OceanControlError("OCEAN_NOT_FOUND", "submission_not_found")
            d = _row_dict(row)
            assert_scope_access(principal, str(d["organization_id"]), str(d["department_id"]))
            cur.execute(
                self._sql(
                    "SELECT * FROM ocean_approval_decisions "
                    "WHERE organization_id = ? AND submission_id = ? ORDER BY decided_at ASC, approval_id ASC"
                ),
                (principal.organization_id, submission_id),
            )
            decisions = [
                {
                    "schemaVersion": 1,
                    "kind": "ocean-enterprise-approval",
                    "approvalId": str(dd["approval_id"]),
                    "organizationId": str(dd["organization_id"]),
                    "submissionId": str(dd["submission_id"]),
                    "submissionRevision": int(dd["submission_revision"]),
                    "artifactDigest": str(dd["artifact_digest"]),
                    "policyRevision": int(dd["policy_revision"]),
                    "reviewerActorId": str(dd["reviewer_actor_id"]),
                    "decision": str(dd["decision"]),
                    "reasonCode": str(dd["reason_code"]),
                    "note": str(dd["note"]),
                    "decisionDigest": str(dd["decision_digest"]),
                    "executionAllowed": False,
                    "decidedAt": str(dd["decided_at"]),
                }
                for dd in (_row_dict(r) for r in cur.fetchall())
            ]
            sub = self._serialize_submission_row(cur, d, policy)
            sub["decisions"] = decisions
            return sub

    def get_submission_history(self, principal: OceanControlPrincipal, submission_id: str) -> dict[str, Any]:
        assert_permission(principal, "ocean_release:read")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql(
                    "SELECT organization_id, department_id FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?"
                ),
                (principal.organization_id, submission_id),
            )
            row = cur.fetchone()
            if not row:
                raise OceanControlError("OCEAN_NOT_FOUND", "submission_not_found")
            d = _row_dict(row)
            assert_scope_access(principal, str(d["organization_id"]), str(d["department_id"]))
            cur.execute(
                self._sql(
                    "SELECT revision, submission_digest, artifact_digest, evidence_digest, policy_revision, created_by, created_at "
                    "FROM ocean_submission_versions WHERE organization_id = ? AND submission_id = ? ORDER BY revision DESC"
                ),
                (principal.organization_id, submission_id),
            )
            versions = [
                {
                    "revision": int(v["revision"]),
                    "submissionDigest": str(v["submission_digest"]),
                    "artifactDigest": str(v["artifact_digest"]),
                    "evidenceDigest": str(v["evidence_digest"]),
                    "policyRevision": int(v["policy_revision"]),
                    "createdBy": str(v["created_by"]),
                    "createdAt": str(v["created_at"]),
                }
                for v in (_row_dict(r) for r in cur.fetchall())
            ]
        return {"submissionId": submission_id, "versions": versions}

    def start_review(self, principal: OceanControlPrincipal, submission_id: str, req: SubmissionActionRequest) -> dict[str, Any]:
        self._require_server_control_enabled()
        assert_permission(principal, "ocean_release:review")
        req_digest = compute_request_digest({"action": "review", "submissionId": submission_id, **req.model_dump(mode="json")})
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            self._get_or_init_org_state(cur, principal.organization_id, lock=True)
            policy = self._get_active_policy(cur, principal.organization_id, lock=True)
            replay = self._check_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="review_submission",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
            )
            if replay is not None:
                return replay
            cur.execute(
                self._sql(f"SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?{self._for_update()}"),
                (principal.organization_id, submission_id),
            )
            row = cur.fetchone()
            if not row:
                raise OceanControlError("OCEAN_NOT_FOUND", "submission_not_found")
            d = _row_dict(row)
            assert_scope_access(principal, str(d["organization_id"]), str(d["department_id"]))
            assert_not_self_review(str(d["submitter_actor_id"]), principal.actor_id)
            if int(d["current_revision"]) != req.expectedRevision:
                raise OceanControlError("OCEAN_APPROVAL_CONFLICT", "submission_revision_mismatch")
            if str(d["status"]) != "SUBMITTED":
                raise OceanControlError("OCEAN_APPROVAL_CONFLICT", f"invalid_transition_from_{d['status']}")
            now = _utc_iso()
            cur.execute(
                self._sql(
                    "UPDATE ocean_submissions SET status = 'IN_REVIEW', updated_at = ? "
                    "WHERE organization_id = ? AND submission_id = ? AND current_revision = ? AND status = 'SUBMITTED'"
                ),
                (now, principal.organization_id, submission_id, req.expectedRevision),
            )
            if cur.rowcount == 0:
                raise OceanControlError("OCEAN_APPROVAL_CONFLICT", "concurrent_state_change")
            cur.execute(
                self._sql("SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?"),
                (principal.organization_id, submission_id),
            )
            resp = self._serialize_submission_row(cur, _row_dict(cur.fetchone()), policy)
            self._store_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="review_submission",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
                status_code=200,
                result_ref_id=submission_id,
                response_payload=resp,
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="submission.review_started",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=str(d["department_id"]),
                target_type="submission",
                target_id=submission_id,
                revision=req.expectedRevision,
                reason_code=req.reasonCode,
                status="ok",
                digest=req_digest,
            )
            return resp

    def decide_submission(
        self,
        principal: OceanControlPrincipal,
        submission_id: str,
        decision: str,
        req: ApprovalDecisionRequest,
    ) -> dict[str, Any]:
        self._require_server_control_enabled()
        assert_permission(principal, "ocean_release:approve" if decision == "APPROVED" else "ocean_release:reject")
        if req.note:
            assert_no_sensitive_payload(req.note, "note")
        op_kind = "approve_submission" if decision == "APPROVED" else "reject_submission"
        req_digest = compute_request_digest({"action": op_kind, "submissionId": submission_id, **req.model_dump(mode="json")})

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            org_state = self._get_or_init_org_state(cur, principal.organization_id, lock=True)
            if not int(org_state["control_enabled"]):
                raise OceanControlError("OCEAN_CONTROL_DISABLED", "org_control_disabled")
            policy = self._get_active_policy(cur, principal.organization_id, lock=True)
            replay = self._check_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind=op_kind,
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
            )
            if replay is not None:
                return replay
            cur.execute(
                self._sql(f"SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?{self._for_update()}"),
                (principal.organization_id, submission_id),
            )
            row = cur.fetchone()
            if not row:
                raise OceanControlError("OCEAN_NOT_FOUND", "submission_not_found")
            d = _row_dict(row)
            assert_scope_access(principal, str(d["organization_id"]), str(d["department_id"]))
            assert_not_self_review(str(d["submitter_actor_id"]), principal.actor_id)
            if int(d["current_revision"]) != req.expectedRevision:
                raise OceanControlError("OCEAN_APPROVAL_CONFLICT", "submission_revision_mismatch")
            if str(d["validity_status"]) != "CURRENT" or int(d["policy_revision"]) != policy.policy_revision:
                raise OceanControlError("OCEAN_POLICY_STALE", "submission_stale_cannot_decide")
            if str(d["status"]) not in {"SUBMITTED", "IN_REVIEW"}:
                raise OceanControlError("OCEAN_APPROVAL_CONFLICT", f"submission_already_{d['status']}")

            if decision == "APPROVED":
                if str(d["evidence_tier"]) != "server_verified_artifact":
                    raise OceanControlError("OCEAN_ARTIFACT_UNVERIFIED", "cannot_approve_unverified_client_artifact")
                if str(d["risk_level"]) == "denied":
                    raise OceanControlError("OCEAN_ARTIFACT_UNVERIFIED", "denied_capability_cannot_be_approved")
                if d.get("artifact_revision") is not None:
                    cur.execute(
                        self._sql(
                            "SELECT registered_by, status FROM ocean_artifact_registry "
                            "WHERE organization_id = ? AND artifact_id = ? AND artifact_revision = ?"
                        ),
                        (principal.organization_id, str(d["artifact_id"]), int(d["artifact_revision"])),
                    )
                    ar = cur.fetchone()
                    if not ar or str(_row_dict(ar).get("status")) != "active":
                        raise OceanControlError("OCEAN_POLICY_STALE", "artifact_revoked_or_missing")
                    assert_not_self_registered_approval(str(_row_dict(ar)["registered_by"]), principal.actor_id)

            # Enforce unique (org, submission, revision, reviewer)
            cur.execute(
                self._sql(
                    "SELECT approval_id FROM ocean_approval_decisions "
                    "WHERE organization_id = ? AND submission_id = ? AND submission_revision = ? AND reviewer_actor_id = ?"
                ),
                (principal.organization_id, submission_id, req.expectedRevision, principal.actor_id),
            )
            if cur.fetchone():
                raise OceanControlError("OCEAN_APPROVAL_CONFLICT", "duplicate_reviewer_decision")

            approval_id = f"eap_{uuid4().hex[:16]}"
            now = _utc_iso()
            dec_payload = {
                "approvalId": approval_id,
                "submissionId": submission_id,
                "submissionRevision": req.expectedRevision,
                "artifactDigest": str(d["artifact_digest"]),
                "policyRevision": int(d["policy_revision"]),
                "reviewerActorId": principal.actor_id,
                "decision": decision,
                "reasonCode": req.reasonCode,
            }
            dec_digest = compute_decision_digest(dec_payload)
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_approval_decisions "
                    "(organization_id, approval_id, submission_id, submission_revision, artifact_digest, "
                    "policy_revision, reviewer_actor_id, decision, reason_code, note, decision_digest, decided_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    principal.organization_id,
                    approval_id,
                    submission_id,
                    req.expectedRevision,
                    str(d["artifact_digest"]),
                    int(d["policy_revision"]),
                    principal.actor_id,
                    decision,
                    req.reasonCode,
                    req.note,
                    dec_digest,
                    now,
                ),
            )
            next_status = "REJECTED" if decision == "REJECTED" else "IN_REVIEW"
            if decision == "APPROVED":
                cur.execute(
                    self._sql(
                        "SELECT reviewer_actor_id FROM ocean_approval_decisions "
                        "WHERE organization_id = ? AND submission_id = ? AND submission_revision = ? AND decision = 'APPROVED'"
                    ),
                    (principal.organization_id, submission_id, req.expectedRevision),
                )
                approvers = [str(_row_dict(r)["reviewer_actor_id"]) for r in cur.fetchall()]
                if len(set(approvers)) >= int(d["required_approvals"]):
                    next_status = "APPROVED"
            cur.execute(
                self._sql(
                    "UPDATE ocean_submissions SET status = ?, updated_at = ? "
                    "WHERE organization_id = ? AND submission_id = ? AND current_revision = ?"
                ),
                (next_status, now, principal.organization_id, submission_id, req.expectedRevision),
            )
            cur.execute(
                self._sql("SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?"),
                (principal.organization_id, submission_id),
            )
            sub_resp = self._serialize_submission_row(cur, _row_dict(cur.fetchone()), policy)
            resp = {
                "approvalId": approval_id,
                "decision": decision,
                "decisionDigest": dec_digest,
                "submission": sub_resp,
                "executionAllowed": False,
            }
            self._store_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind=op_kind,
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
                status_code=200,
                result_ref_id=approval_id,
                response_payload=resp,
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type=f"submission.decision.{decision.lower()}",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=str(d["department_id"]),
                target_type="submission",
                target_id=submission_id,
                revision=req.expectedRevision,
                reason_code=req.reasonCode,
                status=next_status,
                digest=dec_digest,
            )
            return resp

    def withdraw_submission(
        self, principal: OceanControlPrincipal, submission_id: str, req: SubmissionActionRequest
    ) -> dict[str, Any]:
        self._require_server_control_enabled()
        assert_permission(principal, "ocean_release:withdraw")
        req_digest = compute_request_digest({"action": "withdraw", "submissionId": submission_id, **req.model_dump(mode="json")})
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            policy = self._get_active_policy(cur, principal.organization_id, lock=True)
            replay = self._check_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="withdraw_submission",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
            )
            if replay is not None:
                return replay
            cur.execute(
                self._sql(f"SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?{self._for_update()}"),
                (principal.organization_id, submission_id),
            )
            row = cur.fetchone()
            if not row:
                raise OceanControlError("OCEAN_NOT_FOUND", "submission_not_found")
            d = _row_dict(row)
            assert_scope_access(principal, str(d["organization_id"]), str(d["department_id"]))
            if str(d["submitter_actor_id"]) != principal.actor_id:
                raise OceanControlError("OCEAN_SCOPE_DENIED", "only_submitter_can_withdraw")
            if int(d["current_revision"]) != req.expectedRevision:
                raise OceanControlError("OCEAN_APPROVAL_CONFLICT", "submission_revision_mismatch")
            if str(d["status"]) not in {"SUBMITTED", "IN_REVIEW"}:
                raise OceanControlError("OCEAN_APPROVAL_CONFLICT", f"cannot_withdraw_from_{d['status']}")
            now = _utc_iso()
            cur.execute(
                self._sql(
                    "UPDATE ocean_submissions SET status = 'WITHDRAWN', updated_at = ? "
                    "WHERE organization_id = ? AND submission_id = ? AND current_revision = ?"
                ),
                (now, principal.organization_id, submission_id, req.expectedRevision),
            )
            cur.execute(
                self._sql("SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?"),
                (principal.organization_id, submission_id),
            )
            resp = self._serialize_submission_row(cur, _row_dict(cur.fetchone()), policy)
            self._store_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="withdraw_submission",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
                status_code=200,
                result_ref_id=submission_id,
                response_payload=resp,
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="submission.withdrawn",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=str(d["department_id"]),
                target_type="submission",
                target_id=submission_id,
                revision=req.expectedRevision,
                reason_code=req.reasonCode,
                status="WITHDRAWN",
                digest=req_digest,
            )
            return resp

    def revoke_submission(
        self, principal: OceanControlPrincipal, submission_id: str, req: SubmissionActionRequest
    ) -> dict[str, Any]:
        assert_permission(principal, "ocean_release:revoke")
        req_digest = compute_request_digest({"action": "revoke", "submissionId": submission_id, **req.model_dump(mode="json")})
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            policy = self._get_active_policy(cur, principal.organization_id, lock=True)
            replay = self._check_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="revoke_submission",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
            )
            if replay is not None:
                return replay
            cur.execute(
                self._sql(f"SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?{self._for_update()}"),
                (principal.organization_id, submission_id),
            )
            row = cur.fetchone()
            if not row:
                raise OceanControlError("OCEAN_NOT_FOUND", "submission_not_found")
            d = _row_dict(row)
            assert_scope_access(principal, str(d["organization_id"]), str(d["department_id"]))
            if int(d["current_revision"]) != req.expectedRevision:
                raise OceanControlError("OCEAN_APPROVAL_CONFLICT", "submission_revision_mismatch")
            now = _utc_iso()
            cur.execute(
                self._sql(
                    "UPDATE ocean_submissions SET validity_status = 'REVOKED', updated_at = ? "
                    "WHERE organization_id = ? AND submission_id = ?"
                ),
                (now, principal.organization_id, submission_id),
            )
            # Cascade-revoke any unredeemed authorizations tied to this submission
            cur.execute(
                self._sql(
                    "UPDATE ocean_authorizations SET state = 'REVOKED', revoked_at = ?, revoked_by = ? "
                    "WHERE organization_id = ? AND submission_id = ? AND state = 'ISSUED'"
                ),
                (now, principal.actor_id, principal.organization_id, submission_id),
            )
            cur.execute(
                self._sql("SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?"),
                (principal.organization_id, submission_id),
            )
            resp = self._serialize_submission_row(cur, _row_dict(cur.fetchone()), policy)
            self._store_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="revoke_submission",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
                status_code=200,
                result_ref_id=submission_id,
                response_payload=resp,
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="submission.revoked",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=str(d["department_id"]),
                target_type="submission",
                target_id=submission_id,
                revision=req.expectedRevision,
                reason_code=req.reasonCode,
                status="REVOKED",
                digest=req_digest,
            )
            return resp

    # --- Synthetic Authorization Issuance, Revocation & Atomic Online Redemption ---

    def _serialize_auth_row(self, d: dict[str, Any]) -> dict[str, Any]:
        return {
            "schemaVersion": 1,
            "kind": "ocean-execution-authorization",
            "grantId": str(d["grant_id"]),
            "organizationId": str(d["organization_id"]),
            "subjectActorId": str(d["subject_actor_id"]),
            "installationId": str(d["installation_id"]),
            "verifiedBindingId": str(d["verified_binding_id"]),
            "verifiedBindingRevision": int(d["verified_binding_revision"]),
            "submissionId": str(d["submission_id"]),
            "submissionRevision": int(d["submission_revision"]),
            "approvalSetDigest": str(d["approval_set_digest"]),
            "sourceReleaseId": str(d["source_release_id"]),
            "sourceCandidateVersion": int(d["source_candidate_version"]),
            "sourceCandidateRevision": int(d["source_candidate_revision"]),
            "artifactDigest": str(d["artifact_digest"]),
            "policyRevision": int(d["policy_revision"]),
            "policyDigest": str(d["policy_digest"]),
            "gateEpoch": int(d["gate_epoch"]),
            "keyId": str(d["kid"]),
            "purpose": str(d["purpose"]),
            "allowedCapabilities": json.loads(str(d["allowed_capabilities_json"])),
            "maxRedemptions": 1,
            "state": str(d["state"]),
            "executionAllowed": False,
            "issuedAt": str(d["issued_at"]),
            "expiresAt": str(d["expires_at"]),
        }

    def issue_authorization(
        self,
        principal: OceanControlPrincipal,
        submission_id: str,
        req: IssueAuthorizationRequest,
    ) -> dict[str, Any]:
        if req.purpose == PRODUCTION_EXEC_PURPOSE:
            raise OceanControlError("OCEAN_PRODUCTION_EXECUTION_FORBIDDEN", "production_execution_purpose_forbidden")
        if req.purpose != SYNTHETIC_AUTH_PURPOSE:
            raise OceanControlError("OCEAN_INVALID_PAYLOAD", "unsupported_authorization_purpose")
        self._require_server_synthetic_auth_enabled()
        assert_permission(principal, "ocean_authorization:issue")
        active_key = self.key_provider.get_active_key()
        req_digest = compute_request_digest({"action": "issue", "submissionId": submission_id, **req.model_dump(mode="json")})

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            # Consistent lock order: org_state -> policy -> submission -> auth
            org_state = self._get_or_init_org_state(cur, principal.organization_id, lock=True)
            if not int(org_state["control_enabled"]) or not int(org_state["synthetic_auth_enabled"]):
                raise OceanControlError("OCEAN_CONTROL_DISABLED", "org_synthetic_auth_disabled")
            policy = self._get_active_policy(cur, principal.organization_id, lock=True)

            replay = self._check_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="issue_authorization",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
            )
            if replay is not None:
                # NEVER re-emit raw JWS token on idempotent replay!
                replay["tokenAvailable"] = False
                return replay

            cur.execute(
                self._sql(f"SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?{self._for_update()}"),
                (principal.organization_id, submission_id),
            )
            sub_row = cur.fetchone()
            if not sub_row:
                raise OceanControlError("OCEAN_NOT_FOUND", "submission_not_found")
            sd = _row_dict(sub_row)
            assert_scope_access(principal, str(sd["organization_id"]), str(sd["department_id"]))
            assert_not_self_issue(str(sd["submitter_actor_id"]), principal.actor_id)
            if int(sd["current_revision"]) != req.expectedRevision:
                raise OceanControlError("OCEAN_APPROVAL_CONFLICT", "submission_revision_mismatch")
            if str(sd["status"]) != "APPROVED":
                raise OceanControlError("OCEAN_QUORUM_NOT_MET", "submission_not_approved")
            if str(sd["validity_status"]) != "CURRENT" or int(sd["policy_revision"]) != policy.policy_revision:
                raise OceanControlError("OCEAN_POLICY_STALE", "submission_stale_cannot_issue")
            if str(sd["evidence_tier"]) != "server_verified_artifact" or str(sd["risk_level"]) != "low":
                raise OceanControlError("OCEAN_ARTIFACT_UNVERIFIED", "only_low_risk_verified_artifact_allowed")

            # Verify quorum & active artifact
            cur.execute(
                self._sql(
                    "SELECT approval_id, reviewer_actor_id, decision_digest FROM ocean_approval_decisions "
                    "WHERE organization_id = ? AND submission_id = ? AND submission_revision = ? AND decision = 'APPROVED' "
                    "ORDER BY approval_id ASC"
                ),
                (principal.organization_id, submission_id, req.expectedRevision),
            )
            approvals = [_row_dict(r) for r in cur.fetchall()]
            assert_distinct_quorum([str(a["reviewer_actor_id"]) for a in approvals], int(sd["required_approvals"]))
            approval_set_digest = compute_approval_set_digest(
                [{"approvalId": str(a["approval_id"]), "decisionDigest": str(a["decision_digest"])} for a in approvals]
            )

            cur.execute(
                self._sql(
                    "SELECT status, canonical_json FROM ocean_artifact_registry "
                    "WHERE organization_id = ? AND artifact_id = ? AND artifact_revision = ?"
                ),
                (principal.organization_id, str(sd["artifact_id"]), int(sd["artifact_revision"])),
            )
            ar_row = cur.fetchone()
            if not ar_row or str(_row_dict(ar_row).get("status")) != "active":
                raise OceanControlError("OCEAN_POLICY_STALE", "artifact_revoked_or_missing")
            parsed_art = validate_approval_artifact(json.loads(str(_row_dict(ar_row)["canonical_json"])))
            eligible, _r, _b, _n = evaluate_artifact_against_policy(parsed_art, policy)
            if not eligible:
                raise OceanControlError("OCEAN_ARTIFACT_UNVERIFIED", "artifact_not_eligible_under_active_policy")

            # Verify subject membership & active device-actor binding & installation
            subj_mem = self._load_membership(cur, principal.organization_id, req.subjectActorId)
            if not subj_mem:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "subject_membership_inactive")
            cur.execute(
                self._sql("SELECT credential_revoked FROM installations WHERE installation_id = ? AND organization_id = ?"),
                (req.installationId, principal.organization_id),
            )
            inst_row = cur.fetchone()
            if not inst_row or int(_row_dict(inst_row).get("credential_revoked") or 0) != 0:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "installation_not_active")
            cur.execute(
                self._sql(
                    "SELECT binding_id, revision, expires_at FROM ocean_device_actor_bindings "
                    "WHERE organization_id = ? AND actor_id = ? AND installation_id = ? AND status = 'active' "
                    "ORDER BY revision DESC LIMIT 1"
                ),
                (principal.organization_id, req.subjectActorId, req.installationId),
            )
            b_row = cur.fetchone()
            if not b_row:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "subject_device_binding_missing")
            bd = _row_dict(b_row)
            b_exp = _parse_iso(bd.get("expires_at"))
            if b_exp and _utc_now() >= b_exp:
                raise OceanControlError("OCEAN_IDENTITY_UNVERIFIED", "subject_device_binding_expired")

            # Verify signing key is registered & ACTIVE
            cur.execute(
                self._sql("SELECT status, key_revision FROM ocean_signing_keys WHERE organization_id = ? AND kid = ?"),
                (principal.organization_id, active_key.kid),
            )
            k_row = cur.fetchone()
            if not k_row or str(_row_dict(k_row).get("status")) != "ACTIVE":
                raise OceanControlError("OCEAN_AUTH_UNAVAILABLE", "active_signing_key_not_registered")
            key_rev = int(_row_dict(k_row)["key_revision"])

            # Quotas (unredeemed per actor & per org)
            now_ms = _now_ms()
            cur.execute(
                self._sql(
                    "SELECT COUNT(*) AS cnt FROM ocean_authorizations "
                    "WHERE organization_id = ? AND subject_actor_id = ? AND state = 'ISSUED' AND expires_at_ms > ?"
                ),
                (principal.organization_id, req.subjectActorId, now_ms),
            )
            if int(_row_dict(cur.fetchone()).get("cnt") or 0) >= policy.max_unredeemed_per_actor:
                raise OceanControlError("OCEAN_RATE_LIMITED", "max_unredeemed_per_actor_reached")
            cur.execute(
                self._sql(
                    "SELECT COUNT(*) AS cnt FROM ocean_authorizations "
                    "WHERE organization_id = ? AND state = 'ISSUED' AND expires_at_ms > ?"
                ),
                (principal.organization_id, now_ms),
            )
            if int(_row_dict(cur.fetchone()).get("cnt") or 0) >= policy.max_unredeemed_per_org:
                raise OceanControlError("OCEAN_RATE_LIMITED", "max_unredeemed_per_org_reached")

            ttl = max(1, min(req.ttlSeconds, policy.auth_ttl_seconds, HARD_LIMITS.max_auth_ttl_seconds))
            issued_dt = _utc_now()
            expires_dt = issued_dt + timedelta(seconds=ttl)
            issued_ms = int(issued_dt.timestamp() * 1000)
            expires_ms = int(expires_dt.timestamp() * 1000)
            grant_id = f"eau_{uuid4().hex[:16]}"
            nonce = secrets.token_urlsafe(24)
            allowed_caps = sorted(
                {(s.capabilityId, s.capabilityVersion) for s in parsed_art.steps},
                key=lambda x: (x[0], x[1]),
            )
            allowed_caps_json = [{"id": cid, "version": ver} for cid, ver in allowed_caps]
            sess_bind_hash = sha256_hex(
                f"{principal.organization_id}:{req.subjectActorId}:{req.installationId}:{bd['binding_id']}"
            )

            payload: dict[str, Any] = {
                "schemaVersion": 1,
                "kind": "ocean-execution-authorization",
                "iss": ISSUER_ID,
                "aud": AUTH_AUDIENCE,
                "purpose": SYNTHETIC_AUTH_PURPOSE,
                "kid": active_key.kid,
                "jti": grant_id,
                "grantId": grant_id,
                "iat": int(issued_dt.timestamp()),
                "exp": int(expires_dt.timestamp()),
                "organizationId": principal.organization_id,
                "subjectActorId": req.subjectActorId,
                "installationId": req.installationId,
                "verifiedBindingId": str(bd["binding_id"]),
                "verifiedBindingRevision": int(bd["revision"]),
                "sessionBindingHash": sess_bind_hash,
                "submissionId": submission_id,
                "submissionRevision": int(sd["current_revision"]),
                "approvalSetDigest": approval_set_digest,
                "sourceReleaseId": str(sd["source_release_id"]),
                "sourceCandidateVersion": int(sd["source_candidate_version"]),
                "sourceCandidateRevision": int(sd["source_candidate_revision"]),
                "artifactDigest": str(sd["artifact_digest"]),
                "planDigest": str(sd["frozen_plan_digest"]),
                "evidenceDigest": str(sd["evidence_digest"]),
                "policyRevision": policy.policy_revision,
                "policyDigest": policy.policy_digest,
                "gateEpoch": int(org_state["gate_epoch"]),
                "allowedCapabilities": allowed_caps_json,
                "maxRedemptions": 1,
                "riskLevel": "low",
                "nonce": nonce,
                "executionAllowed": False,
            }
            payload_sha = compute_auth_payload_digest(payload)
            jws = sign_es256_jws(active_key.kid, active_key.private_key, payload)
            jws_sha = sha256_hex(jws)

            cur.execute(
                self._sql(
                    "INSERT INTO ocean_authorizations "
                    "(organization_id, grant_id, submission_id, submission_revision, approval_set_digest, "
                    "subject_actor_id, installation_id, verified_binding_id, verified_binding_revision, session_binding_hash, "
                    "source_release_id, source_candidate_version, source_candidate_revision, "
                    "artifact_digest, plan_digest, evidence_digest, policy_revision, policy_digest, gate_epoch, "
                    "kid, key_revision, purpose, allowed_capabilities_json, max_redemptions, risk_level, nonce, "
                    "payload_sha256, jws_sha256, state, issued_by, issued_at, expires_at, issued_at_ms, expires_at_ms) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'low', ?, ?, ?, 'ISSUED', ?, ?, ?, ?, ?)"
                ),
                (
                    principal.organization_id,
                    grant_id,
                    submission_id,
                    int(sd["current_revision"]),
                    approval_set_digest,
                    req.subjectActorId,
                    req.installationId,
                    str(bd["binding_id"]),
                    int(bd["revision"]),
                    sess_bind_hash,
                    str(sd["source_release_id"]),
                    int(sd["source_candidate_version"]),
                    int(sd["source_candidate_revision"]),
                    str(sd["artifact_digest"]),
                    str(sd["frozen_plan_digest"]),
                    str(sd["evidence_digest"]),
                    policy.policy_revision,
                    policy.policy_digest,
                    int(org_state["gate_epoch"]),
                    active_key.kid,
                    key_rev,
                    SYNTHETIC_AUTH_PURPOSE,
                    json.dumps(allowed_caps_json),
                    nonce,
                    payload_sha,
                    jws_sha,
                    principal.actor_id,
                    _utc_iso(issued_dt),
                    _utc_iso(expires_dt),
                    issued_ms,
                    expires_ms,
                ),
            )
            cur.execute(
                self._sql("SELECT * FROM ocean_authorizations WHERE organization_id = ? AND grant_id = ?"),
                (principal.organization_id, grant_id),
            )
            auth_resp = self._serialize_auth_row(_row_dict(cur.fetchone()))
            # Store idempotency WITHOUT raw JWS token!
            self._store_idempotency(
                cur,
                org_id=principal.organization_id,
                actor_id=principal.actor_id,
                op_kind="issue_authorization",
                idempotency_key=req.idempotencyKey,
                request_digest=req_digest,
                status_code=201,
                result_ref_id=grant_id,
                response_payload={"authorization": auth_resp, "tokenAvailable": False},
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="authorization.issued",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=str(sd["department_id"]),
                target_type="authorization",
                target_id=grant_id,
                revision=int(sd["current_revision"]),
                reason_code="SYNTHETIC_GRANT_ISSUED",
                status="ISSUED",
                digest=payload_sha,
            )
            return {"authorization": auth_resp, "token": jws, "tokenAvailable": True}

    def list_authorizations(self, principal: OceanControlPrincipal) -> list[dict[str, Any]]:
        assert_permission(principal, "ocean_authorization:read")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql(
                    "SELECT * FROM ocean_authorizations WHERE organization_id = ? ORDER BY issued_at_ms DESC, grant_id DESC LIMIT 100"
                ),
                (principal.organization_id,),
            )
            return [self._serialize_auth_row(_row_dict(r)) for r in cur.fetchall()]

    def get_authorization(self, principal: OceanControlPrincipal, grant_id: str) -> dict[str, Any]:
        assert_permission(principal, "ocean_authorization:read")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql("SELECT * FROM ocean_authorizations WHERE organization_id = ? AND grant_id = ?"),
                (principal.organization_id, grant_id),
            )
            row = cur.fetchone()
            if not row:
                raise OceanControlError("OCEAN_NOT_FOUND", "authorization_not_found")
            return self._serialize_auth_row(_row_dict(row))

    def revoke_authorization(self, principal: OceanControlPrincipal, grant_id: str) -> dict[str, Any]:
        assert_permission(principal, "ocean_authorization:revoke")
        now = _utc_iso()
        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql(f"SELECT * FROM ocean_authorizations WHERE organization_id = ? AND grant_id = ?{self._for_update()}"),
                (principal.organization_id, grant_id),
            )
            row = cur.fetchone()
            if not row:
                raise OceanControlError("OCEAN_NOT_FOUND", "authorization_not_found")
            d = _row_dict(row)
            prev_state = str(d["state"])
            if prev_state == "ISSUED":
                cur.execute(
                    self._sql(
                        "UPDATE ocean_authorizations SET state = 'REVOKED', revoked_at = ?, revoked_by = ? "
                        "WHERE organization_id = ? AND grant_id = ? AND state = 'ISSUED'"
                    ),
                    (now, principal.actor_id, principal.organization_id, grant_id),
                )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="authorization.revoked",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=None,
                target_type="authorization",
                target_id=grant_id,
                revision=int(d["submission_revision"]),
                reason_code=f"REVOKED_FROM_{prev_state}",
                status="REVOKED" if prev_state == "ISSUED" else prev_state,
                digest=str(d["payload_sha256"]),
            )
            cur.execute(
                self._sql("SELECT * FROM ocean_authorizations WHERE organization_id = ? AND grant_id = ?"),
                (principal.organization_id, grant_id),
            )
            return self._serialize_auth_row(_row_dict(cur.fetchone()))

    def redeem_authorization(self, principal: OceanControlPrincipal, req: RedeemAuthorizationRequest) -> dict[str, Any]:
        if req.purpose == PRODUCTION_EXEC_PURPOSE:
            raise OceanControlError("OCEAN_PRODUCTION_EXECUTION_FORBIDDEN", "production_execution_purpose_forbidden")
        if req.purpose != SYNTHETIC_AUTH_PURPOSE:
            raise OceanControlError("OCEAN_INVALID_PAYLOAD", "unsupported_authorization_purpose")
        self._require_server_synthetic_auth_enabled()

        # Load org public keys and verify ES256 signature BEFORE entering write lock.
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self._sql("SELECT kid, public_key_pem, status FROM ocean_signing_keys WHERE organization_id = ?"),
                (principal.organization_id,),
            )
            pub_keys = {
                str(_row_dict(r)["kid"]): (str(_row_dict(r)["public_key_pem"]), str(_row_dict(r)["status"]))
                for r in cur.fetchall()
            }
        _hdr, payload = verify_es256_jws(req.token, pub_keys)
        if payload.get("purpose") == PRODUCTION_EXEC_PURPOSE:
            raise OceanControlError("OCEAN_PRODUCTION_EXECUTION_FORBIDDEN", "production_execution_purpose_forbidden")
        if (
            payload.get("iss") != ISSUER_ID
            or payload.get("aud") != AUTH_AUDIENCE
            or payload.get("purpose") != SYNTHETIC_AUTH_PURPOSE
        ):
            raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_claims_mismatch")
        if payload.get("executionAllowed") is not False or payload.get("maxRedemptions") != 1:
            raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_execution_flag_invalid")
        grant_id = str(payload.get("grantId") or payload.get("jti") or "")
        if not grant_id or payload.get("jti") != grant_id:
            raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_grant_id_invalid")
        if str(payload.get("organizationId")) != principal.organization_id:
            raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_org_mismatch")
        if str(payload.get("subjectActorId")) != principal.actor_id:
            raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_subject_mismatch")
        if str(payload.get("installationId")) != req.installationId:
            raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_installation_mismatch")
        if principal.installation_id is not None and principal.installation_id != req.installationId:
            raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "client_session_installation_mismatch")

        now_sec = int(_utc_now().timestamp())
        iat = payload.get("iat")
        exp = payload.get("exp")
        if not isinstance(iat, int) or not isinstance(exp, int) or iat > now_sec + 5:
            raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_iat_invalid")
        if now_sec >= exp:
            raise OceanControlError("OCEAN_AUTH_EXPIRED", "authorization_expired")

        jws_sha = sha256_hex(req.token)
        payload_sha = compute_auth_payload_digest(payload)
        req_digest = compute_request_digest(
            {"operationId": req.operationId, "grantId": grant_id, "jwsSha256": jws_sha, "installationId": req.installationId}
        )

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            # Strict lock order: org_state -> policy -> submission -> authorization
            org_state = self._get_or_init_org_state(cur, principal.organization_id, lock=True)
            if not int(org_state["control_enabled"]) or not int(org_state["synthetic_auth_enabled"]):
                raise OceanControlError("OCEAN_CONTROL_DISABLED", "org_synthetic_auth_disabled")
            policy = self._get_active_policy(cur, principal.organization_id, lock=True)

            # Check existing receipt by operationId or grantId (idempotent retry vs conflict vs replay)
            cur.execute(
                self._sql(
                    "SELECT * FROM ocean_authorization_receipts WHERE organization_id = ? AND (grant_id = ? OR operation_id = ?)"
                ),
                (principal.organization_id, grant_id, req.operationId),
            )
            existing_recs = [_row_dict(r) for r in cur.fetchall()]
            for rec in existing_recs:
                if str(rec["operation_id"]) == req.operationId:
                    if str(rec["request_digest"]) == req_digest and str(rec["grant_id"]) == grant_id:
                        return {
                            "schemaVersion": 1,
                            "kind": "ocean-authorization-receipt",
                            "receiptId": str(rec["receipt_id"]),
                            "grantId": str(rec["grant_id"]),
                            "organizationId": str(rec["organization_id"]),
                            "subjectActorId": str(rec["subject_actor_id"]),
                            "installationId": str(rec["installation_id"]),
                            "submissionId": str(rec["submission_id"]),
                            "submissionRevision": int(rec["submission_revision"]),
                            "artifactDigest": str(rec["artifact_digest"]),
                            "purpose": str(rec["purpose"]),
                            "receiptKind": str(rec["receipt_kind"]),
                            "executionOccurred": False,
                            "executorInvocations": 0,
                            "operationId": str(rec["operation_id"]),
                            "receiptDigest": str(rec["receipt_digest"]),
                            "redeemedAt": str(rec["redeemed_at"]),
                            "idempotentReplay": True,
                        }
                    raise OceanControlError("OCEAN_APPROVAL_CONFLICT", "operation_id_payload_mismatch")
                if str(rec["grant_id"]) == grant_id:
                    raise OceanControlError("OCEAN_AUTH_REPLAY", "authorization_already_redeemed")

            cur.execute(
                self._sql(f"SELECT * FROM ocean_submissions WHERE organization_id = ? AND submission_id = ?{self._for_update()}"),
                (principal.organization_id, str(payload.get("submissionId") or "")),
            )
            sub_row = cur.fetchone()
            if not sub_row:
                raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "submission_missing")
            sd = _row_dict(sub_row)
            if (
                str(sd["status"]) != "APPROVED"
                or str(sd["validity_status"]) != "CURRENT"
                or int(sd["current_revision"]) != int(payload.get("submissionRevision") or 0)
            ):
                raise OceanControlError("OCEAN_POLICY_STALE", "submission_no_longer_valid")

            cur.execute(
                self._sql(f"SELECT * FROM ocean_authorizations WHERE organization_id = ? AND grant_id = ?{self._for_update()}"),
                (principal.organization_id, grant_id),
            )
            auth_row = cur.fetchone()
            if not auth_row:
                raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "authorization_record_not_found")
            ad = _row_dict(auth_row)
            if str(ad["jws_sha256"]) != jws_sha or str(ad["payload_sha256"]) != payload_sha:
                raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "jws_digest_mismatch")
            if str(ad["state"]) == "REVOKED":
                raise OceanControlError("OCEAN_AUTH_REVOKED", "authorization_revoked")
            if str(ad["state"]) == "REDEEMED":
                raise OceanControlError("OCEAN_AUTH_REPLAY", "authorization_already_redeemed")
            if _now_ms() >= int(ad["expires_at_ms"]):
                raise OceanControlError("OCEAN_AUTH_EXPIRED", "authorization_expired")
            if int(ad["gate_epoch"]) != int(org_state["gate_epoch"]):
                raise OceanControlError("OCEAN_POLICY_STALE", "gate_epoch_changed")
            if int(ad["policy_revision"]) != policy.policy_revision or str(ad["policy_digest"]) != policy.policy_digest:
                raise OceanControlError("OCEAN_POLICY_STALE", "policy_revision_changed")

            # Live check signing key, artifact, membership & device binding
            cur.execute(
                self._sql("SELECT status FROM ocean_signing_keys WHERE organization_id = ? AND kid = ?"),
                (principal.organization_id, str(ad["kid"])),
            )
            k_row = cur.fetchone()
            if not k_row or str(_row_dict(k_row).get("status")) == "REVOKED":
                raise OceanControlError("OCEAN_AUTH_REVOKED", "signing_key_revoked")
            if sd.get("artifact_revision") is not None:
                cur.execute(
                    self._sql(
                        "SELECT status FROM ocean_artifact_registry "
                        "WHERE organization_id = ? AND artifact_id = ? AND artifact_revision = ?"
                    ),
                    (principal.organization_id, str(sd["artifact_id"]), int(sd["artifact_revision"])),
                )
                ar_row = cur.fetchone()
                if not ar_row or str(_row_dict(ar_row).get("status")) != "active":
                    raise OceanControlError("OCEAN_POLICY_STALE", "artifact_revoked")
            cur.execute(
                self._sql(
                    "SELECT status, revision, expires_at FROM ocean_device_actor_bindings "
                    "WHERE organization_id = ? AND binding_id = ? AND actor_id = ? AND installation_id = ?"
                ),
                (principal.organization_id, str(ad["verified_binding_id"]), principal.actor_id, req.installationId),
            )
            b_row = cur.fetchone()
            if not b_row:
                raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "device_binding_missing")
            bd = _row_dict(b_row)
            b_exp = _parse_iso(bd.get("expires_at"))
            if (
                str(bd["status"]) != "active"
                or int(bd["revision"]) != int(ad["verified_binding_revision"])
                or (b_exp and _utc_now() >= b_exp)
            ):
                raise OceanControlError("OCEAN_AUTH_BINDING_MISMATCH", "device_binding_revoked_or_changed")

            # Atomic single-use state flip (CAS)
            cur.execute(
                self._sql(
                    "UPDATE ocean_authorizations SET state = 'REDEEMED' "
                    "WHERE organization_id = ? AND grant_id = ? AND state = 'ISSUED'"
                ),
                (principal.organization_id, grant_id),
            )
            if cur.rowcount != 1:
                raise OceanControlError("OCEAN_AUTH_REPLAY", "authorization_already_redeemed")

            receipt_id = f"ear_{uuid4().hex[:16]}"
            now_dt = _utc_now()
            now_iso = _utc_iso(now_dt)
            now_ms_val = int(now_dt.timestamp() * 1000)
            receipt_body = {
                "schemaVersion": 1,
                "kind": "ocean-authorization-receipt",
                "receiptId": receipt_id,
                "grantId": grant_id,
                "organizationId": principal.organization_id,
                "subjectActorId": principal.actor_id,
                "installationId": req.installationId,
                "submissionId": str(ad["submission_id"]),
                "submissionRevision": int(ad["submission_revision"]),
                "artifactDigest": str(ad["artifact_digest"]),
                "purpose": SYNTHETIC_AUTH_PURPOSE,
                "receiptKind": "synthetic_authorization_validation",
                "executionOccurred": False,
                "executorInvocations": 0,
                "operationId": req.operationId,
                "redeemedAt": now_iso,
            }
            rec_digest = compute_receipt_digest(receipt_body)
            cur.execute(
                self._sql(
                    "INSERT INTO ocean_authorization_receipts "
                    "(organization_id, receipt_id, grant_id, operation_id, request_digest, "
                    "subject_actor_id, installation_id, submission_id, submission_revision, artifact_digest, "
                    "purpose, receipt_kind, execution_occurred, executor_invocations, receipt_digest, redeemed_at, redeemed_at_ms) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synthetic_authorization_validation', 0, 0, ?, ?, ?)"
                ),
                (
                    principal.organization_id,
                    receipt_id,
                    grant_id,
                    req.operationId,
                    req_digest,
                    principal.actor_id,
                    req.installationId,
                    str(ad["submission_id"]),
                    int(ad["submission_revision"]),
                    str(ad["artifact_digest"]),
                    SYNTHETIC_AUTH_PURPOSE,
                    rec_digest,
                    now_iso,
                    now_ms_val,
                ),
            )
            self._append_audit(
                cur,
                org_id=principal.organization_id,
                event_type="authorization.redeemed_synthetic",
                actor_id=principal.actor_id,
                role=principal.roles[0] if principal.roles else "unknown",
                department_id=str(sd["department_id"]),
                target_type="authorization",
                target_id=grant_id,
                revision=int(ad["submission_revision"]),
                reason_code="SYNTHETIC_VALIDATION_ONLY",
                status="REDEEMED",
                digest=rec_digest,
            )
            return {**receipt_body, "receiptDigest": rec_digest, "idempotentReplay": False}

    def list_audit(
        self,
        principal: OceanControlPrincipal,
        *,
        target_id: str | None = None,
        event_type: str | None = None,
        page: int = 1,
        page_size: int = 50,
    ) -> dict[str, Any]:
        assert_permission(principal, "ocean_audit:read")
        safe_page = max(1, page)
        safe_size = max(1, min(100, page_size))
        clauses = ["organization_id = ?"]
        params: list[Any] = [principal.organization_id]
        if target_id:
            clauses.append("target_id = ?")
            params.append(target_id)
        if event_type:
            clauses.append("event_type = ?")
            params.append(event_type)
        where_sql = " AND ".join(clauses)
        offset = (safe_page - 1) * safe_size
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(self._sql(f"SELECT COUNT(*) AS cnt FROM ocean_control_audit WHERE {where_sql}"), tuple(params))
            total = int(_row_dict(cur.fetchone()).get("cnt") or 0)
            cur.execute(
                self._sql(
                    f"SELECT * FROM ocean_control_audit WHERE {where_sql} ORDER BY event_seq DESC, event_id DESC LIMIT ? OFFSET ?"
                ),
                tuple([*params, safe_size, offset]),
            )
            items = [
                {
                    "eventId": str(d["event_id"]),
                    "eventType": str(d["event_type"]),
                    "organizationId": str(d["organization_id"]),
                    "actorId": str(d["actor_id"]),
                    "targetId": str(d["target_id"]),
                    "revision": int(d["revision"]),
                    "status": str(d["status"]),
                    "reasonCode": str(d["reason_code"]),
                    "digest": str(d["digest"]),
                    "createdAt": str(d["created_at"]),
                }
                for d in (_row_dict(r) for r in cur.fetchall())
            ]
        return {"items": items, "total": total, "page": safe_page, "pageSize": safe_size}

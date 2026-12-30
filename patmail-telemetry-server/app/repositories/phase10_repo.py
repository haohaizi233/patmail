"""Phase 10 repository operations: policies, rollout tracking, temporary diagnostics, and workflow catalog."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

from app.core.database import Database
from app.domain.analytics import utc_now_iso
from app.schemas.telemetry import (
    DiagnosticSessionCreate,
    PolicyDraftCreate,
    WorkflowCatalogReportRequest,
)


def _row_to_dict(row: Any) -> dict[str, Any]:
    return dict(row) if row is not None else {}


def _default_policy_body(policy_id: str = "enterprise-default") -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "policyId": policy_id,
        "revision": 0,
        "etag": '"policy-revision-0"',
        "status": "published",
        "collection": {
            "enabled": True,
            "workflowLifecycle": True,
            "stepLifecycle": True,
            "businessOutcomes": True,
            "errors": True,
            "wal": True,
            "performance": {"enabled": True, "sampleRate": 0.25, "slowThresholdMs": 3000},
            "networkRequests": {
                "enabled": True,
                "sampleRate": 1.0,
                "recordUnscoped": True,
                "slowThresholdMs": 3000,
                "excludeHosts": [],
            },
        },
        "sync": {
            "enabled": True,
            "timezone": "Asia/Shanghai",
            "windowStart": "12:00",
            "windowEnd": "14:00",
            "jitterMinutes": 90,
            "maxBatchEvents": 250,
            "maxBatchBytes": 262_144,
            "compression": "gzip",
            "catchUpMissedWindow": True,
        },
        "retry": {"initialDelayMs": 30_000, "maxDelayMs": 3_600_000, "multiplier": 2.0, "jitterRatio": 0.2},
        "retention": {"acknowledgedDays": 7, "diagnosticDays": 7},
        "workflowOverrides": {},
        "activeDiagnostic": None,
    }


def _normalize_policy_collection(policy: dict[str, Any]) -> dict[str, Any]:
    col = policy.get("collection")
    if not isinstance(col, dict):
        col = {}
        policy["collection"] = col
    default_net = _default_policy_body()["collection"]["networkRequests"]
    raw_net = col.get("networkRequests")
    if not isinstance(raw_net, dict):
        col["networkRequests"] = dict(default_net)
    else:
        for k, v in default_net.items():
            raw_net.setdefault(k, list(v) if isinstance(v, list) else v)
    return policy


def _parse_window_minutes(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


class Phase10Repository:
    def __init__(self, db: Database) -> None:
        self.db = db

    def _audit(
        self,
        cur: Any,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        action: str,
        target_id: str,
        from_rev: int | None = None,
        to_rev: int | None = None,
        detail: dict[str, Any] | None = None,
    ) -> None:
        cur.execute(
            self.db.adapt_sql(
                "INSERT INTO policy_audit_logs (audit_id, organization_id, actor_id, actor_role, action, "
                "target_id, from_revision, to_revision, detail_json, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ),
            (
                f"paud_{uuid4().hex[:12]}",
                organization_id,
                actor_id,
                actor_role,
                action,
                target_id,
                from_rev,
                to_rev,
                json.dumps(detail) if detail else None,
                utc_now_iso(),
            ),
        )

    def create_policy_draft(
        self,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        payload: PolicyDraftCreate,
    ) -> dict[str, Any]:
        if _parse_window_minutes(payload.sync.windowEnd) <= _parse_window_minutes(payload.sync.windowStart):
            raise ValueError("invalid_sync_window_order")
        if payload.retry.maxDelayMs < payload.retry.initialDelayMs:
            raise ValueError("invalid_retry_max_delay")

        now = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT COALESCE(MAX(revision), 0) AS max_rev FROM telemetry_policy_versions "
                    "WHERE organization_id = ? AND policy_id = ?"
                ),
                (organization_id, payload.policyId),
            )
            next_rev = int(_row_to_dict(cur.fetchone()).get("max_rev", 0)) + 1
            etag = f'"policy-revision-{next_rev}"'
            body = {
                "schemaVersion": 1,
                "policyId": payload.policyId,
                "revision": next_rev,
                "etag": etag,
                "status": "draft",
                "collection": payload.collection.model_dump(),
                "sync": payload.sync.model_dump(),
                "retry": payload.retry.model_dump(),
                "retention": payload.retention.model_dump(),
                **({"remoteSync": payload.remoteSync.model_dump()} if payload.remoteSync is not None else {}),
                "workflowOverrides": {k: v.model_dump(exclude_none=True) for k, v in payload.workflowOverrides.items()},
                "activeDiagnostic": None,
            }
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO telemetry_policies (organization_id, policy_id, scope_type, scope_target, active_revision, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, 0, ?, ?) "
                    "ON CONFLICT (organization_id, policy_id) DO UPDATE SET updated_at = excluded.updated_at"
                ),
                (organization_id, payload.policyId, payload.scopeType, payload.scopeTarget, now, now),
            )
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO telemetry_policy_versions (organization_id, policy_id, revision, status, etag, policy_json, created_by, created_at, notes) "
                    "VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?)"
                ),
                (organization_id, payload.policyId, next_rev, etag, json.dumps(body), actor_id, now, payload.notes),
            )
            self._audit(cur, organization_id, actor_id, actor_role, "policy.draft", payload.policyId, None, next_rev)
            return body

    def publish_policy(
        self,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        policy_id: str,
        revision: int,
    ) -> dict[str, Any] | None:
        now = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM telemetry_policy_versions WHERE organization_id = ? AND policy_id = ? AND revision = ?"
                ),
                (organization_id, policy_id, revision),
            )
            row = cur.fetchone()
            if not row:
                return None
            rec = _row_to_dict(row)
            cur.execute(
                self.db.adapt_sql("SELECT active_revision FROM telemetry_policies WHERE organization_id = ? AND policy_id = ?"),
                (organization_id, policy_id),
            )
            prev_row = cur.fetchone()
            prev_rev = int(_row_to_dict(prev_row).get("active_revision", 0)) if prev_row else 0

            # Supersede previous published versions
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE telemetry_policy_versions SET status = 'superseded' "
                    "WHERE organization_id = ? AND policy_id = ? AND status = 'published'"
                ),
                (organization_id, policy_id),
            )
            body: dict[str, Any] = json.loads(str(rec["policy_json"]))
            body["status"] = "published"
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE telemetry_policy_versions SET status = 'published', published_at = ?, policy_json = ? "
                    "WHERE organization_id = ? AND policy_id = ? AND revision = ?"
                ),
                (now, json.dumps(body), organization_id, policy_id, revision),
            )
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE telemetry_policies SET active_revision = ?, updated_at = ? WHERE organization_id = ? AND policy_id = ?"
                ),
                (revision, now, organization_id, policy_id),
            )
            self._audit(cur, organization_id, actor_id, actor_role, "policy.publish", policy_id, prev_rev, revision)
            return body

    def rollback_policy(
        self,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        policy_id: str,
        target_revision: int,
        notes: str | None = None,
    ) -> dict[str, Any] | None:
        """Rollback creates a NEW monotonically increasing revision to prevent stale replay."""
        now = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT policy_json FROM telemetry_policy_versions WHERE organization_id = ? AND policy_id = ? AND revision = ?"
                ),
                (organization_id, policy_id, target_revision),
            )
            target_row = cur.fetchone()
            if not target_row:
                return None
            cur.execute(
                self.db.adapt_sql(
                    "SELECT COALESCE(MAX(revision), 0) AS max_rev FROM telemetry_policy_versions "
                    "WHERE organization_id = ? AND policy_id = ?"
                ),
                (organization_id, policy_id),
            )
            new_rev = int(_row_to_dict(cur.fetchone()).get("max_rev", 0)) + 1
            cur.execute(
                self.db.adapt_sql("SELECT active_revision FROM telemetry_policies WHERE organization_id = ? AND policy_id = ?"),
                (organization_id, policy_id),
            )
            prev_rev = int(_row_to_dict(cur.fetchone()).get("active_revision", 0))

            body: dict[str, Any] = json.loads(str(_row_to_dict(target_row)["policy_json"]))
            body["revision"] = new_rev
            body["etag"] = f'"policy-revision-{new_rev}"'
            body["status"] = "published"
            body["activeDiagnostic"] = None

            cur.execute(
                self.db.adapt_sql(
                    "UPDATE telemetry_policy_versions SET status = 'superseded' "
                    "WHERE organization_id = ? AND policy_id = ? AND status = 'published'"
                ),
                (organization_id, policy_id),
            )
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO telemetry_policy_versions (organization_id, policy_id, revision, status, etag, policy_json, created_by, created_at, published_at, notes) "
                    "VALUES (?, ?, ?, 'published', ?, ?, ?, ?, ?, ?)"
                ),
                (
                    organization_id,
                    policy_id,
                    new_rev,
                    body["etag"],
                    json.dumps(body),
                    actor_id,
                    now,
                    now,
                    notes or f"Rollback to revision {target_revision}",
                ),
            )
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE telemetry_policies SET active_revision = ?, updated_at = ? WHERE organization_id = ? AND policy_id = ?"
                ),
                (new_rev, now, organization_id, policy_id),
            )
            self._audit(
                cur,
                organization_id,
                actor_id,
                actor_role,
                "policy.rollback",
                policy_id,
                prev_rev,
                new_rev,
                {"targetRevision": target_revision},
            )
            return body

    def _current_published_revision(
        self,
        cur: Any,
        organization_id: str,
        policy_id: str = "enterprise-default",
    ) -> int:
        cur.execute(
            self.db.adapt_sql(
                "SELECT revision FROM telemetry_policy_versions "
                "WHERE organization_id = ? AND policy_id = ? AND status = 'published' "
                "ORDER BY revision DESC LIMIT 1"
            ),
            (organization_id, policy_id),
        )
        row = cur.fetchone()
        return int(_row_to_dict(row).get("revision", 0)) if row else 0

    def list_policies(self, organization_id: str) -> dict[str, Any]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM telemetry_policies WHERE organization_id = ? ORDER BY updated_at DESC"),
                (organization_id,),
            )
            policies = [_row_to_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT policy_id, revision, status, etag, policy_json, created_by, created_at, published_at, notes "
                    "FROM telemetry_policy_versions WHERE organization_id = ? ORDER BY revision DESC LIMIT 100"
                ),
                (organization_id,),
            )
            versions = []
            for r in cur.fetchall():
                d = _row_to_dict(r)
                d["policy"] = _normalize_policy_collection(json.loads(str(d.pop("policy_json"))))
                versions.append(d)
        return {"policies": policies, "versions": versions}

    def get_effective_policy_for_installation(self, organization_id: str, installation_id: str) -> dict[str, Any]:
        now_dt = datetime.now(UTC)
        now_iso = now_dt.isoformat().replace("+00:00", "Z")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT policy_json, revision, etag FROM telemetry_policy_versions "
                    "WHERE organization_id = ? AND policy_id = 'enterprise-default' AND status = 'published' "
                    "ORDER BY revision DESC LIMIT 1"
                ),
                (organization_id,),
            )
            row = cur.fetchone()
            if row:
                rec = _row_to_dict(row)
                policy: dict[str, Any] = _normalize_policy_collection(json.loads(str(rec["policy_json"])))
                target_rev = int(rec["revision"])
            else:
                policy = _default_policy_body()
                target_rev = 0

            # Attach active non-expired temporary diagnostic session if one exists
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM diagnostic_sessions WHERE organization_id = ? AND installation_id = ? "
                    "AND status = 'active' AND expires_at > ? ORDER BY created_at DESC LIMIT 1"
                ),
                (organization_id, installation_id, now_iso),
            )
            diag_row = cur.fetchone()
            if diag_row:
                d = _row_to_dict(diag_row)
                cfg = json.loads(str(d["config_json"]))
                policy["activeDiagnostic"] = {
                    "sessionId": str(d["session_id"]),
                    "workflowId": str(d["workflow_id"]),
                    "expiresAt": str(d["expires_at"]),
                    **cfg,
                }
                # Include diagnostic session id in ETag so client refreshes immediately
                policy["etag"] = f'"policy-revision-{target_rev}-diag-{d["session_id"]}"'
            else:
                policy["activeDiagnostic"] = None
                policy["etag"] = f'"policy-revision-{target_rev}"'

            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO installation_policy_states (organization_id, installation_id, applied_revision, target_revision, state, last_checked_at) "
                    "VALUES (?, ?, 0, ?, 'pending', ?) "
                    "ON CONFLICT (organization_id, installation_id) DO UPDATE SET "
                    "target_revision = excluded.target_revision, "
                    "state = CASE "
                    "  WHEN installation_policy_states.applied_revision >= excluded.target_revision THEN 'applied' "
                    "  WHEN installation_policy_states.state = 'rejected' AND installation_policy_states.target_revision = excluded.target_revision THEN 'rejected' "
                    "  ELSE 'pending' "
                    "END, "
                    "last_checked_at = excluded.last_checked_at"
                ),
                (organization_id, installation_id, target_rev, now_iso),
            )
            return policy

    def record_policy_ack(
        self,
        organization_id: str,
        installation_id: str,
        applied_revision: int,
        state: str,
        error: str | None = None,
        attempted_revision: int | None = None,
    ) -> None:
        now = utc_now_iso()
        attempted_rev = attempted_revision if attempted_revision is not None else applied_revision
        for_update = " FOR UPDATE" if self.db.is_postgres else ""
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT credential_revoked FROM installations WHERE organization_id = ? AND installation_id = ?" + for_update
                ),
                (organization_id, installation_id),
            )
            inst_row = cur.fetchone()
            if not inst_row:
                raise PermissionError("installation_not_found")
            if int(_row_to_dict(inst_row).get("credential_revoked", 0)) != 0:
                raise PermissionError("installation_revoked")

            published_rev = self._current_published_revision(cur, organization_id)
            if applied_revision > published_rev:
                raise ValueError(f"unpublished_policy_revision:{applied_revision}>{published_rev}")
            if attempted_rev > published_rev:
                raise ValueError(f"unpublished_policy_revision:{attempted_rev}>{published_rev}")
            if attempted_rev > 0:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT 1 FROM telemetry_policy_versions "
                        "WHERE organization_id = ? AND policy_id = 'enterprise-default' AND revision = ?"
                    ),
                    (organization_id, attempted_rev),
                )
                if not cur.fetchone():
                    raise ValueError(f"unknown_policy_revision:{attempted_rev}")

            cur.execute(
                self.db.adapt_sql(
                    "SELECT applied_revision, target_revision, state, last_applied_at, last_error "
                    "FROM installation_policy_states "
                    "WHERE organization_id = ? AND installation_id = ?" + for_update
                ),
                (organization_id, installation_id),
            )
            existing = cur.fetchone()
            ex = _row_to_dict(existing)
            existing_applied = int(ex.get("applied_revision", 0) or 0)
            existing_target = int(ex.get("target_revision", 0) or 0)
            existing_state = str(ex.get("state", "pending") or "pending")
            existing_last_applied = ex.get("last_applied_at")
            existing_error = ex.get("last_error")

            if state == "applied":
                # Stale ACK must never regress applied_revision (T205-10/T205-18).
                new_applied = max(existing_applied, applied_revision)
                last_applied_at = (
                    now if (applied_revision >= existing_applied or existing_last_applied is None) else existing_last_applied
                )
                if attempted_rev < published_rev:
                    # R205: Stale applied ACK must NOT clear a rejection or alter current target state.
                    if existing_target == published_rev and existing_state == "rejected":
                        effective_state = "rejected"
                        effective_error = existing_error
                    elif new_applied >= published_rev and last_applied_at is not None:
                        effective_state = "applied"
                        effective_error = None
                    else:
                        effective_state = "pending"
                        effective_error = existing_error if existing_target == published_rev else None
                else:
                    effective_state = "applied" if new_applied >= published_rev else "pending"
                    effective_error = None
            else:
                # Rejected ACK preserves the last known good applied_revision (T205-08/T205-09).
                new_applied = existing_applied
                last_applied_at = existing_last_applied
                if attempted_rev < published_rev:
                    # R205: Stale rejected ACK must NOT overwrite current target revision state or error.
                    if existing_target == published_rev and existing_state in ("applied", "rejected"):
                        effective_state = existing_state
                        effective_error = existing_error
                    elif existing_applied >= published_rev and existing_last_applied is not None:
                        effective_state = "applied"
                        effective_error = None
                    else:
                        effective_state = "pending"
                        effective_error = existing_error if existing_target == published_rev else None
                else:
                    effective_state = "rejected"
                    effective_error = error

            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO installation_policy_states "
                    "(organization_id, installation_id, applied_revision, target_revision, state, last_checked_at, last_applied_at, last_error) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT (organization_id, installation_id) DO UPDATE SET "
                    "applied_revision = CASE "
                    "  WHEN excluded.applied_revision > installation_policy_states.applied_revision THEN excluded.applied_revision "
                    "  ELSE installation_policy_states.applied_revision "
                    "END, "
                    "target_revision = excluded.target_revision, "
                    "state = excluded.state, "
                    "last_applied_at = excluded.last_applied_at, "
                    "last_error = excluded.last_error, "
                    "last_checked_at = excluded.last_checked_at"
                ),
                (
                    organization_id,
                    installation_id,
                    new_applied,
                    published_rev,
                    effective_state,
                    now,
                    last_applied_at,
                    effective_error,
                ),
            )

    def list_policy_rollout(self, organization_id: str) -> list[dict[str, Any]]:
        offline_cutoff = (datetime.now(UTC) - timedelta(hours=24)).isoformat().replace("+00:00", "Z")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            published_rev = self._current_published_revision(cur, organization_id)
            cur.execute(
                self.db.adapt_sql(
                    "SELECT i.installation_id, i.department_id, i.extension_version, i.credential_revoked, i.last_received_at, "
                    "COALESCE(s.applied_revision, 0) AS applied_revision, "
                    "COALESCE(s.target_revision, 0) AS stored_target_revision, "
                    "COALESCE(s.state, 'pending') AS stored_state, "
                    "s.last_checked_at, s.last_applied_at, s.last_error "
                    "FROM installations i LEFT JOIN installation_policy_states s "
                    "ON i.organization_id = s.organization_id AND i.installation_id = s.installation_id "
                    "WHERE i.organization_id = ? ORDER BY i.created_at DESC"
                ),
                (organization_id,),
            )
            out: list[dict[str, Any]] = []
            for r in cur.fetchall():
                d = _row_to_dict(r)
                revoked = int(d.pop("credential_revoked", 0) or 0) != 0
                applied_rev = int(d.get("applied_revision", 0) or 0)
                stored_target = int(d.pop("stored_target_revision", 0) or 0)
                stored_state = str(d.pop("stored_state", "pending") or "pending")
                last_checked = d.get("last_checked_at")

                if revoked:
                    policy_state = "revoked"
                    conn_state = "revoked"
                else:
                    last_applied = d.get("last_applied_at")
                    # R205: Never claim Revision 0 is "applied" without an actual ACK timestamp.
                    if applied_rev >= published_rev and (published_rev > 0 or last_applied is not None):
                        policy_state = "applied"
                    elif stored_state == "rejected" and stored_target == published_rev:
                        policy_state = "rejected"
                    else:
                        policy_state = "pending"

                    if not last_checked:
                        conn_state = "unknown"
                    elif str(last_checked) >= offline_cutoff:
                        conn_state = "online"
                    else:
                        conn_state = "offline"

                d["target_revision"] = published_rev
                d["state"] = policy_state
                d["policyApplicationState"] = policy_state
                d["connectivityState"] = conn_state
                out.append(d)
            return out

    def list_policy_audit(self, organization_id: str) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM policy_audit_logs WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100"),
                (organization_id,),
            )
            return [_row_to_dict(r) for r in cur.fetchall()]

    # --- Temporary diagnostics ---

    def create_diagnostic_session(
        self,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        payload: DiagnosticSessionCreate,
    ) -> dict[str, Any]:
        now_dt = datetime.now(UTC)
        now_iso = now_dt.isoformat().replace("+00:00", "Z")
        expires_at = (now_dt + timedelta(minutes=payload.durationMinutes)).isoformat().replace("+00:00", "Z")
        session_id = f"diag_{uuid4().hex[:12]}"
        cfg = {
            "stepTiming": payload.stepTiming,
            "failureCategory": payload.failureCategory,
            "httpStatus": payload.httpStatus,
            "walState": payload.walState,
            "retries": payload.retries,
        }
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO diagnostic_sessions (session_id, organization_id, installation_id, workflow_id, status, "
                    "started_at, expires_at, created_by, config_json, created_at) "
                    "VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)"
                ),
                (
                    session_id,
                    organization_id,
                    payload.installationId,
                    payload.workflowId,
                    now_iso,
                    expires_at,
                    actor_id,
                    json.dumps(cfg),
                    now_iso,
                ),
            )
            self._audit(
                cur,
                organization_id,
                actor_id,
                actor_role,
                "diagnostic.create",
                session_id,
                None,
                None,
                {
                    "installationId": payload.installationId,
                    "workflowId": payload.workflowId,
                    "durationMinutes": payload.durationMinutes,
                },
            )
        return {
            "sessionId": session_id,
            "installationId": payload.installationId,
            "workflowId": payload.workflowId,
            "status": "active",
            "startedAt": now_iso,
            "expiresAt": expires_at,
            "config": cfg,
        }

    def list_diagnostic_sessions(self, organization_id: str) -> list[dict[str, Any]]:
        now_iso = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE diagnostic_sessions SET status = 'expired' WHERE organization_id = ? AND status = 'active' AND expires_at <= ?"
                ),
                (organization_id, now_iso),
            )
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM diagnostic_sessions WHERE organization_id = ? ORDER BY created_at DESC LIMIT 100"
                ),
                (organization_id,),
            )
            items = []
            for r in cur.fetchall():
                d = _row_to_dict(r)
                d["config"] = json.loads(str(d.pop("config_json")))
                items.append(d)
            return items

    def revoke_diagnostic_session(
        self,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        session_id: str,
    ) -> bool:
        now = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE diagnostic_sessions SET status = 'revoked', revoked_by = ?, revoked_at = ? "
                    "WHERE organization_id = ? AND session_id = ? AND status = 'active'"
                ),
                (actor_id, now, organization_id, session_id),
            )
            ok = bool(cur.rowcount)
            if ok:
                self._audit(cur, organization_id, actor_id, actor_role, "diagnostic.revoke", session_id)
            return ok

    # --- Dynamic workflow catalog ---

    def upsert_workflow_catalog(
        self,
        organization_id: str,
        installation_id: str,
        payload: WorkflowCatalogReportRequest,
    ) -> int:
        now = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO workflow_catalog_versions (organization_id, catalog_revision, extension_version, reported_by_installation_id, created_at) "
                    "VALUES (?, ?, ?, ?, ?) ON CONFLICT (organization_id, catalog_revision) DO NOTHING"
                ),
                (organization_id, payload.catalogRevision, payload.extensionVersion, installation_id, now),
            )
            for wf in payload.workflows:
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO workflow_catalog_entries ("
                        "organization_id, workflow_id, measurement_version, display_name, category_id, "
                        "measurement_profile, business_unit, business_unit_label, operation_type, source, status, "
                        "catalog_revision, first_seen_at, last_seen_at"
                        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                        "ON CONFLICT (organization_id, workflow_id, measurement_version) DO UPDATE SET "
                        "display_name = excluded.display_name, "
                        "category_id = excluded.category_id, "
                        "measurement_profile = excluded.measurement_profile, "
                        "business_unit = excluded.business_unit, "
                        "business_unit_label = excluded.business_unit_label, "
                        "operation_type = excluded.operation_type, "
                        "status = excluded.status, "
                        "catalog_revision = excluded.catalog_revision, "
                        "last_seen_at = excluded.last_seen_at"
                    ),
                    (
                        organization_id,
                        wf.workflowId,
                        wf.measurementVersion,
                        wf.displayName,
                        wf.categoryId,
                        wf.measurementProfile,
                        wf.businessUnit,
                        wf.businessUnitLabel,
                        wf.operationType,
                        wf.source,
                        wf.status,
                        payload.catalogRevision,
                        now,
                        now,
                    ),
                )
        return len(payload.workflows)

    def list_workflow_catalog(
        self,
        organization_id: str,
        *,
        include_all_versions: bool = False,
    ) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM workflow_catalog_entries WHERE organization_id = ? "
                    "ORDER BY workflow_id ASC, measurement_version DESC, last_seen_at DESC"
                ),
                (organization_id,),
            )
            rows = [_row_to_dict(r) for r in cur.fetchall()]
        if include_all_versions:
            return rows
        deduped: list[dict[str, Any]] = []
        seen: set[str] = set()
        for row in rows:
            wf_id = str(row.get("workflow_id") or "")
            if not wf_id or wf_id in seen:
                continue
            seen.add(wf_id)
            deduped.append(row)
        return deduped

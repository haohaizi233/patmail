"""Phase 12.5 Identity Mapping, Department History & Governance Repository (Dual-Backend)."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import UTC, datetime
from typing import Any

from app.core.database import Database
from app.domain.timestamps import parse_rfc3339_utc


class IdentityError(Exception):
    def __init__(self, status_code: int, error_code: str, message: str, extra: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.error_code = error_code
        self.message = message
        self.extra = extra or {}


DEFAULT_IDENTITY_SOURCES: dict[str, list[str]] = {
    "large": ["large", "large_ip", "large_domain"],
    "sme": ["sme", "sme_ip", "sme_domain"],
    "pcl": ["pcl"],
}


def _now_utc() -> tuple[str, int]:
    dt = datetime.now(UTC)
    iso = dt.isoformat().replace("+00:00", "Z")
    return iso, int(dt.timestamp() * 1_000_000)


def _row_dict(row: Any) -> dict[str, Any]:
    if row is None:
        return {}
    if isinstance(row, dict):
        return dict(row)
    if hasattr(row, "keys"):
        return {str(k): row[k] for k in row.keys()}  # noqa: SIM118
    return {}


def _digest(payload: Any) -> str:
    canonical = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _parse_ts(raw: str | None, fallback_iso: str, fallback_us: int) -> tuple[str, int]:
    if not raw:
        return fallback_iso, fallback_us
    try:
        _dt, iso, us = parse_rfc3339_utc(raw)
        return iso, us
    except Exception:
        return fallback_iso, fallback_us


def _make_alias(source_system_id: str, account_id: str, provided: str | None = None) -> str:
    if provided and provided.strip():
        return provided.strip()[:80]
    short = account_id.replace("acct_", "")[:8].upper()
    return f"{source_system_id.upper()}-{short}"


class IdentityRepository:
    def __init__(self, db: Database) -> None:
        self.db = db

    def ensure_default_sources_in_tx(self, cur: Any, org_id: str, now_iso: str) -> None:
        for src_id, aliases in DEFAULT_IDENTITY_SOURCES.items():
            if self.db.is_postgres:
                cur.execute(
                    "INSERT INTO identity_sources "
                    "(organization_id, source_system_id, allowed_aliases_json, version, enabled, created_at, updated_at) "
                    "VALUES (%s, %s, %s, 1, 1, %s, %s) "
                    "ON CONFLICT (organization_id, source_system_id) DO NOTHING",
                    (org_id, src_id, json.dumps(aliases), now_iso, now_iso),
                )
            else:
                cur.execute(
                    "INSERT OR IGNORE INTO identity_sources "
                    "(organization_id, source_system_id, allowed_aliases_json, version, enabled, created_at, updated_at) "
                    "VALUES (?, ?, ?, 1, 1, ?, ?)",
                    (org_id, src_id, json.dumps(aliases), now_iso, now_iso),
                )

    def resolve_source_system_in_tx(self, cur: Any, org_id: str, raw_source: str) -> str | None:
        norm = raw_source.strip().lower()
        if not norm or norm == "unknown":
            return None
        cur.execute(
            self.db.adapt_sql(
                "SELECT source_system_id, allowed_aliases_json, enabled FROM identity_sources WHERE organization_id = ?"
            ),
            (org_id,),
        )
        for row in cur.fetchall():
            d = _row_dict(row)
            if not int(d.get("enabled") or 0):
                continue
            sid = str(d["source_system_id"]).lower()
            if norm == sid:
                return str(d["source_system_id"])
            try:
                aliases = [str(a).strip().lower() for a in json.loads(str(d.get("allowed_aliases_json") or "[]"))]
            except Exception:
                aliases = []
            if norm in aliases:
                return str(d["source_system_id"])
        return None

    def _upsert_account_in_tx(
        self,
        cur: Any,
        *,
        org_id: str,
        source_system_id: str,
        source_subject_key: str,
        key_version: int,
        observed_iso: str,
        observed_us: int,
        now_iso: str,
        display_alias: str | None = None,
    ) -> str:
        cur.execute(
            self.db.adapt_sql(
                "SELECT account_id, first_observed_at_us, last_observed_at_us, display_alias "
                "FROM telemetry_accounts "
                "WHERE organization_id = ? AND source_system_id = ? AND source_subject_key = ? AND key_version = ?"
            ),
            (org_id, source_system_id, source_subject_key, key_version),
        )
        existing = _row_dict(cur.fetchone())
        if existing:
            acct_id = str(existing["account_id"])
            new_first_us = min(int(existing["first_observed_at_us"]), observed_us)
            new_last_us = max(int(existing["last_observed_at_us"]), observed_us)
            updates = ["updated_at = ?"]
            params: list[Any] = [now_iso]
            if new_first_us < int(existing["first_observed_at_us"]):
                updates.extend(["first_observed_at = ?", "first_observed_at_us = ?"])
                params.extend([observed_iso, observed_us])
            if new_last_us > int(existing["last_observed_at_us"]):
                updates.extend(["last_observed_at = ?", "last_observed_at_us = ?"])
                params.extend([observed_iso, observed_us])
            if display_alias and display_alias.strip():
                updates.append("display_alias = ?")
                params.append(display_alias.strip()[:80])
            params.append(acct_id)
            cur.execute(
                self.db.adapt_sql(f"UPDATE telemetry_accounts SET {', '.join(updates)} WHERE account_id = ?"),
                tuple(params),
            )
            return acct_id

        acct_id = f"acct_{uuid.uuid4().hex[:16]}"
        alias = _make_alias(source_system_id, acct_id, display_alias)
        if self.db.is_postgres:
            cur.execute(
                "INSERT INTO telemetry_accounts "
                "(account_id, organization_id, source_system_id, source_subject_key, key_version, display_alias, "
                "status, first_observed_at, first_observed_at_us, last_observed_at, last_observed_at_us, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s, 'active', %s, %s, %s, %s, %s, %s) "
                "ON CONFLICT (organization_id, source_system_id, source_subject_key, key_version) "
                "DO UPDATE SET "
                "first_observed_at = CASE WHEN EXCLUDED.first_observed_at_us < telemetry_accounts.first_observed_at_us THEN EXCLUDED.first_observed_at ELSE telemetry_accounts.first_observed_at END, "
                "first_observed_at_us = LEAST(telemetry_accounts.first_observed_at_us, EXCLUDED.first_observed_at_us), "
                "last_observed_at = CASE WHEN EXCLUDED.last_observed_at_us > telemetry_accounts.last_observed_at_us THEN EXCLUDED.last_observed_at ELSE telemetry_accounts.last_observed_at END, "
                "last_observed_at_us = GREATEST(telemetry_accounts.last_observed_at_us, EXCLUDED.last_observed_at_us), "
                "updated_at = EXCLUDED.updated_at "
                "RETURNING account_id",
                (
                    acct_id,
                    org_id,
                    source_system_id,
                    source_subject_key,
                    key_version,
                    alias,
                    observed_iso,
                    observed_us,
                    observed_iso,
                    observed_us,
                    now_iso,
                    now_iso,
                ),
            )
            return str(_row_dict(cur.fetchone())["account_id"])

        cur.execute(
            "INSERT OR IGNORE INTO telemetry_accounts "
            "(account_id, organization_id, source_system_id, source_subject_key, key_version, display_alias, "
            "status, first_observed_at, first_observed_at_us, last_observed_at, last_observed_at_us, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)",
            (
                acct_id,
                org_id,
                source_system_id,
                source_subject_key,
                key_version,
                alias,
                observed_iso,
                observed_us,
                observed_iso,
                observed_us,
                now_iso,
                now_iso,
            ),
        )
        cur.execute(
            "SELECT account_id FROM telemetry_accounts "
            "WHERE organization_id = ? AND source_system_id = ? AND source_subject_key = ? AND key_version = ?",
            (org_id, source_system_id, source_subject_key, key_version),
        )
        return str(_row_dict(cur.fetchone())["account_id"])

    def _resolve_department_key_in_tx(
        self,
        cur: Any,
        org_id: str,
        source_system_id: str,
        dept_obs: dict[str, Any],
    ) -> tuple[str | None, str]:
        method = str(dept_obs.get("method") or "unassigned")
        ext_key = (dept_obs.get("sourceDepartmentKey") or "").strip() or None
        if method == "ambiguous":
            return None, "ambiguous"
        if not ext_key:
            return None, "unassigned"
        if method == "full_path_candidate":
            cur.execute(
                self.db.adapt_sql(
                    "SELECT department_id FROM external_department_mappings "
                    "WHERE organization_id = ? AND source_system_id = ? AND external_dept_key = ? AND status = 'active'"
                ),
                (org_id, source_system_id, ext_key),
            )
            rows = cur.fetchall()
            if len(rows) == 1:
                return str(_row_dict(rows[0])["department_id"]), "pending_review"
            return None, "ambiguous"
        cur.execute(
            self.db.adapt_sql(
                "SELECT department_id FROM external_department_mappings "
                "WHERE organization_id = ? AND source_system_id = ? AND external_dept_key = ? AND status = 'active'"
            ),
            (org_id, source_system_id, ext_key),
        )
        row = _row_dict(cur.fetchone())
        if row and row.get("department_id"):
            return str(row["department_id"]), "resolved"
        # Check direct internal department match within org
        cur.execute(
            self.db.adapt_sql("SELECT department_id FROM departments WHERE organization_id = ? AND department_id = ?"),
            (org_id, ext_key),
        )
        drow = _row_dict(cur.fetchone())
        if drow and drow.get("department_id"):
            return str(drow["department_id"]), "resolved"
        return None, "unassigned"

    def _record_department_history_in_tx(
        self,
        cur: Any,
        *,
        org_id: str,
        account_id: str,
        department_id: str | None,
        observed_iso: str,
        observed_us: int,
        now_iso: str,
        now_us: int,
        source: str,
        confidence: str,
    ) -> None:
        if not department_id:
            return
        cur.execute(
            self.db.adapt_sql(
                "SELECT history_id, department_id, valid_from_us, valid_to_us, observed_at_us, status "
                "FROM account_department_history "
                "WHERE organization_id = ? AND account_id = ? AND status IN ('active', 'conflict') "
                "ORDER BY valid_from_us ASC"
            ),
            (org_id, account_id),
        )
        rows = [_row_dict(r) for r in cur.fetchall()]

        # Same-timestamp conflict detection (T13)
        for r in rows:
            if int(r["valid_from_us"]) == observed_us:
                if str(r.get("department_id") or "") == department_id:
                    return  # idempotent heartbeat (T14)
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE account_department_history SET status = 'conflict', reason_code = 'SAME_TIME_CONFLICT' "
                        "WHERE history_id = ?"
                    ),
                    (str(r["history_id"]),),
                )
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO account_department_history "
                        "(history_id, organization_id, account_id, department_id, valid_from, valid_from_us, "
                        "valid_to, valid_to_us, observed_at, observed_at_us, received_at, received_at_us, "
                        "source, confidence, evidence_version, revision, reason_code, status, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 1, 1, 'SAME_TIME_CONFLICT', 'conflict', ?)"
                    ),
                    (
                        f"adh_{uuid.uuid4().hex[:16]}",
                        org_id,
                        account_id,
                        department_id,
                        observed_iso,
                        observed_us,
                        observed_iso,
                        observed_us,
                        now_iso,
                        now_us,
                        source,
                        confidence,
                        now_iso,
                    ),
                )
                return

        active_rows = [r for r in rows if r["status"] == "active"]
        if active_rows:
            latest = active_rows[-1]
            latest_from = int(latest["valid_from_us"])
            if observed_us > latest_from:
                if str(latest.get("department_id") or "") == department_id:
                    return  # repeated heartbeat for same current dept -> no duplicate row (T14)
                cur.execute(
                    self.db.adapt_sql("UPDATE account_department_history SET valid_to = ?, valid_to_us = ? WHERE history_id = ?"),
                    (observed_iso, observed_us, str(latest["history_id"])),
                )
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO account_department_history "
                        "(history_id, organization_id, account_id, department_id, valid_from, valid_from_us, "
                        "valid_to, valid_to_us, observed_at, observed_at_us, received_at, received_at_us, "
                        "source, confidence, evidence_version, revision, reason_code, status, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 1, 1, 'OBSERVED_CHANGE', 'active', ?)"
                    ),
                    (
                        f"adh_{uuid.uuid4().hex[:16]}",
                        org_id,
                        account_id,
                        department_id,
                        observed_iso,
                        observed_us,
                        observed_iso,
                        observed_us,
                        now_iso,
                        now_us,
                        source,
                        confidence,
                        now_iso,
                    ),
                )
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE telemetry_accounts SET current_business_department_id = ?, updated_at = ? WHERE account_id = ?"
                    ),
                    (department_id, now_iso, account_id),
                )
                return

            # Late older observation: insert bounded segment, NEVER regress current_business_department_id (T13)
            next_row = next((r for r in active_rows if int(r["valid_from_us"]) > observed_us), None)
            prev_row = None
            for r in active_rows:
                if int(r["valid_from_us"]) < observed_us:
                    prev_row = r
            if prev_row and str(prev_row.get("department_id") or "") == department_id:
                return
            valid_to_iso = None
            valid_to_us = None
            if next_row is not None:
                valid_to_us = int(next_row["valid_from_us"])
                valid_to_iso = datetime.fromtimestamp(valid_to_us / 1_000_000, tz=UTC).isoformat().replace("+00:00", "Z")
            if prev_row is not None and (prev_row.get("valid_to_us") is None or int(prev_row["valid_to_us"]) > observed_us):
                cur.execute(
                    self.db.adapt_sql("UPDATE account_department_history SET valid_to = ?, valid_to_us = ? WHERE history_id = ?"),
                    (observed_iso, observed_us, str(prev_row["history_id"])),
                )
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO account_department_history "
                    "(history_id, organization_id, account_id, department_id, valid_from, valid_from_us, "
                    "valid_to, valid_to_us, observed_at, observed_at_us, received_at, received_at_us, "
                    "source, confidence, evidence_version, revision, reason_code, status, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'LATE_OBSERVATION', 'active', ?)"
                ),
                (
                    f"adh_{uuid.uuid4().hex[:16]}",
                    org_id,
                    account_id,
                    department_id,
                    observed_iso,
                    observed_us,
                    valid_to_iso,
                    valid_to_us,
                    observed_iso,
                    observed_us,
                    now_iso,
                    now_us,
                    source,
                    confidence,
                    now_iso,
                ),
            )
            return

        # First ever history segment
        cur.execute(
            self.db.adapt_sql(
                "INSERT INTO account_department_history "
                "(history_id, organization_id, account_id, department_id, valid_from, valid_from_us, "
                "valid_to, valid_to_us, observed_at, observed_at_us, received_at, received_at_us, "
                "source, confidence, evidence_version, revision, reason_code, status, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 1, 1, 'INITIAL_OBSERVATION', 'active', ?)"
            ),
            (
                f"adh_{uuid.uuid4().hex[:16]}",
                org_id,
                account_id,
                department_id,
                observed_iso,
                observed_us,
                observed_iso,
                observed_us,
                now_iso,
                now_us,
                source,
                confidence,
                now_iso,
            ),
        )
        cur.execute(
            self.db.adapt_sql(
                "UPDATE telemetry_accounts SET current_business_department_id = ?, updated_at = ? WHERE account_id = ?"
            ),
            (department_id, now_iso, account_id),
        )

    def _resolve_pending_events_in_tx(
        self,
        cur: Any,
        *,
        org_id: str,
        inst_id: str,
        source_system_id: str,
        subject_ref: str,
        binding_version: int,
        account_id: str,
        dept_obs_ref: str | None,
        dept_id: str | None,
        dept_state: str,
        now_iso: str,
    ) -> int:
        cur.execute(
            self.db.adapt_sql(
                "SELECT event_id, department_observation_ref FROM event_attributions "
                "WHERE organization_id = ? AND installation_id = ? AND subject_ref = ? "
                "AND (source_system_id = ? OR source_system_id IS NULL) "
                "AND account_state IN ('pending_mapping', 'confirmed_local')"
            ),
            (org_id, inst_id, subject_ref, source_system_id),
        )
        pending_rows = [_row_dict(r) for r in cur.fetchall()]
        if not pending_rows:
            return 0

        event_ids = [str(r["event_id"]) for r in pending_rows]
        resolved_count = 0
        for row in pending_rows:
            ev_id = str(row["event_id"])
            ev_dept_ref = row.get("department_observation_ref")
            ev_dept_id = dept_id if (not ev_dept_ref or ev_dept_ref == dept_obs_ref) else None
            ev_dept_state = dept_state if (not ev_dept_ref or ev_dept_ref == dept_obs_ref) else "unassigned"
            if ev_dept_ref and ev_dept_ref != dept_obs_ref:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT resolved_department_id, resolution_state FROM department_observations "
                        "WHERE organization_id = ? AND installation_id = ? AND observation_ref = ?"
                    ),
                    (org_id, inst_id, str(ev_dept_ref)),
                )
                drow = _row_dict(cur.fetchone())
                if drow:
                    ev_dept_id = drow.get("resolved_department_id")
                    ev_dept_state = str(drow.get("resolution_state") or "unassigned")
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE event_attributions SET "
                    "account_id = ?, business_department_id = COALESCE(?, business_department_id), "
                    "account_state = 'resolved', department_state = ?, binding_version = ?, "
                    "revision_source = 'deferred_mapping', updated_at = ? "
                    "WHERE organization_id = ? AND event_id = ?"
                ),
                (account_id, ev_dept_id, ev_dept_state, binding_version, now_iso, org_id, ev_id),
            )
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE business_outcome_facts SET "
                    "account_id = ?, business_department_id = COALESCE(?, business_department_id) "
                    "WHERE organization_id = ? AND event_id = ?"
                ),
                (account_id, ev_dept_id, org_id, ev_id),
            )
            resolved_count += 1

        # Update affected workflow_runs_v2 rows without overwriting conflict state
        placeholders = ", ".join(["?"] * len(event_ids))
        cur.execute(
            self.db.adapt_sql(
                f"SELECT DISTINCT run_id FROM telemetry_events WHERE organization_id = ? AND installation_id = ? AND event_id IN ({placeholders}) AND run_id IS NOT NULL"
            ),
            tuple([org_id, inst_id, *event_ids]),
        )
        run_ids = [str(_row_dict(r)["run_id"]) for r in cur.fetchall() if _row_dict(r).get("run_id")]
        for rid in run_ids:
            cur.execute(
                self.db.adapt_sql(
                    "SELECT account_id, account_state, business_department_id FROM workflow_runs_v2 "
                    "WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                ),
                (org_id, inst_id, rid),
            )
            rr = _row_dict(cur.fetchone())
            if not rr:
                continue
            cur_state = str(rr.get("account_state") or "")
            cur_acct = rr.get("account_id")
            if cur_state == "conflict":
                continue
            if cur_acct and str(cur_acct) != account_id:
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE workflow_runs_v2 SET account_id = NULL, account_state = 'conflict' "
                        "WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                    ),
                    (org_id, inst_id, rid),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE workflow_runs_v2 SET account_id = ?, account_state = 'resolved', "
                        "business_department_id = COALESCE(business_department_id, ?), "
                        "department_state = CASE WHEN business_department_id IS NULL THEN ? ELSE department_state END "
                        "WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                    ),
                    (account_id, dept_id, dept_state, org_id, inst_id, rid),
                )
        return resolved_count

    def record_identity_observations(self, inst: dict[str, Any], observations: list[dict[str, Any]]) -> dict[str, Any]:
        org_id = str(inst["organization_id"])
        inst_id = str(inst["installation_id"])
        now_iso, now_us = _now_utc()
        results: list[dict[str, Any]] = []

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            self.ensure_default_sources_in_tx(cur, org_id, now_iso)
            for obs in observations:
                obs_id = str(obs["observationId"])
                req_digest = _digest(obs)
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT request_digest, response_json FROM identity_observation_receipts "
                        "WHERE organization_id = ? AND installation_id = ? AND observation_id = ?"
                    ),
                    (org_id, inst_id, obs_id),
                )
                prev = _row_dict(cur.fetchone())
                if prev:
                    if str(prev["request_digest"]) != req_digest:
                        raise IdentityError(
                            409,
                            "OBSERVATION_CONFLICT",
                            f"observationId {obs_id} 已存在但请求内容不一致",
                        )
                    saved = json.loads(str(prev["response_json"]))
                    saved["duplicate"] = True
                    results.append(saved)
                    continue

                source_id = self.resolve_source_system_in_tx(cur, org_id, str(obs["sourceSystemId"]))
                if not source_id:
                    raise IdentityError(
                        400,
                        "UNREGISTERED_IDENTITY_SOURCE",
                        f"来源系统 {obs['sourceSystemId']} 未登记，禁止归入共享未知来源",
                    )

                subject_ref = str(obs["subjectRef"]).strip()
                source_subject_key = str(obs["sourceSubjectKey"]).strip()
                key_version = int(obs.get("keyVersion") or 1)
                binding_version = int(obs.get("bindingVersion") or 1)
                observed_iso, observed_us = _parse_ts(obs.get("observedAt"), now_iso, now_us)

                acct_id = self._upsert_account_in_tx(
                    cur,
                    org_id=org_id,
                    source_system_id=source_id,
                    source_subject_key=source_subject_key,
                    key_version=key_version,
                    observed_iso=observed_iso,
                    observed_us=observed_us,
                    now_iso=now_iso,
                    display_alias=obs.get("displayAlias"),
                )

                # Immutable binding check: subjectRef on (org, inst, source, version) cannot rebind to another account (T26)
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT account_id FROM account_subject_bindings "
                        "WHERE organization_id = ? AND installation_id = ? AND source_system_id = ? "
                        "AND subject_ref = ? AND binding_version = ?"
                    ),
                    (org_id, inst_id, source_id, subject_ref, binding_version),
                )
                existing_binding = _row_dict(cur.fetchone())
                if existing_binding:
                    if str(existing_binding["account_id"]) != acct_id:
                        raise IdentityError(
                            409,
                            "SUBJECT_REF_REBIND_DENIED",
                            "同一设备的 subjectRef 不允许改绑到不同账号",
                        )
                else:
                    cur.execute(
                        self.db.adapt_sql(
                            "INSERT INTO account_subject_bindings "
                            "(organization_id, installation_id, source_system_id, subject_ref, binding_version, "
                            "account_id, verification_source, status, created_at, updated_at) "
                            "VALUES (?, ?, ?, ?, ?, ?, 'easy_session', 'active', ?, ?)"
                        ),
                        (org_id, inst_id, source_id, subject_ref, binding_version, acct_id, now_iso, now_iso),
                    )

                # Upsert account_installations
                caps_json = json.dumps(list(obs.get("protocolCapabilities") or []))
                if self.db.is_postgres:
                    cur.execute(
                        "INSERT INTO account_installations "
                        "(organization_id, account_id, installation_id, first_observed_at, last_observed_at, protocol_capabilities_json) "
                        "VALUES (%s, %s, %s, %s, %s, %s) "
                        "ON CONFLICT (organization_id, account_id, installation_id) "
                        "DO UPDATE SET "
                        "last_observed_at = GREATEST(account_installations.last_observed_at, EXCLUDED.last_observed_at), "
                        "protocol_capabilities_json = EXCLUDED.protocol_capabilities_json",
                        (org_id, acct_id, inst_id, observed_iso, observed_iso, caps_json),
                    )
                else:
                    cur.execute(
                        "INSERT OR IGNORE INTO account_installations "
                        "(organization_id, account_id, installation_id, first_observed_at, last_observed_at, protocol_capabilities_json) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        (org_id, acct_id, inst_id, observed_iso, observed_iso, caps_json),
                    )
                    cur.execute(
                        "UPDATE account_installations SET "
                        "last_observed_at = CASE WHEN ? > last_observed_at THEN ? ELSE last_observed_at END, "
                        "protocol_capabilities_json = ? "
                        "WHERE organization_id = ? AND account_id = ? AND installation_id = ?",
                        (observed_iso, observed_iso, caps_json, org_id, acct_id, inst_id),
                    )

                # Department observation
                dept_obs_ref: str | None = None
                resolved_dept_id: str | None = None
                dept_state = "unassigned"
                dept_in = obs.get("departmentObservation")
                if isinstance(dept_in, dict):
                    dept_obs_ref = str(dept_in["ref"]).strip()
                    dept_obs_iso, dept_obs_us = _parse_ts(dept_in.get("observedAt"), observed_iso, observed_us)
                    resolved_dept_id, dept_state = self._resolve_department_key_in_tx(cur, org_id, source_id, dept_in)
                    if self.db.is_postgres:
                        cur.execute(
                            "INSERT INTO department_observations "
                            "(organization_id, installation_id, observation_ref, source_system_id, subject_ref, "
                            "external_dept_key, resolved_department_id, method, resolution_state, observed_at, observed_at_us, created_at) "
                            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) "
                            "ON CONFLICT (organization_id, installation_id, observation_ref) DO NOTHING",
                            (
                                org_id,
                                inst_id,
                                dept_obs_ref,
                                source_id,
                                subject_ref,
                                dept_in.get("sourceDepartmentKey"),
                                resolved_dept_id,
                                str(dept_in.get("method") or "unassigned"),
                                dept_state,
                                dept_obs_iso,
                                dept_obs_us,
                                now_iso,
                            ),
                        )
                    else:
                        cur.execute(
                            "INSERT OR IGNORE INTO department_observations "
                            "(organization_id, installation_id, observation_ref, source_system_id, subject_ref, "
                            "external_dept_key, resolved_department_id, method, resolution_state, observed_at, observed_at_us, created_at) "
                            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            (
                                org_id,
                                inst_id,
                                dept_obs_ref,
                                source_id,
                                subject_ref,
                                dept_in.get("sourceDepartmentKey"),
                                resolved_dept_id,
                                str(dept_in.get("method") or "unassigned"),
                                dept_state,
                                dept_obs_iso,
                                dept_obs_us,
                                now_iso,
                            ),
                        )
                    if resolved_dept_id and dept_state == "resolved":
                        self._record_department_history_in_tx(
                            cur,
                            org_id=org_id,
                            account_id=acct_id,
                            department_id=resolved_dept_id,
                            observed_iso=dept_obs_iso,
                            observed_us=dept_obs_us,
                            now_iso=now_iso,
                            now_us=now_us,
                            source=str(dept_in.get("method") or "easy_session"),
                            confidence="verified"
                            if dept_in.get("method") in ("direct_dept_id", "tree_user_exact", "verified_directory_match")
                            else "observed",
                        )

                backfilled = self._resolve_pending_events_in_tx(
                    cur,
                    org_id=org_id,
                    inst_id=inst_id,
                    source_system_id=source_id,
                    subject_ref=subject_ref,
                    binding_version=binding_version,
                    account_id=acct_id,
                    dept_obs_ref=dept_obs_ref,
                    dept_id=resolved_dept_id,
                    dept_state=dept_state,
                    now_iso=now_iso,
                )

                res_item = {
                    "observationId": obs_id,
                    "sourceSystemId": source_id,
                    "subjectRef": subject_ref,
                    "bindingVersion": binding_version,
                    "accountState": "resolved",
                    "departmentState": dept_state,
                    "departmentObservationRef": dept_obs_ref,
                    "backfilledEvents": backfilled,
                    "duplicate": False,
                }
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO identity_observation_receipts "
                        "(organization_id, installation_id, observation_id, request_digest, response_json, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?)"
                    ),
                    (org_id, inst_id, obs_id, req_digest, json.dumps(res_item, ensure_ascii=False), now_iso),
                )
                results.append(res_item)

        return {"results": results, "processed": len(results), "serverTime": now_iso}

    def list_issues(self, org_id: str, limit: int = 100) -> dict[str, Any]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT account_state, department_state, COUNT(*) AS cnt FROM event_attributions "
                    "WHERE organization_id = ? AND (account_state != 'resolved' OR department_state != 'resolved') "
                    "GROUP BY account_state, department_state"
                ),
                (org_id,),
            )
            summary = [_row_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT history_id, account_id, department_id, valid_from, status, reason_code, created_at "
                    "FROM account_department_history "
                    "WHERE organization_id = ? AND status = 'conflict' ORDER BY created_at DESC LIMIT ?"
                ),
                (org_id, max(1, min(limit, 500))),
            )
            dept_conflicts = [_row_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT observation_ref, installation_id, source_system_id, subject_ref, external_dept_key, "
                    "method, resolution_state, observed_at "
                    "FROM department_observations "
                    "WHERE organization_id = ? AND resolution_state IN ('ambiguous', 'pending_review', 'conflict') "
                    "ORDER BY observed_at_us DESC LIMIT ?"
                ),
                (org_id, max(1, min(limit, 500))),
            )
            dept_obs_issues = [_row_dict(r) for r in cur.fetchall()]
            return {
                "attributionSummary": summary,
                "departmentConflicts": dept_conflicts,
                "departmentObservationIssues": dept_obs_issues,
            }

    def apply_resolution(self, org_id: str, actor_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        action = str(payload["action"])
        reason = str(payload["reason"])
        preview_only = bool(payload.get("previewOnly"))
        idem_key = payload.get("idempotencyKey")
        now_iso, now_us = _now_utc()

        with self.db.transaction(immediate=True) as conn:
            cur = conn.cursor()
            if idem_key:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT revision_id, action, target_id, affected_rows, after_json, created_at "
                        "FROM identity_revisions WHERE organization_id = ? AND idempotency_key = ?"
                    ),
                    (org_id, str(idem_key)),
                )
                prev = _row_dict(cur.fetchone())
                if prev:
                    return {
                        "revisionId": prev["revision_id"],
                        "duplicate": True,
                        "action": prev["action"],
                        "affectedRows": int(prev["affected_rows"]),
                        "createdAt": prev["created_at"],
                    }

            affected = 0
            before_doc: dict[str, Any] = {}
            after_doc: dict[str, Any] = {}

            if action == "register_source":
                sid = str(payload["targetId"]).strip().lower()
                aliases = list(payload.get("allowedAliases") or [sid])
                if preview_only:
                    return {"preview": True, "action": action, "targetId": sid, "affectedRows": 1}
                if self.db.is_postgres:
                    cur.execute(
                        "INSERT INTO identity_sources "
                        "(organization_id, source_system_id, allowed_aliases_json, version, enabled, created_at, updated_at) "
                        "VALUES (%s, %s, %s, 1, 1, %s, %s) "
                        "ON CONFLICT (organization_id, source_system_id) DO UPDATE SET "
                        "allowed_aliases_json = EXCLUDED.allowed_aliases_json, version = identity_sources.version + 1, "
                        "enabled = 1, updated_at = EXCLUDED.updated_at",
                        (org_id, sid, json.dumps(aliases), now_iso, now_iso),
                    )
                else:
                    cur.execute(
                        "INSERT INTO identity_sources "
                        "(organization_id, source_system_id, allowed_aliases_json, version, enabled, created_at, updated_at) "
                        "VALUES (?, ?, ?, 1, 1, ?, ?) "
                        "ON CONFLICT(organization_id, source_system_id) DO UPDATE SET "
                        "allowed_aliases_json = excluded.allowed_aliases_json, version = version + 1, "
                        "enabled = 1, updated_at = excluded.updated_at",
                        (org_id, sid, json.dumps(aliases), now_iso, now_iso),
                    )
                affected = 1
                after_doc = {"sourceSystemId": sid, "allowedAliases": aliases}

            elif action == "register_department":
                dept_id = str(payload.get("departmentId") or payload["targetId"]).strip()
                dept_name = str(payload.get("deptName") or dept_id).strip()
                parent_id = (payload.get("parentDepartmentId") or "").strip() or None
                src_id = (payload.get("sourceSystemId") or "large").strip().lower()
                ext_key = (payload.get("externalDeptKey") or dept_id).strip()
                if preview_only:
                    return {"preview": True, "action": action, "departmentId": dept_id, "affectedRows": 1}
                if self.db.is_postgres:
                    cur.execute(
                        "INSERT INTO departments "
                        "(department_id, organization_id, name, created_at, parent_department_id, source_system_id, external_dept_key, status, updated_at) "
                        "VALUES (%s, %s, %s, %s, %s, %s, %s, 'active', %s) "
                        "ON CONFLICT (department_id) DO UPDATE SET "
                        "name = EXCLUDED.name, parent_department_id = EXCLUDED.parent_department_id, updated_at = EXCLUDED.updated_at",
                        (dept_id, org_id, dept_name, now_iso, parent_id, src_id, ext_key, now_iso),
                    )
                    cur.execute(
                        "INSERT INTO external_department_mappings "
                        "(organization_id, source_system_id, external_dept_key, department_id, parent_department_id, dept_name, version, status, updated_at) "
                        "VALUES (%s, %s, %s, %s, %s, %s, 1, 'active', %s) "
                        "ON CONFLICT (organization_id, source_system_id, external_dept_key) DO UPDATE SET "
                        "department_id = EXCLUDED.department_id, parent_department_id = EXCLUDED.parent_department_id, "
                        "dept_name = EXCLUDED.dept_name, version = external_department_mappings.version + 1, updated_at = EXCLUDED.updated_at",
                        (org_id, src_id, ext_key, dept_id, parent_id, dept_name, now_iso),
                    )
                else:
                    cur.execute(
                        "INSERT INTO departments "
                        "(department_id, organization_id, name, created_at, parent_department_id, source_system_id, external_dept_key, status, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?) "
                        "ON CONFLICT(department_id) DO UPDATE SET "
                        "name = excluded.name, parent_department_id = excluded.parent_department_id, updated_at = excluded.updated_at",
                        (dept_id, org_id, dept_name, now_iso, parent_id, src_id, ext_key, now_iso),
                    )
                    cur.execute(
                        "INSERT INTO external_department_mappings "
                        "(organization_id, source_system_id, external_dept_key, department_id, parent_department_id, dept_name, version, status, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?) "
                        "ON CONFLICT(organization_id, source_system_id, external_dept_key) DO UPDATE SET "
                        "department_id = excluded.department_id, parent_department_id = excluded.parent_department_id, "
                        "dept_name = excluded.dept_name, version = version + 1, updated_at = excluded.updated_at",
                        (org_id, src_id, ext_key, dept_id, parent_id, dept_name, now_iso),
                    )
                affected = 1
                after_doc = {
                    "departmentId": dept_id,
                    "parentDepartmentId": parent_id,
                    "sourceSystemId": src_id,
                    "externalDeptKey": ext_key,
                }

            elif action == "bind_department":
                acct_id = str(payload["targetId"])
                dept_id = str(payload.get("departmentId") or "").strip()
                if not dept_id:
                    raise IdentityError(400, "MISSING_DEPARTMENT_ID", "必须提供 departmentId")
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT current_business_department_id FROM telemetry_accounts WHERE organization_id = ? AND account_id = ?"
                    ),
                    (org_id, acct_id),
                )
                arow = _row_dict(cur.fetchone())
                if not arow:
                    raise IdentityError(404, "ACCOUNT_NOT_FOUND", "未找到指定账号")
                before_doc = {"currentBusinessDepartmentId": arow.get("current_business_department_id")}
                if preview_only:
                    return {
                        "preview": True,
                        "action": action,
                        "targetId": acct_id,
                        "before": before_doc,
                        "after": {"departmentId": dept_id},
                        "affectedRows": 1,
                    }
                eff_iso, eff_us = _parse_ts(payload.get("effectiveFrom"), now_iso, now_us)
                self._record_department_history_in_tx(
                    cur,
                    org_id=org_id,
                    account_id=acct_id,
                    department_id=dept_id,
                    observed_iso=eff_iso,
                    observed_us=eff_us,
                    now_iso=now_iso,
                    now_us=now_us,
                    source="manual_resolution",
                    confidence="verified",
                )
                affected = 1
                after_doc = {"departmentId": dept_id, "effectiveFrom": eff_iso}

            elif action == "revert_revision":
                rev_id = str(payload["targetId"])
                cur.execute(
                    self.db.adapt_sql("SELECT * FROM identity_revisions WHERE organization_id = ? AND revision_id = ?"),
                    (org_id, rev_id),
                )
                orig = _row_dict(cur.fetchone())
                if not orig:
                    raise IdentityError(404, "REVISION_NOT_FOUND", "未找到修订记录")
                if preview_only:
                    return {"preview": True, "action": action, "targetId": rev_id, "affectedRows": 1}
                new_rev_id = f"rev_{uuid.uuid4().hex[:16]}"
                cur.execute(
                    self.db.adapt_sql("UPDATE identity_revisions SET reverted_by_revision_id = ? WHERE revision_id = ?"),
                    (new_rev_id, rev_id),
                )
                if orig["action"] == "bind_department" and orig.get("before_json"):
                    bdoc = json.loads(str(orig["before_json"]))
                    cur.execute(
                        self.db.adapt_sql(
                            "UPDATE telemetry_accounts SET current_business_department_id = ?, updated_at = ? "
                            "WHERE organization_id = ? AND account_id = ?"
                        ),
                        (bdoc.get("currentBusinessDepartmentId"), now_iso, org_id, str(orig["target_id"])),
                    )
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO identity_revisions "
                        "(revision_id, organization_id, actor_id, action, target_type, target_id, reason, before_json, after_json, affected_rows, idempotency_key, created_at) "
                        "VALUES (?, ?, ?, 'revert_revision', 'revision', ?, ?, ?, ?, 1, ?, ?)"
                    ),
                    (
                        new_rev_id,
                        org_id,
                        actor_id,
                        rev_id,
                        reason,
                        orig.get("after_json"),
                        orig.get("before_json"),
                        idem_key,
                        now_iso,
                    ),
                )
                return {"revisionId": new_rev_id, "revertedRevisionId": rev_id, "affectedRows": 1, "createdAt": now_iso}

            else:
                raise IdentityError(400, "UNSUPPORTED_RESOLUTION_ACTION", f"不支持的操作: {action}")

            rev_id = f"rev_{uuid.uuid4().hex[:16]}"
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO identity_revisions "
                    "(revision_id, organization_id, actor_id, action, target_type, target_id, reason, before_json, after_json, affected_rows, idempotency_key, created_at) "
                    "VALUES (?, ?, ?, ?, 'identity', ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    rev_id,
                    org_id,
                    actor_id,
                    action,
                    str(payload["targetId"]),
                    reason,
                    json.dumps(before_doc, ensure_ascii=False),
                    json.dumps(after_doc, ensure_ascii=False),
                    affected,
                    idem_key,
                    now_iso,
                ),
            )
            return {
                "revisionId": rev_id,
                "duplicate": False,
                "action": action,
                "affectedRows": affected,
                "createdAt": now_iso,
            }

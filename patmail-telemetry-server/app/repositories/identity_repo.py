"""Phase 12.5 Identity Mapping, Department History & Governance Repository (Dual-Backend)."""

from __future__ import annotations

import hashlib
import json
import uuid
from datetime import UTC, datetime
from typing import Any

from app.core.database import Database
from app.domain.timestamps import parse_rfc3339_utc
from app.repositories.telemetry_repo import recompute_run_attribution_in_tx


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


def rebuild_org_attributions_in_tx(
    cur: Any,
    db: Database,
    org_id: str,
    *,
    dry_run: bool = False,
    verify_only: bool = False,
) -> dict[str, Any]:
    """Verify or idempotently rebuild event_attributions, business_outcome_facts, and workflow_runs_v2 attributions."""
    now_iso, _now_us = _now_utc()
    mutate = not (dry_run or verify_only)

    # 1. Prefetch active bindings and department observations for this org.
    cur.execute(
        db.adapt_sql(
            "SELECT installation_id, source_system_id, subject_ref, binding_version, account_id "
            "FROM account_subject_bindings WHERE organization_id = ? AND status = 'active'"
        ),
        (org_id,),
    )
    bindings_map: dict[tuple[str, str, str, int], str] = {}
    for raw in cur.fetchall():
        d = _row_dict(raw)
        bindings_map[
            (
                str(d["installation_id"]),
                str(d["source_system_id"]).strip().lower(),
                str(d["subject_ref"]).strip(),
                int(d.get("binding_version") or 1),
            )
        ] = str(d["account_id"])

    cur.execute(
        db.adapt_sql(
            "SELECT installation_id, observation_ref, source_system_id, subject_ref, binding_version, "
            "resolved_department_id, resolution_state "
            "FROM department_observations WHERE organization_id = ?"
        ),
        (org_id,),
    )
    dept_obs_map: dict[tuple[str, str], dict[str, Any]] = {}
    for raw in cur.fetchall():
        d = _row_dict(raw)
        dept_obs_map[(str(d["installation_id"]), str(d["observation_ref"]).strip())] = {
            "source_system_id": str(d["source_system_id"]).strip().lower() if d.get("source_system_id") else None,
            "subject_ref": str(d["subject_ref"]).strip() if d.get("subject_ref") else None,
            "binding_version": int(d["binding_version"]) if d.get("binding_version") is not None else None,
            "resolved_department_id": str(d["resolved_department_id"]) if d.get("resolved_department_id") else None,
            "resolution_state": str(d.get("resolution_state") or "unassigned"),
        }

    # 2. Re-verify every event_attributions row against bindings + department_observations.
    cur.execute(
        db.adapt_sql(
            "SELECT event_id, installation_id, source_system_id, subject_ref, binding_version, "
            "department_observation_ref, account_id, business_department_id, account_state, department_state "
            "FROM event_attributions WHERE organization_id = ?"
        ),
        (org_id,),
    )
    ev_attr_rows = [_row_dict(r) for r in cur.fetchall()]
    event_drift = 0
    updated_events = 0
    effective_ev_attr: dict[str, tuple[str | None, str, str | None, str]] = {}
    effective_ev_attr_full: dict[str, dict[str, Any]] = {}

    for ea in ev_attr_rows:
        ev_id = str(ea["event_id"])
        inst_id = str(ea["installation_id"])
        src = str(ea["source_system_id"]).strip().lower() if ea.get("source_system_id") else None
        sref = str(ea["subject_ref"]).strip() if ea.get("subject_ref") else None
        bver = int(ea["binding_version"]) if ea.get("binding_version") is not None else (1 if sref else None)
        dref = str(ea["department_observation_ref"]).strip() if ea.get("department_observation_ref") else None

        cur_acct = str(ea["account_id"]) if ea.get("account_id") else None
        cur_astate = str(ea.get("account_state") or "unknown")
        cur_bdept = str(ea["business_department_id"]) if ea.get("business_department_id") else None
        cur_dstate = str(ea.get("department_state") or "unassigned")

        if cur_astate in ("conflict", "legacy", "system", "unknown") and not (src and sref):
            exp_acct, exp_astate = cur_acct, cur_astate
        elif src and sref and bver is not None:
            if cur_astate == "conflict":
                exp_acct, exp_astate = None, "conflict"
            else:
                bound = bindings_map.get((inst_id, src, sref, bver))
                if bound:
                    exp_acct, exp_astate = bound, "resolved"
                else:
                    exp_acct, exp_astate = None, "pending_mapping"
        else:
            exp_acct, exp_astate = cur_acct, cur_astate

        exp_bdept: str | None = None
        exp_dstate = "unassigned"
        if dref:
            dobs = dept_obs_map.get((inst_id, dref))
            if dobs is not None:
                d_src_ok = bool(src) and dobs["source_system_id"] == src
                d_ref_ok = bool(sref) and dobs["subject_ref"] == sref
                d_ver_ok = dobs["binding_version"] is None or bver is None or int(dobs["binding_version"]) == int(bver)
                if d_src_ok and d_ref_ok and d_ver_ok:
                    exp_dstate = str(dobs["resolution_state"] or "unassigned")
                    exp_bdept = dobs["resolved_department_id"] if exp_dstate == "resolved" else None
                else:
                    exp_bdept = None
                    exp_dstate = "conflict"
            else:
                exp_bdept = None
                exp_dstate = "unassigned"
        elif cur_dstate in ("conflict", "ambiguous", "pending_review"):
            exp_bdept = None
            exp_dstate = cur_dstate

        effective_ev_attr[ev_id] = (exp_acct, exp_astate, exp_bdept, exp_dstate)
        effective_ev_attr_full[ev_id] = {
            "event_id": ev_id,
            "account_id": exp_acct,
            "account_state": exp_astate,
            "business_department_id": exp_bdept,
            "department_state": exp_dstate,
            "source_system_id": src,
            "subject_ref": sref,
        }
        if (cur_acct != exp_acct) or (cur_astate != exp_astate) or (cur_bdept != exp_bdept) or (cur_dstate != exp_dstate):
            event_drift += 1
            if mutate:
                cur.execute(
                    db.adapt_sql(
                        "UPDATE event_attributions SET "
                        "account_id = ?, account_state = ?, business_department_id = ?, department_state = ?, "
                        "revision_source = 'rebuild', updated_at = ? "
                        "WHERE organization_id = ? AND event_id = ?"
                    ),
                    (exp_acct, exp_astate, exp_bdept, exp_dstate, now_iso, org_id, ev_id),
                )
                updated_events += 1

    # 3. Re-sync every business_outcome_facts row strictly from its verified event_attributions state.
    cur.execute(
        db.adapt_sql("SELECT event_id, account_id, business_department_id FROM business_outcome_facts WHERE organization_id = ?"),
        (org_id,),
    )
    bof_rows = [_row_dict(r) for r in cur.fetchall()]
    outcome_drift = 0
    updated_outcomes = 0
    for bof in bof_rows:
        ev_id = str(bof["event_id"])
        ea_info = effective_ev_attr.get(ev_id)
        if ea_info is None:
            continue
        ea_acct, ea_astate, ea_bdept, ea_dstate = ea_info
        exp_bof_acct = ea_acct if ea_astate == "resolved" else None
        exp_bof_bdept = ea_bdept if ea_dstate == "resolved" else None
        cur_bof_acct = str(bof["account_id"]) if bof.get("account_id") else None
        cur_bof_bdept = str(bof["business_department_id"]) if bof.get("business_department_id") else None
        if (cur_bof_acct != exp_bof_acct) or (cur_bof_bdept != exp_bof_bdept):
            outcome_drift += 1
            if mutate:
                cur.execute(
                    db.adapt_sql(
                        "UPDATE business_outcome_facts SET account_id = ?, business_department_id = ? "
                        "WHERE organization_id = ? AND event_id = ?"
                    ),
                    (exp_bof_acct, exp_bof_bdept, org_id, ev_id),
                )
                updated_outcomes += 1

    # 4. Recompute every workflow_runs_v2 row deterministically using the shared helper.
    cur.execute(
        db.adapt_sql(
            "SELECT installation_id, run_id, account_id, account_state, business_department_id, department_state "
            "FROM workflow_runs_v2 WHERE organization_id = ?"
        ),
        (org_id,),
    )
    runs = [_row_dict(r) for r in cur.fetchall()]
    run_drift = 0
    updated_runs = 0
    for r in runs:
        inst_id = str(r["installation_id"])
        run_id = str(r["run_id"])
        cur_acct = str(r["account_id"]) if r.get("account_id") else None
        cur_state = str(r.get("account_state") or "unknown")
        cur_dept = str(r["business_department_id"]) if r.get("business_department_id") else None
        cur_dstate = str(r.get("department_state") or "unassigned")
        exp_acct, exp_dept, exp_state, exp_dstate, exp_src, exp_sref = recompute_run_attribution_in_tx(
            cur,
            db,
            org_id,
            inst_id,
            run_id,
            override_ev_attr=effective_ev_attr_full,
        )
        if (cur_acct != exp_acct) or (cur_state != exp_state) or (cur_dept != exp_dept) or (cur_dstate != exp_dstate):
            run_drift += 1
            if mutate:
                cur.execute(
                    db.adapt_sql(
                        "UPDATE workflow_runs_v2 SET account_id = ?, account_state = ?, "
                        "business_department_id = ?, department_state = ?, "
                        "source_system_id = COALESCE(?, source_system_id), "
                        "subject_ref = COALESCE(?, subject_ref), "
                        "updated_at = ? "
                        "WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                    ),
                    (exp_acct, exp_state, exp_dept, exp_dstate, exp_src, exp_sref, now_iso, org_id, inst_id, run_id),
                )
                updated_runs += 1

    total_drift = event_drift + outcome_drift + run_drift
    return {
        "organizationId": org_id,
        "checkedEvents": len(ev_attr_rows),
        "eventDriftCount": event_drift,
        "updatedEvents": updated_events,
        "checkedOutcomes": len(bof_rows),
        "outcomeDriftCount": outcome_drift,
        "updatedOutcomes": updated_outcomes,
        "checkedRuns": len(runs),
        "runDriftCount": run_drift,
        "updatedRuns": updated_runs,
        "driftCount": total_drift,
        "consistent": total_drift == 0,
        "dryRun": dry_run,
        "verifyOnly": verify_only,
    }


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
                "SELECT account_id, first_observed_at_us, last_observed_at_us, display_alias, alias_observed_at_us "
                "FROM telemetry_accounts "
                "WHERE organization_id = ? AND source_system_id = ? AND source_subject_key = ? AND key_version = ?"
            ),
            (org_id, source_system_id, source_subject_key, key_version),
        )
        existing = _row_dict(cur.fetchone())
        clean_alias = display_alias.strip()[:80] if display_alias and display_alias.strip() else ""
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
            if clean_alias:
                existing_alias_us = int(existing.get("alias_observed_at_us") or 0)
                existing_alias = str(existing.get("display_alias") or "")
                should_update_alias = (
                    existing_alias_us == 0
                    or observed_us > existing_alias_us
                    or (observed_us == existing_alias_us and clean_alias > existing_alias)
                )
                if should_update_alias:
                    updates.extend(["display_alias = ?", "alias_observed_at = ?", "alias_observed_at_us = ?"])
                    params.extend([clean_alias, observed_iso, observed_us])
            params.append(acct_id)
            cur.execute(
                self.db.adapt_sql(f"UPDATE telemetry_accounts SET {', '.join(updates)} WHERE account_id = ?"),
                tuple(params),
            )
            return acct_id

        acct_id = f"acct_{uuid.uuid4().hex[:16]}"
        has_alias = bool(clean_alias)
        alias = _make_alias(source_system_id, acct_id, clean_alias or None)
        alias_obs_iso = observed_iso if has_alias else None
        alias_obs_us = observed_us if has_alias else 0
        if self.db.is_postgres:
            cur.execute(
                "INSERT INTO telemetry_accounts "
                "(account_id, organization_id, source_system_id, source_subject_key, key_version, display_alias, "
                "alias_observed_at, alias_observed_at_us, "
                "status, first_observed_at, first_observed_at_us, last_observed_at, last_observed_at_us, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'active', %s, %s, %s, %s, %s, %s) "
                "ON CONFLICT (organization_id, source_system_id, source_subject_key, key_version) "
                "DO UPDATE SET "
                "display_alias = CASE WHEN EXCLUDED.alias_observed_at_us > 0 AND ("
                "  COALESCE(telemetry_accounts.alias_observed_at_us, 0) = 0 "
                "  OR EXCLUDED.alias_observed_at_us > telemetry_accounts.alias_observed_at_us "
                "  OR (EXCLUDED.alias_observed_at_us = telemetry_accounts.alias_observed_at_us AND EXCLUDED.display_alias > telemetry_accounts.display_alias)"
                ") THEN EXCLUDED.display_alias ELSE telemetry_accounts.display_alias END, "
                "alias_observed_at = CASE WHEN EXCLUDED.alias_observed_at_us > 0 AND ("
                "  COALESCE(telemetry_accounts.alias_observed_at_us, 0) = 0 "
                "  OR EXCLUDED.alias_observed_at_us > telemetry_accounts.alias_observed_at_us "
                "  OR (EXCLUDED.alias_observed_at_us = telemetry_accounts.alias_observed_at_us AND EXCLUDED.display_alias > telemetry_accounts.display_alias)"
                ") THEN EXCLUDED.alias_observed_at ELSE telemetry_accounts.alias_observed_at END, "
                "alias_observed_at_us = CASE WHEN EXCLUDED.alias_observed_at_us > 0 AND ("
                "  COALESCE(telemetry_accounts.alias_observed_at_us, 0) = 0 "
                "  OR EXCLUDED.alias_observed_at_us > telemetry_accounts.alias_observed_at_us "
                "  OR (EXCLUDED.alias_observed_at_us = telemetry_accounts.alias_observed_at_us AND EXCLUDED.display_alias > telemetry_accounts.display_alias)"
                ") THEN EXCLUDED.alias_observed_at_us ELSE telemetry_accounts.alias_observed_at_us END, "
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
                    alias_obs_iso,
                    alias_obs_us,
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
            "alias_observed_at, alias_observed_at_us, "
            "status, first_observed_at, first_observed_at_us, last_observed_at, last_observed_at_us, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)",
            (
                acct_id,
                org_id,
                source_system_id,
                source_subject_key,
                key_version,
                alias,
                alias_obs_iso,
                alias_obs_us,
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
        now_iso: str,
    ) -> tuple[str | None, str]:
        method = str(dept_obs.get("method") or "unassigned")
        ext_key = (dept_obs.get("sourceDepartmentKey") or "").strip() or None
        dept_name = str(dept_obs.get("deptName") or "").strip()[:120]
        dept_full_name = str(dept_obs.get("deptFullName") or "").strip()[:240]
        resolved_name = dept_name or (dept_full_name.split("/")[-1].strip()[:120] if dept_full_name else "")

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
                "SELECT department_id, dept_name, dept_full_name FROM external_department_mappings "
                "WHERE organization_id = ? AND source_system_id = ? AND external_dept_key = ? AND status = 'active'"
            ),
            (org_id, source_system_id, ext_key),
        )
        row = _row_dict(cur.fetchone())
        if row and row.get("department_id"):
            dept_id = str(row["department_id"])
            if resolved_name:
                existing_map_name = str(row.get("dept_name") or "").strip()
                existing_map_full = str(row.get("dept_full_name") or "").strip()
                if (not existing_map_name or existing_map_name == dept_id) or (dept_full_name and not existing_map_full):
                    cur.execute(
                        self.db.adapt_sql(
                            "UPDATE external_department_mappings SET "
                            "dept_name = CASE WHEN dept_name IS NULL OR TRIM(dept_name) = '' OR dept_name = ? THEN ? ELSE dept_name END, "
                            "dept_full_name = CASE WHEN (dept_full_name IS NULL OR TRIM(dept_full_name) = '') AND ? != '' THEN ? ELSE dept_full_name END, "
                            "updated_at = ? "
                            "WHERE organization_id = ? AND source_system_id = ? AND external_dept_key = ?"
                        ),
                        (dept_id, resolved_name, dept_full_name, dept_full_name, now_iso, org_id, source_system_id, ext_key),
                    )
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE departments SET name = ?, updated_at = ? "
                        "WHERE organization_id = ? AND department_id = ? "
                        "AND (name IS NULL OR TRIM(name) = '' OR name = ?)"
                    ),
                    (resolved_name, now_iso, org_id, dept_id, dept_id),
                )
            return dept_id, "resolved"
        # Check direct internal department match within org
        cur.execute(
            self.db.adapt_sql("SELECT department_id, name FROM departments WHERE organization_id = ? AND department_id = ?"),
            (org_id, ext_key),
        )
        drow = _row_dict(cur.fetchone())
        if drow and drow.get("department_id"):
            if resolved_name:
                existing_name = str(drow.get("name") or "").strip()
                if not existing_name or existing_name == ext_key:
                    cur.execute(
                        self.db.adapt_sql(
                            "UPDATE departments SET name = ?, updated_at = ? WHERE organization_id = ? AND department_id = ?"
                        ),
                        (resolved_name, now_iso, org_id, ext_key),
                    )
            return str(drow["department_id"]), "resolved"
        # Auto-register verified EASY departments when a human-readable name is provided
        if method in ("direct_dept_id", "tree_user_exact", "verified_directory_match") and resolved_name:
            if self.db.is_postgres:
                cur.execute(
                    "INSERT INTO departments "
                    "(department_id, organization_id, name, created_at, parent_department_id, source_system_id, external_dept_key, status, updated_at) "
                    "VALUES (%s, %s, %s, %s, NULL, %s, %s, 'active', %s) "
                    "ON CONFLICT (organization_id, department_id) DO NOTHING",
                    (ext_key, org_id, resolved_name, now_iso, source_system_id, ext_key, now_iso),
                )
                cur.execute(
                    "INSERT INTO external_department_mappings "
                    "(organization_id, source_system_id, external_dept_key, department_id, parent_department_id, dept_name, dept_full_name, version, status, updated_at) "
                    "VALUES (%s, %s, %s, %s, NULL, %s, %s, 1, 'active', %s) "
                    "ON CONFLICT (organization_id, source_system_id, external_dept_key) DO NOTHING",
                    (org_id, source_system_id, ext_key, ext_key, resolved_name, dept_full_name or None, now_iso),
                )
            else:
                cur.execute(
                    "INSERT OR IGNORE INTO departments "
                    "(department_id, organization_id, name, created_at, parent_department_id, source_system_id, external_dept_key, status, updated_at) "
                    "VALUES (?, ?, ?, ?, NULL, ?, ?, 'active', ?)",
                    (ext_key, org_id, resolved_name, now_iso, source_system_id, ext_key, now_iso),
                )
                cur.execute(
                    "INSERT OR IGNORE INTO external_department_mappings "
                    "(organization_id, source_system_id, external_dept_key, department_id, parent_department_id, dept_name, dept_full_name, version, status, updated_at) "
                    "VALUES (?, ?, ?, ?, NULL, ?, ?, 1, 'active', ?)",
                    (org_id, source_system_id, ext_key, ext_key, resolved_name, dept_full_name or None, now_iso),
                )
            return ext_key, "resolved"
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
    ) -> dict[str, Any] | None:
        if not department_id:
            return None
        cur.execute(
            self.db.adapt_sql(
                "SELECT history_id, department_id, valid_from_us, valid_to, valid_to_us, observed_at_us, status "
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
                    return None  # idempotent heartbeat (T14)
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE account_department_history SET status = 'conflict', reason_code = 'SAME_TIME_CONFLICT' "
                        "WHERE history_id = ?"
                    ),
                    (str(r["history_id"]),),
                )
                new_hid = f"adh_{uuid.uuid4().hex[:16]}"
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO account_department_history "
                        "(history_id, organization_id, account_id, department_id, valid_from, valid_from_us, "
                        "valid_to, valid_to_us, observed_at, observed_at_us, received_at, received_at_us, "
                        "source, confidence, evidence_version, revision, reason_code, status, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 1, 1, 'SAME_TIME_CONFLICT', 'conflict', ?)"
                    ),
                    (
                        new_hid,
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
                return {
                    "createdHistoryId": new_hid,
                    "closedHistoryId": None,
                    "closedPrevValidTo": None,
                    "closedPrevValidToUs": None,
                    "previousDepartmentId": r.get("department_id"),
                }

        active_rows = [r for r in rows if r["status"] == "active"]
        if active_rows:
            latest = active_rows[-1]
            latest_from = int(latest["valid_from_us"])
            if observed_us > latest_from:
                if str(latest.get("department_id") or "") == department_id:
                    return None  # repeated heartbeat for same current dept -> no duplicate row (T14)
                closed_hid = str(latest["history_id"])
                closed_prev_to = latest.get("valid_to")
                closed_prev_to_us = latest.get("valid_to_us")
                cur.execute(
                    self.db.adapt_sql("UPDATE account_department_history SET valid_to = ?, valid_to_us = ? WHERE history_id = ?"),
                    (observed_iso, observed_us, closed_hid),
                )
                new_hid = f"adh_{uuid.uuid4().hex[:16]}"
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO account_department_history "
                        "(history_id, organization_id, account_id, department_id, valid_from, valid_from_us, "
                        "valid_to, valid_to_us, observed_at, observed_at_us, received_at, received_at_us, "
                        "source, confidence, evidence_version, revision, reason_code, status, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 1, 1, 'OBSERVED_CHANGE', 'active', ?)"
                    ),
                    (
                        new_hid,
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
                return {
                    "createdHistoryId": new_hid,
                    "closedHistoryId": closed_hid,
                    "closedPrevValidTo": closed_prev_to,
                    "closedPrevValidToUs": closed_prev_to_us,
                    "previousDepartmentId": latest.get("department_id"),
                }

            # Late older observation: insert bounded segment, NEVER regress current_business_department_id (T13)
            next_row = next((r for r in active_rows if int(r["valid_from_us"]) > observed_us), None)
            prev_row = None
            for r in active_rows:
                if int(r["valid_from_us"]) < observed_us:
                    prev_row = r
            if prev_row and str(prev_row.get("department_id") or "") == department_id:
                return None
            late_valid_to_iso: str | None = None
            late_valid_to_us: int | None = None
            if next_row is not None:
                late_valid_to_us = int(next_row["valid_from_us"])
                late_valid_to_iso = (
                    datetime.fromtimestamp(late_valid_to_us / 1_000_000, tz=UTC).isoformat().replace("+00:00", "Z")
                )
            late_closed_hid: str | None = None
            late_closed_prev_to = None
            late_closed_prev_to_us = None
            if prev_row is not None and (prev_row.get("valid_to_us") is None or int(prev_row["valid_to_us"]) > observed_us):
                late_closed_hid = str(prev_row["history_id"])
                late_closed_prev_to = prev_row.get("valid_to")
                late_closed_prev_to_us = prev_row.get("valid_to_us")
                cur.execute(
                    self.db.adapt_sql("UPDATE account_department_history SET valid_to = ?, valid_to_us = ? WHERE history_id = ?"),
                    (observed_iso, observed_us, late_closed_hid),
                )
            new_hid = f"adh_{uuid.uuid4().hex[:16]}"
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO account_department_history "
                    "(history_id, organization_id, account_id, department_id, valid_from, valid_from_us, "
                    "valid_to, valid_to_us, observed_at, observed_at_us, received_at, received_at_us, "
                    "source, confidence, evidence_version, revision, reason_code, status, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'LATE_OBSERVATION', 'active', ?)"
                ),
                (
                    new_hid,
                    org_id,
                    account_id,
                    department_id,
                    observed_iso,
                    observed_us,
                    late_valid_to_iso,
                    late_valid_to_us,
                    observed_iso,
                    observed_us,
                    now_iso,
                    now_us,
                    source,
                    confidence,
                    now_iso,
                ),
            )
            return {
                "createdHistoryId": new_hid,
                "closedHistoryId": late_closed_hid,
                "closedPrevValidTo": late_closed_prev_to,
                "closedPrevValidToUs": late_closed_prev_to_us,
                "previousDepartmentId": prev_row.get("department_id") if prev_row else None,
            }

        # First ever history segment
        new_hid = f"adh_{uuid.uuid4().hex[:16]}"
        cur.execute(
            self.db.adapt_sql(
                "INSERT INTO account_department_history "
                "(history_id, organization_id, account_id, department_id, valid_from, valid_from_us, "
                "valid_to, valid_to_us, observed_at, observed_at_us, received_at, received_at_us, "
                "source, confidence, evidence_version, revision, reason_code, status, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 1, 1, 'INITIAL_OBSERVATION', 'active', ?)"
            ),
            (
                new_hid,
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
        return {
            "createdHistoryId": new_hid,
            "closedHistoryId": None,
            "closedPrevValidTo": None,
            "closedPrevValidToUs": None,
            "previousDepartmentId": None,
        }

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
        now_iso: str,
    ) -> int:
        # Select events whose account is still pending OR whose own department observation just arrived.
        cur.execute(
            self.db.adapt_sql(
                "SELECT ea.event_id, ea.department_observation_ref, ea.occurred_at_us, te.event_type, te.occurred_at "
                "FROM event_attributions ea "
                "LEFT JOIN telemetry_events te ON te.organization_id = ea.organization_id AND te.event_id = ea.event_id "
                "WHERE ea.organization_id = ? AND ea.installation_id = ? AND ea.subject_ref = ? "
                "AND (ea.source_system_id = ? OR ea.source_system_id IS NULL) "
                "AND (ea.binding_version = ? OR ea.binding_version IS NULL) "
                "AND ("
                "  ea.account_state IN ('pending_mapping', 'confirmed_local') "
                "  OR (? IS NOT NULL AND ea.department_observation_ref = ? AND ea.department_state != 'resolved')"
                ")"
            ),
            (org_id, inst_id, subject_ref, source_system_id, binding_version, dept_obs_ref, dept_obs_ref),
        )
        pending_rows = [_row_dict(r) for r in cur.fetchall()]
        if not pending_rows:
            return 0

        # Prefetch all referenced department observations strictly bound to (org, inst, source, subject, bindingVersion).
        dept_refs = sorted({str(r["department_observation_ref"]) for r in pending_rows if r.get("department_observation_ref")})
        dept_obs_map: dict[str, dict[str, Any]] = {}
        if dept_refs:
            ph_d = ", ".join(["?"] * len(dept_refs))
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT observation_ref, source_system_id, subject_ref, binding_version, "
                    f"resolved_department_id, resolution_state "
                    f"FROM department_observations "
                    f"WHERE organization_id = ? AND installation_id = ? AND observation_ref IN ({ph_d})"
                ),
                tuple([org_id, inst_id, *dept_refs]),
            )
            for dr in cur.fetchall():
                dd = _row_dict(dr)
                dept_obs_map[str(dd["observation_ref"])] = dd

        event_ids = [str(r["event_id"]) for r in pending_rows]
        resolved_count = 0
        latest_biz_us: int | None = None
        latest_biz_iso: str | None = None
        for row in pending_rows:
            ev_id = str(row["event_id"])
            ev_dept_ref = str(row["department_observation_ref"]).strip() if row.get("department_observation_ref") else None
            ev_dept_id: str | None = None
            ev_dept_state = "unassigned"
            # Strictly resolve department from THIS event's OWN department_observation_ref (never borrow incoming obs's dept).
            if ev_dept_ref and ev_dept_ref in dept_obs_map:
                drow = dept_obs_map[ev_dept_ref]
                d_src = str(drow.get("source_system_id") or "").strip().lower()
                d_ref = str(drow.get("subject_ref") or "").strip()
                d_bver = drow.get("binding_version")
                if d_src == source_system_id and d_ref == subject_ref and (d_bver is None or int(d_bver) == int(binding_version)):
                    ev_dept_state = str(drow.get("resolution_state") or "unassigned")
                    if ev_dept_state == "resolved" and drow.get("resolved_department_id"):
                        ev_dept_id = str(drow["resolved_department_id"])
                else:
                    ev_dept_id = None
                    ev_dept_state = "conflict"

            cur.execute(
                self.db.adapt_sql(
                    "UPDATE event_attributions SET "
                    "account_id = ?, business_department_id = ?, "
                    "account_state = 'resolved', department_state = ?, binding_version = ?, "
                    "source_system_id = COALESCE(source_system_id, ?), "
                    "revision_source = 'deferred_mapping', updated_at = ? "
                    "WHERE organization_id = ? AND event_id = ?"
                ),
                (account_id, ev_dept_id, ev_dept_state, binding_version, source_system_id, now_iso, org_id, ev_id),
            )
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE business_outcome_facts SET "
                    "account_id = ?, business_department_id = ? "
                    "WHERE organization_id = ? AND event_id = ?"
                ),
                (account_id, ev_dept_id, org_id, ev_id),
            )
            ev_type = str(row.get("event_type") or "")
            if ev_type and not ev_type.startswith("sync.") and ev_type != "workflow.opened":
                occ_us = row.get("occurred_at_us")
                occ_iso = str(row.get("occurred_at") or "")
                if occ_us is not None and (latest_biz_us is None or int(occ_us) > latest_biz_us):
                    latest_biz_us = int(occ_us)
                    latest_biz_iso = occ_iso
            resolved_count += 1

        if latest_biz_us is not None and latest_biz_iso:
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE telemetry_accounts SET "
                    "last_business_at = CASE WHEN last_business_at_us IS NULL OR ? > last_business_at_us THEN ? ELSE last_business_at END, "
                    "last_business_at_us = CASE WHEN last_business_at_us IS NULL OR ? > last_business_at_us THEN ? ELSE last_business_at_us END, "
                    "updated_at = ? WHERE account_id = ?"
                ),
                (latest_biz_us, latest_biz_iso, latest_biz_us, latest_biz_us, now_iso, account_id),
            )

        # Deterministically recompute every affected workflow_runs_v2 row from event_attributions.
        placeholders = ", ".join(["?"] * len(event_ids))
        cur.execute(
            self.db.adapt_sql(
                f"SELECT DISTINCT run_id FROM telemetry_events "
                f"WHERE organization_id = ? AND installation_id = ? AND event_id IN ({placeholders}) AND run_id IS NOT NULL"
            ),
            tuple([org_id, inst_id, *event_ids]),
        )
        run_ids = [str(_row_dict(r)["run_id"]) for r in cur.fetchall() if _row_dict(r).get("run_id")]
        for rid in run_ids:
            run_acct_id, run_bdept_id, run_acct_state, run_dept_state, run_src_sys, run_subj_ref = (
                recompute_run_attribution_in_tx(cur, self.db, org_id, inst_id, rid)
            )
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE workflow_runs_v2 SET account_id = ?, business_department_id = ?, "
                    "account_state = ?, department_state = ?, "
                    "source_system_id = COALESCE(?, source_system_id), "
                    "subject_ref = COALESCE(?, subject_ref), "
                    "updated_at = ? "
                    "WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                ),
                (
                    run_acct_id,
                    run_bdept_id,
                    run_acct_state,
                    run_dept_state,
                    run_src_sys,
                    run_subj_ref,
                    now_iso,
                    org_id,
                    inst_id,
                    rid,
                ),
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
                    resolved_dept_id, dept_state = self._resolve_department_key_in_tx(cur, org_id, source_id, dept_in, now_iso)
                    if self.db.is_postgres:
                        cur.execute(
                            "INSERT INTO department_observations "
                            "(organization_id, installation_id, observation_ref, source_system_id, subject_ref, binding_version, "
                            "external_dept_key, resolved_department_id, method, resolution_state, observed_at, observed_at_us, created_at) "
                            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) "
                            "ON CONFLICT (organization_id, installation_id, observation_ref) DO NOTHING",
                            (
                                org_id,
                                inst_id,
                                dept_obs_ref,
                                source_id,
                                subject_ref,
                                binding_version,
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
                            "(organization_id, installation_id, observation_ref, source_system_id, subject_ref, binding_version, "
                            "external_dept_key, resolved_department_id, method, resolution_state, observed_at, observed_at_us, created_at) "
                            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            (
                                org_id,
                                inst_id,
                                dept_obs_ref,
                                source_id,
                                subject_ref,
                                binding_version,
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
                        "ON CONFLICT (organization_id, department_id) DO UPDATE SET "
                        "name = EXCLUDED.name, parent_department_id = EXCLUDED.parent_department_id, "
                        "source_system_id = EXCLUDED.source_system_id, external_dept_key = EXCLUDED.external_dept_key, "
                        "status = 'active', updated_at = EXCLUDED.updated_at",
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
                        "ON CONFLICT(organization_id, department_id) DO UPDATE SET "
                        "name = excluded.name, parent_department_id = excluded.parent_department_id, "
                        "source_system_id = excluded.source_system_id, external_dept_key = excluded.external_dept_key, "
                        "status = 'active', updated_at = excluded.updated_at",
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
                hist_meta = self._record_department_history_in_tx(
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
                if hist_meta:
                    before_doc.update(
                        {
                            "closedHistoryId": hist_meta.get("closedHistoryId"),
                            "closedPrevValidTo": hist_meta.get("closedPrevValidTo"),
                            "closedPrevValidToUs": hist_meta.get("closedPrevValidToUs"),
                            "previousDepartmentId": hist_meta.get("previousDepartmentId"),
                        }
                    )
                affected = 1
                after_doc = {
                    "departmentId": dept_id,
                    "effectiveFrom": eff_iso,
                    "createdHistoryId": hist_meta.get("createdHistoryId") if hist_meta else None,
                }

            elif action == "review_department_observation":
                obs_ref = str(payload["targetId"]).strip()
                inst_filter = str(payload.get("installationId") or "").strip() or None
                decision = str(payload.get("decision") or "approve").strip().lower()
                if decision not in ("approve", "reject"):
                    raise IdentityError(400, "INVALID_DECISION", "decision 必须是 approve 或 reject")
                dept_id_opt = str(payload.get("departmentId") or "").strip() or None
                if decision == "approve":
                    if not dept_id_opt:
                        raise IdentityError(400, "MISSING_DEPARTMENT_ID", "批准候选观测时必须提供 departmentId")
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT department_id FROM departments WHERE organization_id = ? AND department_id = ?"
                        ),
                        (org_id, dept_id_opt),
                    )
                    if not cur.fetchone():
                        raise IdentityError(404, "DEPARTMENT_NOT_FOUND", f"组织 {org_id} 中不存在部门 {dept_id_opt}")

                if inst_filter:
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT * FROM department_observations "
                            "WHERE organization_id = ? AND installation_id = ? AND observation_ref = ?"
                        ),
                        (org_id, inst_filter, obs_ref),
                    )
                else:
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT * FROM department_observations WHERE organization_id = ? AND observation_ref = ?"
                        ),
                        (org_id, obs_ref),
                    )
                matches = [_row_dict(r) for r in cur.fetchall()]
                if not matches:
                    raise IdentityError(404, "OBSERVATION_NOT_FOUND", "未找到指定部门观测记录")
                if len(matches) > 1:
                    raise IdentityError(
                        409, "AMBIGUOUS_OBSERVATION_REF", "存在多台设备上报相同 observationRef，请提供 installationId"
                    )
                dobs = matches[0]
                obs_inst_id = str(dobs["installation_id"])
                obs_src = str(dobs.get("source_system_id") or "").strip().lower()
                obs_sref = str(dobs.get("subject_ref") or "").strip()
                obs_bver = dobs.get("binding_version")

                # Compute exact affected events & time range for THIS single observation only.
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT ea.event_id, te.run_id, te.occurred_at, ea.occurred_at_us "
                        "FROM event_attributions ea "
                        "LEFT JOIN telemetry_events te ON te.organization_id = ea.organization_id AND te.event_id = ea.event_id "
                        "WHERE ea.organization_id = ? AND ea.installation_id = ? AND ea.department_observation_ref = ? "
                        "AND ea.source_system_id = ? AND ea.subject_ref = ? "
                        "ORDER BY ea.occurred_at_us ASC"
                    ),
                    (org_id, obs_inst_id, obs_ref, obs_src, obs_sref),
                )
                aff_rows = [_row_dict(r) for r in cur.fetchall()]
                aff_ev_ids = [str(r["event_id"]) for r in aff_rows]
                aff_run_ids = sorted({str(r["run_id"]) for r in aff_rows if r.get("run_id")})
                time_range = (
                    {
                        "earliestOccurredAt": aff_rows[0].get("occurred_at"),
                        "latestOccurredAt": aff_rows[-1].get("occurred_at"),
                    }
                    if aff_rows
                    else None
                )
                before_doc = {
                    "installationId": obs_inst_id,
                    "observationRef": obs_ref,
                    "resolutionState": dobs.get("resolution_state"),
                    "resolvedDepartmentId": dobs.get("resolved_department_id"),
                }
                new_state = "resolved" if decision == "approve" else "unassigned"
                new_dept = dept_id_opt if decision == "approve" else None
                if preview_only:
                    return {
                        "preview": True,
                        "action": action,
                        "targetId": obs_ref,
                        "installationId": obs_inst_id,
                        "before": before_doc,
                        "after": {"resolutionState": new_state, "resolvedDepartmentId": new_dept},
                        "affectedEvents": len(aff_ev_ids),
                        "affectedRuns": len(aff_run_ids),
                        "affectedRows": len(aff_ev_ids) + 1,
                        "affectedTimeRange": time_range,
                    }

                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE department_observations SET resolution_state = ?, resolved_department_id = ? "
                        "WHERE organization_id = ? AND installation_id = ? AND observation_ref = ?"
                    ),
                    (new_state, new_dept, org_id, obs_inst_id, obs_ref),
                )
                rebuild_res = rebuild_org_attributions_in_tx(cur, self.db, org_id, dry_run=False, verify_only=False)
                affected = max(1, int(rebuild_res.get("updatedEvents") or 0) + 1)
                after_doc = {
                    "installationId": obs_inst_id,
                    "observationRef": obs_ref,
                    "resolutionState": new_state,
                    "resolvedDepartmentId": new_dept,
                    "bindingVersion": obs_bver,
                    "affectedEvents": len(aff_ev_ids),
                    "affectedRuns": len(aff_run_ids),
                }

            elif action == "revert_revision":
                rev_id = str(payload["targetId"])
                cur.execute(
                    self.db.adapt_sql("SELECT * FROM identity_revisions WHERE organization_id = ? AND revision_id = ?"),
                    (org_id, rev_id),
                )
                orig = _row_dict(cur.fetchone())
                if not orig:
                    raise IdentityError(404, "REVISION_NOT_FOUND", "未找到修订记录")
                if orig.get("reverted_by_revision_id"):
                    raise IdentityError(409, "REVISION_ALREADY_REVERTED", "该修订已被撤回，禁止重复撤回")
                orig_action = str(orig.get("action") or "")
                if orig_action not in ("bind_department", "review_department_observation"):
                    raise IdentityError(400, "UNSUPPORTED_REVERT_ACTION", f"操作 {orig_action} 不支持自动撤回")
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT revision_id FROM identity_revisions "
                        "WHERE organization_id = ? AND target_id = ? AND action = ? "
                        "AND revision_id != ? AND reverted_by_revision_id IS NULL AND created_at > ? "
                        "LIMIT 1"
                    ),
                    (org_id, str(orig["target_id"]), orig_action, rev_id, str(orig["created_at"])),
                )
                if cur.fetchone() is not None:
                    raise IdentityError(409, "REVISION_SUPERSEDED", "该目标存在更新的有效修订，请先撤回最新修订")
                if preview_only:
                    return {
                        "preview": True,
                        "action": action,
                        "targetId": rev_id,
                        "revertedAction": orig_action,
                        "affectedRows": 1,
                    }
                new_rev_id = f"rev_{uuid.uuid4().hex[:16]}"
                cur.execute(
                    self.db.adapt_sql("UPDATE identity_revisions SET reverted_by_revision_id = ? WHERE revision_id = ?"),
                    (new_rev_id, rev_id),
                )
                if orig_action == "bind_department":
                    bdoc = json.loads(str(orig["before_json"])) if orig.get("before_json") else {}
                    adoc = json.loads(str(orig["after_json"])) if orig.get("after_json") else {}
                    acct_id = str(orig["target_id"])
                    created_hid = adoc.get("createdHistoryId")
                    if created_hid:
                        cur.execute(
                            self.db.adapt_sql(
                                "UPDATE account_department_history "
                                "SET status = 'reverted', valid_to = valid_from, valid_to_us = valid_from_us, "
                                "reason_code = ?, revision = revision + 1 "
                                "WHERE organization_id = ? AND history_id = ?"
                            ),
                            (f"REVERTED_BY:{new_rev_id}", org_id, str(created_hid)),
                        )
                    elif adoc.get("departmentId"):
                        cur.execute(
                            self.db.adapt_sql(
                                "UPDATE account_department_history "
                                "SET status = 'reverted', valid_to = valid_from, valid_to_us = valid_from_us, "
                                "reason_code = ?, revision = revision + 1 "
                                "WHERE organization_id = ? AND account_id = ? AND department_id = ? "
                                "AND source = 'manual_resolution' AND status = 'active'"
                            ),
                            (f"REVERTED_BY:{new_rev_id}", org_id, acct_id, str(adoc["departmentId"])),
                        )
                    closed_hid = bdoc.get("closedHistoryId")
                    if closed_hid:
                        cur.execute(
                            self.db.adapt_sql(
                                "UPDATE account_department_history "
                                "SET valid_to = ?, valid_to_us = ?, revision = revision + 1 "
                                "WHERE organization_id = ? AND history_id = ? AND status = 'active'"
                            ),
                            (bdoc.get("closedPrevValidTo"), bdoc.get("closedPrevValidToUs"), org_id, str(closed_hid)),
                        )
                    elif adoc.get("effectiveFrom"):
                        cur.execute(
                            self.db.adapt_sql(
                                "UPDATE account_department_history "
                                "SET valid_to = NULL, valid_to_us = NULL, revision = revision + 1 "
                                "WHERE organization_id = ? AND account_id = ? AND valid_to = ? AND status = 'active'"
                            ),
                            (org_id, acct_id, str(adoc["effectiveFrom"])),
                        )
                    cur.execute(
                        self.db.adapt_sql(
                            "UPDATE telemetry_accounts SET current_business_department_id = ?, updated_at = ? "
                            "WHERE organization_id = ? AND account_id = ?"
                        ),
                        (bdoc.get("currentBusinessDepartmentId"), now_iso, org_id, acct_id),
                    )
                elif orig_action == "review_department_observation":
                    bdoc = json.loads(str(orig["before_json"])) if orig.get("before_json") else {}
                    if bdoc.get("installationId") and bdoc.get("observationRef"):
                        cur.execute(
                            self.db.adapt_sql(
                                "UPDATE department_observations SET resolution_state = ?, resolved_department_id = ? "
                                "WHERE organization_id = ? AND installation_id = ? AND observation_ref = ?"
                            ),
                            (
                                bdoc.get("resolutionState") or "pending_review",
                                bdoc.get("resolvedDepartmentId"),
                                org_id,
                                str(bdoc["installationId"]),
                                str(bdoc["observationRef"]),
                            ),
                        )
                        rebuild_org_attributions_in_tx(cur, self.db, org_id, dry_run=False, verify_only=False)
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

"""Repository layer handling idempotent persistence, projections, and analytical queries."""

from __future__ import annotations

import json
from collections import defaultdict
from typing import Any
from uuid import uuid4

from app.core.database import Database
from app.domain.analytics import classify_installation_status, compute_error_fingerprint, percentile, utc_now_iso
from app.schemas.telemetry import BaselineUpsert, TelemetryEventV1


def _row_to_dict(row: Any) -> dict[str, Any]:
    return dict(row) if row is not None else {}


class TelemetryRepository:
    def __init__(self, db: Database) -> None:
        self.db = db

    def ensure_org(self, org_id: str, name: str | None = None) -> None:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            sql = self.db.adapt_sql(
                "INSERT INTO organizations (organization_id, name, created_at) VALUES (?, ?, ?) "
                "ON CONFLICT (organization_id) DO NOTHING"
            )
            cur.execute(sql, (org_id, name or org_id, utc_now_iso()))

    def enroll_installation(
        self,
        installation_id: str,
        organization_id: str,
        department_id: str | None,
        credential_hash: str,
        extension_version: str,
        desktop_version: str | None,
        browser_major_version: int | None,
        compatibility_target: str | None,
    ) -> None:
        self.ensure_org(organization_id)
        now = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            existing_sql = self.db.adapt_sql("SELECT installation_id FROM installations WHERE installation_id = ?")
            cur.execute(existing_sql, (installation_id,))
            if cur.fetchone():
                upd = self.db.adapt_sql(
                    "UPDATE installations SET organization_id=?, department_id=?, credential_hash=?, "
                    "credential_revoked=0, extension_version=?, desktop_version=?, browser_major_version=?, "
                    "compatibility_target=? WHERE installation_id=?"
                )
                cur.execute(
                    upd,
                    (
                        organization_id,
                        department_id,
                        credential_hash,
                        extension_version,
                        desktop_version,
                        browser_major_version,
                        compatibility_target,
                        installation_id,
                    ),
                )
            else:
                ins = self.db.adapt_sql(
                    "INSERT INTO installations (installation_id, organization_id, department_id, extension_version, "
                    "desktop_version, browser_major_version, compatibility_target, credential_hash, credential_revoked, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)"
                )
                cur.execute(
                    ins,
                    (
                        installation_id,
                        organization_id,
                        department_id,
                        extension_version,
                        desktop_version,
                        browser_major_version,
                        compatibility_target,
                        credential_hash,
                        now,
                    ),
                )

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

    def ingest_events_atomic(
        self,
        batch_id: str,
        installation_id: str,
        organization_id: str,
        department_id: str | None,
        first_sequence: int,
        last_sequence: int,
        events: list[TelemetryEventV1],
        rejected_count: int,
    ) -> tuple[list[str], list[str]]:
        now = utc_now_iso()
        accepted: list[str] = []
        duplicates: list[str] = []

        with self.db.transaction() as conn:
            cur = conn.cursor()
            for ev in events:
                exists_sql = self.db.adapt_sql(
                    "SELECT event_id FROM telemetry_events WHERE event_id = ? OR (installation_id = ? AND sequence = ?)"
                )
                cur.execute(exists_sql, (ev.eventId, installation_id, ev.sequence))
                if cur.fetchone():
                    duplicates.append(ev.eventId)
                    continue

                ins_sql = self.db.adapt_sql(
                    "INSERT INTO telemetry_events ("
                    "event_id, organization_id, department_id, installation_id, sequence, schema_version, "
                    "event_type, event_class, severity, source, occurred_at, received_at, "
                    "extension_version, compatibility_target, pseudonymous_user_id, workflow_id, category_id, "
                    "run_id, attempt_id, trace_id, span_id, parent_span_id, step_id, capability_id, "
                    "outcome_status, duration_ms, error_code, error_category, certainty, side_effect_state, "
                    "metrics_json, attributes_json"
                    ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                )
                cur.execute(
                    ins_sql,
                    (
                        ev.eventId,
                        organization_id,
                        department_id or (ev.actor.departmentId if ev.actor else None),
                        installation_id,
                        ev.sequence,
                        ev.schemaVersion,
                        ev.eventType,
                        ev.eventClass,
                        ev.severity,
                        ev.source,
                        ev.occurredAt,
                        now,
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
                        ev.outcome.certainty if ev.outcome else None,
                        ev.outcome.sideEffectState if ev.outcome else None,
                        json.dumps(ev.metrics) if ev.metrics else None,
                        json.dumps(ev.attributes) if ev.attributes else None,
                    ),
                )
                accepted.append(ev.eventId)
                self._project_event(cur, ev, organization_id, department_id, installation_id, now)

            batch_sql = self.db.adapt_sql(
                "INSERT INTO telemetry_batches (batch_id, organization_id, installation_id, first_sequence, "
                "last_sequence, event_count, accepted_count, duplicate_count, rejected_count, received_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (batch_id) DO NOTHING"
            )
            cur.execute(
                batch_sql,
                (
                    batch_id,
                    organization_id,
                    installation_id,
                    first_sequence,
                    last_sequence,
                    len(events) + rejected_count,
                    len(accepted),
                    len(duplicates),
                    rejected_count,
                    now,
                ),
            )
            cur.execute(
                self.db.adapt_sql(
                    "UPDATE installations SET last_received_at = ?, last_sync_at = ?, last_sync_error = NULL "
                    "WHERE installation_id = ?"
                ),
                (now, now, installation_id),
            )
        return accepted, duplicates

    def _project_event(
        self,
        cur: Any,
        ev: TelemetryEventV1,
        organization_id: str,
        department_id: str | None,
        installation_id: str,
        now: str,
    ) -> None:
        if ev.workflow and ev.workflow.runId:
            run_id = ev.workflow.runId
            cur.execute(self.db.adapt_sql("SELECT * FROM workflow_runs WHERE run_id = ?"), (run_id,))
            existing = cur.fetchone()
            row = (
                _row_to_dict(existing)
                if existing
                else {
                    "run_id": run_id,
                    "organization_id": organization_id,
                    "department_id": department_id or (ev.actor.departmentId if ev.actor else None),
                    "installation_id": installation_id,
                    "workflow_id": ev.workflow.workflowId,
                    "category_id": ev.workflow.categoryId,
                    "trace_id": ev.trace.traceId if ev.trace else run_id,
                    "extension_version": ev.release.extensionVersion,
                    "pseudonymous_user_id": ev.actor.pseudonymousUserId if ev.actor else None,
                    "status": "started",
                    "started_at": ev.occurredAt,
                    "completed_at": None,
                    "duration_ms": None,
                    "item_detected": 0,
                    "item_processed": 0,
                    "item_verified": 0,
                    "item_failed": 0,
                    "item_skipped": 0,
                    "item_unknown": 0,
                    "error_count": 0,
                    "has_wal_pending": 0,
                    "data_complete": 0,
                    "updated_at": now,
                }
            )
            if ev.eventType.startswith("workflow.") and ev.outcome:
                row["status"] = ev.outcome.status
                if ev.outcome.status in {"success", "partial_success", "failed", "cancelled", "interrupted", "blocked"}:
                    row["completed_at"] = ev.occurredAt
                    row["data_complete"] = 1
                if ev.outcome.durationMs is not None:
                    row["duration_ms"] = ev.outcome.durationMs
            delta = int(ev.metrics.get("itemCount", 1)) if ev.metrics else 1
            if ev.eventType == "business.item.detected":
                row["item_detected"] = int(row["item_detected"] or 0) + delta
            elif ev.eventType == "business.item.processed":
                row["item_processed"] = int(row["item_processed"] or 0) + delta
            elif ev.eventType == "business.item.verified":
                row["item_verified"] = int(row["item_verified"] or 0) + delta
            elif ev.eventType == "business.item.failed":
                row["item_failed"] = int(row["item_failed"] or 0) + delta
            elif ev.eventType == "business.item.skipped":
                row["item_skipped"] = int(row["item_skipped"] or 0) + delta
            elif ev.eventType == "business.item.unknown":
                row["item_unknown"] = int(row["item_unknown"] or 0) + delta
            if ev.eventType == "wal.pending_verification":
                row["has_wal_pending"] = 1
            if ev.severity in {"error", "critical"}:
                row["error_count"] = int(row["error_count"] or 0) + 1
            row["updated_at"] = now

            if existing:
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE workflow_runs SET status=?, completed_at=?, duration_ms=?, "
                        "item_detected=?, item_processed=?, item_verified=?, item_failed=?, item_skipped=?, item_unknown=?, "
                        "error_count=?, has_wal_pending=?, data_complete=?, updated_at=? WHERE run_id=?"
                    ),
                    (
                        row["status"],
                        row["completed_at"],
                        row["duration_ms"],
                        row["item_detected"],
                        row["item_processed"],
                        row["item_verified"],
                        row["item_failed"],
                        row["item_skipped"],
                        row["item_unknown"],
                        row["error_count"],
                        row["has_wal_pending"],
                        row["data_complete"],
                        row["updated_at"],
                        run_id,
                    ),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO workflow_runs (run_id, organization_id, department_id, installation_id, "
                        "workflow_id, category_id, trace_id, extension_version, pseudonymous_user_id, status, "
                        "started_at, completed_at, duration_ms, item_detected, item_processed, item_verified, "
                        "item_failed, item_skipped, item_unknown, error_count, has_wal_pending, data_complete, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                    ),
                    (
                        row["run_id"],
                        row["organization_id"],
                        row["department_id"],
                        row["installation_id"],
                        row["workflow_id"],
                        row["category_id"],
                        row["trace_id"],
                        row["extension_version"],
                        row["pseudonymous_user_id"],
                        row["status"],
                        row["started_at"],
                        row["completed_at"],
                        row["duration_ms"],
                        row["item_detected"],
                        row["item_processed"],
                        row["item_verified"],
                        row["item_failed"],
                        row["item_skipped"],
                        row["item_unknown"],
                        row["error_count"],
                        row["has_wal_pending"],
                        row["data_complete"],
                        row["updated_at"],
                    ),
                )

        if ev.severity in {"error", "critical"} and ev.outcome and ev.outcome.errorCategory != "USER_CANCELLED":
            attrs = ev.attributes or {}
            wf_id = ev.workflow.workflowId if ev.workflow else "global"
            comp = str(attrs.get("componentId") or (ev.trace.capabilityId if ev.trace else None) or "unknown")
            stack_sig = str(attrs.get("stackSignature") or "none")
            fp = compute_error_fingerprint(wf_id, ev.outcome.errorCategory, ev.outcome.errorCode, comp, stack_sig)
            cur.execute(self.db.adapt_sql("SELECT * FROM error_fingerprints WHERE fingerprint = ?"), (fp,))
            ex = cur.fetchone()
            if ex:
                d = _row_to_dict(ex)
                insts = set(json.loads(d["affected_installations_json"] or "[]"))
                insts.add(installation_id)
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE error_fingerprints SET occurrence_count = occurrence_count + 1, "
                        "last_seen_at = ?, affected_installations_json = ?, primary_version = ? WHERE fingerprint = ?"
                    ),
                    (ev.occurredAt, json.dumps(sorted(insts)), ev.release.extensionVersion, fp),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO error_fingerprints (fingerprint, organization_id, workflow_id, error_category, "
                        "error_code, component_id, status, occurrence_count, first_seen_at, last_seen_at, "
                        "affected_installations_json, primary_version, sample_run_id, severity, recoverable) "
                        "VALUES (?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, ?, ?, ?, ?, ?)"
                    ),
                    (
                        fp,
                        organization_id,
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

    def rebuild_daily_metrics(self, organization_id: str) -> int:
        """Idempotent full recomputation of workflow_daily_metrics from raw events/runs (handles late arrivals)."""
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(self.db.adapt_sql("DELETE FROM workflow_daily_metrics WHERE organization_id = ?"), (organization_id,))
            cur.execute(
                self.db.adapt_sql("SELECT * FROM workflow_runs WHERE organization_id = ?"),
                (organization_id,),
            )
            runs = [_row_to_dict(r) for r in cur.fetchall()]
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
                date_key = str(run["started_at"])[:10]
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

    def get_overview_metrics(self, organization_id: str, department_id: str | None = None) -> dict[str, Any]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            if department_id:
                cur.execute(
                    self.db.adapt_sql("SELECT * FROM workflow_runs WHERE organization_id = ? AND department_id = ?"),
                    (organization_id, department_id),
                )
            else:
                cur.execute(
                    self.db.adapt_sql("SELECT * FROM workflow_runs WHERE organization_id = ?"),
                    (organization_id,),
                )
            runs = [_row_to_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql("SELECT * FROM installations WHERE organization_id = ?"),
                (organization_id,),
            )
            installations = [_row_to_dict(r) for r in cur.fetchall()]
            cur.execute(
                self.db.adapt_sql(
                    "SELECT * FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
                ),
                (organization_id,),
            )
            baselines = {_row_to_dict(r)["workflow_id"]: _row_to_dict(r) for r in cur.fetchall()}

        active_users = {r["pseudonymous_user_id"] for r in runs if r.get("pseudonymous_user_id")}
        verified = sum(int(r["item_verified"] or 0) for r in runs)
        failed = sum(int(r["item_failed"] or 0) for r in runs)
        unknown = sum(int(r["item_unknown"] or 0) for r in runs)
        denom = verified + failed
        success_rate = round(verified / denom, 4) if denom > 0 else None

        saved_seconds = 0.0
        for r in runs:
            bl = baselines.get(r["workflow_id"])
            if bl:
                saved_seconds += int(r["item_verified"] or 0) * float(bl["baseline_seconds_per_unit"])

        unsynced = sum(
            1
            for i in installations
            if classify_installation_status(i.get("last_received_at"), i.get("last_sync_error")) != "healthy"
        )
        latest_sync = max((i["last_received_at"] for i in installations if i.get("last_received_at")), default=None)

        return {
            "organizationId": organization_id,
            "totalRuns": len(runs),
            "activeUsers": len(active_users),
            "verifiedItems": verified,
            "failedItems": failed,
            "unknownItems": unknown,
            "confirmedSuccessRate": success_rate,
            "estimatedSavedHours": round(saved_seconds / 3600.0, 2) if baselines else None,
            "totalInstallations": len(installations),
            "unsyncedInstallations": unsynced,
            "lastDataSyncedAt": latest_sync,
        }

    def get_workflow_metrics(self, organization_id: str) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM workflow_runs WHERE organization_id = ?"),
                (organization_id,),
            )
            runs = [_row_to_dict(r) for r in cur.fetchall()]
        grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in runs:
            grouped[str(r["workflow_id"])].append(r)

        items: list[dict[str, Any]] = []
        for wf_id, rows in sorted(grouped.items()):
            durations = [float(r["duration_ms"]) for r in rows if r.get("duration_ms") is not None]
            verified = sum(int(r["item_verified"] or 0) for r in rows)
            failed = sum(int(r["item_failed"] or 0) for r in rows)
            unknown = sum(int(r["item_unknown"] or 0) for r in rows)
            denom = verified + failed
            items.append(
                {
                    "workflowId": wf_id,
                    "categoryId": rows[0].get("category_id") or "uncategorized",
                    "runCount": len(rows),
                    "activeUsers": len({r["pseudonymous_user_id"] for r in rows if r.get("pseudonymous_user_id")}),
                    "verifiedItems": verified,
                    "failedItems": failed,
                    "unknownItems": unknown,
                    "confirmedSuccessRate": round(verified / denom, 4) if denom > 0 else None,
                    "avgDurationMs": round(sum(durations) / len(durations), 1) if durations else 0.0,
                    "p50DurationMs": round(percentile(durations, 50), 1),
                    "p95DurationMs": round(percentile(durations, 95), 1),
                    "errorCount": sum(int(r["error_count"] or 0) for r in rows),
                }
            )
        return items

    def list_runs(
        self,
        organization_id: str,
        workflow_id: str | None = None,
        status: str | None = None,
        version: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        clauses = ["organization_id = ?"]
        params: list[Any] = [organization_id]
        if workflow_id:
            clauses.append("workflow_id = ?")
            params.append(workflow_id)
        if status:
            clauses.append("status = ?")
            params.append(status)
        if version:
            clauses.append("extension_version = ?")
            params.append(version)
        where = " AND ".join(clauses)
        safe_limit = max(1, min(limit, 200))
        safe_offset = max(0, offset)
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(self.db.adapt_sql(f"SELECT COUNT(*) AS cnt FROM workflow_runs WHERE {where}"), tuple(params))
            total = int(_row_to_dict(cur.fetchone()).get("cnt", 0))
            cur.execute(
                self.db.adapt_sql(f"SELECT * FROM workflow_runs WHERE {where} ORDER BY started_at DESC LIMIT ? OFFSET ?"),
                tuple([*params, safe_limit, safe_offset]),
            )
            items = [_row_to_dict(r) for r in cur.fetchall()]
        return {"total": total, "limit": safe_limit, "offset": safe_offset, "items": items}

    def get_run_spans(self, organization_id: str, run_id: str) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT event_id, event_type, severity, occurred_at, trace_id, span_id, parent_span_id, "
                    "step_id, capability_id, outcome_status, duration_ms, error_code, error_category, "
                    "side_effect_state, attributes_json FROM telemetry_events "
                    "WHERE organization_id = ? AND run_id = ? ORDER BY sequence ASC"
                ),
                (organization_id, run_id),
            )
            return [_row_to_dict(r) for r in cur.fetchall()]

    def list_errors(self, organization_id: str, status: str | None = None) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            if status:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT * FROM error_fingerprints WHERE organization_id = ? AND status = ? ORDER BY occurrence_count DESC"
                    ),
                    (organization_id, status),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT * FROM error_fingerprints WHERE organization_id = ? ORDER BY occurrence_count DESC"
                    ),
                    (organization_id,),
                )
            return [_row_to_dict(r) for r in cur.fetchall()]

    def update_error_status(self, organization_id: str, fingerprint: str, status: str) -> bool:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("UPDATE error_fingerprints SET status = ? WHERE organization_id = ? AND fingerprint = ?"),
                (status, organization_id, fingerprint),
            )
            return bool(cur.rowcount)

    def list_installations(self, organization_id: str) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM installations WHERE organization_id = ? ORDER BY created_at DESC"),
                (organization_id,),
            )
            rows = [_row_to_dict(r) for r in cur.fetchall()]
        for row in rows:
            row.pop("credential_hash", None)
            row["healthStatus"] = classify_installation_status(row.get("last_received_at"), row.get("last_sync_error"))
        return rows

    def upsert_baseline(self, organization_id: str, payload: BaselineUpsert) -> dict[str, Any]:
        baseline_id = f"bl_{uuid4().hex[:12]}"
        now = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO manual_efficiency_baselines (baseline_id, organization_id, workflow_id, business_unit, "
                    "baseline_seconds_per_unit, hourly_cost_cny, sample_size, measurement_method, confidence_level, "
                    "review_status, effective_from, effective_until, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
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
                    now,
                ),
            )
        return {"baselineId": baseline_id, **payload.model_dump(), "updatedAt": now}

    def list_baselines(self, organization_id: str) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM manual_efficiency_baselines WHERE organization_id = ? ORDER BY updated_at DESC"),
                (organization_id,),
            )
            return [_row_to_dict(r) for r in cur.fetchall()]

    def get_release_regressions(self, organization_id: str) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM workflow_runs WHERE organization_id = ?"),
                (organization_id,),
            )
            runs = [_row_to_dict(r) for r in cur.fetchall()]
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

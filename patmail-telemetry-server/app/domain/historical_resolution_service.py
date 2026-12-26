"""Controlled Historical Unknown-Identity Resolution Service (Phase 10.3-R5.2A A04).

Guarantees:
- Ordinary `reclassify` continues to skip `legacy_unknown`, `capture_unavailable`, `invalid_reference`.
- Historical resolution ONLY accepts a trusted historical catalog digest registered in
  `measurement_catalog_versions` (NEVER guesses from latest catalog or workflowId match alone).
- `preview()` is strictly read-only with respect to `telemetry_events` and business projections.
- `apply()` operates ONLY on the fixed `candidate_event_ids_json` captured at preview time
  (newly arrived events after preview are NEVER silently included), verifies expiry and
  `Idempotency-Key`, protects newer trusted `operationId` states from overwrite/double-counting,
  PRESERVES original `catalog_identity_state = 'legacy_unknown'`, rebuilds projections, and
  writes immutable audit records in a single DB transaction.
- `revoke()` safely reverts events belonging to `resolution_id` back to quarantined status,
  rebuilds projections to exact pre-apply totals, and records audit trails idempotently.
"""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

from app.core.database import Database
from app.domain.measurement_catalog import TrustedMeasurementCatalog, validate_catalog_candidate
from app.repositories.telemetry_repo import TelemetryRepository


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _iso(dt: datetime) -> str:
    return dt.isoformat().replace("+00:00", "Z")


def _parse_iso(raw: str) -> datetime:
    return datetime.fromisoformat(raw.replace("Z", "+00:00"))


def _row_dict(row: Any) -> dict[str, Any]:
    return dict(row) if hasattr(row, "keys") else dict(row)


class HistoricalResolutionError(RuntimeError):
    """Domain error carrying HTTP status code and structured error code."""

    def __init__(self, status_code: int, error_code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.error_code = error_code
        self.message = message


class HistoricalResolutionService:
    def __init__(self, db: Database, repo: TelemetryRepository) -> None:
        self.db = db
        self.repo = repo

    def _load_trusted_historical_catalog(self, digest: str) -> tuple[TrustedMeasurementCatalog, str]:
        if not digest or not digest.strip():
            raise HistoricalResolutionError(400, "MISSING_CATALOG_DIGEST", "historicalCatalogDigest is required")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT catalog_version, catalog_json FROM measurement_catalog_versions WHERE content_digest = ?"
                ),
                (digest.strip(),),
            )
            row = cur.fetchone()
        if row is None:
            raise HistoricalResolutionError(
                404,
                "UNTRUSTED_HISTORICAL_CATALOG",
                f"Historical catalog digest not found in trusted registry: {digest}",
            )
        d = _row_dict(row)
        raw_json = str(d["catalog_json"])
        snap = validate_catalog_candidate(json.loads(raw_json), verify_digest=True)
        if snap.content_digest != digest.strip():
            raise HistoricalResolutionError(
                409,
                "HISTORICAL_CATALOG_DIGEST_MISMATCH",
                "Stored historical catalog digest verification failed",
            )
        return TrustedMeasurementCatalog.from_snapshot(snap, 0), snap.catalog_version

    def _current_catalog_revision(self) -> int:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute("SELECT revision FROM measurement_catalog_state WHERE id = 'singleton'")
            row = cur.fetchone()
            return int(_row_dict(row)["revision"]) if row is not None else 0

    @staticmethod
    def _scope_digest(organization_id: str, catalog_digest: str, event_ids: list[str]) -> str:
        canonical = json.dumps(
            {
                "organizationId": organization_id,
                "historicalCatalogDigest": catalog_digest,
                "candidateEventIds": sorted(event_ids),
            },
            sort_keys=True,
            separators=(",", ":"),
        )
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def _has_newer_trusted_operation(
        self, cur: Any, organization_id: str, installation_id: str, workflow_id: str, op_id: str, metric_id: str
    ) -> bool:
        cur.execute(
            self.db.adapt_sql(
                "SELECT 1 FROM telemetry_events "
                "WHERE organization_id = ? AND installation_id = ? AND workflow_id = ? "
                "AND operation_id = ? AND metric_id = ? "
                "AND COALESCE(measurement_eligible, 0) = 1 "
                "AND COALESCE(catalog_identity_state, 'known') = 'known' "
                "LIMIT 1"
            ),
            (organization_id, installation_id, workflow_id, op_id, metric_id),
        )
        return cur.fetchone() is not None

    def preview(
        self,
        *,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        historical_catalog_digest: str,
        reason: str,
        workflow_id: str | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
        limit: int = 500,
        ttl_minutes: int = 30,
    ) -> dict[str, Any]:
        if not reason or not reason.strip():
            raise HistoricalResolutionError(400, "REASON_REQUIRED", "reason is required for historical resolution")
        hist_cat, hist_version = self._load_trusted_historical_catalog(historical_catalog_digest)
        catalog_rev = self._current_catalog_revision()
        now = _utc_now()
        expires_at = now + timedelta(minutes=max(1, min(ttl_minutes, 1440)))
        resolution_id = f"hres_{uuid4().hex[:16]}"

        clauses = [
            "organization_id = ?",
            "event_type LIKE ?",
            "catalog_identity_state = ?",
            "COALESCE(measurement_eligible, 0) = 0",
        ]
        params: list[Any] = [organization_id, "business.item.%", "legacy_unknown"]
        if workflow_id:
            clauses.append("workflow_id = ?")
            params.append(workflow_id)
        if date_from:
            clauses.append("occurred_at >= ?")
            params.append(date_from)
        if date_to:
            clauses.append("occurred_at <= ?")
            params.append(date_to)
        sql = (
            "SELECT event_id, installation_id, workflow_id, event_type, metrics_json, attributes_json, occurred_at "
            f"FROM telemetry_events WHERE {' AND '.join(clauses)} ORDER BY occurred_at ASC, event_id ASC LIMIT ?"
        )
        params.append(max(1, min(limit, 5000)))

        candidate_ids: list[str] = []
        eligible_count = 0
        skipped_count = 0
        delta_by_key: dict[str, int] = {}
        skip_reasons: dict[str, int] = {}

        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(self.db.adapt_sql(sql), tuple(params))
            rows = [_row_dict(r) for r in cur.fetchall()]
            for r in rows:
                ev_id = str(r["event_id"])
                metrics = json.loads(str(r["metrics_json"])) if r.get("metrics_json") else None
                attrs = json.loads(str(r["attributes_json"])) if r.get("attributes_json") else None
                res = hist_cat.validate_business_event(
                    event_type=str(r["event_type"]),
                    workflow_id=str(r["workflow_id"]) if r.get("workflow_id") else None,
                    metrics=metrics,
                    attributes=attrs,
                    catalog_version=hist_version,
                    catalog_digest=historical_catalog_digest.strip(),
                    catalog_identity_state="known",
                )
                if not res.ok or not res.eligible_for_business_projection:
                    skipped_count += 1
                    key = str(res.error_code or res.classification or "not_eligible")
                    skip_reasons[key] = skip_reasons.get(key, 0) + 1
                    continue
                ev_attrs = attrs or {}
                wf = str(r["workflow_id"] or "unknown")
                op_id = str(ev_attrs.get("operationId") or ev_attrs.get("businessItemId") or ev_id)
                m_id = str(res.normalized_metric_id or ev_attrs.get("metricId") or "default")
                if self._has_newer_trusted_operation(cur, organization_id, str(r["installation_id"]), wf, op_id, m_id):
                    skipped_count += 1
                    skip_reasons["conflict_newer_trusted_operation"] = skip_reasons.get("conflict_newer_trusted_operation", 0) + 1
                    continue
                candidate_ids.append(ev_id)
                eligible_count += 1
                outcome = str(r["event_type"]).split(".", 2)[2].lower()
                d_key = f"{wf}::{m_id}::{outcome}"
                delta_by_key[d_key] = delta_by_key.get(d_key, 0) + int((metrics or {}).get("itemCount", 1))

            scope_digest = self._scope_digest(organization_id, historical_catalog_digest.strip(), candidate_ids)
            estimated_delta = {"byMetricOutcome": delta_by_key, "skipReasons": skip_reasons}
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO historical_resolution_batches "
                    "(resolution_id, organization_id, status, source_state, workflow_id, "
                    "historical_catalog_digest, historical_catalog_version, scope_digest, "
                    "candidate_event_ids_json, matched_events, eligible_events, skipped_events, "
                    "estimated_delta_json, catalog_revision, idempotency_key, reason, created_by, "
                    "expires_at, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    resolution_id,
                    organization_id,
                    "previewed",
                    "legacy_unknown",
                    workflow_id,
                    historical_catalog_digest.strip(),
                    hist_version,
                    scope_digest,
                    json.dumps(candidate_ids),
                    len(rows),
                    eligible_count,
                    skipped_count,
                    json.dumps(estimated_delta, ensure_ascii=False),
                    catalog_rev,
                    None,
                    reason.strip(),
                    actor_id,
                    _iso(expires_at),
                    _iso(now),
                ),
            )
            self._write_security_audit(
                cur,
                organization_id=organization_id,
                actor_id=actor_id,
                actor_role=actor_role,
                action="historical_resolution.preview",
                target=resolution_id,
                outcome=f"ok:eligible={eligible_count},skipped={skipped_count}",
                created_at=_iso(now),
            )

        return self.inspect(resolution_id, organization_id)

    def apply(
        self,
        *,
        resolution_id: str,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        idempotency_key: str,
        reason: str | None = None,
    ) -> dict[str, Any]:
        if not idempotency_key or not idempotency_key.strip():
            raise HistoricalResolutionError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key is required for apply")
        idem = idempotency_key.strip()
        now = _utc_now()
        now_iso = _iso(now)

        with self.db.transaction() as conn:
            cur = conn.cursor()
            lock_suffix = " FOR UPDATE" if self.db.is_postgres else ""
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT * FROM historical_resolution_batches WHERE resolution_id = ? AND organization_id = ?{lock_suffix}"
                ),
                (resolution_id, organization_id),
            )
            row = cur.fetchone()
            if row is None:
                raise HistoricalResolutionError(404, "RESOLUTION_NOT_FOUND", f"Resolution batch not found: {resolution_id}")
            batch = _row_dict(row)
            status = str(batch["status"])
            if status == "applied":
                if str(batch.get("idempotency_key") or "") == idem:
                    result = self._format_batch(batch)
                    result["idempotentReplay"] = True
                    return result
                raise HistoricalResolutionError(409, "ALREADY_APPLIED", "Resolution batch already applied with a different key")
            if status != "previewed":
                raise HistoricalResolutionError(409, "INVALID_BATCH_STATUS", f"Cannot apply batch in status '{status}'")
            if now > _parse_iso(str(batch["expires_at"])):
                cur.execute(
                    self.db.adapt_sql("UPDATE historical_resolution_batches SET status = 'expired' WHERE resolution_id = ?"),
                    (resolution_id,),
                )
                raise HistoricalResolutionError(409, "PREVIEW_EXPIRED", "Resolution preview has expired; run a new preview")

            hist_digest = str(batch["historical_catalog_digest"])
            hist_version = str(batch["historical_catalog_version"])
            cur.execute(
                self.db.adapt_sql("SELECT catalog_json FROM measurement_catalog_versions WHERE content_digest = ?"),
                (hist_digest,),
            )
            cat_row = cur.fetchone()
            if cat_row is None:
                raise HistoricalResolutionError(404, "UNTRUSTED_HISTORICAL_CATALOG", "Historical catalog no longer available")
            snap = validate_catalog_candidate(json.loads(str(_row_dict(cat_row)["catalog_json"])), verify_digest=True)
            hist_cat = TrustedMeasurementCatalog.from_snapshot(snap, 0)

            candidate_ids: list[str] = json.loads(str(batch["candidate_event_ids_json"]))
            applied_count = 0
            skipped_conflict = 0
            touched_ops: set[tuple[str, str, str, str, str]] = set()

            for ev_id in candidate_ids:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT event_id, installation_id, workflow_id, event_type, metrics_json, attributes_json, "
                        "catalog_identity_state, measurement_eligible "
                        "FROM telemetry_events WHERE event_id = ? AND organization_id = ?"
                    ),
                    (ev_id, organization_id),
                )
                erow = cur.fetchone()
                if erow is None:
                    skipped_conflict += 1
                    continue
                ev = _row_dict(erow)
                if str(ev.get("catalog_identity_state") or "") != "legacy_unknown":
                    skipped_conflict += 1
                    continue
                if int(ev.get("measurement_eligible") or 0) == 1:
                    skipped_conflict += 1
                    continue
                metrics = json.loads(str(ev["metrics_json"])) if ev.get("metrics_json") else None
                attrs = json.loads(str(ev["attributes_json"])) if ev.get("attributes_json") else None
                res = hist_cat.validate_business_event(
                    event_type=str(ev["event_type"]),
                    workflow_id=str(ev["workflow_id"]) if ev.get("workflow_id") else None,
                    metrics=metrics,
                    attributes=attrs,
                    catalog_version=hist_version,
                    catalog_digest=hist_digest,
                    catalog_identity_state="known",
                )
                if not res.ok or not res.eligible_for_business_projection:
                    skipped_conflict += 1
                    continue
                ev_attrs = attrs or {}
                wf = str(ev["workflow_id"] or "unknown")
                inst_id = str(ev["installation_id"])
                op_id = str(ev_attrs.get("operationId") or ev_attrs.get("businessItemId") or ev_id)
                m_id = str(res.normalized_metric_id or ev_attrs.get("metricId") or "default")
                if self._has_newer_trusted_operation(cur, organization_id, inst_id, wf, op_id, m_id):
                    skipped_conflict += 1
                    continue
                b_unit = str(res.normalized_business_unit or ev_attrs.get("businessUnit") or "unknown_unit")
                mv = res.normalized_measurement_version
                if mv is None and ev_attrs.get("measurementVersion") is not None:
                    mv = int(ev_attrs["measurementVersion"])

                # STRICTLY preserve catalog_identity_state = 'legacy_unknown'!
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE telemetry_events SET "
                        "measurement_classification = ?, measurement_eligible = 1, "
                        "metric_id = ?, business_unit = ?, measurement_version = ?, "
                        "resolution_id = ?, resolved_catalog_version = ?, resolved_catalog_digest = ?, "
                        "resolution_source = ?, resolved_at = ?, resolved_by = ? "
                        "WHERE event_id = ? AND organization_id = ?"
                    ),
                    (
                        "resolved_historical",
                        m_id,
                        b_unit,
                        mv,
                        resolution_id,
                        hist_version,
                        hist_digest,
                        "historical_resolution",
                        now_iso,
                        actor_id,
                        ev_id,
                        organization_id,
                    ),
                )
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
                        ev_id,
                        "historical_contract_required",
                        "resolved_historical",
                        hist_version,
                        hist_digest,
                        f"historical_resolution:{resolution_id}",
                        actor_id,
                        now_iso,
                    ),
                )
                touched_ops.add((organization_id, inst_id, wf, op_id, m_id))
                applied_count += 1

            for org_id, inst_id, wf_id, op_id, m_id in sorted(touched_ops):
                self.repo._rebuild_operation_projection(cur, org_id, inst_id, wf_id, op_id, m_id, now_iso)

            cur.execute(
                self.db.adapt_sql(
                    "UPDATE historical_resolution_batches SET "
                    "status = 'applied', idempotency_key = ?, applied_by = ?, applied_at = ?, "
                    "eligible_events = ?, skipped_events = skipped_events + ? "
                    "WHERE resolution_id = ? AND organization_id = ?"
                ),
                (idem, actor_id, now_iso, applied_count, skipped_conflict, resolution_id, organization_id),
            )
            self._write_security_audit(
                cur,
                organization_id=organization_id,
                actor_id=actor_id,
                actor_role=actor_role,
                action="historical_resolution.apply",
                target=resolution_id,
                outcome=f"ok:applied={applied_count},conflict_skipped={skipped_conflict}",
                created_at=now_iso,
            )

        out = self.inspect(resolution_id, organization_id)
        out["idempotentReplay"] = False
        return out

    def inspect(self, resolution_id: str, organization_id: str) -> dict[str, Any]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM historical_resolution_batches WHERE resolution_id = ? AND organization_id = ?"),
                (resolution_id, organization_id),
            )
            row = cur.fetchone()
        if row is None:
            raise HistoricalResolutionError(404, "RESOLUTION_NOT_FOUND", f"Resolution batch not found: {resolution_id}")
        return self._format_batch(_row_dict(row))

    def revoke(
        self,
        *,
        resolution_id: str,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        reason: str,
    ) -> dict[str, Any]:
        now_iso = _iso(_utc_now())
        with self.db.transaction() as conn:
            cur = conn.cursor()
            lock_suffix = " FOR UPDATE" if self.db.is_postgres else ""
            cur.execute(
                self.db.adapt_sql(
                    f"SELECT * FROM historical_resolution_batches WHERE resolution_id = ? AND organization_id = ?{lock_suffix}"
                ),
                (resolution_id, organization_id),
            )
            row = cur.fetchone()
            if row is None:
                raise HistoricalResolutionError(404, "RESOLUTION_NOT_FOUND", f"Resolution batch not found: {resolution_id}")
            batch = _row_dict(row)
            if str(batch["status"]) == "revoked":
                result = self._format_batch(batch)
                result["idempotentReplay"] = True
                return result
            if str(batch["status"]) != "applied":
                raise HistoricalResolutionError(409, "INVALID_BATCH_STATUS", f"Cannot revoke batch in status '{batch['status']}'")

            cur.execute(
                self.db.adapt_sql(
                    "SELECT event_id, installation_id, workflow_id, operation_id, metric_id "
                    "FROM telemetry_events WHERE resolution_id = ? AND organization_id = ?"
                ),
                (resolution_id, organization_id),
            )
            ev_rows = [_row_dict(r) for r in cur.fetchall()]
            touched_ops: set[tuple[str, str, str, str, str]] = set()
            for ev in ev_rows:
                touched_ops.add(
                    (
                        organization_id,
                        str(ev["installation_id"]),
                        str(ev["workflow_id"] or "unknown"),
                        str(ev["operation_id"] or ev["event_id"]),
                        str(ev["metric_id"] or "default"),
                    )
                )
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE telemetry_events SET "
                        "measurement_classification = ?, measurement_eligible = 0, "
                        "resolution_id = NULL, resolved_catalog_version = NULL, "
                        "resolved_catalog_digest = NULL, resolution_source = NULL, "
                        "resolved_at = NULL, resolved_by = NULL "
                        "WHERE event_id = ? AND organization_id = ?"
                    ),
                    ("historical_contract_required", ev["event_id"], organization_id),
                )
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
                        str(ev["event_id"]),
                        "resolved_historical",
                        "historical_contract_required",
                        None,
                        None,
                        f"historical_resolution_revoke:{resolution_id}",
                        actor_id,
                        now_iso,
                    ),
                )

            for org_id, inst_id, wf_id, op_id, m_id in sorted(touched_ops):
                self.repo._rebuild_operation_projection(cur, org_id, inst_id, wf_id, op_id, m_id, now_iso)

            cur.execute(
                self.db.adapt_sql(
                    "UPDATE historical_resolution_batches SET "
                    "status = 'revoked', revoked_by = ?, revoke_reason = ?, revoked_at = ? "
                    "WHERE resolution_id = ? AND organization_id = ?"
                ),
                (actor_id, reason.strip() or "revoked", now_iso, resolution_id, organization_id),
            )
            self._write_security_audit(
                cur,
                organization_id=organization_id,
                actor_id=actor_id,
                actor_role=actor_role,
                action="historical_resolution.revoke",
                target=resolution_id,
                outcome=f"ok:reverted={len(ev_rows)}",
                created_at=now_iso,
            )

        out = self.inspect(resolution_id, organization_id)
        out["idempotentReplay"] = False
        return out

    def _write_security_audit(
        self,
        cur: Any,
        *,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        action: str,
        target: str,
        outcome: str,
        created_at: str,
    ) -> None:
        cur.execute(
            self.db.adapt_sql(
                "INSERT INTO security_audit_logs (audit_id, organization_id, actor_id, actor_role, action, "
                "target_resource, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            ),
            (f"aud_{uuid4().hex[:12]}", organization_id, actor_id, actor_role, action, target, outcome, created_at),
        )

    @staticmethod
    def _format_batch(batch: dict[str, Any]) -> dict[str, Any]:
        return {
            "resolutionId": batch["resolution_id"],
            "organizationId": batch["organization_id"],
            "status": batch["status"],
            "sourceState": batch["source_state"],
            "workflowId": batch.get("workflow_id"),
            "historicalCatalogDigest": batch["historical_catalog_digest"],
            "historicalCatalogVersion": batch["historical_catalog_version"],
            "scopeDigest": batch["scope_digest"],
            "candidateEventIds": json.loads(str(batch["candidate_event_ids_json"])),
            "matchedEvents": int(batch["matched_events"]),
            "eligibleEvents": int(batch["eligible_events"]),
            "skippedEvents": int(batch["skipped_events"]),
            "estimatedDelta": json.loads(str(batch["estimated_delta_json"])),
            "catalogRevision": int(batch["catalog_revision"]),
            "reason": batch["reason"],
            "createdBy": batch["created_by"],
            "appliedBy": batch.get("applied_by"),
            "revokedBy": batch.get("revoked_by"),
            "revokeReason": batch.get("revoke_reason"),
            "expiresAt": batch["expires_at"],
            "createdAt": batch["created_at"],
            "appliedAt": batch.get("applied_at"),
            "revokedAt": batch.get("revoked_at"),
        }

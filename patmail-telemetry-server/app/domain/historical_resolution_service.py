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
from app.domain.catalog_service import CatalogIntegrityError, CatalogVersionNotFoundError, MeasurementCatalogService
from app.domain.measurement_catalog import TrustedMeasurementCatalog
from app.domain.timestamps import parse_rfc3339_utc, validate_filter_range
from app.repositories.telemetry_repo import TelemetryRepository, _is_event_eligible, resolve_effective_operation_outcome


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
    def __init__(
        self,
        db: Database,
        repo: TelemetryRepository,
        catalog_service: MeasurementCatalogService | None = None,
    ) -> None:
        self.db = db
        self.repo = repo
        self.catalog_service: MeasurementCatalogService = (
            catalog_service if catalog_service is not None else MeasurementCatalogService(db, repo)
        )

    def _ensure_catalog_authority_on_cursor(self, cur: Any) -> int:
        auth = self.catalog_service.inspect_authority_on_cursor(cur)
        if auth.state != "consistent" or auth.db_rev is None:
            raise HistoricalResolutionError(
                503,
                "CATALOG_UNAVAILABLE",
                f"Authoritative measurement catalog inconsistent ({auth.error_code or auth.state})",
            )
        return auth.db_rev

    def _load_trusted_historical_catalog(self, digest: str) -> tuple[TrustedMeasurementCatalog, str]:
        if not digest or not digest.strip():
            raise HistoricalResolutionError(400, "MISSING_CATALOG_DIGEST", "historicalCatalogDigest is required")
        target = digest.strip()
        with self.db.transaction() as conn:
            cur = conn.cursor()
            try:
                snap = self.catalog_service.load_verified_version_on_cursor(cur, target)
            except CatalogVersionNotFoundError as exc:
                raise HistoricalResolutionError(
                    404,
                    "UNTRUSTED_HISTORICAL_CATALOG",
                    f"Historical catalog digest not found in trusted registry: {digest}",
                ) from exc
            except CatalogIntegrityError as exc:
                code = "HISTORICAL_CATALOG_DIGEST_MISMATCH" if exc.error_code == "CATALOG_DIGEST_MISMATCH" else exc.error_code
                raise HistoricalResolutionError(409, code, str(exc)) from exc
        return TrustedMeasurementCatalog.from_snapshot(snap, 0), snap.catalog_version

    def _current_catalog_revision(self) -> int:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute("SELECT revision FROM measurement_catalog_state WHERE id = 'singleton'")
            row = cur.fetchone()
            return int(_row_dict(row)["revision"]) if row is not None else 0

    @staticmethod
    def _scope_digest(
        organization_id: str,
        catalog_digest: str,
        event_ids: list[str],
        *,
        source_state: str = "legacy_unknown",
        workflow_id: str | None = None,
        installation_ids: list[str] | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
        catalog_revision: int = 0,
        mapping_rule_id: str | None = None,
        mapping_rule_version: str | None = None,
    ) -> str:
        canonical = json.dumps(
            {
                "organizationId": organization_id,
                "sourceState": source_state,
                "workflowId": workflow_id,
                "installationIds": sorted(set(installation_ids)) if installation_ids is not None else None,
                "from": date_from,
                "to": date_to,
                "historicalCatalogDigest": catalog_digest,
                "catalogRevision": int(catalog_revision),
                "mappingRuleId": mapping_rule_id,
                "mappingRuleVersion": mapping_rule_version,
                "candidateEventIds": sorted(event_ids),
            },
            sort_keys=True,
            separators=(",", ":"),
        )
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    @staticmethod
    def _is_unique_violation(exc: Exception) -> bool:
        msg = str(exc).lower()
        return "unique constraint" in msg or "duplicate key" in msg or "idx_hist_res_org_idem" in msg

    @staticmethod
    def _validate_date_range(date_from: str | None, date_to: str | None) -> tuple[str | None, str | None, int | None, int | None]:
        try:
            return validate_filter_range(date_from, date_to)
        except ValueError as exc:
            raise HistoricalResolutionError(400, "INVALID_RESOLUTION_FILTER", str(exc)) from exc

    def _validate_installation_ids(self, cur: Any, organization_id: str, installation_ids: list[str] | None) -> list[str] | None:
        if installation_ids is None:
            return None
        normalized = sorted({str(i).strip() for i in installation_ids if str(i).strip()})
        if not normalized:
            return []
        placeholders = ",".join("?" for _ in normalized)
        cur.execute(
            self.db.adapt_sql(
                f"SELECT installation_id, organization_id FROM installations WHERE installation_id IN ({placeholders})"
            ),
            tuple(normalized),
        )
        for row in cur.fetchall():
            d = _row_dict(row)
            if str(d["organization_id"]) != organization_id:
                raise HistoricalResolutionError(
                    403,
                    "RESOLUTION_FORBIDDEN",
                    f"Installation '{d['installation_id']}' does not belong to current organization",
                )
        return normalized

    def _load_op_observations(
        self,
        cur: Any,
        organization_id: str,
        installation_id: str,
        workflow_id: str,
        op_id: str,
        metric_id: str,
        *,
        extra_events: list[dict[str, Any]] | None = None,
    ) -> tuple[str | None, int, list[tuple[str, str, int]]]:
        cur.execute(
            self.db.adapt_sql(
                "SELECT event_id, event_type, occurred_at, sequence, certainty, metrics_json, "
                "measurement_classification, measurement_eligible "
                "FROM telemetry_events "
                "WHERE organization_id = ? AND installation_id = ? AND workflow_id = ? "
                "AND operation_id = ? AND metric_id = ? "
                "ORDER BY occurred_at ASC, sequence ASC, event_id ASC"
            ),
            (organization_id, installation_id, workflow_id, op_id, metric_id),
        )
        seen_ids: set[str] = set()
        combined: list[dict[str, Any]] = []
        for raw in cur.fetchall():
            r = _row_dict(raw)
            if _is_event_eligible(r):
                seen_ids.add(str(r["event_id"]))
                combined.append(r)
        if extra_events:
            for ev in extra_events:
                eid = str(ev["event_id"])
                if eid not in seen_ids:
                    seen_ids.add(eid)
                    combined.append(ev)
        combined.sort(key=lambda x: (str(x.get("occurred_at") or ""), int(x.get("sequence") or 0), str(x.get("event_id") or "")))
        if not combined:
            return None, 0, []
        obs: list[tuple[str, str, int]] = []
        for r in combined:
            kind = str(r["event_type"]).split(".", 2)[2].lower()
            metrics = r.get("_metrics")
            if metrics is None:
                metrics = json.loads(str(r["metrics_json"])) if r.get("metrics_json") else {}
            obs.append((kind, str(r.get("certainty") or ""), int((metrics or {}).get("itemCount", 1))))
        eff_outcome, _eff_cert, item_count, _att, _fail_att = resolve_effective_operation_outcome(obs)
        return eff_outcome, int(item_count), obs

    def _has_newer_trusted_operation(
        self,
        cur: Any,
        organization_id: str,
        installation_id: str,
        workflow_id: str,
        op_id: str,
        metric_id: str,
        *,
        candidate_occurred_at: str | None = None,
    ) -> bool:
        cur.execute(
            self.db.adapt_sql(
                "SELECT event_type, occurred_at FROM telemetry_events "
                "WHERE organization_id = ? AND installation_id = ? AND workflow_id = ? "
                "AND operation_id = ? AND metric_id = ? "
                "AND COALESCE(measurement_eligible, 0) = 1 "
                "AND COALESCE(catalog_identity_state, 'known') = 'known'"
            ),
            (organization_id, installation_id, workflow_id, op_id, metric_id),
        )
        rows = cur.fetchall()
        if not rows:
            return False
        cand_dt: datetime | None = None
        if candidate_occurred_at:
            cand_dt, _c, _us = parse_rfc3339_utc(candidate_occurred_at)
        for row in rows:
            d = _row_dict(row)
            if str(d["event_type"]).lower() == "business.item.verified":
                return True
            if cand_dt is None:
                return True
            try:
                ev_dt, _ec, _eus = parse_rfc3339_utc(str(d["occurred_at"]))
            except ValueError:
                continue
            if ev_dt >= cand_dt:
                return True
        return False

    @staticmethod
    def build_preview_candidate_query(
        organization_id: str,
        *,
        source_state: str = "legacy_unknown",
        workflow_id: str | None = None,
        norm_inst_ids: list[str] | None = None,
        from_us: int | None = None,
        to_us: int | None = None,
        limit: int = 500,
    ) -> tuple[str, list[Any]]:
        """Build the exact read-only candidate SQL & bound params used by preview() (reused by AC1172 EXPLAIN)."""
        scope_clauses = [
            "organization_id = ?",
            "event_type LIKE ?",
            "catalog_identity_state = ?",
            "COALESCE(measurement_eligible, 0) = 0",
        ]
        scope_params: list[Any] = [organization_id, "business.item.%", source_state]
        if workflow_id:
            scope_clauses.append("workflow_id = ?")
            scope_params.append(workflow_id)
        if norm_inst_ids is not None:
            placeholders = ",".join("?" for _ in norm_inst_ids)
            scope_clauses.append(f"installation_id IN ({placeholders})")
            scope_params.extend(norm_inst_ids)
        clauses = [*scope_clauses, "occurred_at_us IS NOT NULL"]
        params = list(scope_params)
        if from_us is not None:
            clauses.append("occurred_at_us >= ?")
            params.append(from_us)
        if to_us is not None:
            clauses.append("occurred_at_us <= ?")
            params.append(to_us)
        bounded_limit = max(1, min(limit, 5000))
        sql = (
            "SELECT event_id, installation_id, workflow_id, event_type, sequence, certainty, "
            "metrics_json, attributes_json, occurred_at, occurred_at_us "
            f"FROM telemetry_events WHERE {' AND '.join(clauses)} "
            "ORDER BY occurred_at_us ASC, event_id ASC LIMIT ?"
        )
        params.append(bounded_limit)
        return sql, params

    def preview(
        self,
        *,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        historical_catalog_digest: str,
        reason: str,
        source_state: str = "legacy_unknown",
        workflow_id: str | None = None,
        installation_ids: list[str] | None = None,
        date_from: str | None = None,
        date_to: str | None = None,
        limit: int = 500,
        ttl_minutes: int = 30,
        resolution_source: str | None = None,
        resolution_evidence_ref: str | None = None,
        mapping_rule_id: str | None = None,
        mapping_rule_version: str | None = None,
    ) -> dict[str, Any]:
        if not reason or not reason.strip():
            raise HistoricalResolutionError(400, "REASON_REQUIRED", "reason is required for historical resolution")
        norm_from, norm_to, from_us, to_us = self._validate_date_range(date_from, date_to)
        hist_cat, hist_version = self._load_trusted_historical_catalog(historical_catalog_digest)
        now = _utc_now()
        expires_at = now + timedelta(minutes=max(1, min(ttl_minutes, 1440)))
        resolution_id = f"hres_{uuid4().hex[:16]}"

        candidate_ids: list[str] = []
        eligible_count = 0
        skipped_count = 0
        matched_count = 0
        excluded_invalid_ts_count = 0
        skip_reasons: dict[str, int] = {}
        op_candidates: dict[tuple[str, str, str, str, str], list[dict[str, Any]]] = {}

        with self.db.transaction() as conn:
            cur = conn.cursor()
            catalog_rev = self._ensure_catalog_authority_on_cursor(cur)
            norm_inst_ids = self._validate_installation_ids(cur, organization_id, installation_ids)

            if norm_inst_ids is not None and len(norm_inst_ids) == 0:
                rows: list[dict[str, Any]] = []
            else:
                scope_clauses = [
                    "organization_id = ?",
                    "event_type LIKE ?",
                    "catalog_identity_state = ?",
                    "COALESCE(measurement_eligible, 0) = 0",
                ]
                scope_params: list[Any] = [organization_id, "business.item.%", source_state]
                if workflow_id:
                    scope_clauses.append("workflow_id = ?")
                    scope_params.append(workflow_id)
                if norm_inst_ids is not None:
                    placeholders = ",".join("?" for _ in norm_inst_ids)
                    scope_clauses.append(f"installation_id IN ({placeholders})")
                    scope_params.extend(norm_inst_ids)

                # Count legacy rows with unparseable/missing timestamps in this scope without crashing.
                cur.execute(
                    self.db.adapt_sql(
                        f"SELECT COUNT(*) AS cnt FROM telemetry_events "
                        f"WHERE {' AND '.join(scope_clauses)} AND occurred_at_us IS NULL"
                    ),
                    tuple(scope_params),
                )
                inv_row = cur.fetchone()
                excluded_invalid_ts_count = int(_row_dict(inv_row)["cnt"]) if inv_row is not None else 0

                sql, params = self.build_preview_candidate_query(
                    organization_id,
                    source_state=source_state,
                    workflow_id=workflow_id,
                    norm_inst_ids=norm_inst_ids,
                    from_us=from_us,
                    to_us=to_us,
                    limit=limit,
                )
                cur.execute(self.db.adapt_sql(sql), tuple(params))
                rows = [_row_dict(r) for r in cur.fetchall()]

            matched_count = len(rows)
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
                inst_id = str(r["installation_id"])
                op_id = str(ev_attrs.get("operationId") or ev_attrs.get("businessItemId") or ev_id)
                m_id = str(res.normalized_metric_id or ev_attrs.get("metricId") or "default")
                if self._has_newer_trusted_operation(
                    cur,
                    organization_id,
                    inst_id,
                    wf,
                    op_id,
                    m_id,
                    candidate_occurred_at=str(r["occurred_at"]),
                ):
                    skipped_count += 1
                    skip_reasons["conflict_newer_trusted_operation"] = skip_reasons.get("conflict_newer_trusted_operation", 0) + 1
                    continue
                candidate_ids.append(ev_id)
                eligible_count += 1
                op_key = (organization_id, inst_id, wf, op_id, m_id)
                op_candidates.setdefault(op_key, []).append(
                    {
                        "event_id": ev_id,
                        "event_type": str(r["event_type"]),
                        "occurred_at": str(r["occurred_at"]),
                        "sequence": int(r.get("sequence") or 0),
                        "certainty": str(r.get("certainty") or ""),
                        "_metrics": metrics or {},
                        "_business_unit": str(res.normalized_business_unit or ev_attrs.get("businessUnit") or "unknown_unit"),
                        "_measurement_version": str(
                            res.normalized_measurement_version
                            if res.normalized_measurement_version is not None
                            else (ev_attrs.get("measurementVersion") or 0)
                        ),
                    }
                )

            # Operation-level before/after delta calculation using shared reducer.
            outcome_deltas: dict[str, int] = {}
            delta_by_key: dict[str, int] = {}
            by_workflow: dict[str, dict[str, int]] = {}
            by_metric: dict[str, dict[str, int]] = {}
            conflicting_ops = 0

            for op_key, ev_list in sorted(op_candidates.items()):
                org_id, inst_id, wf, op_id, m_id = op_key
                before_out, before_cnt, _ = self._load_op_observations(cur, org_id, inst_id, wf, op_id, m_id)
                after_out, after_cnt, _ = self._load_op_observations(cur, org_id, inst_id, wf, op_id, m_id, extra_events=ev_list)
                if before_out is not None and before_out != after_out:
                    conflicting_ops += 1
                if before_out is not None and before_cnt:
                    outcome_deltas[before_out] = outcome_deltas.get(before_out, 0) - before_cnt
                    dk = f"{wf}::{m_id}::{before_out}"
                    delta_by_key[dk] = delta_by_key.get(dk, 0) - before_cnt
                    by_workflow.setdefault(wf, {})[before_out] = by_workflow.get(wf, {}).get(before_out, 0) - before_cnt
                    by_metric.setdefault(m_id, {})[before_out] = by_metric.get(m_id, {}).get(before_out, 0) - before_cnt
                if after_out is not None and after_cnt:
                    outcome_deltas[after_out] = outcome_deltas.get(after_out, 0) + after_cnt
                    dk = f"{wf}::{m_id}::{after_out}"
                    delta_by_key[dk] = delta_by_key.get(dk, 0) + after_cnt
                    by_workflow.setdefault(wf, {})[after_out] = by_workflow.get(wf, {}).get(after_out, 0) + after_cnt
                    by_metric.setdefault(m_id, {})[after_out] = by_metric.get(m_id, {}).get(after_out, 0) + after_cnt

            # Remove zero entries so delta dicts stay crisp.
            outcome_deltas = {k: v for k, v in outcome_deltas.items() if v != 0}
            delta_by_key = {k: v for k, v in delta_by_key.items() if v != 0}
            expected_dim_delta: dict[str, dict[str, int]] = {}
            for op_key, ev_list in sorted(op_candidates.items()):
                org_id, inst_id, wf, op_id, m_id = op_key
                ev0 = ev_list[0]
                b_unit_d = str(ev0.get("_business_unit") or "unknown_unit")
                mv_d = str(ev0.get("_measurement_version") or "0")
                dim_key = f"{wf}|{m_id}|{b_unit_d}|{mv_d}"
                before_out, before_cnt, _ = self._load_op_observations(cur, org_id, inst_id, wf, op_id, m_id)
                after_out, after_cnt, _ = self._load_op_observations(cur, org_id, inst_id, wf, op_id, m_id, extra_events=ev_list)
                d_map = expected_dim_delta.setdefault(dim_key, {})
                if before_out is not None and before_cnt:
                    d_map[before_out] = d_map.get(before_out, 0) - before_cnt
                if after_out is not None and after_cnt:
                    d_map[after_out] = d_map.get(after_out, 0) + after_cnt
            expected_dim_delta = {
                dk: {ok: ov for ok, ov in dm.items() if ov != 0}
                for dk, dm in expected_dim_delta.items()
                if any(ov != 0 for ov in dm.values())
            }
            affected_op_count = len(op_candidates)
            duplicate_event_count = max(0, eligible_count - affected_op_count)

            scope_digest = self._scope_digest(
                organization_id,
                historical_catalog_digest.strip(),
                candidate_ids,
                source_state=source_state,
                workflow_id=workflow_id,
                installation_ids=norm_inst_ids,
                date_from=norm_from,
                date_to=norm_to,
                catalog_revision=catalog_rev,
                mapping_rule_id=mapping_rule_id,
                mapping_rule_version=mapping_rule_version,
            )
            estimated_delta = {
                **outcome_deltas,
                "expectedOutcomeDelta": outcome_deltas,
                "expectedDimensionDelta": expected_dim_delta,
                "excludedInvalidTimestampCount": excluded_invalid_ts_count,
                "byMetricOutcome": delta_by_key,
                "byWorkflow": by_workflow,
                "byMetric": by_metric,
                "skipReasons": skip_reasons,
                "affectedOperationCount": affected_op_count,
                "duplicateEventCount": duplicate_event_count,
                "conflictingOperationCount": conflicting_ops,
                "filterSpec": {
                    "installationIds": norm_inst_ids,
                    "from": norm_from,
                    "to": norm_to,
                    "resolutionSource": resolution_source,
                    "resolutionEvidenceRef": resolution_evidence_ref,
                    "mappingRuleId": mapping_rule_id,
                    "mappingRuleVersion": mapping_rule_version,
                },
            }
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
                    source_state,
                    workflow_id,
                    historical_catalog_digest.strip(),
                    hist_version,
                    scope_digest,
                    json.dumps(candidate_ids),
                    matched_count,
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
                outcome=f"ok:eligible={eligible_count},ops={affected_op_count},skipped={skipped_count}",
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
        expected_scope_digest: str,
        expected_catalog_revision: int,
        reason: str | None = None,
    ) -> dict[str, Any]:
        if not idempotency_key or not idempotency_key.strip():
            raise HistoricalResolutionError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key is required for apply")
        if not expected_scope_digest or not expected_scope_digest.strip():
            raise HistoricalResolutionError(400, "SCOPE_DIGEST_REQUIRED", "expectedScopeDigest is required for apply")
        idem = idempotency_key.strip()
        exp_digest = expected_scope_digest.strip()
        now = _utc_now()
        now_iso = _iso(now)
        actual_delta: dict[str, int] = {}

        try:
            with self.db.transaction() as conn:
                cur = conn.cursor()
                # Re-verify authoritative DB catalog state before any idempotent replay or mutation (P0-1).
                db_rev = self._ensure_catalog_authority_on_cursor(cur)
                # Check org-scoped idempotency key collision across different batches first.
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT resolution_id FROM historical_resolution_batches "
                        "WHERE organization_id = ? AND idempotency_key = ?"
                    ),
                    (organization_id, idem),
                )
                idem_row = cur.fetchone()
                if idem_row is not None and str(_row_dict(idem_row)["resolution_id"]) != resolution_id:
                    raise HistoricalResolutionError(
                        409,
                        "IDEMPOTENCY_KEY_CONFLICT",
                        "Idempotency-Key was already used for a different resolution batch",
                    )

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
                persisted_scope = str(batch["scope_digest"])
                persisted_rev = int(batch["catalog_revision"])
                if status == "applied":
                    if str(batch.get("idempotency_key") or "") == idem:
                        if exp_digest != persisted_scope or int(expected_catalog_revision) != persisted_rev:
                            raise HistoricalResolutionError(
                                409,
                                "IDEMPOTENCY_KEY_CONFLICT",
                                "Idempotency-Key replay parameters do not match applied resolution batch",
                            )
                        result = self._format_batch(batch)
                        est_loaded = json.loads(str(batch["estimated_delta_json"]))
                        if isinstance(est_loaded, dict) and isinstance(est_loaded.get("actualDelta"), dict):
                            result["actualDelta"] = est_loaded["actualDelta"]
                        result["idempotentReplay"] = True
                        return result
                    raise HistoricalResolutionError(
                        409, "ALREADY_APPLIED", "Resolution batch already applied with a different key"
                    )
                if status != "previewed":
                    raise HistoricalResolutionError(409, "INVALID_BATCH_STATUS", f"Cannot apply batch in status '{status}'")
                if now > _parse_iso(str(batch["expires_at"])):
                    cur.execute(
                        self.db.adapt_sql("UPDATE historical_resolution_batches SET status = 'expired' WHERE resolution_id = ?"),
                        (resolution_id,),
                    )
                    raise HistoricalResolutionError(409, "PREVIEW_EXPIRED", "Resolution preview has expired; run a new preview")

                if exp_digest != persisted_scope:
                    raise HistoricalResolutionError(
                        409,
                        "SCOPE_DIGEST_MISMATCH",
                        "expectedScopeDigest does not match persisted preview scopeDigest",
                    )
                if int(expected_catalog_revision) != persisted_rev:
                    raise HistoricalResolutionError(
                        409,
                        "CATALOG_REVISION_CHANGED",
                        f"expectedCatalogRevision ({expected_catalog_revision}) != preview revision ({persisted_rev})",
                    )

                if db_rev != persisted_rev:
                    raise HistoricalResolutionError(
                        409,
                        "CATALOG_REVISION_CHANGED",
                        f"Active catalog revision changed from {persisted_rev} to {db_rev}; re-run preview",
                    )

                hist_digest = str(batch["historical_catalog_digest"])
                hist_version = str(batch["historical_catalog_version"])
                try:
                    snap = self.catalog_service.load_verified_version_on_cursor(cur, hist_digest)
                except CatalogVersionNotFoundError as exc:
                    raise HistoricalResolutionError(
                        404, "HISTORICAL_CATALOG_UNAVAILABLE", "Historical catalog no longer available"
                    ) from exc
                except CatalogIntegrityError as exc:
                    code = "HISTORICAL_CATALOG_DIGEST_MISMATCH" if exc.error_code == "CATALOG_DIGEST_MISMATCH" else exc.error_code
                    raise HistoricalResolutionError(409, code, str(exc)) from exc
                hist_cat = TrustedMeasurementCatalog.from_snapshot(snap, 0)

                candidate_ids: list[str] = json.loads(str(batch["candidate_event_ids_json"]))
                est_meta = json.loads(str(batch["estimated_delta_json"]))
                filter_spec = est_meta.get("filterSpec") if isinstance(est_meta, dict) else None
                filter_spec = filter_spec if isinstance(filter_spec, dict) else {}
                recomputed_scope = self._scope_digest(
                    organization_id,
                    hist_digest,
                    candidate_ids,
                    source_state=str(batch["source_state"]),
                    workflow_id=str(batch["workflow_id"]) if batch.get("workflow_id") else None,
                    installation_ids=filter_spec.get("installationIds"),
                    date_from=filter_spec.get("from"),
                    date_to=filter_spec.get("to"),
                    catalog_revision=persisted_rev,
                    mapping_rule_id=filter_spec.get("mappingRuleId"),
                    mapping_rule_version=filter_spec.get("mappingRuleVersion"),
                )
                if recomputed_scope != persisted_scope:
                    raise HistoricalResolutionError(
                        409,
                        "RESOLUTION_SCOPE_CHANGED",
                        "Persisted resolution scope integrity check failed",
                    )

                applied_count = 0
                touched_ops: set[tuple[str, str, str, str, str]] = set()
                pending_updates: list[tuple[str, str, str, int | None, str, str, str, str, str]] = []

                # Validate ALL candidates before mutating any row (all-or-nothing conflict protection).
                for ev_id in candidate_ids:
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT event_id, installation_id, workflow_id, event_type, occurred_at, metrics_json, attributes_json, "
                            "catalog_identity_state, measurement_eligible, resolution_id "
                            "FROM telemetry_events WHERE event_id = ? AND organization_id = ?"
                        ),
                        (ev_id, organization_id),
                    )
                    erow = cur.fetchone()
                    if erow is None:
                        raise HistoricalResolutionError(
                            409,
                            "RESOLUTION_CANDIDATE_CONFLICT",
                            f"Candidate event missing: {ev_id}; re-run preview",
                        )
                    ev = _row_dict(erow)
                    if str(ev.get("catalog_identity_state") or "") != str(batch["source_state"]):
                        raise HistoricalResolutionError(
                            409,
                            "RESOLUTION_CANDIDATE_CONFLICT",
                            f"Candidate event identity state changed: {ev_id}; re-run preview",
                        )
                    if int(ev.get("measurement_eligible") or 0) == 1 or ev.get("resolution_id"):
                        raise HistoricalResolutionError(
                            409,
                            "RESOLUTION_CANDIDATE_CONFLICT",
                            f"Candidate event already resolved: {ev_id}; re-run preview",
                        )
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
                        raise HistoricalResolutionError(
                            409,
                            "RESOLUTION_CANDIDATE_CONFLICT",
                            f"Candidate event no longer eligible: {ev_id}; re-run preview",
                        )
                    ev_attrs = attrs or {}
                    wf = str(ev["workflow_id"] or "unknown")
                    inst_id = str(ev["installation_id"])
                    op_id = str(ev_attrs.get("operationId") or ev_attrs.get("businessItemId") or ev_id)
                    m_id = str(res.normalized_metric_id or ev_attrs.get("metricId") or "default")
                    if self._has_newer_trusted_operation(
                        cur,
                        organization_id,
                        inst_id,
                        wf,
                        op_id,
                        m_id,
                        candidate_occurred_at=str(ev.get("occurred_at") or "") or None,
                    ):
                        raise HistoricalResolutionError(
                            409,
                            "RESOLUTION_CANDIDATE_CONFLICT",
                            f"Newer trusted operation arrived for {wf}/{op_id}; re-run preview",
                        )
                    b_unit = str(res.normalized_business_unit or ev_attrs.get("businessUnit") or "unknown_unit")
                    mv = res.normalized_measurement_version
                    if mv is None and ev_attrs.get("measurementVersion") is not None:
                        mv = int(ev_attrs["measurementVersion"])
                    pending_updates.append((ev_id, m_id, b_unit, mv, inst_id, wf, op_id, hist_version, hist_digest))

                # Snapshot BEFORE operation states.
                op_before: dict[tuple[str, str, str, str, str], tuple[str | None, int]] = {}
                op_dim: dict[tuple[str, str, str, str, str], str] = {}
                for _ev_id, m_id, b_unit, mv, inst_id, wf, op_id, _hv, _hd in pending_updates:
                    ok_key = (organization_id, inst_id, wf, op_id, m_id)
                    if ok_key not in op_before:
                        b_out, b_cnt, _ = self._load_op_observations(cur, *ok_key)
                        op_before[ok_key] = (b_out, b_cnt)
                        op_dim[ok_key] = f"{wf}|{m_id}|{b_unit}|{mv if mv is not None else 0}"

                for ev_id, m_id, b_unit, mv, inst_id, wf, op_id, hv, hd in pending_updates:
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
                            hv,
                            hd,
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
                            hv,
                            hd,
                            f"historical_resolution:{resolution_id}",
                            actor_id,
                            now_iso,
                        ),
                    )
                    touched_ops.add((organization_id, inst_id, wf, op_id, m_id))
                    applied_count += 1

                actual_dim_delta: dict[str, dict[str, int]] = {}
                for op_key in sorted(touched_ops):
                    self.repo._rebuild_operation_projection(cur, *op_key, now_iso)
                    b_out, b_cnt = op_before.get(op_key, (None, 0))
                    a_out, a_cnt, _ = self._load_op_observations(cur, *op_key)
                    dim_k = op_dim[op_key]
                    dm = actual_dim_delta.setdefault(dim_k, {})
                    if b_out is not None and b_cnt:
                        actual_delta[b_out] = actual_delta.get(b_out, 0) - b_cnt
                        dm[b_out] = dm.get(b_out, 0) - b_cnt
                    if a_out is not None and a_cnt:
                        actual_delta[a_out] = actual_delta.get(a_out, 0) + a_cnt
                        dm[a_out] = dm.get(a_out, 0) + a_cnt
                actual_delta = {k: v for k, v in actual_delta.items() if v != 0}
                actual_dim_delta = {
                    dk: {ok: ov for ok, ov in dm.items() if ov != 0}
                    for dk, dm in actual_dim_delta.items()
                    if any(ov != 0 for ov in dm.values())
                }
                expected_outcome_delta = est_meta.get("expectedOutcomeDelta") if isinstance(est_meta, dict) else None
                expected_dim_delta = est_meta.get("expectedDimensionDelta") if isinstance(est_meta, dict) else None
                if isinstance(expected_outcome_delta, dict) and actual_delta != expected_outcome_delta:
                    raise HistoricalResolutionError(
                        409,
                        "RESOLUTION_DELTA_MISMATCH",
                        f"Actual business delta {actual_delta} drifted from preview {expected_outcome_delta}; re-run preview",
                    )
                if isinstance(expected_dim_delta, dict) and actual_dim_delta != expected_dim_delta:
                    raise HistoricalResolutionError(
                        409,
                        "RESOLUTION_DELTA_MISMATCH",
                        f"Actual dimensional delta {actual_dim_delta} drifted from preview {expected_dim_delta}; re-run preview",
                    )
                if isinstance(est_meta, dict):
                    est_meta["actualDelta"] = actual_delta
                    est_meta["actualDimensionDelta"] = actual_dim_delta

                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE historical_resolution_batches SET "
                        "status = 'applied', idempotency_key = ?, applied_by = ?, applied_at = ?, "
                        "eligible_events = ?, estimated_delta_json = ? "
                        "WHERE resolution_id = ? AND organization_id = ?"
                    ),
                    (
                        idem,
                        actor_id,
                        now_iso,
                        applied_count,
                        json.dumps(est_meta, ensure_ascii=False),
                        resolution_id,
                        organization_id,
                    ),
                )
                self._write_security_audit(
                    cur,
                    organization_id=organization_id,
                    actor_id=actor_id,
                    actor_role=actor_role,
                    action="historical_resolution.apply",
                    target=resolution_id,
                    outcome=f"ok:applied={applied_count},ops={len(touched_ops)}",
                    created_at=now_iso,
                )
        except HistoricalResolutionError:
            raise
        except Exception as exc:
            if self._is_unique_violation(exc):
                raise HistoricalResolutionError(
                    409,
                    "IDEMPOTENCY_KEY_CONFLICT",
                    "Idempotency-Key was already used for a different resolution batch",
                ) from exc
            raise

        out = self.inspect(resolution_id, organization_id)
        out["actualDelta"] = actual_delta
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
            self._ensure_catalog_authority_on_cursor(cur)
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
        est = json.loads(str(batch["estimated_delta_json"]))
        est_dict = est if isinstance(est, dict) else {}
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
            "matchedEventCount": int(batch["matched_events"]),
            "eligibleEvents": int(batch["eligible_events"]),
            "eligibleEventCount": int(batch["eligible_events"]),
            "skippedEvents": int(batch["skipped_events"]),
            "affectedOperationCount": int(est_dict.get("affectedOperationCount", 0)),
            "duplicateEventCount": int(est_dict.get("duplicateEventCount", 0)),
            "conflictingOperationCount": int(est_dict.get("conflictingOperationCount", 0)),
            "excludedInvalidTimestampCount": int(est_dict.get("excludedInvalidTimestampCount", 0)),
            "estimatedDelta": est_dict,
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

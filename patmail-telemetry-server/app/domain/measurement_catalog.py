"""Trusted versioned measurement catalog loader & event contract validator (Phase 10.3-R1 P0-503).

Trust boundary:
- ONLY catalogs loaded from the server-trusted deployment artifact or activated by an authorized
  system_admin may approve official workflows, metricIds, businessUnits, and versions.
- Client discovery reports (`/api/v1/telemetry/catalog`) NEVER mutate or widen this catalog.
"""

from __future__ import annotations

import hashlib
import json
import math
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from app.domain.catalog_identity import CatalogIdentityResolver

DEFAULT_CATALOG_PATH = Path(__file__).resolve().parent.parent / "catalog" / "measurement-catalog.json"

ALLOWED_AGGREGATIONS = frozenset({"sum", "distinct", "count"})
ALLOWED_CONFIRMATIONS = frozenset({"immediate", "receipt_required", "external_confirmation", "not_applicable"})
ALLOWED_ITEM_OUTCOMES = frozenset({"detected", "processed", "pending", "verified", "failed", "skipped", "unknown"})


def _canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def compute_catalog_digest(catalog: dict[str, Any]) -> str:
    schema_version = catalog.get("schemaVersion")
    core: dict[str, Any] = {
        "schemaVersion": schema_version,
        "catalogVersion": catalog.get("catalogVersion"),
        "workflows": catalog.get("workflows"),
        "metrics": catalog.get("metrics"),
        "compatibility": catalog.get("compatibility"),
    }
    if schema_version == 1 and "sourceRevision" in catalog:
        core["sourceRevision"] = catalog.get("sourceRevision")
    return hashlib.sha256(_canonical_json(core).encode("utf-8")).hexdigest()


def _validate_catalog_structure(data: dict[str, Any]) -> None:
    if not isinstance(data, dict):
        raise ValueError("invalid_catalog_schema")
    if data.get("schemaVersion") not in (1, 2):
        raise ValueError("unsupported_catalog_schema_version")
    workflows = data.get("workflows")
    if not isinstance(workflows, list):
        raise ValueError("invalid_catalog_workflows")
    seen_ids: set[str] = set()
    for wf in workflows:
        if not isinstance(wf, dict):
            raise ValueError("invalid_workflow_entry")
        wf_id = str(wf.get("workflowId") or "").strip()
        if not wf_id:
            raise ValueError("missing_workflow_id")
        if wf_id in seen_ids:
            raise ValueError(f"duplicate_workflow_id:{wf_id}")
        seen_ids.add(wf_id)
        metrics = wf.get("metrics")
        if not isinstance(metrics, list) or not metrics:
            raise ValueError(f"missing_workflow_metrics:{wf_id}")
        seen_m: set[str] = set()
        for m in metrics:
            if not isinstance(m, dict):
                raise ValueError(f"invalid_metric_entry:{wf_id}")
            mid = str(m.get("metricId") or "").strip()
            unit = str(m.get("unit") or "").strip()
            if not mid or not unit:
                raise ValueError(f"invalid_metric_identity:{wf_id}")
            if mid in seen_m:
                raise ValueError(f"duplicate_metric_id:{wf_id}:{mid}")
            seen_m.add(mid)
            agg = str(m.get("aggregation") or "sum")
            if agg not in ALLOWED_AGGREGATIONS:
                raise ValueError(f"invalid_metric_aggregation:{wf_id}:{mid}:{agg}")
            conf = str(m.get("confirmation") or "immediate")
            if conf not in ALLOWED_CONFIRMATIONS:
                raise ValueError(f"invalid_metric_confirmation:{wf_id}:{mid}:{conf}")


MAX_CATALOG_BYTES = 2_000_000


def _validate_legacy_aliases(data: dict[str, Any], active_workflow_ids: set[str]) -> None:
    compat = data.get("compatibility")
    if compat is None:
        return
    if not isinstance(compat, dict):
        raise ValueError("invalid_catalog_compatibility")
    raw_legacy = compat.get("legacyWorkflows")
    if raw_legacy is None:
        return
    if not isinstance(raw_legacy, dict):
        raise ValueError("invalid_legacy_workflows")
    alias_targets: dict[str, str] = {}
    for alias_id, spec in raw_legacy.items():
        if not isinstance(spec, dict):
            raise ValueError(f"invalid_legacy_workflow_entry:{alias_id}")
        alias = str(alias_id).strip()
        if not alias:
            raise ValueError("empty_legacy_workflow_alias")
        if alias in active_workflow_ids:
            raise ValueError(f"legacy_alias_collides_with_active:{alias}")
        target = str(spec.get("currentWorkflowId") or "").strip()
        if target:
            alias_targets[alias] = target
    # Detect alias cycles.
    for start in alias_targets:
        seen = {start}
        cur = alias_targets.get(start)
        while cur:
            if cur in seen:
                raise ValueError(f"legacy_alias_cycle:{start}")
            seen.add(cur)
            cur = alias_targets.get(cur)


@dataclass(frozen=True)
class CatalogSnapshot:
    data: dict[str, Any]
    content_digest: str
    catalog_version: str
    schema_version: int
    workflows: dict[str, dict[str, Any]]
    metrics_by_wf: dict[str, dict[str, dict[str, Any]]]
    legacy_units: dict[str, set[str]]
    legacy_workflows: dict[str, dict[str, Any]]


def _index_catalog_data(
    data: dict[str, Any],
) -> tuple[
    dict[str, dict[str, Any]],
    dict[str, dict[str, dict[str, Any]]],
    dict[str, set[str]],
    dict[str, dict[str, Any]],
]:
    workflows: dict[str, dict[str, Any]] = {}
    metrics_by_wf: dict[str, dict[str, dict[str, Any]]] = {}
    for wf in data.get("workflows") or []:
        wf_id = str(wf.get("workflowId") or "")
        if not wf_id:
            continue
        workflows[wf_id] = wf
        m_map: dict[str, dict[str, Any]] = {}
        for m in wf.get("metrics") or []:
            mid = str(m.get("metricId") or "")
            if mid:
                m_map[mid] = m
        metrics_by_wf[wf_id] = m_map
    compat = data.get("compatibility") or {}
    raw_legacy = compat.get("legacyUnitsByWorkflow") or {}
    legacy_units: dict[str, set[str]] = {str(k): {str(u) for u in (v or [])} for k, v in raw_legacy.items()}
    raw_legacy_wfs = compat.get("legacyWorkflows") or {}
    legacy_workflows: dict[str, dict[str, Any]] = {str(k): dict(v) for k, v in raw_legacy_wfs.items() if isinstance(v, dict)}
    return workflows, metrics_by_wf, legacy_units, legacy_workflows


def validate_catalog_candidate(
    data: dict[str, Any],
    *,
    verify_digest: bool = True,
    max_bytes: int = MAX_CATALOG_BYTES,
) -> CatalogSnapshot:
    """Side-effect-free validation producing an immutable CatalogSnapshot."""
    if not isinstance(data, dict):
        raise ValueError("invalid_catalog_schema")
    serialized = _canonical_json(data)
    if len(serialized.encode("utf-8")) > max_bytes:
        raise ValueError("catalog_payload_too_large")
    _validate_catalog_structure(data)
    workflows, metrics_by_wf, legacy_units, legacy_workflows = _index_catalog_data(data)
    _validate_legacy_aliases(data, set(workflows.keys()))
    actual_digest = compute_catalog_digest(data)
    if verify_digest:
        expected = str(data.get("contentDigest") or "")
        if not expected or expected != actual_digest:
            raise ValueError("catalog_digest_mismatch")
    catalog_version = str(data.get("catalogVersion") or "").strip()
    if not catalog_version:
        raise ValueError("missing_catalog_version")
    cloned = json.loads(json.dumps(data))
    cloned["contentDigest"] = str(data.get("contentDigest") or actual_digest)
    return CatalogSnapshot(
        data=cloned,
        content_digest=actual_digest,
        catalog_version=catalog_version,
        schema_version=int(data.get("schemaVersion") or 1),
        workflows=workflows,
        metrics_by_wf=metrics_by_wf,
        legacy_units=legacy_units,
        legacy_workflows=legacy_workflows,
    )


@dataclass(frozen=True)
class ContractValidationResult:
    ok: bool
    error_code: str | None = None
    reason: str | None = None
    # valid | legacy_valid | legacy_unclassified | incomplete_contract | contract_unavailable | unsupported_version | invalid_contract | rejected
    classification: str = "valid"
    raw_event_accepted: bool = True
    eligible_for_business_projection: bool = True
    eligible_for_management_metrics: bool = True
    requires_review: bool = False
    normalized_metric_id: str | None = None
    normalized_business_unit: str | None = None
    normalized_measurement_version: int | None = None
    normalization_source: str | None = None


@dataclass(frozen=True)
class SnapshotPublishResult:
    status: Literal["published", "unchanged", "rejected_stale", "rejected_conflict"]
    summary: dict[str, Any]
    error_code: str | None = None


class TrustedMeasurementCatalog:
    """Thread-safe immutable snapshot manager for the server-trusted measurement catalog."""

    def __init__(self, catalog_data: dict[str, Any] | None = None, *, verify_digest: bool = True) -> None:
        self._lock = threading.RLock()
        self._current: dict[str, Any] | None = None
        self._history: list[dict[str, Any]] = []
        self._workflows: dict[str, dict[str, Any]] = {}
        self._metrics_by_wf: dict[str, dict[str, dict[str, Any]]] = {}
        self._legacy_units: dict[str, set[str]] = {}
        self._legacy_workflows: dict[str, dict[str, Any]] = {}
        self._runtime_revision: int = 0
        self._snapshot_consistent: bool = True
        self._recovery_pending: bool = False
        self._last_activation_at: str | None = None
        self._last_reload_at: str | None = None
        self._last_reload_error_code: str | None = None
        if catalog_data is not None:
            self.activate(catalog_data, verify_digest=verify_digest)

    @property
    def runtime_revision(self) -> int:
        with self._lock:
            return self._runtime_revision

    @property
    def snapshot_consistent(self) -> bool:
        with self._lock:
            return self._snapshot_consistent

    @property
    def recovery_pending(self) -> bool:
        with self._lock:
            return self._recovery_pending

    def mark_stale(self, error_code: str) -> None:
        with self._lock:
            self._snapshot_consistent = False
            self._recovery_pending = True
            self._last_reload_error_code = error_code

    def publish_snapshot_result(
        self,
        snapshot: CatalogSnapshot,
        revision: int,
        *,
        activated_at: str | None = None,
        reloaded_at: str | None = None,
        record_history: bool = True,
        allow_bootstrap_reset: bool = False,
    ) -> SnapshotPublishResult:
        """Atomically swap the immutable runtime snapshot and report explicit publish outcome."""
        with self._lock:
            if not allow_bootstrap_reset and self._current is not None:
                if revision < self._runtime_revision:
                    self._snapshot_consistent = False
                    self._recovery_pending = True
                    self._last_reload_error_code = "CATALOG_REVISION_REGRESSION"
                    return SnapshotPublishResult(
                        status="rejected_stale",
                        summary=self.summary(),
                        error_code="CATALOG_REVISION_REGRESSION",
                    )
                if revision == self._runtime_revision:
                    cur_dig = str(self._current.get("contentDigest") or "")
                    if snapshot.content_digest != cur_dig:
                        self._snapshot_consistent = False
                        self._recovery_pending = True
                        self._last_reload_error_code = "CATALOG_SNAPSHOT_CONFLICT"
                        return SnapshotPublishResult(
                            status="rejected_conflict",
                            summary=self.summary(),
                            error_code="CATALOG_SNAPSHOT_CONFLICT",
                        )
                    self._snapshot_consistent = True
                    self._recovery_pending = False
                    self._last_reload_error_code = None
                    return SnapshotPublishResult(status="unchanged", summary=self.summary())
            if record_history and self._current is not None:
                self._history.append(self._current)
            self._current = snapshot.data
            self._workflows = snapshot.workflows
            self._metrics_by_wf = snapshot.metrics_by_wf
            self._legacy_units = snapshot.legacy_units
            self._legacy_workflows = snapshot.legacy_workflows
            self._runtime_revision = revision
            self._snapshot_consistent = True
            self._recovery_pending = False
            self._last_reload_error_code = None
            if activated_at is not None:
                self._last_activation_at = activated_at
            if reloaded_at is not None:
                self._last_reload_at = reloaded_at
            return SnapshotPublishResult(status="published", summary=self.summary())

    def publish_snapshot(
        self,
        snapshot: CatalogSnapshot,
        revision: int,
        *,
        activated_at: str | None = None,
        reloaded_at: str | None = None,
        record_history: bool = True,
        allow_bootstrap_reset: bool = False,
    ) -> dict[str, Any]:
        """Atomically swap the immutable runtime snapshot with strict revision monotonicity."""
        return self.publish_snapshot_result(
            snapshot,
            revision,
            activated_at=activated_at,
            reloaded_at=reloaded_at,
            record_history=record_history,
            allow_bootstrap_reset=allow_bootstrap_reset,
        ).summary

    def get_snapshot(self) -> tuple[dict[str, Any] | None, int]:
        """Return an immutable snapshot view paired with its runtime revision."""
        with self._lock:
            return self._current, self._runtime_revision

    def clone_immutable_view(self) -> TrustedMeasurementCatalog:
        """Create an isolated single-snapshot read-only view immune to future swaps."""
        with self._lock:
            view = TrustedMeasurementCatalog(None)
            if self._current is not None:
                cloned_data = json.loads(json.dumps(self._current))
                workflows, metrics_by_wf, legacy_units, legacy_workflows = self._index_catalog(cloned_data)
                view._current = cloned_data
                view._workflows = workflows
                view._metrics_by_wf = metrics_by_wf
                view._legacy_units = legacy_units
                view._legacy_workflows = legacy_workflows
            view._runtime_revision = self._runtime_revision
            view._snapshot_consistent = self._snapshot_consistent
            view._recovery_pending = self._recovery_pending
            view._last_activation_at = self._last_activation_at
            view._last_reload_at = self._last_reload_at
            view._last_reload_error_code = self._last_reload_error_code
            return view

    @classmethod
    def from_snapshot(
        cls,
        snapshot: CatalogSnapshot,
        revision: int,
        *,
        activated_at: str | None = None,
        reloaded_at: str | None = None,
    ) -> TrustedMeasurementCatalog:
        """Construct an isolated single-snapshot catalog instance from a validated CatalogSnapshot."""
        view = cls(None)
        cloned_data = json.loads(json.dumps(snapshot.data))
        workflows, metrics_by_wf, legacy_units, legacy_workflows = view._index_catalog(cloned_data)
        view._current = cloned_data
        view._workflows = workflows
        view._metrics_by_wf = metrics_by_wf
        view._legacy_units = legacy_units
        view._legacy_workflows = legacy_workflows
        view._runtime_revision = revision
        view._snapshot_consistent = True
        view._recovery_pending = False
        view._last_activation_at = activated_at
        view._last_reload_at = reloaded_at
        return view

    @classmethod
    def from_file(cls, path: Path = DEFAULT_CATALOG_PATH) -> TrustedMeasurementCatalog:
        if not path.is_file():
            return cls(None)
        data = json.loads(path.read_text(encoding="utf-8"))
        return cls(data, verify_digest=True)

    def _index_catalog(
        self, data: dict[str, Any]
    ) -> tuple[
        dict[str, dict[str, Any]],
        dict[str, dict[str, dict[str, Any]]],
        dict[str, set[str]],
        dict[str, dict[str, Any]],
    ]:
        workflows: dict[str, dict[str, Any]] = {}
        metrics_by_wf: dict[str, dict[str, dict[str, Any]]] = {}
        for wf in data.get("workflows") or []:
            wf_id = str(wf.get("workflowId") or "")
            if not wf_id:
                continue
            workflows[wf_id] = wf
            m_map: dict[str, dict[str, Any]] = {}
            for m in wf.get("metrics") or []:
                mid = str(m.get("metricId") or "")
                if mid:
                    m_map[mid] = m
            metrics_by_wf[wf_id] = m_map
        compat = data.get("compatibility") or {}
        raw_legacy = compat.get("legacyUnitsByWorkflow") or {}
        legacy_units: dict[str, set[str]] = {str(k): {str(u) for u in (v or [])} for k, v in raw_legacy.items()}
        raw_legacy_wfs = compat.get("legacyWorkflows") or {}
        legacy_workflows: dict[str, dict[str, Any]] = {str(k): dict(v) for k, v in raw_legacy_wfs.items() if isinstance(v, dict)}
        return workflows, metrics_by_wf, legacy_units, legacy_workflows

    def activate(self, data: dict[str, Any], *, verify_digest: bool = True) -> dict[str, Any]:
        _validate_catalog_structure(data)
        if verify_digest:
            expected = str(data.get("contentDigest") or "")
            actual = compute_catalog_digest(data)
            if not expected or expected != actual:
                raise ValueError("catalog_digest_mismatch")
        workflows, metrics_by_wf, legacy_units, legacy_workflows = self._index_catalog(data)
        with self._lock:
            if self._current is not None:
                self._history.append(self._current)
            self._current = json.loads(json.dumps(data))
            self._workflows = workflows
            self._metrics_by_wf = metrics_by_wf
            self._legacy_units = legacy_units
            self._legacy_workflows = legacy_workflows
            return self.summary()

    def rollback(self) -> dict[str, Any] | None:
        with self._lock:
            if not self._history:
                return None
            prev = self._history.pop()
            workflows, metrics_by_wf, legacy_units, legacy_workflows = self._index_catalog(prev)
            self._current = prev
            self._workflows = workflows
            self._metrics_by_wf = metrics_by_wf
            self._legacy_units = legacy_units
            self._legacy_workflows = legacy_workflows
            return self.summary()

    def summary(self) -> dict[str, Any]:
        with self._lock:
            if self._current is None:
                return {
                    "available": False,
                    "catalogVersion": None,
                    "contentDigest": None,
                    "workflowCount": 0,
                    "metricCount": 0,
                    "legacyWorkflowCount": 0,
                    "runtimeRevision": self._runtime_revision,
                    "snapshotConsistent": self._snapshot_consistent,
                    "recoveryPending": self._recovery_pending,
                    "lastReloadErrorCode": self._last_reload_error_code,
                    "lastActivationAt": self._last_activation_at,
                    "lastReloadAt": self._last_reload_at,
                }
            metric_count = sum(len(v) for v in self._metrics_by_wf.values())
            return {
                "available": True,
                "schemaVersion": self._current.get("schemaVersion"),
                "catalogVersion": self._current.get("catalogVersion"),
                "sourceRevision": self._current.get("sourceRevision"),
                "generatedAt": self._current.get("generatedAt"),
                "contentDigest": self._current.get("contentDigest"),
                "workflowCount": len(self._workflows),
                "metricCount": metric_count,
                "legacyWorkflowCount": len(self._legacy_workflows),
                "historyDepth": len(self._history),
                "runtimeRevision": self._runtime_revision,
                "snapshotConsistent": self._snapshot_consistent,
                "recoveryPending": self._recovery_pending,
                "lastActivationAt": self._last_activation_at,
                "lastReloadAt": self._last_reload_at,
                "lastReloadErrorCode": self._last_reload_error_code,
            }

    def get_legacy_workflows(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            return {k: dict(v) for k, v in self._legacy_workflows.items()}

    def compare_client_catalog(self, client_version: str | None, client_digest: str | None) -> str:
        with self._lock:
            if self._current is None:
                return "unavailable"
            srv_ver = str(self._current.get("catalogVersion") or "")
            srv_dig = str(self._current.get("contentDigest") or "")
            if not client_version and not client_digest:
                return "unspecified"
            if client_digest and client_digest == srv_dig:
                return "matched"
            if client_version and client_version == srv_ver and (not client_digest or client_digest == srv_dig):
                return "matched"
            return "version_mismatch"

    def export_full(self) -> dict[str, Any]:
        with self._lock:
            if self._current is None:
                return {"available": False, "workflows": []}
            copied = json.loads(json.dumps(self._current))
            return copied if isinstance(copied, dict) else {"available": False, "workflows": []}

    def validate_business_event(
        self,
        *,
        event_type: str,
        workflow_id: str | None,
        metrics: dict[str, Any] | None,
        attributes: dict[str, Any] | None,
        catalog_version: str | None = None,
        catalog_digest: str | None = None,
        catalog_identity_state: str | None = None,
    ) -> ContractValidationResult:
        """Validate a `business.item.*` event against the trusted measurement catalog."""
        if not event_type.startswith("business.item."):
            return ContractValidationResult(ok=True)

        # B01: Resolve explicit catalog identity state BEFORE falling back to current catalog.
        if catalog_identity_state is not None:
            with self._lock:
                srv_ver = str(self._current.get("catalogVersion") or "") if self._current else None
                srv_dig = str(self._current.get("contentDigest") or "") if self._current else None
            resolved = CatalogIdentityResolver.resolve(
                catalog_identity_state=catalog_identity_state,
                catalog_version=catalog_version,
                catalog_digest=catalog_digest,
                server_version=srv_ver,
                server_digest=srv_dig,
            )
            if resolved.kind == "identity_conflict":
                return ContractValidationResult(
                    False,
                    "CATALOG_IDENTITY_CONFLICT",
                    resolved.reason,
                    "invalid_contract",
                    raw_event_accepted=False,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                )
            if resolved.kind == "legacy_unknown":
                # Still enforce numeric itemCount hygiene before quarantining.
                raw_cnt: Any = (metrics or {}).get("itemCount", 1)
                if (
                    isinstance(raw_cnt, bool)
                    or not isinstance(raw_cnt, (int, float))
                    or not math.isfinite(float(raw_cnt))
                    or float(raw_cnt) <= 0
                ):
                    return ContractValidationResult(
                        False,
                        "INVALID_ITEM_COUNT",
                        "item_count_invalid",
                        "invalid_contract",
                        raw_event_accepted=False,
                        eligible_for_business_projection=False,
                        eligible_for_management_metrics=False,
                    )
                return ContractValidationResult(
                    True,
                    "CATALOG_IDENTITY_UNKNOWN",
                    resolved.reason,
                    classification="historical_contract_required",
                    raw_event_accepted=True,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                    requires_review=True,
                )
            if resolved.kind == "capture_unavailable":
                return ContractValidationResult(
                    True,
                    "CATALOG_IDENTITY_UNAVAILABLE",
                    resolved.reason,
                    classification="contract_unavailable",
                    raw_event_accepted=True,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                    requires_review=True,
                )
            if resolved.kind == "invalid_reference":
                return ContractValidationResult(
                    True,
                    "CATALOG_REFERENCE_INVALID",
                    resolved.reason,
                    classification="invalid_catalog_reference",
                    raw_event_accepted=True,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                    requires_review=True,
                )

        outcome_kind = event_type.split(".", 2)[2].strip().lower()
        if outcome_kind not in ALLOWED_ITEM_OUTCOMES:
            return ContractValidationResult(False, "INVALID_OUTCOME", f"unsupported_outcome:{outcome_kind}", "rejected")

        # Validate itemCount numeric hygiene regardless of catalog state.
        raw_count: Any = (metrics or {}).get("itemCount", 1)
        if isinstance(raw_count, bool) or not isinstance(raw_count, (int, float)):
            return ContractValidationResult(
                False,
                "INVALID_ITEM_COUNT",
                "item_count_not_numeric",
                "invalid_contract",
                raw_event_accepted=False,
                eligible_for_business_projection=False,
                eligible_for_management_metrics=False,
            )
        if not math.isfinite(float(raw_count)):
            return ContractValidationResult(
                False,
                "INVALID_ITEM_COUNT",
                "item_count_not_finite",
                "invalid_contract",
                raw_event_accepted=False,
                eligible_for_business_projection=False,
                eligible_for_management_metrics=False,
            )
        if float(raw_count) < 0:
            return ContractValidationResult(
                False,
                "INVALID_ITEM_COUNT",
                "item_count_negative",
                "invalid_contract",
                raw_event_accepted=False,
                eligible_for_business_projection=False,
                eligible_for_management_metrics=False,
            )
        if float(raw_count) != int(raw_count):
            return ContractValidationResult(
                False,
                "INVALID_ITEM_COUNT",
                "item_count_not_integer",
                "invalid_contract",
                raw_event_accepted=False,
                eligible_for_business_projection=False,
                eligible_for_management_metrics=False,
            )
        item_count = int(raw_count)

        attrs = attributes or {}
        wf_id = (workflow_id or "").strip()
        metric_id = attrs.get("metricId")
        business_unit = attrs.get("businessUnit")
        raw_mv = attrs.get("measurementVersion")
        agg = attrs.get("measurementAggregation")
        conf = attrs.get("measurementConfirmation")

        if agg is not None and str(agg) not in ALLOWED_AGGREGATIONS:
            return ContractValidationResult(
                False,
                "INVALID_AGGREGATION",
                f"invalid_aggregation:{agg}",
                "invalid_contract",
                raw_event_accepted=False,
                eligible_for_business_projection=False,
                eligible_for_management_metrics=False,
            )
        if conf is not None and str(conf) not in ALLOWED_CONFIRMATIONS:
            return ContractValidationResult(
                False,
                "INVALID_CONFIRMATION",
                f"invalid_confirmation:{conf}",
                "invalid_contract",
                raw_event_accepted=False,
                eligible_for_business_projection=False,
                eligible_for_management_metrics=False,
            )

        with self._lock:
            if self._current is None:
                # Preserve raw event as contract_unavailable so it can be reclassified once the trusted catalog recovers.
                return ContractValidationResult(
                    True,
                    "CONTRACT_NOT_AVAILABLE",
                    "measurement_catalog_unavailable",
                    classification="contract_unavailable",
                    raw_event_accepted=True,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                    requires_review=True,
                )

            eff_client_ver = catalog_version or (str(attrs["catalogVersion"]) if attrs.get("catalogVersion") else None)
            eff_client_dig = catalog_digest or (str(attrs["catalogDigest"]) if attrs.get("catalogDigest") else None)
            client_catalog_differs = bool(
                (eff_client_ver and eff_client_ver != str(self._current.get("catalogVersion") or ""))
                or (eff_client_dig and eff_client_dig != str(self._current.get("contentDigest") or ""))
            )

            wf_entry = self._workflows.get(wf_id)
            if wf_entry is None:
                # 1. Check declared versioned historical workflow aliases (e.g. qihu360Proposal / qihu360Transfer).
                legacy_rule = self._legacy_workflows.get(wf_id)
                if legacy_rule is not None:
                    expected_unit = str(legacy_rule.get("unit") or "")
                    supported_vers = {
                        int(v) for v in (legacy_rule.get("supportedVersions") or [legacy_rule.get("measurementVersion", 1)])
                    }
                    if business_unit is not None and str(business_unit) != expected_unit:
                        return ContractValidationResult(
                            False,
                            "BUSINESS_UNIT_MISMATCH",
                            f"legacy_unit_mismatch:{wf_id}:expected={expected_unit}:got={business_unit}",
                            "invalid_contract",
                            raw_event_accepted=False,
                            eligible_for_business_projection=False,
                            eligible_for_management_metrics=False,
                        )
                    mv_int_legacy = int(legacy_rule.get("measurementVersion", 1))
                    if raw_mv is not None:
                        try:
                            mv_int_legacy = int(raw_mv)
                        except (TypeError, ValueError):
                            return ContractValidationResult(
                                False,
                                "UNSUPPORTED_MEASUREMENT_VERSION",
                                f"invalid_version:{raw_mv}",
                                "unsupported_version",
                                raw_event_accepted=False,
                                eligible_for_business_projection=False,
                                eligible_for_management_metrics=False,
                            )
                        if mv_int_legacy not in supported_vers:
                            return ContractValidationResult(
                                False,
                                "UNSUPPORTED_MEASUREMENT_VERSION",
                                f"unsupported_legacy_version:{wf_id}:v{mv_int_legacy}",
                                "unsupported_version",
                                raw_event_accepted=False,
                                eligible_for_business_projection=False,
                                eligible_for_management_metrics=False,
                            )
                    if item_count > 100000:
                        return ContractValidationResult(
                            False,
                            "INVALID_ITEM_COUNT",
                            f"count_out_of_range:{wf_id}:{item_count}",
                            "invalid_contract",
                            raw_event_accepted=False,
                            eligible_for_business_projection=False,
                            eligible_for_management_metrics=False,
                        )
                    # Preserve original workflow_id & unit; do NOT rewrite historical identity.
                    return ContractValidationResult(
                        True,
                        classification="legacy_valid",
                        raw_event_accepted=True,
                        eligible_for_business_projection=True,
                        eligible_for_management_metrics=True,
                        normalized_metric_id=str(metric_id or legacy_rule.get("canonicalMetricId") or "default"),
                        normalized_business_unit=expected_unit,
                        normalized_measurement_version=mv_int_legacy,
                        normalization_source="legacy_workflow_alias",
                    )

                # 2. Events from a newer client catalog version (not yet approved on this server):
                #    safely persist raw event as catalog_pending_approval for recovery after catalog activation,
                #    NEVER admit into official management metrics until approved!
                if client_catalog_differs and (metric_id or business_unit):
                    if item_count > 100000:
                        return ContractValidationResult(
                            False,
                            "INVALID_ITEM_COUNT",
                            f"count_out_of_range:{wf_id}:{item_count}",
                            "invalid_contract",
                            raw_event_accepted=False,
                            eligible_for_business_projection=False,
                            eligible_for_management_metrics=False,
                        )
                    return ContractValidationResult(
                        True,
                        "CATALOG_VERSION_AHEAD",
                        f"workflow_pending_catalog_approval:{wf_id}",
                        classification="catalog_pending_approval",
                        raw_event_accepted=True,
                        eligible_for_business_projection=False,
                        eligible_for_management_metrics=False,
                        requires_review=True,
                    )

                if not metric_id and not business_unit:
                    return ContractValidationResult(
                        True,
                        classification="legacy_unclassified",
                        raw_event_accepted=True,
                        eligible_for_business_projection=False,
                        eligible_for_management_metrics=False,
                        requires_review=True,
                    )
                return ContractValidationResult(
                    False,
                    "WORKFLOW_UNKNOWN",
                    f"workflow_not_in_catalog:{wf_id}",
                    "rejected",
                    raw_event_accepted=False,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                )

            # Event with no metricId and no businessUnit: preserve raw event as legacy_unclassified, NEVER project into metrics.
            if not metric_id and not business_unit:
                return ContractValidationResult(
                    True,
                    classification="legacy_unclassified",
                    raw_event_accepted=True,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                    requires_review=True,
                )

            # Event missing metricId but carrying businessUnit (R601 core fix):
            # - If modern structured markers exist (measurementVersion >= 2, aggregation, or confirmation),
            #   treat strictly as incomplete_contract (raw kept for diagnostics, excluded from official metrics).
            # - Otherwise, only allow legacy_valid if it matches an approved v1 legacy unit AND passes count constraints.
            if not metric_id and business_unit:
                unit_str = str(business_unit)
                mv_int_opt: int | None = None
                if raw_mv is not None:
                    try:
                        mv_int_opt = int(raw_mv)
                    except (TypeError, ValueError):
                        return ContractValidationResult(
                            False,
                            "UNSUPPORTED_MEASUREMENT_VERSION",
                            f"invalid_version:{raw_mv}",
                            "unsupported_version",
                            raw_event_accepted=False,
                            eligible_for_business_projection=False,
                            eligible_for_management_metrics=False,
                        )
                has_modern_markers = (mv_int_opt is not None and mv_int_opt >= 2) or (agg is not None) or (conf is not None)
                if has_modern_markers:
                    return ContractValidationResult(
                        True,
                        "INCOMPLETE_CONTRACT",
                        f"missing_metric_id:{wf_id}:{unit_str}",
                        classification="incomplete_contract",
                        raw_event_accepted=True,
                        eligible_for_business_projection=False,
                        eligible_for_management_metrics=False,
                        requires_review=True,
                    )
                wf_metrics = self._metrics_by_wf.get(wf_id, {})
                matching_defs = [m for m in wf_metrics.values() if str(m.get("unit")) == unit_str]
                legacy_allowed = self._legacy_units.get(wf_id, set())
                if len(matching_defs) == 1:
                    mdef = matching_defs[0]
                    supported_vers = {int(v) for v in (mdef.get("supportedVersions") or [mdef.get("measurementVersion", 1)])}
                    if mv_int_opt is not None and mv_int_opt not in supported_vers:
                        return ContractValidationResult(
                            True,
                            "UNSUPPORTED_MEASUREMENT_VERSION",
                            f"unsupported_version:{wf_id}:{unit_str}:v{mv_int_opt}",
                            classification="unsupported_version",
                            raw_event_accepted=True,
                            eligible_for_business_projection=False,
                            eligible_for_management_metrics=False,
                            requires_review=True,
                        )
                    constraints = mdef.get("countConstraints") or {}
                    min_cnt = int(constraints.get("min", 0))
                    max_cnt = int(constraints.get("max", 100000))
                    if item_count < min_cnt or item_count > max_cnt:
                        return ContractValidationResult(
                            False,
                            "INVALID_ITEM_COUNT",
                            f"count_out_of_range:{unit_str}:{item_count}:allowed={min_cnt}..{max_cnt}",
                            "invalid_contract",
                            raw_event_accepted=False,
                            eligible_for_business_projection=False,
                            eligible_for_management_metrics=False,
                        )
                    if str(mdef.get("aggregation") or "sum") == "distinct" and max_cnt == 1 and item_count != 1:
                        return ContractValidationResult(
                            False,
                            "INVALID_ITEM_COUNT",
                            f"distinct_metric_requires_count_1:{unit_str}:{item_count}",
                            "invalid_contract",
                            raw_event_accepted=False,
                            eligible_for_business_projection=False,
                            eligible_for_management_metrics=False,
                        )
                    return ContractValidationResult(
                        True,
                        classification="legacy_valid",
                        raw_event_accepted=True,
                        eligible_for_business_projection=True,
                        eligible_for_management_metrics=True,
                        normalized_metric_id=str(mdef.get("metricId")),
                        normalized_business_unit=unit_str,
                        normalized_measurement_version=mv_int_opt
                        if mv_int_opt is not None
                        else int(mdef.get("measurementVersion", 1)),
                        normalization_source="legacy_v1_catalog",
                    )
                if unit_str in legacy_allowed:
                    if item_count > 1000:
                        return ContractValidationResult(
                            True,
                            "INCOMPLETE_CONTRACT",
                            f"legacy_unit_count_review:{wf_id}:{unit_str}:{item_count}",
                            classification="incomplete_contract",
                            raw_event_accepted=True,
                            eligible_for_business_projection=False,
                            eligible_for_management_metrics=False,
                            requires_review=True,
                        )
                    return ContractValidationResult(
                        True,
                        classification="legacy_valid",
                        raw_event_accepted=True,
                        eligible_for_business_projection=True,
                        eligible_for_management_metrics=True,
                        normalized_metric_id=f"legacy_{unit_str}",
                        normalized_business_unit=unit_str,
                        normalized_measurement_version=mv_int_opt if mv_int_opt is not None else 1,
                        normalization_source="approved_legacy_unit",
                    )
                return ContractValidationResult(
                    False,
                    "BUSINESS_UNIT_MISMATCH",
                    f"unregistered_unit_for_workflow:{wf_id}:{unit_str}",
                    "rejected",
                    raw_event_accepted=False,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                )

            # Full structured contract check when metricId is present.
            metric_str = str(metric_id)
            wf_metrics = self._metrics_by_wf.get(wf_id, {})
            metric_def = wf_metrics.get(metric_str)
            if metric_def is None:
                if client_catalog_differs:
                    return ContractValidationResult(
                        True,
                        "CATALOG_VERSION_AHEAD",
                        f"metric_pending_catalog_approval:{wf_id}:{metric_str}",
                        classification="catalog_pending_approval",
                        raw_event_accepted=True,
                        eligible_for_business_projection=False,
                        eligible_for_management_metrics=False,
                        requires_review=True,
                    )
                return ContractValidationResult(
                    False,
                    "METRIC_UNKNOWN",
                    f"metric_not_registered:{wf_id}:{metric_str}",
                    "rejected",
                    raw_event_accepted=False,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                )

            expected_unit = str(metric_def.get("unit") or "")
            norm_source: str | None = None
            if business_unit is None:
                norm_source = "catalog_by_metric_id"
            elif str(business_unit) != expected_unit:
                return ContractValidationResult(
                    False,
                    "BUSINESS_UNIT_MISMATCH",
                    f"unit_mismatch:{wf_id}:{metric_str}:expected={expected_unit}:got={business_unit}",
                    "invalid_contract",
                    raw_event_accepted=False,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                )

            supported_versions = {
                int(v) for v in (metric_def.get("supportedVersions") or [metric_def.get("measurementVersion", 1)])
            }
            norm_mv = int(metric_def.get("measurementVersion", 1))
            if raw_mv is not None:
                try:
                    mv_int = int(raw_mv)
                except (TypeError, ValueError):
                    return ContractValidationResult(
                        False,
                        "UNSUPPORTED_MEASUREMENT_VERSION",
                        f"invalid_version:{raw_mv}",
                        "unsupported_version",
                        raw_event_accepted=False,
                        eligible_for_business_projection=False,
                        eligible_for_management_metrics=False,
                    )
                if mv_int not in supported_versions:
                    return ContractValidationResult(
                        False,
                        "UNSUPPORTED_MEASUREMENT_VERSION",
                        f"unsupported_version:{wf_id}:{metric_str}:v{mv_int}",
                        "unsupported_version",
                        raw_event_accepted=False,
                        eligible_for_business_projection=False,
                        eligible_for_management_metrics=False,
                    )
                norm_mv = mv_int

            expected_agg = str(metric_def.get("aggregation") or "sum")
            if agg is not None and str(agg) != expected_agg:
                return ContractValidationResult(
                    False,
                    "INVALID_AGGREGATION",
                    f"aggregation_mismatch:{metric_str}:expected={expected_agg}:got={agg}",
                    "invalid_contract",
                    raw_event_accepted=False,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                )

            expected_conf = str(metric_def.get("confirmation") or "immediate")
            if conf is not None and str(conf) != expected_conf:
                return ContractValidationResult(
                    False,
                    "INVALID_CONFIRMATION",
                    f"confirmation_mismatch:{metric_str}:expected={expected_conf}:got={conf}",
                    "invalid_contract",
                    raw_event_accepted=False,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                )

            constraints = metric_def.get("countConstraints") or {}
            min_cnt = int(constraints.get("min", 0))
            max_cnt = int(constraints.get("max", 100000))
            if item_count < min_cnt or item_count > max_cnt:
                return ContractValidationResult(
                    False,
                    "INVALID_ITEM_COUNT",
                    f"count_out_of_range:{metric_str}:{item_count}:allowed={min_cnt}..{max_cnt}",
                    "invalid_contract",
                    raw_event_accepted=False,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                )

            if expected_agg == "distinct" and max_cnt == 1 and item_count != 1:
                return ContractValidationResult(
                    False,
                    "INVALID_ITEM_COUNT",
                    f"distinct_metric_requires_count_1:{metric_str}:{item_count}",
                    "invalid_contract",
                    raw_event_accepted=False,
                    eligible_for_business_projection=False,
                    eligible_for_management_metrics=False,
                )

            return ContractValidationResult(
                True,
                classification="valid",
                raw_event_accepted=True,
                eligible_for_business_projection=True,
                eligible_for_management_metrics=True,
                normalized_metric_id=metric_str,
                normalized_business_unit=expected_unit,
                normalized_measurement_version=norm_mv,
                normalization_source=norm_source,
            )

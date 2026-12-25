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
from typing import Any

DEFAULT_CATALOG_PATH = Path(__file__).resolve().parent.parent / "catalog" / "measurement-catalog.json"

ALLOWED_AGGREGATIONS = frozenset({"sum", "distinct", "count"})
ALLOWED_CONFIRMATIONS = frozenset({"immediate", "receipt_required", "external_confirmation", "not_applicable"})
ALLOWED_ITEM_OUTCOMES = frozenset({"detected", "processed", "pending", "verified", "failed", "skipped", "unknown"})


def _canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def compute_catalog_digest(catalog: dict[str, Any]) -> str:
    core = {
        "schemaVersion": catalog.get("schemaVersion"),
        "catalogVersion": catalog.get("catalogVersion"),
        "sourceRevision": catalog.get("sourceRevision"),
        "workflows": catalog.get("workflows"),
        "metrics": catalog.get("metrics"),
        "compatibility": catalog.get("compatibility"),
    }
    return hashlib.sha256(_canonical_json(core).encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class ContractValidationResult:
    ok: bool
    error_code: str | None = None
    reason: str | None = None
    classification: str = "valid"  # valid | legacy_valid | legacy_unclassified | rejected


class TrustedMeasurementCatalog:
    """Thread-safe immutable snapshot manager for the server-trusted measurement catalog."""

    def __init__(self, catalog_data: dict[str, Any] | None = None, *, verify_digest: bool = True) -> None:
        self._lock = threading.RLock()
        self._current: dict[str, Any] | None = None
        self._history: list[dict[str, Any]] = []
        self._workflows: dict[str, dict[str, Any]] = {}
        self._metrics_by_wf: dict[str, dict[str, dict[str, Any]]] = {}
        self._legacy_units: dict[str, set[str]] = {}
        if catalog_data is not None:
            self.activate(catalog_data, verify_digest=verify_digest)

    @classmethod
    def from_file(cls, path: Path = DEFAULT_CATALOG_PATH) -> TrustedMeasurementCatalog:
        if not path.is_file():
            return cls(None)
        data = json.loads(path.read_text(encoding="utf-8"))
        return cls(data, verify_digest=True)

    def _index_catalog(
        self, data: dict[str, Any]
    ) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, dict[str, Any]]], dict[str, set[str]]]:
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
        return workflows, metrics_by_wf, legacy_units

    def activate(self, data: dict[str, Any], *, verify_digest: bool = True) -> dict[str, Any]:
        if not isinstance(data, dict) or data.get("schemaVersion") != 1 or not isinstance(data.get("workflows"), list):
            raise ValueError("invalid_catalog_schema")
        if verify_digest:
            expected = str(data.get("contentDigest") or "")
            actual = compute_catalog_digest(data)
            if not expected or expected != actual:
                raise ValueError("catalog_digest_mismatch")
        workflows, metrics_by_wf, legacy_units = self._index_catalog(data)
        with self._lock:
            if self._current is not None:
                self._history.append(self._current)
            self._current = json.loads(json.dumps(data))
            self._workflows = workflows
            self._metrics_by_wf = metrics_by_wf
            self._legacy_units = legacy_units
            return self.summary()

    def rollback(self) -> dict[str, Any] | None:
        with self._lock:
            if not self._history:
                return None
            prev = self._history.pop()
            workflows, metrics_by_wf, legacy_units = self._index_catalog(prev)
            self._current = prev
            self._workflows = workflows
            self._metrics_by_wf = metrics_by_wf
            self._legacy_units = legacy_units
            return self.summary()

    def summary(self) -> dict[str, Any]:
        with self._lock:
            if self._current is None:
                return {"available": False, "catalogVersion": None, "workflowCount": 0, "metricCount": 0}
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
                "historyDepth": len(self._history),
            }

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
    ) -> ContractValidationResult:
        """Validate a `business.item.*` event against the trusted measurement catalog."""
        if not event_type.startswith("business.item."):
            return ContractValidationResult(ok=True)

        outcome_kind = event_type.split(".", 2)[2].strip().lower()
        if outcome_kind not in ALLOWED_ITEM_OUTCOMES:
            return ContractValidationResult(False, "INVALID_OUTCOME", f"unsupported_outcome:{outcome_kind}", "rejected")

        # Validate itemCount numeric hygiene regardless of catalog state.
        raw_count: Any = (metrics or {}).get("itemCount", 1)
        if isinstance(raw_count, bool) or not isinstance(raw_count, (int, float)):
            return ContractValidationResult(False, "INVALID_ITEM_COUNT", "item_count_not_numeric", "rejected")
        if not math.isfinite(float(raw_count)):
            return ContractValidationResult(False, "INVALID_ITEM_COUNT", "item_count_not_finite", "rejected")
        if float(raw_count) < 0:
            return ContractValidationResult(False, "INVALID_ITEM_COUNT", "item_count_negative", "rejected")
        if float(raw_count) != int(raw_count):
            return ContractValidationResult(False, "INVALID_ITEM_COUNT", "item_count_not_integer", "rejected")
        item_count = int(raw_count)

        attrs = attributes or {}
        wf_id = (workflow_id or "").strip()
        metric_id = attrs.get("metricId")
        business_unit = attrs.get("businessUnit")
        raw_mv = attrs.get("measurementVersion")
        agg = attrs.get("measurementAggregation")
        conf = attrs.get("measurementConfirmation")

        if agg is not None and str(agg) not in ALLOWED_AGGREGATIONS:
            return ContractValidationResult(False, "INVALID_AGGREGATION", f"invalid_aggregation:{agg}", "rejected")
        if conf is not None and str(conf) not in ALLOWED_CONFIRMATIONS:
            return ContractValidationResult(False, "INVALID_CONFIRMATION", f"invalid_confirmation:{conf}", "rejected")

        with self._lock:
            if self._current is None:
                # Fail closed only for explicitly structured unknown contracts when catalog is missing;
                # allow legacy unclassified events so ingestion does not lose historical data during recovery.
                if metric_id or business_unit:
                    return ContractValidationResult(
                        False, "CONTRACT_NOT_AVAILABLE", "measurement_catalog_unavailable", "rejected"
                    )
                return ContractValidationResult(True, classification="legacy_unclassified")

            wf_entry = self._workflows.get(wf_id)
            if wf_entry is None:
                # If a legacy client sent no metricId/businessUnit, classify as legacy_unclassified without rejecting.
                if not metric_id and not business_unit:
                    return ContractValidationResult(True, classification="legacy_unclassified")
                return ContractValidationResult(False, "WORKFLOW_UNKNOWN", f"workflow_not_in_catalog:{wf_id}", "rejected")

            # Legacy event with no metricId and no businessUnit: accept as legacy_unclassified (never guess unit).
            if not metric_id and not business_unit:
                return ContractValidationResult(True, classification="legacy_unclassified")

            # Legacy event with known legacy unit and no metricId (e.g., Phase 10.2 billing_record / report_file).
            if not metric_id and business_unit:
                unit_str = str(business_unit)
                legacy_allowed = self._legacy_units.get(wf_id, set())
                wf_metrics = self._metrics_by_wf.get(wf_id, {})
                current_units = {str(m.get("unit")) for m in wf_metrics.values()}
                if unit_str in current_units or unit_str in legacy_allowed:
                    return ContractValidationResult(True, classification="legacy_valid")
                return ContractValidationResult(
                    False, "BUSINESS_UNIT_MISMATCH", f"unregistered_unit_for_workflow:{wf_id}:{unit_str}", "rejected"
                )

            # Full structured contract check when metricId is present.
            metric_str = str(metric_id)
            wf_metrics = self._metrics_by_wf.get(wf_id, {})
            metric_def = wf_metrics.get(metric_str)
            if metric_def is None:
                return ContractValidationResult(
                    False, "METRIC_UNKNOWN", f"metric_not_registered:{wf_id}:{metric_str}", "rejected"
                )

            expected_unit = str(metric_def.get("unit") or "")
            if business_unit is not None and str(business_unit) != expected_unit:
                return ContractValidationResult(
                    False,
                    "BUSINESS_UNIT_MISMATCH",
                    f"unit_mismatch:{wf_id}:{metric_str}:expected={expected_unit}:got={business_unit}",
                    "rejected",
                )

            supported_versions = {
                int(v) for v in (metric_def.get("supportedVersions") or [metric_def.get("measurementVersion", 1)])
            }
            if raw_mv is not None:
                try:
                    mv_int = int(raw_mv)
                except (TypeError, ValueError):
                    return ContractValidationResult(
                        False, "UNSUPPORTED_MEASUREMENT_VERSION", f"invalid_version:{raw_mv}", "rejected"
                    )
                if mv_int not in supported_versions:
                    return ContractValidationResult(
                        False,
                        "UNSUPPORTED_MEASUREMENT_VERSION",
                        f"unsupported_version:{wf_id}:{metric_str}:v{mv_int}",
                        "rejected",
                    )

            expected_agg = str(metric_def.get("aggregation") or "sum")
            if agg is not None and str(agg) != expected_agg:
                return ContractValidationResult(
                    False,
                    "INVALID_AGGREGATION",
                    f"aggregation_mismatch:{metric_str}:expected={expected_agg}:got={agg}",
                    "rejected",
                )

            expected_conf = str(metric_def.get("confirmation") or "immediate")
            if conf is not None and str(conf) != expected_conf:
                return ContractValidationResult(
                    False,
                    "INVALID_CONFIRMATION",
                    f"confirmation_mismatch:{metric_str}:expected={expected_conf}:got={conf}",
                    "rejected",
                )

            constraints = metric_def.get("countConstraints") or {}
            min_cnt = int(constraints.get("min", 0))
            max_cnt = int(constraints.get("max", 100000))
            if item_count < min_cnt or item_count > max_cnt:
                return ContractValidationResult(
                    False,
                    "INVALID_ITEM_COUNT",
                    f"count_out_of_range:{metric_str}:{item_count}:allowed={min_cnt}..{max_cnt}",
                    "rejected",
                )

            if expected_agg == "distinct" and int(constraints.get("max", 100000)) == 1 and item_count != 1:
                return ContractValidationResult(
                    False,
                    "INVALID_ITEM_COUNT",
                    f"distinct_metric_requires_count_1:{metric_str}:{item_count}",
                    "rejected",
                )

            return ContractValidationResult(True, classification="valid")

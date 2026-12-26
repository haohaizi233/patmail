"""Phase 10.3-R5.1 B02: Catalog snapshot monotonicity, concurrent publish, and multi-instance PG sync."""

from __future__ import annotations

import copy
import threading
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.catalog_service import CatalogConflictError, MeasurementCatalogService
from app.domain.measurement_catalog import TrustedMeasurementCatalog, compute_catalog_digest, validate_catalog_candidate
from app.main import create_app


def _make_catalog(base: dict[str, Any], version: str, *, extra_wf: bool = False) -> dict[str, Any]:
    cand = copy.deepcopy(base)
    cand["schemaVersion"] = 2
    cand["catalogVersion"] = version
    if extra_wf:
        cand["workflows"].append(
            {
                "workflowId": f"temp-{version}",
                "categoryId": "test",
                "workflowVersion": "1.0.0",
                "measurementProfile": "explicit_item_verified",
                "primaryMetricId": "temp_metric",
                "metrics": [
                    {
                        "metricId": "temp_metric",
                        "unit": "temp_unit",
                        "measurementVersion": 1,
                        "aggregation": "sum",
                        "confirmation": "immediate",
                    }
                ],
            }
        )
    cand["contentDigest"] = compute_catalog_digest(cand)
    return cand


def _make_app(tmp_path: Path, name: str) -> tuple[TestClient, Any, dict[str, str]]:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / name}",
        environment="test",
        admin_api_key="mono-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-mono",
    )
    app = create_app(settings)
    client = TestClient(app)
    headers = {
        "X-Admin-Key": "mono-key",
        "X-Org-Id": "org-mono",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-mono",
    }
    return client, app, headers


def test_b02_publish_snapshot_refuses_regression_and_flags_conflict(tmp_path: Path) -> None:
    client, app, headers = _make_app(tmp_path, "mono.db")
    base = client.get("/api/v1/measurement-catalog", headers=headers).json()["catalog"]
    cat_b = _make_catalog(base, "10.3r51-b", extra_wf=True)
    cat_c = _make_catalog(base, "10.3r51-c", extra_wf=False)

    snap_b = validate_catalog_candidate(cat_b)
    snap_c = validate_catalog_candidate(cat_c)
    cat: TrustedMeasurementCatalog = app.state.measurement_catalog

    # Publish rev 3 (C).
    cat.publish_snapshot(snap_c, 3)
    assert cat.runtime_revision == 3
    assert cat.summary()["contentDigest"] == cat_c["contentDigest"]

    # Attempt to publish older rev 2 (B) -> MUST be refused!
    cat.publish_snapshot(snap_b, 2)
    assert cat.runtime_revision == 3
    assert cat.summary()["contentDigest"] == cat_c["contentDigest"]
    assert cat.summary()["lastReloadErrorCode"] == "CATALOG_REVISION_REGRESSION"

    # Attempt to publish SAME rev 3 with DIFFERENT digest (B) -> mark inconsistent!
    cat.publish_snapshot(snap_b, 3)
    assert cat.snapshot_consistent is False
    assert cat.recovery_pending is True
    assert cat.summary()["lastReloadErrorCode"] == "CATALOG_SNAPSHOT_CONFLICT"


def test_b02_idempotency_key_rejects_action_mismatch_and_rollback_replay(tmp_path: Path) -> None:
    client, app, headers = _make_app(tmp_path, "idem-action.db")
    svc: MeasurementCatalogService = app.state.catalog_service
    base = svc.catalog.export_full()
    cat_b = _make_catalog(base, "10.3r51-act-b", extra_wf=True)
    cat_c = _make_catalog(base, "10.3r51-act-c", extra_wf=False)

    svc.activate(cat_b, actor_id="a", organization_id="org-mono", actor_role="system_admin", idempotency_key="k-act")
    svc.activate(cat_c, actor_id="a", organization_id="org-mono", actor_role="system_admin", idempotency_key="k-act-2")

    # Using an activate idempotency key for rollback MUST raise CatalogConflictError!
    with pytest.raises(CatalogConflictError, match="idempotency_key_action_mismatch"):
        svc.rollback(actor_id="a", organization_id="org-mono", actor_role="system_admin", idempotency_key="k-act")

    # Real rollback creates higher revision (4), replaying rollback does NOT advance to 5.
    rb1 = svc.rollback(actor_id="a", organization_id="org-mono", actor_role="system_admin", idempotency_key="k-rb-1")
    assert rb1 is not None
    assert rb1["operation"]["revision"] == 4
    assert rb1["active"]["revision"] == 4

    rb2 = svc.rollback(actor_id="a", organization_id="org-mono", actor_role="system_admin", idempotency_key="k-rb-1")
    assert rb2 is not None
    assert rb2["idempotentReplay"] is True
    assert rb2["operation"]["revision"] == 4
    assert rb2["active"]["revision"] == 4
    assert svc.health_snapshot()["databaseRevision"] == 4


def test_b02_out_of_order_concurrent_publish_keeps_highest_revision(tmp_path: Path) -> None:
    _client, app, _headers = _make_app(tmp_path, "ooo.db")
    svc: MeasurementCatalogService = app.state.catalog_service
    base = svc.catalog.export_full()
    cat_b = _make_catalog(base, "10.3r51-ooo-b", extra_wf=True)
    cat_c = _make_catalog(base, "10.3r51-ooo-c", extra_wf=False)

    entered_b = threading.Event()
    release_b = threading.Event()

    def slow_hook(_snap: Any, rev: int) -> None:
        if rev == 2:
            entered_b.set()
            release_b.wait(timeout=5)

    def run_b() -> None:
        svc.activate(
            cat_b,
            actor_id="a",
            organization_id="org-mono",
            actor_role="system_admin",
            publish_hook=slow_hook,
        )

    t = threading.Thread(target=run_b)
    t.start()
    assert entered_b.wait(timeout=5)

    # C commits & publishes rev 3 BEFORE B resumes publishing rev 2!
    svc.activate(cat_c, actor_id="a", organization_id="org-mono", actor_role="system_admin")
    assert svc.catalog.runtime_revision == 3

    release_b.set()
    t.join(timeout=5)

    # Runtime MUST remain at rev 3 (C), never regressed to rev 2 (B)!
    assert svc.catalog.runtime_revision == 3
    assert svc.catalog.summary()["contentDigest"] == cat_c["contentDigest"]
    assert svc.health_snapshot()["databaseRevision"] == 3

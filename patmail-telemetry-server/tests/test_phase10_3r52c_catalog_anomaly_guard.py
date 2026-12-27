"""Phase 10.3-R5.2C C03: Catalog anomaly protection and atomic snapshot publication."""

from __future__ import annotations

import copy
import json
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _setup(db_url: str) -> tuple[TestClient, Any, dict[str, str], dict[str, Any]]:
    settings = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="c03-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-c03",
    )
    app = create_app(settings)
    client = TestClient(app)
    admin = {
        "X-Admin-Key": "c03-admin-key",
        "X-Org-Id": "org-c03",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-c03",
    }
    cat = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]
    return client, app, admin, cat


def _make_extra_wf_catalog(base_cat: dict[str, Any], version: str, extra_wf_id: str) -> dict[str, Any]:
    cand = copy.deepcopy(base_cat)
    cand["catalogVersion"] = version
    cand["workflows"].append(
        {
            "workflowId": extra_wf_id,
            "workflowVersion": "1.0.0",
            "category": "quality-check",
            "measurementProfile": "batch_verified",
            "primaryMetricId": f"{extra_wf_id}_verified",
            "metrics": [
                {
                    "metricId": f"{extra_wf_id}_verified",
                    "unit": "checked_record",
                    "aggregation": "sum",
                    "confirmation": "immediate",
                    "measurementVersion": 1,
                }
            ],
        }
    )
    cand["contentDigest"] = compute_catalog_digest(cand)
    return cand


def test_c03_missing_db_state_returns_503_not_stale_cache(managed_db_url: str) -> None:
    client, app, admin, cat1 = _setup(managed_db_url)
    cat2 = _make_extra_wf_catalog(cat1, "c03-rev2", "c03-extra-wf")
    act = client.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin)
    assert act.status_code == 200, act.text
    assert app.state.catalog_service.health_snapshot()["runtimeRevision"] == 2

    # Anomaly 1: delete singleton pointer row in DB after initialization.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("DELETE FROM measurement_catalog_state WHERE id = 'singleton'")

    cfg = client.get("/api/v1/telemetry/config")
    assert cfg.status_code == 503, cfg.text
    assert cfg.json()["detail"]["errorCode"] == "CATALOG_UNAVAILABLE"

    mc = client.get("/api/v1/measurement-catalog", headers=admin)
    assert mc.status_code == 503, mc.text

    health = app.state.catalog_service.health_snapshot()
    assert health["snapshotConsistent"] is False
    assert health["lastReloadErrorCode"] == "CATALOG_STATE_MISSING"


def test_c03_db_revision_regression_returns_503_and_preserves_runtime_rev(managed_db_url: str) -> None:
    client, app, admin, cat1 = _setup(managed_db_url)
    cat2 = _make_extra_wf_catalog(cat1, "c03-reg-rev2", "c03-reg-wf")
    assert client.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin).status_code == 200
    assert app.state.catalog_service.health_snapshot()["runtimeRevision"] == 2

    # Anomaly 2: DB pointer regresses to revision 1 / old digest.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_state SET revision = 1, active_digest = ? WHERE id = 'singleton'"),
            (cat1["contentDigest"],),
        )

    cfg = client.get("/api/v1/telemetry/config")
    assert cfg.status_code == 503, cfg.text

    health = app.state.catalog_service.health_snapshot()
    assert health["runtimeRevision"] == 2
    assert health["snapshotConsistent"] is False
    assert health["lastReloadErrorCode"] == "CATALOG_REVISION_REGRESSION"


def test_c03_same_revision_digest_conflict_rejected_without_poisoning_cache(managed_db_url: str) -> None:
    client, app, admin, cat1 = _setup(managed_db_url)
    cat2 = _make_extra_wf_catalog(cat1, "c03-conf-rev2", "c03-conf-wf")
    assert client.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin).status_code == 200

    # Anomaly 3: Same revision 2, but active_digest points to cat1 (different content).
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_state SET active_digest = ? WHERE id = 'singleton'"),
            (cat1["contentDigest"],),
        )

    cfg = client.get("/api/v1/telemetry/config")
    assert cfg.status_code == 503, cfg.text

    health = app.state.catalog_service.health_snapshot()
    assert health["runtimeRevision"] == 2
    assert health["activeCatalogDigest"] == cat2["contentDigest"]
    assert health["snapshotConsistent"] is False
    assert health["lastReloadErrorCode"] == "CATALOG_SNAPSHOT_CONFLICT"

    # Recovery: DB advances cleanly to rev 3 -> config & health recover to 200/consistent.
    cat3 = _make_extra_wf_catalog(cat2, "c03-conf-rev3", "c03-conf-wf-2")
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "INSERT INTO measurement_catalog_versions "
                "(content_digest, catalog_version, schema_version, catalog_json, is_active, activated_by, activated_at) "
                "VALUES (?, ?, ?, ?, 1, ?, ?)"
            ),
            (
                cat3["contentDigest"],
                cat3["catalogVersion"],
                cat3["schemaVersion"],
                json.dumps(cat3),
                "admin-c03",
                "2026-12-26T08:00:00Z",
            ),
        )
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_state SET revision = 3, active_digest = ? WHERE id = 'singleton'"),
            (cat3["contentDigest"],),
        )
        cur.execute(
            app.state.db.adapt_sql(
                "INSERT INTO measurement_catalog_history "
                "(revision, action, from_digest, to_digest, catalog_version, actor_id, organization_id, "
                "reason, idempotency_key, request_digest, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ),
            (
                3,
                "activate",
                cat2["contentDigest"],
                cat3["contentDigest"],
                cat3["catalogVersion"],
                "admin-c03",
                "org-c03",
                "recovery",
                None,
                cat3["contentDigest"],
                "2026-12-26T08:00:00Z",
            ),
        )

    cfg_ok = client.get("/api/v1/telemetry/config")
    assert cfg_ok.status_code == 200, cfg_ok.text
    assert cfg_ok.json()["catalogRevision"] == 3
    assert app.state.catalog_service.health_snapshot()["snapshotConsistent"] is True


def test_c03_single_batch_snapshot_stays_isolated_across_concurrent_activation(managed_db_url: str) -> None:
    client, app, admin, cat1 = _setup(managed_db_url)
    cat2 = _make_extra_wf_catalog(cat1, "c03-iso-rev2", "c03-iso-wf")

    snap_before = app.state.catalog_service.acquire_active_snapshot()
    assert snap_before.revision == 1
    assert "c03-iso-wf" not in snap_before.summary().get("workflowIds", [])

    # Concurrently activate rev 2.
    assert client.post("/api/v1/measurement-catalog/activate", json=cat2, headers=admin).status_code == 200

    # Existing snapshot remains pinned to rev 1.
    assert snap_before.revision == 1
    assert snap_before.catalog_digest == cat1["contentDigest"]
    assert snap_before.summary()["workflowCount"] == cat1_wf_count(cat1)

    # Next acquire sees rev 2.
    snap_after = app.state.catalog_service.acquire_active_snapshot()
    assert snap_after.revision == 2
    assert snap_after.catalog_digest == cat2["contentDigest"]
    assert snap_after.summary()["workflowCount"] == cat1_wf_count(cat1) + 1


def cat1_wf_count(cat: dict[str, Any]) -> int:
    return len(cat["workflows"])

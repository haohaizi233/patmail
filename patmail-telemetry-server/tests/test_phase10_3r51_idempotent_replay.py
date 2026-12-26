"""Phase 10.3-R5.1 B02: idempotent replay must NEVER regress runtime catalog revision."""

from __future__ import annotations

import copy
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _make_catalog(base: dict[str, Any], version: str, *, extra_wf: bool = False) -> dict[str, Any]:
    cand = copy.deepcopy(base)
    cand["schemaVersion"] = 2
    cand["catalogVersion"] = version
    if extra_wf:
        cand["workflows"].append(
            {
                "workflowId": "temp-b02-workflow",
                "categoryId": "test",
                "workflowVersion": "1.0.0",
                "measurementProfile": "explicit_item_verified",
                "primaryMetricId": "temp_b02_metric",
                "metrics": [
                    {
                        "metricId": "temp_b02_metric",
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


def test_b02_repro_replay_older_idempotency_key_must_not_regress_runtime(managed_db_url: str) -> None:
    settings = Settings(
        database_url=managed_db_url,
        environment="test",
        admin_api_key="b02-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-b02",
    )
    app = create_app(settings)
    client = TestClient(app)
    headers = {
        "X-Admin-Key": "b02-admin-key",
        "X-Org-Id": "org-b02",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-b02",
    }

    base = client.get("/api/v1/measurement-catalog", headers=headers).json()
    cat_b = _make_catalog(base["catalog"], "10.3r51-b", extra_wf=True)
    cat_c = _make_catalog(base["catalog"], "10.3r51-c", extra_wf=False)

    r_b = client.post(
        "/api/v1/measurement-catalog/activate?expectedRevision=1",
        json=cat_b,
        headers={**headers, "Idempotency-Key": "idem-b02-b"},
    )
    assert r_b.status_code == 200, r_b.text
    assert r_b.json()["health"]["runtimeRevision"] == 2
    assert r_b.json()["health"]["databaseRevision"] == 2

    r_c = client.post(
        "/api/v1/measurement-catalog/activate?expectedRevision=2",
        json=cat_c,
        headers={**headers, "Idempotency-Key": "idem-b02-c"},
    )
    assert r_c.status_code == 200, r_c.text
    assert r_c.json()["health"]["runtimeRevision"] == 3
    assert r_c.json()["health"]["databaseRevision"] == 3

    # Replay older Idempotency-Key for B.
    r_replay = client.post(
        "/api/v1/measurement-catalog/activate?expectedRevision=1",
        json=cat_b,
        headers={**headers, "Idempotency-Key": "idem-b02-b"},
    )
    assert r_replay.status_code == 200, r_replay.text
    # Check IMMEDIATELY on replay response & runtime memory before any sync_if_needed()!
    assert r_replay.json()["health"]["databaseRevision"] == 3
    assert r_replay.json()["health"]["runtimeRevision"] == 3
    assert r_replay.json()["health"]["activeCatalogDigest"] == cat_c["contentDigest"]
    assert app.state.measurement_catalog.runtime_revision == 3
    assert app.state.measurement_catalog.summary()["workflowCount"] == len(base["catalog"]["workflows"])

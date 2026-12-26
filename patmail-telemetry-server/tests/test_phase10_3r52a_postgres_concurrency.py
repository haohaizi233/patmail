"""Phase 10.3-R5.2A A03: Real PostgreSQL backend verification & multi-connection concurrency tests."""

from __future__ import annotations

import copy
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.catalog_service import CatalogConflictError, MeasurementCatalogService
from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app
from tests.db_factory import verify_database_backend

pytestmark = pytest.mark.postgres_only


def _make_settings(db_url: str) -> Settings:
    return Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="pg-conc-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-pg-conc",
    )


def _make_catalog(base: dict[str, Any], version: str) -> dict[str, Any]:
    cand = copy.deepcopy(base)
    cand["schemaVersion"] = 2
    cand["catalogVersion"] = version
    cand["contentDigest"] = compute_catalog_digest(cand)
    return cand


def test_pg_backend_self_verification(managed_db_url: str) -> None:
    from app.core.database import Database

    info = verify_database_backend(managed_db_url)
    assert info["requestedBackend"] == "postgresql"
    assert info["actualBackend"] == "postgresql"
    assert "PostgreSQL" in info["databaseVersion"]
    assert info["schemaName"].startswith("patmail_test_")
    db = Database(managed_db_url)
    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT 1")
        assert cur.fetchone() is not None


def test_pg_concurrent_catalog_activation_cas_race(managed_db_url: str) -> None:
    settings = _make_settings(managed_db_url)
    app = create_app(settings)
    base = app.state.catalog_service.acquire_active_snapshot().export_full()
    cands = [_make_catalog(base, f"10.3r52a-race-{i}") for i in range(4)]

    barrier = threading.Barrier(len(cands))
    results: list[str] = []
    lock = threading.Lock()

    def attempt(idx: int) -> None:
        svc: MeasurementCatalogService = create_app(settings).state.catalog_service
        barrier.wait(timeout=10)
        try:
            svc.activate(
                cands[idx],
                actor_id=f"admin-{idx}",
                organization_id="org-pg-conc",
                actor_role="system_admin",
                expected_revision=1,
            )
            outcome = "ok"
        except CatalogConflictError:
            outcome = "conflict"
        with lock:
            results.append(outcome)

    with ThreadPoolExecutor(max_workers=len(cands)) as ex:
        futs = [ex.submit(attempt, i) for i in range(len(cands))]
        for f in futs:
            f.result()

    assert results.count("ok") == 1, f"expected exactly 1 CAS winner, got {results}"
    assert results.count("conflict") == len(cands) - 1
    assert app.state.catalog_service.health_snapshot()["databaseRevision"] == 2
    assert app.state.catalog_service.acquire_active_snapshot().revision == 2


def test_pg_concurrent_batch_ingestion_during_catalog_activation(managed_db_url: str) -> None:
    settings = _make_settings(managed_db_url)
    app = create_app(settings)
    client = TestClient(app)
    headers = {
        "X-Admin-Key": "pg-conc-key",
        "X-Org-Id": "org-pg-conc",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-pg",
    }
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-pg"}, headers=headers)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-pg-1", "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "2.0.0"},
    )
    assert inst.status_code == 200
    inst_headers = {"Authorization": f"Bearer {inst.json()['token']}"}

    base = app.state.catalog_service.acquire_active_snapshot().export_full()
    cat_next = _make_catalog(base, "10.3r52a-pg-concurrent")
    barrier = threading.Barrier(3)

    def ingest_worker(batch_num: int) -> int:
        c = TestClient(create_app(settings))
        barrier.wait(timeout=10)
        res = c.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": f"pg-conc-batch-{batch_num}",
                "installationId": "inst-pg-1",
                "firstSequence": batch_num * 10 + 1,
                "lastSequence": batch_num * 10 + 2,
                "events": [
                    {
                        "schemaVersion": 1,
                        "eventId": f"pg-ev-{batch_num}-1",
                        "installationId": "inst-pg-1",
                        "sequence": batch_num * 10 + 1,
                        "occurredAt": "2026-12-26T12:00:00Z",
                        "eventType": "workflow.started",
                        "severity": "info",
                        "source": "extension",
                        "release": {"extensionVersion": "2.0.0"},
                        "workflow": {"workflowId": "hague", "runId": f"pg-run-{batch_num}"},
                        "outcome": {"status": "started"},
                    },
                    {
                        "schemaVersion": 1,
                        "eventId": f"pg-ev-{batch_num}-2",
                        "installationId": "inst-pg-1",
                        "sequence": batch_num * 10 + 2,
                        "occurredAt": "2026-12-26T12:00:05Z",
                        "eventType": "workflow.completed",
                        "severity": "info",
                        "source": "extension",
                        "release": {"extensionVersion": "2.0.0"},
                        "workflow": {"workflowId": "hague", "runId": f"pg-run-{batch_num}"},
                        "outcome": {"status": "success", "durationMs": 5000},
                    },
                ],
            },
            headers=inst_headers,
        )
        return res.status_code

    def activate_worker() -> int:
        c = TestClient(create_app(settings))
        barrier.wait(timeout=10)
        res = c.post("/api/v1/measurement-catalog/activate?expectedRevision=1", json=cat_next, headers=headers)
        return res.status_code

    with ThreadPoolExecutor(max_workers=3) as ex:
        f1 = ex.submit(ingest_worker, 1)
        f2 = ex.submit(ingest_worker, 2)
        fa = ex.submit(activate_worker)
        assert f1.result() == 200
        assert f2.result() == 200
        assert fa.result() == 200

    ov = client.get("/api/v1/metrics/overview", headers=headers).json()
    assert ov["totalRuns"] == 2
    rec = client.get("/api/v1/reconciliation", headers=headers).json()
    assert rec["consistent"] is True

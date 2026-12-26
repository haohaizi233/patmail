"""Phase 10.3-R5.2A A01: multi-instance consistent catalog snapshot verification (dual-backend)."""

from __future__ import annotations

import copy
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.core.database import Database
from app.domain.catalog_service import CatalogUnavailableError, MeasurementCatalogService
from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _make_settings(db_url: str, org_id: str = "org-a01") -> Settings:
    return Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="a01-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id=org_id,
    )


def _admin_headers(org_id: str = "org-a01") -> dict[str, str]:
    return {
        "X-Admin-Key": "a01-admin-key",
        "X-Org-Id": org_id,
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-a01",
    }


def _make_catalog(base: dict[str, Any], version: str, *, extra_wf: bool = False) -> dict[str, Any]:
    cand = copy.deepcopy(base)
    cand["schemaVersion"] = 2
    cand["catalogVersion"] = version
    if extra_wf:
        cand["workflows"].append(
            {
                "workflowId": "temp-a01-workflow",
                "categoryId": "test",
                "workflowVersion": "1.0.0",
                "measurementProfile": "explicit_item_verified",
                "primaryMetricId": "temp_a01_metric",
                "metrics": [
                    {
                        "metricId": "temp_a01_metric",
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


def _enroll(client: TestClient, headers: dict[str, str], inst_id: str = "inst-a01-1") -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=headers)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "2.0.0"},
    )
    assert inst.status_code == 200
    return {"Authorization": f"Bearer {inst.json()['token']}"}


def test_a01_instance_b_telemetry_config_sees_activated_and_rolled_back_catalog(managed_db_url: str) -> None:
    settings = _make_settings(managed_db_url)
    app_a = create_app(settings)
    app_b = create_app(settings)
    client_a = TestClient(app_a)
    client_b = TestClient(app_b)
    headers = _admin_headers()

    base = client_a.get("/api/v1/measurement-catalog", headers=headers).json()
    base_count = len(base["catalog"]["workflows"])
    cat_next = _make_catalog(base["catalog"], "10.3r52a-extra", extra_wf=True)

    act = client_a.post(
        "/api/v1/measurement-catalog/activate?expectedRevision=1",
        json=cat_next,
        headers={**headers, "Idempotency-Key": "idem-a01-extra"},
    )
    assert act.status_code == 200, act.text

    # Instance B sees rev 2 directly via /api/v1/telemetry/config without touching any admin endpoint.
    cfg_b = client_b.get("/api/v1/telemetry/config")
    assert cfg_b.status_code == 200, cfg_b.text
    assert cfg_b.json()["workflowCount"] == base_count + 1
    assert cfg_b.json()["catalogDigest"] == cat_next["contentDigest"]
    assert cfg_b.json()["catalogRevision"] == 2

    # Rollback on Instance A creates rev 3 -> Instance B sees rev 3 immediately.
    rb = client_a.post("/api/v1/measurement-catalog/rollback?expectedRevision=2", headers=headers)
    assert rb.status_code == 200, rb.text
    cfg_b2 = client_b.get("/api/v1/telemetry/config")
    assert cfg_b2.status_code == 200
    assert cfg_b2.json()["workflowCount"] == base_count
    assert cfg_b2.json()["catalogRevision"] == 3
    assert cfg_b2.json()["catalogDigest"] == base["catalog"]["contentDigest"]

    # Idempotent replay of earlier activation on Instance A MUST NOT regress Instance A or B.
    replay = client_a.post(
        "/api/v1/measurement-catalog/activate?expectedRevision=1",
        json=cat_next,
        headers={**headers, "Idempotency-Key": "idem-a01-extra"},
    )
    assert replay.status_code == 200
    assert client_a.get("/api/v1/telemetry/config").json()["catalogRevision"] == 3
    assert client_b.get("/api/v1/telemetry/config").json()["catalogRevision"] == 3


def test_a01_snapshot_immutability_and_constant_db_revision_checks(managed_db_url: str, monkeypatch: pytest.MonkeyPatch) -> None:
    settings = _make_settings(managed_db_url)
    app = create_app(settings)
    client = TestClient(app)
    headers = _admin_headers()
    inst_headers = _enroll(client, headers)

    svc: MeasurementCatalogService = app.state.catalog_service
    snap = svc.acquire_active_snapshot()
    exported = snap.export_full()
    exported["workflows"].clear()
    summary = snap.summary()
    summary["workflowCount"] = 9999

    # Subsequent reads MUST remain uncorrupted.
    assert svc.acquire_active_snapshot().summary()["workflowCount"] > 0
    assert len(svc.acquire_active_snapshot().export_full()["workflows"]) > 0

    # Verify DB revision+history check is O(1) (exactly 1 atomic query per batch) regardless of event count.
    orig_read_atomic = svc._read_state_and_history_atomic
    calls = 0

    def counting_read_atomic() -> tuple[tuple[int, str, str] | None, tuple[int, str] | None]:
        nonlocal calls
        calls += 1
        return orig_read_atomic()

    monkeypatch.setattr(svc, "_read_state_and_history_atomic", counting_read_atomic)

    for batch_idx, event_count in enumerate([1, 50], start=1):
        calls = 0
        events = [
            {
                "schemaVersion": 1,
                "eventId": f"ev-o1-{batch_idx}-{i}",
                "installationId": "inst-a01-1",
                "sequence": batch_idx * 100 + i,
                "occurredAt": "2026-12-26T12:00:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": f"run-o1-{batch_idx}-{i}"},
                "outcome": {"status": "started"},
            }
            for i in range(event_count)
        ]
        res = client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": f"batch-o1-{batch_idx}",
                "installationId": "inst-a01-1",
                "firstSequence": batch_idx * 100,
                "lastSequence": batch_idx * 100 + event_count - 1,
                "events": events,
            },
            headers=inst_headers,
        )
        assert res.status_code == 200, res.text
        assert calls == 1, f"expected O(1) revision check for {event_count} events, got {calls}"


def test_a01_catalog_unavailable_returns_503_safely(managed_db_url: str, monkeypatch: pytest.MonkeyPatch) -> None:
    settings = _make_settings(managed_db_url)
    app = create_app(settings)
    client = TestClient(app)
    svc: MeasurementCatalogService = app.state.catalog_service

    def boom() -> Any:
        raise CatalogUnavailableError("db_unreachable")

    monkeypatch.setattr(svc, "acquire_active_snapshot", boom)

    r_cfg = client.get("/api/v1/telemetry/config")
    assert r_cfg.status_code == 503
    assert r_cfg.json()["detail"]["errorCode"] == "CATALOG_UNAVAILABLE"

    r_batch = client.post(
        "/api/v1/telemetry/events/batch",
        json={"protocolVersion": 1, "batchId": "b", "installationId": "i", "firstSequence": 1, "lastSequence": 1, "events": []},
        headers={"Authorization": "Bearer dummy"},
    )
    assert r_batch.status_code == 503
    assert r_batch.json()["detail"]["errorCode"] == "CATALOG_UNAVAILABLE"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _wait_ready(base_url: str, timeout_s: float = 15.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            r = httpx.get(f"{base_url}/readyz", timeout=1.0)
            if r.status_code == 200:
                return
        except Exception:
            pass
        time.sleep(0.15)
    raise RuntimeError(f"uvicorn instance did not become ready at {base_url}")


def test_a01_two_independent_uvicorn_processes_share_consistent_catalog(managed_db_url: str) -> None:
    port_a = _free_port()
    port_b = _free_port()
    env = {
        **__import__("os").environ,
        "TELEMETRY_DATABASE_URL": managed_db_url,
        "TELEMETRY_ENV": "test",
        "TELEMETRY_ADMIN_KEY": "a01-proc-key",
        "TELEMETRY_ALLOW_DEV_HEADER_AUTH": "1",
    }
    server_dir = str(Path(__file__).resolve().parent.parent)
    base_a = f"http://127.0.0.1:{port_a}"
    base_b = f"http://127.0.0.1:{port_b}"
    headers = {
        "X-Admin-Key": "a01-proc-key",
        "X-Org-Id": "org-a01-proc",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-proc",
    }
    proc_a: subprocess.Popen[bytes] | None = None
    proc_b: subprocess.Popen[bytes] | None = None
    try:
        proc_a = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(port_a)],
            cwd=server_dir,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        _wait_ready(base_a)
        proc_b = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(port_b)],
            cwd=server_dir,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        _wait_ready(base_b)
        base_cat = httpx.get(f"{base_a}/api/v1/measurement-catalog", headers=headers, timeout=5.0).json()["catalog"]
        base_count = len(base_cat["workflows"])
        cat_next = _make_catalog(base_cat, "10.3r52a-proc-extra", extra_wf=True)

        act = httpx.post(
            f"{base_a}/api/v1/measurement-catalog/activate?expectedRevision=1",
            json=cat_next,
            headers={**headers, "Idempotency-Key": "idem-proc-1"},
            timeout=5.0,
        )
        assert act.status_code == 200, act.text

        cfg_b = httpx.get(f"{base_b}/api/v1/telemetry/config", timeout=5.0)
        assert cfg_b.status_code == 200
        assert cfg_b.json()["workflowCount"] == base_count + 1
        assert cfg_b.json()["catalogDigest"] == cat_next["contentDigest"]
        assert cfg_b.json()["catalogRevision"] == 2

        # Independently verify persisted authoritative DB state on the configured backend.
        with Database(managed_db_url).transaction() as conn:
            cur = conn.cursor()
            cur.execute("SELECT revision, active_digest FROM measurement_catalog_state WHERE id = 'singleton'")
            row = cur.fetchone()
            assert row is not None
            assert int(row["revision"] if hasattr(row, "keys") else row[0]) == 2
            assert str(row["active_digest"] if hasattr(row, "keys") else row[1]) == cat_next["contentDigest"]
    finally:
        for p in (proc_a, proc_b):
            if p is not None:
                p.terminate()
        for p in (proc_a, proc_b):
            if p is not None:
                try:
                    p.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    p.kill()

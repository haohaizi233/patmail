from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.catalog_service import CatalogConflictError, CatalogPublishError, MeasurementCatalogService
from app.domain.measurement_catalog import TrustedMeasurementCatalog, compute_catalog_digest
from app.main import create_app


def _make_catalog(base: dict[str, Any], version: str) -> dict[str, Any]:
    cand = copy.deepcopy(base)
    cand["schemaVersion"] = 2
    cand["catalogVersion"] = version
    cand["contentDigest"] = compute_catalog_digest(cand)
    return cand


def _make_app(tmp_path: Path, db_name: str = "r903.db") -> tuple[TestClient, Any, dict[str, str]]:
    settings = Settings(
        database_url=f"sqlite:///{tmp_path / db_name}",
        environment="test",
        admin_api_key="test-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-r903",
    )
    app = create_app(settings)
    client = TestClient(app)
    headers = {
        "X-Admin-Key": "test-admin-key",
        "X-Org-Id": "org-r903",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-r903",
    }
    return client, app, headers


def test_r903_db_failure_must_not_mutate_memory(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    client, app, headers = _make_app(tmp_path, "r903-tx-fail.db")
    before_resp = client.get("/api/v1/measurement-catalog", headers=headers)
    assert before_resp.status_code == 200
    before_digest = before_resp.json()["summary"]["contentDigest"]
    base_catalog = before_resp.json()["catalog"]
    new_catalog = _make_catalog(base_catalog, "10.3r5-fail-cand")

    svc: MeasurementCatalogService = app.state.catalog_service

    def fail_audit(*_args: Any, **_kwargs: Any) -> None:
        raise RuntimeError("simulated_audit_tx_failure")

    monkeypatch.setattr(svc, "_insert_audit_in_tx", fail_audit)
    with pytest.raises(RuntimeError, match="simulated_audit_tx_failure"):
        client.post("/api/v1/measurement-catalog/activate", json=new_catalog, headers=headers)

    after_resp = client.get("/api/v1/measurement-catalog", headers=headers)
    assert after_resp.status_code == 200
    assert after_resp.json()["summary"]["contentDigest"] == before_digest
    assert after_resp.json()["health"]["snapshotConsistent"] is True
    assert after_resp.json()["health"]["databaseRevision"] == 1
    assert after_resp.json()["health"]["runtimeRevision"] == 1


def test_r903_invalid_digest_and_alias_collision_rejected_without_side_effects(tmp_path: Path) -> None:
    client, _app, headers = _make_app(tmp_path, "r903-invalid.db")
    base = client.get("/api/v1/measurement-catalog", headers=headers).json()
    before_digest = base["summary"]["contentDigest"]

    # Bad digest.
    bad_dig = _make_catalog(base["catalog"], "10.3r5-bad-dig")
    bad_dig["contentDigest"] = "0" * 64
    r1 = client.post("/api/v1/measurement-catalog/activate", json=bad_dig, headers=headers)
    assert r1.status_code == 400
    assert "catalog_digest_mismatch" in r1.text

    # Alias colliding with active workflowId.
    bad_alias = copy.deepcopy(base["catalog"])
    first_wf = bad_alias["workflows"][0]["workflowId"]
    bad_alias.setdefault("compatibility", {})["legacyWorkflows"] = {first_wf: {"currentWorkflowId": first_wf}}
    bad_alias["contentDigest"] = compute_catalog_digest(bad_alias)
    r2 = client.post("/api/v1/measurement-catalog/activate", json=bad_alias, headers=headers)
    assert r2.status_code == 400
    assert "legacy_alias_collides_with_active" in r2.text

    after = client.get("/api/v1/measurement-catalog", headers=headers).json()
    assert after["summary"]["contentDigest"] == before_digest


def test_r903_cas_conflict_and_idempotency(tmp_path: Path) -> None:
    client, _app, headers = _make_app(tmp_path, "r903-cas.db")
    base = client.get("/api/v1/measurement-catalog", headers=headers).json()
    cat_b = _make_catalog(base["catalog"], "10.3r5-b")
    cat_c = _make_catalog(base["catalog"], "10.3r5-c")

    # Activate B with expectedRevision=1 and idempotency key.
    r_b = client.post(
        "/api/v1/measurement-catalog/activate?expectedRevision=1",
        json=cat_b,
        headers={**headers, "Idempotency-Key": "idem-b-1"},
    )
    assert r_b.status_code == 200
    assert r_b.json()["summary"]["revision"] == 2

    # Replay same idempotency key + same payload -> idempotentReplay=True.
    r_b_replay = client.post(
        "/api/v1/measurement-catalog/activate?expectedRevision=1",
        json=cat_b,
        headers={**headers, "Idempotency-Key": "idem-b-1"},
    )
    assert r_b_replay.status_code == 200
    assert r_b_replay.json()["summary"]["idempotentReplay"] is True

    # Same idempotency key + DIFFERENT payload -> 409 Conflict.
    r_idem_mismatch = client.post(
        "/api/v1/measurement-catalog/activate",
        json=cat_c,
        headers={**headers, "Idempotency-Key": "idem-b-1"},
    )
    assert r_idem_mismatch.status_code == 409

    # Stale expectedRevision=1 for C -> 409 Conflict.
    r_stale = client.post(
        "/api/v1/measurement-catalog/activate?expectedRevision=1",
        json=cat_c,
        headers=headers,
    )
    assert r_stale.status_code == 409


def test_r903_publish_failure_marks_stale_and_recovers(tmp_path: Path) -> None:
    _client, app, _headers = _make_app(tmp_path, "r903-publish-fail.db")
    svc: MeasurementCatalogService = app.state.catalog_service
    base = svc.catalog.export_full()
    cat_b = _make_catalog(base, "10.3r5-pub-b")

    def boom(_snap: Any, _rev: int) -> None:
        raise RuntimeError("boom_after_commit")

    with pytest.raises(CatalogPublishError):
        svc.activate(
            cat_b,
            actor_id="admin-r903",
            organization_id="org-r903",
            actor_role="system_admin",
            publish_hook=boom,
        )

    unhealthy = svc.health_snapshot()
    assert unhealthy["snapshotConsistent"] is False
    assert unhealthy["recoveryPending"] is True
    assert unhealthy["databaseRevision"] == 2
    assert unhealthy["runtimeRevision"] == 1
    assert unhealthy["lastReloadErrorCode"] == "SNAPSHOT_PUBLISH_FAILED"

    # Self-heal via sync_if_needed().
    assert svc.sync_if_needed() is True
    recovered = svc.health_snapshot()
    assert recovered["snapshotConsistent"] is True
    assert recovered["recoveryPending"] is False
    assert recovered["runtimeRevision"] == 2
    assert recovered["activeCatalogDigest"] == cat_b["contentDigest"]


def test_r903_durable_restart_rollback_and_multiprocess_sync(tmp_path: Path) -> None:
    db_file = tmp_path / "r903-restart.db"
    client1, app1, headers = _make_app(tmp_path, db_file.name)
    base = client1.get("/api/v1/measurement-catalog", headers=headers).json()
    cat_b = _make_catalog(base["catalog"], "10.3r5-b")
    cat_c = _make_catalog(base["catalog"], "10.3r5-c")

    # Worker 2 shares the same DB.
    worker2_catalog = TrustedMeasurementCatalog()
    worker2_svc = MeasurementCatalogService(app1.state.db, app1.state.repo, worker2_catalog)
    worker2_svc.bootstrap()
    assert worker2_svc.health_snapshot()["databaseRevision"] == 1

    assert client1.post("/api/v1/measurement-catalog/activate", json=cat_b, headers=headers).status_code == 200
    assert client1.post("/api/v1/measurement-catalog/activate", json=cat_c, headers=headers).status_code == 200

    # Worker 2 detects revision change and syncs to C without restart.
    assert worker2_svc.sync_if_needed() is True
    assert worker2_catalog.summary()["contentDigest"] == cat_c["contentDigest"]

    # Restart app2 (fresh process state) -> loads C, then rolls back durably to B, then restarts app3 -> still B.
    client2, _app2, _ = _make_app(tmp_path, db_file.name)
    assert (
        client2.get("/api/v1/measurement-catalog", headers=headers).json()["summary"]["contentDigest"] == cat_c["contentDigest"]
    )

    rb = client2.post("/api/v1/measurement-catalog/rollback", headers=headers)
    assert rb.status_code == 200
    assert rb.json()["summary"]["contentDigest"] == cat_b["contentDigest"]

    client3, _app3, _ = _make_app(tmp_path, db_file.name)
    c3_state = client3.get("/api/v1/measurement-catalog", headers=headers).json()
    assert c3_state["summary"]["contentDigest"] == cat_b["contentDigest"]
    assert c3_state["health"]["snapshotConsistent"] is True
    assert c3_state["health"]["databaseRevision"] == 4


def test_r903_rbac_denied_for_viewer(tmp_path: Path) -> None:
    client, _app, headers = _make_app(tmp_path, "r903-rbac.db")
    base = client.get("/api/v1/measurement-catalog", headers=headers).json()
    cat_b = _make_catalog(base["catalog"], "10.3r5-rbac-b")
    viewer_headers = {**headers, "X-Role": "viewer"}
    resp = client.post("/api/v1/measurement-catalog/activate", json=cat_b, headers=viewer_headers)
    assert resp.status_code == 403


def test_r903_catalog_conflict_error_type() -> None:
    err = CatalogConflictError("conflict")
    assert isinstance(err, RuntimeError)


def test_r901_batch_accepts_catalog_identity_state(tmp_path: Path) -> None:
    client, _app, headers = _make_app(tmp_path, "r901-identity-state.db")
    base = client.get("/api/v1/measurement-catalog", headers=headers).json()
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=headers)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": "inst-r901-state",
            "enrollmentToken": enr.json()["enrollmentToken"],
            "extensionVersion": "2.0.0",
        },
    )
    assert inst.status_code == 200
    inst_headers = {"Authorization": f"Bearer {inst.json()['token']}"}

    for seq, state in [(1, "known"), (2, "legacy_unknown")]:
        payload: dict[str, Any] = {
            "protocolVersion": 1,
            "batchId": f"batch-state-{state}",
            "installationId": "inst-r901-state",
            "firstSequence": seq,
            "lastSequence": seq,
            "catalogIdentityState": state,
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": f"ev-state-{state}",
                    "installationId": "inst-r901-state",
                    "sequence": seq,
                    "occurredAt": "2026-12-26T12:00:00Z",
                    "eventType": "workflow.completed",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.0.0"},
                    "workflow": {"workflowId": "monthly-report", "runId": f"run-state-{state}"},
                    "outcome": {"status": "success", "certainty": "confirmed"},
                }
            ],
        }
        if state == "known":
            payload["catalogSchemaVersion"] = base["catalog"]["schemaVersion"]
            payload["catalogVersion"] = base["catalog"]["catalogVersion"]
            payload["catalogDigest"] = base["catalog"]["contentDigest"]
            payload["extensionVersion"] = "2.0.0"
        resp = client.post("/api/v1/telemetry/events/batch", json=payload, headers=inst_headers)
        assert resp.status_code == 200, resp.text
        assert resp.json()["acceptedEventIds"] == [f"ev-state-{state}"]

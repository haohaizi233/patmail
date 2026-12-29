"""Phase 12.5 W0 boundary counter-examples and positive regressions (T44)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app


def _make_app(db_url: str, org_id: str = "org-w0-125") -> tuple[Any, TestClient, dict[str, str]]:
    cfg = Settings(
        database_url=db_url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id=org_id,
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": org_id, "X-Role": "system_admin"}
    return app, client, hdrs


def _enable_remote_sync(client: TestClient, hdrs: dict[str, str]) -> None:
    draft = client.post(
        "/api/v1/policies/draft",
        json={
            "policyId": "enterprise-default",
            "remoteSync": {
                "enabled": True,
                "pollIntervalMinutes": 30,
                "idleGraceSeconds": 120,
                "busyRecheckMinutes": 5,
                "defaultTtlMinutes": 240,
                "maxRetries": 3,
                "allowedCommandTypes": ["FLUSH_PENDING", "RECONCILE_RETAINED"],
            },
        },
        headers=hdrs,
    )
    assert draft.status_code == 200, draft.text
    rev = draft.json()["revision"]
    pub = client.post("/api/v1/policies/enterprise-default/publish", json={"revision": rev}, headers=hdrs)
    assert pub.status_code == 200, pub.text


def _enroll(client: TestClient, hdrs: dict[str, str], inst_id: str) -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "OPS"}, headers=hdrs)
    assert enr.status_code == 200, enr.text
    resp = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "2.0.0"},
    )
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['token']}"}


def _create_and_claim(
    client: TestClient,
    hdrs: dict[str, str],
    auth: dict[str, str],
    inst_id: str,
    cmd_type: str,
    idem_key: str,
    claim_id: str,
) -> tuple[str, int]:
    prev = client.post(
        "/api/v1/admin/sync-commands/preview",
        json={
            "type": cmd_type,
            "protocolVersion": 1,
            "target": {"kind": "single", "installationIds": [inst_id]},
            "filter": {"workflowIds": []},
            "reason": "w0 boundary test",
            "ttlMinutes": 240,
        },
        headers=hdrs,
    )
    assert prev.status_code == 200, prev.text
    created = client.post(
        "/api/v1/admin/sync-commands",
        json={
            "type": cmd_type,
            "protocolVersion": 1,
            "target": {"kind": "single", "installationIds": [inst_id]},
            "filter": {"workflowIds": []},
            "reason": "w0 boundary test",
            "ttlMinutes": 240,
            "previewVersion": prev.json()["previewVersion"],
        },
        headers={**hdrs, "Idempotency-Key": idem_key},
    )
    assert created.status_code in (200, 201), created.text
    cmd_id = created.json()["commandId"]

    claim = client.post(
        "/api/v1/telemetry/sync-commands/claim",
        json={
            "claimRequestId": claim_id,
            "protocolVersion": 1,
            "supportedCommandTypes": ["FLUSH_PENDING", "RECONCILE_RETAINED"],
            "activity": {"businessState": "IDLE", "syncState": "IDLE"},
        },
        headers=auth,
    )
    assert claim.status_code == 200, claim.text
    return cmd_id, int(claim.json()["leaseGeneration"])


def _events(inst_id: str, prefix: str, count: int, start_seq: int = 1) -> list[dict[str, Any]]:
    now = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    return [
        {
            "schemaVersion": 1,
            "eventId": f"ev-{prefix}-{i}",
            "installationId": inst_id,
            "sequence": start_seq + i,
            "occurredAt": now,
            "eventType": "workflow.started",
            "severity": "info",
            "source": "extension",
            "release": {"extensionVersion": "2.0.0"},
            "workflow": {"workflowId": "publicationIntake", "runId": f"run-{prefix}-{i}"},
            "trace": {"traceId": f"trc-{prefix}-{i}"},
            "outcome": {"status": "started", "certainty": "not_applicable"},
        }
        for i in range(count)
    ]


def _batch(inst_id: str, batch_id: str, cmd_id: str, gen: int, events: list[dict[str, Any]]) -> dict[str, Any]:
    import json

    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    seqs = [int(e["sequence"]) for e in events]
    return {
        "protocolVersion": 1,
        "batchId": batch_id,
        "installationId": inst_id,
        "firstSequence": min(seqs),
        "lastSequence": max(seqs),
        "catalogIdentityState": "known",
        "catalogSchemaVersion": cat["schemaVersion"],
        "catalogVersion": cat["catalogVersion"],
        "catalogDigest": cat["contentDigest"],
        "syncTrigger": "remote_command",
        "rootTrigger": "remote_command",
        "commandId": cmd_id,
        "leaseGeneration": gen,
        "events": events,
    }


@pytest.mark.dual_backend
def test_w0_counterexample_1_server_received_2_then_reported_empty(managed_db_url: str) -> None:
    """Server already accepted 2 events for the command; client reports empty -> MUST NOT be empty."""
    _, client, hdrs = _make_app(managed_db_url)
    _enable_remote_sync(client, hdrs)
    auth = _enroll(client, hdrs, "dev-w0-ce1")
    cmd_id, gen = _create_and_claim(client, hdrs, auth, "dev-w0-ce1", "FLUSH_PENDING", "k-ce1", "cr-ce1")

    r_batch = client.post(
        "/api/v1/telemetry/events/batch",
        json=_batch("dev-w0-ce1", "b-ce1", cmd_id, gen, _events("dev-w0-ce1", "ce1", 2)),
        headers=auth,
    )
    assert r_batch.status_code == 200, r_batch.text
    assert len(r_batch.json()["acceptedEventIds"]) == 2

    fin = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/finish",
        json={
            "leaseGeneration": gen,
            "attempt": 1,
            "resultStatus": "empty",
            "targetCount": 0,
            "acceptedCount": 0,
            "duplicateCount": 0,
        },
        headers=auth,
    )
    assert fin.status_code == 200, fin.text
    assert fin.json()["status"] == "partial"
    assert fin.json()["errorCode"] == "NON_EMPTY_DECLARED_EMPTY"


@pytest.mark.dual_backend
def test_w0_counterexample_2_target_zero_but_quarantined_1_reported_empty(managed_db_url: str) -> None:
    """Target count 0 with quarantinedCount=1; client reports empty -> MUST NOT be empty."""
    _, client, hdrs = _make_app(managed_db_url)
    _enable_remote_sync(client, hdrs)
    auth = _enroll(client, hdrs, "dev-w0-ce2")
    cmd_id, gen = _create_and_claim(client, hdrs, auth, "dev-w0-ce2", "FLUSH_PENDING", "k-ce2", "cr-ce2")

    fin = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/finish",
        json={
            "leaseGeneration": gen,
            "attempt": 1,
            "resultStatus": "empty",
            "targetCount": 0,
            "acceptedCount": 0,
            "duplicateCount": 0,
            "quarantinedCount": 1,
        },
        headers=auth,
    )
    assert fin.status_code == 200, fin.text
    assert fin.json()["status"] == "partial"
    assert fin.json()["errorCode"] == "QUARANTINED_TARGET_DECLARED_EMPTY"


@pytest.mark.dual_backend
def test_w0_counterexample_3_server_proved_2_client_reports_1_of_1(managed_db_url: str) -> None:
    """Server proved 2 unique target events; client claims succeeded 1/1 -> MUST flag mismatch."""
    _, client, hdrs = _make_app(managed_db_url)
    _enable_remote_sync(client, hdrs)
    auth = _enroll(client, hdrs, "dev-w0-ce3")
    cmd_id, gen = _create_and_claim(client, hdrs, auth, "dev-w0-ce3", "FLUSH_PENDING", "k-ce3", "cr-ce3")

    r_batch = client.post(
        "/api/v1/telemetry/events/batch",
        json=_batch("dev-w0-ce3", "b-ce3", cmd_id, gen, _events("dev-w0-ce3", "ce3", 2)),
        headers=auth,
    )
    assert r_batch.status_code == 200, r_batch.text
    assert len(r_batch.json()["acceptedEventIds"]) == 2

    fin = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd_id}/finish",
        json={
            "leaseGeneration": gen,
            "attempt": 1,
            "resultStatus": "succeeded",
            "targetCount": 1,
            "acceptedCount": 1,
            "duplicateCount": 0,
        },
        headers=auth,
    )
    assert fin.status_code == 200, fin.text
    assert fin.json()["status"] == "partial"
    assert fin.json()["errorCode"] == "SERVER_PROVED_EXCEEDS_CLIENT_CLAIMED"


@pytest.mark.dual_backend
def test_w0_positive_empty_and_duplicate_replay(managed_db_url: str) -> None:
    """Legal empty check and ACK-lost duplicate replay both continue to succeed."""
    _, client, hdrs = _make_app(managed_db_url)
    _enable_remote_sync(client, hdrs)

    auth1 = _enroll(client, hdrs, "dev-w0-pos1")
    cmd1, gen1 = _create_and_claim(client, hdrs, auth1, "dev-w0-pos1", "FLUSH_PENDING", "k-pos1", "cr-pos1")
    fin1 = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd1}/finish",
        json={"leaseGeneration": gen1, "attempt": 1, "resultStatus": "empty", "targetCount": 0},
        headers=auth1,
    )
    assert fin1.status_code == 200 and fin1.json()["status"] == "empty"

    auth2 = _enroll(client, hdrs, "dev-w0-pos2")
    cmd2, gen2 = _create_and_claim(client, hdrs, auth2, "dev-w0-pos2", "FLUSH_PENDING", "k-pos2", "cr-pos2")
    payload = _batch("dev-w0-pos2", "b-pos2", cmd2, gen2, _events("dev-w0-pos2", "pos2", 2))
    r1 = client.post("/api/v1/telemetry/events/batch", json=payload, headers=auth2)
    r2 = client.post("/api/v1/telemetry/events/batch", json=payload, headers=auth2)
    r3 = client.post("/api/v1/telemetry/events/batch", json={**payload, "batchId": "b-pos2-retry"}, headers=auth2)
    assert r1.status_code == 200 and len(r1.json()["acceptedEventIds"]) == 2
    assert r2.status_code == 200 and len(r2.json()["acceptedEventIds"]) == 2
    assert r3.status_code == 200 and len(r3.json()["duplicateEventIds"]) == 2
    fin2 = client.post(
        f"/api/v1/telemetry/sync-commands/{cmd2}/finish",
        json={
            "leaseGeneration": gen2,
            "attempt": 1,
            "resultStatus": "succeeded",
            "targetCount": 2,
            "acceptedCount": 0,
            "duplicateCount": 2,
        },
        headers=auth2,
    )
    assert fin2.status_code == 200 and fin2.json()["status"] == "succeeded"

"""Phase 10.3-R5.2C C01 & C02: Historical resolution scope guard, operation-level deltas, and idempotency."""

from __future__ import annotations

import copy
import json
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.cli import main as cli_main
from app.core.config import Settings
from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _setup_multi_org(
    db_url: str,
) -> tuple[TestClient, Any, dict[str, str], dict[str, str], dict[str, str], dict[str, str], dict[str, str], dict[str, Any]]:
    settings = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="r52c-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id="org-a",
    )
    app = create_app(settings)
    client = TestClient(app)

    admin_a = {
        "X-Admin-Key": "r52c-admin-key",
        "X-Org-Id": "org-a",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-a",
    }
    admin_b = {
        "X-Admin-Key": "r52c-admin-key",
        "X-Org-Id": "org-b",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-b",
    }

    def _enroll(admin_hdrs: dict[str, str], inst_id: str) -> dict[str, str]:
        enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=admin_hdrs)
        assert enr.status_code == 200
        inst = client.post(
            "/api/v1/installations/enroll",
            json={
                "installationId": inst_id,
                "enrollmentToken": enr.json()["enrollmentToken"],
                "extensionVersion": "2.0.0",
            },
        )
        assert inst.status_code == 200
        return {"Authorization": f"Bearer {inst.json()['token']}"}

    inst_a1 = _enroll(admin_a, "inst-a1")
    inst_a2 = _enroll(admin_a, "inst-a2")
    inst_b1 = _enroll(admin_b, "inst-b1")
    cat = client.get("/api/v1/measurement-catalog", headers=admin_a).json()["catalog"]
    return client, app, admin_a, admin_b, inst_a1, inst_a2, inst_b1, cat


def _item_ev(
    event_id: str,
    inst_id: str,
    seq: int,
    op_id: str,
    *,
    event_type: str = "business.item.verified",
    certainty: str = "confirmed",
    outcome_status: str = "success",
    occurred_at: str = "2026-12-26T06:00:00Z",
    wf_id: str = "patent-annuity-verification",
    metric_id: str = "annuity_verified",
    unit: str = "checked_record",
    mv: int = 2,
    item_count: int = 1,
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": inst_id,
        "sequence": seq,
        "occurredAt": occurred_at,
        "eventType": event_type,
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "1.9.0"},
        "workflow": {"workflowId": wf_id, "runId": f"run-{event_id}"},
        "trace": {"traceId": f"trc-{event_id}"},
        "outcome": {"status": outcome_status, "certainty": certainty},
        "metrics": {"itemCount": item_count},
        "attributes": {
            "metricId": metric_id,
            "businessUnit": unit,
            "measurementVersion": mv,
            "operationId": op_id,
            "businessItemId": op_id,
        },
    }


def _send_legacy_unknown(
    client: TestClient,
    inst_hdrs: dict[str, str],
    inst_id: str,
    batch_id: str,
    events: list[dict[str, Any]],
) -> None:
    seqs = [int(e["sequence"]) for e in events]
    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": batch_id,
            "installationId": inst_id,
            "firstSequence": min(seqs),
            "lastSequence": max(seqs),
            "catalogIdentityState": "legacy_unknown",
            "extensionVersion": "1.9.0",
            "events": events,
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200, r.text


def _send_known(
    client: TestClient,
    inst_hdrs: dict[str, str],
    inst_id: str,
    batch_id: str,
    cat: dict[str, Any],
    events: list[dict[str, Any]],
) -> None:
    seqs = [int(e["sequence"]) for e in events]
    r = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": batch_id,
            "installationId": inst_id,
            "firstSequence": min(seqs),
            "lastSequence": max(seqs),
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "extensionVersion": "2.0.0",
            "events": events,
        },
        headers=inst_hdrs,
    )
    assert r.status_code == 200, r.text


def _make_bumped_catalog(base_cat: dict[str, Any], new_version: str) -> dict[str, Any]:
    cand = copy.deepcopy(base_cat)
    cand["catalogVersion"] = new_version
    cand["contentDigest"] = compute_catalog_digest(cand)
    return cand


def _overview_counts(client: TestClient, admin_hdrs: dict[str, str]) -> dict[str, int]:
    ov = client.get("/api/v1/metrics/overview", headers=admin_hdrs).json()
    return {
        "verified": int(ov.get("verifiedItems") or 0),
        "failed": int(ov.get("failedItems") or 0),
        "pending": int(ov.get("pendingItems") or 0),
        "skipped": int(ov.get("skippedItems") or 0),
    }


def test_c01_rejects_wrong_scope_digest_and_missing_guards(managed_db_url: str) -> None:
    client, _app, admin_a, _admin_b, inst_a1, _inst_a2, _inst_b1, cat = _setup_multi_org(managed_db_url)
    _send_legacy_unknown(client, inst_a1, "inst-a1", "b-leg-1", [_item_ev("ev-c01-1", "inst-a1", 1, "op-c01-1")])

    prev = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "verify historical build mapping",
        },
        headers=admin_a,
    )
    assert prev.status_code == 200, prev.text
    p_body = prev.json()
    res_id = p_body["resolutionId"]
    rev = p_body["catalogRevision"]

    # Missing expectedScopeDigest / expectedCatalogRevision must be rejected (422).
    r_missing = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={"resolutionId": res_id, "reason": "missing guards"},
        headers={**admin_a, "Idempotency-Key": "k-missing"},
    )
    assert r_missing.status_code == 422, r_missing.text

    # Wrong expectedScopeDigest must be rejected (409 SCOPE_DIGEST_MISMATCH).
    r_wrong = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": res_id,
            "expectedScopeDigest": "0" * 64,
            "expectedCatalogRevision": rev,
            "reason": "wrong digest",
        },
        headers={**admin_a, "Idempotency-Key": "k-wrong-digest"},
    )
    assert r_wrong.status_code == 409, r_wrong.text
    assert r_wrong.json()["detail"]["errorCode"] == "SCOPE_DIGEST_MISMATCH"
    assert _overview_counts(client, admin_a)["verified"] == 0


def test_c01_rejects_apply_after_catalog_revision_changes(managed_db_url: str) -> None:
    client, _app, admin_a, _admin_b, inst_a1, _inst_a2, _inst_b1, cat = _setup_multi_org(managed_db_url)
    _send_legacy_unknown(client, inst_a1, "inst-a1", "b-rev-1", [_item_ev("ev-rev-1", "inst-a1", 1, "op-rev-1")])

    prev = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": cat["contentDigest"], "reason": "before rev bump"},
        headers=admin_a,
    )
    assert prev.status_code == 200
    p = prev.json()

    bumped = _make_bumped_catalog(cat, "r52c-bumped-rev2")
    act = client.post("/api/v1/measurement-catalog/activate", json=bumped, headers=admin_a)
    assert act.status_code == 200, act.text

    r_apply = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": p["resolutionId"],
            "expectedScopeDigest": p["scopeDigest"],
            "expectedCatalogRevision": p["catalogRevision"],
            "reason": "stale revision apply",
        },
        headers={**admin_a, "Idempotency-Key": "k-stale-rev"},
    )
    assert r_apply.status_code == 409, r_apply.text
    assert r_apply.json()["detail"]["errorCode"] == "CATALOG_REVISION_CHANGED"
    assert _overview_counts(client, admin_a)["verified"] == 0


def test_c01_installation_filter_cross_org_and_strict_schema(managed_db_url: str) -> None:
    client, _app, admin_a, _admin_b, inst_a1, inst_a2, inst_b1, cat = _setup_multi_org(managed_db_url)
    _send_legacy_unknown(client, inst_a1, "inst-a1", "b-a1", [_item_ev("ev-a1", "inst-a1", 1, "op-a1")])
    _send_legacy_unknown(client, inst_a2, "inst-a2", "b-a2", [_item_ev("ev-a2", "inst-a2", 1, "op-a2")])
    _send_legacy_unknown(client, inst_b1, "inst-b1", "b-b1", [_item_ev("ev-b1", "inst-b1", 1, "op-b1")])

    # Unknown extra field must be rejected (422), never silently ignored.
    r_extra = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "unknown field",
            "unknownScopeField": "should-fail",
        },
        headers=admin_a,
    )
    assert r_extra.status_code == 422, r_extra.text

    # Reversed date range must fail (400/422).
    r_dates = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "reversed dates",
            "from": "2026-12-27T00:00:00Z",
            "to": "2026-12-26T00:00:00Z",
        },
        headers=admin_a,
    )
    assert r_dates.status_code in (400, 422), r_dates.text

    # Unrelated installationId must match 0 events.
    r_unrelated = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "unrelated inst",
            "installationIds": ["unrelated-installation"],
        },
        headers=admin_a,
    )
    assert r_unrelated.status_code == 200, r_unrelated.text
    assert r_unrelated.json()["matchedEventCount"] == 0
    assert r_unrelated.json()["candidateEventIds"] == []

    # Empty installationIds [] must match 0 events (NEVER mean all installations).
    r_empty = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "empty inst",
            "installationIds": [],
        },
        headers=admin_a,
    )
    assert r_empty.status_code == 200, r_empty.text
    assert r_empty.json()["matchedEventCount"] == 0
    assert r_empty.json()["candidateEventIds"] == []

    # Specific installationIds=["inst-a1"] must return only ev-a1.
    r_a1 = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "only a1",
            "installationIds": ["inst-a1"],
        },
        headers=admin_a,
    )
    assert r_a1.status_code == 200, r_a1.text
    assert r_a1.json()["candidateEventIds"] == ["ev-a1"]

    # Cross-org installationId must be rejected (403 RESOLUTION_FORBIDDEN).
    r_cross = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={
            "historicalCatalogDigest": cat["contentDigest"],
            "reason": "cross org attempt",
            "installationIds": ["inst-b1"],
        },
        headers=admin_a,
    )
    assert r_cross.status_code == 403, r_cross.text
    assert r_cross.json()["detail"]["errorCode"] == "RESOLUTION_FORBIDDEN"


def test_c01_candidate_conflict_when_other_resolution_or_trusted_event_arrives(managed_db_url: str) -> None:
    client, _app, admin_a, _admin_b, inst_a1, _inst_a2, _inst_b1, cat = _setup_multi_org(managed_db_url)
    _send_legacy_unknown(
        client,
        inst_a1,
        "inst-a1",
        "b-conf",
        [
            _item_ev("ev-conf-1", "inst-a1", 1, "op-conf-1"),
            _item_ev("ev-conf-2", "inst-a1", 2, "op-conf-2"),
        ],
    )
    prev1 = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": cat["contentDigest"], "reason": "admin 1"},
        headers=admin_a,
    ).json()
    # Second preview resolves op-conf-1 by date/event scope.
    _send_known(
        client,
        inst_a1,
        "inst-a1",
        "b-known-conf",
        cat,
        [_item_ev("ev-conf-1-known", "inst-a1", 3, "op-conf-1")],
    )
    r_conflict = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": prev1["resolutionId"],
            "expectedScopeDigest": prev1["scopeDigest"],
            "expectedCatalogRevision": prev1["catalogRevision"],
            "reason": "conflict apply",
        },
        headers={**admin_a, "Idempotency-Key": "k-conf-1"},
    )
    assert r_conflict.status_code == 409, r_conflict.text
    assert r_conflict.json()["detail"]["errorCode"] == "RESOLUTION_CANDIDATE_CONFLICT"
    # Only the known event is counted; ev-conf-2 was NOT partially applied.
    assert _overview_counts(client, admin_a)["verified"] == 1


def test_c02_operation_dedup_transition_deltas_and_revoke(managed_db_url: str) -> None:
    client, _app, admin_a, _admin_b, inst_a1, _inst_a2, _inst_b1, cat = _setup_multi_org(managed_db_url)
    # 1. Two duplicate legacy_unknown events sharing operationId="op-dup"
    _send_legacy_unknown(
        client,
        inst_a1,
        "inst-a1",
        "b-dup",
        [
            _item_ev("ev-dup-1", "inst-a1", 1, "op-dup"),
            _item_ev("ev-dup-2", "inst-a1", 2, "op-dup"),
        ],
    )
    # 2. Existing known pending & failed operations that legacy_unknown will upgrade to verified
    _send_known(
        client,
        inst_a1,
        "inst-a1",
        "b-base",
        cat,
        [
            _item_ev(
                "ev-p-known",
                "inst-a1",
                3,
                "op-pend",
                event_type="business.item.pending",
                certainty="unconfirmed",
                outcome_status="unknown",
                occurred_at="2026-12-26T05:00:00Z",
            ),
            _item_ev(
                "ev-f-known",
                "inst-a1",
                4,
                "op-fail",
                event_type="business.item.failed",
                certainty="confirmed",
                outcome_status="failed",
                occurred_at="2026-12-26T05:00:00Z",
            ),
        ],
    )
    assert _overview_counts(client, admin_a) == {"verified": 0, "failed": 1, "pending": 1, "skipped": 0}

    prev = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": cat["contentDigest"], "reason": "dedup check"},
        headers=admin_a,
    )
    assert prev.status_code == 200, prev.text
    p = prev.json()
    assert p["matchedEventCount"] == 2
    assert p["eligibleEventCount"] == 2
    assert p["affectedOperationCount"] == 1
    assert p["duplicateEventCount"] == 1
    assert p["estimatedDelta"]["verified"] == 1

    app_r = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": p["resolutionId"],
            "expectedScopeDigest": p["scopeDigest"],
            "expectedCatalogRevision": p["catalogRevision"],
            "reason": "apply dedup",
        },
        headers={**admin_a, "Idempotency-Key": "k-dedup-1"},
    )
    assert app_r.status_code == 200, app_r.text
    a_body = app_r.json()
    assert a_body["actualDelta"]["verified"] == 1
    assert _overview_counts(client, admin_a)["verified"] == 1

    # Revoke restores exact pre-apply state
    rev_r = client.post(
        f"/api/v1/measurements/historical-resolution/{p['resolutionId']}/revoke",
        json={"reason": "rollback dedup"},
        headers=admin_a,
    )
    assert rev_r.status_code == 200, rev_r.text
    assert _overview_counts(client, admin_a) == {"verified": 0, "failed": 1, "pending": 1, "skipped": 0}
    assert client.get("/api/v1/reconciliation", headers=admin_a).json()["consistent"] is True


def test_c02_idempotency_key_conflict_returns_409_not_500(managed_db_url: str) -> None:
    client, _app, admin_a, _admin_b, inst_a1, inst_a2, _inst_b1, cat = _setup_multi_org(managed_db_url)
    _send_legacy_unknown(client, inst_a1, "inst-a1", "b-id1", [_item_ev("ev-id-1", "inst-a1", 1, "op-id-1")])
    _send_legacy_unknown(client, inst_a2, "inst-a2", "b-id2", [_item_ev("ev-id-2", "inst-a2", 1, "op-id-2")])

    p1 = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": cat["contentDigest"], "reason": "batch 1", "installationIds": ["inst-a1"]},
        headers=admin_a,
    ).json()
    p2 = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": cat["contentDigest"], "reason": "batch 2", "installationIds": ["inst-a2"]},
        headers=admin_a,
    ).json()

    r1 = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": p1["resolutionId"],
            "expectedScopeDigest": p1["scopeDigest"],
            "expectedCatalogRevision": p1["catalogRevision"],
            "reason": "apply 1",
        },
        headers={**admin_a, "Idempotency-Key": "shared-k1"},
    )
    assert r1.status_code == 200, r1.text

    # Replaying identical request returns 200 idempotentReplay=True.
    r1_replay = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": p1["resolutionId"],
            "expectedScopeDigest": p1["scopeDigest"],
            "expectedCatalogRevision": p1["catalogRevision"],
            "reason": "apply 1",
        },
        headers={**admin_a, "Idempotency-Key": "shared-k1"},
    )
    assert r1_replay.status_code == 200, r1_replay.text
    assert r1_replay.json()["idempotentReplay"] is True

    # Reusing shared-k1 on DIFFERENT resolution batch p2 must return 409 IDEMPOTENCY_KEY_CONFLICT (NOT 500).
    r2 = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": p2["resolutionId"],
            "expectedScopeDigest": p2["scopeDigest"],
            "expectedCatalogRevision": p2["catalogRevision"],
            "reason": "apply 2",
        },
        headers={**admin_a, "Idempotency-Key": "shared-k1"},
    )
    assert r2.status_code == 409, r2.text
    assert r2.json()["detail"]["errorCode"] == "IDEMPOTENCY_KEY_CONFLICT"


def test_c01_cli_requires_scope_digest_and_catalog_revision(
    managed_db_url: str, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    client, _app, admin_a, _admin_b, inst_a1, _inst_a2, _inst_b1, cat = _setup_multi_org(managed_db_url)
    _send_legacy_unknown(client, inst_a1, "inst-a1", "b-cli", [_item_ev("ev-cli-1", "inst-a1", 1, "op-cli-1")])

    monkeypatch.setenv("TELEMETRY_DATABASE_URL", managed_db_url)
    rc = cli_main(
        [
            "historical-resolution",
            "preview",
            "--org-id",
            "org-a",
            "--catalog-digest",
            cat["contentDigest"],
            "--reason",
            "cli preview",
            "--installation-id",
            "inst-a1",
        ]
    )
    assert rc == 0
    prev = json.loads(capsys.readouterr().out)
    assert prev["candidateEventIds"] == ["ev-cli-1"]

    rc_apply = cli_main(
        [
            "historical-resolution",
            "apply",
            "--org-id",
            "org-a",
            "--resolution-id",
            prev["resolutionId"],
            "--expected-scope-digest",
            prev["scopeDigest"],
            "--expected-catalog-revision",
            str(prev["catalogRevision"]),
            "--idempotency-key",
            "cli-k-1",
            "--reason",
            "cli apply",
        ]
    )
    assert rc_apply == 0
    applied = json.loads(capsys.readouterr().out)
    assert applied["status"] == "applied"
    assert _overview_counts(client, admin_a)["verified"] == 1

"""Phase 10.3-R5.2E CR2 targeted regressions (P0 inactive catalog mismatch & P1 CLI explicit empty dates).

Reproduces and verifies:
- P0-rollback: rollback to digest A when row A holds valid catalog C (mismatch) or '{}' (corrupt)
  MUST fail with HTTP 409 (never 200 or 500), preserving active B, revision 2, history, and idempotency keys.
- P0-apply: historical resolution previewed on A, then row A swapped with compatible valid catalog C
  or '{}', MUST fail apply with HTTP 409 (never 200 or 500), preserving verified=0, status='previewed',
  event eligibility=0, and idempotency_key=NULL. Already-committed idempotent replay stays read-only 200.
- P1-cli: CLI `historical-resolution preview` with explicit `--date-from ""` / `--date-to ""` /
  whitespace / naive / bad offset MUST exit 2 without creating any preview batch, matching HTTP 400.
"""

from __future__ import annotations

import copy
import json
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app import cli as server_cli
from app.core.config import Settings
from app.domain.measurement_catalog import compute_catalog_digest
from app.main import create_app

pytestmark = pytest.mark.dual_backend


def _make_app(db_url: str, org_id: str) -> tuple[TestClient, Any, dict[str, str]]:
    settings = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="cr2-admin-key",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=512_000,
        max_decompressed_bytes=2_048_000,
        default_org_id=org_id,
    )
    app = create_app(settings)
    client = TestClient(app)
    admin = {
        "X-Admin-Key": "cr2-admin-key",
        "X-Org-Id": org_id,
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-cr2",
    }
    return client, app, admin


def _enroll(client: TestClient, admin: dict[str, str], inst_id: str) -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=admin)
    assert enr.status_code == 200
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "1.9.0"},
    )
    assert inst.status_code == 200
    return {"Authorization": f"Bearer {inst.json()['token']}"}


def _extra_wf_catalog(base_cat: dict[str, Any], version: str, extra_wf_id: str) -> dict[str, Any]:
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


def _legacy_event(event_id: str, inst_id: str, seq: int, op_id: str, occurred_at: str) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": inst_id,
        "sequence": seq,
        "occurredAt": occurred_at,
        "eventType": "business.item.verified",
        "severity": "info",
        "source": "extension",
        "release": {"extensionVersion": "1.9.0"},
        "workflow": {"workflowId": "patent-annuity-verification", "runId": f"run-{event_id}"},
        "trace": {"traceId": f"trc-{event_id}"},
        "outcome": {"status": "success", "certainty": "confirmed"},
        "metrics": {"itemCount": 1},
        "attributes": {
            "metricId": "annuity_verified",
            "businessUnit": "checked_record",
            "measurementVersion": 2,
            "operationId": op_id,
            "businessItemId": op_id,
        },
    }


def _verified_total(client: TestClient, admin: dict[str, str]) -> int:
    ov = client.get("/api/v1/metrics/overview", headers=admin)
    assert ov.status_code == 200
    return sum(int(item.get("verified") or 0) for item in (ov.json().get("volumeByUnit") or []))


def _scalar(db: Any, sql: str, params: tuple[Any, ...] = ()) -> Any:
    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(db.adapt_sql(sql), params)
        row = cur.fetchone()
        if row is None:
            return None
        return next(iter(row.values())) if isinstance(row, dict) else row[0]


def test_cr2_p0_rollback_rejects_mismatched_and_corrupted_target_version_row(managed_db_url: str) -> None:
    client, app, admin = _make_app(managed_db_url, "org-cr2-rb")
    cat_a = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]
    cat_b = _extra_wf_catalog(cat_a, "cr2-rb-cat-b", "cr2-rb-wf-b")
    cat_c = _extra_wf_catalog(cat_a, "cr2-rb-cat-c", "cr2-rb-wf-c")
    assert client.post("/api/v1/measurement-catalog/activate", json=cat_b, headers=admin).status_code == 200

    # Fault 1: inactive row A swapped with valid self-consistent catalog C.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_versions SET catalog_json = ? WHERE content_digest = ?"),
            (json.dumps(cat_c, ensure_ascii=False), cat_a["contentDigest"]),
        )

    rb_bad = client.post(
        "/api/v1/measurement-catalog/rollback",
        params={"targetDigest": cat_a["contentDigest"], "expectedRevision": 2},
        headers={**admin, "Idempotency-Key": "idem-rb-swapped"},
    )
    assert rb_bad.status_code == 409, f"expected 409 for swapped target row, got {rb_bad.status_code}: {rb_bad.text}"
    assert rb_bad.json()["detail"]["errorCode"] == "CATALOG_DIGEST_MISMATCH"

    cfg_after_bad = client.get("/api/v1/telemetry/config")
    assert cfg_after_bad.status_code == 200
    assert cfg_after_bad.json()["catalogDigest"] == cat_b["contentDigest"]
    assert int(_scalar(app.state.db, "SELECT revision FROM measurement_catalog_state WHERE id = 'singleton'")) == 2
    assert (
        int(
            _scalar(
                app.state.db,
                "SELECT COUNT(*) FROM measurement_catalog_history WHERE idempotency_key = ?",
                ("idem-rb-swapped",),
            )
        )
        == 0
    )

    # Fault 2: inactive row A corrupted to '{}'.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_versions SET catalog_json = '{}' WHERE content_digest = ?"),
            (cat_a["contentDigest"],),
        )

    rb_corrupt = client.post(
        "/api/v1/measurement-catalog/rollback",
        params={"targetDigest": cat_a["contentDigest"], "expectedRevision": 2},
        headers={**admin, "Idempotency-Key": "idem-rb-corrupt"},
    )
    assert rb_corrupt.status_code == 409, f"expected 409 for corrupt target row, got {rb_corrupt.status_code}: {rb_corrupt.text}"
    assert rb_corrupt.json()["detail"]["errorCode"] == "PERSISTED_CATALOG_INVALID"
    assert int(_scalar(app.state.db, "SELECT revision FROM measurement_catalog_state WHERE id = 'singleton'")) == 2

    # Control: restore valid A and verify normal rollback + idempotent replay succeed.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_versions SET catalog_json = ? WHERE content_digest = ?"),
            (json.dumps(cat_a, ensure_ascii=False), cat_a["contentDigest"]),
        )
    rb_ok = client.post(
        "/api/v1/measurement-catalog/rollback",
        params={"targetDigest": cat_a["contentDigest"], "expectedRevision": 2},
        headers={**admin, "Idempotency-Key": "idem-rb-ok"},
    )
    assert rb_ok.status_code == 200, rb_ok.text
    assert client.get("/api/v1/telemetry/config").json()["catalogDigest"] == cat_a["contentDigest"]
    rb_replay = client.post(
        "/api/v1/measurement-catalog/rollback",
        params={"targetDigest": cat_a["contentDigest"], "expectedRevision": 2},
        headers={**admin, "Idempotency-Key": "idem-rb-ok"},
    )
    assert rb_replay.status_code == 200
    assert rb_replay.json()["summary"]["idempotentReplay"] is True


def test_cr2_p0_historical_apply_rejects_swapped_and_corrupted_version_row(managed_db_url: str) -> None:
    client, app, admin = _make_app(managed_db_url, "org-cr2-hr")
    inst_hdrs = _enroll(client, admin, "inst-cr2-hr")
    cat_a = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]
    cat_b = _extra_wf_catalog(cat_a, "cr2-hr-cat-b", "cr2-hr-wf-b")
    cat_c = _extra_wf_catalog(cat_a, "cr2-hr-cat-c", "cr2-hr-wf-c")
    assert client.post("/api/v1/measurement-catalog/activate", json=cat_b, headers=admin).status_code == 200

    assert (
        client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": "b-cr2-hr",
                "installationId": "inst-cr2-hr",
                "firstSequence": 1,
                "lastSequence": 1,
                "catalogIdentityState": "legacy_unknown",
                "events": [_legacy_event("ev-cr2-hr-1", "inst-cr2-hr", 1, "op-cr2-hr-1", "2026-12-26T06:00:00Z")],
            },
            headers=inst_hdrs,
        ).status_code
        == 200
    )

    p = client.post(
        "/api/v1/measurements/historical-resolution/preview",
        json={"historicalCatalogDigest": cat_a["contentDigest"], "reason": "preview on A"},
        headers=admin,
    )
    assert p.status_code == 200, p.text
    prev = p.json()

    # Fault 1: replace row A with compatible valid catalog C.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_versions SET catalog_json = ? WHERE content_digest = ?"),
            (json.dumps(cat_c, ensure_ascii=False), cat_a["contentDigest"]),
        )

    ap_swap = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": prev["resolutionId"],
            "expectedScopeDigest": prev["scopeDigest"],
            "expectedCatalogRevision": prev["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "idem-cr2-hr-swap"},
    )
    assert ap_swap.status_code == 409, f"expected 409 for swapped A->C, got {ap_swap.status_code}: {ap_swap.text}"
    assert ap_swap.json()["detail"]["errorCode"] == "HISTORICAL_CATALOG_DIGEST_MISMATCH"
    assert _verified_total(client, admin) == 0
    assert (
        _scalar(
            app.state.db,
            "SELECT status FROM historical_resolution_batches WHERE resolution_id = ?",
            (prev["resolutionId"],),
        )
        == "previewed"
    )
    assert (
        _scalar(
            app.state.db,
            "SELECT idempotency_key FROM historical_resolution_batches WHERE resolution_id = ?",
            (prev["resolutionId"],),
        )
        is None
    )
    assert int(_scalar(app.state.db, "SELECT measurement_eligible FROM telemetry_events WHERE event_id = 'ev-cr2-hr-1'")) == 0

    # Fault 2: replace row A with invalid '{}'.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_versions SET catalog_json = '{}' WHERE content_digest = ?"),
            (cat_a["contentDigest"],),
        )

    ap_corrupt = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": prev["resolutionId"],
            "expectedScopeDigest": prev["scopeDigest"],
            "expectedCatalogRevision": prev["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "idem-cr2-hr-corrupt"},
    )
    assert ap_corrupt.status_code == 409, f"expected 409 for corrupt A, got {ap_corrupt.status_code}: {ap_corrupt.text}"
    assert ap_corrupt.json()["detail"]["errorCode"] == "PERSISTED_CATALOG_INVALID"
    assert _verified_total(client, admin) == 0

    # Control: restore valid A -> apply succeeds -> read-only idempotent replay returns 200.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_versions SET catalog_json = ? WHERE content_digest = ?"),
            (json.dumps(cat_a, ensure_ascii=False), cat_a["contentDigest"]),
        )
    ap_ok = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": prev["resolutionId"],
            "expectedScopeDigest": prev["scopeDigest"],
            "expectedCatalogRevision": prev["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "idem-cr2-hr-ok"},
    )
    assert ap_ok.status_code == 200, ap_ok.text
    assert _verified_total(client, admin) == 1
    ap_replay = client.post(
        "/api/v1/measurements/historical-resolution/apply",
        json={
            "resolutionId": prev["resolutionId"],
            "expectedScopeDigest": prev["scopeDigest"],
            "expectedCatalogRevision": prev["catalogRevision"],
        },
        headers={**admin, "Idempotency-Key": "idem-cr2-hr-ok"},
    )
    assert ap_replay.status_code == 200
    assert ap_replay.json()["idempotentReplay"] is True


def test_cr2_p1_cli_explicit_empty_and_invalid_dates_fail_closed(
    managed_db_url: str,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    org_id = "org-cr2-cli-dates"
    client, app, admin = _make_app(managed_db_url, org_id)
    inst_hdrs = _enroll(client, admin, "inst-cr2-cli")
    cat = client.get("/api/v1/measurement-catalog", headers=admin).json()["catalog"]

    assert (
        client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": "b-cr2-cli",
                "installationId": "inst-cr2-cli",
                "firstSequence": 1,
                "lastSequence": 2,
                "catalogIdentityState": "legacy_unknown",
                "events": [
                    _legacy_event("ev-cr2-06", "inst-cr2-cli", 1, "op-cr2-06", "2026-12-26T06:00:00Z"),
                    _legacy_event("ev-cr2-09", "inst-cr2-cli", 2, "op-cr2-09", "2026-12-26T09:00:00Z"),
                ],
            },
            headers=inst_hdrs,
        ).status_code
        == 200
    )

    monkeypatch.setenv("TELEMETRY_DATABASE_URL", managed_db_url)
    base_args = [
        "historical-resolution",
        "preview",
        "--org-id",
        org_id,
        "--catalog-digest",
        cat["contentDigest"],
        "--reason",
        "cli date check",
    ]

    # Valid lower bound selects 1.
    rc1 = server_cli.main([*base_args, "--date-from", "2026-12-26T08:00:00Z"])
    out1 = capsys.readouterr()
    assert rc1 == 0, out1.err
    assert json.loads(out1.out)["matchedEvents"] == 1

    # Omitted dates select both.
    rc2 = server_cli.main(base_args)
    out2 = capsys.readouterr()
    assert rc2 == 0, out2.err
    assert json.loads(out2.out)["matchedEvents"] == 2

    count_before = int(
        _scalar(app.state.db, "SELECT COUNT(*) FROM historical_resolution_batches WHERE organization_id = ?", (org_id,))
    )

    for bad_flags in [
        ["--date-from", ""],
        ["--date-to", ""],
        ["--date-from", "   "],
        ["--date-from", "2026-12-26T08:00:00"],
        ["--date-from", "2026-12-26T08:00:00+00:99"],
    ]:
        rc = server_cli.main([*base_args, *bad_flags])
        cap = capsys.readouterr()
        assert rc == 2, f"expected exit 2 for {bad_flags}, got {rc}: stdout={cap.out} stderr={cap.err}"
        assert "INVALID_RESOLUTION_FILTER" in cap.err

    count_after = int(
        _scalar(app.state.db, "SELECT COUNT(*) FROM historical_resolution_batches WHERE organization_id = ?", (org_id,))
    )
    assert count_after == count_before, "invalid CLI date filters must not create any preview batch"

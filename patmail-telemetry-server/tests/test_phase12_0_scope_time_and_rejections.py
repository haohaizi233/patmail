"""Phase 12.0 W1/W3/W4/W5 dual-backend tests: F01, F02, F04, F05, F07, F08, rejections & scope contract."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app

REPO_ROOT = Path(__file__).resolve().parents[2]
EVIDENCE_DIR = REPO_ROOT / "artifacts" / "observability" / "phase12-0"


def _make_app(db_url: str, org_id: str) -> tuple[Any, TestClient, dict[str, str]]:
    app = create_app(
        Settings(
            database_url=db_url,
            environment="test",
            admin_api_key="p12-admin-key-test",
            allow_dev_header_auth=False,
            allow_public_enroll=False,
            allow_auto_enroll=False,
            max_batch_events=500,
            max_batch_bytes=2_048_000,
            max_decompressed_bytes=4_096_000,
            default_org_id=org_id,
        )
    )
    client = TestClient(app)
    app.state.repo.create_admin_user("p12-admin", "P12StrongPass!123", org_id, [], ["system_admin"])
    tok = client.post("/api/v1/auth/login", json={"username": "p12-admin", "password": "P12StrongPass!123"}).json()["token"]
    return app, client, {"Authorization": f"Bearer {tok}"}


def _enroll(client: TestClient, admin_hdr: dict[str, str], inst_id: str, dept: str = "dept-a") -> dict[str, str]:
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": dept}, headers=admin_hdr).json()
    res = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.0.0"},
    )
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['token']}"}


def _cat_meta() -> dict[str, Any]:
    return json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))


def _event(
    event_id: str,
    inst_id: str,
    seq: int,
    occurred_at: str,
    event_type: str,
    *,
    run_id: str | None = "run-1",
    wf_id: str = "patent-annuity-verification",
    status: str = "success",
    severity: str = "info",
    metrics: dict[str, Any] | None = None,
    attributes: dict[str, Any] | None = None,
    error_code: str | None = None,
    error_category: str | None = None,
) -> dict[str, Any]:
    outcome: dict[str, Any] = {"status": status}
    if error_code:
        outcome["errorCode"] = error_code
    if error_category:
        outcome["errorCategory"] = error_category
    if event_type == "business.item.verified":
        outcome["certainty"] = "confirmed"
    ev: dict[str, Any] = {
        "schemaVersion": 1,
        "eventId": event_id,
        "installationId": inst_id,
        "sequence": seq,
        "occurredAt": occurred_at,
        "eventType": event_type,
        "severity": severity,
        "source": "extension",
        "release": {"extensionVersion": "2.0.0"},
        "workflow": {"workflowId": wf_id, **({"runId": run_id} if run_id else {})},
        "trace": {"traceId": f"trc-{run_id or event_id}"},
        "outcome": outcome,
    }
    if metrics:
        ev["metrics"] = metrics
    if attributes:
        ev["attributes"] = attributes
    return ev


def _post_batch(
    client: TestClient,
    inst_hdr: dict[str, str],
    inst_id: str,
    batch_id: str,
    events: list[dict[str, Any]],
) -> dict[str, Any]:
    cat = _cat_meta()
    seqs = [e["sequence"] for e in events]
    payload = {
        "protocolVersion": 1,
        "batchId": batch_id,
        "installationId": inst_id,
        "firstSequence": min(seqs),
        "lastSequence": max(seqs),
        "catalogIdentityState": "known",
        "catalogSchemaVersion": cat["schemaVersion"],
        "catalogVersion": cat["catalogVersion"],
        "catalogDigest": cat["contentDigest"],
        "events": events,
    }
    res = client.post("/api/v1/telemetry/events/batch", json=payload, headers=inst_hdr)
    assert res.status_code == 200, res.text
    return res.json()


@pytest.mark.dual_backend
def test_phase12_0_f01_f02_f04_scope_and_receive_time_separation(managed_db_url: str) -> None:
    org_id = "org-p12-f01-f04"
    _app, client, hdr = _make_app(managed_db_url, org_id)
    inst_a = _enroll(client, hdr, "inst-a", "dept-a")
    inst_b = _enroll(client, hdr, "inst-b", "dept-a")

    # F01: A has started + verified + completed (3 / 1 / 1); B has 0 events (0 / 0 / 0).
    _post_batch(
        client,
        inst_a,
        "inst-a",
        "b-p12-a-1",
        [
            _event("ev-a-1", "inst-a", 1, "2026-12-27T04:10:00Z", "workflow.started", run_id="r-a-1", status="started"),
            _event(
                "ev-a-2",
                "inst-a",
                2,
                "2026-12-27T04:10:05Z",
                "business.item.verified",
                run_id="r-a-1",
                metrics={"itemCount": 1},
                attributes={
                    "metricId": "annuity_verified",
                    "businessUnit": "checked_record",
                    "measurementVersion": 2,
                    "operationId": "op-a-1",
                },
            ),
            _event("ev-a-3", "inst-a", 3, "2026-12-27T04:10:10Z", "workflow.completed", run_id="r-a-1"),
        ],
    )

    # F02: B uploads only a page visit with NO runId.
    _post_batch(
        client,
        inst_b,
        "inst-b",
        "b-p12-b-1",
        [_event("ev-b-1", "inst-b", 1, "2026-12-27T04:12:00Z", "workflow.opened", run_id=None, status="success")],
    )

    # Wrong snake_case query parameter MUST return 400 INVALID_QUERY_PARAM (never silently widen to org-wide!).
    bad = client.get(
        "/api/v1/reconciliation", params={"from": "2026-12-27", "to": "2026-12-27", "installation_id": "inst-b"}, headers=hdr
    )
    assert bad.status_code == 400, bad.text
    assert bad.json()["detail"]["errorCode"] == "INVALID_QUERY_PARAM"

    rec_a = client.get(
        "/api/v1/reconciliation",
        params={"from": "2026-12-27", "to": "2026-12-27", "installationId": "inst-a"},
        headers=hdr,
    ).json()
    rec_b = client.get(
        "/api/v1/reconciliation",
        params={"from": "2026-12-27", "to": "2026-12-27", "installationId": "inst-b"},
        headers=hdr,
    ).json()
    assert rec_a["effectiveFilter"]["installationId"] == "inst-a"
    assert rec_a["occurredUniqueEvents"] == 3 and rec_a["runCount"] == 1 and rec_a["verifiedCount"] == 1
    assert rec_b["effectiveFilter"]["installationId"] == "inst-b"
    assert rec_b["runCount"] == 0 and rec_b["verifiedCount"] == 0

    # F04: Querying previous day (2026-12-26) MUST show 0 received / unique / duplicate / rejected / runs.
    rec_prev = client.get(
        "/api/v1/reconciliation",
        params={"from": "2026-12-26", "to": "2026-12-26"},
        headers=hdr,
    ).json()
    assert rec_prev["receivedBatchEvents"] == 0
    assert rec_prev["occurredUniqueEvents"] == 0
    assert rec_prev["duplicateEvents"] == 0
    assert rec_prev["rejectedEvents"] == 0
    assert rec_prev["runCount"] == 0

    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    (EVIDENCE_DIR / "scope-and-time.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "gitSha": os.getenv("GITHUB_SHA", "local"),
                "environment": "ci" if os.getenv("CI") else "local",
                "f01A": {"unique": rec_a["occurredUniqueEvents"], "runs": rec_a["runCount"], "verified": rec_a["verifiedCount"]},
                "f02B": {"runs": rec_b["runCount"], "verified": rec_b["verifiedCount"]},
                "f04PrevDay": {
                    "received": rec_prev["receivedBatchEvents"],
                    "unique": rec_prev["occurredUniqueEvents"],
                    "duplicates": rec_prev["duplicateEvents"],
                    "rejected": rec_prev["rejectedEvents"],
                    "runs": rec_prev["runCount"],
                },
                "snakeCaseRejectedHttpStatus": bad.status_code,
                "passed": True,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )


@pytest.mark.dual_backend
def test_phase12_0_f07_f08_run_groups_and_error_drilldown(managed_db_url: str) -> None:
    org_id = "org-p12-w4-w5"
    _app, client, hdr = _make_app(managed_db_url, org_id)
    inst_1 = _enroll(client, hdr, "inst-1")
    inst_2 = _enroll(client, hdr, "inst-2")

    # F07: Legitimate runId starting with open_ MUST be preserved; workflow.opened MUST NOT project a run.
    _post_batch(
        client,
        inst_1,
        "inst-1",
        "b-p12-open",
        [
            _event("ev-o-1", "inst-1", 1, "2026-12-27T04:00:00Z", "workflow.opened", run_id="open_visit_1", status="success"),
            _event("ev-o-2", "inst-1", 2, "2026-12-27T04:01:00Z", "workflow.started", run_id="open_real_run", status="started"),
            _event("ev-o-3", "inst-1", 3, "2026-12-27T04:01:05Z", "workflow.completed", run_id="open_real_run"),
        ],
    )
    # F08: Same runId across two installations stays isolated, plus one structured error for W5 drilldown.
    _post_batch(
        client,
        inst_2,
        "inst-2",
        "b-p12-err",
        [
            _event("ev-2-1", "inst-2", 1, "2026-12-27T04:02:00Z", "workflow.started", run_id="open_real_run", status="started"),
            _event(
                "ev-2-2",
                "inst-2",
                2,
                "2026-12-27T04:02:05Z",
                "workflow.failed",
                run_id="open_real_run",
                status="failed",
                severity="error",
                error_code="RATE_LIMITED",
                error_category="RATE_LIMITED",
            ),
        ],
    )

    runs_all = client.get("/api/v1/workflow-runs", params={"from": "2026-12-27", "to": "2026-12-27"}, headers=hdr).json()
    gc = runs_all["groupCounts"]
    assert runs_all["allTotal"] == gc["counted"] + gc["subflow"] + gc["orphan"] + gc["uncounted"]
    assert gc["counted"] == 2
    assert all(r["run_id"] != "open_visit_1" for r in runs_all["items"])

    errs = client.get("/api/v1/errors", headers=hdr).json()["items"]
    assert len(errs) >= 1
    rate_err = next(e for e in errs if e.get("error_code") == "RATE_LIMITED")
    assert rate_err["eventCount"] >= 1
    assert rate_err["affectedRunCount"] == 1
    assert rate_err["sampleRuns"][0]["installationId"] == "inst-2"
    assert rate_err["sampleRuns"][0]["runId"] == "open_real_run"

    # Mixed batch with 1 valid + 1 rejected unknown workflow -> rejection breakdown attributed safely.
    mix = _post_batch(
        client,
        inst_1,
        "inst-1",
        "b-p12-mix",
        [
            _event("ev-m-1", "inst-1", 4, "2026-12-27T04:03:00Z", "workflow.started", run_id="r-m-1", status="started"),
            _event(
                "ev-m-2",
                "inst-1",
                5,
                "2026-12-27T04:03:01Z",
                "business.item.verified",
                run_id="r-m-1",
                wf_id="nonexistent-workflow-x",
                metrics={"itemCount": 1},
                attributes={
                    "metricId": "fake_metric",
                    "businessUnit": "checked_record",
                    "measurementVersion": 1,
                    "operationId": "op-m-1",
                },
            ),
        ],
    )
    assert "ev-m-1" in mix["acceptedEventIds"]
    rec_mix = client.get("/api/v1/reconciliation", params={"from": "2026-12-27", "to": "2026-12-27"}, headers=hdr).json()
    assert rec_mix["batchConservationConsistent"] is True

    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    (EVIDENCE_DIR / "runtime-identity.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "gitSha": os.getenv("GITHUB_SHA", "local"),
                "environment": "ci" if os.getenv("CI") else "local",
                "allTotal": runs_all["allTotal"],
                "groupCounts": gc,
                "openVisitExcluded": all(r["run_id"] != "open_visit_1" for r in runs_all["items"]),
                "crossDeviceSameRunIdCount": gc["counted"],
                "passed": True,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    (EVIDENCE_DIR / "error-drilldown.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "gitSha": os.getenv("GITHUB_SHA", "local"),
                "environment": "ci" if os.getenv("CI") else "local",
                "errorCode": rate_err["error_code"],
                "eventCount": rate_err["eventCount"],
                "affectedRunCount": rate_err["affectedRunCount"],
                "sampleRuns": rate_err["sampleRuns"],
                "passed": True,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

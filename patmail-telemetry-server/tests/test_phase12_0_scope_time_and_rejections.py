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


def test_p12_0_error_fingerprint_isolation_and_unknown_category(tmp_path: Path) -> None:
    """P1-2: distinct fingerprints (component/stack) never cross-contaminate; unknown errors & no-runId & RBAC are exact."""
    app, client, hdr = _make_app(f"sqlite:///{tmp_path / 'p12_err_fp.db'}", "org-p12-fp")
    inst_a = _enroll(client, hdr, "inst-fp-a", dept="dept-a")
    inst_b = _enroll(client, hdr, "inst-fp-b", dept="dept-b")

    _post_batch(
        client,
        inst_a,
        "inst-fp-a",
        "b-fp-1",
        [
            # Same RATE_LIMITED code, different componentId -> 2 distinct fingerprints
            _event(
                "fp-1",
                "inst-fp-a",
                1,
                "2026-12-27T04:00:00Z",
                "workflow.failed",
                run_id="run-fee",
                status="failed",
                severity="error",
                error_code="RATE_LIMITED",
                error_category="RATE_LIMITED",
                attributes={"componentId": "fee-lookup"},
            ),
            _event(
                "fp-2",
                "inst-fp-a",
                2,
                "2026-12-27T04:01:00Z",
                "workflow.failed",
                run_id="run-notice",
                status="failed",
                severity="error",
                error_code="RATE_LIMITED",
                error_category="RATE_LIMITED",
                attributes={"componentId": "notice-parse"},
            ),
            # Same componentId, different stackSignature -> 2 distinct fingerprints, 2 events in run-stack-1
            _event(
                "fp-3",
                "inst-fp-a",
                3,
                "2026-12-27T04:02:00Z",
                "workflow.failed",
                run_id="run-stack-1",
                status="failed",
                severity="error",
                error_code="PARSE_FAIL",
                error_category="PARSE_ERROR",
                attributes={"componentId": "parser", "stackSignature": "sig-alpha"},
            ),
            _event(
                "fp-4",
                "inst-fp-a",
                4,
                "2026-12-27T04:02:01Z",
                "workflow.failed",
                run_id="run-stack-1",
                status="failed",
                severity="error",
                error_code="PARSE_FAIL",
                error_category="PARSE_ERROR",
                attributes={"componentId": "parser", "stackSignature": "sig-alpha"},
            ),
            _event(
                "fp-5",
                "inst-fp-a",
                5,
                "2026-12-27T04:02:02Z",
                "workflow.failed",
                run_id="run-stack-2",
                status="failed",
                severity="error",
                error_code="PARSE_FAIL",
                error_category="PARSE_ERROR",
                attributes={"componentId": "parser", "stackSignature": "sig-beta"},
            ),
            # Error without runId -> eventCount=1, affectedRunCount=0, sampleRuns=[]
            _event(
                "fp-6",
                "inst-fp-a",
                6,
                "2026-12-27T04:03:00Z",
                "api.request.failed",
                run_id=None,
                status="failed",
                severity="error",
                error_code="NO_RUN_ERR",
                error_category="NETWORK",
                attributes={"componentId": "bridge"},
            ),
            # Unknown error (no errorCode / no errorCategory) -> eventCount=1, affectedRunCount=1, sampleRuns populated
            _event(
                "fp-7",
                "inst-fp-a",
                7,
                "2026-12-27T04:04:00Z",
                "workflow.failed",
                run_id="run-unk",
                status="failed",
                severity="error",
                attributes={"componentId": "annuity-core"},
            ),
        ],
    )
    # Cross-department error in dept-b
    _post_batch(
        client,
        inst_b,
        "inst-fp-b",
        "b-fp-b",
        [
            _event(
                "fp-b1",
                "inst-fp-b",
                1,
                "2026-12-27T04:05:00Z",
                "workflow.failed",
                run_id="run-dept-b",
                status="failed",
                severity="error",
                error_code="DEPT_B_ERR",
                error_category="UNKNOWN",
                attributes={"componentId": "dept-b-comp"},
            ),
        ],
    )

    errs = client.get("/api/v1/errors", headers=hdr).json()["items"]
    by_comp = {e["component_id"]: e for e in errs if e["error_code"] == "RATE_LIMITED"}
    assert set(by_comp.keys()) == {"fee-lookup", "notice-parse"}
    assert by_comp["fee-lookup"]["eventCount"] == 1
    assert by_comp["fee-lookup"]["affectedRunCount"] == 1
    assert [sr["runId"] for sr in by_comp["fee-lookup"]["sampleRuns"]] == ["run-fee"]
    assert by_comp["notice-parse"]["eventCount"] == 1
    assert by_comp["notice-parse"]["affectedRunCount"] == 1
    assert [sr["runId"] for sr in by_comp["notice-parse"]["sampleRuns"]] == ["run-notice"]

    parse_errs = [e for e in errs if e["error_code"] == "PARSE_FAIL"]
    assert len(parse_errs) == 2
    pe_multi = next(e for e in parse_errs if e["eventCount"] == 2)
    pe_single = next(e for e in parse_errs if e["eventCount"] == 1)
    assert pe_multi["affectedRunCount"] == 1
    assert [sr["runId"] for sr in pe_multi["sampleRuns"]] == ["run-stack-1"]
    assert pe_single["affectedRunCount"] == 1
    assert [sr["runId"] for sr in pe_single["sampleRuns"]] == ["run-stack-2"]

    no_run_err = next(e for e in errs if e["error_code"] == "NO_RUN_ERR")
    assert no_run_err["eventCount"] == 1
    assert no_run_err["affectedRunCount"] == 0
    assert no_run_err["sampleRuns"] == []

    unk_err = next(e for e in errs if e["component_id"] == "annuity-core")
    assert unk_err["eventCount"] == 1
    assert unk_err["affectedRunCount"] == 1
    assert unk_err["attributionEvidence"] == "exact_fingerprint"
    assert [sr["runId"] for sr in unk_err["sampleRuns"]] == ["run-unk"]

    # Cross-department isolation: a dept-b restricted TenantScope cannot see dept-a sampleRuns or counts
    from app.security.auth import TenantScope

    errs_b = app.state.repo.list_errors(
        TenantScope(organization_id="org-p12-fp", department_ids=("dept-b",), restrict_departments=True)
    )
    fee_b = next(e for e in errs_b if e["component_id"] == "fee-lookup")
    assert fee_b["eventCount"] == 0
    assert fee_b["affectedRunCount"] == 0
    assert fee_b["sampleRuns"] == []
    assert fee_b["attributionEvidence"] == "EVIDENCE_MISSING"


def test_p12_0_cross_day_backfill_and_trusted_rejection_metadata(tmp_path: Path) -> None:
    """W3: crossDayBackfillEvents counts deduplicated events received on a different business day; rejection meta is trusted-only."""
    app, client, hdr = _make_app(f"sqlite:///{tmp_path / 'p12_backfill.db'}", "org-p12-bf")
    inst = _enroll(client, hdr, "inst-bf")

    # Occurred Shanghai 2026-12-27 12:00 (04:00Z), received on 2026-12-28 (we adjust received_at_us after ingest to simulate cross-day upload)
    batch = [
        _event("bf-1", "inst-bf", 1, "2026-12-27T04:00:00Z", "workflow.started", run_id="r-bf", status="started"),
        _event("bf-2", "inst-bf", 2, "2026-12-27T04:00:10Z", "workflow.completed", run_id="r-bf", status="success"),
    ]
    _post_batch(client, inst, "inst-bf", "b-bf-1", batch)
    # Resend same batch (ACK lost retry) -> must NOT double-count backfill
    _post_batch(client, inst, "inst-bf", "b-bf-1", batch)

    from app.domain.timestamps import parse_rfc3339_utc

    _, _, recv_28_us = parse_rfc3339_utc("2026-12-28T04:15:00Z")
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "UPDATE telemetry_events SET received_at = ?, received_at_us = ? WHERE event_id IN ('bf-1', 'bf-2')"
            ),
            ("2026-12-28T04:15:00Z", recv_28_us),
        )

    rec_27 = client.get("/api/v1/reconciliation", params={"from": "2026-12-27", "to": "2026-12-27"}, headers=hdr).json()
    rec_28 = client.get("/api/v1/reconciliation", params={"from": "2026-12-28", "to": "2026-12-28"}, headers=hdr).json()
    assert rec_27["crossDayBackfillEvents"] == 0
    assert rec_28["crossDayBackfillEvents"] == 2
    assert rec_28["crossDayBackfillDateBasis"] == "received_date"
    assert "verificationExpansionEvents" in rec_28

    # Reject event with unsupported schemaVersion: trusted workflowId/eventType/extensionVersion kept, untrusted workflowId dropped.
    bad_trusted = _event("rej-t", "inst-bf", 3, "2026-12-28T04:20:00Z", "workflow.completed", run_id="r-rej", status="success")
    bad_trusted["schemaVersion"] = 99
    bad_untrusted = _event(
        "rej-u",
        "inst-bf",
        4,
        "2026-12-28T04:20:01Z",
        "evil.custom.type",
        run_id="r-rej2",
        wf_id="raw-secret-wf-id",
        status="success",
    )
    bad_untrusted["schemaVersion"] = 99
    _post_batch(client, inst, "inst-bf", "b-rej-meta", [bad_trusted, bad_untrusted])

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT event_type, extension_version, workflow_id, reason_code FROM telemetry_rejected_events")
        rows = [dict(r) for r in cur.fetchall()]
    assert any(
        r["workflow_id"] == "patent-annuity-verification"
        and r["event_type"] == "workflow.completed"
        and r["extension_version"] == "2.0.0"
        for r in rows
    )
    assert all(r["workflow_id"] != "raw-secret-wf-id" for r in rows)
    assert all(r["event_type"] != "evil.custom.type" for r in rows)


def test_p12_0_pilot_observer_strict_verdicts_and_target_list(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """P1-1: rejected terminal fails strict observe; explicit targets do not expand; 5 positive/negative cases."""
    import argparse
    import importlib.util
    from datetime import UTC, datetime

    spec = importlib.util.spec_from_file_location("pilot_mod_p12", REPO_ROOT / "deploy" / "observability" / "pilot.py")
    assert spec and spec.loader
    pilot = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pilot)

    def _run_case(
        case_name: str,
        installations: list[dict[str, Any]],
        dev_recs: dict[str, dict[str, Any]],
        *,
        expected: list[str] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        out = tmp_path / f"{case_name}.json"
        org_rec = {
            "consistent": True,
            "projectionDriftCount": 0,
            "runCount": sum(int(v.get("runCount") or 0) for v in dev_recs.values()),
            "verifiedCount": sum(int(v.get("verifiedCount") or 0) for v in dev_recs.values()),
        }

        def fake_fetch(url: str, token: str = "", timeout: int = 10) -> dict[str, Any]:
            if url.endswith("/healthz"):
                return {"status": "ok"}
            if url.endswith("/readyz"):
                return {"status": "ready"}
            if url.endswith("/api/v1/installations"):
                return {"items": installations}
            if "/api/v1/metrics/overview" in url:
                return {"verifiedItems": org_rec["verifiedCount"], "syncedInstallations": len(installations)}
            if "/api/v1/reconciliation" in url:
                for iid, dr in dev_recs.items():
                    if f"installationId={iid}" in url:
                        return {**dr, "effectiveFilter": {"installationId": iid}}
                return org_rec
            return {}

        monkeypatch.setattr(pilot, "_fetch_json", fake_fetch)
        monkeypatch.setattr(pilot, "_git_sha", lambda: "abc123")
        rc = 0
        for phase, ts_iso in (
            ("pre", "2026-12-27T03:55:00Z"),
            ("window", "2026-12-27T04:15:00Z"),
            ("window", "2026-12-27T05:10:00Z"),
            ("post", "2026-12-27T06:05:00Z"),
        ):
            dt = datetime.fromisoformat(ts_iso.replace("Z", "+00:00")).astimezone(UTC)
            monkeypatch.setattr(pilot, "_now_utc", lambda d=dt: d)
            args = argparse.Namespace(
                profile="pilot",
                pilot_id=f"p-{case_name}",
                target_alias="gw",
                date="2026-12-27",
                phase=phase,
                server_url="https://telemetry.test",
                token="tok",
                duration_sec=0,
                interval_sec=60,
                expected_device=expected or [],
                exclude_device=[],
                exclude_reason="",
                min_window_samples=2,
                min_window_span_sec=1800,
                max_window_gap_sec=3600,
                require_field_ok=(phase == "post"),
                out=str(out),
            )
            rc = pilot.cmd_observe_window(args)
        return rc, json.loads(out.read_text(encoding="utf-8"))

    inst_ok = {
        "installation_id": "dev-a",
        "last_received_at": "2026-12-27T04:12:00Z",
        "last_sync_at": "2026-12-27T04:12:00Z",
        "healthStatus": "healthy",
    }
    rec_ok = {
        "consistent": True,
        "projectionDriftCount": 0,
        "runCount": 1,
        "verifiedCount": 1,
        "missingTerminalRuns": 0,
        "rejectedEvents": 0,
        "rejectionBreakdown": [],
        "unattributedHistoricalRejections": 0,
        "receivedBatchEvents": 2,
        "windowSyncEvidence": {
            "windowScoped": True,
            "batchCount": 1,
            "scheduledBatchCount": 1,
            "manualBatchCount": 0,
            "unknownTriggerBatchCount": 0,
            "hasScheduledSync": True,
            "manualOnly": False,
            "triggerEvidenceStatus": "scheduled_verified",
            "latestQueueRemaining": 0,
            "preSendQueueRemaining": 0,
            "queueState": "drained",
            "postAckReceiptVerified": True,
            "sessionReceiptMatched": True,
            "sessionReceiptMismatch": False,
            "postAckQueueState": "drained",
            "postAckCohortDrained": True,
            "postAckCohortTargetCount": 2,
            "postAckCohortAckedCount": 2,
            "postAckPendingCount": 0,
            "postAckPermanentRejections": 0,
            "postAckResult": "synced",
            "receiptVerificationReason": "verified",
        },
    }

    # 1. Rejected terminal -> FIELD_ANOMALY, exit 1
    rc_rej, st_rej = _run_case(
        "rejected-terminal",
        [inst_ok],
        {
            "dev-a": {
                **rec_ok,
                "verifiedCount": 0,
                "missingTerminalRuns": 1,
                "rejectedEvents": 1,
                "rejectionBreakdown": [{"reasonCode": "SCHEMA_VERSION", "permanent": True, "count": 1}],
            }
        },
    )
    assert rc_rej == 1 and st_rej["status"] == "FIELD_ANOMALY"
    assert st_rej["deviceCoverage"]["byDevice"]["dev-a"] == "missing_terminal"

    # 2. Clean window (prior-day rejection excluded by date filter) -> FIELD_OBSERVED_OK, exit 0
    rc_ok, st_ok = _run_case("clean-repaired", [inst_ok], {"dev-a": rec_ok})
    assert rc_ok == 0 and st_ok["status"] == "FIELD_OBSERVED_OK"

    # 3. Legitimate no_business alongside reported device -> FIELD_OBSERVED_OK; alone -> PENDING_FIELD
    inst_nb = {
        "installation_id": "dev-nb",
        "last_received_at": "2026-12-27T04:12:00Z",
        "last_sync_at": "2026-12-27T04:12:00Z",
        "healthStatus": "healthy",
    }
    rec_nb = {**rec_ok, "runCount": 0, "verifiedCount": 0}
    rc_mix_nb, st_mix_nb = _run_case("mix-no-biz", [inst_ok, inst_nb], {"dev-a": rec_ok, "dev-nb": rec_nb})
    assert rc_mix_nb == 0 and st_mix_nb["status"] == "FIELD_OBSERVED_OK"
    assert st_mix_nb["deviceCoverage"]["byDevice"]["dev-nb"] == "no_business"
    rc_only_nb, st_only_nb = _run_case("only-no-biz", [inst_nb], {"dev-nb": rec_nb})
    assert rc_only_nb == 1 and st_only_nb["status"] == "PENDING_FIELD"

    # 4. Post-window backfill (14:05 Shanghai = 06:05Z) -> NOT FIELD_OBSERVED_OK
    inst_pw = {
        "installation_id": "dev-pw",
        "last_received_at": "2026-12-27T06:05:00Z",
        "last_sync_at": "2026-12-27T06:05:00Z",
        "healthStatus": "healthy",
    }
    rc_pw, st_pw = _run_case("post-window", [inst_pw], {"dev-pw": rec_ok})
    assert rc_pw == 1 and st_pw["status"] != "FIELD_OBSERVED_OK"
    assert st_pw["deviceCoverage"]["byDevice"]["dev-pw"] == "post_window_backfill"

    # 5. Manual-only sync -> NOT FIELD_OBSERVED_OK
    inst_man = {**inst_ok, "last_sync_trigger": "manual"}
    rec_man = {
        **rec_ok,
        "windowSyncEvidence": {
            "windowScoped": True,
            "batchCount": 1,
            "scheduledBatchCount": 0,
            "manualBatchCount": 1,
            "unknownTriggerBatchCount": 0,
            "hasScheduledSync": False,
            "manualOnly": True,
            "triggerEvidenceStatus": "manual_only",
            "latestQueueRemaining": 0,
            "preSendQueueRemaining": 0,
            "queueState": "drained",
            "postAckReceiptVerified": True,
            "sessionReceiptMatched": True,
            "sessionReceiptMismatch": False,
            "postAckQueueState": "drained",
            "postAckCohortDrained": True,
            "postAckCohortTargetCount": 2,
            "postAckCohortAckedCount": 2,
            "postAckPendingCount": 0,
            "postAckPermanentRejections": 0,
            "postAckResult": "synced",
            "receiptVerificationReason": "verified",
        },
    }
    rc_man, st_man = _run_case("manual-only", [inst_man], {"dev-a": rec_man})
    assert rc_man == 1 and st_man["status"] != "FIELD_OBSERVED_OK"
    assert st_man["deviceCoverage"]["byDevice"]["dev-a"] == "manual_only"

    # 6. Explicit target list must NOT expand to include unrelated org devices
    inst_extra = {"installation_id": "dev-extra", "last_received_at": None, "last_sync_at": None, "healthStatus": "stale"}
    rc_exp, st_exp = _run_case("explicit-targets", [inst_ok, inst_extra], {"dev-a": rec_ok}, expected=["dev-a"])
    assert rc_exp == 0 and st_exp["status"] == "FIELD_OBSERVED_OK"
    assert st_exp["expectedDevices"] == ["dev-a"]
    assert st_exp["untrackedOrgInstallations"] == ["dev-extra"]


def test_p12_0_real_api_sync_trigger_and_queue_evidence_to_observer(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """R3 P1-1: Real FastAPI batch ingestion -> reconciliation.windowSyncEvidence -> pilot.cmd_observe_window."""
    import argparse
    import importlib.util
    from datetime import UTC, datetime

    from app.domain.timestamps import parse_rfc3339_utc

    spec = importlib.util.spec_from_file_location("pilot_mod_p12_e2e", REPO_ROOT / "deploy" / "observability" / "pilot.py")
    assert spec and spec.loader
    pilot = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pilot)

    def _run_api_case(case_name: str, batches: list[dict[str, Any]]) -> tuple[int, dict[str, Any]]:
        app, client, hdr = _make_app(f"sqlite:///{tmp_path / f'{case_name}.db'}", f"org-{case_name}")
        inst_hdr = _enroll(client, hdr, "inst-1")
        cat = _cat_meta()
        seq_ts = "2026-12-27T04:12:00Z"
        _, _, ts_us = parse_rfc3339_utc(seq_ts)
        for b in batches:
            payload: dict[str, Any] = {
                "protocolVersion": 1,
                "batchId": b["batchId"],
                "installationId": "inst-1",
                "firstSequence": b["events"][0]["sequence"],
                "lastSequence": b["events"][-1]["sequence"],
                "catalogVersion": cat["catalogVersion"],
                "catalogDigest": cat["contentDigest"],
                "events": b["events"],
            }
            if "syncTrigger" in b:
                payload["syncTrigger"] = b["syncTrigger"]
            if "queueRemaining" in b:
                payload["queueRemaining"] = b["queueRemaining"]
            if b.get("emitReceipt"):
                payload["syncSessionId"] = b["emitReceipt"]["syncSessionId"]
                payload["cohortHighWaterSeq"] = b["emitReceipt"].get("cohortHighWaterSeq")
            res = client.post("/api/v1/telemetry/events/batch", json=payload, headers=inst_hdr)
            assert res.status_code == 200, res.text
            if b.get("emitReceipt"):
                rcpt = b["emitReceipt"]
                r_res = client.post("/api/v1/telemetry/sync-sessions", json=rcpt, headers=inst_hdr)
                assert r_res.status_code == 200, r_res.text
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            latest_recv_ts = seq_ts
            for b in batches:
                b_recv = str(b.get("receivedAt") or seq_ts)
                _, _, b_us = parse_rfc3339_utc(b_recv)
                cur.execute(
                    app.state.db.adapt_sql("UPDATE telemetry_batches SET received_at = ?, received_at_us = ? WHERE batch_id = ?"),
                    (b_recv, b_us, b["batchId"]),
                )
                if b.get("emitReceipt"):
                    cur.execute(
                        app.state.db.adapt_sql(
                            "UPDATE telemetry_sync_sessions SET received_at = ?, received_at_us = ? WHERE sync_session_id = ?"
                        ),
                        (b_recv, b_us, b["emitReceipt"]["syncSessionId"]),
                    )
                latest_recv_ts = max(latest_recv_ts, b_recv) if len(batches) > 1 and "receivedAt" in b else b_recv
            cur.execute(
                app.state.db.adapt_sql("UPDATE installations SET last_received_at = ?, last_sync_at = ?"),
                (latest_recv_ts, latest_recv_ts),
            )

        def fake_fetch(url: str, token: str = "", timeout: int = 10) -> dict[str, Any]:
            path = url.replace("https://telemetry.test", "")
            h = {"Authorization": f"Bearer {token}"} if token else {}
            r = client.get(path, headers=h)
            assert r.status_code == 200, f"{path} -> {r.status_code}: {r.text}"
            return r.json()

        monkeypatch.setattr(pilot, "_fetch_json", fake_fetch)
        monkeypatch.setattr(pilot, "_git_sha", lambda: "abc123")
        out = tmp_path / f"obs-{case_name}.json"
        rc = 0
        for phase, ts_iso in (
            ("pre", "2026-12-27T03:55:00Z"),
            ("window", "2026-12-27T04:15:00Z"),
            ("window", "2026-12-27T05:10:00Z"),
            ("post", "2026-12-27T06:05:00Z"),
        ):
            dt = datetime.fromisoformat(ts_iso.replace("Z", "+00:00")).astimezone(UTC)
            monkeypatch.setattr(pilot, "_now_utc", lambda d=dt: d)
            args = argparse.Namespace(
                profile="pilot",
                pilot_id=f"e2e-{case_name}",
                target_alias="gw",
                date="2026-12-27",
                phase=phase,
                server_url="https://telemetry.test",
                token=hdr["Authorization"].split(" ", 1)[1],
                duration_sec=0,
                interval_sec=60,
                expected_device=["inst-1"],
                exclude_device=[],
                exclude_reason="",
                min_window_samples=2,
                min_window_span_sec=1800,
                max_window_gap_sec=3600,
                require_field_ok=(phase == "post"),
                out=str(out),
            )
            rc = pilot.cmd_observe_window(args)
        return rc, json.loads(out.read_text(encoding="utf-8"))

    def _run_events(run_id: str, seq_start: int, trigger: str | None = None) -> list[dict[str, Any]]:
        attrs = {"syncTrigger": trigger} if trigger is not None else None
        return [
            _event(
                f"{run_id}-s",
                "inst-1",
                seq_start,
                "2026-12-27T04:00:00Z",
                "workflow.started",
                run_id=run_id,
                status="started",
                attributes=attrs,
            ),
            _event(
                f"{run_id}-c",
                "inst-1",
                seq_start + 1,
                "2026-12-27T04:00:10Z",
                "workflow.completed",
                run_id=run_id,
                status="success",
                attributes=attrs,
            ),
        ]

    # 1. Manual-only via event attributes -> blocked as manual_only
    rc_man, st_man = _run_api_case(
        "api-manual-only", [{"batchId": "b-man", "queueRemaining": 0, "events": _run_events("r-man", 1, "manual")}]
    )
    assert rc_man == 1 and st_man["status"] != "FIELD_OBSERVED_OK"
    assert st_man["deviceCoverage"]["byDevice"]["inst-1"] == "manual_only"

    # 2. Trigger missing (legacy client) -> blocked as trigger_evidence_missing, serverReceived=True, queueState=unknown
    rc_miss, st_miss = _run_api_case("api-trigger-missing", [{"batchId": "b-miss", "events": _run_events("r-miss", 1, None)}])
    assert rc_miss == 1 and st_miss["status"] != "FIELD_OBSERVED_OK"
    assert st_miss["deviceCoverage"]["byDevice"]["inst-1"] == "trigger_evidence_missing"
    dev_miss = st_miss["deviceTimeline"]["inst-1"]["postLatest"]
    assert dev_miss["serverReceived"] is True and dev_miss["queueState"] == "unknown"

    def _sched_receipt(sid: str, trigger: str = "scheduled", pending: int = 0) -> dict[str, Any]:
        return {
            "syncSessionId": sid,
            "installationId": "inst-1",
            "policyId": "enterprise-default",
            "policyRevision": 0,
            "trigger": trigger,
            "rootTrigger": "scheduled",
            "windowDate": "2026-12-27",
            "windowStart": "12:00",
            "windowEnd": "14:00",
            "windowTimezone": "Asia/Shanghai",
            "cohortHighWaterSeq": 2,
            "cohortTargetCount": 2,
            "cohortAckedCount": 2,
            "cohortPendingCount": pending,
            "cohortQuarantinedCount": 0,
            "claimedCount": 2,
            "acceptedCount": 2,
            "duplicateCount": 0,
            "pendingCount": pending,
            "inFlightCount": 0,
            "quarantinedCount": 0,
            "locallyAcknowledgedCount": 2,
            "queueSnapshotStage": "after_ack_commit",
            "queueSnapshotAt": "2026-12-27T04:12:05Z",
            "queueState": "drained" if pending == 0 else "backlog_remaining",
            "result": "synced",
        }

    # 3. Scheduled then manual -> passes (with verified post-ACK receipt)
    rc_sm, st_sm = _run_api_case(
        "api-sched-then-manual",
        [
            {
                "batchId": "b-s1",
                "syncTrigger": "scheduled",
                "queueRemaining": 0,
                "events": _run_events("r-s1", 1, "scheduled"),
                "emitReceipt": _sched_receipt("s-s1"),
            },
            {"batchId": "b-m1", "syncTrigger": "manual", "queueRemaining": 0, "events": _run_events("r-m1", 3, "manual")},
        ],
    )
    assert rc_sm == 0 and st_sm["status"] == "FIELD_OBSERVED_OK"

    # 4. Manual then scheduled -> passes (with verified post-ACK receipt)
    rc_ms, st_ms = _run_api_case(
        "api-manual-then-sched",
        [
            {"batchId": "b-m2", "syncTrigger": "manual", "queueRemaining": 0, "events": _run_events("r-m2", 1, "manual")},
            {
                "batchId": "b-s2",
                "syncTrigger": "alarm",
                "queueRemaining": 0,
                "events": _run_events("r-s2", 3, "alarm"),
                "emitReceipt": _sched_receipt("s-s2", trigger="scheduled"),
            },
        ],
    )
    assert rc_ms == 0 and st_ms["status"] == "FIELD_OBSERVED_OK"

    # 5. ACK-lost replay preserves original batch trigger and passes without double-counting
    dup_batch = {
        "batchId": "b-dup",
        "syncTrigger": "scheduled",
        "queueRemaining": 0,
        "events": _run_events("r-dup", 1, "scheduled"),
        "emitReceipt": _sched_receipt("s-dup"),
    }
    rc_dup, st_dup = _run_api_case("api-ack-replay", [dup_batch, dup_batch])
    assert rc_dup == 0 and st_dup["status"] == "FIELD_OBSERVED_OK"
    assert st_dup["deviceTimeline"]["inst-1"]["postLatest"]["runCount"] == 1

    # 6. Un-drained queue -> blocked as queue_backlog_remaining
    rc_bl, st_bl = _run_api_case(
        "api-backlog",
        [
            {
                "batchId": "b-bl",
                "syncTrigger": "scheduled",
                "queueRemaining": 5,
                "events": _run_events("r-bl", 1, "scheduled"),
                "emitReceipt": _sched_receipt("s-bl", pending=5),
            }
        ],
    )
    assert rc_bl == 1 and st_bl["status"] != "FIELD_OBSERVED_OK"
    assert st_bl["deviceCoverage"]["byDevice"]["inst-1"] == "queue_backlog_remaining"

    # 7. R2 counterexample: scheduled at 10:12 Shanghai + manual at 12:12 Shanghai -> window sees ONLY manual
    rc_am, st_am = _run_api_case(
        "api-am-sched-pm-man",
        [
            {
                "batchId": "b-am-s",
                "receivedAt": "2026-12-27T02:12:00Z",
                "syncTrigger": "scheduled",
                "queueRemaining": 0,
                "events": _run_events("r-am-s", 1, "scheduled"),
            },
            {
                "batchId": "b-pm-m",
                "receivedAt": "2026-12-27T04:12:00Z",
                "syncTrigger": "manual",
                "queueRemaining": 0,
                "events": _run_events("r-pm-m", 3, "manual"),
            },
        ],
    )
    assert rc_am == 1 and st_am["status"] != "FIELD_OBSERVED_OK"
    assert st_am["deviceCoverage"]["byDevice"]["inst-1"] == "manual_only"

    # 8. R2 counterexample: manual at 12:12 + scheduled at 14:00 (end-exclusive boundary) -> window sees ONLY manual
    rc_post_s, st_post_s = _run_api_case(
        "api-pm-man-after-s",
        [
            {
                "batchId": "b-in-m",
                "receivedAt": "2026-12-27T04:12:00Z",
                "syncTrigger": "manual",
                "queueRemaining": 0,
                "events": _run_events("r-in-m", 1, "manual"),
            },
            {
                "batchId": "b-14-s",
                "receivedAt": "2026-12-27T06:00:00Z",
                "syncTrigger": "scheduled",
                "queueRemaining": 0,
                "events": _run_events("r-14-s", 3, "scheduled"),
            },
        ],
    )
    assert rc_post_s == 1 and st_post_s["status"] != "FIELD_OBSERVED_OK"
    assert st_post_s["deviceCoverage"]["byDevice"]["inst-1"] == "manual_only"

    # 9. R2 counterexample: scheduled in window with queueRemaining=None and no post-ACK receipt -> blocked (server_received_only or receipt_evidence_invalid)
    rc_qu, st_qu = _run_api_case(
        "api-queue-unknown",
        [{"batchId": "b-qu", "syncTrigger": "scheduled", "events": _run_events("r-qu", 1, "scheduled")}],
    )
    assert rc_qu == 1 and st_qu["status"] != "FIELD_OBSERVED_OK"
    assert st_qu["deviceCoverage"]["byDevice"]["inst-1"] in (
        "queue_state_unknown",
        "server_received_only",
        "receipt_evidence_invalid",
    )
    assert st_qu["deviceTimeline"]["inst-1"]["postLatest"]["serverReceived"] is True

    # 10. R2 counterexample: stale queue 0 at 12:05 followed by NULL at 12:15 -> MUST NOT reuse stale 0
    rc_stale_q, st_stale_q = _run_api_case(
        "api-stale-queue-zero",
        [
            {
                "batchId": "b-q0",
                "receivedAt": "2026-12-27T04:05:00Z",
                "syncTrigger": "scheduled",
                "queueRemaining": 0,
                "events": _run_events("r-q0", 1, "scheduled"),
            },
            {
                "batchId": "b-qnull",
                "receivedAt": "2026-12-27T04:15:00Z",
                "syncTrigger": "scheduled",
                "events": _run_events("r-qnull", 3, "scheduled"),
            },
        ],
    )
    assert rc_stale_q == 1 and st_stale_q["status"] != "FIELD_OBSERVED_OK"
    assert st_stale_q["deviceCoverage"]["byDevice"]["inst-1"] in (
        "queue_state_unknown",
        "server_received_only",
        "receipt_evidence_invalid",
    )

    # 11. Exact half-open window boundaries [12:00:00, 14:00:00): 11:59:59 excluded, 12:00:00 & 13:59:59 included
    rc_bnd, st_bnd = _run_api_case(
        "api-window-boundaries",
        [
            {
                "batchId": "b-115959",
                "receivedAt": "2026-12-27T03:59:59Z",
                "syncTrigger": "manual",
                "queueRemaining": 0,
                "events": _run_events("r-b1", 1, "manual"),
            },
            {
                "batchId": "b-120000",
                "receivedAt": "2026-12-27T04:00:00Z",
                "syncTrigger": "scheduled",
                "queueRemaining": 1,
                "events": _run_events("r-b2", 3, "scheduled"),
            },
            {
                "batchId": "b-135959",
                "receivedAt": "2026-12-27T05:59:59Z",
                "syncTrigger": "scheduled",
                "queueRemaining": 0,
                "events": _run_events("r-b3", 5, "scheduled"),
                "emitReceipt": _sched_receipt("s-b3", trigger="scheduled"),
            },
        ],
    )
    assert rc_bnd == 0 and st_bnd["status"] == "FIELD_OBSERVED_OK"

    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    (EVIDENCE_DIR / "window-sync-trigger.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "gitSha": os.getenv("GITHUB_SHA", "local"),
                "environment": "ci" if os.getenv("CI") else "local",
                "cases": {
                    "manualOnly": st_man["deviceCoverage"]["byDevice"]["inst-1"],
                    "triggerMissing": st_miss["deviceCoverage"]["byDevice"]["inst-1"],
                    "scheduledThenManual": st_sm["status"],
                    "manualThenScheduled": st_ms["status"],
                    "ackLostReplay": st_dup["status"],
                    "backlogRemaining": st_bl["deviceCoverage"]["byDevice"]["inst-1"],
                    "morningScheduledLunchManual": st_am["deviceCoverage"]["byDevice"]["inst-1"],
                    "lunchManualPostScheduled": st_post_s["deviceCoverage"]["byDevice"]["inst-1"],
                    "queueUnknown": st_qu["deviceCoverage"]["byDevice"]["inst-1"],
                    "staleQueueZeroFollowedByNull": st_stale_q["deviceCoverage"]["byDevice"]["inst-1"],
                    "exactHalfOpenBoundaries": st_bnd["status"],
                },
                "passed": True,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    (EVIDENCE_DIR / "catalog-policy-reconcile.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "gitSha": os.getenv("GITHUB_SHA", "local"),
                "environment": "ci" if os.getenv("CI") else "local",
                "workflowCount": len(_cat_meta().get("workflows") or []),
                "ackReplayRunCount": st_dup["deviceTimeline"]["inst-1"]["postLatest"]["runCount"],
                "unverifiedBoundaries": ["real_field_lunch_window_pending", "historical_12_rejections_raw_data_not_connected"],
                "passed": True,
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

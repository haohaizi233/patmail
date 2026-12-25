"""Phase 9.1-R regressions: visit vs run separation, dedup, fail-closed auth, CLI & legacy ambiguity guard."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app


def _make_app(tmp_path: Path) -> tuple[TestClient, str]:
    db_url = f"sqlite:///{tmp_path / 'phase9_1r.db'}"
    cfg = Settings(
        database_url=db_url,
        admin_api_key="test-admin-key-strong-enough",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=8 * 1024 * 1024,
        default_org_id="org-default",
        environment="development",
        allow_dev_header_auth=True,
    )
    app = create_app(cfg)
    client = TestClient(app)
    return client, cfg.admin_api_key


def _admin_headers(admin_key: str) -> dict[str, str]:
    return {"x-admin-key": admin_key, "x-org-id": "org-default", "x-role": "system_admin"}


def _enroll(client: TestClient, admin_key: str, installation_id: str, dept: str = "dept-ip") -> str:
    tok_resp = client.post(
        "/api/v1/enrollment-tokens",
        headers=_admin_headers(admin_key),
        json={"departmentId": dept, "expiresInHours": 24},
    )
    assert tok_resp.status_code == 200
    enroll_tok = tok_resp.json()["enrollmentToken"]
    en_resp = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": installation_id, "enrollmentToken": enroll_tok, "extensionVersion": "2.0.0"},
    )
    assert en_resp.status_code == 200
    return str(en_resp.json()["token"])


def _upload(client: TestClient, inst_id: str, token: str, batch_id: str, events: list[dict[str, Any]]) -> None:
    resp = client.post(
        "/api/v1/telemetry/events/batch",
        headers={"Authorization": f"Bearer {token}"},
        json={
            "protocolVersion": 1,
            "batchId": batch_id,
            "installationId": inst_id,
            "firstSequence": 1,
            "lastSequence": len(events),
            "events": events,
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert len(body["rejectedEvents"]) == 0


def test_r01_visits_do_not_inflate_workflow_runs(tmp_path: Path) -> None:
    client, admin_key = _make_app(tmp_path)
    tok = _enroll(client, admin_key, "inst-r01")

    # 10 page visits (5 without runId, 5 legacy with open_* runId)
    visit_events: list[dict[str, Any]] = []
    for i in range(10):
        wf: dict[str, Any] = {"workflowId": "hague"}
        if i >= 5:
            wf["runId"] = f"open_legacy_{i}"
        visit_events.append(
            {
                "schemaVersion": 1,
                "eventId": f"ev_visit_{i}",
                "installationId": "inst-r01",
                "sequence": i + 1,
                "occurredAt": f"2026-12-24T01:00:0{i}Z",
                "eventType": "workflow.opened",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": wf,
                "attributes": {"visitId": f"visit_{i}"},
            }
        )
    _upload(client, "inst-r01", tok, "b_visits", visit_events)

    ov = client.get("/api/v1/metrics/overview", headers=_admin_headers(admin_key)).json()
    assert ov["pageVisitCount"] == 10
    assert ov["workflowStartCount"] == 0
    assert ov["totalRuns"] == 0
    assert ov["estimatedSavedHours"] is None

    # Now add 1 orphan API event + 1 out-of-order completed-before-started run
    _upload(
        client,
        "inst-r01",
        tok,
        "b_runs",
        [
            {
                "schemaVersion": 1,
                "eventId": "ev_orphan_api",
                "installationId": "inst-r01",
                "sequence": 20,
                "occurredAt": "2026-12-24T02:00:00Z",
                "eventType": "api.request.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": "run_orphan"},
                "trace": {"traceId": "trc_orphan"},
                "outcome": {"status": "success", "durationMs": 120},
            },
            {
                "schemaVersion": 1,
                "eventId": "ev_ooo_done",
                "installationId": "inst-r01",
                "sequence": 21,
                "occurredAt": "2026-12-24T02:05:00Z",
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": "run_ooo"},
                "trace": {"traceId": "trc_ooo"},
                "outcome": {"status": "success", "durationMs": 1500},
            },
        ],
    )
    _upload(
        client,
        "inst-r01",
        tok,
        "b_ooo_start",
        [
            {
                "schemaVersion": 1,
                "eventId": "ev_ooo_start",
                "installationId": "inst-r01",
                "sequence": 22,
                "occurredAt": "2026-12-24T02:04:58Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": "run_ooo"},
                "trace": {"traceId": "trc_ooo"},
                "outcome": {"status": "started"},
            },
        ],
    )
    ov2 = client.get("/api/v1/metrics/overview", headers=_admin_headers(admin_key)).json()
    assert ov2["pageVisitCount"] == 10
    assert ov2["workflowStartCount"] == 1
    assert ov2["workflowCompletedCount"] == 1
    assert ov2["incompleteRunCount"] == 1
    assert ov2["totalRuns"] == 1
    assert ov2["identityMode"] == "terminal_only"


def test_r03_business_item_dedup_across_recovery(tmp_path: Path) -> None:
    client, admin_key = _make_app(tmp_path)
    tok = _enroll(client, admin_key, "inst-r03")
    _upload(
        client,
        "inst-r03",
        tok,
        "b_dedup",
        [
            {
                "schemaVersion": 1,
                "eventId": "e1",
                "installationId": "inst-r03",
                "sequence": 1,
                "occurredAt": "2026-12-24T03:00:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": "run_dedup"},
                "trace": {"traceId": "trc_dedup"},
                "outcome": {"status": "started"},
            },
            {
                "schemaVersion": 1,
                "eventId": "e2",
                "installationId": "inst-r03",
                "sequence": 2,
                "occurredAt": "2026-12-24T03:00:01Z",
                "eventType": "business.item.verified",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": "run_dedup"},
                "trace": {"traceId": "trc_dedup"},
                "metrics": {"itemCount": 1},
                "attributes": {
                    "businessItemId": "proxy_item_abc",
                    "metricId": "hague_draft_save",
                    "businessUnit": "hague_draft",
                    "measurementVersion": 1,
                },
            },
            {
                "schemaVersion": 1,
                "eventId": "e3",
                "installationId": "inst-r03",
                "sequence": 3,
                "occurredAt": "2026-12-24T03:00:05Z",
                "eventType": "business.item.verified",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": "run_dedup"},
                "trace": {"traceId": "trc_dedup"},
                "metrics": {"itemCount": 1},
                "attributes": {
                    "businessItemId": "proxy_item_abc",
                    "metricId": "hague_draft_save",
                    "businessUnit": "hague_draft",
                    "measurementVersion": 1,
                },
            },
        ],
    )
    ov = client.get("/api/v1/metrics/overview", headers=_admin_headers(admin_key)).json()
    assert ov["verifiedItems"] == 1


def test_r05_production_fail_closed_auto_enroll() -> None:
    cfg = Settings(
        database_url="postgresql://user:pass@localhost:5432/db",
        admin_api_key="a-very-strong-admin-key-123",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=8 * 1024 * 1024,
        default_org_id="org-default",
        environment="production",
        allow_auto_enroll=True,
    )
    with pytest.raises(RuntimeError, match="TELEMETRY_ALLOW_AUTO_ENROLL"):
        cfg.validate_startup()


def test_r09_error_timestamps_and_legacy_spans_ambiguity(tmp_path: Path) -> None:
    client, admin_key = _make_app(tmp_path)
    tok_a = _enroll(client, admin_key, "inst-a")
    tok_b = _enroll(client, admin_key, "inst-b")

    # Later error arrives first, earlier error arrives second
    _upload(
        client,
        "inst-a",
        tok_a,
        "b_err_1",
        [
            {
                "schemaVersion": 1,
                "eventId": "err_late",
                "installationId": "inst-a",
                "sequence": 1,
                "occurredAt": "2026-12-24T10:00:00Z",
                "eventType": "workflow.failed",
                "severity": "error",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "billing", "runId": "shared_run_1"},
                "trace": {"traceId": "trc_a"},
                "outcome": {"status": "failed", "errorCategory": "NETWORK", "errorCode": "NET_ERR"},
            }
        ],
    )
    _upload(
        client,
        "inst-b",
        tok_b,
        "b_err_2",
        [
            {
                "schemaVersion": 1,
                "eventId": "err_early",
                "installationId": "inst-b",
                "sequence": 1,
                "occurredAt": "2026-12-24T08:00:00Z",
                "eventType": "workflow.failed",
                "severity": "error",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "billing", "runId": "shared_run_1"},
                "trace": {"traceId": "trc_b"},
                "outcome": {"status": "failed", "errorCategory": "NETWORK", "errorCode": "NET_ERR"},
            }
        ],
    )

    errs = client.get("/api/v1/errors", headers=_admin_headers(admin_key)).json()["items"]
    assert len(errs) == 1
    assert errs[0]["first_seen_at"] == "2026-12-24T08:00:00Z"
    assert errs[0]["last_seen_at"] == "2026-12-24T10:00:00Z"

    # Legacy spans endpoint without installationId must return 409 on collision
    amb = client.get("/api/v1/workflow-runs/shared_run_1/spans", headers=_admin_headers(admin_key))
    assert amb.status_code == 409
    assert amb.json()["detail"] == "ambiguous_run_id_installation_required"

    # Disambiguated request succeeds
    ok = client.get("/api/v1/workflow-runs/shared_run_1/spans?installationId=inst-a", headers=_admin_headers(admin_key))
    assert ok.status_code == 200
    assert len(ok.json()["items"]) == 1


def test_r07_cli_rebuild_projections_dry_run_and_verify_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from app.cli import main as cli_main

    db_path = tmp_path / "r07_cli.db"
    monkeypatch.setenv("TELEMETRY_DATABASE_URL", f"sqlite:///{db_path}")
    client = TestClient(
        create_app(
            Settings(
                database_url=f"sqlite:///{db_path}",
                admin_api_key="test-admin-key-strong-enough",
                max_batch_events=500,
                max_batch_bytes=2 * 1024 * 1024,
                max_decompressed_bytes=8 * 1024 * 1024,
                default_org_id="org-default",
                environment="development",
                allow_dev_header_auth=True,
            )
        )
    )
    tok = _enroll(client, "test-admin-key-strong-enough", "inst-r07")
    _upload(
        client,
        "inst-r07",
        tok,
        "b_r07",
        [
            {
                "schemaVersion": 1,
                "eventId": "r07_s",
                "installationId": "inst-r07",
                "sequence": 1,
                "occurredAt": "2026-12-24T05:00:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": "run_r07"},
                "trace": {"traceId": "trc_r07"},
                "outcome": {"status": "started"},
            },
            {
                "schemaVersion": 1,
                "eventId": "r07_v",
                "installationId": "inst-r07",
                "sequence": 2,
                "occurredAt": "2026-12-24T05:00:01Z",
                "eventType": "workflow.opened",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague"},
                "attributes": {"visitId": "visit_r07"},
            },
        ],
    )
    assert cli_main(["rebuild-projections", "--org-id", "org-default", "--dry-run"]) == 0
    assert cli_main(["rebuild-projections", "--org-id", "org-default", "--verify-only"]) == 0
    assert cli_main(["rebuild-projections", "--org-id", "org-default", "--workflow-id", "hague"]) == 0

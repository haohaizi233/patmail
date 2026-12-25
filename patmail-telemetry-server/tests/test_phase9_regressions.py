"""Phase 9 regression tests: auth lifecycle, authoritative department, composite runs, CLI, and honest efficiency metrics."""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from app.cli import main as cli_main
from app.core.config import Settings
from app.main import create_app


def _make_settings(db_path: Path) -> Settings:
    return Settings(
        database_url=f"sqlite:///{db_path}",
        admin_api_key="test-admin-key",
        environment="test",
        max_batch_events=200,
        max_batch_bytes=512 * 1024,
        max_decompressed_bytes=2 * 1024 * 1024,
        default_org_id="org-p9",
        allow_dev_header_auth=False,
        allow_public_enroll=False,
    )


def _make_client(tmp_path: Path) -> TestClient:
    return TestClient(create_app(_make_settings(tmp_path / "phase9.db")))


def _bootstrap_and_login(tmp_path: Path, client: TestClient, username: str = "admin", org_id: str = "org-p9") -> str:
    app = client.app
    repo = app.state.repo
    repo.ensure_org(org_id, org_id)
    pwd = "Str" + "ongPass!9"
    repo.create_admin_user(username, pwd, org_id, [], ["system_admin"])
    resp = client.post("/api/v1/auth/login", json={"username": username, "password": pwd})
    assert resp.status_code == 200
    return str(resp.json()["token"])


def test_p9_027_server_ignores_spoofed_client_department(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    admin_tok = _bootstrap_and_login(tmp_path, client)
    admin_h = {"Authorization": f"Bearer {admin_tok}"}

    tok_resp = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-real"}, headers=admin_h)
    assert tok_resp.status_code == 200
    enroll_tok = tok_resp.json()["enrollmentToken"]

    en = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-spoof", "enrollmentToken": enroll_tok, "extensionVersion": "2.0.0"},
    )
    assert en.status_code == 200
    inst_tok = en.json()["token"]

    batch = {
        "protocolVersion": 1,
        "batchId": "b-spoof-1",
        "installationId": "inst-spoof",
        "firstSequence": 1,
        "lastSequence": 1,
        "events": [
            {
                "schemaVersion": 1,
                "eventId": "ev-spoof-1",
                "installationId": "inst-spoof",
                "sequence": 1,
                "occurredAt": "2026-12-24T04:00:00Z",
                "eventType": "workflow.completed",
                "eventClass": "audit",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "actor": {"departmentId": "dept-fake"},
                "workflow": {"workflowId": "hague", "runId": "run-spoof-1"},
                "outcome": {"status": "success"},
            }
        ],
    }
    res = client.post("/api/v1/telemetry/events/batch", json=batch, headers={"Authorization": f"Bearer {inst_tok}"})
    assert res.status_code == 200

    depts = client.get("/api/v1/metrics/departments", headers=admin_h).json()["items"]
    dept_ids = {d["departmentId"] for d in depts}
    assert "dept-real" in dept_ids
    assert "dept-fake" not in dept_ids


def test_p9_029_composite_run_spans_and_p9_045_honest_efficiency(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    admin_tok = _bootstrap_and_login(tmp_path, client)
    admin_h = {"Authorization": f"Bearer {admin_tok}"}

    inst_tokens: dict[str, str] = {}
    for iid in ("inst-a", "inst-b"):
        et = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=admin_h).json()["enrollmentToken"]
        inst_tokens[iid] = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": iid, "enrollmentToken": et, "extensionVersion": "2.0.0"},
        ).json()["token"]

    for iid, cnt in (("inst-a", 3), ("inst-b", 7)):
        resp = client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": f"b-{iid}",
                "installationId": iid,
                "firstSequence": 1,
                "lastSequence": 1,
                "events": [
                    {
                        "schemaVersion": 1,
                        "eventId": f"ev-{iid}-start",
                        "installationId": iid,
                        "sequence": 0,
                        "occurredAt": "2026-12-24T03:59:59Z",
                        "eventType": "workflow.started",
                        "eventClass": "audit",
                        "severity": "info",
                        "source": "extension",
                        "release": {"extensionVersion": "2.0.0"},
                        "workflow": {"workflowId": "hague", "runId": "shared-run-id"},
                        "outcome": {"status": "started"},
                    },
                    {
                        "schemaVersion": 1,
                        "eventId": f"ev-{iid}",
                        "installationId": iid,
                        "sequence": 1,
                        "occurredAt": "2026-12-24T04:00:00Z",
                        "eventType": "business.item.verified",
                        "eventClass": "audit",
                        "severity": "info",
                        "source": "extension",
                        "release": {"extensionVersion": "2.0.0"},
                        "workflow": {"workflowId": "publicationIntake", "runId": "shared-run-id"},
                        "metrics": {"itemCount": cnt},
                        "attributes": {"metricId": "default", "businessUnit": "publication_notice", "measurementVersion": 1},
                    },
                ],
            },
            headers={"Authorization": f"Bearer {inst_tokens[iid]}"},
        )
        assert resp.status_code == 200

    spans_a = client.get("/api/v1/installations/inst-a/workflow-runs/shared-run-id/spans", headers=admin_h).json()["items"]
    spans_b = client.get("/api/v1/installations/inst-b/workflow-runs/shared-run-id/spans", headers=admin_h).json()["items"]
    assert [s["event_id"] for s in spans_a] == ["ev-inst-a-start", "ev-inst-a"]
    assert [s["event_id"] for s in spans_b] == ["ev-inst-b-start", "ev-inst-b"]

    ov = client.get("/api/v1/metrics/overview", headers=admin_h).json()
    assert ov["activeTerminals"] == 2
    assert ov["activeUsers"] == 0
    assert ov["verifiedItems"] == 10
    assert ov["estimatedNetLaborSavedHours"] is None
    assert ov["humanInterventionHours"] is None


def test_p9_033_logout_revokes_session_and_cli_bootstrap(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "cli.db"
    monkeypatch.setenv("TELEMETRY_DATABASE_URL", f"sqlite:///{db_path}")
    monkeypatch.setattr("sys.stdin", __import__("io").StringIO("Safe" + "Cli!999\n"))
    rc = cli_main(["bootstrap-admin", "--username", "rootadmin", "--org-id", "org-cli", "--password-stdin"])
    assert rc == 0

    client = TestClient(create_app(_make_settings(db_path)))
    login = client.post("/api/v1/auth/login", json={"username": "rootadmin", "password": "Safe" + "Cli!999"})
    assert login.status_code == 200
    tok = login.json()["token"]
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {tok}"}).status_code == 200
    assert client.post("/api/v1/auth/logout", headers={"Authorization": f"Bearer {tok}"}).status_code == 200
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {tok}"}).status_code == 401

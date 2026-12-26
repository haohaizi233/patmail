"""Phase 10.2-R2 dual-dimension outcome semantics tests (R307)."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from tests.db_factory import make_test_settings, managed_database_url

pytestmark = pytest.mark.dual_backend


def test_r307_finished_run_with_unknown_outcome_is_not_incomplete_or_success(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, prefix="p102r2_unknown") as db_url:
        app = create_app(make_test_settings(db_url, "org-r307"))
        client = TestClient(app)
        app.state.repo.create_admin_user("admin", "StrongPass123!", "org-r307", [], ["system_admin"])
        admin_tok = client.post(
            "/api/v1/auth/login",
            json={"username": "admin", "password": "StrongPass123!"},
        ).json()["token"]
        auth_admin = {"Authorization": f"Bearer {admin_tok}"}

        enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=auth_admin).json()
        inst = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": "inst-r307-1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.0.0"},
        ).json()
        auth_inst = {"Authorization": f"Bearer {inst['token']}"}

        batch = {
            "protocolVersion": 1,
            "batchId": "b-r307-1",
            "installationId": "inst-r307-1",
            "firstSequence": 1,
            "lastSequence": 2,
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-r307-1",
                    "installationId": "inst-r307-1",
                    "sequence": 1,
                    "occurredAt": "2026-12-25T05:00:00Z",
                    "eventType": "workflow.started",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.0.0"},
                    "workflow": {"workflowId": "billing", "runId": "run-r307-1", "attemptId": "att-1"},
                    "trace": {"traceId": "trc-r307-1"},
                    "outcome": {"status": "started"},
                },
                {
                    "schemaVersion": 1,
                    "eventId": "ev-r307-2",
                    "installationId": "inst-r307-1",
                    "sequence": 2,
                    "occurredAt": "2026-12-25T05:00:05Z",
                    "eventType": "workflow.completed",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.0.0"},
                    "workflow": {"workflowId": "billing", "runId": "run-r307-1", "attemptId": "att-1"},
                    "trace": {"traceId": "trc-r307-1"},
                    "outcome": {"status": "unknown", "durationMs": 5000},
                },
            ],
        }
        res = client.post("/api/v1/telemetry/events/batch", json=batch, headers=auth_inst)
        assert res.status_code == 200
        assert len(res.json()["acceptedEventIds"]) == 2

        ov = client.get("/api/v1/metrics/overview", headers=auth_admin).json()
        assert ov["totalRuns"] == 1
        assert ov["incompleteRunCount"] == 0
        assert ov["workflowCompletedCount"] == 0
        assert ov["confirmedSuccessRate"] is None
        assert "finishedRunCount" in ov
        assert "unknownOutcomeRunCount" in ov

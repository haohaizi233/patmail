"""Phase 10.2 policy rollout consistency regression tests (R106: T102-E001..E015)."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from tests.db_factory import make_test_settings, managed_database_url

pytestmark = pytest.mark.dual_backend


def _draft_payload(max_batch: int) -> dict[str, object]:
    return {
        "policyId": "enterprise-default",
        "scopeType": "organization",
        "scopeTarget": "*",
        "collection": {
            "enabled": True,
            "workflowLifecycle": True,
            "stepLifecycle": True,
            "businessOutcomes": True,
            "errors": True,
            "wal": True,
            "performance": {"enabled": True, "sampleRate": 0.25, "slowThresholdMs": 3000},
        },
        "sync": {
            "enabled": True,
            "timezone": "Asia/Shanghai",
            "windowStart": "12:00",
            "windowEnd": "14:00",
            "jitterMinutes": 90,
            "maxBatchEvents": max_batch,
            "maxBatchBytes": 262144,
            "compression": "gzip",
            "catchUpMissedWindow": True,
        },
        "retention": {"acknowledgedDays": 7, "diagnosticDays": 7},
    }


def _publish(client: TestClient, auth_admin: dict[str, str], max_batch: int) -> int:
    d = client.post("/api/v1/policies/draft", json=_draft_payload(max_batch), headers=auth_admin)
    assert d.status_code == 200
    rev = int(d.json()["revision"])
    p = client.post("/api/v1/policies/enterprise-default/publish", json={"revision": rev}, headers=auth_admin)
    assert p.status_code == 200
    return rev


def test_r106_rollout_reconciles_published_targeted_applied_rejected_and_stale_ack(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, prefix="p102_rollout") as db_url:
        app = create_app(make_test_settings(db_url, "org-roll"))
        client = TestClient(app)
        app.state.repo.create_admin_user("admin", "StrongPass123!", "org-roll", [], ["system_admin"])
        admin_tok = client.post(
            "/api/v1/auth/login",
            json={"username": "admin", "password": "StrongPass123!"},
        ).json()["token"]
        auth_admin = {"Authorization": f"Bearer {admin_tok}"}

        enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=auth_admin).json()
        inst = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": "inst-roll-1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.0.0"},
        ).json()
        auth_inst = {"Authorization": f"Bearer {inst['token']}"}

        # T102-E001: publish v1 before device fetches -> target=1, applied=0, state=pending
        v1 = _publish(client, auth_admin, 300)
        r = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r["target_revision"] == v1
        assert r["applied_revision"] == 0
        assert r["state"] == "pending"
        assert r["connectivityState"] == "unknown"

        # T102-E002: fetch v1 without ACK -> still pending, now online
        eff1 = client.get("/api/v1/telemetry/policies/effective", headers=auth_inst)
        assert eff1.status_code == 200
        r = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r["target_revision"] == v1
        assert r["applied_revision"] == 0
        assert r["state"] == "pending"
        assert r["connectivityState"] == "online"

        # T102-E003: ACK v1 -> applied
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"appliedRevision": v1, "state": "applied"},
                headers=auth_inst,
            ).status_code
            == 200
        )
        r = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r["applied_revision"] == v1
        assert r["state"] == "applied"

        # T102-E004 & E005: publish v2 -> target=2, applied=1, state=pending (NOT applied!)
        v2 = _publish(client, auth_admin, 400)
        r = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r["target_revision"] == v2
        assert r["applied_revision"] == v1
        assert r["state"] == "pending"

        # T102-E006: fetch v2 without ACK -> still pending!
        assert client.get("/api/v1/telemetry/policies/effective", headers=auth_inst).status_code == 200
        r = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r["target_revision"] == v2
        assert r["applied_revision"] == v1
        assert r["state"] == "pending"

        # T102-E007: ACK v2 -> applied
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"appliedRevision": v2, "state": "applied"},
                headers=auth_inst,
            ).status_code
            == 200
        )
        r = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r["applied_revision"] == v2
        assert r["state"] == "applied"

        # T102-E009: stale v1 ACK must NOT regress v2
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"appliedRevision": v1, "state": "applied"},
                headers=auth_inst,
            ).status_code
            == 200
        )
        r = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r["applied_revision"] == v2
        assert r["state"] == "applied"

        # T102-E010: future unpublished v99 ACK rejected
        bad_ack = client.post(
            "/api/v1/telemetry/policies/ack",
            json={"appliedRevision": 99, "state": "applied"},
            headers=auth_inst,
        )
        assert bad_ack.status_code == 400

        # T102-E008: reject v3 preserves v2 applied_revision
        v3 = _publish(client, auth_admin, 500)
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"appliedRevision": v3, "state": "rejected", "error": "schema_mismatch"},
                headers=auth_inst,
            ).status_code
            == 200
        )
        r = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r["target_revision"] == v3
        assert r["applied_revision"] == v2
        assert r["state"] == "rejected"
        assert r["last_error"] == "schema_mismatch"


def test_r205_stale_ack_isolation_and_unacked_rev0(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, prefix="p102r_ack") as db_url:
        app = create_app(make_test_settings(db_url, "org-r205"))
        client = TestClient(app)
        app.state.repo.create_admin_user("admin", "StrongPass123!", "org-r205", [], ["system_admin"])
        admin_tok = client.post(
            "/api/v1/auth/login",
            json={"username": "admin", "password": "StrongPass123!"},
        ).json()["token"]
        auth_admin = {"Authorization": f"Bearer {admin_tok}"}

        enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-1"}, headers=auth_admin).json()
        inst = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": "inst-r205-1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.0.0"},
        ).json()
        auth_inst = {"Authorization": f"Bearer {inst['token']}"}

        # T205-01: un-ACKed default revision 0 MUST show pending, NOT applied.
        r0 = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r0["target_revision"] == 0
        assert r0["applied_revision"] == 0
        assert r0["state"] == "pending"

        # T205-02: explicit ACK of revision 0 transitions to applied.
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"attemptedRevision": 0, "appliedRevision": 0, "state": "applied"},
                headers=auth_inst,
            ).status_code
            == 200
        )
        r0_acked = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r0_acked["state"] == "applied"

        v1 = _publish(client, auth_admin, 300)
        v2 = _publish(client, auth_admin, 400)

        # T205-08: stale v1 rejected MUST NOT mark v2 as rejected.
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"attemptedRevision": v1, "appliedRevision": 0, "state": "rejected", "error": "old_v1_err"},
                headers=auth_inst,
            ).status_code
            == 200
        )
        r_after_stale_rej = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r_after_stale_rej["target_revision"] == v2
        assert r_after_stale_rej["state"] == "pending"
        assert r_after_stale_rej["last_error"] is None

        # T205-09: reject v2, then stale v1 applied MUST keep v2 rejected and preserve its error.
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"attemptedRevision": v2, "appliedRevision": 0, "state": "rejected", "error": "v2_bad"},
                headers=auth_inst,
            ).status_code
            == 200
        )
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"attemptedRevision": v1, "appliedRevision": v1, "state": "applied"},
                headers=auth_inst,
            ).status_code
            == 200
        )
        r_keep_rej = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r_keep_rej["target_revision"] == v2
        assert r_keep_rej["applied_revision"] == v1
        assert r_keep_rej["state"] == "rejected"
        assert r_keep_rej["last_error"] == "v2_bad"

        # T205-10: apply v2, then stale v1 rejected MUST keep v2 applied.
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"attemptedRevision": v2, "appliedRevision": v2, "state": "applied"},
                headers=auth_inst,
            ).status_code
            == 200
        )
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"attemptedRevision": v1, "appliedRevision": v1, "state": "rejected", "error": "late_v1"},
                headers=auth_inst,
            ).status_code
            == 200
        )
        r_keep_app = client.get("/api/v1/policies/rollout", headers=auth_admin).json()["items"][0]
        assert r_keep_app["applied_revision"] == v2
        assert r_keep_app["state"] == "applied"
        assert r_keep_app["last_error"] is None

        # T205-12: unpublished v99 ACK rejected
        assert (
            client.post(
                "/api/v1/telemetry/policies/ack",
                json={"attemptedRevision": 99, "appliedRevision": 0, "state": "rejected"},
                headers=auth_inst,
            ).status_code
            == 400
        )

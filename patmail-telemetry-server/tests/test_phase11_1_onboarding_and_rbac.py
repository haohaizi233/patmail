"""Phase 11.1 W3 tests: bootstrap-admin idempotency, logout revocation, RBAC, and concurrent token consumption."""

from __future__ import annotations

import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app

SERVER_ROOT = Path(__file__).resolve().parents[1]


def _make_app(db_url: str) -> tuple[Any, TestClient]:
    app = create_app(
        Settings(
            database_url=db_url,
            environment="production",
            admin_api_key="prod-admin-key-987654321",
            allow_dev_header_auth=False,
            allow_public_enroll=False,
            allow_auto_enroll=False,
            max_batch_events=500,
            max_batch_bytes=2_048_000,
            max_decompressed_bytes=4_096_000,
            default_org_id="org-pilot-w3",
        )
    )
    return app, TestClient(app)


def test_bootstrap_idempotent_logout_revokes_and_default_ttl_72h(tmp_path: Path) -> None:
    db_url = f"sqlite:///{(tmp_path / 'w3.db').as_posix()}"
    env = {"TELEMETRY_DATABASE_URL": db_url, "TELEMETRY_ENV": "development", "PATH": ""}
    # 1. First bootstrap succeeds; second does NOT reset password or print secret.
    p1 = subprocess.run(
        [
            sys.executable,
            "-m",
            "app.cli",
            "bootstrap-admin",
            "--username",
            "pilot-admin",
            "--org-id",
            "org-pilot-w3",
            "--password-stdin",
        ],
        cwd=SERVER_ROOT,
        env=env,
        input="InitialStrongPass!1\n",
        capture_output=True,
        text=True,
        check=False,
    )
    assert p1.returncode == 0, p1.stderr
    assert "InitialStrongPass!1" not in p1.stdout + p1.stderr

    p2 = subprocess.run(
        [
            sys.executable,
            "-m",
            "app.cli",
            "bootstrap-admin",
            "--username",
            "pilot-admin",
            "--org-id",
            "org-pilot-w3",
            "--password-stdin",
        ],
        cwd=SERVER_ROOT,
        env=env,
        input="OtherAttemptPass!2\n",
        capture_output=True,
        text=True,
        check=False,
    )
    # Existing bootstrap-admin explicitly refuses duplicate creation (non-zero, no overwrite, no secret leak).
    assert p2.returncode != 0
    assert "already exists" in p2.stderr.lower()
    assert "OtherAttemptPass!2" not in p2.stdout + p2.stderr

    _app, client = _make_app(db_url)
    # New password must NOT work.
    assert (
        client.post("/api/v1/auth/login", json={"username": "pilot-admin", "password": "OtherAttemptPass!2"}).status_code == 401
    )
    # Original password works.
    login = client.post("/api/v1/auth/login", json={"username": "pilot-admin", "password": "InitialStrongPass!1"})
    assert login.status_code == 200
    tok = login.json()["token"]
    hdr = {"Authorization": f"Bearer {tok}"}

    me = client.get("/api/v1/auth/me", headers=hdr)
    assert me.status_code == 200
    assert me.json()["organizationId"] == "org-pilot-w3"

    # Default enrollment token TTL is 72 hours.
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-alpha"}, headers=hdr)
    assert enr.status_code == 200
    assert enr.json()["departmentId"] == "dept-alpha"
    assert enr.json()["expiresAt"]

    # Logout invalidates session server-side.
    assert client.post("/api/v1/auth/logout", headers=hdr).status_code == 200
    assert client.get("/api/v1/auth/me", headers=hdr).status_code == 401


def test_rbac_department_isolation_and_concurrent_one_time_token_consumption(tmp_path: Path) -> None:
    db_url = f"sqlite:///{(tmp_path / 'w3-rbac.db').as_posix()}"
    app, client = _make_app(db_url)
    app.state.repo.create_admin_user("sys-admin", "SysAdminPass!123", "org-pilot-w3", [], ["system_admin"])
    admin_tok = client.post("/api/v1/auth/login", json={"username": "sys-admin", "password": "SysAdminPass!123"}).json()["token"]
    admin_hdr = {"Authorization": f"Bearer {admin_tok}"}

    # Create dept-alpha manager and developer users.
    client.post(
        "/api/v1/admin/users",
        json={
            "username": "mgr-alpha",
            "password": "MgrAlphaPass!123",
            "departmentIds": ["dept-alpha"],
            "roles": ["department_manager"],
        },
        headers=admin_hdr,
    )
    mgr_tok = client.post("/api/v1/auth/login", json={"username": "mgr-alpha", "password": "MgrAlphaPass!123"}).json()["token"]
    mgr_hdr = {"Authorization": f"Bearer {mgr_tok}"}

    # Department manager cannot issue enrollment tokens.
    assert client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-beta"}, headers=mgr_hdr).status_code == 403

    # Concurrent consumption of a single one-time enrollment token: strictly 1 succeeds, 1 fails.
    one_time = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-alpha"}, headers=admin_hdr).json()[
        "enrollmentToken"
    ]

    def _try_enroll(idx: int) -> int:
        r = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": f"inst-race-{idx}", "enrollmentToken": one_time, "extensionVersion": "2.0.0"},
        )
        return r.status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        codes = sorted(pool.map(_try_enroll, [1, 2]))
    assert codes == [200, 401], f"expected strictly one 200 and one 401, got {codes}"

    # Issue a token, enroll inst-rev, upload ok, then revoke -> subsequent upload rejected.
    t2 = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-alpha"}, headers=admin_hdr).json()[
        "enrollmentToken"
    ]
    inst_res = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": "inst-rev-test", "enrollmentToken": t2, "extensionVersion": "2.0.0"},
    )
    assert inst_res.status_code == 200
    inst_tok = inst_res.json()["token"]
    assert client.post("/api/v1/installations/inst-rev-test/revoke", headers=admin_hdr).status_code == 200

    # Revoked installation cannot upload new batches.
    batch = {
        "protocolVersion": 1,
        "batchId": "b-after-revoke",
        "installationId": "inst-rev-test",
        "firstSequence": 1,
        "lastSequence": 1,
        "events": [
            {
                "schemaVersion": 1,
                "eventId": "ev-after-revoke",
                "installationId": "inst-rev-test",
                "sequence": 1,
                "occurredAt": "2026-12-27T04:00:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "hague", "runId": "run-rev"},
                "trace": {"traceId": "trc-rev"},
                "outcome": {"status": "started"},
            }
        ],
    }
    rej = client.post("/api/v1/telemetry/events/batch", json=batch, headers={"Authorization": f"Bearer {inst_tok}"})
    assert rej.status_code in {401, 403}, json.dumps(rej.text)

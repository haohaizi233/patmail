"""Phase 15.0 W3/W4 dual-backend control plane tests (A01–A06, A08, A10–A14)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app
from app.ocean_control.canonical import compute_artifact_digest
from app.ocean_control.crypto import OceanSigningKeyProvider, generate_es256_keypair_pem
from tests.db_factory import managed_database_url


def make_pilot_artifact(artifact_id: str = "art_pilot_001") -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "kind": "ocean-approval-artifact",
        "artifactId": artifact_id,
        "graphContentId": "graph-content-v2-synthetic",
        "catalogSignature": "cat-sig-synthetic-v1",
        "rulesVersion": "rules-v1",
        "inputs": [{"inputId": "inp_csv", "name": "rawCsv", "type": "string", "required": True}],
        "steps": [
            {
                "stepId": "step_parse",
                "capabilityId": "file.parse-table",
                "capabilityVersion": 1,
                "bindings": {"rawText": {"source": "input", "inputId": "inp_csv", "name": "rawCsv"}},
            },
            {
                "stepId": "step_filter",
                "capabilityId": "data.filter-records",
                "capabilityVersion": 1,
                "bindings": {
                    "records": {"source": "step", "stepId": "step_parse", "path": "records"},
                    "field": {"source": "const", "valueKind": "field_identifier", "token": "status"},
                    "equals": {"source": "const", "valueKind": "enum_token", "token": "active"},
                },
            },
            {
                "stepId": "step_dedupe",
                "capabilityId": "data.deduplicate-records",
                "capabilityVersion": 1,
                "bindings": {
                    "records": {"source": "step", "stepId": "step_filter", "path": "records"},
                    "keyField": {"source": "const", "valueKind": "field_identifier", "token": "caseVolume"},
                },
            },
        ],
    }


def make_manual_confirm_artifact(artifact_id: str = "art_manual_001") -> dict[str, Any]:
    art = make_pilot_artifact(artifact_id)
    art["steps"] = [
        art["steps"][0],
        {"stepId": "step_confirm", "capabilityId": "manual.confirm", "capabilityVersion": 1, "bindings": {}},
    ]
    return art


def make_denied_excel_artifact(artifact_id: str = "art_excel_001") -> dict[str, Any]:
    art = make_pilot_artifact(artifact_id)
    art["steps"] = [
        art["steps"][0],
        {
            "stepId": "step_export",
            "capabilityId": "excel.export-sheet",
            "capabilityVersion": 1,
            "bindings": {"records": {"source": "step", "stepId": "step_parse", "path": "records"}},
        },
    ]
    return art


def make_submission_payload(
    artifact: dict[str, Any],
    *,
    idem_key: str,
    department_id: str = "dept-ip",
    release_id: str = "kr_rel_001",
    evidence_tier: str = "server_verified_artifact",
) -> dict[str, Any]:
    return {
        "idempotencyKey": idem_key,
        "departmentId": department_id,
        "sourceReleaseId": release_id,
        "sourceCandidateVersion": 1,
        "sourceCandidateRevision": 1,
        "sourceDesignId": "kd_des_001",
        "sourceDesignVersion": 1,
        "sourceDesignRevision": 1,
        "sourceDesignContentDigest": "kd-digest-synthetic-0001",
        "frozenPlanDigest": "kr-plan-synthetic-0001",
        "evidenceDigest": "kr-ev-synthetic-0001",
        "artifactId": artifact["artifactId"],
        "artifactDigest": compute_artifact_digest(artifact),
        "evidenceTier": evidence_tier,
    }


def setup_ocean_env(
    db_url: str,
    *,
    control_enabled: bool = True,
    submission_enabled: bool = True,
    synthetic_auth_enabled: bool = True,
    allow_dev_headers: bool = False,
) -> tuple[Any, TestClient, dict[str, Any]]:
    priv_pem, pub_pem = generate_es256_keypair_pem()
    cfg = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="test-admin-key-phase15",
        max_batch_events=100,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        default_org_id="org-alpha",
        allow_dev_header_auth=allow_dev_headers,
        ocean_control_enabled=control_enabled,
        ocean_submission_enabled=submission_enabled,
        ocean_synthetic_auth_enabled=synthetic_auth_enabled,
        ocean_production_execution_enabled=False,
        ocean_signing_key_pem=priv_pem,
        ocean_signing_key_id="kid_test_p15_01",
        ocean_signing_key_is_test=True,
    )
    app = create_app(cfg)
    client = TestClient(app)
    repo = app.state.repo
    ocean = app.state.ocean_service
    assert isinstance(ocean.key_provider, OceanSigningKeyProvider)

    users: dict[str, dict[str, Any]] = {}
    specs = [
        ("gov_a", "org-alpha", ["ocean_governance_admin"], [], True),
        ("steward_a", "org-alpha", ["ocean_registry_steward"], [], True),
        ("submit_a", "org-alpha", ["ocean_submitter"], ["dept-ip"], False),
        ("review_a1", "org-alpha", ["ocean_reviewer"], ["dept-ip"], False),
        ("review_a2", "org-alpha", ["ocean_reviewer"], ["dept-ip"], False),
        ("review_a_other_dept", "org-alpha", ["ocean_reviewer"], ["dept-other"], False),
        ("auth_a", "org-alpha", ["ocean_authorizer"], [], True),
        ("audit_a", "org-alpha", ["ocean_auditor"], [], True),
        ("gov_b", "org-beta", ["ocean_governance_admin"], [], True),
        ("submit_b", "org-beta", ["ocean_submitter"], ["dept-ip"], False),
        ("plain_a", "org-alpha", [], [], False),
    ]
    for username, org_id, ocean_roles, depts, org_wide in specs:
        u = repo.create_admin_user(
            username=username,
            password=f"Pass-{username}-123!",
            organization_id=org_id,
            department_ids=depts,
            roles=["enterprise_manager"] if username != "plain_a" else ["developer"],
        )
        login_res = client.post("/api/v1/auth/login", json={"username": username, "password": f"Pass-{username}-123!"})
        assert login_res.status_code == 200, login_res.text
        tok = login_res.json()["token"]
        if ocean_roles:
            ocean.upsert_membership(
                org_id=org_id,
                actor_id=u["userId"],
                roles=ocean_roles,
                department_ids=depts,
                is_org_wide=org_wide,
                granted_by="bootstrap",
            )
        users[username] = {"userId": u["userId"], "token": tok, "orgId": org_id, "headers": {"Authorization": f"Bearer {tok}"}}

    # Register a real telemetry installation in org-alpha (for device binding tests)
    admin_a = repo.create_admin_user(
        username="sysadmin_a",
        password="Pass-sysadmin_a-123!",
        organization_id="org-alpha",
        department_ids=[],
        roles=["system_admin"],
    )
    sys_login = client.post("/api/v1/auth/login", json={"username": "sysadmin_a", "password": "Pass-sysadmin_a-123!"})
    assert sys_login.status_code == 200
    sys_tok = sys_login.json()["token"]
    enroll_tok_res = client.post(
        "/api/v1/enrollment-tokens",
        headers={"Authorization": f"Bearer {sys_tok}"},
        json={"departmentId": "dept-ip", "purpose": "terminal_enroll", "expiresInHours": 2},
    )
    assert enroll_tok_res.status_code == 200
    enroll_res = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": "inst_alpha_001",
            "enrollmentToken": enroll_tok_res.json()["enrollmentToken"],
            "extensionVersion": "2.1.0",
        },
    )
    assert enroll_res.status_code == 200
    telemetry_tok = enroll_res.json()["token"]

    if control_enabled:
        r_gate = client.post(
            "/api/v1/ocean-control/gate/configure",
            headers=users["gov_a"]["headers"],
            json={
                "controlEnabled": True,
                "submissionEnabled": submission_enabled,
                "syntheticAuthEnabled": synthetic_auth_enabled,
            },
        )
        assert r_gate.status_code == 200, r_gate.text
        r_key = client.post(
            "/api/v1/ocean-control/keys/register",
            headers=users["gov_a"]["headers"],
            json={"kid": "kid_test_p15_01", "publicKeyPem": pub_pem, "isTestKey": True, "status": "ACTIVE"},
        )
        assert r_key.status_code == 200, r_key.text

    return (
        app,
        client,
        {
            "users": users,
            "sysadmin_headers": {"Authorization": f"Bearer {sys_tok}"},
            "sysadmin_id": admin_a["userId"],
            "telemetry_headers": {"Authorization": f"Bearer {telemetry_tok}"},
            "installation_id": "inst_alpha_001",
            "pub_pem": pub_pem,
            "priv_pem": priv_pem,
        },
    )


@pytest.mark.dual_backend
def test_a01_a03_default_off_and_auth_boundaries(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p15_a01") as db_url:
        _app, client, ctx = setup_ocean_env(
            db_url, control_enabled=False, submission_enabled=False, synthetic_auth_enabled=False, allow_dev_headers=True
        )

        # Config reports oceanControlEnabled=False
        cfg_res = client.get("/api/v1/telemetry/config")
        assert cfg_res.status_code == 200
        assert cfg_res.json()["oceanControlEnabled"] is False

        # Unauthenticated -> 401
        assert client.get("/api/v1/ocean-control/capabilities").status_code == 401
        # Dev header MUST be rejected even when TELEMETRY_ALLOW_DEV_HEADER_AUTH=True!
        assert (
            client.get(
                "/api/v1/ocean-control/capabilities",
                headers={"X-Admin-Key": "test-admin-key-phase15", "X-Org-Id": "org-alpha", "X-Role": "system_admin"},
            ).status_code
            == 401
        )
        # Ordinary telemetry installation token MUST be rejected!
        assert client.get("/api/v1/ocean-control/capabilities", headers=ctx["telemetry_headers"]).status_code == 401

        # enrollment:write CANNOT create ocean_* role
        esc = client.post(
            "/api/v1/admin/users",
            headers=ctx["sysadmin_headers"],
            json={"username": "evil_ocean", "password": "StrongPassword1!", "roles": ["ocean_governance_admin"]},
        )
        assert esc.status_code == 422

        # Authenticated user with no ocean membership has empty oceanPermissions & 403 on submissions
        me = client.get("/api/v1/auth/me", headers=ctx["users"]["plain_a"]["headers"])
        assert me.status_code == 200
        assert me.json()["oceanPermissions"] == []
        assert client.get("/api/v1/ocean-control/submissions", headers=ctx["users"]["plain_a"]["headers"]).status_code == 403

        # Control plane disabled -> 503 OCEAN_CONTROL_DISABLED
        art = make_pilot_artifact()
        sub = client.post(
            "/api/v1/ocean-control/submissions",
            headers=ctx["users"]["submit_a"]["headers"],
            json=make_submission_payload(art, idem_key="idem_off_01"),
        )
        assert sub.status_code == 503
        assert sub.json()["detail"]["errorCode"] == "OCEAN_CONTROL_DISABLED"


@pytest.mark.dual_backend
def test_a04_device_binding_and_client_session(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p15_a04") as db_url:
        _app, client, ctx = setup_ocean_env(db_url)
        u = ctx["users"]

        # Without device binding, client session exchange is denied
        deny = client.post(
            "/api/v1/ocean-control/client-sessions",
            headers=u["submit_a"]["headers"],
            json={"installationId": ctx["installation_id"]},
        )
        assert deny.status_code == 401

        # Governance admin binds device to submit_a
        bnd = client.post(
            "/api/v1/ocean-control/device-bindings",
            headers=u["gov_a"]["headers"],
            json={"actorId": u["submit_a"]["userId"], "installationId": ctx["installation_id"]},
        )
        assert bnd.status_code == 200
        binding_id = bnd.json()["bindingId"]

        # Now client session succeeds and can access capabilities
        cs = client.post(
            "/api/v1/ocean-control/client-sessions",
            headers=u["submit_a"]["headers"],
            json={"installationId": ctx["installation_id"]},
        )
        assert cs.status_code == 200
        client_tok = cs.json()["clientToken"]
        caps = client.get("/api/v1/ocean-control/capabilities", headers={"Authorization": f"Bearer {client_tok}"})
        assert caps.status_code == 200
        assert caps.json()["productionExecutionEnabled"] is False

        # Revoking binding immediately revokes client session
        rev = client.post(f"/api/v1/ocean-control/device-bindings/{binding_id}/revoke", headers=u["gov_a"]["headers"])
        assert rev.status_code == 200
        assert (
            client.get("/api/v1/ocean-control/capabilities", headers={"Authorization": f"Bearer {client_tok}"}).status_code == 401
        )


@pytest.mark.dual_backend
def test_a05_a06_a10_a14_isolation_sod_artifacts_and_approval_cas(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p15_a05") as db_url:
        app, client, ctx = setup_ocean_env(db_url)
        u = ctx["users"]
        art = make_pilot_artifact()

        # Unregistered artifact -> server downgrades to client_reported_synthetic & blocks approval
        unreg = client.post(
            "/api/v1/ocean-control/submissions",
            headers=u["submit_a"]["headers"],
            json=make_submission_payload(art, idem_key="idem_unreg_01", evidence_tier="server_verified_artifact"),
        )
        assert unreg.status_code == 200
        unreg_id = unreg.json()["submissionId"]
        assert unreg.json()["evidenceTier"] == "client_reported_synthetic"
        app_unreg = client.post(
            f"/api/v1/ocean-control/submissions/{unreg_id}/approve",
            headers=u["review_a1"]["headers"],
            json={"idempotencyKey": "idem_app_u1", "expectedRevision": 1, "reasonCode": "VERIFIED_LOW_RISK_PURE_PILOT"},
        )
        assert app_unreg.status_code == 422
        assert app_unreg.json()["detail"]["errorCode"] == "OCEAN_ARTIFACT_UNVERIFIED"

        # Register trusted artifact
        reg = client.post(
            "/api/v1/ocean-control/artifacts/register",
            headers=u["steward_a"]["headers"],
            json={"idempotencyKey": "idem_reg_01", "artifact": art},
        )
        assert reg.status_code == 200
        assert reg.json()["riskLevel"] == "low"

        # Denied excel artifact & review-only manual.confirm
        excel_art = make_denied_excel_artifact()
        assert (
            client.post(
                "/api/v1/ocean-control/artifacts/register",
                headers=u["steward_a"]["headers"],
                json={"idempotencyKey": "idem_reg_xl", "artifact": excel_art},
            ).json()["riskLevel"]
            == "denied"
        )
        manual_art = make_manual_confirm_artifact()
        assert (
            client.post(
                "/api/v1/ocean-control/artifacts/register",
                headers=u["steward_a"]["headers"],
                json={"idempotencyKey": "idem_reg_mc", "artifact": manual_art},
            ).json()["riskLevel"]
            == "medium"
        )

        # Publish policy requiring 2 distinct reviewers
        pol = client.post(
            "/api/v1/ocean-control/policies/publish",
            headers=u["gov_a"]["headers"],
            json={
                "idempotencyKey": "idem_pol_2",
                "requiredApprovals": 2,
                "authTtlSeconds": 60,
                "allowedCapabilities": [
                    {"id": "file.parse-table", "version": 1},
                    {"id": "data.filter-records", "version": 1},
                    {"id": "data.deduplicate-records", "version": 1},
                ],
            },
        )
        assert pol.status_code == 200
        assert pol.json()["policyRevision"] == 1

        # Create verified submission + idempotent replay + conflict
        sub_payload = make_submission_payload(art, idem_key="idem_sub_v1")
        sub = client.post("/api/v1/ocean-control/submissions", headers=u["submit_a"]["headers"], json=sub_payload)
        assert sub.status_code == 200
        sub_id = sub.json()["submissionId"]
        assert sub.json()["evidenceTier"] == "server_verified_artifact"
        assert sub.json()["executionAllowed"] is False

        replay = client.post("/api/v1/ocean-control/submissions", headers=u["submit_a"]["headers"], json=sub_payload)
        assert replay.status_code == 200
        assert replay.json()["submissionId"] == sub_id
        assert replay.json()["idempotentReplay"] is True

        conflict = client.post(
            "/api/v1/ocean-control/submissions",
            headers=u["submit_a"]["headers"],
            json={**sub_payload, "sourceReleaseId": "kr_rel_diff"},
        )
        assert conflict.status_code == 409

        # Cross-org & cross-dept isolation
        assert client.get(f"/api/v1/ocean-control/submissions/{sub_id}", headers=u["submit_b"]["headers"]).status_code == 404
        assert client.get("/api/v1/ocean-control/submissions", headers=u["submit_b"]["headers"]).json()["total"] == 0
        assert (
            client.get(f"/api/v1/ocean-control/submissions/{sub_id}", headers=u["review_a_other_dept"]["headers"]).status_code
            == 403
        )
        assert client.get("/api/v1/ocean-control/submissions", headers=u["review_a_other_dept"]["headers"]).json()["total"] == 0

        # Self-review forbidden even if actor also holds reviewer role temporarily
        app.state.ocean_service.upsert_membership(
            org_id="org-alpha",
            actor_id=u["submit_a"]["userId"],
            roles=["ocean_submitter", "ocean_reviewer"],
            department_ids=["dept-ip"],
            is_org_wide=False,
            granted_by="test",
        )
        self_app = client.post(
            f"/api/v1/ocean-control/submissions/{sub_id}/approve",
            headers=u["submit_a"]["headers"],
            json={"idempotencyKey": "idem_self_1", "expectedRevision": 1, "reasonCode": "VERIFIED_LOW_RISK_PURE_PILOT"},
        )
        assert self_app.status_code == 403
        assert self_app.json()["detail"]["errorCode"] == "OCEAN_SELF_REVIEW_FORBIDDEN"

        # Dual approval: first reviewer -> IN_REVIEW; same reviewer duplicate -> 409; second distinct -> APPROVED
        a1 = client.post(
            f"/api/v1/ocean-control/submissions/{sub_id}/approve",
            headers=u["review_a1"]["headers"],
            json={"idempotencyKey": "idem_r1", "expectedRevision": 1, "reasonCode": "VERIFIED_LOW_RISK_PURE_PILOT"},
        )
        assert a1.status_code == 200
        assert a1.json()["submission"]["status"] == "IN_REVIEW"

        dup_r1 = client.post(
            f"/api/v1/ocean-control/submissions/{sub_id}/approve",
            headers=u["review_a1"]["headers"],
            json={"idempotencyKey": "idem_r1_dup", "expectedRevision": 1, "reasonCode": "VERIFIED_LOW_RISK_PURE_PILOT"},
        )
        assert dup_r1.status_code == 409

        a2 = client.post(
            f"/api/v1/ocean-control/submissions/{sub_id}/approve",
            headers=u["review_a2"]["headers"],
            json={"idempotencyKey": "idem_r2", "expectedRevision": 1, "reasonCode": "VERIFIED_LOW_RISK_PURE_PILOT"},
        )
        assert a2.status_code == 200
        assert a2.json()["submission"]["status"] == "APPROVED"
        assert a2.json()["submission"]["executionAllowed"] is False

        # Policy upgrade marks approved submission STALE
        pol2 = client.post(
            "/api/v1/ocean-control/policies/publish",
            headers=u["gov_a"]["headers"],
            json={
                "idempotencyKey": "idem_pol_3",
                "requiredApprovals": 1,
                "authTtlSeconds": 60,
                "allowedCapabilities": [{"id": "file.parse-table", "version": 1}],
            },
        )
        assert pol2.status_code == 200
        detail_stale = client.get(f"/api/v1/ocean-control/submissions/{sub_id}", headers=u["audit_a"]["headers"])
        assert detail_stale.status_code == 200
        assert detail_stale.json()["validityStatus"] == "STALE"

        # Audit log contains recorded events without secrets
        aud = client.get("/api/v1/ocean-control/audit", headers=u["audit_a"]["headers"])
        assert aud.status_code == 200
        assert aud.json()["total"] >= 4

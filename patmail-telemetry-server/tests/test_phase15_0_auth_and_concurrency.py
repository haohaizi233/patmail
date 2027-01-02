"""Phase 15.0 W5 ES256 signing, key lifecycle, atomic redemption, concurrency & security tests (A15–A23, A28)."""

from __future__ import annotations

import base64
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest

from app.core.config import Settings
from app.ocean_control.contracts import PRODUCTION_EXEC_PURPOSE, SYNTHETIC_AUTH_PURPOSE
from app.ocean_control.crypto import (
    OceanSigningKeyProvider,
    generate_es256_keypair_pem,
    load_private_key_pem,
    sign_es256_jws,
    verify_es256_jws,
)
from tests.db_factory import managed_database_url
from tests.test_phase15_0_control_plane import (
    make_pilot_artifact,
    make_submission_payload,
    setup_ocean_env,
)


def _issue_ready_grant(client: Any, ctx: dict[str, Any], *, idem_suffix: str = "1") -> tuple[str, str, str, str]:
    """Helper: register artifact, bind device, submit, approve, and issue a synthetic ES256 grant."""
    u = ctx["users"]
    art = make_pilot_artifact(f"art_auth_{idem_suffix}")

    r_reg = client.post(
        "/api/v1/ocean-control/artifacts/register",
        headers=u["steward_a"]["headers"],
        json={"idempotencyKey": f"idem_reg_{idem_suffix}", "artifact": art},
    )
    assert r_reg.status_code == 200, r_reg.text

    r_bnd = client.post(
        "/api/v1/ocean-control/device-bindings",
        headers=u["gov_a"]["headers"],
        json={"actorId": u["submit_a"]["userId"], "installationId": ctx["installation_id"]},
    )
    assert r_bnd.status_code == 200, r_bnd.text
    binding_id = r_bnd.json()["bindingId"]

    r_sub = client.post(
        "/api/v1/ocean-control/submissions",
        headers=u["submit_a"]["headers"],
        json=make_submission_payload(art, idem_key=f"idem_sub_{idem_suffix}"),
    )
    assert r_sub.status_code == 200, r_sub.text
    sub_id = r_sub.json()["submissionId"]

    r_app = client.post(
        f"/api/v1/ocean-control/submissions/{sub_id}/approve",
        headers=u["review_a1"]["headers"],
        json={"idempotencyKey": f"idem_app_{idem_suffix}", "expectedRevision": 1, "reasonCode": "VERIFIED_LOW_RISK_PURE_PILOT"},
    )
    assert r_app.status_code == 200, r_app.text
    assert r_app.json()["submission"]["status"] == "APPROVED"

    r_iss = client.post(
        f"/api/v1/ocean-control/submissions/{sub_id}/authorizations",
        headers=u["auth_a"]["headers"],
        json={
            "idempotencyKey": f"idem_iss_{idem_suffix}",
            "expectedRevision": 1,
            "subjectActorId": u["submit_a"]["userId"],
            "installationId": ctx["installation_id"],
            "purpose": SYNTHETIC_AUTH_PURPOSE,
            "ttlSeconds": 90,
        },
    )
    assert r_iss.status_code == 200, r_iss.text
    data = r_iss.json()
    assert data["tokenAvailable"] is True
    assert data["authorization"]["executionAllowed"] is False
    return sub_id, binding_id, data["authorization"]["grantId"], data["token"]


def _b64u_json(obj: dict[str, Any]) -> str:
    raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def test_a22_production_mode_fail_closed_config() -> None:
    # Production execution flag ALWAYS rejected even in test environment
    with pytest.raises(RuntimeError, match="OCEAN_PRODUCTION_EXECUTION_ENABLED"):
        Settings(
            database_url="sqlite:///:memory:",
            admin_api_key="a" * 24,
            max_batch_events=100,
            max_batch_bytes=1024,
            max_decompressed_bytes=2048,
            default_org_id="org-1",
            environment="test",
            ocean_production_execution_enabled=True,
        ).validate_startup()

    # Production environment rejects synthetic test key
    with pytest.raises(RuntimeError, match="synthetic test key"):
        Settings(
            database_url="sqlite:///:memory:",
            admin_api_key="a" * 24,
            max_batch_events=100,
            max_batch_bytes=1024,
            max_decompressed_bytes=2048,
            default_org_id="org-1",
            environment="production",
            ocean_signing_key_is_test=True,
        ).validate_startup()

    # Production environment rejects synthetic auth enabled
    with pytest.raises(RuntimeError, match="OCEAN_SYNTHETIC_AUTH_ENABLED"):
        Settings(
            database_url="sqlite:///:memory:",
            admin_api_key="a" * 24,
            max_batch_events=100,
            max_batch_bytes=1024,
            max_decompressed_bytes=2048,
            default_org_id="org-1",
            environment="production",
            ocean_synthetic_auth_enabled=True,
        ).validate_startup()

    # Key provider refuses test key in production mode
    priv_pem, _pub_pem = generate_es256_keypair_pem()
    provider = OceanSigningKeyProvider.from_config(
        environment="production",
        key_id="kid_bad",
        key_pem=priv_pem,
        key_file="",
        is_test_key=True,
    )
    with pytest.raises(Exception, match="synthetic_test_key_forbidden_in_production"):
        provider.get_active_key()


def test_a17_jws_tampering_and_algorithm_confusion() -> None:
    priv_pem, pub_pem = generate_es256_keypair_pem()
    priv = load_private_key_pem(priv_pem)
    payload = {"grantId": "eau_test_01", "purpose": SYNTHETIC_AUTH_PURPOSE, "executionAllowed": False}
    token = sign_es256_jws("kid_1", priv, payload)
    pub_map = {"kid_1": (pub_pem, "ACTIVE")}

    # Positive control
    hdr, verified = verify_es256_jws(token, pub_map)
    assert hdr["alg"] == "ES256"
    assert verified["grantId"] == "eau_test_01"

    h_b64, p_b64, s_b64 = token.split(".")
    # Tampered payload with original signature
    tampered_p = _b64u_json({**payload, "grantId": "eau_evil_99"})
    with pytest.raises(Exception, match="jws_signature_invalid"):
        verify_es256_jws(f"{h_b64}.{tampered_p}.{s_b64}", pub_map)

    # alg=none confusion
    none_h = _b64u_json({"alg": "none", "kid": "kid_1", "typ": "patmail-ocean-auth+jws"})
    with pytest.raises(Exception, match="jws_alg_or_typ_invalid"):
        verify_es256_jws(f"{none_h}.{p_b64}.{s_b64}", pub_map)

    # Extra header key (jku injection)
    jku_h = _b64u_json({"alg": "ES256", "kid": "kid_1", "typ": "patmail-ocean-auth+jws", "jku": "https://evil.example/jwks"})
    with pytest.raises(Exception, match="jws_header_keys_invalid"):
        verify_es256_jws(f"{jku_h}.{p_b64}.{s_b64}", pub_map)

    # Unknown kid
    with pytest.raises(Exception, match="jws_unknown_kid"):
        verify_es256_jws(token, {"other_kid": (pub_pem, "ACTIVE")})

    # Revoked key
    with pytest.raises(Exception, match="signing_key_revoked"):
        verify_es256_jws(token, {"kid_1": (pub_pem, "REVOKED")})


@pytest.mark.dual_backend
def test_a16_a19_a20_positive_redemption_idempotency_and_20_way_concurrency(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p15_conc") as db_url:
        app, client, ctx = setup_ocean_env(db_url)
        u = ctx["users"]
        _sub_id, _bnd_id, grant_id, jws = _issue_ready_grant(client, ctx, idem_suffix="conc")

        # Production execution purpose MUST ALWAYS be rejected
        prod_try = client.post(
            "/api/v1/ocean-control/authorizations/redeem",
            headers=u["submit_a"]["headers"],
            json={
                "operationId": "op_prod_deny",
                "token": jws,
                "purpose": PRODUCTION_EXEC_PURPOSE,
                "installationId": ctx["installation_id"],
            },
        )
        assert prod_try.status_code == 403
        assert prod_try.json()["detail"]["errorCode"] == "OCEAN_PRODUCTION_EXECUTION_FORBIDDEN"

        # Idempotent replay of issue MUST NOT return raw JWS token!
        reissue = client.post(
            f"/api/v1/ocean-control/submissions/{_sub_id}/authorizations",
            headers=u["auth_a"]["headers"],
            json={
                "idempotencyKey": "idem_iss_conc",
                "expectedRevision": 1,
                "subjectActorId": u["submit_a"]["userId"],
                "installationId": ctx["installation_id"],
                "purpose": SYNTHETIC_AUTH_PURPOSE,
                "ttlSeconds": 90,
            },
        )
        assert reissue.status_code == 200
        assert reissue.json()["idempotentReplay"] is True
        assert reissue.json()["tokenAvailable"] is False
        assert "token" not in reissue.json()

        # 20-way concurrent redemption of the EXACT SAME grant with distinct operationIds
        def _attempt(idx: int) -> tuple[int, dict[str, Any]]:
            r = client.post(
                "/api/v1/ocean-control/authorizations/redeem",
                headers=u["submit_a"]["headers"],
                json={
                    "operationId": f"op_race_{idx:02d}",
                    "token": jws,
                    "purpose": SYNTHETIC_AUTH_PURPOSE,
                    "installationId": ctx["installation_id"],
                },
            )
            return r.status_code, r.json()

        with ThreadPoolExecutor(max_workers=20) as pool:
            results = list(pool.map(_attempt, range(20)))

        ok_results = [body for code, body in results if code == 200]
        replay_results = [body for code, body in results if code == 409]
        assert len(ok_results) == 1, f"Expected exactly 1 winner, got {len(ok_results)}: {[c for c, _ in results]}"
        assert len(replay_results) == 19
        winner = ok_results[0]
        assert winner["receiptKind"] == "synthetic_authorization_validation"
        assert winner["executionOccurred"] is False
        assert winner["executorInvocations"] == 0

        # Idempotent retry with winner's exact operationId returns read-only replay
        retry = client.post(
            "/api/v1/ocean-control/authorizations/redeem",
            headers=u["submit_a"]["headers"],
            json={
                "operationId": winner["operationId"],
                "token": jws,
                "purpose": SYNTHETIC_AUTH_PURPOSE,
                "installationId": ctx["installation_id"],
            },
        )
        assert retry.status_code == 200
        assert retry.json()["receiptId"] == winner["receiptId"]
        assert retry.json()["idempotentReplay"] is True

        # Same operationId with different installationId -> 409 conflict
        conflict = client.post(
            "/api/v1/ocean-control/authorizations/redeem",
            headers=u["submit_a"]["headers"],
            json={
                "operationId": winner["operationId"],
                "token": jws,
                "purpose": SYNTHETIC_AUTH_PURPOSE,
                "installationId": "inst_other_999",
            },
        )
        assert conflict.status_code in {403, 409}

        # Verify raw JWS string is NEVER stored in DB tables or audit log
        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            for tbl in (
                "ocean_authorizations",
                "ocean_authorization_receipts",
                "ocean_control_operations",
                "ocean_control_audit",
            ):
                cur.execute(app.state.db.adapt_sql(f"SELECT * FROM {tbl} WHERE organization_id = ?"), ("org-alpha",))
                rows = cur.fetchall()
                blob = json.dumps([dict(r) for r in rows], default=str)
                assert jws not in blob, f"Raw JWS leaked into {tbl}!"
                if tbl == "ocean_authorization_receipts":
                    assert len(rows) == 1, f"Expected exactly 1 receipt row for {grant_id}"


@pytest.mark.dual_backend
def test_a18_a21_a28_kill_switch_revocation_and_sentinel_leak_check(tmp_path: Path) -> None:
    with managed_database_url(tmp_path, "p15_kill") as db_url:
        app, client, ctx = setup_ocean_env(db_url)
        u = ctx["users"]
        _sub_id, _bnd_id, grant_id, jws = _issue_ready_grant(client, ctx, idem_suffix="kill")

        # Emergency kill switch bumps gateEpoch -> valid signature MUST fail-closed!
        ks = client.post(
            "/api/v1/ocean-control/gate/disable",
            headers=u["gov_a"]["headers"],
            json={"idempotencyKey": "idem_kill_1", "reason": "emergency_drill"},
        )
        assert ks.status_code == 200
        assert ks.json()["gateEpoch"] == 2

        blocked = client.post(
            "/api/v1/ocean-control/authorizations/redeem",
            headers=u["submit_a"]["headers"],
            json={
                "operationId": "op_after_kill",
                "token": jws,
                "purpose": SYNTHETIC_AUTH_PURPOSE,
                "installationId": ctx["installation_id"],
            },
        )
        assert blocked.status_code == 503

        # Re-enabling gate does NOT resurrect prior gateEpoch grant!
        client.post(
            "/api/v1/ocean-control/gate/configure",
            headers=u["gov_a"]["headers"],
            json={"controlEnabled": True, "submissionEnabled": True, "syntheticAuthEnabled": True},
        )
        stale_grant = client.post(
            "/api/v1/ocean-control/authorizations/redeem",
            headers=u["submit_a"]["headers"],
            json={
                "operationId": "op_after_reenable",
                "token": jws,
                "purpose": SYNTHETIC_AUTH_PURPOSE,
                "installationId": ctx["installation_id"],
            },
        )
        assert stale_grant.status_code == 409
        assert stale_grant.json()["detail"]["errorCode"] == "OCEAN_POLICY_STALE"

        # Revoking grant explicitly marks state REVOKED
        rev = client.post(f"/api/v1/ocean-control/authorizations/{grant_id}/revoke", headers=u["auth_a"]["headers"])
        assert rev.status_code == 200
        assert rev.json()["state"] == "REVOKED"

        # Sensitive sentinel in approval note rejected; intentional contamination negative control catches sentinel
        sentinel = "secret_email@example.com"
        bad_note = client.post(
            f"/api/v1/ocean-control/submissions/{_sub_id}/approve",
            headers=u["review_a2"]["headers"],
            json={
                "idempotencyKey": "idem_sent_1",
                "expectedRevision": 1,
                "reasonCode": "OTHER_DOCUMENTED",
                "note": f"contact {sentinel}",
            },
        )
        assert bad_note.status_code == 422

        with app.state.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(app.state.db.adapt_sql("SELECT * FROM ocean_control_audit WHERE organization_id = ?"), ("org-alpha",))
            audit_blob = json.dumps([dict(r) for r in cur.fetchall()], default=str)
            assert sentinel not in audit_blob
            # Intentional contamination negative control
            contaminated = audit_blob + f" {sentinel}"
            assert sentinel in contaminated


@pytest.mark.postgres_only
def test_a29_pg_backup_restore_no_resurrection(tmp_path: Path) -> None:
    """A29: PostgreSQL pg_dump + restore preserves terminal REDEEMED/REVOKED grant states with zero resurrection."""
    import os
    import shutil
    import subprocess
    import uuid
    from dataclasses import replace
    from urllib.parse import urlparse, urlunparse

    import psycopg2  # type: ignore[import-untyped]
    from fastapi.testclient import TestClient

    from app.main import create_app

    base_url = (
        os.environ.get("TELEMETRY_DATABASE_URL", "")
        or os.environ.get("TEST_POSTGRES_URL", "")
        or os.environ.get("PATMAIL_P15_DATABASE_URL", "")
    )
    if not base_url.startswith(("postgresql://", "postgres://")):
        pytest.skip("PostgreSQL URL not configured for A29 backup/restore drill")

    pg_bin = Path(r"D:\APP\postgresql\bin")
    pg_dump = str(pg_bin / "pg_dump.exe") if (pg_bin / "pg_dump.exe").is_file() else shutil.which("pg_dump")
    psql = str(pg_bin / "psql.exe") if (pg_bin / "psql.exe").is_file() else shutil.which("psql")
    assert pg_dump and psql, "pg_dump and psql binaries are required for A29"

    parsed = urlparse(base_url)
    pg_env = {**os.environ}
    if parsed.password:
        pg_env["PGPASSWORD"] = parsed.password
    host = parsed.hostname or "127.0.0.1"
    port = str(parsed.port or 5432)
    user = parsed.username or "postgres"

    suffix = uuid.uuid4().hex[:8]
    src_db = f"p15_a29_src_{suffix}"
    dst_db = f"p15_a29_dst_{suffix}"
    src_url = urlunparse(parsed._replace(path=f"/{src_db}", query=""))
    dst_url = urlunparse(parsed._replace(path=f"/{dst_db}", query=""))

    admin_conn = psycopg2.connect(base_url)
    admin_conn.autocommit = True
    try:
        with admin_conn.cursor() as acur:
            acur.execute(f'CREATE DATABASE "{src_db}"')
            acur.execute(f'CREATE DATABASE "{dst_db}"')

        _app1, client1, ctx1 = setup_ocean_env(src_url)
        u1 = ctx1["users"]
        _sub1, _bnd1, grant_redeemed, jws_redeemed = _issue_ready_grant(client1, ctx1, idem_suffix="a29r")
        _sub2, _bnd2, grant_revoked, jws_revoked = _issue_ready_grant(client1, ctx1, idem_suffix="a29v")

        # Redeem grant 1
        r_red = client1.post(
            "/api/v1/ocean-control/authorizations/redeem",
            headers=u1["submit_a"]["headers"],
            json={
                "operationId": "op_a29_redeem",
                "token": jws_redeemed,
                "purpose": SYNTHETIC_AUTH_PURPOSE,
                "installationId": ctx1["installation_id"],
            },
        )
        assert r_red.status_code == 200, r_red.text

        # Revoke grant 2
        r_rev = client1.post(
            f"/api/v1/ocean-control/authorizations/{grant_revoked}/revoke",
            headers=u1["auth_a"]["headers"],
        )
        assert r_rev.status_code == 200, r_rev.text

        _app1.state.db.close_pool()

        dump_file = tmp_path / "p15_a29_backup.sql"
        dump_res = subprocess.run(
            [pg_dump, "-h", host, "-p", port, "-U", user, "-d", src_db, "--clean", "--if-exists", "-f", str(dump_file)],
            env=pg_env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert dump_res.returncode == 0, dump_res.stderr

        restore_res = subprocess.run(
            [psql, "-h", host, "-p", port, "-U", user, "-d", dst_db, "-v", "ON_ERROR_STOP=1", "-f", str(dump_file)],
            env=pg_env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert restore_res.returncode == 0, restore_res.stderr

        # Point a fresh app instance at restored DB using the exact same settings & signing keypair
        app2 = create_app(replace(_app1.state.settings, database_url=dst_url))
        client2 = TestClient(app2)
        try:
            with app2.state.db.transaction() as conn:
                cur = conn.cursor()
                cur.execute(
                    app2.state.db.adapt_sql("SELECT grant_id, state FROM ocean_authorizations WHERE grant_id IN (?, ?)"),
                    (grant_redeemed, grant_revoked),
                )
                states = {row["grant_id"]: row["state"] for row in cur.fetchall()}
                assert states[grant_redeemed] == "REDEEMED"
                assert states[grant_revoked] == "REVOKED"

                cur.execute(
                    app2.state.db.adapt_sql("SELECT COUNT(*) AS cnt FROM ocean_authorization_receipts WHERE grant_id = ?"),
                    (grant_redeemed,),
                )
                assert int(cur.fetchone()["cnt"]) == 1

                # Verify no raw JWS token leaked in dump file
                dump_text = dump_file.read_text(encoding="utf-8")
                assert jws_redeemed not in dump_text
                assert jws_revoked not in dump_text

            # Attempting to redeem either grant against restored DB MUST fail closed
            r_retry_red = client2.post(
                "/api/v1/ocean-control/authorizations/redeem",
                headers=u1["submit_a"]["headers"],
                json={
                    "operationId": "op_a29_replay_after_restore",
                    "token": jws_redeemed,
                    "purpose": SYNTHETIC_AUTH_PURPOSE,
                    "installationId": ctx1["installation_id"],
                },
            )
            assert r_retry_red.status_code in {403, 409}, r_retry_red.text

            r_retry_rev = client2.post(
                "/api/v1/ocean-control/authorizations/redeem",
                headers=u1["submit_a"]["headers"],
                json={
                    "operationId": "op_a29_revoked_after_restore",
                    "token": jws_revoked,
                    "purpose": SYNTHETIC_AUTH_PURPOSE,
                    "installationId": ctx1["installation_id"],
                },
            )
            assert r_retry_rev.status_code in {403, 409}, r_retry_rev.text
        finally:
            app2.state.db.close_pool()
    finally:
        with admin_conn.cursor() as acur:
            for db_name in (src_db, dst_db):
                acur.execute(
                    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = %s AND pid <> pg_backend_pid()",
                    (db_name,),
                )
                acur.execute(f'DROP DATABASE IF EXISTS "{db_name}"')
        admin_conn.close()

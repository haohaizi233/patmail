"""Non-coverage scale benchmark for Phase 15.0 Ocean control plane.

Seeds 10,000 submissions, 50,000 approval decisions, and 20,000 authorization receipts
across 5 organizations in an isolated temp SQLite database (or PostgreSQL via
PATMAIL_P15_BENCH_DATABASE_URL). Runs 5 warmups + n = 30 timed samples, verifies
20-way single-grant concurrency race (winners=1, replays=19), 20-way independent-grant
throughput, captures EXPLAIN QUERY PLAN, and writes sanitized JSON samples to
docs/knowledge-ocean/acceptance/phase15-0-perf-samples.json.
"""

from __future__ import annotations

import json
import math
import os
import statistics
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
SERVER_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(SERVER_ROOT))

from fastapi.testclient import TestClient  # noqa: E402

from app.core.config import Settings  # noqa: E402
from app.main import create_app  # noqa: E402
from app.ocean_control.canonical import compute_artifact_digest  # noqa: E402
from app.ocean_control.contracts import SYNTHETIC_AUTH_PURPOSE  # noqa: E402
from app.ocean_control.crypto import generate_es256_keypair_pem, sha256_hex  # noqa: E402


def _percentile(samples: list[float], p: float) -> float:
    if not samples:
        return 0.0
    ordered = sorted(samples)
    idx = min(len(ordered) - 1, max(0, math.ceil((p / 100.0) * len(ordered)) - 1))
    return round(ordered[idx], 3)


def _summary(samples: list[float]) -> dict[str, Any]:
    return {
        "n": len(samples),
        "minMs": round(min(samples), 3) if samples else 0.0,
        "p50Ms": _percentile(samples, 50),
        "p95Ms": _percentile(samples, 95),
        "maxMs": round(max(samples), 3) if samples else 0.0,
        "meanMs": round(statistics.fmean(samples), 3) if samples else 0.0,
    }


def _make_artifact(artifact_id: str) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "kind": "ocean-approval-artifact",
        "artifactId": artifact_id,
        "graphContentId": "graph-content-v2-bench",
        "catalogSignature": "cat-sig-bench-v1",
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
        ],
    }


def _seed_scale_data(app: Any, *, orgs: list[str], target_org: str) -> dict[str, int]:
    db = app.state.db
    now = datetime.now(UTC)
    now_iso = now.isoformat().replace("+00:00", "Z")
    now_ms = int(now.timestamp() * 1000)
    exp_iso = (now + timedelta(seconds=90)).isoformat().replace("+00:00", "Z")
    exp_ms = now_ms + 90_000

    submissions_total = 10_000
    decisions_per_sub = 5  # 50,000 decisions
    receipts_total = 20_000

    sub_rows: list[tuple[Any, ...]] = []
    dec_rows: list[tuple[Any, ...]] = []
    auth_rows: list[tuple[Any, ...]] = []
    rec_rows: list[tuple[Any, ...]] = []

    statuses = ["SUBMITTED", "IN_REVIEW", "APPROVED", "REJECTED", "WITHDRAWN"]
    depts = ["dept-ip", "dept-legal", "dept-ops", "dept-rd"]

    for i in range(submissions_total):
        org_id = orgs[i % len(orgs)]
        sub_id = f"ers_bench_{i:06d}"
        dept = depts[i % len(depts)]
        status = statuses[i % len(statuses)]
        ts = (now - timedelta(seconds=(submissions_total - i))).isoformat().replace("+00:00", "Z")
        sub_rows.append(
            (
                org_id,
                sub_id,
                dept,
                "usr_bench_submit",
                f"kr_rel_{i:05d}",
                1,
                1,
                f"kd_des_{i:05d}",
                1,
                1,
                f"kd-dig-{i:06d}",
                f"kr-plan-{i:06d}",
                f"kr-ev-{i:06d}",
                f"art_bench_{i % 200:04d}",
                1,
                f"art-dig-{i % 200:04d}",
                "server_verified_artifact",
                1,
                "ec-policy:bench",
                "low",
                1,
                "[]",
                status,
                "valid",
                1,
                ts,
                ts,
            )
        )
        for d in range(decisions_per_sub):
            dec_rows.append(
                (
                    org_id,
                    f"eap_bench_{i:06d}_{d}",
                    sub_id,
                    1,
                    f"art-dig-{i % 200:04d}",
                    1,
                    f"usr_bench_rev_{d}",
                    "approve" if d % 2 == 0 else "reject",
                    "VERIFIED_LOW_RISK_PURE_PILOT",
                    "",
                    sha256_hex(f"{sub_id}:{d}"),
                    ts,
                )
            )

    for r in range(receipts_total):
        org_id = orgs[r % len(orgs)]
        grant_id = f"eau_bench_{r:06d}"
        sub_id = f"ers_bench_{r % submissions_total:06d}"
        auth_rows.append(
            (
                org_id,
                grant_id,
                sub_id,
                1,
                f"aps-{r:06d}",
                "usr_bench_submit",
                "inst_bench_0001",
                "bnd_bench_0001",
                1,
                sha256_hex(f"sess-{r}"),
                f"kr_rel_{r % submissions_total:05d}",
                1,
                1,
                f"art-dig-{r % 200:04d}",
                f"kr-plan-{r % submissions_total:06d}",
                f"kr-ev-{r % submissions_total:06d}",
                1,
                "ec-policy:bench",
                1,
                "kid_bench_01",
                1,
                SYNTHETIC_AUTH_PURPOSE,
                '["file.parse-table","data.filter-records"]',
                1,
                "low",
                f"nonce_{r:06d}",
                sha256_hex(f"pay-{r}"),
                sha256_hex(f"jws-{r}"),
                "REDEEMED",
                "usr_bench_auth",
                now_iso,
                exp_iso,
                now_ms,
                exp_ms,
                None,
                None,
            )
        )
        rec_rows.append(
            (
                org_id,
                f"ear_bench_{r:06d}",
                grant_id,
                f"op_bench_{r:06d}",
                sha256_hex(f"req-{r}"),
                "usr_bench_submit",
                "inst_bench_0001",
                sub_id,
                1,
                f"art-dig-{r % 200:04d}",
                SYNTHETIC_AUTH_PURPOSE,
                "synthetic_authorization_validation",
                0,
                0,
                sha256_hex(f"rec-{r}"),
                now_iso,
                now_ms,
            )
        )

    sub_sql = db.adapt_sql(
        """
        INSERT INTO ocean_submissions (
            organization_id, submission_id, department_id, submitter_actor_id,
            source_release_id, source_candidate_version, source_candidate_revision,
            source_design_id, source_design_version, source_design_revision,
            source_design_content_digest, frozen_plan_digest, evidence_digest,
            artifact_id, artifact_revision, artifact_digest, evidence_tier,
            policy_revision, policy_digest, risk_level, required_approvals,
            blocking_codes_json, status, validity_status, current_revision,
            created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """
    )
    dec_sql = db.adapt_sql(
        """
        INSERT INTO ocean_approval_decisions (
            organization_id, approval_id, submission_id, submission_revision,
            artifact_digest, policy_revision, reviewer_actor_id, decision,
            reason_code, note, decision_digest, decided_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        """
    )
    auth_sql = db.adapt_sql(
        """
        INSERT INTO ocean_authorizations (
            organization_id, grant_id, submission_id, submission_revision,
            approval_set_digest, subject_actor_id, installation_id, verified_binding_id,
            verified_binding_revision, session_binding_hash, source_release_id,
            source_candidate_version, source_candidate_revision, artifact_digest,
            plan_digest, evidence_digest, policy_revision, policy_digest, gate_epoch,
            kid, key_revision, purpose, allowed_capabilities_json, max_redemptions,
            risk_level, nonce, payload_sha256, jws_sha256, state, issued_by,
            issued_at, expires_at, issued_at_ms, expires_at_ms, revoked_at, revoked_by
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """
    )
    rec_sql = db.adapt_sql(
        """
        INSERT INTO ocean_authorization_receipts (
            organization_id, receipt_id, grant_id, operation_id, request_digest,
            subject_actor_id, installation_id, submission_id, submission_revision,
            artifact_digest, purpose, receipt_kind, execution_occurred,
            executor_invocations, receipt_digest, redeemed_at, redeemed_at_ms
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """
    )

    with db.transaction() as conn:
        cur = conn.cursor()
        cur.executemany(sub_sql, sub_rows)
        cur.executemany(dec_sql, dec_rows)
        cur.executemany(auth_sql, auth_rows)
        cur.executemany(rec_sql, rec_rows)

    return {
        "organizations": len(orgs),
        "submissions": submissions_total,
        "decisions": len(dec_rows),
        "authorizationsSeeded": len(auth_rows),
        "receipts": len(rec_rows),
        "targetOrg": 1 if target_org in orgs else 0,
    }


def _explain_list_query(app: Any, org_id: str) -> list[str]:
    db = app.state.db
    prefix = "EXPLAIN" if db.is_postgres else "EXPLAIN QUERY PLAN"
    sql = db.adapt_sql(
        f"{prefix} SELECT submission_id, status, updated_at FROM ocean_submissions "
        "WHERE organization_id = ? AND status = ? ORDER BY updated_at DESC, submission_id DESC LIMIT 20"
    )
    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(sql, (org_id, "SUBMITTED"))
        return [str(dict(r)) for r in cur.fetchall()]


def main() -> None:
    priv_pem, _pub_pem = generate_es256_keypair_pem()
    orgs = ["org-bench-1", "org-bench-2", "org-bench-3", "org-bench-4", "org-bench-5"]
    target_org = orgs[0]

    with tempfile.TemporaryDirectory(prefix="patmail_p15_bench_") as tmp_dir:
        db_url = os.environ.get("PATMAIL_P15_BENCH_DATABASE_URL", "") or f"sqlite:///{Path(tmp_dir) / 'bench.db'}"
        cfg = Settings(
            database_url=db_url,
            environment="test",
            admin_api_key="bench-admin-key-phase15",
            max_batch_events=100,
            max_batch_bytes=2 * 1024 * 1024,
            max_decompressed_bytes=4 * 1024 * 1024,
            default_org_id=target_org,
            ocean_control_enabled=True,
            ocean_submission_enabled=True,
            ocean_synthetic_auth_enabled=True,
            ocean_production_execution_enabled=False,
            ocean_signing_key_pem=priv_pem,
            ocean_signing_key_id="kid_bench_01",
            ocean_signing_key_is_test=True,
        )
        app = create_app(cfg)
        client = TestClient(app)
        repo = app.state.repo
        ocean = app.state.ocean_service

        # Create real users & device binding for target_org
        users: dict[str, dict[str, Any]] = {}
        for name, roles, depts, org_wide in [
            ("gov", ["ocean_governance_admin"], [], True),
            ("steward", ["ocean_registry_steward"], [], True),
            ("submit", ["ocean_submitter"], ["dept-ip"], False),
            ("review", ["ocean_reviewer"], ["dept-ip"], False),
            ("auth", ["ocean_authorizer"], [], True),
            ("audit", ["ocean_auditor"], [], True),
        ]:
            u = repo.create_admin_user(
                username=f"bench_{name}",
                password=f"Bench-{name}-123!",
                organization_id=target_org,
                department_ids=depts,
                roles=["enterprise_manager"],
            )
            tok = client.post(
                "/api/v1/auth/login",
                json={"username": f"bench_{name}", "password": f"Bench-{name}-123!"},
            ).json()["token"]
            ocean.upsert_membership(
                org_id=target_org,
                actor_id=u["userId"],
                roles=roles,
                department_ids=depts,
                is_org_wide=org_wide,
                granted_by="bench-bootstrap",
            )
            users[name] = {"userId": u["userId"], "headers": {"Authorization": f"Bearer {tok}"}}

        # Register active installation via real enrollment API & configure org gate + signing key
        inst_id = "inst_bench_live_01"
        sys_u = repo.create_admin_user(
            username="bench_sysadmin",
            password="Bench-sysadmin-123!",
            organization_id=target_org,
            department_ids=[],
            roles=["system_admin"],
        )
        assert sys_u["userId"]
        sys_tok = client.post(
            "/api/v1/auth/login",
            json={"username": "bench_sysadmin", "password": "Bench-sysadmin-123!"},
        ).json()["token"]
        enroll_tok = client.post(
            "/api/v1/enrollment-tokens",
            headers={"Authorization": f"Bearer {sys_tok}"},
            json={"departmentId": "dept-ip", "purpose": "terminal_enroll", "expiresInHours": 2},
        ).json()["enrollmentToken"]
        enroll_res = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": inst_id, "enrollmentToken": enroll_tok, "extensionVersion": "2.1.0"},
        )
        assert enroll_res.status_code == 200, enroll_res.text

        r_gate = client.post(
            "/api/v1/ocean-control/gate/configure",
            headers=users["gov"]["headers"],
            json={"controlEnabled": True, "submissionEnabled": True, "syntheticAuthEnabled": True},
        )
        assert r_gate.status_code == 200, r_gate.text
        r_key = client.post(
            "/api/v1/ocean-control/keys/register",
            headers=users["gov"]["headers"],
            json={"kid": "kid_bench_01", "publicKeyPem": _pub_pem, "isTestKey": True},
        )
        assert r_key.status_code == 200, r_key.text

        bnd_res = client.post(
            "/api/v1/ocean-control/device-bindings",
            headers=users["gov"]["headers"],
            json={"actorId": users["submit"]["userId"], "installationId": inst_id},
        )
        assert bnd_res.status_code == 200, bnd_res.text

        # Seed 10,000 submissions / 50,000 decisions / 20,000 receipts
        t_seed_0 = time.perf_counter()
        counts = _seed_scale_data(app, orgs=orgs, target_org=target_org)
        seed_ms = round((time.perf_counter() - t_seed_0) * 1000.0, 2)

        # Register artifact & create approved submission for live issue/redeem samples
        art = _make_artifact("art_bench_live")
        assert (
            client.post(
                "/api/v1/ocean-control/artifacts/register",
                headers=users["steward"]["headers"],
                json={"idempotencyKey": "k_reg_live", "artifact": art},
            ).status_code
            == 200
        )
        art_digest = compute_artifact_digest(art)
        sub_res = client.post(
            "/api/v1/ocean-control/submissions",
            headers=users["submit"]["headers"],
            json={
                "idempotencyKey": "k_sub_live",
                "departmentId": "dept-ip",
                "sourceReleaseId": "kr_rel_live",
                "sourceCandidateVersion": 1,
                "sourceCandidateRevision": 1,
                "sourceDesignId": "kd_des_live",
                "sourceDesignVersion": 1,
                "sourceDesignRevision": 1,
                "sourceDesignContentDigest": "kd-dig-live",
                "frozenPlanDigest": "kr-plan-live",
                "evidenceDigest": "kr-ev-live",
                "artifactId": art["artifactId"],
                "artifactDigest": art_digest,
                "evidenceTier": "server_verified_artifact",
            },
        )
        assert sub_res.status_code == 200, sub_res.text
        live_sub_id = sub_res.json()["submissionId"]
        assert (
            client.post(
                f"/api/v1/ocean-control/submissions/{live_sub_id}/approve",
                headers=users["review"]["headers"],
                json={
                    "idempotencyKey": "k_app_live",
                    "expectedRevision": 1,
                    "reasonCode": "VERIFIED_LOW_RISK_PURE_PILOT",
                },
            ).status_code
            == 200
        )

        # 5 warmups
        for _ in range(5):
            client.get("/api/v1/ocean-control/submissions?limit=20", headers=users["audit"]["headers"])
            client.get("/api/v1/ocean-control/submissions?limit=100", headers=users["audit"]["headers"])

        # n = 30 timed samples for list page20 & page100
        list20_ms: list[float] = []
        list100_ms: list[float] = []
        for _ in range(30):
            t0 = time.perf_counter()
            r20 = client.get("/api/v1/ocean-control/submissions?limit=20", headers=users["audit"]["headers"])
            list20_ms.append((time.perf_counter() - t0) * 1000.0)
            assert r20.status_code == 200

            t0 = time.perf_counter()
            r100 = client.get("/api/v1/ocean-control/submissions?limit=100", headers=users["audit"]["headers"])
            list100_ms.append((time.perf_counter() - t0) * 1000.0)
            assert r100.status_code == 200

        # n = 30 timed samples for issue + redeem
        issue_redeem_ms: list[float] = []
        for i in range(30):
            t0 = time.perf_counter()
            r_iss = client.post(
                f"/api/v1/ocean-control/submissions/{live_sub_id}/authorizations",
                headers=users["auth"]["headers"],
                json={
                    "idempotencyKey": f"k_iss_b_{i}",
                    "expectedRevision": 1,
                    "subjectActorId": users["submit"]["userId"],
                    "installationId": inst_id,
                    "purpose": SYNTHETIC_AUTH_PURPOSE,
                    "ttlSeconds": 90,
                },
            )
            assert r_iss.status_code == 200, r_iss.text
            jws = r_iss.json()["token"]
            r_red = client.post(
                "/api/v1/ocean-control/authorizations/redeem",
                headers=users["submit"]["headers"],
                json={
                    "operationId": f"op_b_{i}",
                    "token": jws,
                    "purpose": SYNTHETIC_AUTH_PURPOSE,
                    "installationId": inst_id,
                },
            )
            issue_redeem_ms.append((time.perf_counter() - t0) * 1000.0)
            assert r_red.status_code == 200, r_red.text

        # 20-way single-grant concurrency race
        r_race_iss = client.post(
            f"/api/v1/ocean-control/submissions/{live_sub_id}/authorizations",
            headers=users["auth"]["headers"],
            json={
                "idempotencyKey": "k_iss_race20",
                "expectedRevision": 1,
                "subjectActorId": users["submit"]["userId"],
                "installationId": inst_id,
                "purpose": SYNTHETIC_AUTH_PURPOSE,
                "ttlSeconds": 90,
            },
        )
        assert r_race_iss.status_code == 200, r_race_iss.text
        race_jws = r_race_iss.json()["token"]

        def _race(idx: int) -> int:
            return client.post(
                "/api/v1/ocean-control/authorizations/redeem",
                headers=users["submit"]["headers"],
                json={
                    "operationId": f"op_race20_{idx}",
                    "token": race_jws,
                    "purpose": SYNTHETIC_AUTH_PURPOSE,
                    "installationId": inst_id,
                },
            ).status_code

        with ThreadPoolExecutor(max_workers=20) as pool:
            race_codes = list(pool.map(_race, range(20)))
        winners = sum(1 for c in race_codes if c == 200)
        replays = sum(1 for c in race_codes if c == 409)
        assert winners == 1 and replays == 19, f"Race mismatch: {race_codes}"

        # 20-way independent-grant redemption throughput across 20 distinct actors (respecting default quotas)
        indep_items: list[tuple[str, dict[str, str]]] = []
        for idx in range(20):
            tu = repo.create_admin_user(
                username=f"bench_tp_{idx:02d}",
                password=f"BenchTp-{idx:02d}-123!",
                organization_id=target_org,
                department_ids=["dept-ip"],
                roles=["enterprise_manager"],
            )
            ttok = client.post(
                "/api/v1/auth/login",
                json={"username": f"bench_tp_{idx:02d}", "password": f"BenchTp-{idx:02d}-123!"},
            ).json()["token"]
            ocean.upsert_membership(
                org_id=target_org,
                actor_id=tu["userId"],
                roles=["ocean_submitter"],
                department_ids=["dept-ip"],
                is_org_wide=False,
                granted_by="bench-bootstrap",
            )
            tbnd = client.post(
                "/api/v1/ocean-control/device-bindings",
                headers=users["gov"]["headers"],
                json={"actorId": tu["userId"], "installationId": inst_id},
            )
            assert tbnd.status_code == 200, tbnd.text
            ri = client.post(
                f"/api/v1/ocean-control/submissions/{live_sub_id}/authorizations",
                headers=users["auth"]["headers"],
                json={
                    "idempotencyKey": f"k_iss_indep_{idx}",
                    "expectedRevision": 1,
                    "subjectActorId": tu["userId"],
                    "installationId": inst_id,
                    "purpose": SYNTHETIC_AUTH_PURPOSE,
                    "ttlSeconds": 90,
                },
            )
            assert ri.status_code == 200, ri.text
            indep_items.append((ri.json()["token"], {"Authorization": f"Bearer {ttok}"}))

        t_tp0 = time.perf_counter()

        def _indep(pair: tuple[int, tuple[str, dict[str, str]]]) -> int:
            idx, (tok, hdrs) = pair
            return client.post(
                "/api/v1/ocean-control/authorizations/redeem",
                headers=hdrs,
                json={
                    "operationId": f"op_indep_{idx}",
                    "token": tok,
                    "purpose": SYNTHETIC_AUTH_PURPOSE,
                    "installationId": inst_id,
                },
            ).status_code

        with ThreadPoolExecutor(max_workers=20) as pool:
            indep_codes = list(pool.map(_indep, list(enumerate(indep_items))))
        tp_ms = (time.perf_counter() - t_tp0) * 1000.0
        indep_ok = sum(1 for c in indep_codes if c == 200)
        assert indep_ok == 20, f"Independent mismatch: {indep_codes}"

        explain_plan = _explain_list_query(app, target_org)

        result = {
            "phase": "15.0",
            "backend": "postgresql" if app.state.db.is_postgres else "sqlite",
            "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "seedCounts": counts,
            "seedDurationMs": seed_ms,
            "warmupIterations": 5,
            "metrics": {
                "listPage20": _summary(list20_ms),
                "listPage100": _summary(list100_ms),
                "issueAndRedeem": _summary(issue_redeem_ms),
                "singleGrantRace20": {"total": 20, "winners": winners, "replays": replays},
                "independentGrant20": {
                    "total": 20,
                    "succeeded": indep_ok,
                    "totalDurationMs": round(tp_ms, 2),
                    "throughputPerSec": round(20.0 / (tp_ms / 1000.0), 2) if tp_ms > 0 else 0.0,
                },
            },
            "budgets": {
                "listPage20P95MaxMs": 250.0,
                "listPage100P95MaxMs": 250.0,
                "issueAndRedeemP95MaxMs": 300.0,
                "listPage20Pass": _percentile(list20_ms, 95) <= 250.0,
                "listPage100Pass": _percentile(list100_ms, 95) <= 250.0,
                "issueAndRedeemPass": _percentile(issue_redeem_ms, 95) <= 300.0,
            },
            "explainListQuery": explain_plan,
            "executionOccurred": False,
            "executorInvocations": 0,
        }

        out_path = REPO_ROOT / "docs" / "knowledge-ocean" / "acceptance" / "phase15-0-perf-samples.json"
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(result, indent=2), encoding="utf-8")
        print(json.dumps(result, indent=2))
        if not (
            result["budgets"]["listPage20Pass"]
            and result["budgets"]["listPage100Pass"]
            and result["budgets"]["issueAndRedeemPass"]
        ):
            raise SystemExit(1)


if __name__ == "__main__":
    main()

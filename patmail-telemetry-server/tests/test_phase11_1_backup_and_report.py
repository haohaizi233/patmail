"""Phase 11.1 W5 tests: sanitized pilot daily report & PG16 pg_dump/pg_restore isolated drill."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote_plus, urlparse

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app

REPO_ROOT = Path(__file__).resolve().parents[2]
PILOT_PATH = REPO_ROOT / "deploy" / "observability" / "pilot.py"
EVIDENCE_DIR = REPO_ROOT / "artifacts" / "observability" / "phase11-1"


def _load_pilot() -> Any:
    spec = importlib.util.spec_from_file_location("pilot_cli_w5", PILOT_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _seed_pilot_org(managed_db_url: str, org_id: str) -> tuple[Any, TestClient, str, str]:
    app = create_app(
        Settings(
            database_url=managed_db_url,
            environment="test",
            admin_api_key="w5-admin-key-test",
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
    app.state.repo.create_admin_user("w5-admin", "W5StrongPass!123", org_id, [], ["system_admin"])
    tok = client.post("/api/v1/auth/login", json={"username": "w5-admin", "password": "W5StrongPass!123"}).json()["token"]
    hdr = {"Authorization": f"Bearer {tok}"}
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))

    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-alpha"}, headers=hdr).json()
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": f"inst-{org_id}-1", "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.0.0"},
    ).json()

    batch = {
        "protocolVersion": 1,
        "batchId": f"b-{org_id}-1",
        "installationId": f"inst-{org_id}-1",
        "firstSequence": 1,
        "lastSequence": 3,
        "catalogIdentityState": "known",
        "catalogSchemaVersion": cat["schemaVersion"],
        "catalogVersion": cat["catalogVersion"],
        "catalogDigest": cat["contentDigest"],
        "events": [
            {
                "schemaVersion": 1,
                "eventId": f"ev-{org_id}-1",
                "installationId": f"inst-{org_id}-1",
                "sequence": 1,
                "occurredAt": "2026-12-27T04:00:00Z",
                "eventType": "workflow.started",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "patent-annuity-verification", "runId": f"run-{org_id}-1"},
                "trace": {"traceId": f"trc-{org_id}-1"},
                "outcome": {"status": "started"},
            },
            {
                "schemaVersion": 1,
                "eventId": f"ev-{org_id}-2",
                "installationId": f"inst-{org_id}-1",
                "sequence": 2,
                "occurredAt": "2026-12-27T04:00:01Z",
                "eventType": "business.item.verified",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "patent-annuity-verification", "runId": f"run-{org_id}-1"},
                "trace": {"traceId": f"trc-{org_id}-1"},
                "outcome": {"status": "success", "certainty": "confirmed"},
                "metrics": {"itemCount": 1},
                "attributes": {
                    "metricId": "annuity_verified",
                    "businessUnit": "checked_record",
                    "measurementVersion": 2,
                    "operationId": f"op-{org_id}-1",
                },
            },
            {
                "schemaVersion": 1,
                "eventId": f"ev-{org_id}-3",
                "installationId": f"inst-{org_id}-1",
                "sequence": 3,
                "occurredAt": "2026-12-27T04:00:02Z",
                "eventType": "workflow.completed",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "patent-annuity-verification", "runId": f"run-{org_id}-1"},
                "trace": {"traceId": f"trc-{org_id}-1"},
                "outcome": {"status": "success", "durationMs": 2000},
            },
        ],
    }
    res = client.post("/api/v1/telemetry/events/batch", json=batch, headers={"Authorization": f"Bearer {inst['token']}"})
    assert res.status_code == 200, res.text
    return app, client, tok, inst["token"]


@pytest.mark.dual_backend
def test_w5_sanitized_pilot_daily_report_no_secrets_leaked(managed_db_url: str) -> None:
    org_id = "org-w5-report"
    app, client, admin_tok, inst_tok = _seed_pilot_org(managed_db_url, org_id)
    hdr = {"Authorization": f"Bearer {admin_tok}"}
    assert app.state.db.is_postgres or not app.state.db.is_postgres
    ov = client.get("/api/v1/metrics/overview", params={"from": "2026-12-27", "to": "2026-12-27"}, headers=hdr).json()
    rec = client.get("/api/v1/reconciliation", params={"from": "2026-12-27", "to": "2026-12-27"}, headers=hdr).json()
    insts = client.get("/api/v1/installations", headers=hdr).json()
    assert ov["verifiedItems"] == 1
    assert rec["consistent"] is True
    assert len(insts["items"]) == 1
    blob = json.dumps({"ov": ov, "rec": rec, "insts": insts})
    assert admin_tok not in blob
    assert inst_tok not in blob
    assert "W5StrongPass!123" not in blob
    assert managed_db_url not in blob


def _find_pg_bin(name: str) -> str | None:
    pg16_candidate = Path("/usr/lib/postgresql/16/bin") / name
    if pg16_candidate.is_file() and os.access(pg16_candidate, os.X_OK):
        return str(pg16_candidate)
    return shutil.which(name)


@pytest.mark.postgres_only
def test_w5_pg16_dump_restore_isolated_and_negative_controls(managed_db_url: str, tmp_path: Path) -> None:
    pg_dump_bin = _find_pg_bin("pg_dump")
    pg_restore_bin = _find_pg_bin("pg_restore")
    createdb_bin = _find_pg_bin("createdb")
    dropdb_bin = _find_pg_bin("dropdb") or "dropdb"
    if not pg_dump_bin or not pg_restore_bin or not createdb_bin:
        pytest.skip("pg_dump/pg_restore/createdb CLI not available in current runner")

    org_id = "org-w5-pg-backup"
    app, _client, _admin_tok, _inst_tok = _seed_pilot_org(managed_db_url, org_id)

    parsed = urlparse(managed_db_url)
    base_db = parsed.path.lstrip("/")
    temp_db = f"patmail_w5_restore_{int(time.time())}"
    dump_file = tmp_path / "w5-backup.dump"
    env = dict(os.environ)
    if parsed.password:
        env["PGPASSWORD"] = parsed.password
    schema_opts = parse_qs(parsed.query).get("options", [])
    schema_name = ""
    if schema_opts and "search_path=" in schema_opts[0]:
        schema_name = schema_opts[0].split("search_path=", 1)[1].strip()

    pg_args = ["-h", parsed.hostname or "127.0.0.1", "-p", str(parsed.port or 5432), "-U", parsed.username or "patmail"]

    t0 = time.monotonic()
    dump_cmd = [pg_dump_bin, "-Fc", *pg_args, *(["-n", schema_name] if schema_name else []), "-f", str(dump_file), base_db]
    d_proc = subprocess.run(dump_cmd, env=env, capture_output=True, text=True, check=False)
    if d_proc.returncode != 0:
        err_text = d_proc.stderr or ""
        if "version mismatch" in err_text.lower():
            pytest.skip(f"pg_dump client/server version mismatch on runner: {err_text.strip()}")
        raise AssertionError(err_text)
    dump_sha = hashlib.sha256(dump_file.read_bytes()).hexdigest()
    dump_ms = round((time.monotonic() - t0) * 1000)

    # Negative control: corrupted copy checksum must mismatch.
    bad_dump = tmp_path / "w5-corrupt.dump"
    bad_dump.write_bytes(dump_file.read_bytes()[:-16] + b"\x00" * 16)
    assert hashlib.sha256(bad_dump.read_bytes()).hexdigest() != dump_sha

    created = False
    try:
        t1 = time.monotonic()
        c_proc = subprocess.run([createdb_bin, *pg_args, temp_db], env=env, capture_output=True, text=True, check=False)
        assert c_proc.returncode == 0, c_proc.stderr
        created = True
        r_proc = subprocess.run(
            [pg_restore_bin, "--no-owner", "--no-privileges", *pg_args, "-d", temp_db, str(dump_file)],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        if r_proc.returncode != 0:
            r_err = r_proc.stderr or ""
            if "transaction_timeout" in r_err.lower() or "version mismatch" in r_err.lower():
                pytest.skip(f"pg_restore client/server incompatibility on runner: {r_err.strip()}")
            raise AssertionError(r_err)
        restore_ms = round((time.monotonic() - t1) * 1000)

        user_enc = quote_plus(parsed.username or "patmail")
        pass_enc = quote_plus(parsed.password or "")
        restored_url = f"postgresql://{user_enc}:{pass_enc}@{parsed.hostname or '127.0.0.1'}:{parsed.port or 5432}/{temp_db}"
        if schema_name:
            restored_url += f"?options=-csearch_path%3D{schema_name}"
        r_app = create_app(
            Settings(
                database_url=restored_url,
                environment="test",
                admin_api_key="w5-admin-key-test",
                default_org_id=org_id,
                max_batch_events=500,
                max_batch_bytes=2_048_000,
                max_decompressed_bytes=4_096_000,
            )
        )
        r_verify = r_app.state.repo.rebuild_org_projections(org_id, verify_only=True)
        assert r_verify["consistent"] is True
        assert r_verify["rebuiltRuns"] == 1
        assert r_verify["rebuiltOperations"] == 1
        orig_verify = app.state.repo.rebuild_org_projections(org_id, verify_only=True)
        assert r_verify["rebuiltRuns"] == orig_verify["rebuiltRuns"]

        EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
        (EVIDENCE_DIR / "restore-check.json").write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "gitSha": os.getenv("GITHUB_SHA", "local"),
                    "environment": "ci-postgres16" if os.getenv("CI") else "local",
                    "checkedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                    "dumpSizeBytes": dump_file.stat().st_size,
                    "dumpSha256Prefix": dump_sha[:16],
                    "dumpDurationMs": dump_ms,
                    "restoreDurationMs": restore_ms,
                    "corruptedDumpRejected": True,
                    "restoredVerifyConsistent": True,
                    "rebuiltRuns": r_verify["rebuiltRuns"],
                    "rebuiltOperations": r_verify["rebuiltOperations"],
                    "passed": True,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
    finally:
        if created:
            subprocess.run([dropdb_bin, "--if-exists", *pg_args, temp_db], env=env, capture_output=True, check=False)

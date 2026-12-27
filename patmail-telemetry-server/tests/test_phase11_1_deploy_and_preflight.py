"""Phase 11.1 W1 tests: Config parity between Settings and preflight-observability.py."""

from __future__ import annotations

import argparse
import importlib.util
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from app.core.config import Settings, load_settings
from app.main import create_app

REPO_ROOT = Path(__file__).resolve().parents[2]
PREFLIGHT_PATH = REPO_ROOT / "deploy" / "observability" / "preflight-observability.py"
PILOT_PATH = REPO_ROOT / "deploy" / "observability" / "pilot.py"


def _load_module(name: str, path: Path) -> Any:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _load_preflight() -> Any:
    return _load_module("preflight_observability", PREFLIGHT_PATH)


def _load_pilot() -> Any:
    return _load_module("pilot_cli_p11", PILOT_PATH)


def test_config_strict_bool_and_reserved_pg_password_encoding(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TELEMETRY_DATABASE_URL", raising=False)
    monkeypatch.setenv("POSTGRES_HOST", "postgres-host")
    monkeypatch.setenv("POSTGRES_PORT", "5432")
    monkeypatch.setenv("POSTGRES_DB", "patmail_telemetry")
    monkeypatch.setenv("POSTGRES_USER", "patmail_user")
    monkeypatch.setenv("POSTGRES_PASSWORD", "p@ss:w/rd#1?%2")
    monkeypatch.setenv("TELEMETRY_ALLOW_DEV_HEADER_AUTH", "false")
    monkeypatch.setenv("TELEMETRY_ALLOW_PUBLIC_ENROLL", "0")
    monkeypatch.setenv("TELEMETRY_ALLOW_AUTO_ENROLL", "off")
    cfg = load_settings()
    assert "p%40ss%3Aw%2Frd%231%3F%252" in cfg.database_url
    assert cfg.allow_dev_header_auth is False
    assert cfg.allow_public_enroll is False
    assert cfg.allow_auto_enroll is False

    monkeypatch.setenv("TELEMETRY_ALLOW_PUBLIC_ENROLL", "maybe")
    with pytest.raises(RuntimeError, match="INVALID_BOOLEAN_ENV"):
        load_settings()


def test_preflight_parity_with_settings_and_fail_closed_checks(tmp_path: Path) -> None:
    pf = _load_preflight()

    # 1. Production with TELEMETRY_ALLOW_PUBLIC_ENROLL=1 MUST FAIL (parity with Settings.validate_startup).
    r_pub = pf.run_preflight(
        profile="pilot",
        env={
            "TELEMETRY_ENV": "production",
            "TELEMETRY_ADMIN_KEY": "A" * 24,
            "TELEMETRY_ALLOW_PUBLIC_ENROLL": "1",
        },
    )
    assert r_pub["verdict"] == "NOT_READY"
    assert any(c["check"] == "security_config" and c["status"] == "FAIL" for c in r_pub["checks"])

    # 2. Unknown boolean MUST FAIL.
    r_bool = pf.run_preflight(
        profile="pilot",
        env={
            "TELEMETRY_ENV": "production",
            "TELEMETRY_ADMIN_KEY": "A" * 24,
            "TELEMETRY_ALLOW_AUTO_ENROLL": "not-a-bool",
        },
    )
    assert r_bool["verdict"] == "NOT_READY"
    assert any(c["check"] == "security_bool_parse" and c["status"] == "FAIL" for c in r_bool["checks"])

    # 3. Placeholder secret & legacy var warning.
    r_ph = pf.run_preflight(
        profile="pilot",
        env={
            "TELEMETRY_ENV": "production",
            "TELEMETRY_ADMIN_KEY": "CHANGE_ME_RANDOM_ADMIN_KEY",
            "ALLOW_DEV_HEADER_AUTH": "true",
            "TELEMETRY_REPORT_TIMEZONE": "Mars/Olympus_Mons",
        },
    )
    assert r_ph["verdict"] == "NOT_READY"
    assert any(c["check"] == "legacy_env_names" and c["status"] == "WARN" for c in r_ph["checks"])
    assert any(c["check"] == "admin_key" and c["status"] == "FAIL" for c in r_ph["checks"])
    assert any(c["check"] == "report_timezone" and c["status"] == "FAIL" for c in r_ph["checks"])

    # 4. Missing required pilot checks (no --server-url / --database-url) MUST return CONFIG_ONLY (ok=False, never READY).
    r_miss = pf.run_preflight(
        profile="pilot",
        env={"TELEMETRY_ENV": "production", "TELEMETRY_ADMIN_KEY": "S" * 24},
    )
    assert r_miss["verdict"] == "CONFIG_ONLY"
    assert r_miss["preDeployConfigOk"] is True
    assert r_miss["ok"] is False

    # 5. SQLite missing 012 columns & indexes detected cleanly.
    db_file = tmp_path / "old.db"
    conn = sqlite3.connect(db_file)
    conn.execute("CREATE TABLE telemetry_events (event_id TEXT PRIMARY KEY)")
    conn.execute("CREATE TABLE workflow_runs_v2 (run_id TEXT PRIMARY KEY)")
    conn.execute("CREATE TABLE business_operation_states (operation_id TEXT PRIMARY KEY)")
    conn.execute("CREATE TABLE admin_users (username TEXT PRIMARY KEY, active INTEGER)")
    conn.commit()
    conn.close()

    r_db = pf.run_preflight(
        profile="lab",
        env={"TELEMETRY_ENV": "development"},
        database_url=f"sqlite:///{db_file.as_posix()}",
    )
    assert r_db["verdict"] == "NOT_READY"
    assert any(c["check"] == "database_tables" and c["status"] == "FAIL" for c in r_db["checks"])
    assert any(c["check"] == "database_columns_012" and c["status"] == "FAIL" for c in r_db["checks"])
    assert any(c["check"] == "database_indexes" and c["status"] == "FAIL" for c in r_db["checks"])

    # 6. lab without live URLs or DB URL MUST return CONFIG_ONLY (never READY).
    r_lab_cfg = pf.run_preflight(profile="lab", env={"TELEMETRY_ENV": "development"})
    assert r_lab_cfg["preDeployConfigOk"] is True
    assert r_lab_cfg["verdict"] == "CONFIG_ONLY"
    assert r_lab_cfg["ok"] is False


@pytest.mark.dual_backend
def test_preflight_real_initialized_db_and_catalog_state_negatives(managed_db_url: str) -> None:
    pf = _load_preflight()
    app = create_app(
        Settings(
            database_url=managed_db_url,
            environment="test",
            admin_api_key="preflight-admin-key-test",
            allow_dev_header_auth=False,
            allow_public_enroll=False,
            allow_auto_enroll=False,
            max_batch_events=500,
            max_batch_bytes=2_048_000,
            max_decompressed_bytes=4_096_000,
            default_org_id="org-pf-real",
        )
    )
    app.state.repo.create_admin_user("pf-admin", "PfStrongPass!123", "org-pf-real", [], ["system_admin"])

    ok_res = pf.run_preflight(
        profile="lab",
        env={"TELEMETRY_ENV": "development"},
        database_url=managed_db_url,
    )
    db_checks = {c["check"]: c["status"] for c in ok_res["checks"] if c["phase"] == "database_schema"}
    assert db_checks.get("database_tables") == "PASS", db_checks
    assert db_checks.get("database_columns_012") == "PASS", db_checks
    assert db_checks.get("database_indexes") == "PASS", db_checks
    assert db_checks.get("active_catalog_state") == "PASS", db_checks
    assert db_checks.get("admin_bootstrap") == "PASS", db_checks

    # Negative control: dangling active_digest MUST fail active_catalog_state.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE measurement_catalog_state SET active_digest = ? WHERE id = 'singleton'"),
            ("0" * 64,),
        )
    bad_digest = pf.run_preflight(
        profile="lab",
        env={"TELEMETRY_ENV": "development"},
        database_url=managed_db_url,
    )
    assert bad_digest["verdict"] == "NOT_READY"
    assert any(c["check"] == "active_catalog_state" and c["status"] == "FAIL" for c in bad_digest["checks"])

    # Negative control: empty measurement_catalog_state MUST fail active_catalog_state.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("DELETE FROM measurement_catalog_state")
    empty_state = pf.run_preflight(
        profile="lab",
        env={"TELEMETRY_ENV": "development"},
        database_url=managed_db_url,
    )
    assert empty_state["verdict"] == "NOT_READY"
    assert any(c["check"] == "active_catalog_state" and c["status"] == "FAIL" for c in empty_state["checks"])


def test_observe_window_checkpoint_binding_and_device_coverage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pilot = _load_pilot()
    out = tmp_path / "window.json"

    base_args = argparse.Namespace(
        profile="pilot",
        env_file="",
        date="2026-12-27",
        pilot_id="pilot-alpha",
        target_alias="intranet-gw",
        phase="window",
        server_url="",
        token="",
        duration_sec=0,
        interval_sec=60,
        out=str(out),
    )
    assert pilot.cmd_observe_window(base_args) == 0
    saved = pilot.json.loads(out.read_text(encoding="utf-8"))
    # Single observation without pre/window/post & real reported device MUST remain PENDING_FIELD.
    assert saved["status"] == "PENDING_FIELD"
    assert saved["schemaVersion"] == 3

    # Changing targetDate or targetAlias MUST be rejected with exit code 2.
    diff_date = argparse.Namespace(**{**vars(base_args), "date": "2026-12-28"})
    assert pilot.cmd_observe_window(diff_date) == 2

    diff_alias = argparse.Namespace(**{**vars(base_args), "target_alias": "other-gw"})
    assert pilot.cmd_observe_window(diff_alias) == 2

    # Legacy checkpoint missing v3 binding fields MUST be rejected for migration (exit 2).
    legacy_out = tmp_path / "legacy-window.json"
    legacy_out.write_text('{"schemaVersion": 1, "targetDate": "2026-12-27", "samples": []}', encoding="utf-8")
    assert pilot.cmd_observe_window(argparse.Namespace(**{**vars(base_args), "out": str(legacy_out)})) == 2

    # Real /api/v1/installations contract uses last_received_at / last_sync_at / healthStatus.
    # 2026-12-27T04:10:00Z = 2026-12-27 12:10:00+08:00 (inside Shanghai 12:00-14:00 window)
    cov = pilot._classify_device_coverage(
        [
            {
                "installation_id": "d-in",
                "last_received_at": "2026-12-27T04:10:00Z",
                "last_sync_at": None,
                "healthStatus": "healthy",
            },
            {"installation_id": "d-never", "last_received_at": None, "last_sync_at": None, "healthStatus": "unknown"},
            {
                "installation_id": "d-hist",
                "last_received_at": "2026-12-26T04:00:00Z",
                "last_sync_at": None,
                "healthStatus": "healthy",
            },
            {
                "installation_id": "d-off",
                "last_received_at": "2026-12-25T04:00:00Z",
                "last_sync_at": None,
                "healthStatus": "offline",
            },
        ],
        [],
        target_date="2026-12-27",
        total_verified_items=1,
    )
    assert cov["byDevice"]["d-in"] == "reported_in_window"
    assert cov["byDevice"]["d-never"] == "never_reported"
    assert cov["byDevice"]["d-hist"] == "historical_only"
    assert cov["byDevice"]["d-off"] == "offline"

    # Negative regression: lab profile + 1999 timestamp + apiError in window MUST NEVER yield FIELD_OBSERVED_OK.
    neg_out = tmp_path / "neg-window.json"

    def fake_fetch(url: str, token: str = "", timeout: int = 10) -> dict[str, Any]:
        if url.endswith("/healthz"):
            return {"status": "ok"}
        if url.endswith("/readyz"):
            return {"status": "ready"}
        if "/api/v1/installations" in url:
            if neg_call["phase"] == "window":
                raise ValueError("simulated window API failure")
            return {
                "items": [
                    {"installation_id": "hist-a", "last_received_at": "1999-12-31T04:00:00Z", "healthStatus": "healthy"},
                    {"installation_id": "never-b", "last_received_at": None, "healthStatus": "unknown"},
                ]
            }
        if "/api/v1/metrics/overview" in url:
            return {"verifiedItems": 0, "syncedInstallations": 0}
        return {"consistent": True, "projectionDriftCount": 0}

    neg_call = {"phase": "pre"}
    monkeypatch.setattr(pilot, "_fetch_json", fake_fetch)
    for ph in ("pre", "window", "post"):
        neg_call["phase"] = ph
        rc = pilot.cmd_observe_window(
            argparse.Namespace(
                profile="lab",
                env_file="",
                date="2000-01-01",
                pilot_id="lab-neg",
                target_alias="fake",
                phase=ph,
                server_url="http://127.0.0.1:9999",
                token="read-tok",
                duration_sec=0,
                interval_sec=60,
                out=str(neg_out),
            )
        )
        assert rc == 0
    neg_state = pilot.json.loads(neg_out.read_text(encoding="utf-8"))
    assert neg_state["status"] != "FIELD_OBSERVED_OK"
    assert neg_state["status"] == "FIELD_ANOMALY"
    assert "NON_PILOT_ENVIRONMENT" in neg_state["anomalies"]
    assert "SAMPLE_ERROR_DETECTED" in neg_state["anomalies"]

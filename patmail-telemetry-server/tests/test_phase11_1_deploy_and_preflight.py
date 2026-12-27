"""Phase 11.1 W1 tests: Config parity between Settings and preflight-observability.py."""

from __future__ import annotations

import importlib.util
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from app.core.config import load_settings

REPO_ROOT = Path(__file__).resolve().parents[2]
PREFLIGHT_PATH = REPO_ROOT / "deploy" / "observability" / "preflight-observability.py"


def _load_preflight() -> Any:
    spec = importlib.util.spec_from_file_location("preflight_observability", PREFLIGHT_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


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

    # 4. Missing required pilot checks (no --server-url / --database-url) MUST NOT return READY.
    r_miss = pf.run_preflight(
        profile="pilot",
        env={"TELEMETRY_ENV": "production", "TELEMETRY_ADMIN_KEY": "S" * 24},
    )
    assert r_miss["verdict"] == "NOT_READY"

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

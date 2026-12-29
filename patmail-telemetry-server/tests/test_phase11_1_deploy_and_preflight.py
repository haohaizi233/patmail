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


def _make_observe_ns(pilot_args_override: dict[str, Any]) -> argparse.Namespace:
    base: dict[str, Any] = {
        "profile": "pilot",
        "env_file": "",
        "date": "2026-12-27",
        "pilot_id": "pilot-cr2",
        "target_alias": "intranet-gw",
        "phase": "window",
        "server_url": "http://127.0.0.1:9999",
        "token": "read-tok",
        "expected_device": [],
        "exclude_device": [],
        "exclude_reason": "",
        "min_window_samples": 2,
        "min_window_span_sec": 1800,
        "max_window_gap_sec": 3600,
        "require_field_ok": False,
        "duration_sec": 0,
        "interval_sec": 60,
        "out": "",
    }
    base.update(pilot_args_override)
    return argparse.Namespace(**base)


def _shanghai_dt(iso_str: str) -> Any:
    from datetime import UTC, datetime

    return datetime.fromisoformat(iso_str).astimezone(UTC)


def test_observe_window_checkpoint_binding_and_device_coverage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pilot = _load_pilot()
    out = tmp_path / "window.json"

    base_ns = _make_observe_ns({"out": str(out), "server_url": "", "token": ""})
    assert pilot.cmd_observe_window(base_ns) == 0
    saved = pilot.json.loads(out.read_text(encoding="utf-8"))
    assert saved["status"] == "PENDING_FIELD"
    assert saved["schemaVersion"] == 4

    # Changing targetDate or targetAlias MUST be rejected with exit code 2.
    assert pilot.cmd_observe_window(_make_observe_ns({"out": str(out), "date": "2026-12-28", "server_url": "", "token": ""})) == 2
    assert (
        pilot.cmd_observe_window(_make_observe_ns({"out": str(out), "target_alias": "other-gw", "server_url": "", "token": ""}))
        == 2
    )

    # Legacy checkpoint (< v4) MUST be rejected for migration (exit 2).
    legacy_out = tmp_path / "legacy-window.json"
    legacy_out.write_text('{"schemaVersion": 3, "targetDate": "2026-12-27", "gitSha": "abc", "samples": []}', encoding="utf-8")
    assert pilot.cmd_observe_window(_make_observe_ns({"out": str(legacy_out), "server_url": "", "token": ""})) == 2

    # --exclude-device without --exclude-reason MUST be rejected (exit 2).
    assert pilot.cmd_observe_window(_make_observe_ns({"out": str(tmp_path / "ex.json"), "exclude_device": ["b"]})) == 2


def test_observe_window_cr2_time_order_gap_device_and_sha_counterexamples(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pilot = _load_pilot()

    def run_sequence(
        name: str,
        steps: list[tuple[str, str, list[dict[str, Any]] | str]],
        *,
        sha_override: dict[int, str] | None = None,
        extra_args: dict[str, Any] | None = None,
        profile: str = "pilot",
    ) -> tuple[int, dict[str, Any]]:
        out = tmp_path / f"{name}.json"
        cur_items: list[dict[str, Any]] = []
        cur_error = ""
        base_sha = pilot._git_sha()
        monkeypatch.setattr(pilot, "_git_sha", lambda: base_sha)

        def fake_fetch(url: str, token: str = "", timeout: int = 10) -> dict[str, Any]:
            if url.endswith("/healthz"):
                return {"status": "ok"}
            if url.endswith("/readyz"):
                return {"status": "ready"}
            if "/api/v1/installations" in url:
                if cur_error:
                    raise ValueError(cur_error)
                return {"items": cur_items}
            if "/api/v1/metrics/overview" in url:
                return {"verifiedItems": 2, "syncedInstallations": len(cur_items)}
            if "installationId=" in url:
                return {
                    "effectiveFilter": {"installationId": url.split("installationId=", 1)[1].split("&", 1)[0]},
                    "runCount": 1,
                    "verifiedCount": 1,
                    "consistent": True,
                    "projectionDriftCount": 0,
                    "windowSyncEvidence": {
                        "windowScoped": True,
                        "batchCount": 1,
                        "scheduledBatchCount": 1,
                        "catchupBatchCount": 0,
                        "manualBatchCount": 0,
                        "unknownTriggerBatchCount": 0,
                        "hasScheduledSync": True,
                        "manualOnly": False,
                        "triggerEvidenceStatus": "scheduled_verified",
                        "latestQueueRemaining": 0,
                        "preSendQueueRemaining": 0,
                        "queueState": "drained",
                        "postAckReceiptVerified": True,
                        "sessionReceiptMatched": True,
                        "sessionReceiptMismatch": False,
                        "postAckQueueState": "drained",
                        "postAckCohortDrained": True,
                        "postAckCohortTargetCount": 2,
                        "postAckCohortAckedCount": 2,
                        "postAckPendingCount": 0,
                        "postAckPermanentRejections": 0,
                        "postAckResult": "synced",
                        "receiptVerificationReason": "verified",
                    },
                }
            return {"consistent": True, "projectionDriftCount": 0}

        monkeypatch.setattr(pilot, "_fetch_json", fake_fetch)
        last_rc = 0
        for idx, (ph, ts_sh, payload) in enumerate(steps):
            monkeypatch.setattr(pilot, "_now_utc", lambda t=ts_sh: _shanghai_dt(t))
            if sha_override and idx in sha_override:
                monkeypatch.setattr(pilot, "_git_sha", lambda s=sha_override[idx]: s)
            else:
                monkeypatch.setattr(pilot, "_git_sha", lambda: base_sha)
            if isinstance(payload, str):
                cur_error = payload
            else:
                cur_error = ""
                cur_items = payload
            ns = _make_observe_ns({"out": str(out), "phase": ph, "profile": profile, **(extra_args or {})})
            last_rc = pilot.cmd_observe_window(ns)
        return last_rc, pilot.json.loads(out.read_text(encoding="utf-8"))

    dev_a = {"installation_id": "A", "last_received_at": "2026-12-27T04:12:00Z", "last_sync_at": None, "healthStatus": "healthy"}
    dev_b = {"installation_id": "B", "last_received_at": "2026-12-27T04:20:00Z", "last_sync_at": None, "healthStatus": "healthy"}

    # 1. Valid 4-point schedule: pre 11:55, window 12:15 & 13:10 (span 55m, max gap 55m), post 14:05 -> FIELD_OBSERVED_OK (exit 0)
    rc_ok, st_ok = run_sequence(
        "valid_4pt",
        [
            ("pre", "2026-12-27T11:55:00+08:00", [dev_a, dev_b]),
            ("window", "2026-12-27T12:15:00+08:00", [dev_a, dev_b]),
            ("window", "2026-12-27T13:10:00+08:00", [dev_a, dev_b]),
            ("post", "2026-12-27T14:05:00+08:00", [dev_a, dev_b]),
        ],
    )
    assert rc_ok == 0 and st_ok["status"] == "FIELD_OBSERVED_OK" and st_ok["anomalies"] == []

    # 2. Post-hoc concentrated calls at 18:31 Shanghai -> retrospective, NEVER FIELD_OBSERVED_OK
    _rc_posthoc, st_posthoc = run_sequence(
        "posthoc_1831",
        [
            ("pre", "2026-12-27T18:31:32+08:00", [dev_a]),
            ("window", "2026-12-27T18:31:33+08:00", [dev_a]),
            ("post", "2026-12-27T18:31:34+08:00", [dev_a]),
        ],
    )
    assert st_posthoc["status"] != "FIELD_OBSERVED_OK"
    assert "RETROSPECTIVE_OR_OUT_OF_PHASE_SAMPLES" in st_posthoc["anomalies"]

    # 3. Out-of-order calls (post -> window -> pre) -> FIELD_ANOMALY (exit 1)
    rc_order, st_order = run_sequence(
        "out_of_order",
        [
            ("post", "2026-12-27T14:05:00+08:00", [dev_a]),
            ("window", "2026-12-27T12:30:00+08:00", [dev_a]),
            ("pre", "2026-12-27T11:55:00+08:00", [dev_a]),
        ],
    )
    assert rc_order == 1 and st_order["status"] == "FIELD_ANOMALY"
    assert "PHASE_ORDER_VIOLATION" in st_order["anomalies"]

    # 4. Single window sample only -> INSUFFICIENT_WINDOW_SAMPLES
    _rc_one, st_one = run_sequence(
        "single_window_sample",
        [
            ("pre", "2026-12-27T11:58:00+08:00", [dev_a]),
            ("window", "2026-12-27T12:35:00+08:00", [dev_a]),
            ("post", "2026-12-27T14:05:00+08:00", [dev_a]),
        ],
    )
    assert st_one["status"] != "FIELD_OBSERVED_OK"
    assert any(a.startswith("INSUFFICIENT_WINDOW_SAMPLES:1/2") for a in st_one["anomalies"])

    # 5. B only historical (10:00) -> B = historical_only, blocked
    b_hist = {"installation_id": "B", "last_received_at": "2026-12-27T02:00:00Z", "healthStatus": "healthy"}
    _rc_h, st_h = run_sequence(
        "b_historical",
        [
            ("pre", "2026-12-27T11:55:00+08:00", [dev_a, b_hist]),
            ("window", "2026-12-27T12:15:00+08:00", [dev_a, b_hist]),
            ("window", "2026-12-27T13:10:00+08:00", [dev_a, b_hist]),
            ("post", "2026-12-27T14:05:00+08:00", [dev_a, b_hist]),
        ],
    )
    assert st_h["deviceCoverage"]["byDevice"]["B"] == "historical_only"
    assert st_h["status"] != "FIELD_OBSERVED_OK"

    # 6. B stale (>1 month old) -> B = stale, blocked
    b_stale = {"installation_id": "B", "last_received_at": "2026-11-01T02:00:00Z", "healthStatus": "stale"}
    _rc_s, st_s = run_sequence(
        "b_stale",
        [
            ("pre", "2026-12-27T11:55:00+08:00", [dev_a, b_stale]),
            ("window", "2026-12-27T12:15:00+08:00", [dev_a, b_stale]),
            ("window", "2026-12-27T13:10:00+08:00", [dev_a, b_stale]),
            ("post", "2026-12-27T14:05:00+08:00", [dev_a, b_stale]),
        ],
    )
    assert st_s["deviceCoverage"]["byDevice"]["B"] == "stale"
    assert st_s["status"] != "FIELD_OBSERVED_OK"

    # 7. B in-window but sync_failed -> FIELD_ANOMALY (exit 1)
    b_fail = {
        "installation_id": "B",
        "last_received_at": "2026-12-27T04:20:00Z",
        "healthStatus": "sync_failed",
        "last_sync_error": "http_502",
    }
    rc_f, st_f = run_sequence(
        "b_sync_failed",
        [
            ("pre", "2026-12-27T11:55:00+08:00", [dev_a, b_fail]),
            ("window", "2026-12-27T12:15:00+08:00", [dev_a, b_fail]),
            ("window", "2026-12-27T13:10:00+08:00", [dev_a, b_fail]),
            ("post", "2026-12-27T14:05:00+08:00", [dev_a, b_fail]),
        ],
    )
    assert rc_f == 1 and st_f["status"] == "FIELD_ANOMALY"
    assert st_f["deviceCoverage"]["byDevice"]["B"] == "sync_failed"

    # 8. B disappears in post -> disappeared_mid_window, FIELD_ANOMALY (exit 1)
    rc_d, st_d = run_sequence(
        "b_disappeared",
        [
            ("pre", "2026-12-27T11:55:00+08:00", [dev_a, dev_b]),
            ("window", "2026-12-27T12:15:00+08:00", [dev_a, dev_b]),
            ("window", "2026-12-27T13:10:00+08:00", [dev_a, dev_b]),
            ("post", "2026-12-27T14:05:00+08:00", [dev_a]),
        ],
    )
    assert rc_d == 1 and st_d["status"] == "FIELD_ANOMALY"
    assert st_d["deviceCoverage"]["byDevice"]["B"] == "disappeared_mid_window"

    # 9. SHA changes in post -> exit 2 (CHECKPOINT_CODE_VERSION_CHANGED)
    rc_sha, _st_sha = run_sequence(
        "sha_change",
        [
            ("pre", "2026-12-27T11:55:00+08:00", [dev_a]),
            ("post", "2026-12-27T14:05:00+08:00", [dev_a]),
        ],
        sha_override={1: "different-sha-deadbeef"},
    )
    assert rc_sha == 2

    # 10. Explicit exclusion with reason allows healthy A to pass
    rc_ex, st_ex = run_sequence(
        "b_excluded",
        [
            ("pre", "2026-12-27T11:55:00+08:00", [dev_a, b_stale]),
            ("window", "2026-12-27T12:15:00+08:00", [dev_a, b_stale]),
            ("window", "2026-12-27T13:10:00+08:00", [dev_a, b_stale]),
            ("post", "2026-12-27T14:05:00+08:00", [dev_a, b_stale]),
        ],
        extra_args={"exclude_device": ["B"], "exclude_reason": "authorized maintenance"},
    )
    assert rc_ex == 0 and st_ex["status"] == "FIELD_OBSERVED_OK"
    assert "B" in st_ex["excludedDevices"]

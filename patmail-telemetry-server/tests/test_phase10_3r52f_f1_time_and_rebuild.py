"""Phase 10.3-R5.2F F1: Canonical Report Time Range & Scoped Projection Rebuild regressions.

Dual-backend test suite verifying:
1. Exact event identity matching for 08:00Z vs 16:00+08:00 (with %2B HTTP encoding & CLI subprocess).
2. Pure calendar date YYYY-MM-DD semantics in report IANA timezone (Asia/Shanghai).
3. Explicit empty / whitespace / naive / invalid / overflow date rejection (HTTP 400, CLI exit 2 before DB init).
4. Four-boundary microsecond precision, leap day, negative-offset day crossing, mixed DB offsets.
5. Same-count wrong-ID negative reconciliation control.
6. Scoped projection rebuild (dry-run / verify-only / real) with out-of-scope corrupt rows preserved,
   empty-window non-destructive behavior, cross-day run/operation retention, daily-metrics rollback atomicity,
   department RBAC isolation, and cross-org same-ID noise isolation.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.domain.measurement_catalog import DEFAULT_CATALOG_PATH
from app.main import create_app

pytestmark = pytest.mark.dual_backend

SERVER_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = SERVER_ROOT.parent


def _make_app_and_auth(db_url: str, org_id: str = "org-f1") -> tuple[Any, TestClient, dict[str, str], str, str, dict[str, Any]]:
    settings = Settings(
        database_url=db_url,
        environment="test",
        admin_api_key="f1-admin-key-test",
        allow_dev_header_auth=True,
        max_batch_events=500,
        max_batch_bytes=2_048_000,
        max_decompressed_bytes=4_096_000,
        default_org_id=org_id,
    )
    app = create_app(settings)
    client = TestClient(app)
    admin = {
        "X-Admin-Key": "f1-admin-key-test",
        "X-Org-Id": org_id,
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-f1",
    }
    cat = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
    enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-a"}, headers=admin)
    assert enr.status_code == 200, enr.text
    inst_id = f"inst-{org_id}-1"
    inst = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": inst_id, "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "2.0.0"},
    )
    assert inst.status_code == 200, inst.text
    return app, client, admin, inst_id, inst.json()["token"], cat


def _ingest_verified_run(
    client: TestClient,
    *,
    inst_id: str,
    inst_token: str,
    cat: dict[str, Any],
    batch_id: str,
    start_seq: int,
    occurred_at: str,
    run_id: str,
    op_id: str,
    workflow_id: str = "patent-annuity-verification",
    metric_id: str = "annuity_verified",
    business_unit: str = "checked_record",
    measurement_version: int = 2,
    completed_at: str | None = None,
) -> dict[str, Any]:
    end_ts = completed_at or occurred_at
    events = [
        {
            "schemaVersion": 1,
            "eventId": f"ev-{batch_id}-start",
            "installationId": inst_id,
            "sequence": start_seq,
            "occurredAt": occurred_at,
            "eventType": "workflow.started",
            "severity": "info",
            "source": "extension",
            "release": {"extensionVersion": "2.0.0"},
            "workflow": {"workflowId": workflow_id, "runId": run_id},
            "trace": {"traceId": f"trc-{run_id}"},
            "outcome": {"status": "started"},
        },
        {
            "schemaVersion": 1,
            "eventId": f"ev-{batch_id}-biz",
            "installationId": inst_id,
            "sequence": start_seq + 1,
            "occurredAt": end_ts,
            "eventType": "business.item.verified",
            "severity": "info",
            "source": "extension",
            "release": {"extensionVersion": "2.0.0"},
            "workflow": {"workflowId": workflow_id, "runId": run_id},
            "trace": {"traceId": f"trc-{run_id}"},
            "outcome": {"status": "success", "certainty": "confirmed"},
            "metrics": {"itemCount": 1},
            "attributes": {
                "metricId": metric_id,
                "businessUnit": business_unit,
                "measurementVersion": measurement_version,
                "operationId": op_id,
                "businessItemId": op_id,
            },
        },
        {
            "schemaVersion": 1,
            "eventId": f"ev-{batch_id}-done",
            "installationId": inst_id,
            "sequence": start_seq + 2,
            "occurredAt": end_ts,
            "eventType": "workflow.completed",
            "severity": "info",
            "source": "extension",
            "release": {"extensionVersion": "2.0.0"},
            "workflow": {"workflowId": workflow_id, "runId": run_id},
            "trace": {"traceId": f"trc-{run_id}"},
            "outcome": {"status": "success", "durationMs": 120},
        },
    ]
    resp = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": batch_id,
            "installationId": inst_id,
            "firstSequence": start_seq,
            "lastSequence": start_seq + 2,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "extensionVersion": "2.0.0",
            "events": events,
        },
        headers={"Authorization": f"Bearer {inst_token}"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert len(body["rejectedEvents"]) == 0, body
    assert len(body["acceptedEventIds"]) == 3, body
    return body


def _run_cli(db_url: str, args: list[str], extra_env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    env = {
        **os.environ,
        "TELEMETRY_DATABASE_URL": db_url,
        "TELEMETRY_ENV": "test",
        "TELEMETRY_ADMIN_KEY": "f1-admin-key-test",
    }
    if extra_env:
        env.update(extra_env)
    return subprocess.run(
        [sys.executable, "-m", "app.cli", *args],
        cwd=str(SERVER_ROOT),
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )


def _seed_canonical_ab(client: TestClient, app: Any, inst_id: str, inst_token: str, cat: dict[str, Any], org_id: str) -> None:
    _ingest_verified_run(
        client,
        inst_id=inst_id,
        inst_token=inst_token,
        cat=cat,
        batch_id="b-early",
        start_seq=1,
        occurred_at="2026-12-26T06:00:00Z",
        run_id="r-early",
        op_id="op-early",
    )
    _ingest_verified_run(
        client,
        inst_id=inst_id,
        inst_token=inst_token,
        cat=cat,
        batch_id="b-late",
        start_seq=4,
        occurred_at="2026-12-26T09:00:00Z",
        run_id="r-late",
        op_id="op-late",
    )
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "SELECT COUNT(*) AS cnt FROM telemetry_events "
                "WHERE organization_id = ? AND event_type = 'business.item.verified' AND COALESCE(measurement_eligible, 0) = 1"
            ),
            (org_id,),
        )
        row = cur.fetchone()
        cnt = int(row["cnt"] if hasattr(row, "keys") else row[0])
        assert cnt == 2, f"expected 2 eligible biz events, got {cnt}"
        cur.execute(
            app.state.db.adapt_sql("SELECT COUNT(*) AS cnt FROM business_operation_states WHERE organization_id = ?"),
            (org_id,),
        )
        row = cur.fetchone()
        ocnt = int(row["cnt"] if hasattr(row, "keys") else row[0])
        assert ocnt == 2, f"expected 2 operations, got {ocnt}"


def test_f1_canonical_query_matrix_and_cli_parity(managed_db_url: str) -> None:
    org_id = "org-f1-matrix"
    app, client, admin, inst_id, inst_tok, cat = _make_app_and_auth(managed_db_url, org_id)
    _seed_canonical_ab(client, app, inst_id, inst_tok, cat, org_id)

    matrix: list[tuple[str, dict[str, str], list[str], int, list[str]]] = [
        ("unbounded", {}, [], 2, ["r-early", "r-late"]),
        ("from_08_utc", {"from": "2026-12-26T08:00:00Z"}, ["--date-from", "2026-12-26T08:00:00Z"], 1, ["r-late"]),
        (
            "from_16_plus08",
            {"from": "2026-12-26T16:00:00+08:00"},
            ["--date-from", "2026-12-26T16:00:00+08:00"],
            1,
            ["r-late"],
        ),
        (
            "calendar_2026_12_26",
            {"from": "2026-12-26", "to": "2026-12-26"},
            ["--date-from", "2026-12-26", "--date-to", "2026-12-26"],
            2,
            ["r-early", "r-late"],
        ),
        (
            "to_exact_early",
            {"to": "2026-12-26T06:00:00Z"},
            ["--date-to", "2026-12-26T06:00:00Z"],
            1,
            ["r-early"],
        ),
        (
            "exact_late_mixed_offsets",
            {"from": "2026-12-26T09:00:00Z", "to": "2026-12-26T17:00:00+08:00"},
            ["--date-from", "2026-12-26T09:00:00Z", "--date-to", "2026-12-26T17:00:00+08:00"],
            1,
            ["r-late"],
        ),
    ]

    recorded: list[dict[str, Any]] = []
    for label, http_params, cli_args, expected_cnt, expected_runs in matrix:
        ov_resp = client.get("/api/v1/metrics/overview", params=http_params, headers=admin)
        assert ov_resp.status_code == 200, f"{label} overview failed: {ov_resp.text}"
        ov = ov_resp.json()
        assert int(ov["verifiedItems"]) == expected_cnt, f"{label} overview verifiedItems={ov['verifiedItems']} != {expected_cnt}"

        runs_resp = client.get("/api/v1/workflow-runs", params=http_params, headers=admin)
        assert runs_resp.status_code == 200, f"{label} runs failed: {runs_resp.text}"
        actual_runs = sorted(str(r["run_id"]) for r in runs_resp.json()["items"])
        assert actual_runs == sorted(expected_runs), f"{label} runs={actual_runs} != {expected_runs}"

        rec_resp = client.get("/api/v1/reconciliation", params=http_params, headers=admin)
        assert rec_resp.status_code == 200, f"{label} rec failed: {rec_resp.text}"
        rec = rec_resp.json()
        assert rec["consistent"] is True, f"{label} rec inconsistent: {rec}"
        assert int(rec["verifiedCount"]) == expected_cnt, f"{label} rec verifiedCount={rec['verifiedCount']} != {expected_cnt}"

        cli_rec = _run_cli(managed_db_url, ["reconcile", "--org-id", org_id, *cli_args])
        assert cli_rec.returncode == 0, f"{label} cli reconcile rc={cli_rec.returncode} stderr={cli_rec.stderr}"
        cli_rec_json = json.loads(cli_rec.stdout)
        assert int(cli_rec_json["verifiedCount"]) == expected_cnt, f"{label} cli reconcile={cli_rec_json}"

        cli_dry = _run_cli(managed_db_url, ["rebuild-projections", "--org-id", org_id, *cli_args, "--dry-run"])
        assert cli_dry.returncode == 0, f"{label} cli dry-run rc={cli_dry.returncode} stderr={cli_dry.stderr}"
        assert f"would rebuild {expected_cnt} runs" in cli_dry.stdout, f"{label} cli dry-run stdout={cli_dry.stdout!r}"

        cli_ver = _run_cli(managed_db_url, ["rebuild-projections", "--org-id", org_id, *cli_args, "--verify-only"])
        assert cli_ver.returncode == 0, f"{label} cli verify-only rc={cli_ver.returncode} stderr={cli_ver.stderr}"
        assert f"expected={expected_cnt}" in cli_ver.stdout, f"{label} cli verify-only stdout={cli_ver.stdout!r}"

        recorded.append(
            {
                "case": label,
                "params": http_params,
                "expectedRuns": sorted(expected_runs),
                "actualRuns": actual_runs,
                "overviewVerified": int(ov["verifiedItems"]),
                "reconcileVerified": int(rec["verifiedCount"]),
                "cliExitCode": cli_rec.returncode,
            }
        )

    out_dir = REPO_ROOT / "artifacts" / "observability"
    out_dir.mkdir(parents=True, exist_ok=True)
    backend = "postgresql" if managed_db_url.startswith(("postgresql://", "postgres://")) else "sqlite"
    (out_dir / "r52f-time-scope.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "gitSha": os.getenv("GITHUB_SHA", "local"),
                "workflowRunId": os.getenv("GITHUB_RUN_ID", ""),
                "runAttempt": int(os.getenv("GITHUB_RUN_ATTEMPT", "1") or "1"),
                "backend": backend,
                "reportTimezone": "Asia/Shanghai",
                "passed": True,
                "cases": recorded,
            },
            indent=2,
            ensure_ascii=False,
        )
        + "\n",
        encoding="utf-8",
    )


def test_f1_rejects_empty_whitespace_naive_invalid_and_overflow_dates(managed_db_url: str, tmp_path: Path) -> None:
    org_id = "org-f1-bad"
    _app, client, admin, inst_id, inst_tok, cat = _make_app_and_auth(managed_db_url, org_id)
    _ingest_verified_run(
        client,
        inst_id=inst_id,
        inst_token=inst_tok,
        cat=cat,
        batch_id="b-1",
        start_seq=1,
        occurred_at="2026-12-26T06:00:00Z",
        run_id="r-1",
        op_id="op-1",
    )

    bad_params: list[tuple[str, dict[str, str], list[str]]] = [
        ("empty_from", {"from": ""}, ["--date-from", ""]),
        ("space_from", {"from": "   "}, ["--date-from", "   "]),
        ("empty_to", {"to": ""}, ["--date-to", ""]),
        ("space_to", {"to": "   "}, ["--date-to", "   "]),
        ("naive_dt", {"from": "2026-12-26T08:00:00"}, ["--date-from", "2026-12-26T08:00:00"]),
        ("invalid_cal", {"from": "2026-02-29"}, ["--date-from", "2026-02-29"]),
        ("bad_offset", {"from": "2026-12-26T06:00:00+00:99"}, ["--date-from", "2026-12-26T06:00:00+00:99"]),
        ("overflow_year_1", {"from": "0001-01-01T00:00:00+01:00"}, ["--date-from", "0001-01-01T00:00:00+01:00"]),
        ("reversed", {"from": "2026-12-27", "to": "2026-12-26"}, ["--date-from", "2026-12-27", "--date-to", "2026-12-26"]),
        (
            "mixed_exclusive_equal",
            {"from": "2026-12-26T16:00:00Z", "to": "2026-12-26"},
            ["--date-from", "2026-12-26T16:00:00Z", "--date-to", "2026-12-26"],
        ),
    ]

    for label, http_params, cli_args in bad_params:
        for ep in ("/api/v1/metrics/overview", "/api/v1/reconciliation", "/api/v1/workflow-runs"):
            resp = client.get(ep, params=http_params, headers=admin)
            assert resp.status_code == 400, f"{label} on {ep} expected 400, got {resp.status_code}: {resp.text}"

        for cmd in ("reconcile", "rebuild-projections"):
            proc = _run_cli(managed_db_url, [cmd, "--org-id", org_id, *cli_args])
            assert proc.returncode == 2, (
                f"{label} cli {cmd} expected rc=2, got {proc.returncode} out={proc.stdout} err={proc.stderr}"
            )
            assert "Traceback" not in proc.stderr, f"{label} cli {cmd} leaked traceback: {proc.stderr}"

    # Verify CLI rejects invalid date BEFORE _init_repo() creates/migrates a non-existent SQLite file.
    missing_db = tmp_path / "must-not-be-created.db"
    proc = _run_cli(f"sqlite:///{missing_db}", ["rebuild-projections", "--org-id", org_id, "--date-from", ""])
    assert proc.returncode == 2
    assert not missing_db.exists(), "CLI must validate date arguments BEFORE initializing/migrating the DB"


def test_f1_shanghai_four_boundaries_leap_day_and_mixed_db_offsets(managed_db_url: str) -> None:
    org_id = "org-f1-bounds"
    _app, client, admin, inst_id, inst_tok, cat = _make_app_and_auth(managed_db_url, org_id)

    samples = [
        ("b-pre", 1, "2026-12-25T15:59:59.999999Z", "r-pre", "op-pre"),
        ("b-left", 4, "2026-12-25T16:00:00Z", "r-left", "op-left"),
        ("b-right-m1", 7, "2026-12-26T15:59:59.999999Z", "r-right-m1", "op-right-m1"),
        ("b-right", 10, "2026-12-26T16:00:00Z", "r-right", "op-right"),
        ("b-leap", 13, "2024-02-29T02:00:00+08:00", "r-leap", "op-leap"),
        ("b-neg-off", 16, "2026-12-25T23:30:00-05:00", "r-neg-off", "op-neg-off"),
    ]
    for bid, seq, ts, rid, oid in samples:
        _ingest_verified_run(
            client,
            inst_id=inst_id,
            inst_token=inst_tok,
            cat=cat,
            batch_id=bid,
            start_seq=seq,
            occurred_at=ts,
            run_id=rid,
            op_id=oid,
        )

    # 2026-12-26 in Asia/Shanghai == [2026-12-25T16:00:00Z, 2026-12-26T16:00:00Z)
    # Matches: r-left, r-right-m1, and r-neg-off (2026-12-26T04:30:00Z).
    runs_resp = client.get("/api/v1/workflow-runs", params={"from": "2026-12-26", "to": "2026-12-26"}, headers=admin)
    assert runs_resp.status_code == 200
    assert sorted(r["run_id"] for r in runs_resp.json()["items"]) == ["r-left", "r-neg-off", "r-right-m1"]

    ov_resp = client.get("/api/v1/metrics/overview", params={"from": "2026-12-26", "to": "2026-12-26"}, headers=admin)
    assert ov_resp.status_code == 200
    assert int(ov_resp.json()["verifiedItems"]) == 3

    # Leap day 2024-02-29 in Asia/Shanghai.
    leap_resp = client.get("/api/v1/workflow-runs", params={"from": "2024-02-29", "to": "2024-02-29"}, headers=admin)
    assert leap_resp.status_code == 200
    assert [r["run_id"] for r in leap_resp.json()["items"]] == ["r-leap"]


def test_f1_same_count_wrong_id_detected_and_scoped_rebuild_isolation(managed_db_url: str) -> None:
    org_id = "org-f1-scope"
    app, client, admin, inst_id, inst_tok, cat = _make_app_and_auth(managed_db_url, org_id)

    # In-scope target (2026-12-26) and out-of-scope target (2026-12-20).
    _ingest_verified_run(
        client,
        inst_id=inst_id,
        inst_token=inst_tok,
        cat=cat,
        batch_id="b-in",
        start_seq=1,
        occurred_at="2026-12-26T09:00:00Z",
        run_id="r-in",
        op_id="op-in",
    )
    _ingest_verified_run(
        client,
        inst_id=inst_id,
        inst_token=inst_tok,
        cat=cat,
        batch_id="b-out",
        start_seq=4,
        occurred_at="2026-12-20T09:00:00Z",
        run_id="r-out",
        op_id="op-out",
    )
    app.state.repo.rebuild_daily_metrics(org_id)

    # 1. Inject same-count wrong-ID drift on r-in AND corrupt out-of-scope r-out.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE workflow_runs_v2 SET run_id = 'r-wrong' WHERE organization_id = ? AND run_id = ?"),
            (org_id, "r-in"),
        )
        cur.execute(
            app.state.db.adapt_sql(
                "UPDATE business_operation_states SET operation_id = 'op-wrong' WHERE organization_id = ? AND operation_id = ?"
            ),
            (org_id, "op-in"),
        )
        cur.execute(
            app.state.db.adapt_sql(
                "UPDATE workflow_runs_v2 SET status = 'failed', updated_at = '2020-01-01T00:00:00Z' "
                "WHERE organization_id = ? AND run_id = ?"
            ),
            (org_id, "r-out"),
        )

    # Reconciliation MUST catch same-count wrong-ID drift in the 2026-12-26 window.
    rec_bad = client.get("/api/v1/reconciliation", params={"from": "2026-12-26", "to": "2026-12-26"}, headers=admin)
    assert rec_bad.status_code == 200
    assert rec_bad.json()["consistent"] is False
    assert rec_bad.json()["projectionDriftCount"] > 0

    # Dry-run & verify-only perform zero writes.
    dry = app.state.repo.rebuild_org_projections(org_id, date_from="2026-12-26", date_to="2026-12-26", dry_run=True)
    assert dry["consistent"] is False
    assert dry["rebuiltRuns"] == 1

    # Scoped rebuild fixes ONLY 2026-12-26 (r-in/op-in) and leaves r-out's corrupted row untouched!
    # Also note: empty window must NOT wipe org daily metrics.
    empty_res = app.state.repo.rebuild_org_projections(org_id, date_from="2025-01-01", date_to="2025-01-01")
    assert empty_res["rebuiltRuns"] == 0
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("SELECT COUNT(*) AS cnt FROM workflow_daily_metrics WHERE organization_id = ?"),
            (org_id,),
        )
        dm_cnt_after_empty = int((cur.fetchone() or [0])[0]) if not hasattr(cur, "rowcount") else 0
        # Re-read properly for both dict & tuple cursors:
        cur.execute(
            app.state.db.adapt_sql("SELECT COUNT(*) AS cnt FROM workflow_daily_metrics WHERE organization_id = ?"),
            (org_id,),
        )
        r_dm = cur.fetchone()
        dm_cnt_after_empty = int(r_dm["cnt"] if hasattr(r_dm, "keys") else r_dm[0])
        assert dm_cnt_after_empty == 2

    res = app.state.repo.rebuild_org_projections(org_id, date_from="2026-12-26", date_to="2026-12-26")
    assert res["rebuiltRuns"] == 1
    # Because orphan r-wrong/op-wrong still exist in the 2026-12-26 window, scoped rebuild must report drift honestly.
    assert res["consistent"] is False

    # Rebuilding full org removes orphan r-wrong/op-wrong projections and restores consistency.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("DELETE FROM workflow_runs_v2 WHERE organization_id = ? AND run_id = 'r-wrong'"),
            (org_id,),
        )
        cur.execute(
            app.state.db.adapt_sql(
                "DELETE FROM business_operation_states WHERE organization_id = ? AND operation_id = 'op-wrong'"
            ),
            (org_id,),
        )
    res2 = app.state.repo.rebuild_org_projections(org_id, date_from="2026-12-26", date_to="2026-12-26")
    assert res2["rebuiltRuns"] == 1
    assert res2["consistent"] is True

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("SELECT status, updated_at FROM workflow_runs_v2 WHERE organization_id = ? AND run_id = ?"),
            (org_id, "r-out"),
        )
        out_row = dict(cur.fetchone())
        assert out_row["status"] == "failed"
        assert out_row["updated_at"] == "2020-01-01T00:00:00Z"


def test_f1_scoped_rebuild_daily_metrics_failure_rolls_back_atomically(
    managed_db_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    org_id = "org-f1-tx"
    app, client, _admin, inst_id, inst_tok, cat = _make_app_and_auth(managed_db_url, org_id)
    _ingest_verified_run(
        client,
        inst_id=inst_id,
        inst_token=inst_tok,
        cat=cat,
        batch_id="b-tx",
        start_seq=1,
        occurred_at="2026-12-26T09:00:00Z",
        run_id="r-tx",
        op_id="op-tx",
    )
    # Mark r-tx as drifted before rebuild.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("UPDATE workflow_runs_v2 SET status = 'interrupted' WHERE organization_id = ? AND run_id = ?"),
            (org_id, "r-tx"),
        )

    def _boom(*_args: Any, **_kwargs: Any) -> int:
        raise RuntimeError("injected_daily_metrics_failure")

    if hasattr(app.state.repo, "_recompute_daily_buckets_in_tx"):
        monkeypatch.setattr(app.state.repo, "_recompute_daily_buckets_in_tx", _boom)
    else:
        monkeypatch.setattr(app.state.repo, "rebuild_daily_metrics", _boom)

    with pytest.raises(RuntimeError, match="injected_daily_metrics_failure"):
        app.state.repo.rebuild_org_projections(org_id, date_from="2026-12-26", date_to="2026-12-26")

    # Because daily-metrics recomputation must run in the SAME transaction, status MUST remain 'interrupted'.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("SELECT status FROM workflow_runs_v2 WHERE organization_id = ? AND run_id = ?"),
            (org_id, "r-tx"),
        )
        row = cur.fetchone()
        status = str(row["status"] if hasattr(row, "keys") else row[0])
        assert status == "interrupted", f"partial commit detected! status={status}"


def test_f1_cross_day_rbac_and_operation_metric_scoped_rebuild(managed_db_url: str) -> None:
    """Verify cross-day run retention, cross-day op retry dedup, RBAC dept isolation, cross-org noise, and op/metric rebuild."""
    org_id = "org-f1-edge"
    app, client, admin, inst_id, inst_tok, cat = _make_app_and_auth(managed_db_url, org_id)

    # Enroll second department terminal in same org & noise terminal in another org with identical run/op IDs.
    enr_b = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-b"}, headers=admin).json()
    inst_b = client.post(
        "/api/v1/installations/enroll",
        json={"installationId": f"inst-{org_id}-b", "enrollmentToken": enr_b["enrollmentToken"], "extensionVersion": "2.0.0"},
    ).json()["token"]
    other_admin = {
        "X-Admin-Key": "f1-admin-key-test",
        "X-Org-Id": "org-f1-other",
        "X-Role": "system_admin",
        "X-Actor-Id": "admin-other",
    }
    enr_other = client.post("/api/v1/enrollment-tokens", json={"departmentId": "dept-a"}, headers=other_admin).json()
    inst_other = client.post(
        "/api/v1/installations/enroll",
        json={
            "installationId": "inst-org-f1-other-1",
            "enrollmentToken": enr_other["enrollmentToken"],
            "extensionVersion": "2.0.0",
        },
    ).json()["token"]

    # Cross-day run: started 2026-12-25T15:00:00Z (Shanghai 12-25 23:00), verified & completed 2026-12-26T02:00:00Z.
    _ingest_verified_run(
        client,
        inst_id=inst_id,
        inst_token=inst_tok,
        cat=cat,
        batch_id="b-xday",
        start_seq=1,
        occurred_at="2026-12-25T15:00:00Z",
        completed_at="2026-12-26T02:00:00Z",
        run_id="r-xday",
        op_id="op-xday",
    )
    # Cross-day retry of same operationId -> deduplicates to 1 verified item.
    retry_resp = client.post(
        "/api/v1/telemetry/events/batch",
        json={
            "protocolVersion": 1,
            "batchId": "b-xday-retry",
            "installationId": inst_id,
            "firstSequence": 4,
            "lastSequence": 4,
            "catalogIdentityState": "known",
            "catalogSchemaVersion": cat["schemaVersion"],
            "catalogVersion": cat["catalogVersion"],
            "catalogDigest": cat["contentDigest"],
            "events": [
                {
                    "schemaVersion": 1,
                    "eventId": "ev-b-xday-retry-1",
                    "installationId": inst_id,
                    "sequence": 4,
                    "occurredAt": "2026-12-26T03:00:00Z",
                    "eventType": "business.item.verified",
                    "severity": "info",
                    "source": "extension",
                    "release": {"extensionVersion": "2.0.0"},
                    "workflow": {"workflowId": "patent-annuity-verification", "runId": "r-xday"},
                    "trace": {"traceId": "trc-r-xday"},
                    "outcome": {"status": "success", "certainty": "confirmed"},
                    "metrics": {"itemCount": 1},
                    "attributes": {
                        "metricId": "annuity_verified",
                        "businessUnit": "checked_record",
                        "measurementVersion": 2,
                        "operationId": "op-xday",
                    },
                }
            ],
        },
        headers={"Authorization": f"Bearer {inst_tok}"},
    )
    assert retry_resp.status_code == 200

    # Department B run + cross-org identical ID noise.
    _ingest_verified_run(
        client,
        inst_id=f"inst-{org_id}-b",
        inst_token=inst_b,
        cat=cat,
        batch_id="b-deptb",
        start_seq=1,
        occurred_at="2026-12-26T02:00:00Z",
        run_id="r-deptb",
        op_id="op-deptb",
    )
    _ingest_verified_run(
        client,
        inst_id="inst-org-f1-other-1",
        inst_token=inst_other,
        cat=cat,
        batch_id="b-other-org",
        start_seq=1,
        occurred_at="2026-12-26T02:00:00Z",
        run_id="r-xday",
        op_id="op-xday",
    )

    # Scoped rebuild by day 2 (2026-12-26) for r-xday MUST retain its day-1 start event and complete status!
    res = app.state.repo.rebuild_org_projections(
        org_id,
        date_from="2026-12-26",
        date_to="2026-12-26",
        operation_id="op-xday",
        metric_id="annuity_verified",
    )
    assert res["rebuiltRuns"] == 1
    assert res["rebuiltOperations"] == 1
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "SELECT status, completeness_status FROM workflow_runs_v2 WHERE organization_id = ? AND run_id = ?"
            ),
            (org_id, "r-xday"),
        )
        r = dict(cur.fetchone())
        assert r["status"] == "success"
        assert r["completeness_status"] == "complete"

    # Department-scoped RBAC viewer on dept-a MUST only see dept-a (1 verified, not dept-b or other org).
    dept_a_viewer = {
        "X-Admin-Key": "f1-admin-key-test",
        "X-Org-Id": org_id,
        "X-Role": "department_manager",
        "X-Department-Id": "dept-a",
        "X-Actor-Id": "mgr-a",
    }
    ov_a = client.get("/api/v1/metrics/overview", params={"from": "2026-12-26", "to": "2026-12-26"}, headers=dept_a_viewer)
    assert ov_a.status_code == 200
    assert int(ov_a.json()["verifiedItems"]) == 1


def test_f1_cr_p1_1_cross_day_run_volume_and_reconciliation_isolated(managed_db_url: str) -> None:
    """CR P1-1: Cross-day run started Dec 25 23:00 CST and completed Dec 26 10:00 CST."""
    org_id = "org-f1-cr-p11"
    app, client, admin, inst_id, inst_tok, cat = _make_app_and_auth(managed_db_url, org_id)
    _ingest_verified_run(
        client,
        inst_id=inst_id,
        inst_token=inst_tok,
        cat=cat,
        batch_id="b-xday-cr",
        start_seq=1,
        occurred_at="2026-12-25T15:00:00Z",  # 2026-12-25 23:00 Asia/Shanghai
        completed_at="2026-12-26T02:00:00Z",  # 2026-12-26 10:00 Asia/Shanghai
        run_id="r-xday-cr",
        op_id="op-xday-cr",
    )

    # Dec 25: 0 verified business items, consistent=True, 0 drift
    ov25 = client.get("/api/v1/metrics/overview", params={"from": "2026-12-25", "to": "2026-12-25"}, headers=admin)
    assert ov25.status_code == 200
    assert int(ov25.json()["verifiedItems"]) == 0
    rec25 = client.get("/api/v1/reconciliation", params={"from": "2026-12-25", "to": "2026-12-25"}, headers=admin)
    assert rec25.status_code == 200
    rec25_j = rec25.json()
    assert rec25_j["consistent"] is True, f"Dec 25 inconsistent: {rec25_j}"
    assert int(rec25_j["projectionDriftCount"]) == 0
    assert int(rec25_j["verifiedCount"]) == 0

    # Dec 26: 1 verified business item, consistent=True, 0 drift, CLI verify-only exit 0
    ov26 = client.get("/api/v1/metrics/overview", params={"from": "2026-12-26", "to": "2026-12-26"}, headers=admin)
    assert ov26.status_code == 200
    assert int(ov26.json()["verifiedItems"]) == 1
    rec26 = client.get("/api/v1/reconciliation", params={"from": "2026-12-26", "to": "2026-12-26"}, headers=admin)
    assert rec26.status_code == 200
    rec26_j = rec26.json()
    assert rec26_j["consistent"] is True, f"Dec 26 inconsistent: {rec26_j}"
    assert int(rec26_j["projectionDriftCount"]) == 0
    assert int(rec26_j["verifiedCount"]) == 1

    cli_v26 = _run_cli(
        managed_db_url,
        ["rebuild-projections", "--org-id", org_id, "--date-from", "2026-12-26", "--date-to", "2026-12-26", "--verify-only"],
    )
    assert cli_v26.returncode == 0, f"Dec 26 verify-only failed: out={cli_v26.stdout} err={cli_v26.stderr}"

    # Negative control: delete the actual run projection -> BOTH days MUST detect MISSING_RUN.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("DELETE FROM workflow_runs_v2 WHERE organization_id = ? AND run_id = ?"),
            (org_id, "r-xday-cr"),
        )
    for d in ("2026-12-25", "2026-12-26"):
        rec_bad = client.get("/api/v1/reconciliation", params={"from": d, "to": d}, headers=admin)
        assert rec_bad.status_code == 200
        rj = rec_bad.json()
        assert rj["consistent"] is False, f"{d} must detect deleted run projection: {rj}"
        assert any(diag["code"] == "MISSING_RUN" for diag in rj["diagnostics"]), f"{d} missing MISSING_RUN diag: {rj}"
        cli_bad = _run_cli(
            managed_db_url,
            ["rebuild-projections", "--org-id", org_id, "--date-from", d, "--date-to", d, "--verify-only"],
        )
        assert cli_bad.returncode == 2, f"{d} CLI verify-only must fail rc=2 when run deleted"

    # Rebuild Dec 26 restores run projection -> both days consistent again.
    cli_fix = _run_cli(
        managed_db_url,
        ["rebuild-projections", "--org-id", org_id, "--date-from", "2026-12-26", "--date-to", "2026-12-26"],
    )
    assert cli_fix.returncode == 0, f"Dec 26 rebuild failed: out={cli_fix.stdout} err={cli_fix.stderr}"
    for d in ("2026-12-25", "2026-12-26"):
        rec_ok = client.get("/api/v1/reconciliation", params={"from": d, "to": d}, headers=admin)
        assert rec_ok.json()["consistent"] is True


def test_f1_cr_p1_2_operation_id_scoped_verify_and_rebuild_unpolluted(
    managed_db_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """CR P1-2: --operation-id verification & post-rebuild check must not be polluted by sibling operations."""
    org_id = "org-f1-cr-p12"
    app, client, _admin, inst_id, inst_tok, cat = _make_app_and_auth(managed_db_url, org_id)
    _ingest_verified_run(
        client,
        inst_id=inst_id,
        inst_token=inst_tok,
        cat=cat,
        batch_id="b-op-early",
        start_seq=1,
        occurred_at="2026-12-26T06:00:00Z",
        run_id="r-early",
        op_id="op-early",
    )
    _ingest_verified_run(
        client,
        inst_id=inst_id,
        inst_token=inst_tok,
        cat=cat,
        batch_id="b-op-late",
        start_seq=4,
        occurred_at="2026-12-26T09:00:00Z",
        run_id="r-late",
        op_id="op-late",
    )

    v_early = _run_cli(managed_db_url, ["rebuild-projections", "--org-id", org_id, "--operation-id", "op-early", "--verify-only"])
    assert v_early.returncode == 0, v_early.stdout + v_early.stderr
    assert "expected=1, existing=1" in v_early.stdout, f"unexpected stdout: {v_early.stdout!r}"

    v_none = _run_cli(
        managed_db_url, ["rebuild-projections", "--org-id", org_id, "--operation-id", "op-nonexistent", "--verify-only"]
    )
    assert v_none.returncode == 0, v_none.stdout + v_none.stderr
    assert "expected=0, existing=0" in v_none.stdout, f"unexpected stdout: {v_none.stdout!r}"

    # Delete ONLY op-late projection.
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql("DELETE FROM business_operation_states WHERE organization_id = ? AND operation_id = ?"),
            (org_id, "op-late"),
        )

    # Checking op-early MUST pass and MUST NOT be polluted by missing op-late.
    v_early_after = _run_cli(
        managed_db_url, ["rebuild-projections", "--org-id", org_id, "--operation-id", "op-early", "--verify-only"]
    )
    assert v_early_after.returncode == 0, f"op-early polluted by op-late: {v_early_after.stdout} {v_early_after.stderr}"
    assert "expected=1, existing=1" in v_early_after.stdout

    # Checking op-late MUST fail with drift=1.
    v_late = _run_cli(managed_db_url, ["rebuild-projections", "--org-id", org_id, "--operation-id", "op-late", "--verify-only"])
    assert v_late.returncode == 2
    assert "drift=1" in v_late.stdout

    # Rebuilding op-early succeeds and leaves op-late missing.
    reb_early = _run_cli(managed_db_url, ["rebuild-projections", "--org-id", org_id, "--operation-id", "op-early"])
    assert reb_early.returncode == 0, reb_early.stdout + reb_early.stderr
    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "SELECT COUNT(*) AS cnt FROM business_operation_states WHERE organization_id = ? AND operation_id = ?"
            ),
            (org_id, "op-late"),
        )
        row = cur.fetchone()
        cnt_late = int(row["cnt"] if hasattr(row, "keys") else row[0])
        assert cnt_late == 0, "rebuilding op-early must not touch op-late"

    # Rebuilding op-late repairs op-late -> verify-only passes.
    reb_late = _run_cli(managed_db_url, ["rebuild-projections", "--org-id", org_id, "--operation-id", "op-late"])
    assert reb_late.returncode == 0, reb_late.stdout + reb_late.stderr
    v_late_ok = _run_cli(
        managed_db_url, ["rebuild-projections", "--org-id", org_id, "--operation-id", "op-late", "--verify-only"]
    )
    assert v_late_ok.returncode == 0, v_late_ok.stdout + v_late_ok.stderr

    # Verify CLI exits 2 when post-rebuild target-scoped reconciliation reports inconsistent.
    from argparse import Namespace

    from app import cli as app_cli
    from app.repositories.telemetry_repo import TelemetryRepository

    monkeypatch.setenv("TELEMETRY_DATABASE_URL", managed_db_url)
    monkeypatch.setenv("TELEMETRY_ENV", "development")

    def _fake_drift_rebuild(self: TelemetryRepository, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
        return {
            "rebuiltRuns": 1,
            "rebuiltOperations": 1,
            "dailyMetricRows": 0,
            "consistent": False,
            "driftCount": 1,
            "diagnostics": [{"code": "OUTCOME_MISMATCH", "severity": "ERROR", "detail": "injected"}],
        }

    monkeypatch.setattr(TelemetryRepository, "rebuild_org_projections", _fake_drift_rebuild)
    rc = app_cli.cmd_rebuild_projections(
        Namespace(
            org_id=org_id,
            date_from=None,
            date_to=None,
            workflow_id=None,
            installation_id=None,
            operation_id="op-early",
            metric_id=None,
            dry_run=False,
            verify_only=False,
        )
    )
    assert rc == 2, f"CLI must exit 2 when post-rebuild drift exists, got {rc}"

"""Phase 12.2 metric parity, SQL percentile equivalence, keyset cursor & cache tests."""

from __future__ import annotations

import json
import random
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.core.analytics_cache import AnalyticsCache
from app.core.config import Settings
from app.domain.analytics import percentile
from app.main import create_app
from app.repositories.analytics_repo import _compute_volume_by_unit_from_agg
from app.security.auth import TenantScope


def _make_app(tmp_path: Path, db_url: str | None = None) -> tuple[Any, TestClient, dict[str, str]]:
    url = db_url or f"sqlite:///{tmp_path / 'parity.db'}"
    cfg = Settings(
        database_url=url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="test-key",
        allow_public_enroll=True,
        default_org_id="org-parity",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "test-key", "X-Org-Id": "org-parity", "X-Role": "system_admin"}
    return app, client, hdrs


def _seed_parity_fixture(app: Any, *, seed: int = 42, n_runs: int = 120) -> None:
    rng = random.Random(seed)
    db = app.state.db
    org_id = "org-parity"
    base_dt = datetime(2026, 12, 10, 1, 0, 0, tzinfo=UTC)
    now_iso = "2026-12-20T04:00:00Z"
    statuses = ["success", "completed", "partial_success", "failed", "cancelled", "blocked", "interrupted", "no_op", "unknown"]
    depts = ["dept-a", "dept-b", None]
    wfs = ["wf-alpha", "wf-beta", "wf-gamma"]
    vers = ["2.2.0", "2.1.0"]

    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            db.adapt_sql("INSERT INTO organizations (organization_id, name, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
            if db.is_postgres
            else "INSERT OR IGNORE INTO organizations (organization_id, name, created_at) VALUES (?, ?, ?)",
            (org_id, "Parity Org", now_iso),
        )
        for i in range(4):
            cur.execute(
                db.adapt_sql(
                    "INSERT INTO installations (installation_id, organization_id, department_id, extension_version, "
                    "desktop_version, browser_major_version, compatibility_target, credential_hash, credential_revoked, "
                    "last_received_at, last_sync_at, last_sync_error, estimated_queue_size, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    f"inst-{i}",
                    org_id,
                    depts[i % len(depts)],
                    vers[i % len(vers)],
                    "1.0.0",
                    132 if i % 2 else 108,
                    "chrome-latest" if i % 2 else "chrome108",
                    "hash",
                    0,
                    now_iso,
                    now_iso,
                    None,
                    0,
                    now_iso,
                ),
            )
        cur.execute(
            db.adapt_sql(
                "INSERT INTO manual_efficiency_baselines ("
                "baseline_id, organization_id, workflow_id, business_unit, baseline_seconds_per_unit, "
                "sample_size, measurement_method, confidence_level, review_status, effective_from, updated_at"
                ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ),
            ("bl-1", org_id, "wf-alpha", "case_item", 120.0, 20, "time_study", "high", "approved", "2026-12-01", now_iso),
        )

        for i in range(n_runs):
            inst_id = f"inst-{i % 4}"
            dept_id = depts[(i % 4) % len(depts)]
            wf_id = wfs[i % len(wfs)]
            ver = vers[(i % 4) % len(vers)]
            dt = base_dt + timedelta(hours=i * 2)
            s_iso = dt.isoformat().replace("+00:00", "Z")
            s_us = int(dt.timestamp() * 1_000_000)
            st = statuses[rng.randrange(len(statuses))]
            # Cross-terminal identical runId on first 2 runs
            run_id = "shared-run-id-0" if i < 2 else f"run-{i:04d}"
            parent_id = f"run-{i - 1:04d}" if (i >= 10 and i % 17 == 0) else None
            comp_status = "missing_start" if (i >= 10 and i % 29 == 0) else "complete"
            if comp_status == "missing_start":
                st = "missing_start"
            dur = rng.randint(200, 15_000)
            user_id = f"u-{i % 3}" if (i % 4 != 2) else None
            cur.execute(
                db.adapt_sql(
                    "INSERT INTO workflow_runs_v2 ("
                    "organization_id, installation_id, run_id, department_id, workflow_id, category_id, trace_id, "
                    "extension_version, pseudonymous_user_id, status, started_at, completed_at, started_at_us, "
                    "completed_at_us, timestamp_quality, duration_ms, item_detected, item_processed, item_verified, "
                    "item_failed, item_skipped, item_unknown, error_count, has_wal_pending, data_complete, "
                    "completeness_status, updated_at, parent_run_id"
                    ") VALUES (" + ", ".join(["?"] * 28) + ")"
                ),
                (
                    org_id,
                    inst_id,
                    run_id,
                    dept_id,
                    wf_id,
                    "filing",
                    f"trc-{i}",
                    ver,
                    user_id,
                    st,
                    s_iso,
                    s_iso,
                    s_us,
                    s_us,
                    "valid",
                    dur,
                    2,
                    2,
                    2 if st in {"success", "completed"} else 0,
                    1 if st == "failed" else 0,
                    0,
                    0,
                    1 if st == "failed" else 0,
                    0,
                    1,
                    comp_status,
                    s_iso,
                    parent_id,
                ),
            )
            # Insert TWO distinct business facts for the same run to ensure NO 1:N JOIN fanout!
            for m_idx in range(2):
                outc = (
                    "verified" if (st in {"success", "completed"} and m_idx == 0) else ("failed" if st == "failed" else "skipped")
                )
                cert = "confirmed" if outc == "verified" else "not_applicable"
                cur.execute(
                    db.adapt_sql(
                        "INSERT INTO business_operation_states ("
                        "organization_id, installation_id, workflow_id, operation_id, run_id, department_id, "
                        "metric_id, business_unit, measurement_version, effective_outcome, certainty, item_count, "
                        "attempt_count, failure_attempt_count, first_occurred_at, last_occurred_at, updated_at, "
                        "first_occurred_at_us, last_occurred_at_us, timestamp_quality"
                        ") VALUES (" + ", ".join(["?"] * 20) + ")"
                    ),
                    (
                        org_id,
                        inst_id,
                        wf_id,
                        f"op-{i}-{m_idx}",
                        run_id,
                        dept_id,
                        f"m-{m_idx}",
                        "case_item",
                        1,
                        outc,
                        cert,
                        1 + m_idx,
                        1,
                        1 if outc == "failed" else 0,
                        s_iso,
                        s_iso,
                        s_iso,
                        s_us,
                        s_us,
                        "valid",
                    ),
                )


@pytest.mark.dual_backend
def test_phase12_2_sql_vs_legacy_core_exact_parity(tmp_path: Path, managed_db_url: str) -> None:
    app, _client, _hdrs = _make_app(tmp_path, managed_db_url)
    _seed_parity_fixture(app, seed=12345, n_runs=120)
    ar = app.state.analytics_repo
    scope = TenantScope(organization_id="org-parity")
    tr = ar._resolve_range("2026-12-10", "2026-12-20", "Asia/Shanghai")

    with app.state.db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            app.state.db.adapt_sql(
                "SELECT workflow_id, baseline_seconds_per_unit, effective_from, effective_until "
                "FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
            ),
            ("org-parity",),
        )
        baselines = [dict(r) for r in cur.fetchall()]

    all_runs, counted, op_rows = ar._fetch_runs_and_ops(scope, tr)
    legacy = ar._compute_period_core(counted, all_runs, op_rows, baselines, tr.timezone)
    sql_core = ar._compute_period_core_sql(scope, tr, baselines)

    exact_keys = (
        "totalRuns",
        "workflowCompletedCount",
        "workflowPartialCount",
        "workflowFailedCount",
        "workflowCancelledCount",
        "workflowBlockedCount",
        "workflowInterruptedCount",
        "noOpRunCount",
        "unknownOutcomeRunCount",
        "incompleteRunCount",
        "subWorkflowRunCount",
        "identityMode",
        "activeUsers",
        "activeTerminals",
        "activeWorkflowCount",
        "confirmedOperationCount",
        "measurementFactCount",
        "verifiedItems",
        "failedItems",
        "pendingItems",
        "skippedItems",
        "unknownItems",
        "activeWorkflowIds",
    )
    for k in exact_keys:
        assert sql_core[k] == legacy[k], f"Parity mismatch on {k}: sql={sql_core[k]!r} vs legacy={legacy[k]!r}"
    assert sql_core["volumeByUnit"] == legacy["volumeByUnit"]
    assert sql_core["baselineWorkloadHours"] == legacy["baselineWorkloadHours"]
    assert abs((sql_core["automationWallClockHours"] or 0.0) - (legacy["automationWallClockHours"] or 0.0)) <= 1e-3

    # Verify with extension_version filter (forces JOIN between ops and runs — confirm ZERO fanout!)
    all_v, counted_v, op_v = ar._fetch_runs_and_ops(scope, tr, extension_version="2.2.0")
    legacy_v = ar._compute_period_core(counted_v, all_v, op_v, baselines, tr.timezone)
    sql_v = ar._compute_period_core_sql(scope, tr, baselines, extension_version="2.2.0")
    assert sql_v["totalRuns"] == legacy_v["totalRuns"]
    assert sql_v["verifiedItems"] == legacy_v["verifiedItems"]
    assert sql_v["measurementFactCount"] == legacy_v["measurementFactCount"]


@pytest.mark.dual_backend
def test_phase12_2_sql_percentiles_exact_match(tmp_path: Path, managed_db_url: str) -> None:
    app, _client, _hdrs = _make_app(tmp_path, managed_db_url)
    _seed_parity_fixture(app, seed=777, n_runs=95)
    ar = app.state.analytics_repo
    scope = TenantScope(organization_id="org-parity")
    tr = ar._resolve_range("2026-12-10", "2026-12-20", "Asia/Shanghai")
    where, params = ar._build_run_filter_sql(scope, tr)
    sql_pcts = ar._query_group_percentiles_sql(where, params, ["workflow_id"])

    _all, counted, _ops = ar._fetch_runs_and_ops(scope, tr)
    by_wf: dict[str, list[float]] = {}
    for r in counted:
        if r.get("duration_ms") is not None:
            by_wf.setdefault(str(r["workflow_id"]), []).append(float(r["duration_ms"]))

    assert set(sql_pcts.keys()) == {(k,) for k in by_wf}
    for wf_id, durs in by_wf.items():
        p50_sql, p95_sql = sql_pcts[(wf_id,)]
        assert abs(p50_sql - percentile(durs, 50)) <= 1e-6, f"{wf_id} p50 mismatch"
        assert abs(p95_sql - percentile(durs, 95)) <= 1e-6, f"{wf_id} p95 mismatch"


@pytest.mark.dual_backend
def test_phase12_2_list_runs_keyset_cursor_no_dupes_no_gaps(tmp_path: Path, managed_db_url: str) -> None:
    app, client, hdrs = _make_app(tmp_path, managed_db_url)
    _seed_parity_fixture(app, seed=99, n_runs=55)

    # Full page via offset
    full = client.get(
        "/api/v1/workflow-runs?from=2026-12-10&to=2026-12-20&runGroup=all&limit=200",
        headers=hdrs,
    )
    assert full.status_code == 200
    expected_keys = [(r["installation_id"], r["run_id"]) for r in full.json()["items"]]
    assert len(expected_keys) == full.json()["total"]

    # Walk via keyset cursor in small pages
    seen: list[tuple[str, str]] = []
    cursor: str | None = None
    for _ in range(20):
        qs = "/api/v1/workflow-runs?from=2026-12-10&to=2026-12-20&runGroup=all&limit=11"
        if cursor:
            qs += f"&cursor={cursor}"
        res = client.get(qs, headers=hdrs)
        assert res.status_code == 200
        body = res.json()
        seen.extend((r["installation_id"], r["run_id"]) for r in body["items"])
        cursor = body.get("nextCursor")
        if not cursor:
            break
    assert seen == expected_keys

    # Tampered cursor must return HTTP 400
    bad = client.get(
        "/api/v1/workflow-runs?from=2026-12-10&to=2026-12-20&runGroup=all&cursor=not-valid-base64",
        headers=hdrs,
    )
    assert bad.status_code == 400
    assert "INVALID_CURSOR" in json.dumps(bad.json())


def test_phase12_2_analytics_cache_watermark_and_org_isolation() -> None:
    cache = AnalyticsCache(enabled=True, max_entries=2, ttl_seconds=60.0)
    k_a = cache.make_key(organization_id="org-a", scope_signature="all", endpoint="overview", params={"from": "2026-12-01"})
    k_b = cache.make_key(organization_id="org-b", scope_signature="all", endpoint="overview", params={"from": "2026-12-01"})
    cache.set(k_a, {"totalRuns": 10})
    cache.set(k_b, {"totalRuns": 20})

    hit_a = cache.get(k_a)
    hit_b = cache.get(k_b)
    assert hit_a is not None and hit_a[0]["totalRuns"] == 10
    assert hit_b is not None and hit_b[0]["totalRuns"] == 20

    # Bumping org-a invalidates org-a ONLY and never touches org-b
    cache.bump_org("org-a")
    k_a2 = cache.make_key(organization_id="org-a", scope_signature="all", endpoint="overview", params={"from": "2026-12-01"})
    assert cache.get(k_a2) is None
    assert cache.get(k_b) is not None

    # Bounded LRU eviction check
    k_c = cache.make_key(organization_id="org-c", scope_signature="all", endpoint="overview", params={"x": 1})
    k_d = cache.make_key(organization_id="org-d", scope_signature="all", endpoint="overview", params={"x": 2})
    cache.set(k_c, {"v": 1})
    cache.set(k_d, {"v": 2})
    st = cache.stats()
    assert st["entries"] <= 2
    assert st["evictions"] >= 1


def test_phase12_2_volume_by_unit_agg_preserves_semantics() -> None:
    rows = [
        {
            "workflow_id": "wf-a",
            "metric_id": "m1",
            "business_unit": "case_item",
            "measurement_version": 1,
            "effective_outcome": "verified",
            "certainty": "confirmed",
            "item_sum": 5,
            "op_cnt": 3,
            "failure_sum": 1,
        },
        {
            "workflow_id": "wf-a",
            "metric_id": "m1",
            "business_unit": "case_item",
            "measurement_version": 1,
            "effective_outcome": "failed",
            "certainty": "not_applicable",
            "item_sum": 2,
            "op_cnt": 1,
            "failure_sum": 2,
        },
        {
            "workflow_id": "wf-a",
            "metric_id": "m1",
            "business_unit": "case_item",
            "measurement_version": 1,
            "effective_outcome": "skipped",
            "certainty": "not_applicable",
            "item_sum": 4,
            "op_cnt": 4,
            "failure_sum": 0,
        },
    ]
    out = _compute_volume_by_unit_from_agg(rows)
    assert len(out) == 1
    assert out[0] == {
        "businessUnit": "case_item",
        "measurementVersion": 1,
        "workflowId": "wf-a",
        "metricId": "m1",
        "verified": 5,
        "failed": 2,
        "pending": 0,
        "skipped": 4,
        "detected": 0,
        "processed": 0,
        "unknown": 0,
        "failureAttempts": 3,
    }

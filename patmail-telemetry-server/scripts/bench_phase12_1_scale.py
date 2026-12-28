#!/usr/bin/env python3
"""Isolated deterministic scale benchmark for Phase 12.1 Analytics APIs.

Seeds 700 terminals, 50 workflows, 10 departments, 100,000 workflow_runs_v2 rows,
and 100,000 business_operation_states rows into an isolated temporary SQLite DB,
then measures P50/P95/max latencies across core analytics endpoints.
"""

from __future__ import annotations

import json
import os
import random
import subprocess
import sys
import tempfile
import time
import tracemalloc
from datetime import UTC, datetime, timedelta
from pathlib import Path

from fastapi.testclient import TestClient

SERVER_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = SERVER_ROOT.parent
sys.path.insert(0, str(SERVER_ROOT))

from app.core.config import Settings  # noqa: E402
from app.domain.analytics import percentile  # noqa: E402
from app.main import create_app  # noqa: E402


def _git_sha() -> str:
    env_sha = os.getenv("GITHUB_SHA", "").strip()
    if env_sha:
        return env_sha
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, text=True).strip()
    except Exception:
        return "local"


def main() -> None:
    seed = 20261228
    rng = random.Random(seed)
    n_terminals = 700
    n_departments = 10
    n_workflows = 50
    n_runs = 100_000
    org_id = "org-bench"

    with tempfile.TemporaryDirectory(prefix="patmail_p121_bench_") as td:
        db_path = Path(td) / "bench.db"
        db_url = os.getenv("BENCH_DATABASE_URL", f"sqlite:///{db_path}").strip()
        cfg = Settings(
            database_url=db_url,
            environment="test",
            allow_dev_header_auth=True,
            admin_api_key="bench-key",
            allow_public_enroll=True,
            default_org_id=org_id,
            max_batch_events=500,
            max_batch_bytes=2 * 1024 * 1024,
            max_decompressed_bytes=4 * 1024 * 1024,
            report_timezone="Asia/Shanghai",
        )
        app = create_app(cfg)
        db = app.state.db

        t_seed0 = time.perf_counter()
        base_dt = datetime(2026, 12, 1, 0, 0, 0, tzinfo=UTC)
        now_iso = "2026-12-28T04:00:00Z"
        statuses = ["success", "success", "success", "success", "partial_success", "failed", "cancelled"]
        versions = ["2.1.0", "2.1.0", "2.0.5", "2.0.0"]
        depts = [f"dept-{i:02d}" for i in range(n_departments)]
        wfs = [f"wf-{i:02d}" for i in range(n_workflows)]

        with db.transaction() as conn:
            cur = conn.cursor()
            inst_rows = []
            for i in range(n_terminals):
                d = depts[i % n_departments] if i % 15 != 0 else None
                inst_rows.append(
                    (
                        f"inst-{i:04d}",
                        org_id,
                        d,
                        versions[i % len(versions)],
                        "1.4.0",
                        132 if i % 4 else 108,
                        "chrome-latest" if i % 4 else "chrome108",
                        "hash-placeholder",
                        0,
                        now_iso,
                        now_iso,
                        None,
                        0,
                        now_iso,
                    )
                )
            cur.executemany(
                "INSERT INTO installations (installation_id, organization_id, department_id, extension_version, "
                "desktop_version, browser_major_version, compatibility_target, credential_hash, credential_revoked, "
                "last_received_at, last_sync_at, last_sync_error, estimated_queue_size, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                inst_rows,
            )

            run_batch = []
            op_batch = []
            for i in range(n_runs):
                inst_idx = i % n_terminals
                inst_id = f"inst-{inst_idx:04d}"
                dept_id = depts[inst_idx % n_departments] if inst_idx % 15 != 0 else None
                wf_id = wfs[rng.randrange(n_workflows)]
                st = statuses[rng.randrange(len(statuses))]
                ver = versions[inst_idx % len(versions)]
                day_off = rng.randrange(28)
                sec_off = rng.randrange(8 * 3600, 19 * 3600)
                started_dt = base_dt + timedelta(days=day_off, seconds=sec_off)
                started_iso = started_dt.isoformat().replace("+00:00", "Z")
                started_us = int(started_dt.timestamp() * 1_000_000)
                dur_ms = rng.randint(600, 12000)
                run_id = f"run-{i:06d}"
                err_cnt = 1 if st == "failed" else 0
                run_batch.append(
                    (
                        org_id,
                        inst_id,
                        run_id,
                        dept_id,
                        wf_id,
                        "filing",
                        f"trc-{i:06d}",
                        ver,
                        None,
                        st,
                        started_iso,
                        started_iso,
                        dur_ms,
                        started_us,
                        1 if st == "success" else 0,
                        1 if st == "failed" else 0,
                        0,
                        err_cnt,
                        0,
                        1,
                        "complete",
                        started_iso,
                    )
                )
                op_batch.append(
                    (
                        org_id,
                        inst_id,
                        wf_id,
                        f"op-{i:06d}",
                        run_id,
                        dept_id,
                        "m_verified",
                        "case_item",
                        1,
                        f"item-{i:06d}",
                        None,
                        "verified" if st == "success" else ("failed" if st == "failed" else "skipped"),
                        "confirmed",
                        1,
                        1,
                        err_cnt,
                        started_iso,
                        started_iso,
                        started_iso,
                        started_us,
                        started_us,
                    )
                )
                if len(run_batch) >= 5000:
                    cur.executemany(
                        "INSERT INTO workflow_runs_v2 (organization_id, installation_id, run_id, department_id, "
                        "workflow_id, category_id, trace_id, extension_version, pseudonymous_user_id, status, "
                        "started_at, completed_at, duration_ms, started_at_us, item_verified, item_failed, "
                        "item_unknown, error_count, has_wal_pending, data_complete, completeness_status, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        run_batch,
                    )
                    cur.executemany(
                        "INSERT INTO business_operation_states (organization_id, installation_id, workflow_id, "
                        "operation_id, run_id, department_id, metric_id, business_unit, measurement_version, "
                        "business_item_id, confirmation_id, effective_outcome, certainty, item_count, attempt_count, "
                        "failure_attempt_count, first_occurred_at, last_occurred_at, updated_at, first_occurred_at_us, "
                        "last_occurred_at_us) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        op_batch,
                    )
                    run_batch.clear()
                    op_batch.clear()
            if run_batch:
                cur.executemany(
                    "INSERT INTO workflow_runs_v2 (organization_id, installation_id, run_id, department_id, "
                    "workflow_id, category_id, trace_id, extension_version, pseudonymous_user_id, status, "
                    "started_at, completed_at, duration_ms, started_at_us, item_verified, item_failed, "
                    "item_unknown, error_count, has_wal_pending, data_complete, completeness_status, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    run_batch,
                )
                cur.executemany(
                    "INSERT INTO business_operation_states (organization_id, installation_id, workflow_id, "
                    "operation_id, run_id, department_id, metric_id, business_unit, measurement_version, "
                    "business_item_id, confirmation_id, effective_outcome, certainty, item_count, attempt_count, "
                    "failure_attempt_count, first_occurred_at, last_occurred_at, updated_at, first_occurred_at_us, "
                    "last_occurred_at_us) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    op_batch,
                )

        seed_sec = round(time.perf_counter() - t_seed0, 2)
        client = TestClient(app)
        hdrs = {"X-Admin-Key": "bench-key", "X-Org-Id": org_id, "X-Role": "system_admin"}

        endpoints = [
            ("overview_7d", "/api/v1/analytics/overview?from=2026-12-21&to=2026-12-27&comparison=previous_period"),
            ("trends_28d", "/api/v1/analytics/trends?from=2026-12-01&to=2026-12-28&granularity=day"),
            ("heatmap_28d", "/api/v1/analytics/activity-heatmap?from=2026-12-01&to=2026-12-28"),
            ("workflow_ranking_28d", "/api/v1/analytics/workflow-ranking?from=2026-12-01&to=2026-12-28&comparison=none"),
            ("departments_7d", "/api/v1/analytics/departments?from=2026-12-21&to=2026-12-27"),
            ("versions_28d", "/api/v1/analytics/versions?from=2026-12-01&to=2026-12-28"),
            ("workflow_runs_page1", "/api/v1/workflow-runs?from=2026-12-21&to=2026-12-27&runGroup=counted&limit=25"),
        ]

        results = {}
        for name, url in endpoints:
            # Warmup
            r0 = client.get(url, headers=hdrs)
            assert r0.status_code == 200, f"{name} failed: {r0.status_code} {r0.text[:200]}"
            timings_ms = []
            for _ in range(5):
                t0 = time.perf_counter()
                r = client.get(url, headers=hdrs)
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                assert r.status_code == 200
                timings_ms.append(elapsed_ms)
            # Measure peak memory in a separate untraced-latency pass so tracemalloc does not skew timings
            tracemalloc.start()
            rm = client.get(url, headers=hdrs)
            _cur, peak_mem_bytes = tracemalloc.get_traced_memory()
            tracemalloc.stop()
            assert rm.status_code == 200
            results[name] = {
                "p50Ms": round(percentile(timings_ms, 50), 1),
                "p95Ms": round(percentile(timings_ms, 95), 1),
                "maxMs": round(max(timings_ms), 1),
                "peakMemoryMb": round(peak_mem_bytes / (1024 * 1024), 2),
                "samples": len(timings_ms),
            }
            print(
                f"{name:24s} p50={results[name]['p50Ms']:7.1f}ms  p95={results[name]['p95Ms']:7.1f}ms  "
                f"max={results[name]['maxMs']:7.1f}ms  peakMem={results[name]['peakMemoryMb']:5.2f}MB"
            )

        query_plans: dict[str, list[dict[str, object]]] = {}
        if not db.is_postgres:
            from app.repositories.analytics_repo import _counted_run_sql_predicate

            pred = _counted_run_sql_predicate()
            with db.transaction() as conn:
                cur = conn.cursor()
                for qname, qsql in [
                    (
                        "trends_28d",
                        "EXPLAIN QUERY PLAN SELECT ((started_at_us / 1000000) + 28800) / 86400 AS bnum, "
                        "COUNT(*), COUNT(DISTINCT installation_id), SUM(COALESCE(duration_ms, 0)) "
                        f"FROM workflow_runs_v2 WHERE organization_id = 'org-bench' AND started_at_us >= 1796054400000000 "
                        f"AND started_at_us < 1798473600000000 AND {pred} GROUP BY bnum",
                    ),
                    (
                        "heatmap_28d",
                        "EXPLAIN QUERY PLAN SELECT ((((started_at_us / 1000000) + 28800) / 86400) + 3) % 7 AS wd, "
                        "(((started_at_us / 1000000) + 28800) / 3600) % 24 AS hr, COUNT(*) "
                        f"FROM workflow_runs_v2 WHERE organization_id = 'org-bench' AND started_at_us >= 1796054400000000 "
                        f"AND started_at_us < 1798473600000000 AND {pred} GROUP BY wd, hr",
                    ),
                ]:
                    cur.execute(qsql)
                    query_plans[qname] = [dict(row) for row in cur.fetchall()]

        out_path = REPO_ROOT / "artifacts/observability/phase12-1/performance-baseline.json"
        out_path.parent.mkdir(parents=True, exist_ok=True)
        trends_p95 = results["trends_28d"]["p95Ms"]
        heatmap_p95 = results["heatmap_28d"]["p95Ms"]
        passed = trends_p95 < 800.0 and heatmap_p95 < 800.0
        doc = {
            "schemaVersion": 1,
            "artifact": "performance-baseline",
            "gitSha": _git_sha(),
            "environment": "ci" if os.getenv("CI") else "local",
            "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "testType": "isolated_scale_benchmark",
            "fixture": f"seed={seed},terminals={n_terminals},workflows={n_workflows},runs={n_runs},ops={n_runs}",
            "inputSummary": {
                "backend": "postgresql" if db.is_postgres else "sqlite",
                "seedSeconds": seed_sec,
                "terminals": n_terminals,
                "departments": n_departments,
                "workflows": n_workflows,
                "runs": n_runs,
                "businessOperations": n_runs,
            },
            "expected": {"allEndpointsHttp200": True, "trendsP95Under800ms": True, "heatmapP95Under800ms": True},
            "actual": {"endpoints": results, "trendsP95Ms": trends_p95, "heatmapP95Ms": heatmap_p95, "queryPlans": query_plans},
            "assertionCount": len(endpoints) + 2,
            "passed": passed,
            "skipped": 0,
            "unverifiedBoundaries": [
                "scale_1m_raw_telemetry_events_not_run_locally",
                "postgresql_16_100k_scale_benchmark_pending_ci_or_dedicated_pg",
            ],
        }
        out_path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Wrote {out_path} (seed={seed_sec}s, passed={passed})")


if __name__ == "__main__":
    main()

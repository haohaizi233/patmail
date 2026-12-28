"""Reproducible query performance profiler for PatMail Phase 12.2.

Measures per-endpoint:
  - P50 / P90 / P95 / P99 / Max / Mean latency (ms)
  - SQL query count, total SQL time (ms), slowest SQL (ms), rows returned
  - Python peak memory (tracemalloc in separate pass)
  - Response payload bytes
  - EXPLAIN QUERY PLAN (SQLite) or EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) (PG)
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import subprocess
import sys
import tempfile
import threading
import time
import tracemalloc
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

SERVER_ROOT = Path(__file__).resolve().parents[2]
REPO_ROOT = SERVER_ROOT.parent
if str(SERVER_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVER_ROOT))
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from generate_dataset import PROFILES, generate_dataset  # noqa: E402

from app.core.config import Settings  # noqa: E402
from app.domain.analytics import percentile  # noqa: E402
from app.main import create_app  # noqa: E402


def _git_sha() -> str:
    env_sha = os.getenv("GITHUB_SHA", "").strip()
    if env_sha:
        return env_sha
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, text=True).strip()  # noqa: S607
    except Exception:
        return "unknown"


def _env_meta(db: Any) -> dict[str, Any]:
    db_version = "unknown"
    try:
        with db.transaction() as conn:
            cur = conn.cursor()
            cur.execute("SELECT version()" if db.is_postgres else "SELECT sqlite_version()")
            row = cur.fetchone()
            if isinstance(row, dict):
                db_version = str(next(iter(row.values())))
            elif hasattr(row, "keys"):
                db_version = str(row[0])
            else:
                db_version = str(row[0])
    except Exception:
        pass
    return {
        "os": platform.platform(),
        "python": platform.python_version(),
        "cpuCount": os.cpu_count(),
        "machine": platform.machine(),
        "backend": "postgresql" if db.is_postgres else "sqlite",
        "databaseVersion": db_version,
        "gitSha": _git_sha(),
        "capturedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
    }


class _SqlStats:
    def __init__(self) -> None:
        self.count = 0
        self.total_ms = 0.0
        self.slowest_ms = 0.0
        self.slowest_sql = ""
        self.rows_returned = 0


class _InstrumentedCursor:
    def __init__(self, inner: Any, stats: _SqlStats) -> None:
        self._inner = inner
        self._stats = stats

    def execute(self, sql: str, params: Any = None) -> Any:
        t0 = time.perf_counter()
        res = self._inner.execute(sql, params) if params is not None else self._inner.execute(sql)
        dt = (time.perf_counter() - t0) * 1000.0
        self._stats.count += 1
        self._stats.total_ms += dt
        if dt >= self._stats.slowest_ms:
            self._stats.slowest_ms = dt
            self._stats.slowest_sql = " ".join(str(sql).split())[:220]
        return res

    def fetchall(self) -> list[Any]:
        rows = self._inner.fetchall()
        self._stats.rows_returned += len(rows)
        return list(rows)

    def fetchone(self) -> Any:
        row = self._inner.fetchone()
        if row is not None:
            self._stats.rows_returned += 1
        return row

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


class _InstrumentedConn:
    def __init__(self, inner: Any, stats: _SqlStats) -> None:
        self._inner = inner
        self._stats = stats

    def cursor(self, *args: Any, **kwargs: Any) -> _InstrumentedCursor:
        return _InstrumentedCursor(self._inner.cursor(*args, **kwargs), self._stats)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


def _profile_endpoint(
    app: Any,
    db: Any,
    url: str,
    hdrs: dict[str, str],
    *,
    samples: int,
    warmup: int = 2,
) -> dict[str, Any]:
    from fastapi.testclient import TestClient

    client = TestClient(app)
    for _ in range(warmup):
        rw = client.get(url, headers=hdrs)
        assert rw.status_code == 200, f"{url} returned {rw.status_code}: {rw.text[:200]}"

    # SQL instrumentation pass (1 clean request)
    stats = _SqlStats()
    orig_tx = db.transaction

    @contextmanager
    def _wrapped_tx():
        with orig_tx() as conn:
            yield _InstrumentedConn(conn, stats)

    db.transaction = _wrapped_tx
    try:
        ri = client.get(url, headers=hdrs)
        assert ri.status_code == 200
        payload_bytes = len(ri.content)
    finally:
        db.transaction = orig_tx

    # Timed latency pass (no tracemalloc / no cursor wrapper overhead)
    timings: list[float] = []
    for _ in range(samples):
        t0 = time.perf_counter()
        r = client.get(url, headers=hdrs)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert r.status_code == 200
        timings.append(elapsed_ms)

    # Peak Python memory pass
    tracemalloc.start()
    rm = client.get(url, headers=hdrs)
    _cur, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    assert rm.status_code == 200

    p99_reliable = samples >= 20
    return {
        "url": url,
        "samples": samples,
        "warmup": warmup,
        "p50Ms": round(percentile(timings, 50), 2),
        "p90Ms": round(percentile(timings, 90), 2),
        "p95Ms": round(percentile(timings, 95), 2),
        "p99Ms": round(percentile(timings, 99), 2),
        "p99Estimated": not p99_reliable,
        "meanMs": round(sum(timings) / len(timings), 2),
        "maxMs": round(max(timings), 2),
        "sqlCount": stats.count,
        "sqlTotalMs": round(stats.total_ms, 2),
        "slowestSqlMs": round(stats.slowest_ms, 2),
        "slowestSqlSnippet": stats.slowest_sql,
        "rowsReturnedFromDb": stats.rows_returned,
        "responseBytes": payload_bytes,
        "peakMemoryMb": round(peak_bytes / (1024 * 1024), 2),
    }


def _collect_query_plans(db: Any, org_id: str) -> dict[str, Any]:
    plans: dict[str, Any] = {}
    queries = [
        (
            "overview_runs_agg",
            "SELECT COUNT(*), SUM(CASE WHEN LOWER(status) IN ('success','completed') THEN 1 ELSE 0 END) "
            "FROM workflow_runs_v2 WHERE organization_id = ? AND started_at_us >= 1797782400000000 AND started_at_us < 1798387200000000",
        ),
        (
            "workflow_ranking_agg",
            "SELECT workflow_id, COUNT(*), COUNT(DISTINCT installation_id) "
            "FROM workflow_runs_v2 WHERE organization_id = ? AND started_at_us >= 1796054400000000 AND started_at_us < 1798473600000000 "
            "GROUP BY workflow_id",
        ),
        (
            "version_comparison_agg",
            "SELECT extension_version, COUNT(*), SUM(CASE WHEN LOWER(status)='failed' THEN 1 ELSE 0 END) "
            "FROM workflow_runs_v2 WHERE organization_id = ? AND started_at_us >= 1796054400000000 AND started_at_us < 1798473600000000 "
            "GROUP BY extension_version",
        ),
        (
            "department_agg",
            "SELECT COALESCE(department_id, 'unassigned'), COUNT(*) "
            "FROM workflow_runs_v2 WHERE organization_id = ? AND started_at_us >= 1797782400000000 AND started_at_us < 1798387200000000 "
            "GROUP BY COALESCE(department_id, 'unassigned')",
        ),
        (
            "workflow_runs_page1",
            "SELECT run_id, installation_id, started_at_us FROM workflow_runs_v2 "
            "WHERE organization_id = ? AND started_at_us >= 1797782400000000 AND started_at_us < 1798387200000000 "
            "ORDER BY started_at_us DESC LIMIT 25 OFFSET 0",
        ),
    ]
    with db.transaction() as conn:
        cur = conn.cursor()
        for name, sql in queries:
            if db.is_postgres:
                cur.execute(db.adapt_sql(f"EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {sql}"), (org_id,))
                raw = cur.fetchone()
                doc = raw[0] if isinstance(raw, tuple) else next(iter(raw.values()))
                plans[name] = doc[0] if isinstance(doc, list) else doc
            else:
                cur.execute(f"EXPLAIN QUERY PLAN {sql}", (org_id,))
                plans[name] = [dict(r) for r in cur.fetchall()]
    return plans


ENDPOINTS: list[tuple[str, str, float]] = [
    ("overview_7d", "/api/v1/analytics/overview?from=2026-12-21&to=2026-12-27&comparison=previous_period", 1000.0),
    ("trends_28d", "/api/v1/analytics/trends?from=2026-12-01&to=2026-12-28&granularity=day", 500.0),
    ("heatmap_28d", "/api/v1/analytics/activity-heatmap?from=2026-12-01&to=2026-12-28", 500.0),
    (
        "workflow_ranking_28d",
        "/api/v1/analytics/workflow-ranking?from=2026-12-01&to=2026-12-28&comparison=previous_period",
        800.0,
    ),
    ("departments_7d", "/api/v1/analytics/departments?from=2026-12-21&to=2026-12-27", 800.0),
    ("versions_28d", "/api/v1/analytics/versions?from=2026-12-01&to=2026-12-28", 1500.0),
    ("workflow_runs_page1", "/api/v1/workflow-runs?from=2026-12-21&to=2026-12-27&runGroup=counted&limit=25", 500.0),
]


def _run_http_spot_check(app: Any, hdrs: dict[str, str]) -> dict[str, Any]:
    import socket

    import httpx
    import uvicorn

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    t = threading.Thread(target=server.run, daemon=True)
    t.start()
    for _ in range(50):
        if server.started:
            break
        time.sleep(0.1)
    results: dict[str, Any] = {}
    try:
        with httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=30.0) as client:
            for name, url, _target in ENDPOINTS:
                times = []
                for _ in range(5):
                    t0 = time.perf_counter()
                    r = client.get(url, headers=hdrs)
                    elapsed_ms = (time.perf_counter() - t0) * 1000.0
                    assert r.status_code == 200
                    times.append(elapsed_ms)
                results[name] = {"p50Ms": round(percentile(times, 50), 2), "p95Ms": round(percentile(times, 95), 2)}
    finally:
        server.should_exit = True
        t.join(timeout=5)
    return results


def main() -> None:
    parser = argparse.ArgumentParser(description="Benchmark Phase 12.2 analytics queries")
    parser.add_argument("--profile", choices=sorted(PROFILES.keys()), default="enterprise")
    parser.add_argument("--samples", type=int, default=10)
    parser.add_argument("--warmup", type=int, default=2)
    parser.add_argument("--seed", type=int, default=20261228)
    parser.add_argument("--max-raw-events", type=int, default=0)
    parser.add_argument("--database-url", default="")
    parser.add_argument("--http-check", action="store_true")
    parser.add_argument("--no-cache", action="store_true", help="Disable analytics cache to measure raw SQL performance")
    parser.add_argument("--fail-on-miss", action="store_true", help="Exit non-zero if any endpoint misses its P95 target")
    parser.add_argument("--out", required=True)
    parser.add_argument("--plan-out", default="")
    parser.add_argument("--label", default="benchmark")
    args = parser.parse_args()

    prof = PROFILES[args.profile]
    hdrs = {"X-Admin-Key": "bench-key", "X-Org-Id": "org-bench", "X-Role": "system_admin"}

    def _run_with_url(db_url: str) -> dict[str, Any]:
        cfg = Settings(
            database_url=db_url,
            environment="test",
            allow_dev_header_auth=True,
            admin_api_key="bench-key",
            allow_public_enroll=True,
            default_org_id="org-bench",
            max_batch_events=500,
            max_batch_bytes=2 * 1024 * 1024,
            max_decompressed_bytes=4 * 1024 * 1024,
            report_timezone="Asia/Shanghai",
            analytics_cache_enabled=not args.no_cache,
        )
        app = create_app(cfg)
        db = app.state.db
        t_seed = time.perf_counter()
        truth = generate_dataset(
            db=db,
            profile_name=args.profile,
            seed=args.seed,
            include_raw_events=args.max_raw_events > 0,
            max_raw_events_override=args.max_raw_events if args.max_raw_events > 0 else None,
        )
        seed_sec = round(time.perf_counter() - t_seed, 2)
        env = _env_meta(db)
        endpoints_out: dict[str, Any] = {}
        targets_met = 0
        for name, url, target_ms in ENDPOINTS:
            m = _profile_endpoint(app, db, url, hdrs, samples=args.samples, warmup=args.warmup)
            m["targetP95Ms"] = target_ms
            m["targetMet"] = m["p95Ms"] <= target_ms
            if m["targetMet"]:
                targets_met += 1
            endpoints_out[name] = m
            print(
                f"[{args.label}] {name:22s} p50={m['p50Ms']:7.1f}ms p95={m['p95Ms']:7.1f}ms "
                f"sql={m['sqlCount']:2d} rows={m['rowsReturnedFromDb']:7d} mem={m['peakMemoryMb']:6.2f}MB "
                f"target={target_ms:.0f}ms {'OK' if m['targetMet'] else 'OVER'}"
            )
        plans = _collect_query_plans(db, "org-bench")
        http_spot = _run_http_spot_check(app, hdrs) if args.http_check else None
        return {
            "schemaVersion": 2,
            "gitSha": env["gitSha"],
            "generatedAt": env["capturedAt"],
            "environment": env,
            "label": args.label,
            "testType": "isolated_query_benchmark",
            "dataset": {
                "profile": args.profile,
                "terminals": prof.terminals,
                "departments": prof.departments,
                "workflows": prof.workflows,
                "runs": prof.runs,
                "rawEvents": truth["rawEventsInserted"],
                "seedSeconds": seed_sec,
            },
            "seed": args.seed,
            "inputSummary": {
                "backend": env["backend"],
                "samples": args.samples,
                "warmup": args.warmup,
                "targetsMet": targets_met,
                "targetsTotal": len(ENDPOINTS),
            },
            "expected": {name: {"p95MsMax": target} for name, _url, target in ENDPOINTS},
            "actual": {
                "endpoints": endpoints_out,
                "httpSpotCheck": http_spot,
                "targetsMet": targets_met,
                "targetsTotal": len(ENDPOINTS),
            },
            "assertionCount": len(ENDPOINTS),
            "durationMs": round(sum(v["meanMs"] for v in endpoints_out.values()), 1),
            "status": "PASS" if targets_met == len(ENDPOINTS) else "PARTIAL",
            "passed": targets_met == len(ENDPOINTS),
            "skipped": 0,
            "unverifiedBoundaries": ["production_network_latency_not_simulated"],
            "_plans": plans,
        }

    if args.database_url:
        doc = _run_with_url(args.database_url)
    else:
        with tempfile.TemporaryDirectory(prefix="patmail_p122_bench_") as td:
            doc = _run_with_url(f"sqlite:///{Path(td) / 'bench.db'}")

    plans = doc.pop("_plans")
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    if args.plan_out:
        plan_path = Path(args.plan_out)
        plan_path.parent.mkdir(parents=True, exist_ok=True)
        plan_path.write_text(
            json.dumps(
                {
                    "schemaVersion": 2,
                    "gitSha": doc["gitSha"],
                    "generatedAt": doc["generatedAt"],
                    "environment": doc["environment"],
                    "testType": "query_plan_inspection",
                    "dataset": doc["dataset"],
                    "seed": doc["seed"],
                    "inputSummary": {"planCount": len(plans)},
                    "expected": {"allPlansCaptured": True},
                    "actual": {"plans": plans},
                    "assertionCount": len(plans),
                    "durationMs": 0,
                    "status": "PASS",
                    "passed": len(plans) > 0,
                    "skipped": 0,
                    "unverifiedBoundaries": [],
                },
                indent=2,
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )
    print(f"Wrote {out_path} (targetsMet={doc['actual']['targetsMet']}/{doc['actual']['targetsTotal']})")
    if args.fail_on_miss and not doc["passed"]:
        sys.exit(1)


if __name__ == "__main__":
    main()

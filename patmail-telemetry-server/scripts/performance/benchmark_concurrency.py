"""Concurrent mixed dashboard query benchmark against real local uvicorn HTTP server."""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import uvicorn

SERVER_ROOT = Path(__file__).resolve().parents[2]
REPO_ROOT = SERVER_ROOT.parent
if str(SERVER_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVER_ROOT))
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from generate_dataset import generate_dataset  # noqa: E402

from app.core.config import Settings  # noqa: E402
from app.domain.analytics import percentile  # noqa: E402
from app.main import create_app  # noqa: E402

MIXED_URLS = [
    "/api/v1/analytics/overview?from=2026-12-21&to=2026-12-27&comparison=previous_period",
    "/api/v1/analytics/trends?from=2026-12-01&to=2026-12-28&granularity=day",
    "/api/v1/analytics/activity-heatmap?from=2026-12-01&to=2026-12-28",
    "/api/v1/analytics/workflow-ranking?from=2026-12-01&to=2026-12-28&comparison=none",
    "/api/v1/analytics/departments?from=2026-12-21&to=2026-12-27",
    "/api/v1/workflow-runs?from=2026-12-21&to=2026-12-27&runGroup=counted&limit=25",
    "/api/v1/analytics/versions?from=2026-12-01&to=2026-12-28",
]


def _git_sha() -> str:
    env_sha = os.getenv("GITHUB_SHA", "").strip()
    if env_sha:
        return env_sha
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, text=True).strip()  # noqa: S607
    except Exception:
        return "unknown"


def _run_concurrent_queries(
    *,
    database_url: str,
    profile: str,
    levels: list[int],
    requests_per_level: int,
    seed: int = 20261228,
) -> dict[str, Any]:
    cfg = Settings(
        database_url=database_url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="bench-key",
        allow_public_enroll=True,
        default_org_id="org-bench",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    generate_dataset(db=app.state.db, profile_name=profile, seed=seed, include_raw_events=False)
    hdrs = {"X-Admin-Key": "bench-key", "X-Org-Id": "org-bench", "X-Role": "system_admin"}

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    t = threading.Thread(target=server.run, daemon=True)
    t.start()
    for _ in range(50):
        if server.started:
            break
        time.sleep(0.1)

    base = f"http://127.0.0.1:{port}"
    level_results: list[dict[str, Any]] = []
    total_errors = 0
    try:
        with httpx.Client(base_url=base, timeout=30.0) as client:
            # Warmup
            client.get(MIXED_URLS[0], headers=hdrs)
            for conc in levels:
                n_req = max(conc, requests_per_level)
                latencies: list[float] = []
                errs = 0
                t0 = time.perf_counter()

                def _one(idx: int) -> tuple[float, bool]:
                    url = MIXED_URLS[idx % len(MIXED_URLS)]
                    rt0 = time.perf_counter()
                    try:
                        resp = client.get(url, headers=hdrs)
                        ok = resp.status_code == 200
                    except Exception:
                        ok = False
                    return (time.perf_counter() - rt0) * 1000.0, ok

                with concurrent.futures.ThreadPoolExecutor(max_workers=conc) as pool:
                    for ms, ok in pool.map(_one, range(n_req)):
                        latencies.append(ms)
                        if not ok:
                            errs += 1
                elapsed = max(0.001, time.perf_counter() - t0)
                hz_t0 = time.perf_counter()
                hz = client.get("/healthz")
                hz_ms = round((time.perf_counter() - hz_t0) * 1000.0, 2)
                total_errors += errs
                rec = {
                    "concurrency": conc,
                    "requests": n_req,
                    "errors": errs,
                    "errorRate": round(errs / n_req, 4),
                    "throughputRps": round(n_req / elapsed, 2),
                    "p50Ms": round(percentile(latencies, 50), 1),
                    "p95Ms": round(percentile(latencies, 95), 1),
                    "p99Ms": round(percentile(latencies, 99), 1),
                    "healthzMs": hz_ms,
                    "healthzOk": hz.status_code == 200,
                }
                level_results.append(rec)
                print(
                    f"[conc={conc:2d}] rps={rec['throughputRps']:6.2f} p50={rec['p50Ms']:6.1f}ms "
                    f"p95={rec['p95Ms']:6.1f}ms err={errs} healthz={hz_ms}ms"
                )
        pool_info = app.state.db.pool_stats()
    finally:
        server.should_exit = True
        t.join(timeout=5)
        app.state.db.close_pool()

    return {
        "schemaVersion": 2,
        "gitSha": _git_sha(),
        "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "environment": {"backend": "postgresql" if database_url.startswith("postgres") else "sqlite"},
        "testType": "concurrent_http_queries",
        "dataset": {"profile": profile},
        "seed": seed,
        "inputSummary": {"levels": levels, "requestsPerLevel": requests_per_level},
        "expected": {"zeroErrors": True, "healthzAlwaysOk": True},
        "actual": {"levels": level_results, "totalErrors": total_errors, "poolStats": pool_info},
        "assertionCount": len(levels) * 2,
        "durationMs": round(sum(r["p50Ms"] for r in level_results), 1),
        "status": "PASS" if total_errors == 0 and all(r["healthzOk"] for r in level_results) else "FAIL",
        "passed": total_errors == 0 and all(r["healthzOk"] for r in level_results),
        "skipped": 0,
        "unverifiedBoundaries": ["single_host_loopback_http"],
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--profile", default="department")
    parser.add_argument("--database-url", default="")
    parser.add_argument("--levels", default="1,5,10,20,50")
    parser.add_argument("--requests", type=int, default=40)
    parser.add_argument("--out", default="artifacts/observability/phase12-2/08-concurrent-queries.json")
    args = parser.parse_args()
    levels = [int(x.strip()) for x in args.levels.split(",") if x.strip()]

    if args.database_url:
        doc = _run_concurrent_queries(
            database_url=args.database_url, profile=args.profile, levels=levels, requests_per_level=args.requests
        )
    else:
        with tempfile.TemporaryDirectory(prefix="patmail_p122_conc_") as td:
            doc = _run_concurrent_queries(
                database_url=f"sqlite:///{Path(td) / 'conc.db'}",
                profile=args.profile,
                levels=levels,
                requests_per_level=args.requests,
            )
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Wrote {out} (passed={doc['passed']})")


if __name__ == "__main__":
    main()

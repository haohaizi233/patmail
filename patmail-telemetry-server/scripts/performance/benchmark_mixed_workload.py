"""Mixed read/write workload benchmark: concurrent batch ingestion + dashboard queries."""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

SERVER_ROOT = Path(__file__).resolve().parents[2]
REPO_ROOT = SERVER_ROOT.parent
if str(SERVER_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVER_ROOT))
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from benchmark_ingestion import _make_batch  # noqa: E402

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


def run_mixed_workload(database_url: str, *, writers: int = 4, readers: int = 4, batches_per_writer: int = 5) -> dict[str, Any]:
    cfg = Settings(
        database_url=database_url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="bench-key",
        allow_public_enroll=True,
        default_org_id="org-mixed",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "bench-key", "X-Org-Id": "org-mixed", "X-Role": "system_admin"}

    writer_tokens: list[tuple[str, str]] = []
    for i in range(writers):
        enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": f"dept-{i % 3}"}, headers=hdrs)
        iid = f"inst-mix-{i:02d}"
        resp = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": iid, "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "2.2.0"},
        )
        writer_tokens.append((iid, resp.json()["token"]))

    base_dt = datetime(2026, 12, 27, 3, 0, 0, tzinfo=UTC)
    read_urls = [
        "/api/v1/analytics/overview?from=2026-12-27&to=2026-12-27&comparison=previous_period",
        "/api/v1/analytics/workflow-ranking?from=2026-12-27&to=2026-12-27",
        "/api/v1/workflow-runs?from=2026-12-27&to=2026-12-27&runGroup=counted&limit=25",
    ]
    write_lat: list[float] = []
    read_lat: list[float] = []
    write_errs = 0
    read_errs = 0
    t0 = time.perf_counter()

    def _writer_task(idx: int) -> tuple[list[float], int]:
        iid, tok = writer_tokens[idx]
        lats: list[float] = []
        errs = 0
        for b in range(batches_per_writer):
            batch = _make_batch(iid, b, base_dt + timedelta(minutes=b), 20)
            bt0 = time.perf_counter()
            r = client.post("/api/v1/telemetry/events/batch", json=batch, headers={"Authorization": f"Bearer {tok}"})
            lats.append((time.perf_counter() - bt0) * 1000.0)
            if r.status_code != 200:
                errs += 1
        return lats, errs

    def _reader_task(idx: int) -> tuple[list[float], int]:
        lats: list[float] = []
        errs = 0
        for step in range(batches_per_writer * 2):
            url = read_urls[(idx + step) % len(read_urls)]
            rt0 = time.perf_counter()
            r = client.get(url, headers=hdrs)
            lats.append((time.perf_counter() - rt0) * 1000.0)
            if r.status_code != 200:
                errs += 1
        return lats, errs

    with concurrent.futures.ThreadPoolExecutor(max_workers=writers + readers) as pool:
        wfuts = [pool.submit(_writer_task, i) for i in range(writers)]
        rfuts = [pool.submit(_reader_task, i) for i in range(readers)]
        for f in wfuts:
            ls, e = f.result()
            write_lat.extend(ls)
            write_errs += e
        for f in rfuts:
            ls, e = f.result()
            read_lat.extend(ls)
            read_errs += e

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    rec = client.get("/api/v1/reconciliation?from=2026-12-27&to=2026-12-27", headers=hdrs).json()
    expected_runs = writers * batches_per_writer * 10
    passed = write_errs == 0 and read_errs == 0 and rec.get("consistent") is True and rec.get("runCount") == expected_runs
    app.state.db.close_pool()
    return {
        "schemaVersion": 2,
        "gitSha": _git_sha(),
        "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "environment": {"backend": "postgresql" if database_url.startswith("postgres") else "sqlite"},
        "testType": "mixed_read_write_workload",
        "dataset": {"writers": writers, "readers": readers, "batchesPerWriter": batches_per_writer},
        "seed": 0,
        "inputSummary": {"expectedRuns": expected_runs},
        "expected": {"zeroWriteErrors": True, "zeroReadErrors": True, "reconciliationConsistent": True},
        "actual": {
            "writeErrors": write_errs,
            "readErrors": read_errs,
            "writeP95Ms": round(percentile(write_lat, 95), 1),
            "readP95Ms": round(percentile(read_lat, 95), 1),
            "reconciliationConsistent": rec.get("consistent"),
            "reconciledRuns": rec.get("runCount"),
        },
        "assertionCount": 4,
        "durationMs": round(elapsed_ms, 1),
        "status": "PASS" if passed else "FAIL",
        "passed": passed,
        "skipped": 0,
        "unverifiedBoundaries": [],
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--database-url", default="")
    parser.add_argument("--out", default="artifacts/observability/phase12-2/10-mixed-workload.json")
    args = parser.parse_args()
    if args.database_url:
        doc = run_mixed_workload(args.database_url)
    else:
        with tempfile.TemporaryDirectory(prefix="patmail_p122_mix_") as td:
            doc = run_mixed_workload(f"sqlite:///{Path(td) / 'mix.db'}")
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(doc["actual"], indent=2))


if __name__ == "__main__":
    main()

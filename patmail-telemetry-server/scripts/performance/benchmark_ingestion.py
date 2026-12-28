"""700-terminal ingestion & ACK-loss replay benchmark against isolated telemetry server."""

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


def _make_batch(
    inst_id: str, idx: int, base_dt: datetime, events_per_batch: int, dup_batch_id: str | None = None
) -> dict[str, Any]:
    events = []
    for s in range(events_per_batch):
        ev_t = "workflow.started" if s % 2 == 0 else "workflow.completed"
        run_id = f"run-{inst_id}-{idx}-{s // 2}"
        occ = (base_dt + timedelta(seconds=s * 2)).isoformat().replace("+00:00", "Z")
        events.append(
            {
                "schemaVersion": 1,
                "eventId": f"ev-{inst_id}-{idx}-{s}",
                "installationId": inst_id,
                "sequence": idx * events_per_batch + s + 1,
                "occurredAt": occ,
                "eventType": ev_t,
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.2.0"},
                "workflow": {"workflowId": "hague", "categoryId": "filing", "runId": run_id, "attemptId": "att-1"},
                "trace": {"traceId": f"trc-{run_id}"},
                "outcome": {"status": "started" if s % 2 == 0 else "success", **({} if s % 2 == 0 else {"durationMs": 1200})},
            }
        )
    return {
        "protocolVersion": 1,
        "batchId": dup_batch_id or f"batch-{inst_id}-{idx}",
        "installationId": inst_id,
        "firstSequence": idx * events_per_batch + 1,
        "lastSequence": (idx + 1) * events_per_batch,
        "events": events,
    }


def run_ingestion_benchmark(
    *,
    database_url: str,
    terminals: int = 100,
    events_per_batch: int = 20,
    workers: int = 8,
) -> dict[str, Any]:
    cfg = Settings(
        database_url=database_url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="bench-key",
        allow_public_enroll=True,
        default_org_id="org-ingest",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "bench-key", "X-Org-Id": "org-ingest", "X-Role": "system_admin"}

    # Enroll terminals
    tokens: list[tuple[str, str]] = []
    for i in range(terminals):
        enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": f"dept-{i % 5}"}, headers=hdrs)
        assert enr.status_code == 200
        inst_id = f"inst-ing-{i:04d}"
        resp = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": inst_id, "enrollmentToken": enr.json()["enrollmentToken"], "extensionVersion": "2.2.0"},
        )
        assert resp.status_code == 200
        tokens.append((inst_id, resp.json()["token"]))

    base_dt = datetime(2026, 12, 27, 2, 0, 0, tzinfo=UTC)
    latencies: list[float] = []
    accepted_total = 0
    errors = 0

    def _upload(item: tuple[str, str]) -> tuple[float, int, bool]:
        iid, tok = item
        batch = _make_batch(iid, 0, base_dt, events_per_batch)
        t0 = time.perf_counter()
        r = client.post("/api/v1/telemetry/events/batch", json=batch, headers={"Authorization": f"Bearer {tok}"})
        dt = (time.perf_counter() - t0) * 1000.0
        if r.status_code != 200:
            return dt, 0, False
        body = r.json()
        return dt, len(body.get("acceptedEventIds") or []), True

    t_start = time.perf_counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        for dt, acc, ok in pool.map(_upload, tokens):
            latencies.append(dt)
            accepted_total += acc
            if not ok:
                errors += 1
    total_sec = max(0.001, time.perf_counter() - t_start)

    # Scenario E: ACK-loss duplicate replay on first 10 terminals
    replay_dups = 0
    replay_acc = 0
    for iid, tok in tokens[: min(10, len(tokens))]:
        batch = _make_batch(iid, 0, base_dt, events_per_batch)
        rr = client.post("/api/v1/telemetry/events/batch", json=batch, headers={"Authorization": f"Bearer {tok}"})
        assert rr.status_code == 200
        body = rr.json()
        replay_acc += len(body.get("acceptedEventIds") or [])
        replay_dups += len(body.get("duplicateEventIds") or [])

    rec = client.get("/api/v1/reconciliation?from=2026-12-27&to=2026-12-27", headers=hdrs).json()
    expected_events = terminals * events_per_batch
    expected_runs = terminals * (events_per_batch // 2)
    passed = (
        errors == 0
        and accepted_total == expected_events
        and replay_acc == 0
        and replay_dups == min(10, len(tokens)) * events_per_batch
        and rec.get("consistent") is True
        and rec.get("runCount") == expected_runs
    )
    app.state.db.close_pool()
    return {
        "schemaVersion": 2,
        "gitSha": _git_sha(),
        "generatedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "environment": {"backend": "postgresql" if database_url.startswith("postgres") else "sqlite"},
        "testType": "ingestion_and_replay_benchmark",
        "dataset": {"terminals": terminals, "eventsPerBatch": events_per_batch, "workers": workers},
        "seed": 0,
        "inputSummary": {"expectedEvents": expected_events, "expectedRuns": expected_runs},
        "expected": {"zeroErrors": True, "zeroLostEvents": True, "replayZeroNewAccepted": True, "reconciliationConsistent": True},
        "actual": {
            "acceptedEvents": accepted_total,
            "errors": errors,
            "eventsPerSecond": round(accepted_total / total_sec, 1),
            "batchP50Ms": round(percentile(latencies, 50), 1),
            "batchP95Ms": round(percentile(latencies, 95), 1),
            "replayNewAccepted": replay_acc,
            "replayDuplicatesDetected": replay_dups,
            "reconciliationConsistent": rec.get("consistent"),
            "reconciledRuns": rec.get("runCount"),
        },
        "assertionCount": 5,
        "durationMs": round(total_sec * 1000.0, 1),
        "status": "PASS" if passed else "FAIL",
        "passed": passed,
        "skipped": 0,
        "unverifiedBoundaries": ["in_process_testclient_no_tls_proxy"],
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--database-url", default="")
    parser.add_argument("--terminals", type=int, default=100)
    parser.add_argument("--events-per-batch", type=int, default=20)
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--out", default="artifacts/observability/phase12-2/09-ingestion-throughput.json")
    args = parser.parse_args()

    if args.database_url:
        doc = run_ingestion_benchmark(
            database_url=args.database_url,
            terminals=args.terminals,
            events_per_batch=args.events_per_batch,
            workers=args.workers,
        )
    else:
        with tempfile.TemporaryDirectory(prefix="patmail_p122_ing_") as td:
            doc = run_ingestion_benchmark(
                database_url=f"sqlite:///{Path(td) / 'ing.db'}",
                terminals=args.terminals,
                events_per_batch=args.events_per_batch,
                workers=args.workers,
            )
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps(doc["actual"], indent=2))


if __name__ == "__main__":
    main()

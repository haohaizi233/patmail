"""Phase 12.3 W6 benchmark: window-coverage scaling (5/100/700 devices x 7 windows) + concurrent write mix."""

from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import time
import tracemalloc
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

REPO_SERVER_DIR = Path(__file__).resolve().parents[2]
if str(REPO_SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(REPO_SERVER_DIR))

from fastapi.testclient import TestClient  # noqa: E402

from app.core.config import Settings  # noqa: E402
from app.domain.timestamps import parse_rfc3339_utc  # noqa: E402
from app.main import create_app  # noqa: E402
from app.security.auth import hash_credential  # noqa: E402


def _pct(vals: list[float], p: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    idx = min(len(s) - 1, max(0, int(round((p / 100.0) * (len(s) - 1)))))
    return round(s[idx], 2)


def run_benchmark(database_url: str, *, out_path: Path, samples: int = 10) -> dict[str, Any]:
    cfg = Settings(
        database_url=database_url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="bench-key",
        allow_public_enroll=True,
        default_org_id="org-p123-bench",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone="Asia/Shanghai",
    )
    app = create_app(cfg)
    client = TestClient(app)
    hdrs = {"X-Admin-Key": "bench-key", "X-Org-Id": "org-p123-bench", "X-Role": "system_admin"}
    tz = ZoneInfo("Asia/Shanghai")
    now_local = datetime.now(UTC).astimezone(tz)
    base_date = now_local.date() if now_local.hour >= 14 else (now_local.date() - timedelta(days=1))

    # Seed 700 installations + 7 windows of batches & receipts (mix of business + empty)
    db = app.state.db
    inst_tokens: list[tuple[str, str]] = []
    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            db.adapt_sql("INSERT INTO organizations (organization_id, name, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING"),
            ("org-p123-bench", "Bench Org", "2026-12-01T00:00:00Z"),
        )
        for i in range(700):
            iid = f"bench-inst-{i:04d}"
            raw_tok = f"tok-{i:04d}-bench"
            inst_tokens.append((iid, raw_tok))
            cur.execute(
                db.adapt_sql(
                    "INSERT INTO installations (installation_id, organization_id, department_id, extension_version, "
                    "credential_hash, credential_revoked, created_at) VALUES (?, ?, ?, '2.3.0', ?, 0, '2026-12-01T00:00:00Z')"
                ),
                (iid, "org-p123-bench", f"dept-{i % 10}", hash_credential(raw_tok)),
            )
            for d in range(7):
                day = base_date - timedelta(days=d)
                d_str = day.isoformat()
                ts_b = datetime(day.year, day.month, day.day, 12, 10 + (i % 40), tzinfo=tz).astimezone(UTC)
                ts_s = ts_b + timedelta(seconds=5)
                b_iso = ts_b.isoformat().replace("+00:00", "Z")
                s_iso = ts_s.isoformat().replace("+00:00", "Z")
                _, _, b_us = parse_rfc3339_utc(b_iso)
                _, _, s_us = parse_rfc3339_utc(s_iso)
                sid = f"bsess-{i:04d}-{d_str}"
                if i % 3 == 0:
                    # empty check
                    cur.execute(
                        db.adapt_sql(
                            "INSERT INTO telemetry_sync_sessions ("
                            "organization_id, installation_id, sync_session_id, trigger, root_trigger, "
                            "window_date, window_start, window_end, window_timezone, "
                            "cohort_target_count, cohort_acked_count, cohort_pending_count, "
                            "pending_count, in_flight_count, queue_snapshot_stage, queue_state, "
                            "result, received_at, received_at_us"
                            ") VALUES (?, ?, ?, 'scheduled', 'scheduled', ?, '12:00', '14:00', 'Asia/Shanghai', "
                            "0, 0, 0, 0, 0, 'after_ack_commit', 'drained', 'empty', ?, ?)"
                        ),
                        ("org-p123-bench", iid, sid, d_str, s_iso, s_us),
                    )
                else:
                    cur.execute(
                        db.adapt_sql(
                            "INSERT INTO telemetry_batches ("
                            "batch_id, organization_id, installation_id, first_sequence, last_sequence, "
                            "event_count, accepted_count, duplicate_count, rejected_count, "
                            "sync_trigger, root_trigger, sync_session_id, cohort_high_water_seq, "
                            "received_at, received_at_us"
                            ") VALUES (?, ?, ?, 1, 2, 2, 2, 0, 0, 'scheduled', 'scheduled', ?, 2, ?, ?)"
                        ),
                        (f"bb-{i:04d}-{d_str}", "org-p123-bench", iid, sid, b_iso, b_us),
                    )
                    cur.execute(
                        db.adapt_sql(
                            "INSERT INTO telemetry_sync_sessions ("
                            "organization_id, installation_id, sync_session_id, trigger, root_trigger, "
                            "window_date, window_start, window_end, window_timezone, cohort_high_water_seq, "
                            "cohort_target_count, cohort_acked_count, cohort_pending_count, "
                            "pending_count, in_flight_count, queue_snapshot_stage, queue_state, "
                            "result, received_at, received_at_us"
                            ") VALUES (?, ?, ?, 'scheduled', 'scheduled', ?, '12:00', '14:00', 'Asia/Shanghai', 2, "
                            "2, 2, 0, 0, 0, 'after_ack_commit', 'drained', 'synced', ?, ?)"
                        ),
                        ("org-p123-bench", iid, sid, d_str, s_iso, s_us),
                    )

    # 1. Window coverage latency across 5 / 100 / 700 devices (via department subsets + full org)
    coverage_results: dict[str, Any] = {}
    for label, params in (
        ("single_dept_70_dev_7d", {"date": base_date.isoformat(), "days": 7, "departmentId": "dept-0"}),
        ("full_700_dev_1d", {"date": base_date.isoformat(), "days": 1}),
        ("full_700_dev_7d", {"date": base_date.isoformat(), "days": 7}),
    ):
        # Warmup
        _ = client.get("/api/v1/analytics/window-coverage", params=params, headers=hdrs)
        times: list[float] = []
        tracemalloc.start()
        for _ in range(samples):
            t0 = time.perf_counter()
            r = client.get("/api/v1/analytics/window-coverage", params=params, headers=hdrs)
            times.append((time.perf_counter() - t0) * 1000.0)
            assert r.status_code == 200
        _, peak_bytes = tracemalloc.get_traced_memory()
        tracemalloc.stop()
        coverage_results[label] = {
            "samples": samples,
            "rosterCount": r.json()["rosterCount"],
            "p50Ms": _pct(times, 50),
            "p95Ms": _pct(times, 95),
            "meanMs": round(statistics.mean(times), 2),
            "peakMemoryMb": round(peak_bytes / (1024 * 1024), 2),
        }

    # 2. Bounded concurrent write-load mix (40 mixed batch + receipt + empty-check + replay requests)
    write_latencies: list[float] = []
    write_errors = 0
    write_duplicates = 0

    def _do_write(idx: int) -> tuple[float, int, bool]:
        iid, raw_tok = inst_tokens[idx % 50]
        ih = {"Authorization": f"Bearer {raw_tok}"}
        sid = f"conc-sess-{idx % 20}"
        t0 = time.perf_counter()
        if idx % 3 == 0:
            res = client.post(
                "/api/v1/telemetry/sync-sessions",
                json={
                    "syncSessionId": f"conc-empty-{idx % 10}",
                    "installationId": iid,
                    "trigger": "scheduled",
                    "rootTrigger": "scheduled",
                    "windowDate": base_date.isoformat(),
                    "windowStart": "12:00",
                    "windowEnd": "14:00",
                    "windowTimezone": "Asia/Shanghai",
                    "cohortTargetCount": 0,
                    "cohortAckedCount": 0,
                    "cohortPendingCount": 0,
                    "pendingCount": 0,
                    "inFlightCount": 0,
                    "queueSnapshotStage": "after_ack_commit",
                    "queueState": "drained",
                    "result": "empty",
                },
                headers=ih,
            )
            dt = (time.perf_counter() - t0) * 1000.0
            dup = res.status_code == 200 and bool(res.json().get("duplicate"))
            return dt, res.status_code, dup
        res = client.post(
            "/api/v1/telemetry/events/batch",
            json={
                "protocolVersion": 1,
                "batchId": f"conc-b-{idx % 20}",
                "installationId": iid,
                "firstSequence": 100 + (idx % 20),
                "lastSequence": 100 + (idx % 20),
                "syncTrigger": "scheduled",
                "rootTrigger": "scheduled",
                "syncSessionId": sid,
                "cohortHighWaterSeq": 100 + (idx % 20),
                "queueRemaining": 0,
                "events": [
                    {
                        "schemaVersion": 1,
                        "eventId": f"conc-ev-{idx % 20}",
                        "installationId": iid,
                        "sequence": 100 + (idx % 20),
                        "occurredAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                        "eventType": "workflow.started",
                        "severity": "info",
                        "source": "extension",
                        "release": {"extensionVersion": "2.3.0"},
                        "workflow": {"workflowId": "hague", "runId": f"conc-run-{idx % 20}"},
                        "trace": {"traceId": f"conc-trc-{idx % 20}"},
                        "outcome": {"status": "started"},
                    }
                ],
            },
            headers=ih,
        )
        dt = (time.perf_counter() - t0) * 1000.0
        dup = res.status_code == 200 and len(res.json().get("duplicateEventIds") or []) > 0
        return dt, res.status_code, dup

    t_w0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(_do_write, i) for i in range(40)]
        for f in as_completed(futs):
            dt, sc, dup = f.result()
            write_latencies.append(dt)
            if sc >= 400:
                write_errors += 1
            if dup:
                write_duplicates += 1
    total_w_sec = max(0.001, time.perf_counter() - t_w0)

    db_ver = "unknown"
    with db.transaction() as conn:
        cur = conn.cursor()
        if db.is_postgres:
            cur.execute("SELECT version()")
            db_ver = str(cur.fetchone()["version"]).split(",")[0]
        else:
            import sqlite3

            db_ver = f"SQLite {sqlite3.sqlite_version}"

    report = {
        "schemaVersion": 1,
        "checkedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "databaseVersion": db_ver,
        "windowCoverage": coverage_results,
        "concurrentWriteMix": {
            "requests": 40,
            "workers": 8,
            "errors": write_errors,
            "errorRate": round(write_errors / 40.0, 4),
            "duplicates": write_duplicates,
            "throughputRps": round(40.0 / total_w_sec, 2),
            "p50Ms": _pct(write_latencies, 50),
            "p95Ms": _pct(write_latencies, 95),
        },
        "passed": write_errors == 0,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return report


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--database-url", default=os.getenv("TELEMETRY_DATABASE_URL", "sqlite:///./p123_bench_tmp.db"))
    ap.add_argument("--out", default="../artifacts/observability/phase12-3/window-and-writes-bench.json")
    ap.add_argument("--samples", type=int, default=10)
    args = ap.parse_args()
    res = run_benchmark(args.database_url, out_path=Path(args.out), samples=args.samples)
    print(json.dumps(res, indent=2, ensure_ascii=False))
    return 0 if res["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())

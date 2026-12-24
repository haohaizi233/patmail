"""Real FastAPI HTTP batch ingestion & analytics benchmark (R312).

Exercises the FULL production FastAPI HTTP stack:
  HTTP POST -> Bearer auth -> Pydantic schema -> redaction -> PostgreSQL transaction
  -> event deduplication -> overview/workflow analytics query.

Strictly separated from the raw PostgreSQL COPY benchmark (`benchmark_postgres_1m.py`).
"""

from __future__ import annotations

import json
import os
import statistics
import time
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi.testclient import TestClient

from app.main import create_app
from tests.db_factory import make_test_settings


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = min(len(s) - 1, max(0, round((p / 100.0) * (len(s) - 1))))
    return round(s[idx], 3)


def main() -> None:
    base_db_url = os.environ.get("TELEMETRY_BENCH_DATABASE_URL", "postgresql://postgres@127.0.0.1:5432/postgres")
    total_events = int(os.environ.get("TELEMETRY_HTTP_BENCH_EVENTS", "10000"))
    batch_size = 100
    num_installations = 10
    dup_every = 10  # 10% duplicate replay

    schema = f"bench_http_{uuid.uuid4().hex[:8]}"
    org_id = "org-http-bench"
    db_url = f"{base_db_url}{'&' if '?' in base_db_url else '?'}options=-csearch_path%3D{schema}"

    import psycopg2

    admin_conn = psycopg2.connect(base_db_url)
    admin_conn.autocommit = True
    try:
        with admin_conn.cursor() as cur:
            cur.execute("SELECT version()")
            pg_version = cur.fetchone()[0]
            cur.execute(f"CREATE SCHEMA {schema}")

        app = create_app(make_test_settings(db_url, org_id))
        client = TestClient(app)
        ephemeral_pw = f"ephemeral-{uuid.uuid4().hex}"
        app.state.repo.create_admin_user("bench-admin", ephemeral_pw, org_id, [], ["system_admin"])
        admin_tok = client.post(
            "/api/v1/auth/login",
            json={"username": "bench-admin", "password": ephemeral_pw},
        ).json()["token"]
        auth_admin = {"Authorization": f"Bearer {admin_tok}"}

        inst_tokens: list[tuple[str, dict[str, str]]] = []
        for i in range(num_installations):
            enr = client.post("/api/v1/enrollment-tokens", json={"departmentId": f"dept-{i % 3}"}, headers=auth_admin).json()
            inst_id = f"inst-http-{i:03d}"
            inst = client.post(
                "/api/v1/installations/enroll",
                json={"installationId": inst_id, "enrollmentToken": enr["enrollmentToken"], "extensionVersion": "2.0.0"},
            ).json()
            inst_tokens.append((inst_id, {"Authorization": f"Bearer {inst['token']}"}))

        now_dt = datetime.now(UTC)
        batches_per_inst = (total_events // num_installations) // batch_size
        latencies_ms: list[float] = []
        total_sent = 0
        total_accepted = 0
        total_duplicates = 0
        seq_map = {inst_id: 0 for inst_id, _ in inst_tokens}
        last_ev: dict[str, dict[str, Any]] = {}

        t0 = time.perf_counter()
        for b in range(batches_per_inst):
            for inst_id, headers in inst_tokens:
                events: list[dict[str, Any]] = []
                first_seq = seq_map[inst_id] + 1
                for j in range(batch_size):
                    seq_map[inst_id] += 1
                    seq = seq_map[inst_id]
                    run_id = f"run_{inst_id}_{seq // 2}"
                    ev_type = "workflow.started" if seq % 2 == 1 else "workflow.completed"
                    ev: dict[str, Any] = {
                        "schemaVersion": 1,
                        "eventId": f"ev_{inst_id}_{seq}",
                        "installationId": inst_id,
                        "sequence": seq,
                        "occurredAt": (now_dt - timedelta(seconds=total_events - total_sent)).isoformat().replace("+00:00", "Z"),
                        "eventType": ev_type,
                        "severity": "info",
                        "source": "extension",
                        "release": {"extensionVersion": "2.0.0"},
                        "workflow": {"workflowId": "hague", "runId": run_id, "attemptId": "att-1"},
                        "trace": {"traceId": f"trc_{run_id}"},
                        "outcome": {
                            "status": "started" if seq % 2 == 1 else "success",
                            "durationMs": 800 if seq % 2 == 0 else None,
                        },
                    }
                    if j % dup_every == 0 and inst_id in last_ev:
                        events.append(last_ev[inst_id])
                    else:
                        events.append(ev)
                        last_ev[inst_id] = ev
                    total_sent += 1

                payload = {
                    "protocolVersion": 1,
                    "batchId": f"batch_{inst_id}_{b}",
                    "installationId": inst_id,
                    "firstSequence": first_seq,
                    "lastSequence": seq_map[inst_id],
                    "events": events,
                }
                bt0 = time.perf_counter()
                resp = client.post("/api/v1/telemetry/events/batch", json=payload, headers=headers)
                latencies_ms.append((time.perf_counter() - bt0) * 1000.0)
                if resp.status_code != 200:
                    raise RuntimeError(f"batch failed ({resp.status_code}): {resp.text}")
                body = resp.json()
                total_accepted += len(body["acceptedEventIds"])
                total_duplicates += len(body["duplicateEventIds"])

        elapsed = time.perf_counter() - t0
        qt0 = time.perf_counter()
        ov = client.get("/api/v1/metrics/overview", headers=auth_admin).json()
        ov_ms = (time.perf_counter() - qt0) * 1000.0

        result = {
            "mode": "real-fastapi-http-pipeline",
            "postgresqlVersion": pg_version,
            "installations": num_installations,
            "totalSentEvents": total_sent,
            "acceptedUniqueEvents": total_accepted,
            "deduplicatedEvents": total_duplicates,
            "requests": len(latencies_ms),
            "elapsedSeconds": round(elapsed, 3),
            "requestsPerSecond": round(len(latencies_ms) / elapsed, 2),
            "eventsPerSecond": round(total_sent / elapsed, 1),
            "batchLatencyMs": {
                "p50": percentile(latencies_ms, 50),
                "p95": percentile(latencies_ms, 95),
                "p99": percentile(latencies_ms, 99),
                "mean": round(statistics.mean(latencies_ms), 2),
            },
            "overviewQueryMs": round(ov_ms, 2),
            "overviewTotalRuns": ov["totalRuns"],
        }
        print("[bench-http] RESULT:", json.dumps(result, indent=2))
    finally:
        with admin_conn.cursor() as cur:
            cur.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        admin_conn.close()
        print(f"[bench-http] Dropped isolated schema {schema}")


if __name__ == "__main__":
    main()

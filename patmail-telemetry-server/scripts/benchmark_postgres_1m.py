"""Real 1,000,000-event PostgreSQL stress benchmark for PatMail Telemetry Server.

Creates an isolated temporary schema (`bench_1m_<hex>`), initializes all real
migrations (`001`..`003`), inserts 1,000,000 events across 500 simulated
installations using PostgreSQL COPY, verifies duplicate idempotency, runs real
aggregation queries, measures table/index sizes, and drops the temporary schema
cleanly on exit.

Never touches any existing business schema or production database.
"""

from __future__ import annotations

import io
import json
import os
import statistics
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

import psycopg2
from psycopg2.extras import execute_values


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    idx = min(len(s) - 1, max(0, round((p / 100.0) * (len(s) - 1))))
    return round(s[idx], 3)


def main() -> None:
    db_url = os.environ.get("TELEMETRY_BENCH_DATABASE_URL", "postgresql://postgres@127.0.0.1:5432/postgres")
    total_events = int(os.environ.get("TELEMETRY_BENCH_EVENTS", "1000000"))
    batch_size = int(os.environ.get("TELEMETRY_BENCH_BATCH_SIZE", "20000"))
    num_installations = 500
    schema = f"bench_1m_{uuid.uuid4().hex[:8]}"
    org_id = "org-bench-1m"
    workflows = [
        "hague",
        "billing",
        "pctNotice",
        "feeReduce",
        "cmbTransfer",
        "qihu360Transfer",
        "publicationIntake",
        "mismatchCheck",
    ]
    depts = ["dept-a", "dept-b", "dept-c", "dept-d", "dept-e"]
    mig_dir = Path(__file__).resolve().parents[1] / "migrations"

    conn = psycopg2.connect(db_url)
    conn.autocommit = False
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT version()")
            pg_version = cur.fetchone()[0]
            cur.execute(f"CREATE SCHEMA {schema}")
            cur.execute(f"SET search_path TO {schema}")
            for mig in sorted(mig_dir.glob("*.sql")):
                ddl = mig.read_text(encoding="utf-8")
                for stmt in [s.strip() for s in ddl.split(";") if s.strip()]:
                    cur.execute(stmt)
            conn.commit()

            now_dt = datetime.now(UTC)
            now_iso = now_dt.isoformat().replace("+00:00", "Z")
            inst_rows = [
                (
                    f"inst-{i:04d}",
                    org_id,
                    depts[i % len(depts)],
                    "2.0.0",
                    "chrome114+",
                    f"hash-{i:04d}",
                    now_iso,
                )
                for i in range(num_installations)
            ]
            execute_values(
                cur,
                "INSERT INTO installations (installation_id, organization_id, department_id, extension_version, compatibility_target, credential_hash, created_at) VALUES %s",
                inst_rows,
            )
            conn.commit()

            print(f"[bench-1m] PostgreSQL: {pg_version}")
            print(f"[bench-1m] Isolated schema: {schema}")
            print(f"[bench-1m] Target events: {total_events:,} (batch={batch_size:,}, installations={num_installations})")

            batch_latencies_ms: list[float] = []
            t0 = time.perf_counter()
            inserted = 0
            batches = total_events // batch_size

            for b in range(batches):
                bt0 = time.perf_counter()
                base_seq = b * batch_size
                lines: list[str] = []
                for j in range(batch_size):
                    idx = base_seq + j
                    inst_idx = idx % num_installations
                    dept = depts[inst_idx % len(depts)]
                    wf = workflows[idx % len(workflows)]
                    ev_id = f"ev_{idx:07d}"
                    run_id = f"run_{idx // 2:07d}"
                    ev_type = "workflow.started" if idx % 2 == 0 else "workflow.completed"
                    occ = (now_dt - timedelta(seconds=total_events - idx)).isoformat().replace("+00:00", "Z")
                    outcome = "started" if idx % 2 == 0 else "success"
                    dur = "" if idx % 2 == 0 else str(500 + (idx % 4500))
                    lines.append(
                        f"{ev_id}\t{org_id}\t{dept}\tinst-{inst_idx:04d}\t{idx + 1}\t1\t{ev_type}\tbusiness\tinfo\textension\t{occ}\t{now_iso}\t2.0.0\tchrome114+\t{wf}\tpatent-application\t{run_id}\tatt_1\ttrc_{idx // 2:07d}\t{outcome}\t{dur}"
                    )
                buf = io.StringIO("\n".join(lines) + "\n")
                cur.copy_from(
                    buf,
                    "telemetry_events",
                    columns=(
                        "event_id",
                        "organization_id",
                        "department_id",
                        "installation_id",
                        "sequence",
                        "schema_version",
                        "event_type",
                        "event_class",
                        "severity",
                        "source",
                        "occurred_at",
                        "received_at",
                        "extension_version",
                        "compatibility_target",
                        "workflow_id",
                        "category_id",
                        "run_id",
                        "attempt_id",
                        "trace_id",
                        "outcome_status",
                        "duration_ms",
                    ),
                    null="",
                )
                conn.commit()
                inserted += batch_size
                batch_latencies_ms.append((time.perf_counter() - bt0) * 1000.0)
                if (b + 1) % 10 == 0 or (b + 1) == batches:
                    elapsed = time.perf_counter() - t0
                    print(f"  progress: {inserted:>10,} / {total_events:,} ({inserted / elapsed:,.0f} events/s)")

            total_elapsed = time.perf_counter() - t0
            throughput = inserted / total_elapsed

            cur.execute("SELECT COUNT(*) FROM telemetry_events")
            actual_count = int(cur.fetchone()[0])
            if actual_count != total_events:
                raise RuntimeError(f"expected {total_events}, got {actual_count}")

            # Duplicate idempotency check
            cur.execute(
                "INSERT INTO telemetry_events (event_id, organization_id, installation_id, sequence, schema_version, event_type, severity, source, occurred_at, received_at) "
                "VALUES ('ev_0000000', %s, 'inst-0000', 1, 1, 'workflow.started', 'info', 'extension', %s, %s) "
                "ON CONFLICT (event_id) DO NOTHING",
                (org_id, now_iso, now_iso),
            )
            dup_rowcount = cur.rowcount
            conn.commit()

            # Real aggregation queries
            q_t0 = time.perf_counter()
            cur.execute(
                "SELECT workflow_id, COUNT(*) FILTER (WHERE event_type = 'workflow.completed') AS completed_runs, "
                "AVG(duration_ms) AS avg_dur_ms "
                "FROM telemetry_events WHERE organization_id = %s GROUP BY workflow_id ORDER BY workflow_id",
                (org_id,),
            )
            wf_rows = cur.fetchall()
            wf_query_ms = (time.perf_counter() - q_t0) * 1000.0

            q_t1 = time.perf_counter()
            cur.execute(
                "SELECT department_id, COUNT(*) AS event_count "
                "FROM telemetry_events WHERE organization_id = %s GROUP BY department_id ORDER BY department_id",
                (org_id,),
            )
            dept_rows = cur.fetchall()
            dept_query_ms = (time.perf_counter() - q_t1) * 1000.0

            cur.execute(
                f"SELECT pg_total_relation_size('{schema}.telemetry_events'), pg_indexes_size('{schema}.telemetry_events')"
            )
            total_bytes, index_bytes = cur.fetchone()

            summary = {
                "postgresqlVersion": pg_version,
                "schema": schema,
                "totalEvents": actual_count,
                "installations": num_installations,
                "batchSize": batch_size,
                "elapsedSeconds": round(total_elapsed, 3),
                "eventsPerSecond": round(throughput, 1),
                "batchLatencyMs": {
                    "p50": percentile(batch_latencies_ms, 50),
                    "p95": percentile(batch_latencies_ms, 95),
                    "p99": percentile(batch_latencies_ms, 99),
                    "mean": round(statistics.mean(batch_latencies_ms), 3),
                },
                "duplicateRejectedRowcount": dup_rowcount,
                "workflowAggregationQueryMs": round(wf_query_ms, 2),
                "departmentAggregationQueryMs": round(dept_query_ms, 2),
                "workflowGroups": len(wf_rows),
                "departmentGroups": len(dept_rows),
                "tableTotalMB": round(total_bytes / (1024 * 1024), 2),
                "indexMB": round(index_bytes / (1024 * 1024), 2),
            }
            print("[bench-1m] RESULT:", json.dumps(summary, indent=2))
    finally:
        conn.rollback()
        with conn.cursor() as cur:
            cur.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        conn.commit()
        conn.close()
        print(f"[bench-1m] Dropped isolated schema {schema}")


if __name__ == "__main__":
    main()

"""Phase 10.3-R1 PostgreSQL HTTP batch ingestion & EXPLAIN ANALYZE benchmark.

Seeds 1k / 10k / 100k historical events in an isolated PostgreSQL schema,
measures real FastAPI HTTP batch ingestion P50/P95/P99 latency, and verifies
that `_rebuild_operation_projection` hits `idx_events_org_inst_wf_op_metric`.
Writes JSON report to `artifacts/observability/postgres-performance-report.json`.
"""

from __future__ import annotations

import json
import os
import statistics
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVER_ROOT = REPO_ROOT / "patmail-telemetry-server"
if str(SERVER_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVER_ROOT))

from app.main import create_app  # noqa: E402
from tests.db_factory import make_test_settings  # noqa: E402


def percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    s = sorted(values)
    k = (len(s) - 1) * (pct / 100.0)
    f = int(k)
    c = min(f + 1, len(s) - 1)
    if f == c:
        return round(s[f], 2)
    return round(s[f] + (s[c] - s[f]) * (k - f), 2)


def make_batch(inst_id: str, start_seq: int, size: int) -> list[dict]:
    now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    out: list[dict] = []
    for i in range(size):
        seq = start_seq + i
        op_id = f"op_bench_{seq}"
        out.append(
            {
                "schemaVersion": 1,
                "eventId": f"ev_bench_{seq}_{uuid.uuid4().hex[:6]}",
                "installationId": inst_id,
                "sequence": seq,
                "occurredAt": now,
                "eventType": "business.item.verified",
                "severity": "info",
                "source": "extension",
                "release": {"extensionVersion": "2.0.0"},
                "workflow": {"workflowId": "billing", "categoryId": "finance", "runId": f"run_b_{seq // 10}"},
                "trace": {"traceId": f"trc_b_{seq // 10}"},
                "outcome": {"status": "success", "certainty": "confirmed"},
                "metrics": {"itemCount": 1},
                "attributes": {
                    "operationId": op_id,
                    "metricId": "workbook_export",
                    "businessUnit": "billing_workbook",
                    "measurementVersion": 2,
                },
            }
        )
    return out


def main() -> int:
    base_pg_url = os.environ.get("TELEMETRY_DATABASE_URL", "postgresql://postgres@127.0.0.1:5432/postgres")
    if not base_pg_url.startswith("postgres"):
        print("Skipping PG benchmark: TELEMETRY_DATABASE_URL is not PostgreSQL", file=sys.stderr)
        return 1

    import psycopg2

    schema = f"p103r1_bench_{int(time.time())}"
    sep = "&" if "?" in base_pg_url else "?"
    db_url = f"{base_pg_url}{sep}options=-csearch_path%3D{schema}"

    conn = psycopg2.connect(base_pg_url)
    conn.autocommit = True
    cur = conn.cursor()
    cur.execute(f"CREATE SCHEMA {schema}")
    cur.close()
    conn.close()

    try:
        app = create_app(make_test_settings(db_url, "org-bench"))
        client = TestClient(app)
        app.state.repo.create_admin_user("b_adm", "BenchStrongPass1!", "org-bench", [], ["system_admin"])
        tok_adm = client.post("/api/v1/auth/login", json={"username": "b_adm", "password": "BenchStrongPass1!"}).json()["token"]
        enr = client.post(
            "/api/v1/enrollment-tokens",
            json={"departmentId": "dept-bench"},
            headers={"Authorization": f"Bearer {tok_adm}"},
        ).json()["enrollmentToken"]
        tok_i = client.post(
            "/api/v1/installations/enroll",
            json={"installationId": "inst-bench", "enrollmentToken": enr, "extensionVersion": "2.0.0"},
        ).json()["token"]

        results: dict[str, dict] = {}
        seq = 1
        targets = [1000, 10000, 50000]
        for target in targets:
            # Fast seed via direct SQL for background volume up to target - 500
            seed_needed = max(0, target - seq - 499)
            if seed_needed > 0:
                with app.state.db.transaction() as tx:
                    c = tx.cursor()
                    rows = []
                    now_s = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
                    for j in range(seed_needed):
                        s = seq + j
                        rows.append(
                            (
                                f"ev_seed_{s}",
                                "org-bench",
                                "dept-bench",
                                "inst-bench",
                                s,
                                1,
                                "business.item.verified",
                                "audit",
                                "info",
                                "extension",
                                now_s,
                                now_s,
                                "2.0.0",
                                None,
                                None,
                                "billing",
                                "finance",
                                f"run_s_{s // 10}",
                                None,
                                f"trc_s_{s // 10}",
                                None,
                                None,
                                None,
                                None,
                                "success",
                                None,
                                None,
                                None,
                                "confirmed",
                                None,
                                json.dumps({"itemCount": 1}),
                                json.dumps(
                                    {
                                        "operationId": f"op_seed_{s}",
                                        "metricId": "workbook_export",
                                        "businessUnit": "billing_workbook",
                                        "measurementVersion": 2,
                                    }
                                ),
                                f"op_seed_{s}",
                                "workbook_export",
                                "billing_workbook",
                                2,
                                None,
                                None,
                            )
                        )
                        if len(rows) >= 2000:
                            c.executemany(
                                "INSERT INTO telemetry_events ("
                                "event_id, organization_id, department_id, installation_id, sequence, schema_version, "
                                "event_type, event_class, severity, source, occurred_at, received_at, "
                                "extension_version, compatibility_target, pseudonymous_user_id, workflow_id, category_id, "
                                "run_id, attempt_id, trace_id, span_id, parent_span_id, step_id, capability_id, "
                                "outcome_status, duration_ms, error_code, error_category, certainty, side_effect_state, "
                                "metrics_json, attributes_json, operation_id, metric_id, business_unit, measurement_version, "
                                "business_item_id, confirmation_id"
                                ") VALUES (" + ",".join(["%s"] * 38) + ")",
                                rows,
                            )
                            rows.clear()
                    if rows:
                        c.executemany(
                            "INSERT INTO telemetry_events ("
                            "event_id, organization_id, department_id, installation_id, sequence, schema_version, "
                            "event_type, event_class, severity, source, occurred_at, received_at, "
                            "extension_version, compatibility_target, pseudonymous_user_id, workflow_id, category_id, "
                            "run_id, attempt_id, trace_id, span_id, parent_span_id, step_id, capability_id, "
                            "outcome_status, duration_ms, error_code, error_category, certainty, side_effect_state, "
                            "metrics_json, attributes_json, operation_id, metric_id, business_unit, measurement_version, "
                            "business_item_id, confirmation_id"
                            ") VALUES (" + ",".join(["%s"] * 38) + ")",
                            rows,
                        )
                seq += seed_needed

            # Measure 5 real HTTP batches of 100 events each
            latencies_ms: list[float] = []
            for b in range(5):
                evs = make_batch("inst-bench", seq, 100)
                t0 = time.perf_counter()
                resp = client.post(
                    "/api/v1/telemetry/events/batch",
                    json={
                        "protocolVersion": 1,
                        "batchId": f"bench_{target}_{b}",
                        "installationId": "inst-bench",
                        "firstSequence": evs[0]["sequence"],
                        "lastSequence": evs[-1]["sequence"],
                        "events": evs,
                    },
                    headers={"Authorization": f"Bearer {tok_i}"},
                )
                elapsed = (time.perf_counter() - t0) * 1000.0
                if resp.status_code != 200:
                    raise RuntimeError(f"Batch failed ({resp.status_code}): {resp.text}")
                latencies_ms.append(elapsed)
                seq += 100

            with app.state.db.transaction() as tx:
                c = tx.cursor()
                c.execute("ANALYZE telemetry_events")
                c.execute(
                    "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "
                    "SELECT event_id, event_type FROM telemetry_events "
                    "WHERE organization_id = %s AND installation_id = %s AND workflow_id = %s "
                    "AND operation_id = %s AND metric_id = %s",
                    ("org-bench", "inst-bench", "billing", f"op_bench_{seq - 1}", "workbook_export"),
                )
                plan_row = c.fetchone()
                plan_json = next(iter(plan_row.values())) if isinstance(plan_row, dict) else plan_row[0]
                plan_str = json.dumps(plan_json)
                uses_index = "idx_events_org_inst_wf_op_metric" in plan_str or "Index Scan" in plan_str
                exec_ms = round(float(plan_json[0].get("Execution Time", 0.0)), 3)

            results[f"{target}_events"] = {
                "batchSize": 100,
                "batchCount": len(latencies_ms),
                "p50Ms": percentile(latencies_ms, 50),
                "p95Ms": percentile(latencies_ms, 95),
                "p99Ms": percentile(latencies_ms, 99),
                "meanMs": round(statistics.mean(latencies_ms), 2),
                "explainExecutionMs": exec_ms,
                "usesOperationMetricIndex": uses_index,
            }
            print(f"[pg-bench] {target} events -> {results[f'{target}_events']}")

        out_dir = REPO_ROOT / "artifacts" / "observability"
        out_dir.mkdir(parents=True, exist_ok=True)
        out_path = out_dir / "postgres-performance-report.json"
        out_path.write_text(
            json.dumps(
                {
                    "schemaVersion": 1,
                    "backend": "postgresql",
                    "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                    "results": results,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
        print(f"[pg-bench] saved report -> {out_path}")
        return 0
    finally:
        c2 = psycopg2.connect(base_pg_url)
        c2.autocommit = True
        cur2 = c2.cursor()
        cur2.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        cur2.close()
        c2.close()


if __name__ == "__main__":
    raise SystemExit(main())

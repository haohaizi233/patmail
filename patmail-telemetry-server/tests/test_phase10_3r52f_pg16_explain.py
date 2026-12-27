"""AC1172: Real PostgreSQL 16 EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) for historical preview & F1 time queries.

Seeds a representative multi-org, multi-catalog-state, 120-day mixed-date dataset,
runs ANALYZE, executes the EXACT read-only SQL & bound params from
`HistoricalResolutionService.build_preview_candidate_query()` (narrow + wide windows)
and `ReportTimeRange.sql_clause("started_at_us")` (F1 Shanghai calendar day),
and writes parsed + raw plans to `artifacts/observability/r52f-pg16-explain.json`.

NEVER uses `enable_seqscan = off`.
"""

from __future__ import annotations

import json
import os
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from app.core.config import Settings
from app.domain.historical_resolution_service import HistoricalResolutionService
from app.domain.timestamps import datetime_to_epoch_us, parse_report_time_range
from app.main import create_app

REPO_ROOT = Path(__file__).resolve().parents[2]


def _walk_plan(node: dict[str, Any], out: list[dict[str, Any]]) -> None:
    out.append(
        {
            "nodeType": node.get("Node Type"),
            "relationName": node.get("Relation Name"),
            "indexName": node.get("Index Name"),
            "actualRows": node.get("Actual Rows"),
            "rowsRemovedByFilter": node.get("Rows Removed by Filter", 0),
            "sharedHitBlocks": node.get("Shared Hit Blocks", 0),
            "sharedReadBlocks": node.get("Shared Read Blocks", 0),
        }
    )
    for child in node.get("Plans") or []:
        if isinstance(child, dict):
            _walk_plan(child, out)


def _run_explain(cur: Any, sql: str, params: tuple[Any, ...]) -> dict[str, Any]:
    cur.execute(f"EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {sql}", params)
    row = cur.fetchone()
    raw = row["QUERY PLAN"] if hasattr(row, "keys") else row[0]
    plan_doc = raw[0] if isinstance(raw, list) else json.loads(str(raw))[0]
    nodes: list[dict[str, Any]] = []
    _walk_plan(plan_doc["Plan"], nodes)
    index_names = sorted({str(n["indexName"]) for n in nodes if n.get("indexName")})
    return {
        "planningTimeMs": plan_doc.get("Planning Time"),
        "executionTimeMs": plan_doc.get("Execution Time"),
        "topActualRows": plan_doc["Plan"].get("Actual Rows"),
        "indexNames": index_names,
        "nodes": nodes,
        "rawPlan": plan_doc,
    }


@pytest.mark.postgres_only
def test_ac1172_pg16_explain_historical_preview_and_f1_time_range(managed_db_url: str) -> None:
    app = create_app(
        Settings(
            database_url=managed_db_url,
            environment="test",
            admin_api_key="ac1172-key",
            allow_dev_header_auth=True,
            max_batch_events=500,
            max_batch_bytes=2_048_000,
            max_decompressed_bytes=4_096_000,
            default_org_id="org-exp-0",
        )
    )
    db = app.state.db
    assert db.is_postgres

    base_dt = datetime(2026, 9, 1, 0, 0, 0, tzinfo=UTC)
    orgs = ("org-exp-0", "org-exp-1", "org-exp-2")
    states = ("legacy_unknown", "known", "capture_unavailable", "invalid_reference")

    # Seed 12,000 telemetry_events + 2,400 workflow_runs_v2 across 3 orgs, 4 states, 120 days.
    ev_batch: list[tuple[Any, ...]] = []
    run_batch: list[tuple[Any, ...]] = []
    for i in range(12_000):
        org_id = orgs[i % 3]
        state = states[(i // 3) % 4]
        day_off = (i // 12) % 120
        dt = base_dt + timedelta(days=day_off, minutes=(i * 97) % 1440)
        iso = dt.isoformat().replace("+00:00", "Z")
        ep_us = datetime_to_epoch_us(dt)
        inst_id = f"inst-{org_id}-{i % 5}"
        run_id = f"run-exp-{i}"
        eligible = 0 if state != "known" else 1
        cls = "catalog_pending_approval" if state != "known" else "valid"
        ev_batch.append(
            (
                f"ev-exp-{i}",
                org_id,
                f"dept-{i % 3}",
                inst_id,
                i + 1,
                1,
                "business.item.verified",
                "audit",
                "info",
                "extension",
                iso,
                iso,
                "2.0.0",
                "chrome114+",
                None,
                "patent-annuity-verification",
                "finance",
                run_id,
                "att-1",
                f"trc-{i}",
                None,
                None,
                None,
                None,
                "success",
                100,
                None,
                None,
                "confirmed",
                None,
                '{"itemCount":1}',
                f'{{"operationId":"op-{i}","metricId":"annuity_verified","businessUnit":"checked_record"}}',
                f"op-{i}",
                "annuity_verified",
                "checked_record",
                2,
                f"op-{i}",
                None,
                cls,
                eligible,
                state,
                "10.3r3-1",
                "a" * 64,
                None,
                ep_us,
                "valid",
            )
        )
        if (i // 3) % 4 == 1:
            run_batch.append(
                (
                    org_id,
                    inst_id,
                    run_id,
                    f"dept-{i % 3}",
                    "patent-annuity-verification",
                    "finance",
                    f"trc-{i}",
                    "2.0.0",
                    None,
                    "success",
                    iso,
                    iso,
                    ep_us,
                    ep_us,
                    "valid",
                    100,
                    0,
                    0,
                    1,
                    0,
                    0,
                    0,
                    0,
                    0,
                    1,
                    "complete",
                    iso,
                )
            )

    with db.transaction() as conn:
        cur = conn.cursor()
        cur.executemany(
            db.adapt_sql(
                "INSERT INTO telemetry_events ("
                "event_id, organization_id, department_id, installation_id, sequence, schema_version, "
                "event_type, event_class, severity, source, occurred_at, received_at, "
                "extension_version, compatibility_target, pseudonymous_user_id, workflow_id, category_id, "
                "run_id, attempt_id, trace_id, span_id, parent_span_id, step_id, capability_id, "
                "outcome_status, duration_ms, error_code, error_category, certainty, side_effect_state, "
                "metrics_json, attributes_json, operation_id, metric_id, business_unit, measurement_version, "
                "business_item_id, confirmation_id, measurement_classification, measurement_eligible, "
                "catalog_identity_state, original_catalog_version, original_catalog_digest, classification_reason, "
                "occurred_at_us, timestamp_quality"
                ") VALUES (" + ", ".join(["?"] * 46) + ")"
            ),
            ev_batch,
        )
        cur.executemany(
            db.adapt_sql(
                "INSERT INTO workflow_runs_v2 ("
                "organization_id, installation_id, run_id, department_id, workflow_id, category_id, trace_id, "
                "extension_version, pseudonymous_user_id, status, started_at, completed_at, "
                "started_at_us, completed_at_us, timestamp_quality, duration_ms, "
                "item_detected, item_processed, item_verified, item_failed, item_skipped, item_unknown, "
                "error_count, has_wal_pending, data_complete, completeness_status, updated_at"
                ") VALUES (" + ", ".join(["?"] * 27) + ")"
            ),
            run_batch,
        )
        cur.execute("ANALYZE telemetry_events")
        cur.execute("ANALYZE workflow_runs_v2")

    narrow_from = datetime_to_epoch_us(datetime(2026, 10, 10, 0, 0, 0, tzinfo=UTC))
    narrow_to = datetime_to_epoch_us(datetime(2026, 10, 12, 0, 0, 0, tzinfo=UTC))
    wide_from = datetime_to_epoch_us(datetime(2026, 9, 10, 0, 0, 0, tzinfo=UTC))
    wide_to = datetime_to_epoch_us(datetime(2026, 12, 10, 0, 0, 0, tzinfo=UTC))

    narrow_sql, narrow_params = HistoricalResolutionService.build_preview_candidate_query(
        "org-exp-0",
        source_state="legacy_unknown",
        from_us=narrow_from,
        to_us=narrow_to,
        limit=500,
    )
    wide_sql, wide_params = HistoricalResolutionService.build_preview_candidate_query(
        "org-exp-0",
        source_state="legacy_unknown",
        from_us=wide_from,
        to_us=wide_to,
        limit=5000,
    )
    f1_tr = parse_report_time_range("2026-10-10", "2026-10-10", timezone="Asia/Shanghai")
    f1_clause, f1_params = f1_tr.sql_clause("started_at_us")
    f1_sql = f"SELECT run_id, started_at_us FROM workflow_runs_v2 WHERE organization_id = ?{f1_clause}"

    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT version()")
        pg_version = str(cur.fetchone()["version"])
        cur.execute("SELECT indexname, indexdef FROM pg_indexes WHERE tablename IN ('telemetry_events', 'workflow_runs_v2')")
        indexes = [dict(r) for r in cur.fetchall()]
        cur.execute(
            "SELECT relname, last_analyze FROM pg_stat_user_tables WHERE relname IN ('telemetry_events', 'workflow_runs_v2')"
        )
        stats = [{k: str(v) for k, v in dict(r).items()} for r in cur.fetchall()]

        narrow_plan = _run_explain(cur, db.adapt_sql(narrow_sql), tuple(narrow_params))
        wide_plan = _run_explain(cur, db.adapt_sql(wide_sql), tuple(wide_params))
        f1_plan = _run_explain(cur, db.adapt_sql(f1_sql), tuple(["org-exp-0", *f1_params]))

    assert "idx_events_org_cat_time" in narrow_plan["indexNames"], f"expected idx_events_org_cat_time, got {narrow_plan}"
    assert "idx_runs_v2_org_started_us" in f1_plan["indexNames"], f"expected idx_runs_v2_org_started_us, got {f1_plan}"
    assert int(narrow_plan["topActualRows"] or 0) > 0, f"narrow preview plan returned 0 rows: {narrow_plan}"
    assert int(wide_plan["topActualRows"] or 0) > 0, f"wide preview plan returned 0 rows: {wide_plan}"
    assert int(f1_plan["topActualRows"] or 0) > 0, f"f1 report time plan returned 0 rows: {f1_plan}"

    out_dir = REPO_ROOT / "artifacts" / "observability"
    out_dir.mkdir(parents=True, exist_ok=True)
    report = {
        "schemaVersion": 1,
        "gitSha": os.getenv("GITHUB_SHA", "local"),
        "workflowRunId": os.getenv("GITHUB_RUN_ID", ""),
        "runAttempt": int(os.getenv("GITHUB_RUN_ATTEMPT", "1") or "1"),
        "postgresVersion": pg_version,
        "dataset": {
            "telemetryEvents": 12_000,
            "workflowRunsV2": len(run_batch),
            "organizations": list(orgs),
            "catalogIdentityStates": list(states),
            "timeSpanDays": 120,
        },
        "indexes": indexes,
        "tableStats": stats,
        "plans": {
            "historical_preview_narrow": narrow_plan,
            "historical_preview_wide": wide_plan,
            "f1_report_time_range": f1_plan,
        },
        "passed": True,
    }
    (out_dir / "r52f-pg16-explain.json").write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

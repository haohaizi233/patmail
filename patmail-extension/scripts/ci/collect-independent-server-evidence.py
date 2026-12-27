"""Independent database evidence collector for Phase 10.3-R5.2E E06.

Connects directly to the live test database (PostgreSQL or SQLite), reads
`workflow_runs`, `telemetry_events`, and `business_operation_states` via
independent SQL queries, and appends a verifiable observation entry to
`artifacts/observability/independent-server-evidence.json`.

NEVER copies expected or browser-claimed counts; callers pass only scope
identifiers (`--scenario-id`, `--workflow-id`, `--run-id`, `--org-id`, etc.).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
SERVER_ROOT = REPO_ROOT / "patmail-telemetry-server"
if str(SERVER_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVER_ROOT))

from app.core.database import Database  # noqa: E402
from app.repositories.telemetry_repo import TelemetryRepository  # noqa: E402
from app.security.auth import TenantScope  # noqa: E402


def _row_dict(row: Any) -> dict[str, Any]:
    return dict(row)


def collect_observation(args: argparse.Namespace) -> dict[str, Any]:
    db = Database(args.db_url)
    repo = TelemetryRepository(db)
    scope_mode = str(args.scope_mode)
    is_single_run = scope_mode == "single-run"

    with db.transaction() as conn:
        cur = conn.cursor()
        # Server runs and installations observed independently in workflow_runs_v2.
        if is_single_run:
            cur.execute(
                db.adapt_sql(
                    "SELECT run_id, installation_id FROM workflow_runs_v2 "
                    "WHERE organization_id = ? AND workflow_id = ? AND run_id = ? "
                    "ORDER BY started_at DESC"
                ),
                (args.org_id, args.workflow_id, args.run_id),
            )
        else:
            cur.execute(
                db.adapt_sql(
                    "SELECT run_id, installation_id FROM workflow_runs_v2 "
                    "WHERE organization_id = ? AND workflow_id = ? "
                    "ORDER BY started_at DESC LIMIT 200"
                ),
                (args.org_id, args.workflow_id),
            )
        run_rows = cur.fetchall()
        server_runs = [str(r["run_id"] if isinstance(r, dict) else r[0]) for r in run_rows]
        installation_ids = sorted({str(r["installation_id"] if isinstance(r, dict) else r[1]) for r in run_rows})

        # Aggregate business_operation_states strictly from SQL (static queries to avoid S608 interpolation).
        if is_single_run and args.metric_id:
            cur.execute(
                db.adapt_sql(
                    "SELECT effective_outcome, SUM(item_count) AS total_cnt "
                    "FROM business_operation_states "
                    "WHERE organization_id = ? AND workflow_id = ? AND metric_id = ? AND run_id = ? "
                    "GROUP BY effective_outcome"
                ),
                (args.org_id, args.workflow_id, args.metric_id, args.run_id),
            )
        elif args.metric_id:
            cur.execute(
                db.adapt_sql(
                    "SELECT effective_outcome, SUM(item_count) AS total_cnt "
                    "FROM business_operation_states "
                    "WHERE organization_id = ? AND workflow_id = ? AND metric_id = ? "
                    "GROUP BY effective_outcome"
                ),
                (args.org_id, args.workflow_id, args.metric_id),
            )
        elif is_single_run:
            cur.execute(
                db.adapt_sql(
                    "SELECT effective_outcome, SUM(item_count) AS total_cnt "
                    "FROM business_operation_states "
                    "WHERE organization_id = ? AND workflow_id = ? AND run_id = ? "
                    "GROUP BY effective_outcome"
                ),
                (args.org_id, args.workflow_id, args.run_id),
            )
        else:
            cur.execute(
                db.adapt_sql(
                    "SELECT effective_outcome, SUM(item_count) AS total_cnt "
                    "FROM business_operation_states "
                    "WHERE organization_id = ? AND workflow_id = ? "
                    "GROUP BY effective_outcome"
                ),
                (args.org_id, args.workflow_id),
            )
        outcome_totals: dict[str, int] = {}
        for row in cur.fetchall():
            out_k = str(row["effective_outcome"] if isinstance(row, dict) else row[0])
            cnt = int((row["total_cnt"] if isinstance(row, dict) else row[1]) or 0)
            outcome_totals[out_k] = cnt

        # Also count per-metric verified sums when multiple metrics exist.
        if is_single_run:
            cur.execute(
                db.adapt_sql(
                    "SELECT metric_id, SUM(CASE WHEN effective_outcome = 'verified' THEN item_count ELSE 0 END) AS v_cnt "
                    "FROM business_operation_states "
                    "WHERE organization_id = ? AND workflow_id = ? AND run_id = ? "
                    "GROUP BY metric_id"
                ),
                (args.org_id, args.workflow_id, args.run_id),
            )
        else:
            cur.execute(
                db.adapt_sql(
                    "SELECT metric_id, SUM(CASE WHEN effective_outcome = 'verified' THEN item_count ELSE 0 END) AS v_cnt "
                    "FROM business_operation_states "
                    "WHERE organization_id = ? AND workflow_id = ? "
                    "GROUP BY metric_id"
                ),
                (args.org_id, args.workflow_id),
            )
        metric_verified: dict[str, int] = {}
        for row in cur.fetchall():
            mk = str(row["metric_id"] if isinstance(row, dict) else row[0])
            mv = int((row["v_cnt"] if isinstance(row, dict) else row[1]) or 0)
            metric_verified[mk] = mv

        # Event-level quarantine / promotion counts strictly from SQL + audit trail (no caller overrides).
        if is_single_run:
            cur.execute(
                db.adapt_sql(
                    "SELECT "
                    "COUNT(DISTINCT CASE WHEN COALESCE(e.measurement_eligible, 0) = 1 THEN e.event_id END) AS eligible_cnt, "
                    "COUNT(DISTINCT CASE WHEN "
                    "(COALESCE(e.measurement_eligible, 0) = 0 AND e.measurement_classification IN "
                    "('catalog_pending_approval','historical_contract_required','contract_unavailable','invalid_catalog_reference')) "
                    "OR a.previous_state IN "
                    "('catalog_pending_approval','historical_contract_required','contract_unavailable','invalid_catalog_reference') "
                    "THEN e.event_id END) AS quarantined_cnt, "
                    "COUNT(DISTINCT CASE WHEN a.resolution_source = 'measurements.reclassify' THEN a.event_id END) AS promoted_cnt "
                    "FROM telemetry_events e "
                    "LEFT JOIN telemetry_catalog_identity_audit a "
                    "ON a.event_id = e.event_id AND a.organization_id = e.organization_id "
                    "AND a.resolution_source = 'measurements.reclassify' "
                    "WHERE e.organization_id = ? AND e.workflow_id = ? AND e.run_id = ?"
                ),
                (args.org_id, args.workflow_id, args.run_id),
            )
        else:
            cur.execute(
                db.adapt_sql(
                    "SELECT "
                    "COUNT(DISTINCT CASE WHEN COALESCE(e.measurement_eligible, 0) = 1 THEN e.event_id END) AS eligible_cnt, "
                    "COUNT(DISTINCT CASE WHEN "
                    "(COALESCE(e.measurement_eligible, 0) = 0 AND e.measurement_classification IN "
                    "('catalog_pending_approval','historical_contract_required','contract_unavailable','invalid_catalog_reference')) "
                    "OR a.previous_state IN "
                    "('catalog_pending_approval','historical_contract_required','contract_unavailable','invalid_catalog_reference') "
                    "THEN e.event_id END) AS quarantined_cnt, "
                    "COUNT(DISTINCT CASE WHEN a.resolution_source = 'measurements.reclassify' THEN a.event_id END) AS promoted_cnt "
                    "FROM telemetry_events e "
                    "LEFT JOIN telemetry_catalog_identity_audit a "
                    "ON a.event_id = e.event_id AND a.organization_id = e.organization_id "
                    "AND a.resolution_source = 'measurements.reclassify' "
                    "WHERE e.organization_id = ? AND e.workflow_id = ?"
                ),
                (args.org_id, args.workflow_id),
            )
        erow = cur.fetchone()
        if isinstance(erow, dict):
            eligible_cnt = int(erow["eligible_cnt"] or 0)
            quarantined_cnt = int(erow["quarantined_cnt"] or 0)
            promoted_cnt = int(erow["promoted_cnt"] or 0)
        else:
            eligible_cnt = int((erow[0] if erow else 0) or 0)
            quarantined_cnt = int((erow[1] if erow else 0) or 0)
            promoted_cnt = int((erow[2] if erow else 0) or 0)

    rec = repo.get_reconciliation_report(TenantScope(organization_id=args.org_id))

    projection: dict[str, int] = {
        "verified": outcome_totals.get("verified", 0),
        "pending": outcome_totals.get("pending", 0),
        "failed": outcome_totals.get("failed", 0),
        "skipped": outcome_totals.get("skipped", 0),
        "unknown": outcome_totals.get("unknown", 0),
        "totalRuns": len(server_runs),
        "quarantined": quarantined_cnt,
        "eligible": eligible_cnt,
        "promoted": promoted_cnt,
        **metric_verified,
    }

    return {
        "scenarioId": args.scenario_id,
        "workflowId": args.workflow_id,
        "runId": args.run_id,
        "gitSha": args.git_sha,
        "runAttempt": args.run_attempt,
        "source": "independent-server-db",
        "scopeMode": scope_mode,
        "organizationId": args.org_id,
        "installationIds": installation_ids,
        "backend": "postgresql" if args.db_url.startswith(("postgresql://", "postgres://")) else "sqlite",
        "reconciliationConsistent": bool(rec.get("consistent", False)),
        "serverRuns": server_runs,
        "observedRunIds": server_runs,
        "projection": projection,
        "observedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Collect independent SQL-backed server observation evidence")
    parser.add_argument("--db-url", required=True)
    parser.add_argument("--org-id", required=True)
    parser.add_argument("--scenario-id", required=True)
    parser.add_argument("--workflow-id", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--metric-id", default="")
    parser.add_argument("--scope-mode", choices=("single-run", "multi-run"), default="multi-run")
    parser.add_argument("--git-sha", default=os.getenv("GITHUB_SHA", ""))
    parser.add_argument("--workflow-run-id", default=os.getenv("GITHUB_RUN_ID", ""))
    parser.add_argument("--run-attempt", type=int, default=int(os.getenv("GITHUB_RUN_ATTEMPT", "1") or "1"))
    parser.add_argument("--job-name", default=os.getenv("GITHUB_JOB_NAME", "chromium-observability-e2e"))
    parser.add_argument("--out", default=str(REPO_ROOT / "artifacts/observability/independent-server-evidence.json"))
    args = parser.parse_args()

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    existing_obs: list[dict[str, Any]] = []
    if out_path.is_file():
        try:
            doc = json.loads(out_path.read_text(encoding="utf-8"))
            if isinstance(doc.get("observations"), list) and doc.get("gitSha") == args.git_sha:
                existing_obs = [
                    o
                    for o in doc["observations"]
                    if not (
                        o.get("scenarioId") == args.scenario_id
                        and o.get("runId") == args.run_id
                        and o.get("workflowId") == args.workflow_id
                    )
                ]
        except Exception:
            existing_obs = []

    obs = collect_observation(args)
    existing_obs.append(obs)
    payload = {
        "schemaVersion": 1,
        "evidenceKind": "independent-server-observation",
        "jobName": args.job_name,
        "workflowRunId": args.workflow_run_id,
        "runAttempt": args.run_attempt,
        "gitSha": args.git_sha,
        "observations": existing_obs,
    }
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(obs, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

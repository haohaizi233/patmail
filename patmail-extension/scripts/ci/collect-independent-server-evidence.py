"""Independent database evidence collector for Phase 10.3-R5.2F (E06 + F2).

Enforces exact composite target identity:
  (organizationId, installationId, workflowId, runId)

Guarantees:
- Never mixes same-named `runId` across distinct installations.
- Never silently truncates multi-run scenarios at `LIMIT 200`.
- Rejects ambiguous `single-run` queries when zero or >= 2 installations match.
- Uses chunked parameterized composite tuple matching (no Cartesian `IN` cross-product).
- Executes target-scoped reconciliation inside the same read-only snapshot transaction
  (keeping org-wide reconciliation separately as diagnostic only).
- NEVER copies expected or browser-claimed counts.
"""

from __future__ import annotations

import argparse
import hashlib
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
from app.domain.reconciliation import reconcile_raw_vs_projections  # noqa: E402

_TARGET_CHUNK_SIZE = 100


def _row_dict(row: Any) -> dict[str, Any]:
    return dict(row) if hasattr(row, "keys") else {}


def _get(row: Any, key: str, idx: int) -> Any:
    return row[key] if hasattr(row, "keys") else row[idx]


def _canonical_target_digest(targets: list[dict[str, str]]) -> str:
    ordered = sorted(
        targets,
        key=lambda t: (t["organizationId"], t["installationId"], t["workflowId"], t["runId"]),
    )
    return hashlib.sha256(json.dumps(ordered, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()[:16]


def _validate_target_tuple(raw: Any, *, expected_org: str, expected_wf: str) -> dict[str, str]:
    if not isinstance(raw, dict):
        raise ValueError("Each targetRun entry must be a JSON object")
    org_id = str(raw.get("organizationId") or "").strip()
    inst_id = str(raw.get("installationId") or "").strip()
    wf_id = str(raw.get("workflowId") or "").strip()
    run_id = str(raw.get("runId") or "").strip()
    if not (org_id and inst_id and wf_id and run_id):
        raise ValueError(f"targetRun contains empty identity field: {raw!r}")
    if org_id != expected_org:
        raise ValueError(f"targetRun organizationId={org_id!r} outside scenario org={expected_org!r}")
    if wf_id != expected_wf:
        raise ValueError(f"targetRun workflowId={wf_id!r} outside scenario workflow={expected_wf!r}")
    return {
        "organizationId": org_id,
        "installationId": inst_id,
        "workflowId": wf_id,
        "runId": run_id,
    }


def _parse_targets(args: argparse.Namespace) -> list[dict[str, str]]:
    parsed: list[dict[str, str]] = []
    if args.target_runs_json:
        raw_arg = str(args.target_runs_json).strip()
        text = Path(raw_arg[1:]).read_text(encoding="utf-8") if raw_arg.startswith("@") else raw_arg
        items = json.loads(text)
        if not isinstance(items, list):
            raise ValueError("--target-runs-json must be a JSON array")
        parsed.extend(_validate_target_tuple(item, expected_org=args.org_id, expected_wf=args.workflow_id) for item in items)
    for spec in args.target_run or []:
        parts = spec.split("|")
        if len(parts) != 4:
            raise ValueError(f"--target-run must have 4 pipe-separated fields org|inst|wf|run, got: {spec!r}")
        parsed.append(
            _validate_target_tuple(
                {
                    "organizationId": parts[0],
                    "installationId": parts[1],
                    "workflowId": parts[2],
                    "runId": parts[3],
                },
                expected_org=args.org_id,
                expected_wf=args.workflow_id,
            )
        )
    if not parsed and args.installation_id:
        parsed.append(
            _validate_target_tuple(
                {
                    "organizationId": args.org_id,
                    "installationId": args.installation_id,
                    "workflowId": args.workflow_id,
                    "runId": args.run_id,
                },
                expected_org=args.org_id,
                expected_wf=args.workflow_id,
            )
        )
    seen: set[tuple[str, str, str, str]] = set()
    for t in parsed:
        key = (t["organizationId"], t["installationId"], t["workflowId"], t["runId"])
        if key in seen:
            raise ValueError(f"Duplicate targetRun tuple rejected: {key!r}")
        seen.add(key)
    return parsed


def _fetch_by_pairs(
    cur: Any,
    db: Database,
    base_sql: str,
    base_params: tuple[Any, ...],
    pairs: list[tuple[str, str]],
    *,
    inst_col: str = "installation_id",
    run_col: str = "run_id",
    suffix_sql: str = "",
) -> list[Any]:
    """Execute chunked composite (installation_id, run_id) tuple predicates (no Cartesian IN)."""
    rows: list[Any] = []
    for start in range(0, len(pairs), _TARGET_CHUNK_SIZE):
        chunk = pairs[start : start + _TARGET_CHUNK_SIZE]
        pred = " OR ".join(f"({inst_col} = ? AND {run_col} = ?)" for _ in chunk)
        params: list[Any] = list(base_params)
        for inst_id, run_id in chunk:
            params.extend([inst_id, run_id])
        sql = base_sql + f" AND ({pred})" + suffix_sql
        cur.execute(db.adapt_sql(sql), tuple(params))
        rows.extend(cur.fetchall())
    return rows


def collect_observation(args: argparse.Namespace) -> dict[str, Any]:
    db = Database(args.db_url)
    scope_mode = str(args.scope_mode)
    explicit_targets = _parse_targets(args)

    with db.transaction() as conn:
        cur = conn.cursor()
        if db.is_postgres:
            cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")

        if explicit_targets:
            if scope_mode == "single-run" and len(explicit_targets) != 1:
                raise ValueError(f"single-run requires exactly 1 targetRun, got {len(explicit_targets)}")
            if scope_mode == "multi-run" and len(explicit_targets) < 1:
                raise ValueError("multi-run requires at least 1 targetRun")
            target_runs = sorted(
                explicit_targets,
                key=lambda t: (t["organizationId"], t["installationId"], t["workflowId"], t["runId"]),
            )
        elif scope_mode == "single-run":
            # Legacy compatibility: ONLY accept if DB has EXACTLY 1 unambiguous installation for (org, wf, run).
            cur.execute(
                db.adapt_sql(
                    "SELECT DISTINCT installation_id FROM workflow_runs_v2 WHERE organization_id = ? AND workflow_id = ? AND run_id = ?"
                ),
                (args.org_id, args.workflow_id, args.run_id),
            )
            candidates = sorted({str(_get(r, "installation_id", 0)) for r in cur.fetchall()})
            if len(candidates) != 1:
                raise ValueError(
                    f"Ambiguous or missing single-run target (org={args.org_id}, wf={args.workflow_id}, "
                    f"run={args.run_id}): matched installations={candidates}; pass --installation-id or --target-runs-json"
                )
            target_runs = [
                {
                    "organizationId": args.org_id,
                    "installationId": candidates[0],
                    "workflowId": args.workflow_id,
                    "runId": args.run_id,
                }
            ]
        else:
            # Legacy multi-run without explicit target list: read ALL matching runs (no LIMIT 200 truncation!).
            cur.execute(
                db.adapt_sql(
                    "SELECT installation_id, run_id FROM workflow_runs_v2 "
                    "WHERE organization_id = ? AND workflow_id = ? "
                    "ORDER BY installation_id ASC, run_id ASC"
                ),
                (args.org_id, args.workflow_id),
            )
            target_runs = [
                {
                    "organizationId": args.org_id,
                    "installationId": str(_get(r, "installation_id", 0)),
                    "workflowId": args.workflow_id,
                    "runId": str(_get(r, "run_id", 1)),
                }
                for r in cur.fetchall()
            ]
            if not target_runs:
                raise ValueError(f"No runs found for multi-run scope org={args.org_id}, wf={args.workflow_id}")

        target_pairs = [(t["installationId"], t["runId"]) for t in target_runs]

        # 1. Observed workflow_runs_v2 rows for exact target composite pairs.
        run_rows = _fetch_by_pairs(
            cur,
            db,
            "SELECT * FROM workflow_runs_v2 WHERE organization_id = ? AND workflow_id = ?",
            (args.org_id, args.workflow_id),
            target_pairs,
        )
        run_dicts = [dict(r) if hasattr(r, "keys") else {} for r in run_rows]
        observed_target_runs = sorted(
            [
                {
                    "organizationId": args.org_id,
                    "installationId": str(r["installation_id"]),
                    "workflowId": str(r["workflow_id"]),
                    "runId": str(r["run_id"]),
                }
                for r in run_dicts
            ],
            key=lambda t: (t["organizationId"], t["installationId"], t["workflowId"], t["runId"]),
        )
        installation_ids = sorted({t["installationId"] for t in observed_target_runs})
        server_runs = [t["runId"] for t in observed_target_runs]

        # 2. Exact target business_operation_states rows (same snapshot, composite pairs).
        op_rows = _fetch_by_pairs(
            cur,
            db,
            "SELECT * FROM business_operation_states WHERE organization_id = ? AND workflow_id = ?",
            (args.org_id, args.workflow_id),
            target_pairs,
        )
        op_dicts = [dict(r) if hasattr(r, "keys") else {} for r in op_rows]

        outcome_totals: dict[str, int] = {}
        metric_verified: dict[str, int] = {}
        unit_summary_map: dict[tuple[str, str, int], dict[str, Any]] = {}
        for od in op_dicts:
            mk = str(od.get("metric_id") or "default")
            uk = str(od.get("business_unit") or "unknown_unit")
            mv = int(od.get("measurement_version") or 0)
            out_k = str(od.get("effective_outcome") or "unknown")
            cnt = int(od.get("item_count") or 0)
            if not args.metric_id or mk == args.metric_id:
                outcome_totals[out_k] = outcome_totals.get(out_k, 0) + cnt
            if out_k == "verified":
                metric_verified[mk] = metric_verified.get(mk, 0) + cnt
            ukey = (mk, uk, mv)
            bucket = unit_summary_map.setdefault(
                ukey,
                {
                    "metricId": mk,
                    "businessUnit": uk,
                    "measurementVersion": mv,
                    "verified": 0,
                    "failed": 0,
                    "skipped": 0,
                    "pending": 0,
                    "unknown": 0,
                },
            )
            if out_k in bucket:
                bucket[out_k] += cnt

        # 3. Exact target telemetry_events rows (same snapshot, composite pairs).
        ev_rows = _fetch_by_pairs(
            cur,
            db,
            "SELECT * FROM telemetry_events WHERE organization_id = ? AND workflow_id = ?",
            (args.org_id, args.workflow_id),
            target_pairs,
        )
        ev_dicts = [dict(r) if hasattr(r, "keys") else {} for r in ev_rows]

        # 4. Audit trail counts joined by (organization_id, event_id) for exact target events.
        quarantine_states = {
            "catalog_pending_approval",
            "historical_contract_required",
            "contract_unavailable",
            "invalid_catalog_reference",
        }
        eligible_ids: set[str] = set()
        quarantined_ids: set[str] = set()
        promoted_ids: set[str] = set()
        target_ev_ids = sorted({str(e["event_id"]) for e in ev_dicts})
        for e in ev_dicts:
            eid = str(e["event_id"])
            elig = int(e.get("measurement_eligible") or 0)
            cls = str(e.get("measurement_classification") or "")
            if elig == 1:
                eligible_ids.add(eid)
            if elig == 0 and cls in quarantine_states:
                quarantined_ids.add(eid)

        for start in range(0, len(target_ev_ids), _TARGET_CHUNK_SIZE):
            chunk = target_ev_ids[start : start + _TARGET_CHUNK_SIZE]
            ph = ", ".join(["?"] * len(chunk))
            audit_sql = (
                "SELECT event_id, previous_state, resolution_source FROM telemetry_catalog_identity_audit WHERE organization_id = ? AND event_id IN ("  # noqa: S608
                + ph
                + ")"
            )
            cur.execute(db.adapt_sql(audit_sql), (args.org_id, *chunk))
            for ar in cur.fetchall():
                eid = str(_get(ar, "event_id", 0))
                prev_st = str(_get(ar, "previous_state", 1) or "")
                res_src = str(_get(ar, "resolution_source", 2) or "")
                if prev_st in quarantine_states:
                    quarantined_ids.add(eid)
                if res_src == "measurements.reclassify":
                    promoted_ids.add(eid)

        # 5. Target-scoped reconciliation inside the SAME snapshot.
        scoped_cmp = reconcile_raw_vs_projections(
            ev_rows=ev_dicts,
            run_rows=run_dicts,
            op_rows=op_dicts,
        )

        # 6. Org-wide diagnostic reconciliation from the exact same read-only snapshot (stdlib-only, no pydantic/repo).
        cur.execute(db.adapt_sql("SELECT * FROM telemetry_events WHERE organization_id = ?"), (args.org_id,))
        org_evs = [dict(r) if hasattr(r, "keys") else {} for r in cur.fetchall()]
        cur.execute(db.adapt_sql("SELECT * FROM workflow_runs_v2 WHERE organization_id = ?"), (args.org_id,))
        org_runs = [dict(r) if hasattr(r, "keys") else {} for r in cur.fetchall()]
        cur.execute(db.adapt_sql("SELECT * FROM business_operation_states WHERE organization_id = ?"), (args.org_id,))
        org_ops = [dict(r) if hasattr(r, "keys") else {} for r in cur.fetchall()]
        org_rec = reconcile_raw_vs_projections(
            ev_rows=org_evs,
            run_rows=org_runs,
            op_rows=org_ops,
        )

    projection: dict[str, int] = {
        "verified": outcome_totals.get("verified", 0),
        "pending": outcome_totals.get("pending", 0),
        "failed": outcome_totals.get("failed", 0),
        "skipped": outcome_totals.get("skipped", 0),
        "unknown": outcome_totals.get("unknown", 0),
        "totalRuns": len(observed_target_runs),
        "quarantined": len(quarantined_ids),
        "eligible": len(eligible_ids),
        "promoted": len(promoted_ids),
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
        "targetRuns": target_runs,
        "observedTargetRuns": observed_target_runs,
        "targetDigest": _canonical_target_digest(target_runs),
        "installationIds": installation_ids,
        "backend": "postgresql" if args.db_url.startswith(("postgresql://", "postgres://")) else "sqlite",
        "reconciliationConsistent": bool(scoped_cmp.get("consistent", False)),
        "scopedReconciliationConsistent": bool(scoped_cmp.get("consistent", False)),
        "orgReconciliationConsistent": bool(org_rec.get("consistent", False)),
        "serverRuns": server_runs,
        "observedRunIds": server_runs,
        "projection": projection,
        "volumeByUnit": [unit_summary_map[k] for k in sorted(unit_summary_map)],
        "observedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Collect independent SQL-backed server observation evidence")
    parser.add_argument("--db-url", required=True)
    parser.add_argument("--org-id", required=True)
    parser.add_argument("--scenario-id", required=True)
    parser.add_argument("--workflow-id", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--installation-id", default="")
    parser.add_argument("--target-run", action="append", default=[], help="Composite target org|inst|wf|run")
    parser.add_argument("--target-runs-json", default="", help="JSON array or @path of targetRun objects")
    parser.add_argument("--metric-id", default="")
    parser.add_argument("--scope-mode", choices=("single-run", "multi-run"), default="multi-run")
    parser.add_argument("--git-sha", default=os.getenv("GITHUB_SHA", ""))
    parser.add_argument("--workflow-run-id", default=os.getenv("GITHUB_RUN_ID", ""))
    parser.add_argument("--run-attempt", type=int, default=int(os.getenv("GITHUB_RUN_ATTEMPT", "1") or "1"))
    parser.add_argument("--job-name", default=os.getenv("GITHUB_JOB_NAME", "chromium-observability-e2e"))
    parser.add_argument("--out", default=str(REPO_ROOT / "artifacts/observability/independent-server-evidence.json"))
    args = parser.parse_args()

    try:
        obs = collect_observation(args)
    except ValueError as exc:
        print(json.dumps({"errorCode": "INVALID_EVIDENCE_SCOPE", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2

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
                        and o.get("workflowId") == args.workflow_id
                        and (o.get("targetDigest") == obs["targetDigest"] or o.get("runId") == args.run_id)
                    )
                ]
        except Exception:
            existing_obs = []

    existing_obs.append(obs)
    payload = {
        "schemaVersion": 2,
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

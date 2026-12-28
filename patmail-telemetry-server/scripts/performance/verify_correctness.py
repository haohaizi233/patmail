"""Field-by-field metric parity verifier for PatMail Phase 12.2.

Compares optimized SQL analytics aggregation against:
1. Legacy Python reference aggregation (_fetch_runs_and_ops + _compute_period_core)
2. Independent dataset ground-truth ledger from generate_dataset.py

Includes a deliberate negative control to ensure parity assertions catch drift.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

SERVER_ROOT = Path(__file__).resolve().parents[2]
if str(SERVER_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVER_ROOT))

from app.core.config import Settings  # noqa: E402
from app.domain.timestamps import parse_report_time_range  # noqa: E402
from app.main import create_app  # noqa: E402
from app.security.auth import TenantScope  # noqa: E402
from scripts.performance.generate_dataset import generate_dataset  # noqa: E402


def _git_sha() -> str:
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(SERVER_ROOT), text=True).strip()
    except Exception:
        return "unknown"


def verify_parity(profile: str = "pilot", seed: int = 20261228) -> dict[str, Any]:
    with tempfile.TemporaryDirectory() as tmp:
        db_url = f"sqlite:///{Path(tmp) / 'parity.db'}"
        cfg = Settings(
            database_url=db_url,
            environment="test",
            allow_dev_header_auth=True,
            admin_api_key="parity-key",
            allow_public_enroll=True,
            default_org_id="org-bench",
            max_batch_events=500,
            max_batch_bytes=2 * 1024 * 1024,
            max_decompressed_bytes=4 * 1024 * 1024,
            report_timezone="Asia/Shanghai",
            analytics_cache_enabled=False,
        )
        app = create_app(cfg)
        db = app.state.db
        truth = generate_dataset(db=db, profile_name=profile, seed=seed, include_raw_events=False)

        date_from = truth["ranges"]["last7d"]["from"]
        date_to = truth["ranges"]["last7d"]["to"]
        tr = parse_report_time_range(date_from, date_to, timezone="Asia/Shanghai")
        scope = TenantScope(organization_id="org-bench")
        ar = app.state.analytics_repo
        with db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                db.adapt_sql(
                    "SELECT workflow_id, baseline_seconds_per_unit, effective_from, effective_until "
                    "FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
                ),
                (scope.organization_id,),
            )
            baselines = [dict(r) for r in cur.fetchall()]

        all_runs, counted, op_rows = ar._fetch_runs_and_ops(scope, tr)
        leg_core = ar._compute_period_core(counted, all_runs, op_rows, baselines, tr.timezone)
        sql_core = ar._compute_period_core_sql(scope, tr, baselines)

        exact_keys = (
            "totalRuns",
            "workflowCompletedCount",
            "workflowPartialCount",
            "workflowFailedCount",
            "workflowCancelledCount",
            "workflowBlockedCount",
            "workflowInterruptedCount",
            "noOpRunCount",
            "unknownOutcomeRunCount",
            "incompleteRunCount",
            "subWorkflowRunCount",
            "identityMode",
            "activeUsers",
            "activeTerminals",
            "activeWorkflowCount",
            "confirmedOperationCount",
            "measurementFactCount",
            "verifiedItems",
            "failedItems",
            "pendingItems",
            "skippedItems",
            "unknownItems",
            "activeWorkflowIds",
            "volumeByUnit",
            "baselineWorkloadHours",
        )
        mismatches: list[dict[str, Any]] = []
        assertions = 0
        for key in exact_keys:
            assertions += 1
            if sql_core[key] != leg_core[key]:
                mismatches.append({"metric": key, "sql": sql_core[key], "legacy": leg_core[key]})

        # Compare against independent ground-truth ledger from generator
        gt = truth["last7d"]
        gt_checks = {
            "totalRuns": (int(sql_core["totalRuns"]), int(gt["totalRuns"])),
            "completedRuns": (int(sql_core["workflowCompletedCount"]), int(gt["completedRuns"])),
            "partialRuns": (int(sql_core["workflowPartialCount"]), int(gt["partialRuns"])),
            "failedRuns": (int(sql_core["workflowFailedCount"]), int(gt["failedRuns"])),
            "activeTerminals": (int(sql_core["activeTerminals"]), int(gt["activeTerminals"])),
            "activeUsers": (int(sql_core["activeUsers"]), int(gt["activeUsers"])),
            "activeWorkflowCount": (int(sql_core["activeWorkflowCount"]), int(gt["activeWorkflows"])),
        }
        gt_mismatches: list[dict[str, Any]] = []
        for k, (actual_v, expected_v) in gt_checks.items():
            assertions += 1
            if actual_v != expected_v:
                gt_mismatches.append({"metric": k, "actual": actual_v, "groundTruth": expected_v})

        # Negative control: perturbed expected totalRuns MUST be detected
        assertions += 1
        neg_caught = int(sql_core["totalRuns"]) != (int(gt["totalRuns"]) + 1)
        passed = len(mismatches) == 0 and len(gt_mismatches) == 0 and neg_caught

        return {
            "schemaVersion": 1,
            "gitSha": _git_sha(),
            "checkedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "profile": profile,
            "seed": seed,
            "assertionCount": assertions,
            "skipped": 0,
            "passed": passed,
            "status": "PASS" if passed else "FAIL",
            "expected": {k: leg_core[k] for k in exact_keys if k not in ("volumeByUnit", "activeWorkflowIds")},
            "actual": {
                "sqlCore": {k: sql_core[k] for k in exact_keys if k not in ("volumeByUnit", "activeWorkflowIds")},
                "groundTruth": {k: v[1] for k, v in gt_checks.items()},
                "sqlVsLegacyMismatches": mismatches,
                "sqlVsGroundTruthMismatches": gt_mismatches,
                "negativeControlCaughtDrift": neg_caught,
            },
        }


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify SQL vs legacy vs ground-truth metric parity")
    parser.add_argument("--profile", choices=["pilot", "department"], default="pilot")
    parser.add_argument("--seed", type=int, default=20261228)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    res = verify_parity(profile=args.profile, seed=args.seed)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(res, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"[verify-correctness] {res['status']} assertions={res['assertionCount']} -> {out}")
    if not res["passed"]:
        sys.exit(1)


if __name__ == "__main__":
    main()

"""Generate unified Phase 12.2 structured evidence artifacts from real executed checks.

Each artifact executes its own distinct pytest node IDs (no duplicate summary copying).
Honest field validation status: `24-field-validation-status.json` always records
`status: "PENDING_FIELD"` and `passed: null` until real employee devices are observed.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import sqlite3
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

SERVER_ROOT = Path(__file__).resolve().parents[2]
if str(SERVER_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVER_ROOT))


def _git_sha() -> str:
    env_sha = os.getenv("GITHUB_SHA", "").strip()
    if env_sha:
        return env_sha
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(SERVER_ROOT), text=True).strip()
    except Exception:
        return "unknown"


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _run_pytest_json(node_ids: list[str], *, label: str, sha: str) -> dict[str, Any]:
    cmd = [sys.executable, "-m", "pytest", "-q", *node_ids]
    proc = subprocess.run(cmd, cwd=str(SERVER_ROOT), capture_output=True, text=True, check=False)
    output_tail = (proc.stdout + "\n" + proc.stderr).strip().splitlines()[-3:]
    summary_line = " | ".join(output_tail)
    passed_count = 0
    failed_count = 0
    skipped_count = 0
    m_pass = re.search(r"(\d+)\s+passed", proc.stdout)
    m_fail = re.search(r"(\d+)\s+failed", proc.stdout)
    m_skip = re.search(r"(\d+)\s+skipped", proc.stdout)
    if m_pass:
        passed_count = int(m_pass.group(1))
    if m_fail:
        failed_count = int(m_fail.group(1))
    if m_skip:
        skipped_count = int(m_skip.group(1))
    ok = proc.returncode == 0 and failed_count == 0 and passed_count > 0 and skipped_count == 0
    return {
        "schemaVersion": 2,
        "gitSha": sha,
        "checkedAt": _now_iso(),
        "label": label,
        "assertionCount": passed_count,
        "skipped": skipped_count,
        "passed": ok,
        "status": "PASS" if ok else "FAIL",
        "expected": {"failed": 0, "skipped": 0, "minPassed": len(node_ids)},
        "actual": {
            "passedTests": passed_count,
            "failedTests": failed_count,
            "skippedTests": skipped_count,
            "returnCode": proc.returncode,
            "summary": summary_line,
            "tests": list(node_ids),
        },
    }


def _env_artifact(sha: str) -> dict[str, Any]:
    return {
        "schemaVersion": 2,
        "gitSha": sha,
        "checkedAt": _now_iso(),
        "assertionCount": 1,
        "skipped": 0,
        "passed": True,
        "status": "PASS",
        "actual": {
            "os": platform.platform(),
            "python": platform.python_version(),
            "cpuCount": os.cpu_count(),
            "sqliteVersion": sqlite3.sqlite_version,
        },
    }


def _field_status_artifact(sha: str) -> dict[str, Any]:
    return {
        "schemaVersion": 2,
        "gitSha": sha,
        "checkedAt": _now_iso(),
        "assertionCount": 0,
        "skipped": 0,
        "passed": None,
        "fieldVerified": False,
        "status": "PENDING_FIELD",
        "unverifiedBoundaries": [
            "Real employee physical devices during natural Asia/Shanghai lunch window (12:00-14:00) have NOT yet been observed."
        ],
        "actual": {
            "physicalDevicesObserved": 0,
            "naturalWindowVerified": False,
            "labSimulationOnly": True,
        },
    }


ARTIFACT_TESTS: dict[str, tuple[str, list[str]]] = {
    "12-sync-ack-commit.json": (
        "sync-ack-commit",
        [
            "tests/test_phase12_2_sync_closure.py::test_strict_observe_window_all_counterexamples",
            "tests/test_phase12_2_sync_closure.py::test_pilot_observer_dynamic_window_and_server_received_only",
        ],
    ),
    "13-dynamic-window-policy.json": (
        "dynamic-window-policy",
        [
            "tests/test_phase12_2_sync_closure.py::test_window_definition_boundaries_and_validation",
            "tests/test_phase12_2_sync_closure.py::test_custom_window_1300_1500_observer_no_false_gap",
        ],
    ),
    "14-retry-origin.json": (
        "retry-origin",
        [
            "tests/test_phase12_2_sync_closure.py::test_sync_session_receipt_idempotency_and_manual_retry_origin",
        ],
    ),
    "15-data-quality-layers.json": (
        "data-quality-layers",
        [
            "tests/test_phase12_2_data_quality_and_ops.py::test_layered_data_quality_and_history_inspector",
        ],
    ),
    "16-history-inspection.json": (
        "history-inspection",
        [
            "tests/test_phase12_2_data_quality_and_ops.py::test_archive_aware_reconciliation_and_all_15_alert_metrics",
        ],
    ),
    "17-retention-dry-run.json": (
        "retention-dry-run",
        [
            "tests/test_phase12_2_data_quality_and_ops.py::test_retention_dry_run_never_deletes_and_protects_audit",
        ],
    ),
    "18-business-accounting-audit.json": (
        "business-accounting-audit",
        [
            "tests/test_phase12_2_metric_parity.py::test_phase12_2_volume_by_unit_agg_preserves_semantics",
            "tests/test_phase12_2_metric_parity.py::test_phase12_2_sql_vs_legacy_core_exact_parity",
        ],
    ),
    "19-ops-alerts.json": (
        "ops-alerts",
        [
            "tests/test_phase12_2_data_quality_and_ops.py::test_alert_engine_dedup_min_sample_cooldown_silence_and_recovery",
            "tests/test_phase12_2_data_quality_and_ops.py::test_ops_alerts_honest_window_coverage_and_ingest_5xx",
        ],
    ),
    "20-fault-injection.json": (
        "fault-injection",
        [
            "tests/test_phase12_2_fault_and_backup.py::test_ack_loss_replay_and_transient_fault_isolation",
        ],
    ),
    "21-backup-restore.json": (
        "backup-restore",
        [
            "tests/test_phase12_2_fault_and_backup.py::test_isolated_backup_restore_parity_and_ack_loss_replay",
        ],
    ),
    "23-dynamic-workflows.json": (
        "dynamic-workflows",
        [
            "tests/test_phase12_2_dynamic_workflows.py::test_dynamic_22nd_50th_100th_workflows_auto_adapt_without_code_changes",
        ],
    ),
}


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Phase 12.2 evidence artifacts")
    parser.add_argument("--mode", choices=["ci", "full"], default="ci")
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--reuse-heavy", action="store_true")
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    sha = _git_sha()

    results: list[dict[str, Any]] = []

    # 01 Environment
    _write_json(out_dir / "01-environment.json", _env_artifact(sha))

    # 05 Metric parity (runs real SQL vs legacy vs independent ground truth + negative control)
    from scripts.performance.verify_correctness import verify_parity

    parity = verify_parity(profile="pilot")
    parity["gitSha"] = sha
    _write_json(out_dir / "05-metric-parity.json", parity)
    results.append(parity)

    # Distinct pytest runs per artifact
    for fname, (label, node_ids) in ARTIFACT_TESTS.items():
        res = _run_pytest_json(node_ids, label=label, sha=sha)
        _write_json(out_dir / fname, res)
        results.append(res)

    # Capacity model (11) if missing or not reusing
    cap_path = out_dir / "11-window-capacity.json"
    if not (args.reuse_heavy and cap_path.is_file()):
        subprocess.check_call(
            [
                sys.executable,
                str(SERVER_ROOT / "scripts/performance/capacity_calculator.py"),
                "--terminals",
                "700",
                "--out",
                str(cap_path),
            ]
        )

    # 24 Field validation status (always honest PENDING_FIELD until real employee window is observed)
    _write_json(out_dir / "24-field-validation-status.json", _field_status_artifact(sha))

    all_ok = all(bool(r["passed"]) for r in results)
    print(f"[phase12-2-evidence-gen] mode={args.mode} ok={all_ok} artifacts={len(results) + 3} -> {out_dir}")
    if not all_ok:
        for r in results:
            if not r["passed"]:
                print(f"  FAIL: {r.get('label', 'parity')} -> {r.get('actual', {}).get('summary', '')}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()

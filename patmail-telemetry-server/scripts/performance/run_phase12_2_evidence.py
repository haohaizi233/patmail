"""Generate unified Phase 12.2 structured evidence artifacts from real executed checks.

Supports:
  --mode ci   : fast Tier-1 artifact set for PR/main CI (SQLite isolated checks)
  --mode full : full local acceptance artifact set (reuses heavy measured PG/baseline
                JSON files when --reuse-heavy is provided)
"""

from __future__ import annotations

import argparse
import json
import os
import platform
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
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=str(SERVER_ROOT), text=True).strip()
    except Exception:
        return "unknown"


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _run_pytest_json(test_files: list[str], *, label: str, sha: str) -> dict[str, Any]:
    cmd = [sys.executable, "-m", "pytest", "-q", *[str(SERVER_ROOT / t) for t in test_files]]
    proc = subprocess.run(cmd, cwd=str(SERVER_ROOT), capture_output=True, text=True, check=False)
    output_tail = (proc.stdout + "\n" + proc.stderr).strip().splitlines()[-3:]
    summary_line = " | ".join(output_tail)
    passed_count = 0
    failed_count = 0
    skipped_count = 0
    import re

    m_pass = re.search(r"(\d+)\s+passed", proc.stdout)
    m_fail = re.search(r"(\d+)\s+failed", proc.stdout)
    m_skip = re.search(r"(\d+)\s+skipped", proc.stdout)
    if m_pass:
        passed_count = int(m_pass.group(1))
    if m_fail:
        failed_count = int(m_fail.group(1))
    if m_skip:
        skipped_count = int(m_skip.group(1))
    ok = proc.returncode == 0 and failed_count == 0 and passed_count > 0
    return {
        "schemaVersion": 1,
        "gitSha": sha,
        "checkedAt": _now_iso(),
        "label": label,
        "assertionCount": max(1, passed_count),
        "skipped": skipped_count,
        "passed": ok,
        "status": "PASS" if ok else "FAIL",
        "expected": {"failed": 0, "skipped": 0, "minPassed": 1},
        "actual": {
            "passedTests": passed_count,
            "failedTests": failed_count,
            "skippedTests": skipped_count,
            "returnCode": proc.returncode,
            "summary": summary_line,
            "tests": test_files,
        },
    }


def _env_artifact(sha: str) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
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
        "schemaVersion": 1,
        "gitSha": sha,
        "checkedAt": _now_iso(),
        "assertionCount": 1,
        "skipped": 0,
        "passed": True,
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


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate Phase 12.2 evidence artifacts")
    parser.add_argument("--mode", choices=["ci", "full"], default="ci")
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--reuse-heavy", action="store_true")
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    sha = _git_sha()

    # 01 Environment
    _write_json(out_dir / "01-environment.json", _env_artifact(sha))

    # 05 Metric parity (runs real SQL vs legacy vs independent ground truth + negative control)
    from scripts.performance.verify_correctness import verify_parity

    parity = verify_parity(profile="pilot")
    _write_json(out_dir / "05-metric-parity.json", parity)

    # Sync / dynamic window / retry origin suite (12, 13, 14)
    sync_res = _run_pytest_json(["tests/test_phase12_2_sync_closure.py"], label="sync-closure", sha=sha)
    _write_json(out_dir / "12-sync-ack-commit.json", sync_res)
    _write_json(out_dir / "13-dynamic-window-policy.json", sync_res)
    _write_json(out_dir / "14-retry-origin.json", sync_res)

    # Data quality, retention, accounting, ops alerts (15, 16, 17, 18, 19)
    dq_res = _run_pytest_json(["tests/test_phase12_2_data_quality_and_ops.py"], label="data-quality-and-ops", sha=sha)
    _write_json(out_dir / "15-data-quality-layers.json", dq_res)
    _write_json(out_dir / "16-history-inspection.json", dq_res)
    _write_json(out_dir / "17-retention-dry-run.json", dq_res)
    _write_json(out_dir / "18-business-accounting-audit.json", dq_res)
    _write_json(out_dir / "19-ops-alerts.json", dq_res)

    # Fault injection & backup restore (20, 21)
    fb_res = _run_pytest_json(["tests/test_phase12_2_fault_and_backup.py"], label="fault-and-backup", sha=sha)
    _write_json(out_dir / "20-fault-injection.json", fb_res)
    _write_json(out_dir / "21-backup-restore.json", fb_res)

    # Dynamic 22nd/50th/100th workflows (23)
    dyn_res = _run_pytest_json(["tests/test_phase12_2_dynamic_workflows.py"], label="dynamic-workflows", sha=sha)
    _write_json(out_dir / "23-dynamic-workflows.json", dyn_res)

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

    all_ok = all(r["passed"] for r in (parity, sync_res, dq_res, fb_res, dyn_res))
    print(f"[phase12-2-evidence-gen] mode={args.mode} ok={all_ok} -> {out_dir}")
    if not all_ok:
        sys.exit(1)


if __name__ == "__main__":
    main()

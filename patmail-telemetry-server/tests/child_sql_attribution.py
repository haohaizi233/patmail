"""Helpers for launching & verifying tracked child uvicorn SQL attribution (AC1200)."""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

SERVER_ROOT = Path(__file__).resolve().parent.parent


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def verify_child_attribution(
    report: dict[str, Any] | None,
    *,
    expected_node_id: str,
    expected_round_id: str,
    expected_backend: str,
    min_start_ms: int = 0,
) -> tuple[bool, str]:
    """Fail-closed validator for child uvicorn SQL attribution reports."""
    if not isinstance(report, dict):
        return False, "report_missing"
    if str(report.get("nodeId") or "") != expected_node_id:
        return False, f"node_id_mismatch:{report.get('nodeId')!r}"
    if str(report.get("roundId") or "") != expected_round_id:
        return False, f"round_id_mismatch:{report.get('roundId')!r}"
    if not isinstance(report.get("childPid"), int) or int(report["childPid"]) <= 0:
        return False, "invalid_child_pid"
    if int(report.get("recordedAtMs") or 0) < min_start_ms:
        return False, "stale_report_reused"
    actual = str(report.get("actualBackend") or "")
    observed = set(report.get("observedBackends") or [])
    if actual != expected_backend or (observed and observed != {expected_backend}):
        return False, f"backend_mismatch:expected={expected_backend},actual={actual},observed={sorted(observed)}"
    biz_sql = int(report.get("businessSqlCount") or 0)
    if biz_sql <= 0:
        return False, "no_business_sql_executed"
    return True, "verified"


@contextmanager
def managed_tracked_uvicorn(
    *,
    db_url: str,
    org_id: str,
    node_id: str,
    requested_backend: str,
    report_dir: Path,
    admin_api_key: str = "ac1200-admin-key",
) -> Iterator[tuple[int, str, Path, int]]:
    """Yield (port, round_id, report_path, child_pid) for a real child uvicorn subprocess."""
    port = _free_port()
    round_id = uuid.uuid4().hex
    report_path = report_dir / f"child-sql-{round_id}.json"
    env = {
        **os.environ,
        "TELEMETRY_DATABASE_URL": db_url,
        "TELEMETRY_ENV": "test",
        "TELEMETRY_ADMIN_KEY": admin_api_key,
        "TELEMETRY_ALLOW_DEV_HEADER_AUTH": "1",
        "TELEMETRY_DEFAULT_ORG_ID": org_id,
        "TELEMETRY_CHILD_ATTR_META": json.dumps(
            {
                "nodeId": node_id,
                "roundId": round_id,
                "port": port,
                "requestedBackend": requested_backend,
                "reportPath": str(report_path),
                "gitSha": os.getenv("GITHUB_SHA", "local"),
            }
        ),
    }
    proc = subprocess.Popen(
        [sys.executable, "-m", "tests.child_uvicorn_runner"],
        cwd=str(SERVER_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.time() + 15.0
    ready = False
    while time.time() < deadline:
        if proc.poll() is not None:
            out, err = proc.communicate(timeout=2)
            raise RuntimeError(f"child uvicorn exited early ({proc.returncode}): {out} {err}")
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/readyz", timeout=1.0) as r:
                if r.status == 200:
                    ready = True
                    break
        except Exception:
            time.sleep(0.1)
    if not ready:
        proc.kill()
        raise RuntimeError("child uvicorn failed readiness check")
    try:
        yield port, round_id, report_path, int(proc.pid)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=3.0)

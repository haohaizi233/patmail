"""Unified dual-backend pytest configuration & PostgreSQL test evidence emitter (Phase 10.3-R5.2A A03)."""

from __future__ import annotations

import json
import os
import subprocess
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from tests.db_factory import managed_database_url, resolve_backend, verify_database_backend

_SESSION_STATS: dict[str, Any] = {
    "passed": 0,
    "failed": 0,
    "skipped": 0,
    "actualPostgresTests": 0,
    "actualSqliteTests": 0,
    "backendMismatchCount": 0,
    "testFiles": set(),
    "postgresVersion": None,
    "databaseName": None,
}


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    backend = resolve_backend()
    skip_pg = pytest.mark.skip(reason="requires TELEMETRY_TEST_BACKEND=postgresql")
    skip_sqlite = pytest.mark.skip(reason="specific to TELEMETRY_TEST_BACKEND=sqlite")
    for item in items:
        if item.get_closest_marker("postgres_only") and backend != "postgresql":
            item.add_marker(skip_pg)
        if item.get_closest_marker("sqlite_only") and backend == "postgresql":
            item.add_marker(skip_sqlite)


def pytest_runtest_makereport(item: pytest.Item, call: pytest.CallInfo[None]) -> None:
    if call.when == "call":
        backend = resolve_backend()
        rel = str(item.path.name) if hasattr(item, "path") else item.nodeid.split("::", 1)[0]
        if call.excinfo is None:
            _SESSION_STATS["passed"] += 1
            _SESSION_STATS["testFiles"].add(rel)
            if backend == "postgresql":
                _SESSION_STATS["actualPostgresTests"] += 1
            else:
                _SESSION_STATS["actualSqliteTests"] += 1
        elif call.excinfo.errisinstance(pytest.skip.Exception):
            _SESSION_STATS["skipped"] += 1
        else:
            _SESSION_STATS["failed"] += 1
    elif call.when == "setup" and call.excinfo is not None:
        if call.excinfo.errisinstance(pytest.skip.Exception):
            _SESSION_STATS["skipped"] += 1
        else:
            _SESSION_STATS["failed"] += 1


def _resolve_git_sha() -> str:
    env_sha = os.getenv("GITHUB_SHA", "").strip()
    if env_sha:
        return env_sha
    try:
        return subprocess.check_output(["git", "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:
        return "unknown"


def pytest_sessionfinish(session: pytest.Session, exitstatus: int) -> None:
    out_path_raw = os.getenv("TELEMETRY_PG_EVIDENCE_OUT", "").strip()
    if not out_path_raw:
        return
    requested = resolve_backend()
    actual = requested
    pg_version = _SESSION_STATS["postgresVersion"]
    db_name = _SESSION_STATS["databaseName"]
    pg_url = os.getenv("TELEMETRY_DATABASE_URL", "").strip()
    if requested == "postgresql" and pg_url:
        try:
            info = verify_database_backend(pg_url)
            actual = info["actualBackend"]
            pg_version = info["databaseVersion"]
            db_name = info["databaseName"]
        except Exception:
            _SESSION_STATS["backendMismatchCount"] += 1
            actual = "verification_failed"

    payload = {
        "schemaVersion": 1,
        "requestedBackend": requested,
        "actualBackend": actual,
        "postgresVersion": pg_version,
        "databaseName": db_name,
        "totalPassed": _SESSION_STATS["passed"],
        "totalFailed": _SESSION_STATS["failed"],
        "totalSkipped": _SESSION_STATS["skipped"],
        "actualPostgresTests": _SESSION_STATS["actualPostgresTests"],
        "actualSqliteTests": _SESSION_STATS["actualSqliteTests"],
        "backendMismatchCount": _SESSION_STATS["backendMismatchCount"],
        "testFiles": sorted(_SESSION_STATS["testFiles"]),
        "exitStatus": int(exitstatus),
        "gitSha": _resolve_git_sha(),
        "timestamp": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
    }
    out_path = Path(out_path_raw)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


@pytest.fixture
def managed_db_url(tmp_path: Path) -> Iterator[str]:
    """Provide an isolated database URL matching TELEMETRY_TEST_BACKEND (fail-closed)."""
    with managed_database_url(tmp_path, "fx") as url:
        info = verify_database_backend(url)
        if info["actualBackend"] == "postgresql":
            _SESSION_STATS["postgresVersion"] = info["databaseVersion"]
            _SESSION_STATS["databaseName"] = info["databaseName"]
        yield url

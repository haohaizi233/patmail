"""Unified dual-backend pytest configuration & per-test DB backend evidence emitter (Phase 10.3-R5.2C C05)."""

from __future__ import annotations

import json
import os
import subprocess
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from app.core.database import Database
from tests.db_factory import managed_database_url, resolve_backend, verify_database_backend

_ORIG_DB_TRANSACTION = Database.transaction
_TRACKER_LOCK = threading.Lock()
_CURRENT_TEST_NODE: str | None = None
_CURRENT_TEST_START: dict[str, float] = {}
_PER_TEST_STATE: dict[str, dict[str, Any]] = {}
_COLLECTED_COUNT = 0

_SESSION_STATS: dict[str, Any] = {
    "passed": 0,
    "failed": 0,
    "skipped": 0,
    "testFiles": set(),
    "postgresVersion": None,
    "databaseName": None,
}


def _ensure_test_state(nodeid: str) -> dict[str, Any]:
    with _TRACKER_LOCK:
        st = _PER_TEST_STATE.get(nodeid)
        if st is None:
            st = {
                "nodeId": nodeid,
                "requestedBackend": resolve_backend(),
                "fixtureBackend": None,
                "observedBackends": set(),
                "connectionVerified": False,
                "databaseOperationObserved": False,
                "sqlExecuteCount": 0,
                "childBusinessSqlCount": 0,
                "childReports": [],
                "result": "unknown",
                "durationMs": 0.0,
            }
            _PER_TEST_STATE[nodeid] = st
        return st


def record_child_sql_attribution(nodeid: str, report: dict[str, Any]) -> None:
    """Record a verified child uvicorn SQL attribution report separately from parent SQL counts (AC1200)."""
    st = _ensure_test_state(nodeid)
    with _TRACKER_LOCK:
        st.setdefault("childReports", []).append(report)
        actual = str(report.get("actualBackend") or "")
        biz_sql = int(report.get("businessSqlCount") or 0)
        if actual and biz_sql > 0:
            st["observedBackends"].add(actual)
            st["childBusinessSqlCount"] = int(st.get("childBusinessSqlCount", 0)) + biz_sql
            st["databaseOperationObserved"] = True
            if actual == "postgresql":
                st["connectionVerified"] = True


def _classify_test(st: dict[str, Any], *, requires_db: bool) -> str:
    requested = str(st["requestedBackend"])
    observed: set[str] = st["observedBackends"]
    fixture_backend = st["fixtureBackend"]
    if not observed and fixture_backend is None:
        return "backend_unverified" if requires_db else "database_independent"
    if any(b != requested for b in observed) or (fixture_backend is not None and fixture_backend != requested):
        return "backend_mismatch"
    if requested == "postgresql":
        if "postgresql" in observed and st["databaseOperationObserved"]:
            return "postgresql_verified"
        return "backend_unverified"
    if "sqlite" in observed and st["databaseOperationObserved"]:
        return "sqlite_verified"
    return "backend_unverified" if requires_db else "database_independent"


def _record_sql_execution(nodeid: str | None, is_postgres: bool) -> None:
    if nodeid is None:
        return
    st = _ensure_test_state(nodeid)
    backend_name = "postgresql" if is_postgres else "sqlite"
    with _TRACKER_LOCK:
        st["observedBackends"].add(backend_name)
        st["databaseOperationObserved"] = True
        st["sqlExecuteCount"] = int(st.get("sqlExecuteCount", 0)) + 1
        if is_postgres:
            st["connectionVerified"] = True


class _TrackedCursor:
    """Thin proxy recording actual SQL execute/executemany calls without logging SQL text or params (E07)."""

    def __init__(self, inner: Any, nodeid: str | None, is_postgres: bool) -> None:
        self._inner = inner
        self._nodeid = nodeid
        self._is_postgres = is_postgres

    def execute(self, *args: Any, **kwargs: Any) -> Any:
        _record_sql_execution(self._nodeid, self._is_postgres)
        return self._inner.execute(*args, **kwargs)

    def executemany(self, *args: Any, **kwargs: Any) -> Any:
        _record_sql_execution(self._nodeid, self._is_postgres)
        return self._inner.executemany(*args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    def __iter__(self) -> Iterator[Any]:
        return iter(self._inner)

    def __enter__(self) -> _TrackedCursor:
        if hasattr(self._inner, "__enter__"):
            self._inner.__enter__()
        return self

    def __exit__(self, *args: Any) -> Any:
        if hasattr(self._inner, "__exit__"):
            return self._inner.__exit__(*args)
        return False


class _TrackedConnection:
    """Thin proxy wrapping DB connections to distinguish empty transactions from executed SQL (E07)."""

    def __init__(self, inner: Any, nodeid: str | None, is_postgres: bool) -> None:
        self._inner = inner
        self._nodeid = nodeid
        self._is_postgres = is_postgres

    def cursor(self, *args: Any, **kwargs: Any) -> _TrackedCursor:
        return _TrackedCursor(self._inner.cursor(*args, **kwargs), self._nodeid, self._is_postgres)

    def execute(self, *args: Any, **kwargs: Any) -> Any:
        _record_sql_execution(self._nodeid, self._is_postgres)
        return self._inner.execute(*args, **kwargs)

    def executescript(self, *args: Any, **kwargs: Any) -> Any:
        _record_sql_execution(self._nodeid, self._is_postgres)
        return self._inner.executescript(*args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


@contextmanager
def _instrumented_transaction(self: Database, *, immediate: bool = False) -> Iterator[Any]:
    nodeid = _CURRENT_TEST_NODE
    with _ORIG_DB_TRANSACTION(self, immediate=immediate) as conn:
        yield _TrackedConnection(conn, nodeid, self.is_postgres)


def pytest_configure(config: pytest.Config) -> None:
    Database.transaction = _instrumented_transaction  # type: ignore[method-assign]


def pytest_unconfigure(config: pytest.Config) -> None:
    Database.transaction = _ORIG_DB_TRANSACTION  # type: ignore[method-assign]


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    global _COLLECTED_COUNT
    _COLLECTED_COUNT = len(items)
    backend = resolve_backend()
    skip_pg = pytest.mark.skip(reason="requires TELEMETRY_TEST_BACKEND=postgresql")
    skip_sqlite = pytest.mark.skip(reason="specific to TELEMETRY_TEST_BACKEND=sqlite")
    for item in items:
        if item.get_closest_marker("postgres_only") and backend != "postgresql":
            item.add_marker(skip_pg)
        if item.get_closest_marker("sqlite_only") and backend == "postgresql":
            item.add_marker(skip_sqlite)


def pytest_runtest_setup(item: pytest.Item) -> None:
    global _CURRENT_TEST_NODE
    _CURRENT_TEST_NODE = item.nodeid
    _CURRENT_TEST_START[item.nodeid] = time.perf_counter()
    st = _ensure_test_state(item.nodeid)
    fixtures = getattr(item, "fixturenames", ())
    st["requiresDb"] = bool(item.get_closest_marker("postgres_only") or "managed_db_url" in fixtures)


def pytest_runtest_teardown(item: pytest.Item, nextitem: pytest.Item | None) -> None:
    global _CURRENT_TEST_NODE
    _CURRENT_TEST_NODE = None


def pytest_runtest_makereport(item: pytest.Item, call: pytest.CallInfo[None]) -> None:
    st = _ensure_test_state(item.nodeid)
    if call.when == "call":
        rel = str(item.path.name) if hasattr(item, "path") else item.nodeid.split("::", 1)[0]
        started = _CURRENT_TEST_START.get(item.nodeid)
        if started is not None:
            st["durationMs"] = round((time.perf_counter() - started) * 1000.0, 2)
        if call.excinfo is None:
            _SESSION_STATS["passed"] += 1
            _SESSION_STATS["testFiles"].add(rel)
            st["result"] = "passed"
        elif call.excinfo.errisinstance(pytest.skip.Exception):
            _SESSION_STATS["skipped"] += 1
            st["result"] = "skipped"
        else:
            _SESSION_STATS["failed"] += 1
            st["result"] = "failed"
    elif call.when == "setup" and call.excinfo is not None:
        if call.excinfo.errisinstance(pytest.skip.Exception):
            _SESSION_STATS["skipped"] += 1
            st["result"] = "skipped"
        else:
            _SESSION_STATS["failed"] += 1
            st["result"] = "failed"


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
            actual = "verification_failed"

    tests_out: list[dict[str, Any]] = []
    counts = {
        "postgresql_verified": 0,
        "sqlite_verified": 0,
        "database_independent": 0,
        "backend_unverified": 0,
        "backend_mismatch": 0,
    }
    for st in sorted(_PER_TEST_STATE.values(), key=lambda x: str(x["nodeId"])):
        if st["result"] == "skipped":
            continue
        cls = _classify_test(st, requires_db=bool(st.get("requiresDb", False)))
        counts[cls] += 1
        obs_list = sorted(st["observedBackends"])
        tests_out.append(
            {
                "nodeId": st["nodeId"],
                "requestedBackend": st["requestedBackend"],
                "observedBackend": obs_list[0] if len(obs_list) == 1 else (",".join(obs_list) if obs_list else "none"),
                "classification": cls,
                "connectionVerified": bool(st["connectionVerified"]),
                "databaseOperationObserved": bool(st["databaseOperationObserved"]),
                "sqlExecuteCount": int(st.get("sqlExecuteCount", 0)),
                "parentSqlExecuteCount": int(st.get("sqlExecuteCount", 0)),
                "childBusinessSqlCount": int(st.get("childBusinessSqlCount", 0)),
                "childProcessCount": len(st.get("childReports") or []),
                "databaseIndependent": cls == "database_independent",
                "result": st["result"],
                "durationMs": float(st["durationMs"]),
            }
        )

    payload = {
        "schemaVersion": 2,
        "requestedBackend": requested,
        "actualBackend": actual,
        "postgresVersion": pg_version,
        "databaseName": db_name,
        "collected": _COLLECTED_COUNT,
        "executed": len(tests_out),
        "totalPassed": _SESSION_STATS["passed"],
        "totalFailed": _SESSION_STATS["failed"],
        "totalSkipped": _SESSION_STATS["skipped"],
        "postgresqlVerified": counts["postgresql_verified"],
        "sqliteVerified": counts["sqlite_verified"],
        "databaseIndependent": counts["database_independent"],
        "backendUnverified": counts["backend_unverified"],
        "backendMismatch": counts["backend_mismatch"],
        # Backward-compatible fields
        "actualPostgresTests": counts["postgresql_verified"],
        "actualSqliteTests": counts["sqlite_verified"],
        "backendMismatchCount": counts["backend_mismatch"],
        "testFiles": sorted(_SESSION_STATS["testFiles"]),
        "tests": tests_out,
        "exitStatus": int(exitstatus),
        "gitSha": _resolve_git_sha(),
        "timestamp": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
    }
    out_path = Path(out_path_raw)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


@pytest.fixture
def managed_db_url(tmp_path: Path, request: pytest.FixtureRequest) -> Iterator[str]:
    """Provide an isolated database URL matching TELEMETRY_TEST_BACKEND (fail-closed)."""
    with managed_database_url(tmp_path, "fx") as url:
        info = verify_database_backend(url)
        st = _ensure_test_state(request.node.nodeid)
        with _TRACKER_LOCK:
            st["fixtureBackend"] = info["actualBackend"]
            if info["actualBackend"] == "postgresql":
                st["connectionVerified"] = True
                _SESSION_STATS["postgresVersion"] = info["databaseVersion"]
                _SESSION_STATS["databaseName"] = info["databaseName"]
        yield url

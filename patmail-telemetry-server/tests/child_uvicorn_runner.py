"""Test-only uvicorn child-process launcher with phase-separated SQL execution attribution (AC1200).

ZERO changes to production `app/` endpoints. Activated exclusively by test harness via
`TELEMETRY_CHILD_ATTR_META` JSON environment variable.
"""

from __future__ import annotations

import atexit
import json
import os
import signal
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import Request

from app.core.database import Database
from app.main import create_app


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def main() -> int:
    meta = json.loads(os.environ["TELEMETRY_CHILD_ATTR_META"])
    report_path = Path(meta["reportPath"])
    port = int(meta["port"])
    node_id = str(meta["nodeId"])
    round_id = str(meta["roundId"])
    requested_backend = str(meta["requestedBackend"])
    git_sha = str(meta.get("gitSha") or os.getenv("GITHUB_SHA", "local"))

    lock = threading.Lock()
    tls = threading.local()
    tls.phase = "startup_migration"

    counts: dict[str, int] = {
        "startupSqlCount": 0,
        "healthSqlCount": 0,
        "businessSqlCount": 0,
        "otherSqlCount": 0,
        "emptyTxCount": 0,
        "businessRequests": 0,
        "healthRequests": 0,
    }
    observed_backends: set[str] = set()
    db_version: list[str] = ["unknown"]
    actual_backend: list[str] = ["unknown"]

    orig_tx = Database.transaction

    def _inc_sql(is_postgres: bool) -> None:
        phase = str(getattr(tls, "phase", "other"))
        with lock:
            observed_backends.add("postgresql" if is_postgres else "sqlite")
            if phase == "startup_migration":
                counts["startupSqlCount"] += 1
            elif phase == "health_check":
                counts["healthSqlCount"] += 1
            elif phase == "business_request":
                counts["businessSqlCount"] += 1
            else:
                counts["otherSqlCount"] += 1

    class _ChildCursor:
        def __init__(self, inner: Any, is_pg: bool, tx_flag: list[bool]) -> None:
            self._inner = inner
            self._is_pg = is_pg
            self._tx_flag = tx_flag

        def execute(self, *args: Any, **kwargs: Any) -> Any:
            self._tx_flag[0] = True
            _inc_sql(self._is_pg)
            return self._inner.execute(*args, **kwargs)

        def executemany(self, *args: Any, **kwargs: Any) -> Any:
            self._tx_flag[0] = True
            _inc_sql(self._is_pg)
            return self._inner.executemany(*args, **kwargs)

        def __getattr__(self, name: str) -> Any:
            return getattr(self._inner, name)

        def __iter__(self) -> Iterator[Any]:
            return iter(self._inner)

        def __enter__(self) -> _ChildCursor:
            if hasattr(self._inner, "__enter__"):
                self._inner.__enter__()
            return self

        def __exit__(self, *args: Any) -> Any:
            if hasattr(self._inner, "__exit__"):
                return self._inner.__exit__(*args)
            return False

    class _ChildConn:
        def __init__(self, inner: Any, is_pg: bool, tx_flag: list[bool]) -> None:
            self._inner = inner
            self._is_pg = is_pg
            self._tx_flag = tx_flag

        def cursor(self, *args: Any, **kwargs: Any) -> _ChildCursor:
            return _ChildCursor(self._inner.cursor(*args, **kwargs), self._is_pg, self._tx_flag)

        def execute(self, *args: Any, **kwargs: Any) -> Any:
            self._tx_flag[0] = True
            _inc_sql(self._is_pg)
            return self._inner.execute(*args, **kwargs)

        def executescript(self, *args: Any, **kwargs: Any) -> Any:
            self._tx_flag[0] = True
            _inc_sql(self._is_pg)
            return self._inner.executescript(*args, **kwargs)

        def __getattr__(self, name: str) -> Any:
            return getattr(self._inner, name)

    @contextmanager
    def _tracked_tx(self: Database, *, immediate: bool = False) -> Iterator[Any]:
        tx_flag = [False]
        with orig_tx(self, immediate=immediate) as conn:
            try:
                yield _ChildConn(conn, self.is_postgres, tx_flag)
            finally:
                if not tx_flag[0]:
                    with lock:
                        counts["emptyTxCount"] += 1

    Database.transaction = _tracked_tx  # type: ignore[method-assign]

    app = create_app()

    # Probe actual DB backend/version directly (excluded from business SQL count).
    tls.phase = "startup_migration"
    if app.state.db.is_postgres:
        import psycopg2  # type: ignore[import-untyped]

        c = psycopg2.connect(app.state.db.database_url)
        try:
            with c.cursor() as cur:
                cur.execute("SELECT version()")
                row = cur.fetchone()
                db_version[0] = str(row[0]).split(",")[0] if row else "postgresql"
                actual_backend[0] = "postgresql"
        finally:
            c.close()
    else:
        actual_backend[0] = "sqlite"
        db_version[0] = f"SQLite {sqlite3.sqlite_version}"

    def _flush_report() -> None:
        with lock:
            payload = {
                "schemaVersion": 1,
                "nodeId": node_id,
                "roundId": round_id,
                "childPid": os.getpid(),
                "requestedBackend": requested_backend,
                "actualBackend": actual_backend[0],
                "observedBackends": sorted(observed_backends),
                "databaseVersion": db_version[0],
                "gitSha": git_sha,
                "recordedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                "recordedAtMs": int(time.time() * 1000),
                **counts,
            }
        _atomic_write_json(report_path, payload)

    @app.middleware("http")
    async def _phase_tagger(request: Request, call_next: Any) -> Any:
        path = request.url.path
        if path in {"/healthz", "/readyz"}:
            tls.phase = "health_check"
            with lock:
                counts["healthRequests"] += 1
        elif path.startswith("/api/v1/"):
            tls.phase = "business_request"
            with lock:
                counts["businessRequests"] += 1
        else:
            tls.phase = "other"
        try:
            resp = await call_next(request)
            return resp
        finally:
            _flush_report()
            tls.phase = "other"

    tls.phase = "other"
    _flush_report()
    atexit.register(_flush_report)
    signal.signal(signal.SIGTERM, lambda *_a: (_flush_report(), os._exit(0)))

    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Phase 10.3-R5.2C C05: Per-test database backend classification & evidence reconciliation tests."""

from __future__ import annotations

from app.core.database import Database
from tests.conftest import _classify_test


def test_c05_pure_logic_classified_as_database_independent() -> None:
    st = {
        "requestedBackend": "postgresql",
        "fixtureBackend": None,
        "observedBackends": set(),
        "databaseOperationObserved": False,
    }
    assert _classify_test(st, requires_db=False) == "database_independent"


def test_c05_db_test_without_observed_operation_is_unverified() -> None:
    st = {
        "requestedBackend": "postgresql",
        "fixtureBackend": "postgresql",
        "observedBackends": set(),
        "databaseOperationObserved": False,
    }
    assert _classify_test(st, requires_db=True) == "backend_unverified"


def test_c05_sqlite_observed_under_postgresql_is_mismatch() -> None:
    st = {
        "requestedBackend": "postgresql",
        "fixtureBackend": "postgresql",
        "observedBackends": {"sqlite"},
        "databaseOperationObserved": True,
    }
    assert _classify_test(st, requires_db=True) == "backend_mismatch"


def test_c05_real_pg_operation_is_postgresql_verified() -> None:
    st = {
        "requestedBackend": "postgresql",
        "fixtureBackend": "postgresql",
        "observedBackends": {"postgresql"},
        "databaseOperationObserved": True,
    }
    assert _classify_test(st, requires_db=True) == "postgresql_verified"


def test_c05_real_db_operation_records_observed_backend(managed_db_url: str) -> None:
    db = Database(managed_db_url)
    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT 1")
        assert cur.fetchone() is not None


def test_d08_fixture_probe_without_app_sql_is_not_postgresql_verified() -> None:
    st = {
        "requestedBackend": "postgresql",
        "fixtureBackend": "postgresql",
        "observedBackends": set(),
        "connectionVerified": True,
        "databaseOperationObserved": False,
    }
    assert _classify_test(st, requires_db=True) == "backend_unverified"


def test_e07_empty_transaction_is_not_verified_until_sql_executes(managed_db_url: str, request: object) -> None:
    import sys

    mod = sys.modules.get("conftest") or sys.modules.get("tests.conftest")
    assert mod is not None
    nodeid = request.node.nodeid  # type: ignore[attr-defined]
    db = Database(managed_db_url)
    # Empty transaction MUST NOT mark databaseOperationObserved or increment sqlExecuteCount.
    with db.transaction():
        pass
    st_empty = mod._ensure_test_state(nodeid)
    assert st_empty["databaseOperationObserved"] is False
    assert st_empty["sqlExecuteCount"] == 0
    assert mod._classify_test(st_empty, requires_db=True) == "backend_unverified"

    # Executing real SQL flips databaseOperationObserved=True and increments sqlExecuteCount.
    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute("SELECT 1")
        assert cur.fetchone() is not None
    st_after = mod._ensure_test_state(nodeid)
    assert st_after["databaseOperationObserved"] is True
    assert st_after["sqlExecuteCount"] >= 1

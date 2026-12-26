"""Dual-backend test database factory (SQLite + isolated PostgreSQL 16 schemas).

When TELEMETRY_TEST_BACKEND=postgresql:
- Fails closed if TELEMETRY_DATABASE_URL is missing or not postgresql://
- Creates a unique schema per test and sets search_path via options
- Prints sanitized backend/version/migration metadata (never credentials)
- Drops the schema on cleanup
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlparse

from app.core.config import Settings

MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"


def latest_migration_version() -> str:
    files = sorted(MIGRATIONS_DIR.glob("*.sql"))
    return files[-1].name if files else "none"


def resolve_backend() -> str:
    raw = os.getenv("TELEMETRY_TEST_BACKEND", "sqlite").strip().lower()
    if raw not in {"sqlite", "postgresql"}:
        raise RuntimeError(f"Unsupported TELEMETRY_TEST_BACKEND={raw!r}")
    return raw


def verify_database_backend(database_url: str) -> dict[str, str]:
    """Execute a live query against database_url to verify actual backend, version, database, and schema."""
    requested = resolve_backend()
    is_pg = database_url.startswith(("postgresql://", "postgres://"))
    if is_pg:
        import psycopg2  # type: ignore[import-untyped]

        conn = psycopg2.connect(database_url)
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT version(), current_database(), current_schema()")
                row = cur.fetchone()
                if not row:
                    raise RuntimeError("Failed to read PostgreSQL backend identity")
                ver = str(row[0]).split(",")[0]
                info = {
                    "requestedBackend": requested,
                    "actualBackend": "postgresql",
                    "databaseVersion": ver,
                    "databaseName": str(row[1]),
                    "schemaName": str(row[2]),
                }
        finally:
            conn.close()
    else:
        import sqlite3

        info = {
            "requestedBackend": requested,
            "actualBackend": "sqlite",
            "databaseVersion": f"SQLite {sqlite3.sqlite_version}",
            "databaseName": database_url.removeprefix("sqlite:///"),
            "schemaName": "main",
        }
    if requested != info["actualBackend"]:
        raise RuntimeError(
            f"Backend mismatch: requested={requested!r} actual={info['actualBackend']!r} url_scheme={database_url.split(':', 1)[0]!r}"
        )
    return info


@contextmanager
def managed_database_url(tmp_path: Path, prefix: str = "test") -> Iterator[str]:
    backend = resolve_backend()
    if backend == "sqlite":
        db_path = tmp_path / f"{prefix}.db"
        yield f"sqlite:///{db_path}"
        return

    pg_url = os.getenv("TELEMETRY_DATABASE_URL", "").strip()
    if not pg_url or not pg_url.startswith(("postgresql://", "postgres://")):
        raise RuntimeError("TELEMETRY_TEST_BACKEND=postgresql requires a valid TELEMETRY_DATABASE_URL")

    import psycopg2  # type: ignore[import-untyped]
    from psycopg2 import sql  # type: ignore[import-untyped]

    schema = f"patmail_test_{prefix}_{uuid.uuid4().hex[:10]}"
    conn = psycopg2.connect(pg_url)
    conn.autocommit = True
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT version()")
            ver_row = cur.fetchone()
            db_ver = str(ver_row[0]).split(",")[0] if ver_row else "unknown"
            print(f"database_backend=postgresql database_version={db_ver} migration_version={latest_migration_version()}")
            cur.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(schema)))
    finally:
        conn.close()

    parsed = urlparse(pg_url)
    sep = "&" if parsed.query else ""
    scoped_url = f"{pg_url}{'&' if '?' in pg_url else '?'}{sep}options=-csearch_path%3D{schema}"
    # Avoid double '&' when query is empty
    scoped_url = scoped_url.replace("?&", "?")
    try:
        yield scoped_url
    finally:
        cleanup = psycopg2.connect(pg_url)
        cleanup.autocommit = True
        try:
            with cleanup.cursor() as cur:
                cur.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(schema)))
        finally:
            cleanup.close()


def make_test_settings(database_url: str, default_org_id: str = "org-p101r") -> Settings:
    return Settings(
        database_url=database_url,
        environment="test",
        admin_api_key="test-admin-key-not-prod",
        max_batch_events=1000,
        max_batch_bytes=4 * 1024 * 1024,
        max_decompressed_bytes=8 * 1024 * 1024,
        allow_dev_header_auth=False,
        allow_public_enroll=False,
        allow_auto_enroll=False,
        default_org_id=default_org_id,
    )

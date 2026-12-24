"""Database abstraction supporting PostgreSQL (psycopg2) and SQLite (sqlite3)."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any


class Database:
    def __init__(self, database_url: str) -> None:
        self.database_url = database_url
        self.is_postgres = database_url.startswith(("postgres://", "postgresql://"))
        if not self.is_postgres:
            raw_path = database_url.removeprefix("sqlite:///")
            self.sqlite_path = Path(raw_path)
            if str(self.sqlite_path) != ":memory:":
                self.sqlite_path.parent.mkdir(parents=True, exist_ok=True)
        else:
            self.sqlite_path = Path(":memory:")

    def _connect(self) -> Any:
        if self.is_postgres:
            import psycopg2
            from psycopg2.extras import RealDictCursor

            return psycopg2.connect(self.database_url, cursor_factory=RealDictCursor)
        conn = sqlite3.connect(str(self.sqlite_path), timeout=30.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA busy_timeout=5000;")
        return conn

    def adapt_sql(self, sql: str) -> str:
        if self.is_postgres:
            return sql.replace("?", "%s")
        return sql

    @contextmanager
    def transaction(self) -> Iterator[Any]:
        conn = self._connect()
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def init_schema(self, migration_path: Path) -> None:
        ddl = migration_path.read_text(encoding="utf-8")
        with self.transaction() as conn:
            if self.is_postgres:
                with conn.cursor() as cur:
                    for stmt in [s.strip() for s in ddl.split(";") if s.strip()]:
                        cur.execute(stmt)
            else:
                conn.executescript(ddl)

    def health_check(self) -> bool:
        try:
            with self.transaction() as conn:
                cur = conn.cursor()
                cur.execute("SELECT 1")
                cur.fetchone()
            return True
        except Exception:
            return False

import json
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from patmail_desktop.domain.models import TERMINAL_STATES, UpdateState

_SCHEMA = """
CREATE TABLE IF NOT EXISTS installed_extensions(target TEXT PRIMARY KEY, version TEXT NOT NULL, digest TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS installed_versions (
  id INTEGER PRIMARY KEY, target TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL, backup TEXT NOT NULL,
  channel TEXT NOT NULL, size INTEGER NOT NULL, notes TEXT NOT NULL, installed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(target, version, digest)
);
CREATE TABLE IF NOT EXISTS release_cache (cache_key TEXT PRIMARY KEY, etag TEXT, payload TEXT);
CREATE TABLE IF NOT EXISTS download_tasks (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS update_transactions (
  id TEXT PRIMARY KEY, target TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS update_events (
  id INTEGER PRIMARY KEY, transaction_id TEXT, state TEXT NOT NULL, detail TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS health_check_records (
  id INTEGER PRIMARY KEY, transaction_id TEXT NOT NULL, version TEXT NOT NULL, healthy INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS security_events (
  id INTEGER PRIMARY KEY, detail TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS application_settings (setting TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


class Repository:
    def __init__(self, path: Path) -> None:
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.open() as db:
            version = db.execute("PRAGMA user_version").fetchone()[0]
            if version not in (0, 1):
                raise ValueError("数据库版本高于当前客户端支持范围")
            db.execute("PRAGMA journal_mode = WAL")
            if version == 0:
                db.executescript("BEGIN IMMEDIATE;\n" + _SCHEMA + "PRAGMA user_version = 1;\nCOMMIT;")

    @contextmanager
    def open(self) -> Iterator[sqlite3.Connection]:
        db = sqlite3.connect(self.path, timeout=5.0)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA synchronous = FULL")
            with db:
                yield db
        finally:
            db.close()

    def save(self, row: dict[str, Any], state: UpdateState, detail: str = "") -> None:
        with self.open() as db:
            key = row["id"]
            db.execute(
                """INSERT INTO update_transactions VALUES (?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET state = excluded.state, payload = excluded.payload""",
                (key, row["target"], state, json.dumps(row)),
            )
            db.execute(
                "INSERT INTO update_events(transaction_id, state, detail) VALUES (?, ?, ?)",
                (key, state, detail),
            )

    def pending(self) -> list[dict[str, Any]]:
        finished = ",".join(f"'{state.value}'" for state in sorted(TERMINAL_STATES, key=str))
        with self.open() as db:
            return [
                {**json.loads(row["payload"]), "state": row["state"]}
                for row in db.execute(
                    f"SELECT state, payload FROM update_transactions WHERE state NOT IN ({finished}) ORDER BY rowid"
                )
            ]

    def events(self) -> list[dict[str, Any]]:
        with self.open() as db:
            return [dict(row) for row in db.execute("SELECT * FROM update_events ORDER BY id DESC LIMIT 300")]

    def health(self, key: str, version: str, healthy: bool) -> None:
        with self.open() as db:
            db.execute(
                "INSERT INTO health_check_records(transaction_id, version, healthy) VALUES (?, ?, ?)",
                (key, version, healthy),
            )

    def commit(self, row: dict[str, Any]) -> None:
        with self.open() as db:
            key = row["id"]
            db.execute("UPDATE update_transactions SET state = 'COMMITTED' WHERE id = ?", (key,))
            db.execute(
                "INSERT INTO update_events(transaction_id, state, detail) VALUES (?, 'COMMITTED', '')", (key,)
            )
            self._record_release(db, row)

    def record_release(self, row: dict[str, Any]) -> None:
        """Bookkeep a verified release without touching transaction state.

        First-install rows keep their own terminal state (COMPLETED /
        COMPLETED_WITH_WARNINGS) while still landing in the shared release
        bookkeeping the OTA engine verifies against.
        """
        with self.open() as db:
            self._record_release(db, row)

    @staticmethod
    def _record_release(db: sqlite3.Connection, row: dict[str, Any]) -> None:
        target = row["target"]
        db.execute(
            """INSERT INTO installed_extensions VALUES (?, ?, ?) ON CONFLICT(target) DO UPDATE
            SET version = excluded.version, digest = excluded.digest""",
            (target, row["version"], row["new_digest"]),
        )
        db.execute(
            """INSERT INTO installed_versions(target,version,digest,backup,channel,size,notes)
            VALUES (?,?,?,'',?,?,?) ON CONFLICT(target,version,digest) DO UPDATE SET backup = '' """,
            (target, row["version"], row["new_digest"], row["channel"], row["size"], row["notes"]),
        )
        if row.get("old_semver"):
            db.execute(
                "UPDATE installed_versions SET backup = ? WHERE target = ? AND version = ? AND digest = ?",
                (row["backup"], target, row["old_semver"], row["old_digest"]),
            )

    def history(self) -> list[dict[str, Any]]:
        with self.open() as db:
            return [
                dict(row)
                for row in db.execute(
                    "SELECT v.*, (v.digest = e.digest AND v.version = e.version) AS current "
                    "FROM installed_versions v JOIN installed_extensions e USING (target) ORDER BY v.id DESC"
                )
            ]

    def current(self, target: Path) -> dict[str, Any] | None:
        with self.open() as db:
            row = db.execute("SELECT * FROM installed_extensions WHERE target = ?", (str(target),)).fetchone()
            return dict(row) if row else None

    def failed_release(self, target: Path, version: str, package_digest: str) -> bool:
        with self.open() as db:
            rows = db.execute(
                "SELECT payload FROM update_transactions WHERE target = ? AND state = 'ROLLED_BACK'",
                (str(target),),
            )
            return any(
                (data := json.loads(row["payload"])).get("version") == version
                and data.get("package_digest") == package_digest
                for row in rows
            )

    def release_digests(self, target: Path, version: str) -> set[str]:
        with self.open() as db:
            rows = db.execute(
                "SELECT payload FROM update_transactions WHERE target = ? AND state IN ('COMMITTED', 'ROLLED_BACK')",
                (str(target),),
            )
            return {
                value
                for row in rows
                if (data := json.loads(row["payload"])).get("version") == version
                and isinstance(value := data.get("package_digest"), str)
            }

    def forgotten_backup(self, key: int) -> None:
        with self.open() as db:
            db.execute("UPDATE installed_versions SET backup = '' WHERE id = ?", (key,))

    def settings(self) -> dict[str, Any]:
        with self.open() as db:
            return {
                row["setting"]: json.loads(row["value"])
                for row in db.execute("SELECT * FROM application_settings")
            }

    def set_settings(self, values: dict[str, Any]) -> None:
        with self.open() as db:
            db.executemany(
                "INSERT INTO application_settings VALUES (?, ?) ON CONFLICT(setting) DO UPDATE SET value = excluded.value",
                [(key, json.dumps(value)) for key, value in values.items()],
            )

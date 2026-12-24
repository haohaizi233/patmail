"""Enhanced local SQLite persistence for PatMail Desktop Manager telemetry mirroring.

Stores ONLY sanitized telemetry events under `%LOCALAPPDATA%\\PatMail\\Telemetry\\telemetry.db`.
Never writes inside the extension `dist/` directory and never accepts arbitrary file paths.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

MAX_BATCH_EVENTS = 100
MAX_EVENT_BYTES = 8 * 1024
_SENSITIVE_KEY_RE = re.compile(
    r"cookie|authorization|token|secret|password|apikey|api_key|mail_?body", re.IGNORECASE
)


def default_telemetry_dir() -> Path:
    local_app_data = os.getenv("LOCALAPPDATA")
    if local_app_data:
        return Path(local_app_data) / "PatMail" / "Telemetry"
    return Path.home() / ".patmail" / "telemetry"


class DesktopTelemetryStore:
    def __init__(self, base_dir: Path | None = None) -> None:
        self.base_dir = (base_dir or default_telemetry_dir()).resolve()
        self.db_path = self.base_dir / "telemetry.db"
        self.base_dir.mkdir(parents=True, exist_ok=True)
        (self.base_dir / "spool").mkdir(exist_ok=True)
        (self.base_dir / "exports").mkdir(exist_ok=True)
        (self.base_dir / "state").mkdir(exist_ok=True)
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        return conn

    def _init_db(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS mirrored_events (
                    event_id TEXT PRIMARY KEY,
                    installation_id TEXT NOT NULL,
                    sequence INTEGER NOT NULL,
                    extension_id TEXT NOT NULL,
                    event_type TEXT NOT NULL,
                    occurred_at TEXT NOT NULL,
                    mirrored_at TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    UNIQUE (installation_id, sequence)
                )
                """
            )

    def append_batch(self, extension_id: str, events: list[dict[str, Any]]) -> dict[str, Any]:
        if not isinstance(events, list) or len(events) > MAX_BATCH_EVENTS:
            return {"ok": False, "error": "invalid_batch_size"}
        now = datetime.now(UTC).isoformat()
        accepted: list[str] = []
        duplicates: list[str] = []
        rejected: list[str] = []
        with self._connect() as conn:
            for item in events:
                if not isinstance(item, dict):
                    rejected.append("invalid")
                    continue
                event_id = item.get("eventId")
                installation_id = item.get("installationId")
                sequence = item.get("sequence")
                event_type = item.get("eventType")
                occurred_at = item.get("occurredAt")
                if (
                    item.get("schemaVersion") != 1
                    or not isinstance(event_id, str)
                    or not isinstance(installation_id, str)
                    or not isinstance(sequence, int)
                    or not isinstance(event_type, str)
                    or not isinstance(occurred_at, str)
                ):
                    rejected.append(str(event_id or "invalid"))
                    continue
                attrs = item.get("attributes")
                if isinstance(attrs, dict) and any(_SENSITIVE_KEY_RE.search(str(k)) for k in attrs):
                    rejected.append(event_id)
                    continue
                encoded = json.dumps(item, separators=(",", ":"), ensure_ascii=False)
                if len(encoded.encode("utf-8")) > MAX_EVENT_BYTES:
                    rejected.append(event_id)
                    continue
                cur = conn.execute(
                    "INSERT OR IGNORE INTO mirrored_events "
                    "(event_id, installation_id, sequence, extension_id, event_type, occurred_at, mirrored_at, payload_json) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        event_id,
                        installation_id,
                        sequence,
                        extension_id,
                        event_type,
                        occurred_at,
                        now,
                        encoded,
                    ),
                )
                if cur.rowcount == 1:
                    accepted.append(event_id)
                else:
                    duplicates.append(event_id)
        return {
            "ok": True,
            "acceptedEventIds": [*accepted, *duplicates],
            "newCount": len(accepted),
            "duplicateCount": len(duplicates),
            "rejectedCount": len(rejected),
        }

    def query_status(self) -> dict[str, Any]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS cnt, MAX(mirrored_at) AS latest FROM mirrored_events"
            ).fetchone()
        return {
            "ok": True,
            "mirroredCount": int(row["cnt"]) if row else 0,
            "lastMirroredAt": str(row["latest"]) if row and row["latest"] else None,
            "storageMode": "sqlite_mirror",
        }

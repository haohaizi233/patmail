"""Database abstraction supporting PostgreSQL (psycopg2) and SQLite (sqlite3)."""

from __future__ import annotations

import json
import re
import sqlite3
import threading
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any


class Database:
    def __init__(self, database_url: str, *, pool_min: int = 1, pool_max: int = 20) -> None:
        self.database_url = database_url
        self.is_postgres = database_url.startswith(("postgres://", "postgresql://"))
        self._pool_min = max(1, int(pool_min))
        self._pool_max = max(self._pool_min, int(pool_max))
        self._pool_lock = threading.Lock()
        self._pg_pool: Any = None
        if not self.is_postgres:
            raw_path = database_url.removeprefix("sqlite:///")
            self.sqlite_path = Path(raw_path)
            if str(self.sqlite_path) != ":memory:":
                self.sqlite_path.parent.mkdir(parents=True, exist_ok=True)
        else:
            self.sqlite_path = Path(":memory:")

    def _ensure_pg_pool(self) -> Any:
        if self._pg_pool is not None:
            return self._pg_pool
        with self._pool_lock:
            if self._pg_pool is None:
                from psycopg2.extras import RealDictCursor
                from psycopg2.pool import ThreadedConnectionPool

                self._pg_pool = ThreadedConnectionPool(
                    self._pool_min,
                    self._pool_max,
                    self.database_url,
                    cursor_factory=RealDictCursor,
                )
        return self._pg_pool

    def close_pool(self) -> None:
        with self._pool_lock:
            if self._pg_pool is not None:
                self._pg_pool.closeall()
                self._pg_pool = None

    def pool_stats(self) -> dict[str, Any]:
        if not self.is_postgres:
            return {"backend": "sqlite", "pooled": False}
        pool = self._pg_pool
        if pool is None:
            return {
                "backend": "postgresql",
                "pooled": True,
                "initialized": False,
                "minConn": self._pool_min,
                "maxConn": self._pool_max,
            }
        return {
            "backend": "postgresql",
            "pooled": True,
            "initialized": True,
            "minConn": self._pool_min,
            "maxConn": self._pool_max,
            "inUse": len(getattr(pool, "_used", {})),
            "idle": len(getattr(pool, "_pool", [])),
        }

    def _connect(self) -> Any:
        if self.is_postgres:
            return self._ensure_pg_pool().getconn()
        conn = sqlite3.connect(str(self.sqlite_path), timeout=30.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA temp_store=MEMORY;")
        conn.execute("PRAGMA cache_size=-32000;")
        conn.execute("PRAGMA busy_timeout=5000;")
        return conn

    def adapt_sql(self, sql: str) -> str:
        if self.is_postgres:
            return sql.replace("?", "%s")
        return sql

    @contextmanager
    def transaction(self, *, immediate: bool = False) -> Iterator[Any]:
        conn = self._connect()
        discard = False
        try:
            if immediate and not self.is_postgres and not conn.in_transaction:
                conn.execute("BEGIN IMMEDIATE")
            yield conn
            conn.commit()
        except Exception:
            if self.is_postgres:
                try:
                    if getattr(conn, "closed", 0) == 0:
                        conn.rollback()
                    else:
                        discard = True
                except Exception:
                    discard = True
            else:
                conn.rollback()
            raise
        finally:
            if self.is_postgres:
                pool = self._pg_pool
                if pool is not None:
                    pool.putconn(conn, close=discard or bool(getattr(conn, "closed", 0)))
                else:
                    conn.close()
            else:
                conn.close()

    @contextmanager
    def schema_bootstrap_lock(self) -> Iterator[None]:
        """Serialize PostgreSQL schema bootstrap/migrations across concurrent threads and processes."""
        if not self.is_postgres:
            yield
            return
        lock_id = 748291041
        conn = self._connect()
        locked = False
        try:
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute("SELECT pg_advisory_lock(%s)", (lock_id,))
            locked = True
            yield
        finally:
            if locked:
                with suppress(Exception), conn.cursor() as cur:
                    cur.execute("SELECT pg_advisory_unlock(%s)", (lock_id,))
            with suppress(Exception):
                conn.autocommit = False
            pool = self._pg_pool
            if pool is not None:
                pool.putconn(conn, close=bool(getattr(conn, "closed", 0)))
            else:
                conn.close()

    def init_schema(self, migration_path: Path) -> None:
        ddl = migration_path.read_text(encoding="utf-8")
        with self.transaction() as conn:
            if self.is_postgres:
                with conn.cursor() as cur:
                    cleaned = "\n".join(ln for ln in ddl.splitlines() if not ln.strip().startswith("--"))
                    for raw_stmt in cleaned.split(";"):
                        stmt = raw_stmt.strip()
                        if stmt:
                            cur.execute(stmt)
            else:
                if "ADD COLUMN IF NOT EXISTS" in ddl or "SERIAL PRIMARY KEY" in ddl:
                    # Handled idempotently by ensure_phase12_0_schema() for SQLite compatibility.
                    return
                conn.executescript(ddl)

    def ensure_phase10_columns(self) -> None:
        """Idempotently add nullable Phase 10 columns to workflow_runs_v2 for upgrades."""
        columns = [
            ("parent_run_id", "TEXT"),
            ("policy_revision", "INTEGER"),
            ("measurement_version", "INTEGER"),
            ("profile_id", "TEXT"),
            ("business_unit", "TEXT"),
        ]
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                for name, col_type in columns:
                    cur.execute(f"ALTER TABLE workflow_runs_v2 ADD COLUMN IF NOT EXISTS {name} {col_type}")
            else:
                cur.execute("PRAGMA table_info(workflow_runs_v2)")
                existing = {row[1] for row in cur.fetchall()}
                for name, col_type in columns:
                    if name not in existing:
                        cur.execute(f"ALTER TABLE workflow_runs_v2 ADD COLUMN {name} {col_type}")

    def ensure_phase10_3r1_schema(self) -> None:
        """Idempotently upgrade telemetry_events and business_operation_states for Phase 10.3-R1.

        - Adds structured indexed identity columns on telemetry_events (zero full-workflow JSON scans).
        - Upgrades business_operation_states PK to (organization_id, installation_id, workflow_id, operation_id, metric_id)
          without deleting or losing historical rows.
        - Backfills structured columns for pre-existing business.item.* rows once.
        """
        event_cols = [
            ("operation_id", "TEXT"),
            ("metric_id", "TEXT"),
            ("business_unit", "TEXT"),
            ("measurement_version", "INTEGER"),
            ("business_item_id", "TEXT"),
            ("confirmation_id", "TEXT"),
        ]
        op_extra_cols = [
            ("confirmation_id", "TEXT"),
            ("confirmed_at", "TEXT"),
        ]
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                for name, col_type in event_cols:
                    cur.execute(f"ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS {name} {col_type}")
                for name, col_type in op_extra_cols:
                    cur.execute(f"ALTER TABLE business_operation_states ADD COLUMN IF NOT EXISTS {name} {col_type}")
                # Inspect current primary key columns on business_operation_states
                cur.execute(
                    "SELECT kcu.column_name, tc.constraint_name "
                    "FROM information_schema.table_constraints tc "
                    "JOIN information_schema.key_column_usage kcu "
                    "ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema "
                    "WHERE tc.table_schema = current_schema() "
                    "AND tc.table_name = 'business_operation_states' "
                    "AND tc.constraint_type = 'PRIMARY KEY' "
                    "ORDER BY kcu.ordinal_position"
                )
                pk_rows = cur.fetchall()
                pk_cols = [str(r["column_name"]) for r in pk_rows]
                if "metric_id" not in pk_cols and pk_rows:
                    pk_name = str(pk_rows[0]["constraint_name"])
                    cur.execute(f'ALTER TABLE business_operation_states DROP CONSTRAINT "{pk_name}"')
                    cur.execute(
                        "ALTER TABLE business_operation_states "
                        "ADD PRIMARY KEY (organization_id, installation_id, workflow_id, operation_id, metric_id)"
                    )
                cur.execute(
                    "CREATE INDEX IF NOT EXISTS idx_events_org_inst_wf_op_metric "
                    "ON telemetry_events (organization_id, installation_id, workflow_id, operation_id, metric_id)"
                )
                cur.execute(
                    "CREATE INDEX IF NOT EXISTS idx_events_org_wf_time "
                    "ON telemetry_events (organization_id, workflow_id, occurred_at)"
                )
                cur.execute(
                    "CREATE INDEX IF NOT EXISTS idx_biz_ops_org_inst_run "
                    "ON business_operation_states (organization_id, installation_id, run_id)"
                )
            else:
                cur.execute("PRAGMA table_info(telemetry_events)")
                ev_existing = {row[1] for row in cur.fetchall()}
                for name, col_type in event_cols:
                    if name not in ev_existing:
                        cur.execute(f"ALTER TABLE telemetry_events ADD COLUMN {name} {col_type}")

                cur.execute("PRAGMA table_info(business_operation_states)")
                op_info = cur.fetchall()
                op_existing = {row[1] for row in op_info}
                pk_cols = [row[1] for row in sorted((r for r in op_info if r[5] > 0), key=lambda r: r[5])]
                if "metric_id" not in pk_cols:
                    # Atomic SQLite table rebuild preserving all existing rows.
                    cur.execute("DROP TABLE IF EXISTS business_operation_states_v2")
                    cur.execute(
                        "CREATE TABLE business_operation_states_v2 ("
                        "organization_id TEXT NOT NULL, "
                        "installation_id TEXT NOT NULL, "
                        "workflow_id TEXT NOT NULL, "
                        "operation_id TEXT NOT NULL, "
                        "run_id TEXT NOT NULL, "
                        "department_id TEXT, "
                        "metric_id TEXT NOT NULL DEFAULT 'default', "
                        "business_unit TEXT NOT NULL DEFAULT 'unknown_unit', "
                        "measurement_version INTEGER NOT NULL DEFAULT 0, "
                        "business_item_id TEXT, "
                        "confirmation_id TEXT, "
                        "effective_outcome TEXT NOT NULL, "
                        "certainty TEXT NOT NULL DEFAULT 'not_applicable', "
                        "item_count INTEGER NOT NULL DEFAULT 1, "
                        "attempt_count INTEGER NOT NULL DEFAULT 1, "
                        "failure_attempt_count INTEGER NOT NULL DEFAULT 0, "
                        "first_occurred_at TEXT NOT NULL, "
                        "last_occurred_at TEXT NOT NULL, "
                        "confirmed_at TEXT, "
                        "updated_at TEXT NOT NULL, "
                        "PRIMARY KEY (organization_id, installation_id, workflow_id, operation_id, metric_id)"
                        ")"
                    )
                    conf_sel = "confirmation_id" if "confirmation_id" in op_existing else "NULL"
                    conf_at_sel = "confirmed_at" if "confirmed_at" in op_existing else "NULL"
                    cur.execute(
                        "INSERT INTO business_operation_states_v2 ("
                        "organization_id, installation_id, workflow_id, operation_id, run_id, department_id, "
                        "metric_id, business_unit, measurement_version, business_item_id, confirmation_id, "
                        "effective_outcome, certainty, item_count, attempt_count, failure_attempt_count, "
                        "first_occurred_at, last_occurred_at, confirmed_at, updated_at"
                        ") SELECT "
                        "organization_id, installation_id, workflow_id, operation_id, run_id, department_id, "
                        f"COALESCE(metric_id, 'default'), COALESCE(business_unit, 'unknown_unit'), "
                        f"COALESCE(measurement_version, 0), business_item_id, {conf_sel}, "
                        "effective_outcome, certainty, item_count, attempt_count, failure_attempt_count, "
                        f"first_occurred_at, last_occurred_at, {conf_at_sel}, updated_at "
                        "FROM business_operation_states"
                    )
                    cur.execute("DROP TABLE business_operation_states")
                    cur.execute("ALTER TABLE business_operation_states_v2 RENAME TO business_operation_states")
                    cur.execute(
                        "CREATE INDEX IF NOT EXISTS idx_biz_ops_org_unit "
                        "ON business_operation_states (organization_id, business_unit, measurement_version)"
                    )
                    cur.execute(
                        "CREATE INDEX IF NOT EXISTS idx_biz_ops_org_wf_time "
                        "ON business_operation_states (organization_id, workflow_id, last_occurred_at)"
                    )
                    cur.execute(
                        "CREATE INDEX IF NOT EXISTS idx_biz_ops_org_run "
                        "ON business_operation_states (organization_id, installation_id, run_id)"
                    )
                else:
                    for name, col_type in op_extra_cols:
                        if name not in op_existing:
                            cur.execute(f"ALTER TABLE business_operation_states ADD COLUMN {name} {col_type}")

                cur.execute(
                    "CREATE INDEX IF NOT EXISTS idx_events_org_inst_wf_op_metric "
                    "ON telemetry_events (organization_id, installation_id, workflow_id, operation_id, metric_id)"
                )
                cur.execute(
                    "CREATE INDEX IF NOT EXISTS idx_events_org_wf_time "
                    "ON telemetry_events (organization_id, workflow_id, occurred_at)"
                )

            # One-time idempotent backfill for legacy business.item.* rows missing structured columns.
            cur.execute(
                self.adapt_sql(
                    "SELECT event_id, attributes_json FROM telemetry_events WHERE event_type LIKE ? AND operation_id IS NULL"
                ),
                ("business.item.%",),
            )
            legacy_rows = cur.fetchall()
            for r in legacy_rows:
                ev_id = str(r["event_id"])
                raw_attrs = r["attributes_json"]
                attrs = json.loads(str(raw_attrs)) if raw_attrs else {}
                op_id = str(attrs.get("operationId") or attrs.get("businessItemId") or ev_id)
                metric_id = str(attrs.get("metricId") or "default")
                b_unit = str(attrs.get("businessUnit") or "unknown_unit")
                raw_mv = attrs.get("measurementVersion")
                mv_val: int | None
                try:
                    mv_val = int(raw_mv) if raw_mv is not None else None
                except (TypeError, ValueError):
                    mv_val = None
                b_item_id = str(attrs["businessItemId"]) if attrs.get("businessItemId") else None
                conf_id = str(attrs["confirmationId"]) if attrs.get("confirmationId") else None
                cur.execute(
                    self.adapt_sql(
                        "UPDATE telemetry_events SET operation_id = ?, metric_id = ?, business_unit = ?, "
                        "measurement_version = ?, business_item_id = ?, confirmation_id = ? WHERE event_id = ?"
                    ),
                    (op_id, metric_id, b_unit, mv_val, b_item_id, conf_id, ev_id),
                )

    def ensure_phase10_3r2_schema(self) -> None:
        """Idempotently add Phase 10.3-R2 measurement eligibility columns and backfill existing rows (R601)."""
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                cur.execute("ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS measurement_classification TEXT")
                cur.execute("ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS measurement_eligible INTEGER")
                cur.execute(
                    "ALTER TABLE business_operation_states ADD COLUMN IF NOT EXISTS measurement_classification TEXT DEFAULT 'valid'"
                )
            else:
                cur.execute("PRAGMA table_info(telemetry_events)")
                ev_cols = {str(r["name"]) for r in cur.fetchall()}
                if "measurement_classification" not in ev_cols:
                    cur.execute("ALTER TABLE telemetry_events ADD COLUMN measurement_classification TEXT")
                if "measurement_eligible" not in ev_cols:
                    cur.execute("ALTER TABLE telemetry_events ADD COLUMN measurement_eligible INTEGER")

                cur.execute("PRAGMA table_info(business_operation_states)")
                op_cols = {str(r["name"]) for r in cur.fetchall()}
                if "measurement_classification" not in op_cols:
                    cur.execute(
                        "ALTER TABLE business_operation_states ADD COLUMN measurement_classification TEXT DEFAULT 'valid'"
                    )

            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_events_org_eligibility "
                "ON telemetry_events (organization_id, event_type, measurement_eligible)"
            )

            # Backfill NULL rows idempotently: never promote unknown_unit into eligible official metrics.
            cur.execute(
                self.adapt_sql(
                    "UPDATE telemetry_events "
                    "SET measurement_classification = CASE "
                    "  WHEN business_unit IS NULL OR business_unit = 'unknown_unit' THEN 'legacy_unclassified' "
                    "  ELSE 'valid' END, "
                    "measurement_eligible = CASE "
                    "  WHEN business_unit IS NULL OR business_unit = 'unknown_unit' THEN 0 "
                    "  ELSE 1 END "
                    "WHERE event_type LIKE ? AND measurement_eligible IS NULL"
                ),
                ("business.item.%",),
            )

    def ensure_phase10_3r4_schema(self) -> None:
        """Idempotently ensure Phase 10.3-R4 persistent measurement catalog table exists."""
        with self.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                "CREATE TABLE IF NOT EXISTS measurement_catalog_versions ("
                "content_digest TEXT PRIMARY KEY, "
                "catalog_version TEXT NOT NULL, "
                "schema_version INTEGER NOT NULL, "
                "catalog_json TEXT NOT NULL, "
                "is_active INTEGER NOT NULL DEFAULT 0, "
                "activated_by TEXT NOT NULL, "
                "activated_at TEXT NOT NULL)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_measurement_catalog_active "
                "ON measurement_catalog_versions (is_active, activated_at)"
            )

    def ensure_phase10_3r5_schema(self) -> None:
        """Idempotently ensure Phase 10.3-R5 transactional catalog state & history tables exist."""
        with self.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                "CREATE TABLE IF NOT EXISTS measurement_catalog_state ("
                "id TEXT PRIMARY KEY, "
                "revision INTEGER NOT NULL, "
                "active_digest TEXT NOT NULL, "
                "previous_digest TEXT, "
                "updated_by TEXT NOT NULL, "
                "updated_at TEXT NOT NULL)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS measurement_catalog_history ("
                "revision INTEGER PRIMARY KEY, "
                "action TEXT NOT NULL, "
                "from_digest TEXT, "
                "to_digest TEXT NOT NULL, "
                "catalog_version TEXT NOT NULL, "
                "actor_id TEXT NOT NULL, "
                "organization_id TEXT NOT NULL, "
                "reason TEXT, "
                "idempotency_key TEXT, "
                "request_digest TEXT, "
                "created_at TEXT NOT NULL)"
            )
            cur.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_measurement_catalog_history_idem "
                "ON measurement_catalog_history (idempotency_key) "
                "WHERE idempotency_key IS NOT NULL"
            )
            # Seed revision 1 from an existing R4 active row ONLY when state, history, and versions are genuinely fresh.
            # If history already has rows while state is missing, preserve the anomaly so CatalogService fails closed.
            cur.execute("SELECT revision FROM measurement_catalog_state WHERE id = 'singleton'")
            state_missing = cur.fetchone() is None
            cur.execute("SELECT 1 FROM measurement_catalog_history LIMIT 1")
            history_empty = cur.fetchone() is None
            if state_missing and history_empty:
                cur.execute("SELECT COUNT(*) AS cnt FROM measurement_catalog_versions")
                ver_row = cur.fetchone()
                ver_count = int(ver_row["cnt"] if hasattr(ver_row, "keys") else ver_row[0]) if ver_row is not None else 0
                cur.execute(
                    "SELECT content_digest, catalog_version, activated_by, activated_at "
                    "FROM measurement_catalog_versions WHERE is_active = 1 "
                    "ORDER BY activated_at DESC LIMIT 1"
                )
                row = cur.fetchone()
                if row is not None and ver_count == 1:
                    digest = str(row["content_digest"] if hasattr(row, "keys") else row[0])
                    ver = str(row["catalog_version"] if hasattr(row, "keys") else row[1])
                    actor = str(row["activated_by"] if hasattr(row, "keys") else row[2])
                    act_at = str(row["activated_at"] if hasattr(row, "keys") else row[3])
                    cur.execute(
                        self.adapt_sql(
                            "INSERT INTO measurement_catalog_state "
                            "(id, revision, active_digest, previous_digest, updated_by, updated_at) "
                            "VALUES (?, ?, ?, ?, ?, ?)"
                        ),
                        ("singleton", 1, digest, None, actor, act_at),
                    )
                    cur.execute(
                        self.adapt_sql(
                            "INSERT INTO measurement_catalog_history "
                            "(revision, action, from_digest, to_digest, catalog_version, actor_id, organization_id, "
                            "reason, idempotency_key, request_digest, created_at) "
                            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                        ),
                        (1, "seed", None, digest, ver, actor, "system", "migrated_from_r4", None, digest, act_at),
                    )

    def ensure_phase10_3r51_schema(self) -> None:
        """Idempotently add Phase 10.3-R5.1 catalog identity tracking columns on telemetry_events."""
        cols = [
            ("catalog_identity_state", "TEXT"),
            ("original_catalog_version", "TEXT"),
            ("original_catalog_digest", "TEXT"),
            ("classification_reason", "TEXT"),
        ]
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                for name, col_type in cols:
                    cur.execute(f"ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS {name} {col_type}")
            else:
                cur.execute("PRAGMA table_info(telemetry_events)")
                existing = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                for name, col_type in cols:
                    if name not in existing:
                        cur.execute(f"ALTER TABLE telemetry_events ADD COLUMN {name} {col_type}")
            cur.execute(
                "CREATE TABLE IF NOT EXISTS telemetry_catalog_identity_audit ("
                "id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "event_id TEXT NOT NULL, "
                "previous_state TEXT, "
                "new_state TEXT NOT NULL, "
                "resolved_catalog_version TEXT, "
                "resolved_catalog_digest TEXT, "
                "resolution_source TEXT NOT NULL, "
                "actor_id TEXT NOT NULL, "
                "created_at TEXT NOT NULL)"
            )

    def ensure_phase10_3r52a_schema(self) -> None:
        """Idempotently add Phase 10.3-R5.2A historical resolution tracking columns & batch table."""
        cols = [
            ("resolution_id", "TEXT"),
            ("resolved_catalog_version", "TEXT"),
            ("resolved_catalog_digest", "TEXT"),
            ("resolution_source", "TEXT"),
            ("resolved_at", "TEXT"),
            ("resolved_by", "TEXT"),
        ]
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                for name, col_type in cols:
                    cur.execute(f"ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS {name} {col_type}")
            else:
                cur.execute("PRAGMA table_info(telemetry_events)")
                existing = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                for name, col_type in cols:
                    if name not in existing:
                        cur.execute(f"ALTER TABLE telemetry_events ADD COLUMN {name} {col_type}")
            cur.execute(
                "CREATE TABLE IF NOT EXISTS historical_resolution_batches ("
                "resolution_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "status TEXT NOT NULL, "
                "source_state TEXT NOT NULL, "
                "workflow_id TEXT, "
                "historical_catalog_digest TEXT NOT NULL, "
                "historical_catalog_version TEXT NOT NULL, "
                "scope_digest TEXT NOT NULL, "
                "candidate_event_ids_json TEXT NOT NULL, "
                "matched_events INTEGER NOT NULL, "
                "eligible_events INTEGER NOT NULL, "
                "skipped_events INTEGER NOT NULL, "
                "estimated_delta_json TEXT NOT NULL, "
                "catalog_revision INTEGER NOT NULL, "
                "idempotency_key TEXT, "
                "reason TEXT NOT NULL, "
                "created_by TEXT NOT NULL, "
                "applied_by TEXT, "
                "revoked_by TEXT, "
                "revoke_reason TEXT, "
                "expires_at TEXT NOT NULL, "
                "created_at TEXT NOT NULL, "
                "applied_at TEXT, "
                "revoked_at TEXT)"
            )
            cur.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_hist_res_org_idem "
                "ON historical_resolution_batches (organization_id, idempotency_key) "
                "WHERE idempotency_key IS NOT NULL"
            )

    def ensure_phase10_3r52e_schema(self, *, backfill_chunk_size: int = 1000) -> dict[str, int]:
        """Idempotently add indexed occurred_at_us & timestamp_quality and backfill in resumable batches (E02)."""
        from app.domain.timestamps import parse_rfc3339_utc

        cols = [
            ("occurred_at_us", "BIGINT"),
            ("timestamp_quality", "TEXT"),
        ]
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                for name, col_type in cols:
                    cur.execute(f"ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS {name} {col_type}")
            else:
                cur.execute("PRAGMA table_info(telemetry_events)")
                existing = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                for name, col_type in cols:
                    if name not in existing:
                        cur.execute(f"ALTER TABLE telemetry_events ADD COLUMN {name} {col_type}")
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_events_org_cat_time "
                "ON telemetry_events (organization_id, catalog_identity_state, occurred_at_us, event_id)"
            )

        chunk = max(1, min(backfill_chunk_size, 5000))
        valid_updated = 0
        invalid_marked = 0
        while True:
            with self.transaction() as conn:
                cur = conn.cursor()
                cur.execute(
                    self.db_adapt_sql(
                        "SELECT event_id, occurred_at FROM telemetry_events "
                        "WHERE timestamp_quality IS NULL "
                        "ORDER BY event_id ASC LIMIT ?"
                    )
                    if hasattr(self, "db_adapt_sql")
                    else self.adapt_sql(
                        "SELECT event_id, occurred_at FROM telemetry_events "
                        "WHERE timestamp_quality IS NULL "
                        "ORDER BY event_id ASC LIMIT ?"
                    ),
                    (chunk,),
                )
                rows = cur.fetchall()
                if not rows:
                    break
                for r in rows:
                    eid = str(r["event_id"] if hasattr(r, "keys") else r[0])
                    raw_ts = str(r["occurred_at"] if hasattr(r, "keys") else r[1])
                    try:
                        _dt, _canon, epoch_us = parse_rfc3339_utc(raw_ts)
                        cur.execute(
                            self.adapt_sql(
                                "UPDATE telemetry_events SET occurred_at_us = ?, timestamp_quality = 'valid' WHERE event_id = ?"
                            ),
                            (epoch_us, eid),
                        )
                        valid_updated += 1
                    except ValueError:
                        cur.execute(
                            self.adapt_sql(
                                "UPDATE telemetry_events SET occurred_at_us = NULL, timestamp_quality = 'invalid_legacy' "
                                "WHERE event_id = ?"
                            ),
                            (eid,),
                        )
                        invalid_marked += 1
        return {"validUpdated": valid_updated, "invalidMarked": invalid_marked}

    def ensure_phase10_3r52f_schema(self, *, backfill_chunk_size: int = 1000) -> dict[str, int]:
        """Idempotently add indexed epoch-microsecond columns on projection tables and backfill (F1)."""
        from app.domain.timestamps import parse_rfc3339_utc

        chunk = max(1, min(backfill_chunk_size, 5000))
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                for col, col_type in (
                    ("started_at_us", "BIGINT"),
                    ("completed_at_us", "BIGINT"),
                    ("timestamp_quality", "TEXT"),
                ):
                    cur.execute(f"ALTER TABLE workflow_runs_v2 ADD COLUMN IF NOT EXISTS {col} {col_type}")
                for col, col_type in (
                    ("first_occurred_at_us", "BIGINT"),
                    ("last_occurred_at_us", "BIGINT"),
                    ("timestamp_quality", "TEXT"),
                ):
                    cur.execute(f"ALTER TABLE business_operation_states ADD COLUMN IF NOT EXISTS {col} {col_type}")
            else:
                cur.execute("PRAGMA table_info(workflow_runs_v2)")
                run_cols = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                for col, col_type in (
                    ("started_at_us", "BIGINT"),
                    ("completed_at_us", "BIGINT"),
                    ("timestamp_quality", "TEXT"),
                ):
                    if col not in run_cols:
                        cur.execute(f"ALTER TABLE workflow_runs_v2 ADD COLUMN {col} {col_type}")
                cur.execute("PRAGMA table_info(business_operation_states)")
                op_cols = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                for col, col_type in (
                    ("first_occurred_at_us", "BIGINT"),
                    ("last_occurred_at_us", "BIGINT"),
                    ("timestamp_quality", "TEXT"),
                ):
                    if col not in op_cols:
                        cur.execute(f"ALTER TABLE business_operation_states ADD COLUMN {col} {col_type}")

            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_runs_v2_org_started_us ON workflow_runs_v2 (organization_id, started_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_biz_ops_org_last_us "
                "ON business_operation_states (organization_id, last_occurred_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_biz_ops_org_wf_last_us "
                "ON business_operation_states (organization_id, workflow_id, last_occurred_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_events_org_occurred_us ON telemetry_events (organization_id, occurred_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_events_org_type_occurred_us "
                "ON telemetry_events (organization_id, event_type, occurred_at_us)"
            )

        runs_valid = 0
        runs_invalid = 0
        while True:
            with self.transaction() as conn:
                cur = conn.cursor()
                cur.execute(
                    self.adapt_sql(
                        "SELECT organization_id, installation_id, run_id, started_at, completed_at "
                        "FROM workflow_runs_v2 WHERE timestamp_quality IS NULL "
                        "ORDER BY organization_id ASC, installation_id ASC, run_id ASC LIMIT ?"
                    ),
                    (chunk,),
                )
                rows = cur.fetchall()
                if not rows:
                    break
                for r in rows:
                    org_id = str(r["organization_id"] if hasattr(r, "keys") else r[0])
                    inst_id = str(r["installation_id"] if hasattr(r, "keys") else r[1])
                    run_id = str(r["run_id"] if hasattr(r, "keys") else r[2])
                    started_raw = r["started_at"] if hasattr(r, "keys") else r[3]
                    completed_raw = r["completed_at"] if hasattr(r, "keys") else r[4]
                    completed_us: int | None = None
                    if completed_raw:
                        try:
                            _d, _c, completed_us = parse_rfc3339_utc(str(completed_raw))
                        except ValueError:
                            completed_us = None
                    try:
                        _d, _c, started_us = parse_rfc3339_utc(str(started_raw))
                        cur.execute(
                            self.adapt_sql(
                                "UPDATE workflow_runs_v2 SET started_at_us = ?, completed_at_us = ?, "
                                "timestamp_quality = 'valid' "
                                "WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                            ),
                            (started_us, completed_us, org_id, inst_id, run_id),
                        )
                        runs_valid += 1
                    except ValueError:
                        cur.execute(
                            self.adapt_sql(
                                "UPDATE workflow_runs_v2 SET started_at_us = NULL, completed_at_us = ?, "
                                "timestamp_quality = 'invalid_legacy' "
                                "WHERE organization_id = ? AND installation_id = ? AND run_id = ?"
                            ),
                            (completed_us, org_id, inst_id, run_id),
                        )
                        runs_invalid += 1

        ops_valid = 0
        ops_invalid = 0
        while True:
            with self.transaction() as conn:
                cur = conn.cursor()
                cur.execute(
                    self.adapt_sql(
                        "SELECT organization_id, installation_id, workflow_id, operation_id, metric_id, "
                        "first_occurred_at, last_occurred_at "
                        "FROM business_operation_states WHERE timestamp_quality IS NULL "
                        "ORDER BY organization_id ASC, installation_id ASC, workflow_id ASC, operation_id ASC, metric_id ASC "
                        "LIMIT ?"
                    ),
                    (chunk,),
                )
                rows = cur.fetchall()
                if not rows:
                    break
                for r in rows:
                    org_id = str(r["organization_id"] if hasattr(r, "keys") else r[0])
                    inst_id = str(r["installation_id"] if hasattr(r, "keys") else r[1])
                    wf_id = str(r["workflow_id"] if hasattr(r, "keys") else r[2])
                    op_id = str(r["operation_id"] if hasattr(r, "keys") else r[3])
                    metric_id = str(r["metric_id"] if hasattr(r, "keys") else r[4])
                    first_raw = r["first_occurred_at"] if hasattr(r, "keys") else r[5]
                    last_raw = r["last_occurred_at"] if hasattr(r, "keys") else r[6]
                    first_us: int | None = None
                    last_us: int | None = None
                    try:
                        _d, _c, first_us = parse_rfc3339_utc(str(first_raw))
                    except ValueError:
                        first_us = None
                    try:
                        _d, _c, last_us = parse_rfc3339_utc(str(last_raw))
                    except ValueError:
                        last_us = None
                    quality = "valid" if (first_us is not None and last_us is not None) else "invalid_legacy"
                    cur.execute(
                        self.adapt_sql(
                            "UPDATE business_operation_states SET first_occurred_at_us = ?, last_occurred_at_us = ?, "
                            "timestamp_quality = ? "
                            "WHERE organization_id = ? AND installation_id = ? AND workflow_id = ? "
                            "AND operation_id = ? AND metric_id = ?"
                        ),
                        (first_us, last_us, quality, org_id, inst_id, wf_id, op_id, metric_id),
                    )
                    if quality == "valid":
                        ops_valid += 1
                    else:
                        ops_invalid += 1
        return {
            "runsValid": runs_valid,
            "runsInvalid": runs_invalid,
            "opsValid": ops_valid,
            "opsInvalid": ops_invalid,
        }

    def ensure_phase12_0_schema(self, *, backfill_chunk_size: int = 1000) -> dict[str, int]:
        """Idempotently add telemetry_batches.received_at_us, telemetry_events.{error_fingerprint,received_at_us}, and telemetry_rejected_events (Phase 12.0 W3/P1-2)."""
        from app.domain.timestamps import parse_rfc3339_utc

        chunk = max(1, min(backfill_chunk_size, 5000))
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                cur.execute("ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS received_at_us BIGINT")
                cur.execute("ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS sync_trigger TEXT")
                cur.execute("ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS queue_remaining INTEGER")
                cur.execute("ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_sync_trigger TEXT")
                cur.execute("ALTER TABLE installations ADD COLUMN IF NOT EXISTS last_queue_remaining INTEGER")
                cur.execute("ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS error_fingerprint TEXT")
                cur.execute("ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS received_at_us BIGINT")
                cur.execute(
                    "CREATE TABLE IF NOT EXISTS telemetry_rejected_events ("
                    "id SERIAL PRIMARY KEY, "
                    "organization_id TEXT NOT NULL, "
                    "installation_id TEXT NOT NULL, "
                    "batch_id TEXT NOT NULL, "
                    "received_at TEXT NOT NULL, "
                    "received_at_us BIGINT, "
                    "reason_code TEXT NOT NULL, "
                    "permanent INTEGER NOT NULL DEFAULT 1, "
                    "event_type TEXT, "
                    "extension_version TEXT, "
                    "workflow_id TEXT, "
                    "rejected_count INTEGER NOT NULL DEFAULT 1)"
                )
            else:
                cur.execute("PRAGMA table_info(telemetry_batches)")
                batch_cols = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                if "received_at_us" not in batch_cols:
                    cur.execute("ALTER TABLE telemetry_batches ADD COLUMN received_at_us BIGINT")
                if "sync_trigger" not in batch_cols:
                    cur.execute("ALTER TABLE telemetry_batches ADD COLUMN sync_trigger TEXT")
                if "queue_remaining" not in batch_cols:
                    cur.execute("ALTER TABLE telemetry_batches ADD COLUMN queue_remaining INTEGER")
                cur.execute("PRAGMA table_info(installations)")
                inst_cols = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                if "last_sync_trigger" not in inst_cols:
                    cur.execute("ALTER TABLE installations ADD COLUMN last_sync_trigger TEXT")
                if "last_queue_remaining" not in inst_cols:
                    cur.execute("ALTER TABLE installations ADD COLUMN last_queue_remaining INTEGER")
                cur.execute("PRAGMA table_info(telemetry_events)")
                ev_cols = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                if "error_fingerprint" not in ev_cols:
                    cur.execute("ALTER TABLE telemetry_events ADD COLUMN error_fingerprint TEXT")
                if "received_at_us" not in ev_cols:
                    cur.execute("ALTER TABLE telemetry_events ADD COLUMN received_at_us BIGINT")
                cur.execute(
                    "CREATE TABLE IF NOT EXISTS telemetry_rejected_events ("
                    "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                    "organization_id TEXT NOT NULL, "
                    "installation_id TEXT NOT NULL, "
                    "batch_id TEXT NOT NULL, "
                    "received_at TEXT NOT NULL, "
                    "received_at_us BIGINT, "
                    "reason_code TEXT NOT NULL, "
                    "permanent INTEGER NOT NULL DEFAULT 1, "
                    "event_type TEXT, "
                    "extension_version TEXT, "
                    "workflow_id TEXT, "
                    "rejected_count INTEGER NOT NULL DEFAULT 1)"
                )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_batches_org_received_us ON telemetry_batches (organization_id, received_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_telemetry_events_org_err_fp "
                "ON telemetry_events (organization_id, error_fingerprint, occurred_at_us DESC)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_telemetry_events_org_received_us "
                "ON telemetry_events (organization_id, received_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_rejected_events_org_received_us "
                "ON telemetry_rejected_events (organization_id, received_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_rejected_events_org_inst_received_us "
                "ON telemetry_rejected_events (organization_id, installation_id, received_at_us)"
            )

        batches_backfilled = 0
        while True:
            with self.transaction() as conn:
                cur = conn.cursor()
                cur.execute(
                    self.adapt_sql(
                        "SELECT batch_id, received_at FROM telemetry_batches WHERE received_at_us IS NULL "
                        "ORDER BY batch_id ASC LIMIT ?"
                    ),
                    (chunk,),
                )
                rows = cur.fetchall()
                if not rows:
                    break
                updated_any = False
                for r in rows:
                    bid = str(r["batch_id"] if hasattr(r, "keys") else r[0])
                    recv_raw = r["received_at"] if hasattr(r, "keys") else r[1]
                    try:
                        _d, _c, recv_us = parse_rfc3339_utc(str(recv_raw))
                    except ValueError:
                        recv_us = 0
                    cur.execute(
                        self.adapt_sql("UPDATE telemetry_batches SET received_at_us = ? WHERE batch_id = ?"),
                        (recv_us, bid),
                    )
                    batches_backfilled += 1
                    updated_any = True
                if not updated_any:
                    break

        events_backfilled = 0
        while True:
            with self.transaction() as conn:
                cur = conn.cursor()
                cur.execute(
                    self.adapt_sql(
                        "SELECT event_id, received_at FROM telemetry_events WHERE received_at_us IS NULL "
                        "ORDER BY event_id ASC LIMIT ?"
                    ),
                    (chunk,),
                )
                rows = cur.fetchall()
                if not rows:
                    break
                updated_any = False
                for r in rows:
                    eid = str(r["event_id"] if hasattr(r, "keys") else r[0])
                    recv_raw = r["received_at"] if hasattr(r, "keys") else r[1]
                    try:
                        _d, _c, recv_us = parse_rfc3339_utc(str(recv_raw))
                    except ValueError:
                        recv_us = 0
                    cur.execute(
                        self.adapt_sql("UPDATE telemetry_events SET received_at_us = ? WHERE event_id = ?"),
                        (recv_us, eid),
                    )
                    events_backfilled += 1
                    updated_any = True
                if not updated_any:
                    break
        return {"batchesBackfilled": batches_backfilled, "eventsBackfilled": events_backfilled}

    def ensure_phase12_1_schema(self) -> None:
        """Idempotently add Phase 12.1 baseline metadata columns and analytics indexes."""
        baseline_cols = [
            ("notes", "TEXT"),
            ("source_description", "TEXT"),
            ("scope_type", "TEXT DEFAULT 'organization'"),
            ("previous_baseline_id", "TEXT"),
            ("updated_by", "TEXT"),
        ]
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                for name, col_type in baseline_cols:
                    cur.execute(f"ALTER TABLE manual_efficiency_baselines ADD COLUMN IF NOT EXISTS {name} {col_type}")
            else:
                cur.execute("PRAGMA table_info(manual_efficiency_baselines)")
                existing = {str(row[1]) for row in cur.fetchall()}
                for name, col_type in baseline_cols:
                    if name not in existing:
                        cur.execute(f"ALTER TABLE manual_efficiency_baselines ADD COLUMN {name} {col_type}")
            cur.execute("DROP INDEX IF EXISTS idx_runs_org_started_us")
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_batches_org_received_at ON telemetry_batches (organization_id, received_at)"
            )
            if not self.is_postgres:
                cur.execute(
                    "CREATE INDEX IF NOT EXISTS idx_runs_v2_analytics_cover "
                    "ON workflow_runs_v2 ("
                    "organization_id, started_at_us, status, parent_run_id, "
                    "completeness_status, has_wal_pending, installation_id, "
                    "pseudonymous_user_id, duration_ms"
                    ")"
                )

    def ensure_phase12_2_schema(self) -> None:
        """Idempotently add Phase 12.2 dimension indexes, sync session receipts, ops alerts, and retention tables."""
        batch_cols = [
            ("sync_session_id", "TEXT"),
            ("root_trigger", "TEXT"),
            ("parent_sync_session_id", "TEXT"),
            ("retry_of_session_id", "TEXT"),
            ("policy_revision", "INTEGER"),
            ("effective_window_start", "TEXT"),
            ("effective_window_end", "TEXT"),
            ("effective_timezone", "TEXT"),
            ("cohort_high_water_seq", "BIGINT"),
        ]
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                for name, col_type in batch_cols:
                    cur.execute(f"ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS {name} {col_type}")
            else:
                cur.execute("PRAGMA table_info(telemetry_batches)")
                existing = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                for name, col_type in batch_cols:
                    if name not in existing:
                        cur.execute(f"ALTER TABLE telemetry_batches ADD COLUMN {name} {col_type}")

            # Dimension-specific analytics indexes (keep idx_runs_v2_org_started_us uncontested on PG16)
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_runs_v2_org_wf_started_us "
                "ON workflow_runs_v2 (organization_id, workflow_id, started_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_runs_v2_org_dept_started_us "
                "ON workflow_runs_v2 (organization_id, department_id, started_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_runs_v2_org_ver_started_us "
                "ON workflow_runs_v2 (organization_id, extension_version, started_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_runs_v2_org_inst_started_us "
                "ON workflow_runs_v2 (organization_id, installation_id, started_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_biz_ops_org_last_wf_outcome "
                "ON business_operation_states (organization_id, last_occurred_at_us, workflow_id, effective_outcome)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_biz_ops_org_inst_run "
                "ON business_operation_states (organization_id, installation_id, run_id)"
            )
            if not self.is_postgres:
                cur.execute(
                    "CREATE INDEX IF NOT EXISTS idx_runs_v2_p122_analytics "
                    "ON workflow_runs_v2 ("
                    "organization_id, started_at_us, workflow_id, department_id, extension_version, category_id, "
                    "status, parent_run_id, completeness_status, has_wal_pending, installation_id, "
                    "pseudonymous_user_id, duration_ms, error_count"
                    ")"
                )
                cur.execute("DROP INDEX IF EXISTS idx_biz_ops_p122_cover")
                cur.execute(
                    "CREATE INDEX IF NOT EXISTS idx_biz_ops_p122_cover "
                    "ON business_operation_states ("
                    "organization_id, installation_id, run_id, last_occurred_at_us, workflow_id, department_id, "
                    "operation_id, metric_id, business_unit, measurement_version, effective_outcome, "
                    "certainty, item_count, failure_attempt_count, first_occurred_at"
                    ")"
                )

            cur.execute(
                "CREATE TABLE IF NOT EXISTS telemetry_sync_sessions ("
                "organization_id TEXT NOT NULL, "
                "installation_id TEXT NOT NULL, "
                "sync_session_id TEXT NOT NULL, "
                "policy_id TEXT, "
                "policy_revision INTEGER, "
                "trigger TEXT NOT NULL, "
                "root_trigger TEXT, "
                "parent_sync_session_id TEXT, "
                "retry_of_session_id TEXT, "
                "window_date TEXT, "
                "window_start TEXT, "
                "window_end TEXT, "
                "window_timezone TEXT, "
                "started_at TEXT, "
                "completed_at TEXT, "
                "cohort_high_water_seq BIGINT, "
                "cohort_target_count INTEGER, "
                "cohort_acked_count INTEGER, "
                "cohort_pending_count INTEGER, "
                "cohort_quarantined_count INTEGER, "
                "claimed_count INTEGER NOT NULL DEFAULT 0, "
                "accepted_count INTEGER NOT NULL DEFAULT 0, "
                "duplicate_count INTEGER NOT NULL DEFAULT 0, "
                "permanently_rejected_count INTEGER NOT NULL DEFAULT 0, "
                "retryable_rejected_count INTEGER NOT NULL DEFAULT 0, "
                "pending_count INTEGER, "
                "in_flight_count INTEGER, "
                "quarantined_count INTEGER, "
                "dead_letter_count INTEGER, "
                "locally_acknowledged_count INTEGER, "
                "queue_snapshot_stage TEXT NOT NULL DEFAULT 'after_ack_commit', "
                "queue_snapshot_at TEXT, "
                "queue_state TEXT NOT NULL DEFAULT 'unknown', "
                "result TEXT NOT NULL DEFAULT 'unknown', "
                "error_code TEXT, "
                "conflict_count INTEGER NOT NULL DEFAULT 0, "
                "last_conflict_detail TEXT, "
                "received_at TEXT NOT NULL, "
                "received_at_us BIGINT NOT NULL, "
                "PRIMARY KEY (organization_id, installation_id, sync_session_id))"
            )
            sync_conflict_cols = [
                ("conflict_count", "INTEGER NOT NULL DEFAULT 0"),
                ("last_conflict_detail", "TEXT"),
            ]
            if self.is_postgres:
                for name, col_type in sync_conflict_cols:
                    cur.execute(f"ALTER TABLE telemetry_sync_sessions ADD COLUMN IF NOT EXISTS {name} {col_type}")
            else:
                cur.execute("PRAGMA table_info(telemetry_sync_sessions)")
                existing_sess_cols = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                for name, col_type in sync_conflict_cols:
                    if name not in existing_sess_cols:
                        cur.execute(f"ALTER TABLE telemetry_sync_sessions ADD COLUMN {name} {col_type}")
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_sync_sessions_org_inst_received "
                "ON telemetry_sync_sessions (organization_id, installation_id, received_at_us DESC)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS operational_alerts ("
                "alert_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "rule_id TEXT NOT NULL, "
                "dedup_key TEXT NOT NULL, "
                "severity TEXT NOT NULL, "
                "scope TEXT NOT NULL, "
                "status TEXT NOT NULL, "
                "title TEXT NOT NULL, "
                "detail TEXT NOT NULL, "
                "observed_value DOUBLE PRECISION, "
                "threshold_value DOUBLE PRECISION, "
                "sample_size INTEGER NOT NULL DEFAULT 0, "
                "consecutive_failures INTEGER NOT NULL DEFAULT 0, "
                "consecutive_ok INTEGER NOT NULL DEFAULT 0, "
                "remediation TEXT, "
                "first_triggered_at TEXT NOT NULL, "
                "last_evaluated_at TEXT NOT NULL, "
                "last_notified_at TEXT, "
                "resolved_at TEXT, "
                "acknowledged_by TEXT, "
                "acknowledged_at TEXT, "
                "silenced_until TEXT, "
                "updated_at TEXT NOT NULL)"
            )
            cur.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_alerts_org_dedup ON operational_alerts (organization_id, dedup_key)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_ops_alerts_org_status ON operational_alerts (organization_id, status, severity)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS operational_alert_events ("
                "event_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "alert_id TEXT NOT NULL, "
                "action TEXT NOT NULL, "
                "actor_id TEXT, "
                "note TEXT, "
                "created_at TEXT NOT NULL)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_ops_alert_events_alert "
                "ON operational_alert_events (organization_id, alert_id, created_at DESC)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS retention_archive_manifests ("
                "manifest_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "table_name TEXT NOT NULL, "
                "range_from_us BIGINT NOT NULL, "
                "range_to_us BIGINT NOT NULL, "
                "row_count BIGINT NOT NULL, "
                "watermark TEXT, "
                "content_digest TEXT NOT NULL, "
                "archived_at TEXT NOT NULL, "
                "archived_by TEXT NOT NULL, "
                "status TEXT NOT NULL DEFAULT 'active')"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_retention_manifests_org_range "
                "ON retention_archive_manifests (organization_id, table_name, range_from_us, range_to_us)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS backup_verification_records ("
                "record_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "backup_id TEXT NOT NULL, "
                "verified_at TEXT NOT NULL, "
                "duration_ms INTEGER, "
                "size_bytes BIGINT, "
                "baseline_matched INTEGER NOT NULL DEFAULT 0, "
                "details_json TEXT)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_backup_verif_org_time "
                "ON backup_verification_records (organization_id, verified_at DESC)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS org_cache_watermarks ("
                "organization_id TEXT PRIMARY KEY, "
                "version BIGINT NOT NULL DEFAULT 1, "
                "updated_at TEXT NOT NULL)"
            )

    def ensure_phase12_4_schema(self) -> None:
        """Idempotently add Phase 12.4 remote sync command tables, indexes, and additive columns (SQLite + PG16)."""
        inst_cols = [
            ("device_alias", "TEXT"),
            ("remote_sync_protocol_version", "INTEGER"),
            ("last_activity_state", "TEXT"),
            ("last_activity_reported_at", "TEXT"),
            ("last_activity_reported_at_us", "BIGINT"),
            ("last_sync_state", "TEXT"),
            ("last_poll_at", "TEXT"),
            ("last_poll_at_us", "BIGINT"),
            ("last_pending_count", "INTEGER"),
            ("last_pending_sampled_at", "TEXT"),
            ("ack_retention_ms", "BIGINT"),
        ]
        batch_sess_cols = [
            ("command_id", "TEXT"),
            ("lease_generation", "INTEGER"),
        ]
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                for col, ctype in inst_cols:
                    cur.execute(f"ALTER TABLE installations ADD COLUMN IF NOT EXISTS {col} {ctype}")
                for tbl in ("telemetry_batches", "telemetry_sync_sessions"):
                    for col, ctype in batch_sess_cols:
                        cur.execute(f"ALTER TABLE {tbl} ADD COLUMN IF NOT EXISTS {col} {ctype}")
            else:
                cur.execute("PRAGMA table_info(installations)")
                ex_inst = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                for col, ctype in inst_cols:
                    if col not in ex_inst:
                        cur.execute(f"ALTER TABLE installations ADD COLUMN {col} {ctype}")
                for tbl in ("telemetry_batches", "telemetry_sync_sessions"):
                    cur.execute(f"PRAGMA table_info({tbl})")
                    ex_tbl = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                    for col, ctype in batch_sess_cols:
                        if col not in ex_tbl:
                            cur.execute(f"ALTER TABLE {tbl} ADD COLUMN {col} {ctype}")

            cur.execute(
                "CREATE TABLE IF NOT EXISTS sync_command_previews ("
                "preview_version TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "actor_id TEXT NOT NULL, "
                "command_type TEXT NOT NULL, "
                "target_json TEXT NOT NULL, "
                "filter_json TEXT NOT NULL, "
                "target_ids_json TEXT NOT NULL, "
                "excluded_json TEXT NOT NULL, "
                "target_count INTEGER NOT NULL, "
                "unknown_capability_count INTEGER NOT NULL DEFAULT 0, "
                "estimated_pending_events INTEGER, "
                "request_digest TEXT NOT NULL, "
                "created_at TEXT NOT NULL, "
                "expires_at TEXT NOT NULL, "
                "expires_at_us BIGINT NOT NULL)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS sync_commands ("
                "command_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "parent_command_id TEXT, "
                "command_type TEXT NOT NULL, "
                "protocol_version INTEGER NOT NULL DEFAULT 1, "
                "target_snapshot_json TEXT NOT NULL, "
                "filter_snapshot_json TEXT NOT NULL, "
                "created_by TEXT NOT NULL, "
                "created_by_role TEXT NOT NULL, "
                "reason TEXT NOT NULL, "
                "priority INTEGER NOT NULL DEFAULT 100, "
                "ttl_minutes INTEGER NOT NULL DEFAULT 240, "
                "issued_at TEXT NOT NULL, "
                "issued_at_us BIGINT NOT NULL, "
                "expires_at TEXT NOT NULL, "
                "expires_at_us BIGINT NOT NULL, "
                "cancelled_at TEXT, "
                "cancelled_by TEXT, "
                "cancel_reason TEXT, "
                "idempotency_key TEXT, "
                "request_digest TEXT NOT NULL, "
                "policy_revision INTEGER NOT NULL DEFAULT 0, "
                "frozen_target_count INTEGER NOT NULL DEFAULT 0, "
                "created_at_us BIGINT NOT NULL)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_sync_commands_org_created ON sync_commands (organization_id, created_at_us DESC)"
            )
            cur.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_commands_org_idem "
                "ON sync_commands (organization_id, idempotency_key) "
                "WHERE idempotency_key IS NOT NULL"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS sync_command_targets ("
                "organization_id TEXT NOT NULL, "
                "command_id TEXT NOT NULL, "
                "installation_id TEXT NOT NULL, "
                "department_id TEXT, "
                "extension_version TEXT, "
                "protocol_version INTEGER, "
                "status TEXT NOT NULL, "
                "wait_reason TEXT, "
                "attempt INTEGER NOT NULL DEFAULT 0, "
                "lease_generation INTEGER NOT NULL DEFAULT 0, "
                "lease_until TEXT, "
                "lease_until_us BIGINT, "
                "claim_request_id TEXT, "
                "last_progress_seq INTEGER NOT NULL DEFAULT 0, "
                "next_retry_at_us BIGINT NOT NULL DEFAULT 0, "
                "high_water_seq BIGINT, "
                "target_count INTEGER, "
                "accepted_count INTEGER NOT NULL DEFAULT 0, "
                "duplicate_count INTEGER NOT NULL DEFAULT 0, "
                "pending_count INTEGER, "
                "in_flight_count INTEGER, "
                "quarantined_count INTEGER NOT NULL DEFAULT 0, "
                "dead_letter_count INTEGER NOT NULL DEFAULT 0, "
                "missing_count INTEGER NOT NULL DEFAULT 0, "
                "reconcile_summary_json TEXT, "
                "sync_session_id TEXT, "
                "last_error_code TEXT, "
                "last_contact_at TEXT, "
                "last_contact_at_us BIGINT, "
                "finish_digest TEXT, "
                "updated_at TEXT NOT NULL, "
                "updated_at_us BIGINT NOT NULL, "
                "terminal_at TEXT, "
                "PRIMARY KEY (organization_id, command_id, installation_id))"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_sync_targets_claim "
                "ON sync_command_targets (organization_id, installation_id, status, next_retry_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_sync_targets_cmd_status "
                "ON sync_command_targets (organization_id, command_id, status)"
            )
            cur.execute("CREATE INDEX IF NOT EXISTS idx_sync_targets_lease ON sync_command_targets (status, lease_until_us)")
            cur.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_targets_active_device "
                "ON sync_command_targets (organization_id, installation_id) "
                "WHERE status IN ('leased', 'running')"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS sync_command_events ("
                "event_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "command_id TEXT NOT NULL, "
                "installation_id TEXT, "
                "event_kind TEXT NOT NULL, "
                "actor_type TEXT NOT NULL, "
                "actor_id TEXT, "
                "from_status TEXT, "
                "to_status TEXT, "
                "lease_generation INTEGER, "
                "sync_session_id TEXT, "
                "reason_code TEXT, "
                "detail_json TEXT, "
                "created_at TEXT NOT NULL, "
                "created_at_us BIGINT NOT NULL)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_sync_cmd_events_cmd "
                "ON sync_command_events (organization_id, command_id, created_at_us DESC)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS sync_global_leases ("
                "slot_key TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "installation_id TEXT NOT NULL, "
                "command_id TEXT NOT NULL, "
                "lease_generation INTEGER NOT NULL, "
                "expires_at_us BIGINT NOT NULL)"
            )
            cur.execute("CREATE INDEX IF NOT EXISTS idx_sync_global_leases_exp ON sync_global_leases (expires_at_us)")
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_events_org_opened_occurred_us "
                "ON telemetry_events (organization_id, occurred_at_us) "
                "WHERE event_type = 'workflow.opened'"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_events_org_inelig_occurred_us "
                "ON telemetry_events (organization_id, occurred_at_us) "
                "WHERE measurement_eligible = 0"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_batches_org_inst_received_us "
                "ON telemetry_batches (organization_id, installation_id, received_at_us)"
            )
            # Phase 12.4-R: immutable batch replay snapshots & server-side event proof ledger.
            if self.is_postgres:
                cur.execute("ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS request_digest TEXT")
                cur.execute("ALTER TABLE telemetry_batches ADD COLUMN IF NOT EXISTS response_snapshot_json TEXT")
            else:
                cur.execute("PRAGMA table_info(telemetry_batches)")
                ex_batches = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                if "request_digest" not in ex_batches:
                    cur.execute("ALTER TABLE telemetry_batches ADD COLUMN request_digest TEXT")
                if "response_snapshot_json" not in ex_batches:
                    cur.execute("ALTER TABLE telemetry_batches ADD COLUMN response_snapshot_json TEXT")
            cur.execute(
                "CREATE TABLE IF NOT EXISTS sync_command_target_events ("
                "organization_id TEXT NOT NULL, "
                "command_id TEXT NOT NULL, "
                "installation_id TEXT NOT NULL, "
                "event_id TEXT NOT NULL, "
                "source_kind TEXT NOT NULL, "
                "lease_generation INTEGER NOT NULL, "
                "recorded_at_us BIGINT NOT NULL, "
                "PRIMARY KEY (organization_id, command_id, installation_id, event_id, source_kind))"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_sync_cmd_target_events_lookup "
                "ON sync_command_target_events (organization_id, command_id, installation_id, source_kind)"
            )
            # Phase 12.5: Account identity, department history, event attribution, and business outcome facts.
            cur.execute(
                "CREATE TABLE IF NOT EXISTS identity_sources ("
                "organization_id TEXT NOT NULL, "
                "source_system_id TEXT NOT NULL, "
                "allowed_aliases_json TEXT NOT NULL DEFAULT '[]', "
                "version INTEGER NOT NULL DEFAULT 1, "
                "enabled INTEGER NOT NULL DEFAULT 1, "
                "created_at TEXT NOT NULL, "
                "updated_at TEXT NOT NULL, "
                "PRIMARY KEY (organization_id, source_system_id))"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS telemetry_accounts ("
                "account_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "source_system_id TEXT NOT NULL, "
                "source_subject_key TEXT NOT NULL, "
                "key_version INTEGER NOT NULL DEFAULT 1, "
                "display_alias TEXT NOT NULL, "
                "current_business_department_id TEXT, "
                "status TEXT NOT NULL DEFAULT 'active', "
                "first_observed_at TEXT NOT NULL, "
                "first_observed_at_us BIGINT NOT NULL, "
                "last_observed_at TEXT NOT NULL, "
                "last_observed_at_us BIGINT NOT NULL, "
                "last_business_at TEXT, "
                "last_business_at_us BIGINT, "
                "created_at TEXT NOT NULL, "
                "updated_at TEXT NOT NULL, "
                "UNIQUE (organization_id, source_system_id, source_subject_key, key_version))"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_telemetry_accounts_org_dept "
                "ON telemetry_accounts (organization_id, current_business_department_id)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS account_subject_bindings ("
                "organization_id TEXT NOT NULL, "
                "installation_id TEXT NOT NULL, "
                "source_system_id TEXT NOT NULL, "
                "subject_ref TEXT NOT NULL, "
                "binding_version INTEGER NOT NULL DEFAULT 1, "
                "account_id TEXT NOT NULL, "
                "verification_source TEXT NOT NULL DEFAULT 'easy_session', "
                "status TEXT NOT NULL DEFAULT 'active', "
                "created_at TEXT NOT NULL, "
                "updated_at TEXT NOT NULL, "
                "PRIMARY KEY (organization_id, installation_id, source_system_id, subject_ref, binding_version))"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_account_subject_bindings_account "
                "ON account_subject_bindings (organization_id, account_id)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS account_installations ("
                "organization_id TEXT NOT NULL, "
                "account_id TEXT NOT NULL, "
                "installation_id TEXT NOT NULL, "
                "first_observed_at TEXT NOT NULL, "
                "last_observed_at TEXT NOT NULL, "
                "last_business_at TEXT, "
                "protocol_capabilities_json TEXT NOT NULL DEFAULT '[]', "
                "PRIMARY KEY (organization_id, account_id, installation_id))"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_account_installations_inst "
                "ON account_installations (organization_id, installation_id)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS external_department_mappings ("
                "organization_id TEXT NOT NULL, "
                "source_system_id TEXT NOT NULL, "
                "external_dept_key TEXT NOT NULL, "
                "department_id TEXT NOT NULL, "
                "parent_department_id TEXT, "
                "dept_name TEXT NOT NULL, "
                "dept_full_name TEXT, "
                "version INTEGER NOT NULL DEFAULT 1, "
                "valid_from TEXT, "
                "valid_to TEXT, "
                "status TEXT NOT NULL DEFAULT 'active', "
                "updated_at TEXT NOT NULL, "
                "PRIMARY KEY (organization_id, source_system_id, external_dept_key))"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_ext_dept_map_dept "
                "ON external_department_mappings (organization_id, department_id)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS department_observations ("
                "organization_id TEXT NOT NULL, "
                "installation_id TEXT NOT NULL, "
                "observation_ref TEXT NOT NULL, "
                "source_system_id TEXT NOT NULL, "
                "subject_ref TEXT NOT NULL, "
                "external_dept_key TEXT, "
                "resolved_department_id TEXT, "
                "method TEXT NOT NULL DEFAULT 'unknown', "
                "resolution_state TEXT NOT NULL DEFAULT 'unassigned', "
                "observed_at TEXT NOT NULL, "
                "observed_at_us BIGINT NOT NULL, "
                "created_at TEXT NOT NULL, "
                "PRIMARY KEY (organization_id, installation_id, observation_ref))"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS account_department_history ("
                "history_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "account_id TEXT NOT NULL, "
                "department_id TEXT, "
                "valid_from TEXT NOT NULL, "
                "valid_from_us BIGINT NOT NULL, "
                "valid_to TEXT, "
                "valid_to_us BIGINT, "
                "observed_at TEXT NOT NULL, "
                "observed_at_us BIGINT NOT NULL, "
                "received_at TEXT NOT NULL, "
                "received_at_us BIGINT NOT NULL, "
                "source TEXT NOT NULL DEFAULT 'easy_session', "
                "confidence TEXT NOT NULL DEFAULT 'observed', "
                "evidence_version INTEGER NOT NULL DEFAULT 1, "
                "revision INTEGER NOT NULL DEFAULT 1, "
                "reason_code TEXT, "
                "status TEXT NOT NULL DEFAULT 'active', "
                "created_at TEXT NOT NULL)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_acct_dept_hist_lookup "
                "ON account_department_history (organization_id, account_id, valid_from_us, valid_to_us)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS identity_observation_receipts ("
                "organization_id TEXT NOT NULL, "
                "installation_id TEXT NOT NULL, "
                "observation_id TEXT NOT NULL, "
                "request_digest TEXT NOT NULL, "
                "response_json TEXT NOT NULL, "
                "created_at TEXT NOT NULL, "
                "PRIMARY KEY (organization_id, installation_id, observation_id))"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS event_attributions ("
                "organization_id TEXT NOT NULL, "
                "event_id TEXT NOT NULL, "
                "installation_id TEXT NOT NULL, "
                "source_system_id TEXT, "
                "subject_ref TEXT, "
                "binding_version INTEGER, "
                "department_observation_ref TEXT, "
                "account_id TEXT, "
                "business_department_id TEXT, "
                "account_state TEXT NOT NULL DEFAULT 'unknown', "
                "department_state TEXT NOT NULL DEFAULT 'unassigned', "
                "evidence_version INTEGER NOT NULL DEFAULT 1, "
                "revision_source TEXT NOT NULL DEFAULT 'ingest', "
                "occurred_at_us BIGINT NOT NULL, "
                "updated_at TEXT NOT NULL, "
                "PRIMARY KEY (organization_id, event_id))"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_event_attr_org_acct_time "
                "ON event_attributions (organization_id, account_id, occurred_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_event_attr_org_dept_time "
                "ON event_attributions (organization_id, business_department_id, occurred_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_event_attr_pending "
                "ON event_attributions (organization_id, installation_id, subject_ref, account_state)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS business_outcome_facts ("
                "outcome_fact_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "source_system_id TEXT, "
                "outcome_key TEXT, "
                "workflow_id TEXT NOT NULL, "
                "metric_id TEXT NOT NULL, "
                "business_unit TEXT NOT NULL, "
                "measurement_version TEXT NOT NULL, "
                "operation_semantic TEXT NOT NULL, "
                "business_period TEXT NOT NULL, "
                "account_id TEXT, "
                "business_department_id TEXT, "
                "installation_id TEXT NOT NULL, "
                "run_id TEXT, "
                "event_id TEXT NOT NULL, "
                "occurred_at TEXT NOT NULL, "
                "occurred_at_us BIGINT NOT NULL, "
                "has_stable_key INTEGER NOT NULL DEFAULT 0, "
                "created_at TEXT NOT NULL)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_outcome_facts_org_key ON business_outcome_facts (organization_id, outcome_key)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_outcome_facts_org_time "
                "ON business_outcome_facts (organization_id, occurred_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_outcome_facts_org_acct "
                "ON business_outcome_facts (organization_id, account_id, occurred_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_outcome_facts_org_dept "
                "ON business_outcome_facts (organization_id, business_department_id, occurred_at_us)"
            )
            cur.execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS uq_outcome_facts_org_event "
                "ON business_outcome_facts (organization_id, event_id)"
            )
            cur.execute(
                "CREATE TABLE IF NOT EXISTS identity_revisions ("
                "revision_id TEXT PRIMARY KEY, "
                "organization_id TEXT NOT NULL, "
                "actor_id TEXT NOT NULL, "
                "action TEXT NOT NULL, "
                "target_type TEXT NOT NULL, "
                "target_id TEXT NOT NULL, "
                "reason TEXT NOT NULL, "
                "before_json TEXT, "
                "after_json TEXT, "
                "affected_rows INTEGER NOT NULL DEFAULT 0, "
                "idempotency_key TEXT, "
                "reverted_by_revision_id TEXT, "
                "created_at TEXT NOT NULL)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_identity_revisions_org_time ON identity_revisions (organization_id, created_at)"
            )
            # Phase 12.5 additive columns on existing tables
            _add_cols: dict[str, list[tuple[str, str]]] = {
                "departments": [
                    ("parent_department_id", "TEXT"),
                    ("source_system_id", "TEXT"),
                    ("external_dept_key", "TEXT"),
                    ("status", "TEXT DEFAULT 'active'"),
                    ("updated_at", "TEXT"),
                ],
                "workflow_runs_v2": [
                    ("account_id", "TEXT"),
                    ("business_department_id", "TEXT"),
                    ("account_state", "TEXT"),
                    ("department_state", "TEXT"),
                    ("source_system_id", "TEXT"),
                    ("subject_ref", "TEXT"),
                ],
                "workflow_runs": [
                    ("account_id", "TEXT"),
                    ("business_department_id", "TEXT"),
                    ("account_state", "TEXT"),
                    ("department_state", "TEXT"),
                    ("source_system_id", "TEXT"),
                    ("subject_ref", "TEXT"),
                ],
                "sync_commands": [
                    ("target_account_ids_json", "TEXT"),
                    ("target_business_department_id", "TEXT"),
                ],
                "sync_command_targets": [
                    ("identity_scope_json", "TEXT"),
                ],
                "department_observations": [
                    ("binding_version", "INTEGER DEFAULT 1"),
                ],
                "business_outcome_facts": [
                    ("item_count", "INTEGER NOT NULL DEFAULT 1"),
                    ("item_count_source", "TEXT"),
                ],
            }
            for tbl, cols in _add_cols.items():
                if self.is_postgres:
                    for col_name, col_type in cols:
                        cur.execute(f"ALTER TABLE {tbl} ADD COLUMN IF NOT EXISTS {col_name} {col_type}")
                else:
                    cur.execute(f"PRAGMA table_info({tbl})")
                    existing = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                    if not existing:
                        continue
                    for col_name, col_type in cols:
                        if col_name not in existing:
                            cur.execute(f"ALTER TABLE {tbl} ADD COLUMN {col_name} {col_type}")
            # CR-02: Upgrade departments primary key to composite (organization_id, department_id) idempotently.
            if self.is_postgres:
                cur.execute(
                    "SELECT kcu.column_name, tc.constraint_name "
                    "FROM information_schema.table_constraints tc "
                    "JOIN information_schema.key_column_usage kcu "
                    "ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema "
                    "WHERE tc.table_schema = current_schema() "
                    "AND tc.table_name = 'departments' "
                    "AND tc.constraint_type = 'PRIMARY KEY' "
                    "ORDER BY kcu.ordinal_position"
                )
                dept_pk_rows = cur.fetchall()
                dept_pk_cols = [str(r["column_name"] if hasattr(r, "keys") else r[0]) for r in dept_pk_rows]
                if "organization_id" not in dept_pk_cols and dept_pk_rows:
                    pk_name = str(dept_pk_rows[0]["constraint_name"] if hasattr(dept_pk_rows[0], "keys") else dept_pk_rows[0][1])
                    cur.execute(f'ALTER TABLE departments DROP CONSTRAINT "{pk_name}"')
                    cur.execute("ALTER TABLE departments ADD PRIMARY KEY (organization_id, department_id)")
            else:
                cur.execute("PRAGMA table_info(departments)")
                dept_info = cur.fetchall()
                if dept_info:
                    dept_pk_cols = [
                        str(r["name"] if hasattr(r, "keys") else r[1])
                        for r in sorted((row for row in dept_info if int(row[5]) > 0), key=lambda row: int(row[5]))
                    ]
                    if "organization_id" not in dept_pk_cols:
                        cur.execute("DROP TABLE IF EXISTS departments_v2")
                        cur.execute(
                            "CREATE TABLE departments_v2 ("
                            "department_id TEXT NOT NULL, "
                            "organization_id TEXT NOT NULL, "
                            "name TEXT NOT NULL, "
                            "created_at TEXT NOT NULL, "
                            "parent_department_id TEXT, "
                            "source_system_id TEXT, "
                            "external_dept_key TEXT, "
                            "status TEXT DEFAULT 'active', "
                            "updated_at TEXT, "
                            "PRIMARY KEY (organization_id, department_id)"
                            ")"
                        )
                        cur.execute(
                            "INSERT INTO departments_v2 ("
                            "department_id, organization_id, name, created_at, "
                            "parent_department_id, source_system_id, external_dept_key, status, updated_at"
                            ") SELECT "
                            "department_id, organization_id, name, created_at, "
                            "parent_department_id, source_system_id, external_dept_key, status, updated_at "
                            "FROM departments"
                        )
                        cur.execute("DROP TABLE departments")
                        cur.execute("ALTER TABLE departments_v2 RENAME TO departments")
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_departments_org_parent ON departments (organization_id, parent_department_id)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_runs_v2_org_acct_started "
                "ON workflow_runs_v2 (organization_id, account_id, started_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_runs_v2_org_bdept_started "
                "ON workflow_runs_v2 (organization_id, business_department_id, started_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_event_attr_dept_obs "
                "ON event_attributions (organization_id, installation_id, department_observation_ref)"
            )
            # CR-05: Idempotently backfill business_outcome_facts.item_count from raw telemetry_events.metrics_json.
            backfill_outcome_item_counts_in_tx(cur, self)

    def ensure_phase13_network_schema(self) -> None:
        """Idempotently add indexed network/alias hardening columns and run bounded resumable backfill."""
        net_cols: list[tuple[str, str]] = [
            ("api_host", "TEXT"),
            ("api_path", "TEXT"),
            ("api_action", "TEXT"),
            ("http_method", "TEXT"),
            ("http_status", "INTEGER"),
            ("transport", "TEXT"),
            ("network_indexed_v", "INTEGER NOT NULL DEFAULT 0"),
        ]
        acct_cols: list[tuple[str, str]] = [
            ("alias_observed_at", "TEXT"),
            ("alias_observed_at_us", "BIGINT NOT NULL DEFAULT 0"),
        ]
        with self.transaction() as conn:
            cur = conn.cursor()
            if self.is_postgres:
                for col_name, col_type in net_cols:
                    cur.execute(f"ALTER TABLE telemetry_events ADD COLUMN IF NOT EXISTS {col_name} {col_type}")
                for col_name, col_type in acct_cols:
                    cur.execute(f"ALTER TABLE telemetry_accounts ADD COLUMN IF NOT EXISTS {col_name} {col_type}")
            else:
                cur.execute("PRAGMA table_info(telemetry_events)")
                existing = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                if not existing:
                    return
                for col_name, col_type in net_cols:
                    if col_name not in existing:
                        cur.execute(f"ALTER TABLE telemetry_events ADD COLUMN {col_name} {col_type}")
                cur.execute("PRAGMA table_info(telemetry_accounts)")
                acct_existing = {str(r["name"] if hasattr(r, "keys") else r[1]) for r in cur.fetchall()}
                if acct_existing:
                    for col_name, col_type in acct_cols:
                        if col_name not in acct_existing:
                            cur.execute(f"ALTER TABLE telemetry_accounts ADD COLUMN {col_name} {col_type}")

            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_telemetry_events_net_org_type_time "
                "ON telemetry_events (organization_id, event_type, occurred_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_telemetry_events_net_host_path "
                "ON telemetry_events (organization_id, api_host, api_path, occurred_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_telemetry_events_net_wf "
                "ON telemetry_events (organization_id, workflow_id, api_host, occurred_at_us)"
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_telemetry_events_net_backfill "
                "ON telemetry_events (event_type, network_indexed_v, occurred_at_us, event_id)"
            )

        # Backfill existing real account aliases once so monotonic alias checks start from a clean baseline (CR-10).
        # Skip synthetic placeholders generated by _make_alias (e.g. LARGE-12AB34CD).
        with self.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                "UPDATE telemetry_accounts "
                "SET alias_observed_at = last_observed_at, alias_observed_at_us = last_observed_at_us "
                "WHERE COALESCE(alias_observed_at_us, 0) = 0 "
                "AND display_alias IS NOT NULL AND TRIM(display_alias) != '' "
                "AND UPPER(display_alias) != UPPER(source_system_id) || '-' || UPPER(SUBSTR(REPLACE(account_id, 'acct_', ''), 1, 8))"
            )

        self.backfill_network_columns(batch_size=2000, max_rows=50000)

    def backfill_network_columns(self, *, batch_size: int = 2000, max_rows: int = 50000) -> dict[str, int]:
        """Deterministically backfill indexed network columns in short per-batch transactions (CR-06)."""
        network_event_types = (
            "api.request.completed",
            "api.request.failed",
            "api.request.timeout",
            "agent.request.completed",
            "agent.request.failed",
            "download.completed",
            "download.failed",
            "download.interrupted",
        )
        ph = ", ".join(["?"] * len(network_event_types))
        safe_batch = max(1, min(int(batch_size), 5000))
        safe_max = max(safe_batch, int(max_rows))
        processed = 0

        while processed < safe_max:
            remaining_budget = min(safe_batch, safe_max - processed)
            with self.transaction() as conn:
                cur = conn.cursor()
                cur.execute(
                    self.adapt_sql(
                        f"SELECT event_id, event_type, attributes_json FROM telemetry_events "
                        f"WHERE event_type IN ({ph}) AND (COALESCE(network_indexed_v, 0) < 1 "
                        f"OR (api_host IS NULL AND api_path IS NULL AND api_action IS NULL "
                        f"AND http_method IS NULL AND http_status IS NULL AND transport IS NULL)) "
                        f"ORDER BY occurred_at_us ASC, event_id ASC LIMIT {remaining_budget}"
                    ),
                    network_event_types,
                )
                rows = cur.fetchall()
                if not rows:
                    break
                for row in rows:
                    ev_id = str(row["event_id"] if hasattr(row, "keys") else row[0])
                    ev_type = str(row["event_type"] if hasattr(row, "keys") else row[1])
                    raw_attrs = row["attributes_json"] if hasattr(row, "keys") else row[2]
                    attrs: dict[str, Any] = {}
                    if raw_attrs:
                        try:
                            parsed = json.loads(str(raw_attrs)) if isinstance(raw_attrs, str) else raw_attrs
                            if isinstance(parsed, dict):
                                attrs = parsed
                        except Exception:
                            attrs = {}
                    api_host, api_path, api_action, http_method, http_status, transport = extract_network_columns(ev_type, attrs)
                    if any(v is not None for v in (api_host, api_path, api_action, http_method, http_status, transport)):
                        cur.execute(
                            self.adapt_sql(
                                "UPDATE telemetry_events SET api_host = ?, api_path = ?, api_action = ?, "
                                "http_method = ?, http_status = ?, transport = ?, network_indexed_v = 1 "
                                "WHERE event_id = ?"
                            ),
                            (api_host, api_path, api_action, http_method, http_status, transport, ev_id),
                        )
                    else:
                        cur.execute(
                            self.adapt_sql(
                                "UPDATE telemetry_events SET transport = COALESCE(transport, 'legacy'), "
                                "network_indexed_v = 1 WHERE event_id = ?"
                            ),
                            (ev_id,),
                        )
                processed += len(rows)
                if len(rows) < remaining_budget:
                    break

        with self.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.adapt_sql(
                    f"SELECT COUNT(*) AS cnt FROM telemetry_events "
                    f"WHERE event_type IN ({ph}) AND (COALESCE(network_indexed_v, 0) < 1 "
                    f"OR (api_host IS NULL AND api_path IS NULL AND api_action IS NULL "
                    f"AND http_method IS NULL AND http_status IS NULL AND transport IS NULL))"
                ),
                network_event_types,
            )
            cnt_row = cur.fetchone()
            remaining = int((cnt_row["cnt"] if hasattr(cnt_row, "keys") else cnt_row[0]) if cnt_row else 0)
        return {"processed": processed, "remaining": remaining}

    def ensure_phase15_0_schema(self) -> None:
        """Idempotently ensure Phase 15.0 ocean_control tables & indexes exist on both SQLite and PostgreSQL."""
        migration_path = Path(__file__).resolve().parents[2] / "migrations" / "025_phase15_0_ocean_control.sql"
        if not migration_path.is_file():
            raise RuntimeError(f"Missing Phase 15.0 migration file: {migration_path}")
        ddl = migration_path.read_text(encoding="utf-8")
        with self.transaction() as conn:
            if self.is_postgres:
                with conn.cursor() as cur:
                    cleaned = "\n".join(ln for ln in ddl.splitlines() if not ln.strip().startswith("--"))
                    for raw_stmt in cleaned.split(";"):
                        stmt = raw_stmt.strip()
                        if stmt:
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


_SAFE_API_ACTION_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,80}$")
_PURE_NUMBER_ACTION_RE = re.compile(r"^\d+(?:\.\d+)?$")
_UUID_ACTION_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
_HEX_ID_ACTION_RE = re.compile(r"^[0-9a-f]{16,}$", re.IGNORECASE)
_PATENT_ACTION_RE = re.compile(r"(?:CN|PCT|US|EP|WO|JP|KR)\d{6,14}", re.IGNORECASE)


def _sanitize_api_action(raw: Any) -> str | None:
    if not isinstance(raw, str):
        return None
    val = raw.strip()
    if not val or not _SAFE_API_ACTION_RE.match(val):
        return None
    if (
        _PURE_NUMBER_ACTION_RE.match(val)
        or _UUID_ACTION_RE.match(val)
        or _HEX_ID_ACTION_RE.match(val)
        or _PATENT_ACTION_RE.search(val)
    ):
        return None
    return val[:120]


def extract_network_columns(
    event_type: str,
    attrs: dict[str, Any] | None,
) -> tuple[str | None, str | None, str | None, str | None, int | None, str | None]:
    """Extract normalized indexed network columns from event type + sanitized attributes."""
    if not attrs:
        attrs = {}
    is_bridge = attrs.get("module") == "full-page-bridge"
    is_agent = event_type.startswith("agent.request.")
    is_download = event_type.startswith("download.")

    raw_host = attrs.get("apiHost")
    if isinstance(raw_host, str) and raw_host.strip():
        api_host: str | None = raw_host.strip().lower()[:128]
    elif is_agent and isinstance(attrs.get("provider"), str) and str(attrs["provider"]).strip():
        api_host = str(attrs["provider"]).strip().lower()[:128]
    elif is_bridge:
        api_host = "extension-bridge"
    else:
        api_host = None

    raw_path = attrs.get("apiPath")
    if isinstance(raw_path, str) and raw_path.strip():
        api_path: str | None = raw_path.strip()[:160]
    elif is_bridge and isinstance(attrs.get("messageType"), str) and str(attrs["messageType"]).strip():
        api_path = f"/bridge/{str(attrs['messageType']).strip()}"[:160]
    else:
        api_path = None

    raw_action = attrs.get("apiAction") or attrs.get("messageType")
    api_action: str | None = _sanitize_api_action(raw_action)
    if api_action is None and is_agent and isinstance(attrs.get("model"), str) and str(attrs["model"]).strip():
        api_action = _sanitize_api_action(attrs["model"])

    raw_method = attrs.get("httpMethod")
    http_method: str | None = raw_method.strip().upper()[:16] if isinstance(raw_method, str) and raw_method.strip() else None

    raw_status = attrs.get("httpStatus")
    http_status: int | None = None
    if isinstance(raw_status, bool):
        http_status = None
    elif isinstance(raw_status, (int, float)):
        s_int = int(raw_status)
        if 0 <= s_int <= 999:
            http_status = s_int
    elif isinstance(raw_status, str) and raw_status.strip().isdigit():
        s_int = int(raw_status.strip())
        if 0 <= s_int <= 999:
            http_status = s_int

    raw_transport = attrs.get("transport")
    if isinstance(raw_transport, str) and raw_transport.strip():
        transport: str | None = raw_transport.strip()[:48]
    elif is_bridge:
        transport = "extension-bridge"
    elif is_agent:
        transport = "llm-fetch"
    elif is_download:
        transport = "chrome-download"
    else:
        transport = None

    return api_host, api_path, api_action, http_method, http_status, transport


def backfill_outcome_item_counts_in_tx(
    cur: Any,
    db: Database,
    org_id: str | None = None,
    *,
    batch_size: int = 500,
    verify_only: bool = False,
) -> dict[str, Any]:
    """CR-05: Idempotently backfill business_outcome_facts.item_count from raw telemetry_events.metrics_json.

    Processes rows where item_count_source IS NULL in bounded batches ordered by (organization_id, event_id).
    Never mutates raw telemetry_events or outcome_key / has_stable_key.
    """
    safe_batch = max(1, min(int(batch_size), 5000))
    where_sql = "bof.item_count_source IS NULL"
    params: list[Any] = []
    if org_id:
        where_sql += " AND bof.organization_id = ?"
        params.append(org_id)

    cur.execute(
        db.adapt_sql(
            "SELECT bof.outcome_fact_id, bof.organization_id, bof.event_id, "
            "COALESCE(bof.item_count, 1) AS current_item_count, "
            "te.metrics_json "
            "FROM business_outcome_facts bof "
            "LEFT JOIN telemetry_events te "
            "ON te.organization_id = bof.organization_id AND te.event_id = bof.event_id "
            f"WHERE {where_sql} "
            "ORDER BY bof.organization_id ASC, bof.event_id ASC"
        ),
        tuple(params),
    )
    rows = cur.fetchall()
    checked = 0
    updated = 0
    unchanged = 0
    missing_evidence = 0
    unresolved_sample: list[str] = []

    def _get(r: Any, key: str, idx: int) -> Any:
        if isinstance(r, dict):
            return r.get(key)
        if hasattr(r, "keys"):
            return r[key]
        return r[idx]

    for start in range(0, len(rows), safe_batch):
        chunk = rows[start : start + safe_batch]
        for r in chunk:
            checked += 1
            bof_org = str(_get(r, "organization_id", 1))
            ev_id = str(_get(r, "event_id", 2))
            cur_cnt = max(1, int(_get(r, "current_item_count", 3) or 1))
            raw_metrics = _get(r, "metrics_json", 4)

            parsed_cnt: int | None = None
            source_tag: str = "missing_evidence"
            if raw_metrics:
                try:
                    metrics_obj = json.loads(str(raw_metrics)) if isinstance(raw_metrics, str) else raw_metrics
                    if isinstance(metrics_obj, dict) and metrics_obj.get("itemCount") is not None:
                        val = int(metrics_obj["itemCount"])
                        if val >= 1:
                            parsed_cnt = val
                            source_tag = "backfill_event_metrics"
                except (TypeError, ValueError, json.JSONDecodeError):
                    parsed_cnt = None

            if parsed_cnt is not None:
                if parsed_cnt != cur_cnt:
                    updated += 1
                else:
                    unchanged += 1
                if not verify_only:
                    cur.execute(
                        db.adapt_sql(
                            "UPDATE business_outcome_facts SET item_count = ?, item_count_source = ? "
                            "WHERE organization_id = ? AND event_id = ? AND item_count_source IS NULL"
                        ),
                        (parsed_cnt, source_tag, bof_org, ev_id),
                    )
            else:
                missing_evidence += 1
                if len(unresolved_sample) < 20:
                    unresolved_sample.append(f"{bof_org}:{ev_id}")
                if not verify_only:
                    cur.execute(
                        db.adapt_sql(
                            "UPDATE business_outcome_facts SET item_count_source = 'missing_evidence' "
                            "WHERE organization_id = ? AND event_id = ? AND item_count_source IS NULL"
                        ),
                        (bof_org, ev_id),
                    )

    return {
        "organizationId": org_id,
        "checkedRows": checked,
        "updatedRows": updated,
        "unchangedRows": unchanged,
        "missingEvidenceCount": missing_evidence,
        "unresolvedRowIdsSample": unresolved_sample,
        "verifyOnly": verify_only,
    }

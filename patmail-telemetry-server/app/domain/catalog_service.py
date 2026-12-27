"""Transactional, revision-aware MeasurementCatalogService (Phase 10.3-R5 R903).

Guarantees:
- Side-effect-free candidate validation before touching DB or runtime memory.
- Catalog version insert, active pointer CAS update, history insert, and security audit log
  execute in ONE database transaction.
- Post-commit atomic immutable snapshot swap (never mutates runtime memory before commit).
- Durable rollback history surviving restarts (reads from measurement_catalog_history/versions).
- Optimistic concurrency (`expectedRevision` -> 409 Conflict) and idempotency keys.
- Multi-process revision synchronization via lightweight DB revision checks.
- Stale-snapshot recovery diagnostics if post-commit in-memory publish fails.
"""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal
from uuid import uuid4

from app.core.database import Database
from app.domain.measurement_catalog import (
    DEFAULT_CATALOG_PATH,
    CatalogSnapshot,
    TrustedMeasurementCatalog,
    validate_catalog_candidate,
)
from app.repositories.telemetry_repo import TelemetryRepository


def _utc_now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _row_val(row: Any, key: str, idx: int) -> Any:
    if row is None:
        return None
    if hasattr(row, "keys"):
        row_keys = row.keys()
        if key in row_keys:
            return row[key]
    if isinstance(row, dict):
        return row.get(key)
    return row[idx]


class CatalogConflictError(RuntimeError):
    """Raised on expectedRevision CAS conflict or idempotency key mismatch (HTTP 409)."""


class CatalogPublishError(RuntimeError):
    """Raised when DB commit succeeded but in-memory snapshot publish failed."""


class CatalogUnavailableError(RuntimeError):
    """Raised when an authoritative consistent catalog snapshot cannot be acquired."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class CatalogVersionNotFoundError(RuntimeError):
    """Raised when a requested catalog digest row does not exist in measurement_catalog_versions."""


class CatalogIntegrityError(RuntimeError):
    """Raised when a persisted catalog version row is malformed or mismatches its digest key."""

    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(message)
        self.error_code = error_code


CatalogAuthorityState = Literal["uninitialized", "consistent", "refresh_required", "inconsistent", "unavailable"]


@dataclass(frozen=True)
class CatalogAuthorityCheck:
    """Single authoritative DB state check result shared by reads, writes, and health checks (E01)."""

    state: CatalogAuthorityState
    error_code: str | None
    db_rev: int | None
    db_digest: str | None
    db_updated_at: str | None
    hist_rev: int | None
    hist_digest: str | None
    version_count: int


@dataclass(frozen=True)
class ActiveCatalogSnapshot:
    """Immutable per-request catalog snapshot bound to a single authoritative DB revision."""

    revision: int
    catalog_version: str
    catalog_digest: str
    schema_version: int
    activated_at: str | None
    catalog: TrustedMeasurementCatalog

    def summary(self) -> dict[str, Any]:
        return self.catalog.summary()

    def export_full(self) -> dict[str, Any]:
        return self.catalog.export_full()

    def get_legacy_workflows(self) -> dict[str, dict[str, Any]]:
        return self.catalog.get_legacy_workflows()

    def compare_client_catalog(self, client_version: str | None, client_digest: str | None) -> str:
        return self.catalog.compare_client_catalog(client_version, client_digest)

    def validate_business_event(
        self,
        *,
        event_type: str,
        workflow_id: str | None,
        metrics: dict[str, Any] | None,
        attributes: dict[str, Any] | None,
        catalog_version: str | None = None,
        catalog_digest: str | None = None,
        catalog_identity_state: str | None = None,
    ) -> Any:
        return self.catalog.validate_business_event(
            event_type=event_type,
            workflow_id=workflow_id,
            metrics=metrics,
            attributes=attributes,
            catalog_version=catalog_version,
            catalog_digest=catalog_digest,
            catalog_identity_state=catalog_identity_state,
        )


class MeasurementCatalogService:
    """Authoritative coordinator between PostgreSQL/SQLite catalog state and runtime snapshot."""

    def __init__(
        self,
        db: Database,
        repo: TelemetryRepository,
        catalog: TrustedMeasurementCatalog | None = None,
    ) -> None:
        self.db = db
        self.repo = repo
        self.catalog = catalog or TrustedMeasurementCatalog()
        self._sync_lock = threading.RLock()
        self._active_snapshot: ActiveCatalogSnapshot | None = None
        self._has_initialized_db_state: bool = False
        self._verified_version_pair: tuple[str, str] | None = None

    def _build_active_snapshot(
        self,
        snap: CatalogSnapshot,
        revision: int,
        *,
        activated_at: str | None,
        reloaded_at: str | None,
    ) -> ActiveCatalogSnapshot:
        isolated = TrustedMeasurementCatalog.from_snapshot(
            snap,
            revision,
            activated_at=activated_at,
            reloaded_at=reloaded_at,
        )
        return ActiveCatalogSnapshot(
            revision=revision,
            catalog_version=snap.catalog_version,
            catalog_digest=snap.content_digest,
            schema_version=snap.schema_version,
            activated_at=activated_at,
            catalog=isolated,
        )

    def inspect_authority_on_cursor(self, cur: Any) -> CatalogAuthorityCheck:
        """Inspect singleton pointer, latest commit history, and version count in ONE SQL statement."""
        cur.execute(
            """
            SELECT
              s.revision AS state_revision,
              s.active_digest AS state_digest,
              s.updated_at AS state_updated_at,
              h.revision AS hist_revision,
              h.to_digest AS hist_digest,
              (SELECT COUNT(*) FROM measurement_catalog_versions) AS version_count,
              v.catalog_json AS active_catalog_json
            FROM (SELECT 1 AS anchor) AS _a
            LEFT JOIN (
              SELECT revision, active_digest, updated_at
              FROM measurement_catalog_state
              WHERE id = 'singleton'
            ) AS s ON 1 = 1
            LEFT JOIN (
              SELECT revision, to_digest
              FROM measurement_catalog_history
              ORDER BY revision DESC
              LIMIT 1
            ) AS h ON 1 = 1
            LEFT JOIN measurement_catalog_versions AS v ON v.content_digest = s.active_digest
            """
        )
        row = cur.fetchone()
        if row is None:
            return CatalogAuthorityCheck("uninitialized", None, None, None, None, None, None, 0)
        state_rev = _row_val(row, "state_revision", 0)
        state_digest = _row_val(row, "state_digest", 1)
        state_updated_at = _row_val(row, "state_updated_at", 2)
        hist_rev = _row_val(row, "hist_revision", 3)
        hist_digest = _row_val(row, "hist_digest", 4)
        ver_cnt_raw = _row_val(row, "version_count", 5)
        active_catalog_json = _row_val(row, "active_catalog_json", 6)
        ver_cnt = int(ver_cnt_raw) if ver_cnt_raw is not None else 0

        db_rev = int(state_rev) if state_rev is not None else None
        db_digest = str(state_digest) if state_digest is not None else None
        db_updated_at = str(state_updated_at) if state_updated_at is not None else None
        h_rev = int(hist_rev) if hist_rev is not None else None
        h_digest = str(hist_digest) if hist_digest is not None else None

        if db_rev is None:
            if h_rev is not None:
                return CatalogAuthorityCheck("inconsistent", "CATALOG_STATE_MISSING", None, None, None, h_rev, h_digest, ver_cnt)
            if ver_cnt > 0:
                return CatalogAuthorityCheck(
                    "inconsistent", "CATALOG_INITIALIZED_WITHOUT_STATE", None, None, None, None, None, ver_cnt
                )
            return CatalogAuthorityCheck("uninitialized", None, None, None, None, None, None, 0)

        if h_rev is None:
            return CatalogAuthorityCheck(
                "inconsistent", "CATALOG_HISTORY_MISSING", db_rev, db_digest, db_updated_at, None, None, ver_cnt
            )
        if db_rev < h_rev:
            return CatalogAuthorityCheck(
                "inconsistent", "CATALOG_REVISION_REGRESSION", db_rev, db_digest, db_updated_at, h_rev, h_digest, ver_cnt
            )
        if db_rev > h_rev:
            return CatalogAuthorityCheck(
                "inconsistent", "CATALOG_REVISION_AHEAD", db_rev, db_digest, db_updated_at, h_rev, h_digest, ver_cnt
            )
        if db_digest != h_digest:
            return CatalogAuthorityCheck(
                "inconsistent", "CATALOG_SNAPSHOT_CONFLICT", db_rev, db_digest, db_updated_at, h_rev, h_digest, ver_cnt
            )
        if active_catalog_json is None:
            self._verified_version_pair = None
            return CatalogAuthorityCheck(
                "inconsistent", "ACTIVE_CATALOG_ROW_MISSING", db_rev, db_digest, db_updated_at, h_rev, h_digest, ver_cnt
            )
        raw_json_str = str(active_catalog_json)
        if self._verified_version_pair != (db_digest, raw_json_str):
            try:
                snap = validate_catalog_candidate(json.loads(raw_json_str), verify_digest=True)
            except (ValueError, TypeError):
                self._verified_version_pair = None
                return CatalogAuthorityCheck(
                    "inconsistent", "PERSISTED_CATALOG_INVALID", db_rev, db_digest, db_updated_at, h_rev, h_digest, ver_cnt
                )
            if snap.content_digest != db_digest:
                self._verified_version_pair = None
                return CatalogAuthorityCheck(
                    "inconsistent", "CATALOG_DIGEST_MISMATCH", db_rev, db_digest, db_updated_at, h_rev, h_digest, ver_cnt
                )
            self._verified_version_pair = (db_digest, raw_json_str)
        return CatalogAuthorityCheck("consistent", None, db_rev, db_digest, db_updated_at, h_rev, h_digest, ver_cnt)

    def load_verified_version_on_cursor(self, cur: Any, expected_digest: str) -> CatalogSnapshot:
        """Load a catalog version row inside the caller's transaction and verify key/JSON/contract/digest match."""
        target = (expected_digest or "").strip()
        if not target:
            raise CatalogIntegrityError("MISSING_CATALOG_DIGEST", "expected catalog digest is required")
        cur.execute(
            self.db.adapt_sql("SELECT catalog_json FROM measurement_catalog_versions WHERE content_digest = ?"),
            (target,),
        )
        vrow = cur.fetchone()
        if vrow is None:
            raise CatalogVersionNotFoundError(f"Catalog digest not found: {target}")
        raw_json = str(_row_val(vrow, "catalog_json", 0))
        try:
            snap = validate_catalog_candidate(json.loads(raw_json), verify_digest=True)
        except (ValueError, TypeError) as exc:
            raise CatalogIntegrityError("PERSISTED_CATALOG_INVALID", f"Persisted catalog row invalid for {target}") from exc
        if snap.content_digest != target:
            raise CatalogIntegrityError(
                "CATALOG_DIGEST_MISMATCH",
                f"Persisted catalog content digest {snap.content_digest} does not match key {target}",
            )
        return snap

    def inspect_authority_atomic(self) -> CatalogAuthorityCheck:
        with self.db.transaction() as conn:
            return self.inspect_authority_on_cursor(conn.cursor())

    def _read_state_and_history_atomic(
        self,
    ) -> tuple[tuple[int, str, str] | None, tuple[int, str] | None]:
        """Compatibility wrapper over inspect_authority_atomic() returning (state, hist_latest)."""
        check = self.inspect_authority_atomic()
        state = (check.db_rev, check.db_digest or "", check.db_updated_at or "") if check.db_rev is not None else None
        hist_latest = (check.hist_rev, check.hist_digest or "") if check.hist_rev is not None else None
        return state, hist_latest

    def _read_history_latest(self) -> tuple[int, str] | None:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute("SELECT revision, to_digest FROM measurement_catalog_history ORDER BY revision DESC LIMIT 1")
            row = cur.fetchone()
            if row is None:
                return None
            return int(_row_val(row, "revision", 0)), str(_row_val(row, "to_digest", 1))

    def acquire_active_snapshot(self) -> ActiveCatalogSnapshot:
        """Return a consistent immutable ActiveCatalogSnapshot verified against the DB pointer, history & versions.

        Performs ONE atomic O(1) DB snapshot check per call.
        Raises CatalogUnavailableError on any authoritative inconsistency.
        """
        try:
            auth = self.inspect_authority_atomic()
        except Exception as exc:
            self.catalog.mark_stale("DB_REVISION_SYNC_FAILED")
            raise CatalogUnavailableError("db_revision_check_failed") from exc

        if auth.state == "inconsistent":
            code = auth.error_code or "CATALOG_INCONSISTENT"
            with self._sync_lock:
                self._active_snapshot = None
                self._verified_version_pair = None
            self.catalog.mark_stale(code)
            raise CatalogUnavailableError(code)

        if auth.state == "uninitialized":
            if self._has_initialized_db_state or self.catalog.runtime_revision > 0:
                with self._sync_lock:
                    self._active_snapshot = None
                self.catalog.mark_stale("CATALOG_STATE_MISSING")
                raise CatalogUnavailableError("CATALOG_STATE_MISSING")
            with self._sync_lock:
                cur_snap = self._active_snapshot
                if cur_snap is not None:
                    return cur_snap
                rt_summary = self.catalog.summary()
                if rt_summary.get("available"):
                    return ActiveCatalogSnapshot(
                        revision=int(rt_summary.get("runtimeRevision") or 0),
                        catalog_version=str(rt_summary.get("catalogVersion") or ""),
                        catalog_digest=str(rt_summary.get("contentDigest") or ""),
                        schema_version=int(rt_summary.get("schemaVersion") or 1),
                        activated_at=rt_summary.get("lastActivationAt"),
                        catalog=self.catalog.clone_immutable_view(),
                    )
            raise CatalogUnavailableError("catalog_state_missing")

        self._has_initialized_db_state = True
        assert auth.db_rev is not None and auth.db_digest is not None
        db_rev, db_digest = auth.db_rev, auth.db_digest
        cached = self._active_snapshot
        if (
            cached is not None
            and cached.revision == db_rev
            and cached.catalog_digest == db_digest
            and self.catalog.snapshot_consistent
        ):
            return cached

        with self._sync_lock:
            # Double-check after acquiring lock.
            cached = self._active_snapshot
            if (
                cached is not None
                and cached.revision == db_rev
                and cached.catalog_digest == db_digest
                and self.catalog.snapshot_consistent
            ):
                return cached
            try:
                row = self._read_active_db_row()
            except Exception as exc:
                self.catalog.mark_stale("DB_ACTIVE_ROW_FAILED")
                raise CatalogUnavailableError("db_active_catalog_read_failed") from exc
            if row is None:
                self.catalog.mark_stale("ACTIVE_CATALOG_ROW_MISSING")
                raise CatalogUnavailableError("active_catalog_version_missing")
            revision, raw_json, activated_at = row
            try:
                data = json.loads(raw_json)
                snap = validate_catalog_candidate(data, verify_digest=True)
            except Exception as exc:
                self.catalog.mark_stale("PERSISTED_CATALOG_INVALID")
                raise CatalogUnavailableError("persisted_catalog_invalid") from exc
            if snap.content_digest != db_digest:
                self.catalog.mark_stale("CATALOG_DIGEST_MISMATCH")
                raise CatalogUnavailableError("active_catalog_digest_mismatch")
            now_iso = _utc_now_iso()
            pub = self.catalog.publish_snapshot_result(
                snap,
                revision,
                activated_at=activated_at,
                reloaded_at=now_iso,
                record_history=True,
                allow_bootstrap_reset=(self.catalog.runtime_revision == 0),
            )
            if pub.status in ("rejected_stale", "rejected_conflict"):
                self._active_snapshot = None
                raise CatalogUnavailableError(pub.error_code or pub.status)
            active = self._build_active_snapshot(snap, revision, activated_at=activated_at, reloaded_at=now_iso)
            self._active_snapshot = active
            return active

    def bootstrap(self) -> dict[str, Any]:
        """Load active catalog and revision from DB; seed from trusted file ONLY if DB is provably uninitialized."""
        with self._sync_lock:
            auth = self.inspect_authority_atomic()
            if auth.state == "inconsistent":
                self._has_initialized_db_state = True
                self._active_snapshot = None
                self.catalog.mark_stale(auth.error_code or "CATALOG_INCONSISTENT")
                return self.catalog.summary()
            row = self._read_active_db_row()
            if row is not None and auth.state == "consistent":
                revision, raw_json, activated_at = row
                self._has_initialized_db_state = True
                try:
                    data = json.loads(raw_json)
                    snap = validate_catalog_candidate(data, verify_digest=True)
                    now_iso = _utc_now_iso()
                    summary = self.catalog.publish_snapshot(
                        snap,
                        revision,
                        activated_at=activated_at,
                        reloaded_at=now_iso,
                        record_history=False,
                    )
                    self._active_snapshot = self._build_active_snapshot(
                        snap,
                        revision,
                        activated_at=activated_at,
                        reloaded_at=now_iso,
                    )
                    return summary
                except ValueError:
                    self.catalog.mark_stale("PERSISTED_CATALOG_INVALID")

            # Fallback: load default file catalog and persist as revision 1 if DB has no state row.
            if DEFAULT_CATALOG_PATH.is_file():
                data = json.loads(DEFAULT_CATALOG_PATH.read_text(encoding="utf-8"))
                snap = validate_catalog_candidate(data, verify_digest=True)
                now_iso = _utc_now_iso()
                revision = self._seed_if_empty(snap, now_iso)
                self._has_initialized_db_state = True
                summary = self.catalog.publish_snapshot(
                    snap,
                    revision,
                    activated_at=now_iso,
                    reloaded_at=now_iso,
                    record_history=False,
                )
                self._active_snapshot = self._build_active_snapshot(
                    snap,
                    revision,
                    activated_at=now_iso,
                    reloaded_at=now_iso,
                )
                return summary
            return self.catalog.summary()

    def _seed_if_empty(self, snap: CatalogSnapshot, now_iso: str) -> int:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute("SELECT revision FROM measurement_catalog_state WHERE id = 'singleton'")
            existing = cur.fetchone()
            if existing is not None:
                return int(_row_val(existing, "revision", 0))
            self._upsert_version_row(cur, snap, "system", now_iso)
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO measurement_catalog_state "
                    "(id, revision, active_digest, previous_digest, updated_by, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?)"
                ),
                ("singleton", 1, snap.content_digest, None, "system", now_iso),
            )
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO measurement_catalog_history "
                    "(revision, action, from_digest, to_digest, catalog_version, actor_id, organization_id, "
                    "reason, idempotency_key, request_digest, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                ),
                (
                    1,
                    "seed",
                    None,
                    snap.content_digest,
                    snap.catalog_version,
                    "system",
                    "system",
                    "bootstrap_from_file",
                    None,
                    snap.content_digest,
                    now_iso,
                ),
            )
            return 1

    def _upsert_version_row(self, cur: Any, snap: CatalogSnapshot, actor_id: str, now_iso: str) -> None:
        catalog_json = json.dumps(snap.data, ensure_ascii=False)
        cur.execute("UPDATE measurement_catalog_versions SET is_active = 0 WHERE is_active = 1")
        if self.db.is_postgres:
            cur.execute(
                "INSERT INTO measurement_catalog_versions "
                "(content_digest, catalog_version, schema_version, catalog_json, is_active, activated_by, activated_at) "
                "VALUES (%s, %s, %s, %s, 1, %s, %s) "
                "ON CONFLICT (content_digest) DO UPDATE SET "
                "catalog_version = EXCLUDED.catalog_version, "
                "schema_version = EXCLUDED.schema_version, "
                "catalog_json = EXCLUDED.catalog_json, "
                "is_active = 1, "
                "activated_by = EXCLUDED.activated_by, "
                "activated_at = EXCLUDED.activated_at",
                (snap.content_digest, snap.catalog_version, snap.schema_version, catalog_json, actor_id, now_iso),
            )
        else:
            cur.execute(
                "INSERT OR REPLACE INTO measurement_catalog_versions "
                "(content_digest, catalog_version, schema_version, catalog_json, is_active, activated_by, activated_at) "
                "VALUES (?, ?, ?, ?, 1, ?, ?)",
                (snap.content_digest, snap.catalog_version, snap.schema_version, catalog_json, actor_id, now_iso),
            )

    def _read_database_revision(self) -> tuple[int, str, str] | None:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute("SELECT revision, active_digest, updated_at FROM measurement_catalog_state WHERE id = 'singleton'")
            row = cur.fetchone()
            if row is None:
                return None
            return int(_row_val(row, "revision", 0)), str(_row_val(row, "active_digest", 1)), str(_row_val(row, "updated_at", 2))

    def _read_active_db_row(self) -> tuple[int, str, str] | None:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql(
                    "SELECT s.revision, v.catalog_json, s.updated_at "
                    "FROM measurement_catalog_state s "
                    "JOIN measurement_catalog_versions v ON v.content_digest = s.active_digest "
                    "WHERE s.id = 'singleton'"
                )
            )
            row = cur.fetchone()
            if row is None:
                return None
            return int(_row_val(row, "revision", 0)), str(_row_val(row, "catalog_json", 1)), str(_row_val(row, "updated_at", 2))

    def _insert_audit_in_tx(
        self,
        cur: Any,
        *,
        organization_id: str,
        actor_id: str,
        actor_role: str,
        action: str,
        target_resource: str,
        outcome: str,
        created_at: str,
    ) -> None:
        cur.execute(
            self.db.adapt_sql(
                "INSERT INTO security_audit_logs (audit_id, organization_id, actor_id, actor_role, action, "
                "target_resource, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            ),
            (f"aud_{uuid4().hex[:12]}", organization_id, actor_id, actor_role, action, target_resource, outcome, created_at),
        )

    def sync_if_needed(self) -> bool:
        """Refresh runtime immutable snapshot if DB revision advanced (multi-process consistency)."""
        try:
            state = self._read_database_revision()
            if state is None:
                if self._has_initialized_db_state or self.catalog.runtime_revision > 0:
                    self._active_snapshot = None
                    self.catalog.mark_stale("CATALOG_STATE_MISSING")
                return False
            self._has_initialized_db_state = True
            db_rev, db_digest, _updated_at = state
            if (
                db_rev == self.catalog.runtime_revision
                and db_digest == str(self.catalog.summary().get("contentDigest") or "")
                and self.catalog.snapshot_consistent
            ):
                return False
            with self._sync_lock:
                row = self._read_active_db_row()
                if row is None:
                    self._active_snapshot = None
                    self.catalog.mark_stale("ACTIVE_CATALOG_ROW_MISSING")
                    return False
                revision, raw_json, activated_at = row
                snap = validate_catalog_candidate(json.loads(raw_json), verify_digest=True)
                now_iso = _utc_now_iso()
                pub = self.catalog.publish_snapshot_result(
                    snap,
                    revision,
                    activated_at=activated_at,
                    reloaded_at=now_iso,
                    record_history=True,
                )
                if pub.status in ("rejected_stale", "rejected_conflict"):
                    self._active_snapshot = None
                    return False
                self._active_snapshot = self._build_active_snapshot(
                    snap,
                    revision,
                    activated_at=activated_at,
                    reloaded_at=now_iso,
                )
                return True
        except Exception:
            self.catalog.mark_stale("DB_REVISION_SYNC_FAILED")
            return False

    def activate(
        self,
        payload: dict[str, Any],
        *,
        actor_id: str,
        organization_id: str,
        actor_role: str,
        expected_revision: int | None = None,
        idempotency_key: str | None = None,
        reason: str | None = None,
        publish_hook: Callable[[CatalogSnapshot, int], None] | None = None,
    ) -> dict[str, Any]:
        # Step 1: Side-effect-free validation (raises ValueError on any contract/digest/alias flaw).
        snap = validate_catalog_candidate(payload, verify_digest=True)
        now_iso = _utc_now_iso()
        new_revision = 0
        idempotent_replay = False

        # Step 2: Single DB transaction for version upsert, state CAS, history insert, and audit log.
        replay_op: dict[str, Any] | None = None
        with self.db.transaction() as conn:
            cur = conn.cursor()
            auth = self.inspect_authority_on_cursor(cur)
            if auth.state == "inconsistent":
                code = auth.error_code or "CATALOG_INCONSISTENT"
                with self._sync_lock:
                    self._active_snapshot = None
                    self._verified_version_pair = None
                self.catalog.mark_stale(code)
                raise CatalogUnavailableError(code)
            if idempotency_key:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT revision, action, to_digest, catalog_version, created_at "
                        "FROM measurement_catalog_history WHERE idempotency_key = ?"
                    ),
                    (idempotency_key,),
                )
                existing = cur.fetchone()
                if existing is not None:
                    ex_rev = int(_row_val(existing, "revision", 0))
                    ex_action = str(_row_val(existing, "action", 1))
                    ex_digest = str(_row_val(existing, "to_digest", 2))
                    ex_ver = str(_row_val(existing, "catalog_version", 3))
                    if ex_action != "activate":
                        raise CatalogConflictError("idempotency_key_action_mismatch")
                    if ex_digest != snap.content_digest:
                        raise CatalogConflictError("idempotency_key_payload_mismatch")
                    new_revision = ex_rev
                    idempotent_replay = True
                    replay_op = {
                        "revision": ex_rev,
                        "action": ex_action,
                        "catalogDigest": ex_digest,
                        "catalogVersion": ex_ver,
                    }

            if not idempotent_replay:
                lock_sql = (
                    "SELECT revision, active_digest FROM measurement_catalog_state WHERE id = 'singleton' FOR UPDATE"
                    if self.db.is_postgres
                    else "SELECT revision, active_digest FROM measurement_catalog_state WHERE id = 'singleton'"
                )
                cur.execute(lock_sql)
                state_row = cur.fetchone()
                cur_rev = int(_row_val(state_row, "revision", 0)) if state_row is not None else 0
                prev_digest = str(_row_val(state_row, "active_digest", 1)) if state_row is not None else None

                if expected_revision is not None and cur_rev != expected_revision:
                    raise CatalogConflictError(f"catalog_revision_conflict:expected={expected_revision},actual={cur_rev}")

                new_revision = cur_rev + 1
                self._upsert_version_row(cur, snap, actor_id, now_iso)
                if state_row is None:
                    cur.execute(
                        self.db.adapt_sql(
                            "INSERT INTO measurement_catalog_state "
                            "(id, revision, active_digest, previous_digest, updated_by, updated_at) "
                            "VALUES (?, ?, ?, ?, ?, ?)"
                        ),
                        ("singleton", new_revision, snap.content_digest, prev_digest, actor_id, now_iso),
                    )
                else:
                    cur.execute(
                        self.db.adapt_sql(
                            "UPDATE measurement_catalog_state "
                            "SET revision = ?, active_digest = ?, previous_digest = ?, updated_by = ?, updated_at = ? "
                            "WHERE id = 'singleton' AND revision = ?"
                        ),
                        (new_revision, snap.content_digest, prev_digest, actor_id, now_iso, cur_rev),
                    )
                    if cur.rowcount == 0:
                        raise CatalogConflictError("catalog_revision_conflict_cas")

                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO measurement_catalog_history "
                        "(revision, action, from_digest, to_digest, catalog_version, actor_id, organization_id, "
                        "reason, idempotency_key, request_digest, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                    ),
                    (
                        new_revision,
                        "activate",
                        prev_digest,
                        snap.content_digest,
                        snap.catalog_version,
                        actor_id,
                        organization_id,
                        reason or "api_activate",
                        idempotency_key,
                        snap.content_digest,
                        now_iso,
                    ),
                )
                self._insert_audit_in_tx(
                    cur,
                    organization_id=organization_id,
                    actor_id=actor_id,
                    actor_role=actor_role,
                    action="measurement_catalog.activate",
                    target_resource=snap.catalog_version,
                    outcome=f"ok:rev={new_revision}",
                    created_at=now_iso,
                )

        # B02: Idempotent replays MUST NEVER re-publish stale snapshots or regress runtime revision!
        if idempotent_replay:
            self.sync_if_needed()
            active_summary = self.catalog.summary()
            active_rev = int(active_summary.get("runtimeRevision") or 0)
            return {
                **active_summary,
                "revision": active_rev,
                "idempotentReplay": True,
                "operation": replay_op,
                "active": {
                    "revision": active_rev,
                    "catalogDigest": active_summary.get("contentDigest"),
                    "catalogVersion": active_summary.get("catalogVersion"),
                },
            }

        # Step 3: Post-commit atomic snapshot publish (DB is already committed).
        try:
            if publish_hook is not None:
                publish_hook(snap, new_revision)
            summary = self.catalog.publish_snapshot(
                snap,
                new_revision,
                activated_at=now_iso,
                reloaded_at=now_iso,
                record_history=True,
            )
            if int(summary.get("runtimeRevision") or 0) == new_revision:
                self._active_snapshot = self._build_active_snapshot(
                    snap,
                    new_revision,
                    activated_at=now_iso,
                    reloaded_at=now_iso,
                )
            elif int(summary.get("runtimeRevision") or 0) < new_revision:
                self.sync_if_needed()
                summary = self.catalog.summary()
        except Exception as exc:
            self.catalog.mark_stale("SNAPSHOT_PUBLISH_FAILED")
            raise CatalogPublishError("snapshot_publish_failed_after_commit") from exc

        active_rev = int(summary.get("runtimeRevision") or new_revision)
        return {
            **summary,
            "revision": active_rev,
            "idempotentReplay": False,
            "operation": {
                "revision": new_revision,
                "action": "activate",
                "catalogDigest": snap.content_digest,
                "catalogVersion": snap.catalog_version,
            },
            "active": {
                "revision": active_rev,
                "catalogDigest": summary.get("contentDigest"),
                "catalogVersion": summary.get("catalogVersion"),
            },
        }

    def rollback(
        self,
        *,
        actor_id: str,
        organization_id: str,
        actor_role: str,
        target_digest: str | None = None,
        expected_revision: int | None = None,
        idempotency_key: str | None = None,
        reason: str | None = None,
    ) -> dict[str, Any] | None:
        now_iso = _utc_now_iso()
        new_revision = 0
        idempotent_replay = False
        target_snap: CatalogSnapshot | None = None

        replay_op: dict[str, Any] | None = None
        with self.db.transaction() as conn:
            cur = conn.cursor()
            auth = self.inspect_authority_on_cursor(cur)
            if auth.state == "inconsistent":
                code = auth.error_code or "CATALOG_INCONSISTENT"
                with self._sync_lock:
                    self._active_snapshot = None
                    self._verified_version_pair = None
                self.catalog.mark_stale(code)
                raise CatalogUnavailableError(code)
            if idempotency_key:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT revision, action, to_digest, catalog_version FROM measurement_catalog_history WHERE idempotency_key = ?"
                    ),
                    (idempotency_key,),
                )
                ex = cur.fetchone()
                if ex is not None:
                    new_revision = int(_row_val(ex, "revision", 0))
                    ex_action = str(_row_val(ex, "action", 1))
                    ex_digest = str(_row_val(ex, "to_digest", 2))
                    ex_ver = str(_row_val(ex, "catalog_version", 3))
                    if ex_action != "rollback":
                        raise CatalogConflictError("idempotency_key_action_mismatch")
                    if target_digest and ex_digest != target_digest:
                        raise CatalogConflictError("idempotency_key_payload_mismatch")
                    idempotent_replay = True
                    replay_op = {
                        "revision": new_revision,
                        "action": ex_action,
                        "catalogDigest": ex_digest,
                        "catalogVersion": ex_ver,
                    }

            if not idempotent_replay:
                lock_sql = (
                    "SELECT revision, active_digest, previous_digest FROM measurement_catalog_state WHERE id = 'singleton' FOR UPDATE"
                    if self.db.is_postgres
                    else "SELECT revision, active_digest, previous_digest FROM measurement_catalog_state WHERE id = 'singleton'"
                )
                cur.execute(lock_sql)
                state_row = cur.fetchone()
                if state_row is None:
                    return None
                cur_rev = int(_row_val(state_row, "revision", 0))
                cur_digest = str(_row_val(state_row, "active_digest", 1))
                prev_digest = _row_val(state_row, "previous_digest", 2)

                if expected_revision is not None and cur_rev != expected_revision:
                    raise CatalogConflictError(f"catalog_revision_conflict:expected={expected_revision},actual={cur_rev}")

                chosen_digest = target_digest or (str(prev_digest) if prev_digest else None)
                if not chosen_digest:
                    # Fallback to latest distinct earlier digest in durable history.
                    cur.execute(
                        self.db.adapt_sql(
                            "SELECT to_digest FROM measurement_catalog_history "
                            "WHERE to_digest <> ? ORDER BY revision DESC LIMIT 1"
                        ),
                        (cur_digest,),
                    )
                    hrow = cur.fetchone()
                    chosen_digest = str(_row_val(hrow, "to_digest", 0)) if hrow is not None else None
                if not chosen_digest:
                    return None

                try:
                    target_snap = self.load_verified_version_on_cursor(cur, chosen_digest)
                except CatalogVersionNotFoundError:
                    return None

                new_revision = cur_rev + 1
                self._upsert_version_row(cur, target_snap, actor_id, now_iso)
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE measurement_catalog_state "
                        "SET revision = ?, active_digest = ?, previous_digest = ?, updated_by = ?, updated_at = ? "
                        "WHERE id = 'singleton' AND revision = ?"
                    ),
                    (new_revision, target_snap.content_digest, cur_digest, actor_id, now_iso, cur_rev),
                )
                if cur.rowcount == 0:
                    raise CatalogConflictError("catalog_revision_conflict_cas")

                cur.execute(
                    self.db.adapt_sql(
                        "INSERT INTO measurement_catalog_history "
                        "(revision, action, from_digest, to_digest, catalog_version, actor_id, organization_id, "
                        "reason, idempotency_key, request_digest, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
                    ),
                    (
                        new_revision,
                        "rollback",
                        cur_digest,
                        target_snap.content_digest,
                        target_snap.catalog_version,
                        actor_id,
                        organization_id,
                        reason or "api_rollback",
                        idempotency_key,
                        target_snap.content_digest,
                        now_iso,
                    ),
                )
                self._insert_audit_in_tx(
                    cur,
                    organization_id=organization_id,
                    actor_id=actor_id,
                    actor_role=actor_role,
                    action="measurement_catalog.rollback",
                    target_resource=target_snap.catalog_version,
                    outcome=f"ok:rev={new_revision}",
                    created_at=now_iso,
                )

        if idempotent_replay:
            self.sync_if_needed()
            active_summary = self.catalog.summary()
            active_rev = int(active_summary.get("runtimeRevision") or 0)
            return {
                **active_summary,
                "revision": active_rev,
                "idempotentReplay": True,
                "operation": replay_op,
                "active": {
                    "revision": active_rev,
                    "catalogDigest": active_summary.get("contentDigest"),
                    "catalogVersion": active_summary.get("catalogVersion"),
                },
            }

        if target_snap is None:
            return None
        try:
            summary = self.catalog.publish_snapshot(
                target_snap,
                new_revision,
                activated_at=now_iso,
                reloaded_at=now_iso,
                record_history=True,
            )
            if int(summary.get("runtimeRevision") or 0) == new_revision:
                self._active_snapshot = self._build_active_snapshot(
                    target_snap,
                    new_revision,
                    activated_at=now_iso,
                    reloaded_at=now_iso,
                )
            elif int(summary.get("runtimeRevision") or 0) < new_revision:
                self.sync_if_needed()
                summary = self.catalog.summary()
        except Exception as exc:
            self.catalog.mark_stale("SNAPSHOT_PUBLISH_FAILED")
            raise CatalogPublishError("snapshot_publish_failed_after_commit") from exc

        active_rev = int(summary.get("runtimeRevision") or new_revision)
        return {
            **summary,
            "revision": active_rev,
            "idempotentReplay": False,
            "operation": {
                "revision": new_revision,
                "action": "rollback",
                "catalogDigest": target_snap.content_digest,
                "catalogVersion": target_snap.catalog_version,
            },
            "active": {
                "revision": active_rev,
                "catalogDigest": summary.get("contentDigest"),
                "catalogVersion": summary.get("catalogVersion"),
            },
        }

    def health_snapshot(self) -> dict[str, Any]:
        try:
            auth = self.inspect_authority_atomic()
        except Exception:
            summary = self.catalog.summary()
            return {
                "authorityState": "unavailable",
                "activeCatalogVersion": summary.get("catalogVersion"),
                "activeCatalogDigest": summary.get("contentDigest"),
                "databaseRevision": 0,
                "runtimeRevision": int(summary.get("runtimeRevision") or 0),
                "snapshotConsistent": False,
                "lastActivationAt": summary.get("lastActivationAt"),
                "lastReloadAt": summary.get("lastReloadAt"),
                "lastReloadErrorCode": "DB_REVISION_SYNC_FAILED",
                "recoveryPending": True,
            }
        db_rev = auth.db_rev or 0
        db_digest = auth.db_digest
        summary = self.catalog.summary()
        rt_rev = int(summary.get("runtimeRevision") or 0)
        rt_digest = summary.get("contentDigest")
        if (
            auth.state == "consistent"
            and bool(summary.get("snapshotConsistent", True))
            and (rt_rev < db_rev or (rt_rev == db_rev and db_digest != rt_digest))
        ):
            try:
                self.acquire_active_snapshot()
                summary = self.catalog.summary()
                rt_rev = int(summary.get("runtimeRevision") or 0)
                rt_digest = summary.get("contentDigest")
            except CatalogUnavailableError:
                summary = self.catalog.summary()
        if auth.state == "inconsistent":
            with self._sync_lock:
                self._active_snapshot = None
            self.catalog.mark_stale(auth.error_code or "CATALOG_INCONSISTENT")
            summary = self.catalog.summary()
        consistent = (
            auth.state in ("consistent", "uninitialized")
            and bool(summary.get("snapshotConsistent", True))
            and (db_rev == rt_rev)
            and (db_digest is None or db_digest == rt_digest)
            and not (rt_rev > 0 and auth.db_rev is None)
        )
        eff_authority: CatalogAuthorityState = (
            "inconsistent"
            if auth.state == "inconsistent"
            else ("refresh_required" if auth.state == "consistent" and not consistent else auth.state)
        )
        return {
            "authorityState": eff_authority,
            "activeCatalogVersion": summary.get("catalogVersion"),
            "activeCatalogDigest": summary.get("contentDigest"),
            "databaseRevision": db_rev,
            "runtimeRevision": rt_rev,
            "snapshotConsistent": consistent,
            "lastActivationAt": summary.get("lastActivationAt"),
            "lastReloadAt": summary.get("lastReloadAt"),
            "lastReloadErrorCode": auth.error_code if auth.state == "inconsistent" else summary.get("lastReloadErrorCode"),
            "recoveryPending": bool(summary.get("recoveryPending", False)) or not consistent,
        }

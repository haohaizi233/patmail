"""Deterministic enterprise workload dataset generator for PatMail Phase 12.2.

Generates isolated test datasets (SQLite or PostgreSQL temporary schema) with
realistic Zipf workflow skew, all RunEligibility statuses, child runs,
cross-terminal identical runIds, multi-unit/multi-version business facts,
cross-day backfills, mixed user identities, unassigned terminals, multiple
extension versions, approved efficiency baselines, and error fingerprints.

Computes an independent ground-truth ledger directly during generation
without calling AnalyticsRepository.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import random
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

SERVER_ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS_DIR = SERVER_ROOT / "migrations"


@dataclass(frozen=True)
class WorkloadProfile:
    name: str
    terminals: int
    departments: int
    workflows: int
    runs: int
    raw_events: int
    days: int = 28


PROFILES: dict[str, WorkloadProfile] = {
    "pilot": WorkloadProfile("pilot", terminals=5, departments=3, workflows=21, runs=1_000, raw_events=10_000, days=14),
    "department": WorkloadProfile(
        "department", terminals=100, departments=5, workflows=30, runs=20_000, raw_events=200_000, days=28
    ),
    "enterprise": WorkloadProfile(
        "enterprise", terminals=700, departments=15, workflows=50, runs=100_000, raw_events=1_000_000, days=28
    ),
    "growth": WorkloadProfile(
        "growth", terminals=1500, departments=30, workflows=100, runs=500_000, raw_events=5_000_000, days=28
    ),
}

_CATEGORIES = ("filing", "billing", "notice", "transfer", "query", "review")
_UNITS = ("case_item", "notice_doc", "fee_record", "mail_item")
_VERSIONS = ("2.2.0", "2.1.0", "2.1.0", "2.0.5", "2.0.0")
_RUN_STATUS_POOL = (
    "success",
    "success",
    "success",
    "success",
    "success",
    "completed",
    "partial_success",
    "partial_success",
    "failed",
    "cancelled",
    "blocked",
    "interrupted",
    "no_op",
    "unknown",
)
_SHANGHAI = ZoneInfo("Asia/Shanghai")


def _zipf_weights(n: int, alpha: float = 1.15) -> list[float]:
    return [1.0 / math.pow(i + 1, alpha) for i in range(n)]


def _iso_z(dt: datetime) -> str:
    return dt.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _epoch_us(dt: datetime) -> int:
    return int(round(dt.timestamp() * 1_000_000))


def _sh_date(dt: datetime) -> str:
    return dt.astimezone(_SHANGHAI).date().isoformat()


def _init_sqlite_db(db_url: str, report_timezone: str) -> Any:
    import sys

    if str(SERVER_ROOT) not in sys.path:
        sys.path.insert(0, str(SERVER_ROOT))
    from app.core.config import Settings
    from app.core.database import Database
    from app.main import create_app

    cfg = Settings(
        database_url=db_url,
        environment="test",
        allow_dev_header_auth=True,
        admin_api_key="bench-key",
        allow_public_enroll=True,
        default_org_id="org-bench",
        max_batch_events=500,
        max_batch_bytes=2 * 1024 * 1024,
        max_decompressed_bytes=4 * 1024 * 1024,
        report_timezone=report_timezone,
    )
    app = create_app(cfg)
    db: Database = app.state.db
    return app, db


def generate_dataset(
    *,
    db: Any,
    profile_name: str = "enterprise",
    seed: int = 20261228,
    org_id: str = "org-bench",
    include_raw_events: bool = True,
    max_raw_events_override: int | None = None,
    report_timezone: str = "Asia/Shanghai",
) -> dict[str, Any]:
    """Populate `db` with deterministic workload data and return independent ground-truth ledger."""
    if profile_name not in PROFILES:
        raise ValueError(f"Unknown profile: {profile_name!r}")
    prof = PROFILES[profile_name]
    rng = random.Random(seed)
    target_events = max_raw_events_override if max_raw_events_override is not None else prof.raw_events
    if not include_raw_events:
        target_events = 0

    end_date = datetime(2026, 12, 28, 0, 0, 0, tzinfo=_SHANGHAI)
    base_dt_utc = (end_date - timedelta(days=prof.days)).astimezone(UTC)
    now_iso = "2026-12-28T04:00:00Z"

    depts = [f"dept-{i:02d}" for i in range(prof.departments)]
    wfs = [f"wf-{i:02d}" for i in range(prof.workflows)]
    wf_cats = {w: _CATEGORIES[i % len(_CATEGORIES)] for i, w in enumerate(wfs)}
    wf_units = {w: _UNITS[i % len(_UNITS)] for i, w in enumerate(wfs)}
    wf_weights = _zipf_weights(prof.workflows)

    # Independent ground-truth accumulators for the last 7d [2026-12-21, 2026-12-27]
    # and full 28d [2026-12-01, 2026-12-28] (aligned to prof.days)
    w7_start = (end_date - timedelta(days=7)).date().isoformat()
    w7_end = (end_date - timedelta(days=1)).date().isoformat()
    w_all_start = (end_date - timedelta(days=prof.days)).date().isoformat()
    w_all_end = (end_date - timedelta(days=1)).date().isoformat()

    truth: dict[str, Any] = {
        "seed": seed,
        "profile": profile_name,
        "orgId": org_id,
        "timezone": report_timezone,
        "ranges": {
            "last7d": {"from": w7_start, "to": w7_end},
            "full": {"from": w_all_start, "to": w_all_end},
        },
        "last7d": {
            "totalRuns": 0,
            "completedRuns": 0,
            "partialRuns": 0,
            "failedRuns": 0,
            "cancelledRuns": 0,
            "blockedRuns": 0,
            "interruptedRuns": 0,
            "noOpRuns": 0,
            "unknownRuns": 0,
            "subWorkflowRuns": 0,
            "incompleteRuns": 0,
            "activeTerminals": set(),
            "activeUsers": set(),
            "activeWorkflows": set(),
            "verifiedItems": 0,
            "failedItems": 0,
            "skippedItems": 0,
            "pendingItems": 0,
            "unknownItems": 0,
            "wallClockMs": 0,
        },
        "full": {
            "totalRuns": 0,
            "completedRuns": 0,
            "partialRuns": 0,
            "failedRuns": 0,
            "byWorkflow": defaultdict(int),
            "byVersion": defaultdict(int),
            "byDepartment": defaultdict(int),
        },
        "rawEventsInserted": 0,
        "duplicateEventsAttempted": 0,
        "crossTerminalSharedRunId": "shared-run-collision-001",
    }

    with db.transaction() as conn:
        cur = conn.cursor()
        # Org & baselines (approved for first half of workflows)
        cur.execute(
            db.adapt_sql("INSERT INTO organizations (organization_id, name, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
            if db.is_postgres
            else "INSERT OR IGNORE INTO organizations (organization_id, name, created_at) VALUES (?, ?, ?)",
            (org_id, f"Bench Org {profile_name}", now_iso),
        )
        baseline_rows = []
        for i, wf_id in enumerate(wfs[: max(1, prof.workflows // 2)]):
            baseline_rows.append(
                (
                    f"bl-{i:03d}",
                    org_id,
                    wf_id,
                    wf_units[wf_id],
                    float(60 + (i % 5) * 30),
                    None,
                    30,
                    "time_study",
                    "medium",
                    "approved",
                    "2026-11-01",
                    None,
                    "bench baseline",
                    "synthetic fixture",
                    "organization",
                    None,
                    "bench-seed",
                    now_iso,
                )
            )
        cur.executemany(
            db.adapt_sql(
                "INSERT INTO manual_efficiency_baselines ("
                "baseline_id, organization_id, workflow_id, business_unit, baseline_seconds_per_unit, "
                "hourly_cost_cny, sample_size, measurement_method, confidence_level, review_status, "
                "effective_from, effective_until, notes, source_description, scope_type, "
                "previous_baseline_id, updated_by, updated_at"
                ") VALUES (" + ", ".join(["?"] * 18) + ")"
            ),
            baseline_rows,
        )

        # Installations (include unassigned departments and mixed Chrome 108/latest)
        inst_rows = []
        inst_depts: list[str | None] = []
        inst_vers: list[str] = []
        inst_has_user: list[bool] = []
        for i in range(prof.terminals):
            d = None if i % 15 == 0 else depts[i % prof.departments]
            v = _VERSIONS[i % len(_VERSIONS)]
            has_u = (i % 4) != 0  # mixed user identity
            inst_depts.append(d)
            inst_vers.append(v)
            inst_has_user.append(has_u)
            inst_rows.append(
                (
                    f"inst-{i:04d}",
                    org_id,
                    d,
                    v,
                    "1.4.0",
                    108 if i % 5 == 0 else 132,
                    "chrome108" if i % 5 == 0 else "chrome-latest",
                    "hash-placeholder",
                    0,
                    now_iso,
                    now_iso,
                    None,
                    0,
                    now_iso,
                )
            )
        cur.executemany(
            db.adapt_sql(
                "INSERT INTO installations ("
                "installation_id, organization_id, department_id, extension_version, desktop_version, "
                "browser_major_version, compatibility_target, credential_hash, credential_revoked, "
                "last_received_at, last_sync_at, last_sync_error, estimated_queue_size, created_at"
                ") VALUES (" + ", ".join(["?"] * 14) + ")"
            ),
            inst_rows,
        )

        # Workflow catalog entries
        cat_rows = [
            (
                org_id,
                wf_id,
                1,
                f"工作流 {i + 1:02d}",
                wf_cats[wf_id],
                "generic",
                wf_units[wf_id],
                f"单位{wf_units[wf_id]}",
                "process",
                "dynamic",
                "active",
                "rev-bench-1",
                now_iso,
                now_iso,
            )
            for i, wf_id in enumerate(wfs)
        ]
        cur.executemany(
            db.adapt_sql(
                "INSERT INTO workflow_catalog_entries ("
                "organization_id, workflow_id, measurement_version, display_name, category_id, "
                "measurement_profile, business_unit, business_unit_label, operation_type, source, "
                "status, catalog_revision, first_seen_at, last_seen_at"
                ") VALUES (" + ", ".join(["?"] * 14) + ")"
            ),
            cat_rows,
        )

        # Generate runs + business operations
        run_sql = db.adapt_sql(
            "INSERT INTO workflow_runs_v2 ("
            "organization_id, installation_id, run_id, department_id, workflow_id, category_id, trace_id, "
            "extension_version, pseudonymous_user_id, status, started_at, completed_at, started_at_us, "
            "completed_at_us, timestamp_quality, duration_ms, item_detected, item_processed, item_verified, "
            "item_failed, item_skipped, item_unknown, error_count, has_wal_pending, data_complete, "
            "completeness_status, updated_at, parent_run_id"
            ") VALUES (" + ", ".join(["?"] * 28) + ")"
        )
        op_sql = db.adapt_sql(
            "INSERT INTO business_operation_states ("
            "organization_id, installation_id, workflow_id, operation_id, run_id, department_id, "
            "metric_id, business_unit, measurement_version, business_item_id, confirmation_id, "
            "effective_outcome, certainty, item_count, attempt_count, failure_attempt_count, "
            "first_occurred_at, last_occurred_at, updated_at, first_occurred_at_us, last_occurred_at_us, "
            "timestamp_quality"
            ") VALUES (" + ", ".join(["?"] * 22) + ")"
        )

        run_batch: list[tuple[Any, ...]] = []
        op_batch: list[tuple[Any, ...]] = []
        err_fp_counts: dict[tuple[str, str, str, str, str], int] = defaultdict(int)
        err_fp_meta: dict[tuple[str, str, str, str, str], dict[str, Any]] = {}

        # Track runs sample for raw event generation
        sampled_runs_for_events: list[tuple[str, str | None, str, str, str, str, str, int, str, int | None]] = []

        for i in range(prof.runs):
            inst_idx = i % prof.terminals
            inst_id = f"inst-{inst_idx:04d}"
            dept_id = inst_depts[inst_idx]
            ver = inst_vers[inst_idx]
            p_user = f"usr-{inst_idx % max(1, prof.terminals // 2):04d}" if inst_has_user[inst_idx] else None
            wf_id = rng.choices(wfs, weights=wf_weights, k=1)[0]
            cat_id = wf_cats[wf_id]
            unit = wf_units[wf_id]

            day_off = rng.randrange(prof.days)
            sec_off = rng.randrange(8 * 3600, 19 * 3600)
            started_dt = base_dt_utc + timedelta(days=day_off, seconds=sec_off)
            started_iso = _iso_z(started_dt)
            started_us = _epoch_us(started_dt)
            dur_ms = int(rng.lognormvariate(7.5, 0.85))
            dur_ms = max(120, min(dur_ms, 180_000))
            completed_dt = started_dt + timedelta(milliseconds=dur_ms)
            completed_iso = _iso_z(completed_dt)
            completed_us = _epoch_us(completed_dt)

            # Inject cross-terminal identical runId on first 2 distinct terminals
            run_id = truth["crossTerminalSharedRunId"] if i < 2 else f"run-{i:06d}"

            # Child run (~3%) and missing_start (~1%)
            parent_run_id: str | None = None
            comp_status = "complete"
            st = _RUN_STATUS_POOL[rng.randrange(len(_RUN_STATUS_POOL))]
            if i >= 20 and i % 37 == 0:
                parent_run_id = f"run-{i - 1:06d}"
            elif i >= 20 and i % 97 == 0:
                comp_status = "missing_start"
                st = "missing_start"
            elif i >= 20 and i % 83 == 0:
                comp_status = "missing_terminal"
                st = "started"

            is_counted = parent_run_id is None and st != "missing_start" and st != "visit_only"
            err_cnt = 1 if st == "failed" else 0
            item_cnt = rng.randint(1, 3) if st in {"success", "completed", "partial_success"} else 1
            op_outcome = (
                "verified"
                if st in {"success", "completed"}
                else (
                    "failed"
                    if st == "failed"
                    else ("skipped" if st == "cancelled" else ("pending" if st == "partial_success" else "unknown"))
                )
            )
            cert = "confirmed" if op_outcome == "verified" else "not_applicable"
            mv = 1 if i % 10 != 0 else 2

            run_batch.append(
                (
                    org_id,
                    inst_id,
                    run_id,
                    dept_id,
                    wf_id,
                    cat_id,
                    f"trc-{i:06d}",
                    ver,
                    p_user,
                    st,
                    started_iso,
                    completed_iso if comp_status == "complete" else None,
                    started_us,
                    completed_us if comp_status == "complete" else None,
                    "valid",
                    dur_ms if comp_status == "complete" else None,
                    item_cnt,
                    item_cnt,
                    item_cnt if op_outcome == "verified" else 0,
                    item_cnt if op_outcome == "failed" else 0,
                    item_cnt if op_outcome == "skipped" else 0,
                    item_cnt if op_outcome == "unknown" else 0,
                    err_cnt,
                    0,
                    1 if comp_status == "complete" else 0,
                    comp_status,
                    completed_iso,
                    parent_run_id,
                )
            )

            op_batch.append(
                (
                    org_id,
                    inst_id,
                    wf_id,
                    f"op-{i:06d}",
                    run_id,
                    dept_id,
                    f"m_{unit}",
                    unit,
                    mv,
                    f"item-{i:06d}",
                    f"conf-{i:06d}" if op_outcome == "verified" else None,
                    op_outcome,
                    cert,
                    item_cnt,
                    1,
                    err_cnt,
                    started_iso,
                    started_iso,
                    started_iso,
                    started_us,
                    started_us,
                    "valid",
                )
            )

            if st == "failed":
                err_code = ("TIMEOUT", "HTTP_500", "DOM_MISSING", "SESSION_EXPIRED")[i % 4]
                err_cat = ("TIMEOUT", "HTTP_ERROR", "PARSER_ERROR", "SESSION_EXPIRED")[i % 4]
                fp = f"err_{wf_id}_{err_code.lower()}"
                ek = (org_id, fp, wf_id, err_cat, err_code)
                err_fp_counts[ek] += 1
                err_fp_meta[ek] = {
                    "first_seen": err_fp_meta.get(ek, {}).get("first_seen") or started_iso,
                    "last_seen": started_iso,
                    "ver": ver,
                }

            # Ground-truth ledger updates
            d_sh = _sh_date(started_dt)
            if w_all_start <= d_sh <= w_all_end and is_counted:
                truth["full"]["totalRuns"] += 1
                if st in {"success", "completed"}:
                    truth["full"]["completedRuns"] += 1
                elif st == "partial_success":
                    truth["full"]["partialRuns"] += 1
                elif st == "failed":
                    truth["full"]["failedRuns"] += 1
                truth["full"]["byWorkflow"][wf_id] += 1
                truth["full"]["byVersion"][ver] += 1
                truth["full"]["byDepartment"][dept_id or "unassigned"] += 1
            if w7_start <= d_sh <= w7_end:
                if parent_run_id is not None:
                    truth["last7d"]["subWorkflowRuns"] += 1
                elif not is_counted:
                    truth["last7d"]["incompleteRuns"] += 1
                else:
                    truth["last7d"]["totalRuns"] += 1
                    truth["last7d"]["activeTerminals"].add(inst_id)
                    if p_user:
                        truth["last7d"]["activeUsers"].add(p_user)
                    truth["last7d"]["activeWorkflows"].add(wf_id)
                    truth["last7d"]["wallClockMs"] += dur_ms if comp_status == "complete" else 0
                    if st in {"success", "completed"}:
                        truth["last7d"]["completedRuns"] += 1
                    elif st == "partial_success":
                        truth["last7d"]["partialRuns"] += 1
                    elif st == "failed":
                        truth["last7d"]["failedRuns"] += 1
                    elif st == "cancelled":
                        truth["last7d"]["cancelledRuns"] += 1
                    elif st == "blocked":
                        truth["last7d"]["blockedRuns"] += 1
                    elif st == "interrupted":
                        truth["last7d"]["interruptedRuns"] += 1
                    elif st == "no_op":
                        truth["last7d"]["noOpRuns"] += 1
                    elif st == "unknown":
                        truth["last7d"]["unknownRuns"] += 1
                # op facts matching date range
                if op_outcome == "verified":
                    truth["last7d"]["verifiedItems"] += item_cnt
                elif op_outcome == "failed":
                    truth["last7d"]["failedItems"] += item_cnt
                elif op_outcome == "skipped":
                    truth["last7d"]["skippedItems"] += item_cnt
                elif op_outcome == "pending":
                    truth["last7d"]["pendingItems"] += item_cnt
                else:
                    truth["last7d"]["unknownItems"] += item_cnt

            if target_events > 0 and len(sampled_runs_for_events) < max(1, target_events // 10):
                sampled_runs_for_events.append(
                    (inst_id, dept_id, wf_id, cat_id, run_id, ver, started_iso, started_us, st, dur_ms)
                )

            if len(run_batch) >= 5000:
                cur.executemany(run_sql, run_batch)
                cur.executemany(op_sql, op_batch)
                run_batch.clear()
                op_batch.clear()

        if run_batch:
            cur.executemany(run_sql, run_batch)
            cur.executemany(op_sql, op_batch)

        # Insert error_fingerprints_v2 rows
        fp_rows = [
            (
                ek[0],
                ek[1],
                ek[2],
                ek[3],
                ek[4],
                "comp-core",
                cnt,
                err_fp_meta[ek]["first_seen"],
                err_fp_meta[ek]["last_seen"],
                err_fp_meta[ek]["ver"],
                "open",
            )
            for ek, cnt in err_fp_counts.items()
        ]
        if fp_rows:
            cur.executemany(
                db.adapt_sql(
                    "INSERT INTO error_fingerprints_v2 ("
                    "organization_id, fingerprint, workflow_id, error_category, error_code, component_id, "
                    "occurrence_count, first_seen_at, last_seen_at, primary_version, status"
                    ") VALUES (" + ", ".join(["?"] * 11) + ")"
                ),
                fp_rows,
            )

        # Insert raw telemetry_events in bulk (PG uses COPY for speed on 1M+ rows)
        ev_inserted = 0
        if target_events > 0 and sampled_runs_for_events:
            ev_per_run = max(1, target_events // len(sampled_runs_for_events))
            inst_seq: dict[str, int] = defaultdict(int)
            if db.is_postgres:
                buf_lines: list[str] = []
                for r_idx, (inst_id, dept_id, wf_id, cat_id, run_id, ver, s_iso, s_us, st, dur_ms) in enumerate(
                    sampled_runs_for_events
                ):
                    for step in range(ev_per_run):
                        if ev_inserted >= target_events:
                            break
                        inst_seq[inst_id] += 1
                        ev_seq = inst_seq[inst_id]
                        ev_id = f"ev-{r_idx:06d}-{step:02d}"
                        ev_type = (
                            "workflow.started"
                            if step == 0
                            else (
                                "workflow.failed"
                                if (step == ev_per_run - 1 and st == "failed")
                                else ("workflow.completed" if step == ev_per_run - 1 else "step.completed")
                            )
                        )
                        sev = "error" if ev_type == "workflow.failed" else "info"
                        err_cat = "TIMEOUT" if ev_type == "workflow.failed" else ""
                        err_code = "TIMEOUT" if ev_type == "workflow.failed" else ""
                        err_fp = f"err_{wf_id}_timeout" if ev_type == "workflow.failed" else ""
                        recv_us = s_us + (86_400_000_000 if r_idx % 20 == 0 else 1_200_000_000)
                        d_val = "" if step == 0 or dur_ms is None else str(dur_ms if step == ev_per_run - 1 else 100)
                        buf_lines.append(
                            f"{ev_id}\t{org_id}\t{dept_id or ''}\t{inst_id}\t{ev_seq}\t1\t{ev_type}\t"
                            f"audit\t{sev}\textension\t{s_iso}\t{s_us}\t{now_iso}\t{recv_us}\tvalid\t"
                            f"{ver}\t{wf_id}\t{cat_id}\t{run_id}\tatt-1\ttrc-{r_idx:06d}\t"
                            f"{st if step == ev_per_run - 1 else 'started'}\t{d_val}\t{err_code}\t{err_cat}\t{err_fp}"
                        )
                        ev_inserted += 1
                        if len(buf_lines) >= 25_000:
                            cur.copy_from(
                                io.StringIO("\n".join(buf_lines) + "\n"),
                                "telemetry_events",
                                columns=(
                                    "event_id",
                                    "organization_id",
                                    "department_id",
                                    "installation_id",
                                    "sequence",
                                    "schema_version",
                                    "event_type",
                                    "event_class",
                                    "severity",
                                    "source",
                                    "occurred_at",
                                    "occurred_at_us",
                                    "received_at",
                                    "received_at_us",
                                    "timestamp_quality",
                                    "extension_version",
                                    "workflow_id",
                                    "category_id",
                                    "run_id",
                                    "attempt_id",
                                    "trace_id",
                                    "outcome_status",
                                    "duration_ms",
                                    "error_code",
                                    "error_category",
                                    "error_fingerprint",
                                ),
                                null="",
                            )
                            buf_lines.clear()
                if buf_lines:
                    cur.copy_from(
                        io.StringIO("\n".join(buf_lines) + "\n"),
                        "telemetry_events",
                        columns=(
                            "event_id",
                            "organization_id",
                            "department_id",
                            "installation_id",
                            "sequence",
                            "schema_version",
                            "event_type",
                            "event_class",
                            "severity",
                            "source",
                            "occurred_at",
                            "occurred_at_us",
                            "received_at",
                            "received_at_us",
                            "timestamp_quality",
                            "extension_version",
                            "workflow_id",
                            "category_id",
                            "run_id",
                            "attempt_id",
                            "trace_id",
                            "outcome_status",
                            "duration_ms",
                            "error_code",
                            "error_category",
                            "error_fingerprint",
                        ),
                        null="",
                    )
            else:
                ev_sql = (
                    "INSERT INTO telemetry_events ("
                    "event_id, organization_id, department_id, installation_id, sequence, schema_version, "
                    "event_type, event_class, severity, source, occurred_at, occurred_at_us, received_at, "
                    "received_at_us, timestamp_quality, extension_version, workflow_id, category_id, run_id, "
                    "attempt_id, trace_id, outcome_status, duration_ms, error_code, error_category, error_fingerprint"
                    ") VALUES (" + ", ".join(["?"] * 26) + ")"
                )
                ev_batch: list[tuple[Any, ...]] = []
                for r_idx, (inst_id, dept_id, wf_id, cat_id, run_id, ver, s_iso, s_us, st, dur_ms) in enumerate(
                    sampled_runs_for_events
                ):
                    for step in range(ev_per_run):
                        if ev_inserted >= target_events:
                            break
                        inst_seq[inst_id] += 1
                        ev_seq = inst_seq[inst_id]
                        ev_id = f"ev-{r_idx:06d}-{step:02d}"
                        ev_type = (
                            "workflow.started"
                            if step == 0
                            else (
                                "workflow.failed"
                                if (step == ev_per_run - 1 and st == "failed")
                                else ("workflow.completed" if step == ev_per_run - 1 else "step.completed")
                            )
                        )
                        sev = "error" if ev_type == "workflow.failed" else "info"
                        err_cat = "TIMEOUT" if ev_type == "workflow.failed" else None
                        err_code = "TIMEOUT" if ev_type == "workflow.failed" else None
                        err_fp = f"err_{wf_id}_timeout" if ev_type == "workflow.failed" else None
                        recv_us = s_us + (86_400_000_000 if r_idx % 20 == 0 else 1_200_000_000)
                        ev_batch.append(
                            (
                                ev_id,
                                org_id,
                                dept_id,
                                inst_id,
                                ev_seq,
                                1,
                                ev_type,
                                "audit",
                                sev,
                                "extension",
                                s_iso,
                                s_us,
                                now_iso,
                                recv_us,
                                "valid",
                                ver,
                                wf_id,
                                cat_id,
                                run_id,
                                "att-1",
                                f"trc-{r_idx:06d}",
                                st if step == ev_per_run - 1 else "started",
                                None if step == 0 else (dur_ms if step == ev_per_run - 1 else 100),
                                err_code,
                                err_cat,
                                err_fp,
                            )
                        )
                        ev_inserted += 1
                        if len(ev_batch) >= 10_000:
                            cur.executemany(ev_sql, ev_batch)
                            ev_batch.clear()
                if ev_batch:
                    cur.executemany(ev_sql, ev_batch)

        if db.is_postgres:
            cur.execute("ANALYZE workflow_runs_v2")
            cur.execute("ANALYZE business_operation_states")
            cur.execute("ANALYZE telemetry_events")

    truth["rawEventsInserted"] = ev_inserted
    truth["last7d"]["activeTerminals"] = len(truth["last7d"]["activeTerminals"])
    truth["last7d"]["activeUsers"] = len(truth["last7d"]["activeUsers"])
    truth["last7d"]["activeWorkflows"] = len(truth["last7d"]["activeWorkflows"])
    truth["full"]["byWorkflow"] = dict(truth["full"]["byWorkflow"])
    truth["full"]["byVersion"] = dict(truth["full"]["byVersion"])
    truth["full"]["byDepartment"] = dict(truth["full"]["byDepartment"])
    return truth


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate deterministic Phase 12.2 benchmark dataset")
    parser.add_argument("--profile", choices=sorted(PROFILES.keys()), default="enterprise")
    parser.add_argument("--seed", type=int, default=20261228)
    parser.add_argument("--database-url", required=True)
    parser.add_argument("--no-raw-events", action="store_true")
    parser.add_argument("--max-raw-events", type=int, default=None)
    parser.add_argument("--out-truth", required=True)
    args = parser.parse_args()

    _app, db = _init_sqlite_db(args.database_url, "Asia/Shanghai")
    truth = generate_dataset(
        db=db,
        profile_name=args.profile,
        seed=args.seed,
        include_raw_events=not args.no_raw_events,
        max_raw_events_override=args.max_raw_events,
    )
    out = Path(args.out_truth)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(truth, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Generated profile={args.profile} runs={PROFILES[args.profile].runs} events={truth['rawEventsInserted']} -> {out}")


if __name__ == "__main__":
    main()

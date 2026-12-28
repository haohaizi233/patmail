"""Data retention policy & read-only dry-run evaluator (Phase 12.2).

Never deletes production rows automatically. Strictly protects audit logs,
unacknowledged/pending/in-flight/quarantined data, and records archive
manifests so reconciliation never falsely flags archived runs as EXTRA_RUN.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from app.domain.analytics import utc_now_iso
from app.repositories.telemetry_repo import _row_to_dict


@dataclass(frozen=True)
class RetentionPolicyConfig:
    raw_events_days: int = 90
    sync_sessions_days: int = 90
    rejected_events_days: int = 90
    workflow_runs_days: int = 365
    business_facts_days: int = 365
    audit_logs_protected: bool = True
    unacked_local_protected: bool = True
    avg_event_bytes: int = 900
    avg_run_bytes: int = 650
    batch_limit: int = 5000

    def to_dict(self) -> dict[str, Any]:
        return {
            "rawEventsDays": self.raw_events_days,
            "syncSessionsDays": self.sync_sessions_days,
            "rejectedEventsDays": self.rejected_events_days,
            "workflowRunsDays": self.workflow_runs_days,
            "businessFactsDays": self.business_facts_days,
            "auditLogsProtected": self.audit_logs_protected,
            "unackedLocalProtected": self.unacked_local_protected,
            "batchLimit": self.batch_limit,
            "destructiveExecutionEnabled": False,
        }


def evaluate_retention_dry_run(
    db: Any,
    organization_id: str,
    config: RetentionPolicyConfig | None = None,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Strictly read-only retention & storage estimate simulation."""
    cfg = config or RetentionPolicyConfig()
    ref = now or datetime.now(UTC)

    ev_cutoff_us = int((ref - timedelta(days=cfg.raw_events_days)).timestamp() * 1_000_000)
    run_cutoff_us = int((ref - timedelta(days=cfg.workflow_runs_days)).timestamp() * 1_000_000)
    sess_cutoff_us = int((ref - timedelta(days=cfg.sync_sessions_days)).timestamp() * 1_000_000)
    rej_cutoff_us = int((ref - timedelta(days=cfg.rejected_events_days)).timestamp() * 1_000_000)

    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(*) AS total, "
                "SUM(CASE WHEN occurred_at_us IS NOT NULL AND occurred_at_us < ? THEN 1 ELSE 0 END) AS eligible "
                "FROM telemetry_events WHERE organization_id = ?"
            ),
            (ev_cutoff_us, organization_id),
        )
        ev_r = _row_to_dict(cur.fetchone())

        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(*) AS total, "
                "SUM(CASE WHEN started_at_us IS NOT NULL AND started_at_us < ? THEN 1 ELSE 0 END) AS eligible "
                "FROM workflow_runs_v2 WHERE organization_id = ?"
            ),
            (run_cutoff_us, organization_id),
        )
        run_r = _row_to_dict(cur.fetchone())

        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(*) AS total, "
                "SUM(CASE WHEN received_at_us < ? THEN 1 ELSE 0 END) AS eligible "
                "FROM telemetry_sync_sessions WHERE organization_id = ?"
            ),
            (sess_cutoff_us, organization_id),
        )
        sess_r = _row_to_dict(cur.fetchone())

        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(*) AS total, "
                "SUM(CASE WHEN received_at_us IS NOT NULL AND received_at_us < ? THEN 1 ELSE 0 END) AS eligible "
                "FROM telemetry_rejected_events WHERE organization_id = ?"
            ),
            (rej_cutoff_us, organization_id),
        )
        rej_r = _row_to_dict(cur.fetchone())

        cur.execute(
            db.adapt_sql("SELECT COUNT(*) AS cnt FROM policy_audit_logs WHERE organization_id = ?"),
            (organization_id,),
        )
        audit_cnt = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(*) AS cnt FROM retention_archive_manifests WHERE organization_id = ? AND status = 'active'"
            ),
            (organization_id,),
        )
        manifest_cnt = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

    ev_elig = int(ev_r.get("eligible") or 0)
    run_elig = int(run_r.get("eligible") or 0)
    sess_elig = int(sess_r.get("eligible") or 0)
    rej_elig = int(rej_r.get("eligible") or 0)

    est_reclaim_bytes = ev_elig * cfg.avg_event_bytes + run_elig * cfg.avg_run_bytes + sess_elig * 512 + rej_elig * 256

    return {
        "organizationId": organization_id,
        "mode": "dry_run",
        "destructiveDeletedRows": 0,
        "evaluatedAt": utc_now_iso(),
        "policy": cfg.to_dict(),
        "activeArchiveManifests": manifest_cnt,
        "tables": [
            {
                "table": "telemetry_events",
                "totalRows": int(ev_r.get("total") or 0),
                "eligibleForArchiveOrPrune": ev_elig,
                "retentionDays": cfg.raw_events_days,
                "estimatedBytes": ev_elig * cfg.avg_event_bytes,
                "requiresArchiveManifest": True,
                "protected": False,
            },
            {
                "table": "workflow_runs_v2",
                "totalRows": int(run_r.get("total") or 0),
                "eligibleForArchiveOrPrune": run_elig,
                "retentionDays": cfg.workflow_runs_days,
                "estimatedBytes": run_elig * cfg.avg_run_bytes,
                "requiresArchiveManifest": True,
                "protected": False,
            },
            {
                "table": "telemetry_sync_sessions",
                "totalRows": int(sess_r.get("total") or 0),
                "eligibleForArchiveOrPrune": sess_elig,
                "retentionDays": cfg.sync_sessions_days,
                "estimatedBytes": sess_elig * 512,
                "requiresArchiveManifest": False,
                "protected": False,
            },
            {
                "table": "telemetry_rejected_events",
                "totalRows": int(rej_r.get("total") or 0),
                "eligibleForArchiveOrPrune": rej_elig,
                "retentionDays": cfg.rejected_events_days,
                "estimatedBytes": rej_elig * 256,
                "requiresArchiveManifest": False,
                "protected": False,
            },
            {
                "table": "policy_audit_logs",
                "totalRows": audit_cnt,
                "eligibleForArchiveOrPrune": 0,
                "retentionDays": None,
                "estimatedBytes": 0,
                "requiresArchiveManifest": False,
                "protected": True,
                "protectionReason": "审计证据永久保护，禁止自动清理。",
            },
        ],
        "estimatedReclaimableMb": round(est_reclaim_bytes / (1024 * 1024), 2),
        "safetyNotes": [
            "本评估为只读 dry-run，不会删除或修改任何数据库记录。",
            "本地 IndexedDB 中未上传、上传中及隔离事件永久禁止按年龄自动删除。",
            "服务端清理原始事件前必须写入 retention_archive_manifests，否则历史对账会提示差异。",
        ],
    }

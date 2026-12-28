"""Read-only historical anomaly inspector & structured repair plan builder (Phase 12.2).

NEVER deletes rows by `open_*` prefix, NEVER fabricates terminal events,
and explicitly marks unverified historical claims as EVIDENCE_MISSING.
"""

from __future__ import annotations

from typing import Any

from app.domain.analytics import utc_now_iso
from app.repositories.telemetry_repo import _row_to_dict


def inspect_history(
    db: Any,
    organization_id: str,
    *,
    limit: int = 100,
) -> dict[str, Any]:
    """Strictly read-only classification of open_*, missing_terminal, UNKNOWN errors, and rejections."""
    safe_lim = max(1, min(limit, 500))
    with db.transaction() as conn:
        cur = conn.cursor()
        cur.execute(
            db.adapt_sql(
                "SELECT installation_id, run_id, workflow_id, status, completeness_status, started_at, completed_at "
                "FROM workflow_runs_v2 WHERE organization_id = ? AND run_id LIKE ? "
                "ORDER BY started_at DESC LIMIT ?"
            ),
            (organization_id, "open_%", safe_lim),
        )
        open_runs = [_row_to_dict(r) for r in cur.fetchall()]
        open_findings: list[dict[str, Any]] = []
        for r in open_runs:
            inst_id = str(r["installation_id"])
            rid = str(r["run_id"])
            cur.execute(
                db.adapt_sql(
                    "SELECT event_type, COUNT(*) AS cnt FROM telemetry_events "
                    "WHERE organization_id = ? AND installation_id = ? AND run_id = ? GROUP BY event_type"
                ),
                (organization_id, inst_id, rid),
            )
            ev_types = {str(_row_to_dict(x)["event_type"]): int(_row_to_dict(x)["cnt"]) for x in cur.fetchall()}
            classification = (
                "EVIDENCE_MISSING"
                if not ev_types
                else ("visit_only_legacy" if set(ev_types.keys()) == {"workflow.opened"} else "has_raw_events_review")
            )
            open_findings.append(
                {
                    "installationId": inst_id,
                    "runId": rid,
                    "workflowId": r.get("workflow_id"),
                    "status": r.get("status"),
                    "completenessStatus": r.get("completeness_status"),
                    "rawEventTypes": ev_types,
                    "classification": classification,
                    "safeToAutoDelete": False,
                }
            )

        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(*) AS cnt FROM workflow_runs_v2 "
                "WHERE organization_id = ? AND completeness_status = 'missing_terminal'"
            ),
            (organization_id,),
        )
        missing_term_cnt = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(*) AS cnt FROM error_fingerprints_v2 "
                "WHERE organization_id = ? AND UPPER(COALESCE(error_category, 'UNKNOWN')) = 'UNKNOWN'"
            ),
            (organization_id,),
        )
        unknown_err_cnt = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

        cur.execute(
            db.adapt_sql(
                "SELECT reason_code, permanent, SUM(COALESCE(rejected_count, 0)) AS cnt "
                "FROM telemetry_rejected_events WHERE organization_id = ? "
                "GROUP BY reason_code, permanent ORDER BY cnt DESC"
            ),
            (organization_id,),
        )
        rejections = [_row_to_dict(r) for r in cur.fetchall()]

    return {
        "organizationId": organization_id,
        "mode": "read_only",
        "inspectedAt": utc_now_iso(),
        "openPrefixRuns": open_findings,
        "openPrefixRunCount": len(open_findings),
        "missingTerminalRunCount": missing_term_cnt,
        "unknownErrorFingerprintCount": unknown_err_cnt,
        "rejectionBreakdown": rejections,
        "policy": "严禁仅凭 runId 前缀（如 open_*）删除运行；严禁为缺终态运行补写虚假成功事件。",
    }


def build_repair_plan(
    db: Any,
    organization_id: str,
    *,
    date_from: str | None = None,
    date_to: str | None = None,
) -> dict[str, Any]:
    """Generate a structured, non-destructive repair plan requiring explicit authorization before execution."""
    inspection = inspect_history(db, organization_id)
    steps: list[dict[str, Any]] = []
    if inspection["openPrefixRunCount"] > 0:
        steps.append(
            {
                "stepId": "review_open_prefix_runs",
                "targetScope": {"organizationId": organization_id, "pattern": "open_*"},
                "currentState": f"{inspection['openPrefixRunCount']} 条 open_* 运行待核验",
                "expectedState": "逐条按原始事件证据分类（visit_only_legacy / has_raw_events_review / EVIDENCE_MISSING）",
                "reason": "禁止按前缀批量删除运行或审计事件",
                "estimatedAffectedRows": inspection["openPrefixRunCount"],
                "riskLevel": "medium",
                "backupRequired": True,
                "verificationCommand": f"python -m app.cli reconcile --org-id {organization_id}",
            }
        )
    if inspection["missingTerminalRunCount"] > 0:
        steps.append(
            {
                "stepId": "review_missing_terminal_runs",
                "targetScope": {"organizationId": organization_id, "dateFrom": date_from, "dateTo": date_to},
                "currentState": f"{inspection['missingTerminalRunCount']} 条缺终态运行",
                "expectedState": "保持原状并标记 missing_terminal，仅在真实终端补传到达后自然收敛",
                "reason": "禁止补写虚假终态事件",
                "estimatedAffectedRows": inspection["missingTerminalRunCount"],
                "riskLevel": "low",
                "backupRequired": False,
                "verificationCommand": f"python -m app.cli reconcile --org-id {organization_id}",
            }
        )
    return {
        "organizationId": organization_id,
        "mode": "dry_run_plan",
        "generatedAt": utc_now_iso(),
        "authorizationRequired": True,
        "backupRequiredBeforeWrite": True,
        "steps": steps,
    }

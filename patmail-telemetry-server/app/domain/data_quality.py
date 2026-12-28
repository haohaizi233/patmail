"""Layered Data Quality model for PatMail Observability (Phase 12.2).

Strictly separates 4 layers without fabricating opaque health scores:
  - collection: missing fields, unknown workflows, missing start/terminal, invalid timestamps, UNKNOWN errors
  - transport: backlog, sync failures, duplicates, missing post-ACK receipts, catchup, rejections
  - projection: raw-vs-projection drift, status/volume mismatches
  - management: missing denominators, missing baselines, terminal-only identity, unassigned departments, small samples
"""

from __future__ import annotations

from typing import Any

from app.domain.analytics import classify_installation_status, utc_now_iso
from app.repositories.telemetry_repo import _dept_clause, _row_to_dict
from app.security.auth import TenantScope


def _issue(
    *,
    layer: str,
    code: str,
    title: str,
    severity: str,
    scope: str,
    count: int,
    evidence: str,
    remediation: str,
    auto_fixable: bool = False,
    requires_human_review: bool = True,
    first_seen_at: str | None = None,
    last_seen_at: str | None = None,
) -> dict[str, Any]:
    return {
        "layer": layer,
        "code": code,
        "title": title,
        "severity": severity,
        "scope": scope,
        "count": int(count),
        "firstSeenAt": first_seen_at,
        "lastSeenAt": last_seen_at,
        "evidence": evidence,
        "remediation": remediation,
        "autoFixable": auto_fixable,
        "requiresHumanReview": requires_human_review,
    }


def evaluate_layered_data_quality(
    db: Any,
    scope: TenantScope,
    *,
    reconciliation_report: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute a transparent, evidence-backed 4-layer data quality report."""
    dept_sql, dept_params = _dept_clause(scope)
    collection_issues: list[dict[str, Any]] = []
    transport_issues: list[dict[str, Any]] = []
    projection_issues: list[dict[str, Any]] = []
    management_issues: list[dict[str, Any]] = []

    with db.transaction() as conn:
        cur = conn.cursor()
        # Collection layer
        cur.execute(
            db.adapt_sql(
                "SELECT "
                "SUM(CASE WHEN completeness_status = 'missing_start' THEN 1 ELSE 0 END) AS missing_start, "
                "SUM(CASE WHEN completeness_status = 'missing_terminal' THEN 1 ELSE 0 END) AS missing_terminal, "
                "SUM(CASE WHEN timestamp_quality = 'invalid_legacy' THEN 1 ELSE 0 END) AS invalid_ts, "
                "SUM(CASE WHEN status = 'unknown' THEN 1 ELSE 0 END) AS unknown_status, "
                "COUNT(*) AS total_runs, "
                "SUM(CASE WHEN pseudonymous_user_id IS NULL OR pseudonymous_user_id = '' THEN 1 ELSE 0 END) AS no_user_runs, "
                "SUM(CASE WHEN department_id IS NULL OR department_id = '' THEN 1 ELSE 0 END) AS unassigned_runs, "
                "MIN(started_at) AS min_started, MAX(started_at) AS max_started "
                f"FROM workflow_runs_v2 WHERE organization_id = ?{dept_sql}"
            ),
            tuple([scope.organization_id, *dept_params]),
        )
        run_q = _row_to_dict(cur.fetchone())

        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(*) AS cnt FROM error_fingerprints_v2 "
                "WHERE organization_id = ? AND status = 'open' AND UPPER(COALESCE(error_category, 'UNKNOWN')) = 'UNKNOWN'"
            ),
            (scope.organization_id,),
        )
        unknown_err_fps = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(*) AS cnt FROM telemetry_events "
                f"WHERE organization_id = ? AND event_type LIKE ? AND COALESCE(measurement_eligible, 0) = 0{dept_sql}"
            ),
            tuple([scope.organization_id, "business.item.%", *dept_params]),
        )
        ineligible_facts = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

        # Transport layer
        cur.execute(
            db.adapt_sql(
                f"SELECT installation_id, department_id, last_received_at, last_sync_error, last_queue_remaining, credential_revoked FROM installations WHERE organization_id = ?{dept_sql}"
            ),
            tuple([scope.organization_id, *dept_params]),
        )
        inst_rows = [_row_to_dict(r) for r in cur.fetchall()]

        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(*) AS cnt, SUM(COALESCE(rejected_count, 0)) AS rej_sum FROM telemetry_rejected_events WHERE organization_id = ?"
            ),
            (scope.organization_id,),
        )
        rej_q = _row_to_dict(cur.fetchone())

        cur.execute(
            db.adapt_sql("SELECT COUNT(*) AS cnt FROM telemetry_sync_sessions WHERE organization_id = ?"),
            (scope.organization_id,),
        )
        sync_session_cnt = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

        # Management layer
        cur.execute(
            db.adapt_sql(
                "SELECT COUNT(DISTINCT workflow_id) AS cnt FROM manual_efficiency_baselines WHERE organization_id = ? AND review_status = 'approved'"
            ),
            (scope.organization_id,),
        )
        approved_bl_wfs = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

        cur.execute(
            db.adapt_sql(f"SELECT COUNT(DISTINCT workflow_id) AS cnt FROM workflow_runs_v2 WHERE organization_id = ?{dept_sql}"),
            tuple([scope.organization_id, *dept_params]),
        )
        active_wfs = int(_row_to_dict(cur.fetchone()).get("cnt") or 0)

    missing_start = int(run_q.get("missing_start") or 0)
    missing_terminal = int(run_q.get("missing_terminal") or 0)
    invalid_ts = int(run_q.get("invalid_ts") or 0)
    unknown_status = int(run_q.get("unknown_status") or 0)
    total_runs = int(run_q.get("total_runs") or 0)
    no_user_runs = int(run_q.get("no_user_runs") or 0)
    unassigned_runs = int(run_q.get("unassigned_runs") or 0)

    if missing_start > 0:
        collection_issues.append(
            _issue(
                layer="collection",
                code="DQ_MISSING_START",
                title="缺少启动事件的运行",
                severity="warning",
                scope=scope.organization_id,
                count=missing_start,
                evidence="workflow_runs_v2.completeness_status = 'missing_start'",
                remediation="使用 `python -m app.cli inspect-history` 只读核查原始事件序列与历史版本兼容情况。",
            )
        )
    if missing_terminal > 0:
        collection_issues.append(
            _issue(
                layer="collection",
                code="DQ_MISSING_TERMINAL",
                title="缺少终态事件的运行",
                severity="warning",
                scope=scope.organization_id,
                count=missing_terminal,
                evidence="workflow_runs_v2.completeness_status = 'missing_terminal'",
                remediation="排查是否因标签页关闭、浏览器重启或离线补传尚未到达；禁止补写虚假成功事件。",
            )
        )
    if invalid_ts > 0:
        collection_issues.append(
            _issue(
                layer="collection",
                code="DQ_INVALID_TIMESTAMP",
                title="非法历史时间戳",
                severity="error",
                scope=scope.organization_id,
                count=invalid_ts,
                evidence="workflow_runs_v2.timestamp_quality = 'invalid_legacy'",
                remediation="核查产生该批次的旧扩展版本时钟与格式。",
            )
        )
    if unknown_status > 0:
        collection_issues.append(
            _issue(
                layer="collection",
                code="DQ_UNKNOWN_OUTCOME",
                title="结果状态未知的运行",
                severity="info",
                scope=scope.organization_id,
                count=unknown_status,
                evidence="workflow_runs_v2.status = 'unknown'",
                remediation="检查对应工作流适配器是否完整传递结果枚举。",
            )
        )
    if unknown_err_fps > 0:
        collection_issues.append(
            _issue(
                layer="collection",
                code="DQ_UNKNOWN_ERROR_CATEGORY",
                title="未分类错误指纹",
                severity="warning",
                scope=scope.organization_id,
                count=unknown_err_fps,
                evidence="error_fingerprints_v2.error_category = 'UNKNOWN'",
                remediation="按错误指纹排查安全字段并补充统一错误分类映射。",
            )
        )
    if ineligible_facts > 0:
        collection_issues.append(
            _issue(
                layer="collection",
                code="DQ_INELIGIBLE_MEASUREMENT_FACT",
                title="未分类或不可计量业务事件",
                severity="info",
                scope=scope.organization_id,
                count=ineligible_facts,
                evidence="telemetry_events.measurement_eligible = 0",
                remediation="通过受控 historical-resolution preview 核验，未经审批不得并入正式指标。",
            )
        )

    sync_failed = sum(
        1 for i in inst_rows if classify_installation_status(i.get("last_received_at"), i.get("last_sync_error")) == "sync_failed"
    )
    delayed_or_stale = sum(
        1
        for i in inst_rows
        if classify_installation_status(i.get("last_received_at"), i.get("last_sync_error")) in {"delayed", "stale"}
    )
    backlog_insts = sum(1 for i in inst_rows if (i.get("last_queue_remaining") or 0) > 0)
    unassigned_insts = sum(1 for i in inst_rows if not i.get("department_id"))
    rej_total = int(rej_q.get("rej_sum") or 0)

    if sync_failed > 0:
        transport_issues.append(
            _issue(
                layer="transport",
                code="DQ_SYNC_FAILED_TERMINALS",
                title="同步异常终端",
                severity="critical",
                scope=scope.organization_id,
                count=sync_failed,
                evidence="installations.last_sync_error IS NOT NULL",
                remediation="在终端管理页查看最近批次错误与策略应用状态。",
            )
        )
    if delayed_or_stale > 0:
        transport_issues.append(
            _issue(
                layer="transport",
                code="DQ_DELAYED_OR_STALE_TERMINALS",
                title="延迟或长时间未上报终端",
                severity="warning",
                scope=scope.organization_id,
                count=delayed_or_stale,
                evidence="距离最近上报超过 26 小时（离线不代表无业务使用）",
                remediation="核实终端是否离线、浏览器是否关闭或认证凭证是否失效。",
            )
        )
    if backlog_insts > 0:
        transport_issues.append(
            _issue(
                layer="transport",
                code="DQ_LOCAL_QUEUE_BACKLOG",
                title="存在待传积压快照的终端",
                severity="warning",
                scope=scope.organization_id,
                count=backlog_insts,
                evidence="installations.last_queue_remaining > 0（发送前上报快照）",
                remediation="等待下一个策略上传窗口并核对 post-ACK 同步会话回执。",
            )
        )
    if rej_total > 0:
        transport_issues.append(
            _issue(
                layer="transport",
                code="DQ_REJECTED_EVENTS",
                title="服务端拒收事件",
                severity="warning",
                scope=scope.organization_id,
                count=rej_total,
                evidence="telemetry_rejected_events 累计拒收数",
                remediation="按 reason_code 检查协议版本、敏感字段拦截或目录身份缺失。",
            )
        )
    if inst_rows and sync_session_cnt == 0:
        transport_issues.append(
            _issue(
                layer="transport",
                code="DQ_POST_ACK_RECEIPT_MISSING",
                title="尚无 ACK 后同步会话回执",
                severity="info",
                scope=scope.organization_id,
                count=len(inst_rows),
                evidence="telemetry_sync_sessions 当前无记录",
                remediation="旧版扩展仅上报发送前快照；升级支持 Phase 12.2 同步回执后可闭环验证排空状态。",
            )
        )

    if reconciliation_report:
        drift = int(reconciliation_report.get("projectionDriftCount") or 0)
        if drift > 0 or not bool(reconciliation_report.get("consistent", True)):
            projection_issues.append(
                _issue(
                    layer="projection",
                    code="DQ_PROJECTION_DRIFT",
                    title="原始事件与运行投影存在差异",
                    severity="error",
                    scope=scope.organization_id,
                    count=max(drift, 1),
                    evidence=f"reconciliation.consistent={reconciliation_report.get('consistent')}, drift={drift}",
                    remediation="先执行 `python -m app.cli rebuild-projections --org-id <org> --dry-run` 预演并保留备份。",
                    auto_fixable=False,
                    requires_human_review=True,
                )
            )
        archived_annotated = int(reconciliation_report.get("archivedRawEventRuns") or 0)
        if archived_annotated > 0:
            projection_issues.append(
                _issue(
                    layer="projection",
                    code="DQ_ARCHIVED_RAW_EVENTS_ANNOTATED",
                    title="已归档原始事件对应的历史运行",
                    severity="info",
                    scope=scope.organization_id,
                    count=archived_annotated,
                    evidence="命中 retention_archive_manifests，未误报为 EXTRA_RUN 损坏",
                    remediation="无需修复，保留归档清单作为审计依据。",
                    requires_human_review=False,
                )
            )

    if total_runs > 0 and no_user_runs == total_runs:
        management_issues.append(
            _issue(
                layer="management",
                code="DQ_USER_IDENTITY_NOT_COLLECTED",
                title="用户身份未采集（仅终端维度）",
                severity="info",
                scope=scope.organization_id,
                count=total_runs,
                evidence="pseudonymous_user_id 全为空，管理端不得将终端数冒充员工人数",
                remediation="管理端自动展示活跃终端数与“未采集”标识。",
                requires_human_review=False,
            )
        )
    if unassigned_insts > 0 or unassigned_runs > 0:
        management_issues.append(
            _issue(
                layer="management",
                code="DQ_UNASSIGNED_DEPARTMENT",
                title="存在未分配部门的终端或运行",
                severity="info",
                scope=scope.organization_id,
                count=max(unassigned_insts, unassigned_runs),
                evidence=f"未分配终端={unassigned_insts}, 未分配运行={unassigned_runs}",
                remediation="为对应终端补充部门归属后可改善部门分析完整性。",
            )
        )
    if active_wfs > approved_bl_wfs:
        management_issues.append(
            _issue(
                layer="management",
                code="DQ_MISSING_APPROVED_BASELINE",
                title="部分活跃工作流缺少已审批人工基线",
                severity="info",
                scope=scope.organization_id,
                count=active_wfs - approved_bl_wfs,
                evidence=f"活跃工作流={active_wfs}, 已审批基线工作流={approved_bl_wfs}",
                remediation="在效能基线页录入实测样本并完成审批后再纳入正式等效工作量。",
            )
        )

    layers = {
        "collection": {"label": "采集质量", "issues": collection_issues, "issueCount": len(collection_issues)},
        "transport": {"label": "传输质量", "issues": transport_issues, "issueCount": len(transport_issues)},
        "projection": {"label": "投影质量", "issues": projection_issues, "issueCount": len(projection_issues)},
        "management": {"label": "管理统计质量", "issues": management_issues, "issueCount": len(management_issues)},
    }
    all_issues = [*collection_issues, *transport_issues, *projection_issues, *management_issues]
    overall = (
        "critical"
        if any(i["severity"] == "critical" for i in all_issues)
        else (
            "degraded"
            if any(i["severity"] == "error" for i in all_issues)
            else ("warning" if any(i["severity"] == "warning" for i in all_issues) else "good")
        )
    )
    return {
        "organizationId": scope.organization_id,
        "generatedAt": utc_now_iso(),
        "overallStatus": overall,
        "note": "本报告按 4 层客观呈现已知证据与异常，不生成缺乏依据的综合健康分数。",
        "totalIssueCount": len(all_issues),
        "layers": layers,
        "issues": all_issues,
    }

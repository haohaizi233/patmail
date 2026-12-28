"""Configurable operational alerting engine with dedup, cooldown, recovery & audit (Phase 12.2).

Default delivery channel is in-app / local test only. No external webhooks or
WeCom/email notifications are ever sent without explicit authorization.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol
from uuid import uuid4

from app.domain.analytics import utc_now_iso
from app.repositories.telemetry_repo import _row_to_dict


@dataclass(frozen=True)
class AlertRule:
    rule_id: str
    title: str
    severity: str
    scope: str
    metric_key: str
    operator: str  # "gt" | "gte" | "lt" | "lte"
    threshold: float
    evaluation_window_min: int = 15
    minimum_sample_size: int = 1
    consecutive_failures: int = 1
    recovery_threshold: float | None = None
    cooldown_minutes: int = 30
    remediation: str = ""
    enabled: bool = True

    def to_dict(self) -> dict[str, Any]:
        return {
            "ruleId": self.rule_id,
            "title": self.title,
            "severity": self.severity,
            "scope": self.scope,
            "metricKey": self.metric_key,
            "operator": self.operator,
            "threshold": self.threshold,
            "evaluationWindowMin": self.evaluation_window_min,
            "minimumSampleSize": self.minimum_sample_size,
            "consecutiveFailures": self.consecutive_failures,
            "recoveryThreshold": self.recovery_threshold,
            "cooldownMinutes": self.cooldown_minutes,
            "remediation": self.remediation,
            "enabled": self.enabled,
        }


DEFAULT_ALERT_RULES: tuple[AlertRule, ...] = (
    AlertRule(
        "service_unavailable",
        "服务不可用",
        "critical",
        "platform",
        "service_available",
        "lt",
        1.0,
        1,
        1,
        1,
        1.0,
        5,
        "检查服务进程、反向代理与容器健康状态。",
    ),
    AlertRule(
        "db_connection_failed",
        "数据库连接失败",
        "critical",
        "database",
        "db_connected",
        "lt",
        1.0,
        1,
        1,
        1,
        1.0,
        5,
        "检查 PostgreSQL 服务、网络及连接池配置。",
    ),
    AlertRule(
        "ingest_error_rate_high",
        "接入错误率偏高",
        "warning",
        "ingestion",
        "ingest_5xx_rate",
        "gt",
        0.05,
        15,
        20,
        2,
        0.02,
        30,
        "排查接入日志与下游数据库延迟。",
    ),
    AlertRule(
        "event_rejection_spike",
        "事件拒收率异常",
        "warning",
        "ingestion",
        "event_rejection_rate",
        "gt",
        0.1,
        60,
        20,
        2,
        0.03,
        60,
        "按 reason_code 排查协议版本或敏感字段拦截。",
    ),
    AlertRule(
        "sync_window_coverage_low",
        "午间上传窗口覆盖率偏低",
        "warning",
        "sync",
        "sync_window_coverage_rate",
        "lt",
        0.7,
        1440,
        5,
        2,
        0.85,
        240,
        "核查未上报终端网络状态、Alarm 调度与认证凭证。",
    ),
    AlertRule(
        "terminal_backlog_growing",
        "终端待传积压增多",
        "warning",
        "sync",
        "backlog_terminal_count",
        "gte",
        3.0,
        120,
        1,
        2,
        1.0,
        120,
        "检查午间窗口吞吐上限与失败重试原因。",
    ),
    AlertRule(
        "consecutive_missed_windows",
        "连续多个窗口未同步",
        "warning",
        "sync",
        "max_consecutive_missed_windows",
        "gte",
        2.0,
        2880,
        1,
        1,
        0.0,
        360,
        "核查终端策略开关与是否长时间离线。",
    ),
    AlertRule(
        "policy_apply_failure",
        "策略应用失败",
        "warning",
        "policy",
        "policy_failed_terminals",
        "gte",
        1.0,
        60,
        1,
        1,
        0.0,
        60,
        "检查终端上报的策略校验错误并评估回滚。",
    ),
    AlertRule(
        "catalog_version_mismatch",
        "工作流目录版本不一致",
        "warning",
        "catalog",
        "catalog_inconsistent",
        "gte",
        1.0,
        15,
        1,
        1,
        0.0,
        60,
        "核查 measurement_catalog_state 与服务端部署版本。",
    ),
    AlertRule(
        "error_fingerprint_spike",
        "错误指纹数量激增",
        "warning",
        "diagnostics",
        "open_error_fingerprints",
        "gte",
        20.0,
        60,
        1,
        1,
        10.0,
        60,
        "按影响运行数和版本分布优先排查新增指纹。",
    ),
    AlertRule(
        "missing_terminal_ratio_high",
        "缺终态运行比例偏高",
        "warning",
        "collection",
        "missing_terminal_ratio",
        "gt",
        0.15,
        1440,
        10,
        1,
        0.05,
        180,
        "排查是否存在浏览器强关、异常中断或终态补传延迟。",
    ),
    AlertRule(
        "projection_drift_detected",
        "运行投影差异告警",
        "critical",
        "projection",
        "projection_drift_count",
        "gt",
        0.0,
        60,
        1,
        1,
        0.0,
        60,
        "先执行只读对账与 rebuild-projections --dry-run 核验差异来源。",
    ),
    AlertRule(
        "backup_overdue",
        "备份验证超期",
        "warning",
        "operations",
        "hours_since_last_backup",
        "gt",
        48.0,
        1440,
        1,
        1,
        24.0,
        720,
        "执行 `python deploy/observability/pilot.py backup` 与 `restore-check`。",
    ),
    AlertRule(
        "api_slow_query_sustained",
        "核心接口持续慢查询",
        "warning",
        "performance",
        "api_p95_ms",
        "gt",
        1500.0,
        15,
        20,
        2,
        1000.0,
        60,
        "使用 EXPLAIN 检查查询计划与连接池等待。",
    ),
    AlertRule(
        "disk_space_low",
        "磁盘可用空间不足",
        "critical",
        "operations",
        "disk_free_pct",
        "lt",
        15.0,
        15,
        1,
        1,
        20.0,
        60,
        "检查数据库体积、备份目录与日志轮转，禁止直接删未归档业务数据。",
    ),
)


class NotificationChannel(Protocol):
    name: str
    enabled: bool

    def send(self, alert: dict[str, Any], action: str) -> bool: ...


class InAppNotificationChannel:
    name = "in_app"
    enabled = True

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    def send(self, alert: dict[str, Any], action: str) -> bool:
        self.sent.append(
            {"alertId": alert.get("alert_id"), "ruleId": alert.get("rule_id"), "action": action, "at": utc_now_iso()}
        )
        return True


class DisabledExternalChannelAdapter:
    """Placeholder adapter for WeCom / Email / Webhook — disabled by default."""

    def __init__(self, name: str, *, enabled: bool = False) -> None:
        self.name = name
        self.enabled = enabled

    def send(self, alert: dict[str, Any], action: str) -> bool:
        if not self.enabled:
            return False
        # External network delivery requires explicit deployment configuration.
        return False


def _matches(val: float, operator: str, threshold: float) -> bool:
    if operator == "gt":
        return val > threshold
    if operator == "gte":
        return val >= threshold
    if operator == "lt":
        return val < threshold
    if operator == "lte":
        return val <= threshold
    return False


class AlertEngine:
    def __init__(
        self,
        db: Any,
        *,
        rules: tuple[AlertRule, ...] = DEFAULT_ALERT_RULES,
        channel: NotificationChannel | None = None,
    ) -> None:
        self.db = db
        self.rules = rules
        self.channel = channel or InAppNotificationChannel()

    def evaluate(
        self,
        organization_id: str,
        metrics: dict[str, tuple[float | None, int]],
        *,
        now: datetime | None = None,
        maintenance_mode: bool = False,
    ) -> dict[str, Any]:
        """Evaluate all enabled rules against `{metric_key: (value, sample_size)}`."""
        ref = now or datetime.now(UTC)
        now_iso = ref.isoformat().replace("+00:00", "Z")
        triggered: list[str] = []
        resolved: list[str] = []
        suppressed: list[str] = []

        if maintenance_mode:
            return {"evaluatedAt": now_iso, "maintenanceMode": True, "triggered": [], "resolved": [], "suppressed": []}

        with self.db.transaction() as conn:
            cur = conn.cursor()
            for rule in self.rules:
                if not rule.enabled:
                    continue
                pair = metrics.get(rule.metric_key)
                if pair is None or pair[0] is None:
                    continue
                obs_val, sample_size = float(pair[0]), int(pair[1])
                if sample_size < rule.minimum_sample_size:
                    suppressed.append(rule.rule_id)
                    continue

                dedup_key = f"{rule.rule_id}:{rule.scope}"
                cur.execute(
                    self.db.adapt_sql("SELECT * FROM operational_alerts WHERE organization_id = ? AND dedup_key = ?"),
                    (organization_id, dedup_key),
                )
                existing_raw = cur.fetchone()
                existing = _row_to_dict(existing_raw) if existing_raw else None
                breaching = _matches(obs_val, rule.operator, rule.threshold)

                if breaching:
                    consec_fail = int(existing.get("consecutive_failures") or 0) + 1 if existing else 1
                    is_silenced = False
                    if existing and existing.get("silenced_until"):
                        try:
                            sil_dt = datetime.fromisoformat(str(existing["silenced_until"]).replace("Z", "+00:00"))
                            is_silenced = sil_dt > ref
                        except ValueError:
                            is_silenced = False
                    should_fire = consec_fail >= rule.consecutive_failures and not is_silenced
                    new_status = (
                        existing["status"]
                        if (existing and existing.get("status") == "acknowledged" and is_silenced)
                        else ("firing" if should_fire else ("silenced" if is_silenced else "pending"))
                    )
                    if existing and existing.get("status") == "acknowledged" and not is_silenced:
                        new_status = "acknowledged"
                    alert_id = str(existing["alert_id"]) if existing else f"alt_{uuid4().hex[:12]}"
                    detail = f"当前值 {obs_val:.3g}（阈值 {rule.operator} {rule.threshold:.3g}，样本 {sample_size}）"
                    last_notified = existing.get("last_notified_at") if existing else None
                    can_notify = should_fire and new_status == "firing"
                    if can_notify and last_notified:
                        try:
                            ln_dt = datetime.fromisoformat(str(last_notified).replace("Z", "+00:00"))
                            if ref - ln_dt < timedelta(minutes=rule.cooldown_minutes):
                                can_notify = False
                        except ValueError:
                            pass
                    if can_notify:
                        last_notified = now_iso
                    if existing:
                        cur.execute(
                            self.db.adapt_sql(
                                "UPDATE operational_alerts SET status = ?, observed_value = ?, sample_size = ?, "
                                "detail = ?, consecutive_failures = ?, consecutive_ok = 0, last_evaluated_at = ?, "
                                "last_notified_at = ?, resolved_at = NULL, updated_at = ? WHERE alert_id = ?"
                            ),
                            (new_status, obs_val, sample_size, detail, consec_fail, now_iso, last_notified, now_iso, alert_id),
                        )
                    else:
                        cur.execute(
                            self.db.adapt_sql(
                                "INSERT INTO operational_alerts ("
                                "alert_id, organization_id, rule_id, dedup_key, severity, scope, status, title, detail, "
                                "observed_value, threshold_value, sample_size, consecutive_failures, consecutive_ok, "
                                "remediation, first_triggered_at, last_evaluated_at, last_notified_at, resolved_at, "
                                "acknowledged_by, acknowledged_at, silenced_until, updated_at"
                                ") VALUES (" + ", ".join(["?"] * 23) + ")"
                            ),
                            (
                                alert_id,
                                organization_id,
                                rule.rule_id,
                                dedup_key,
                                rule.severity,
                                rule.scope,
                                new_status,
                                rule.title,
                                detail,
                                obs_val,
                                rule.threshold,
                                sample_size,
                                consec_fail,
                                0,
                                rule.remediation,
                                now_iso,
                                now_iso,
                                last_notified,
                                None,
                                None,
                                None,
                                None,
                                now_iso,
                            ),
                        )
                    if can_notify:
                        self.channel.send(
                            {"alert_id": alert_id, "rule_id": rule.rule_id, "severity": rule.severity, "detail": detail}, "fire"
                        )
                        cur.execute(
                            self.db.adapt_sql(
                                "INSERT INTO operational_alert_events (event_id, organization_id, alert_id, action, actor_id, note, created_at) "
                                "VALUES (?, ?, ?, ?, ?, ?, ?)"
                            ),
                            (f"ae_{uuid4().hex[:12]}", organization_id, alert_id, "fired", "system", detail, now_iso),
                        )
                        triggered.append(rule.rule_id)
                elif existing and existing.get("status") != "resolved":
                    rec_thresh = rule.recovery_threshold if rule.recovery_threshold is not None else rule.threshold
                    recovered = not _matches(obs_val, rule.operator, rec_thresh)
                    if recovered:
                        cur.execute(
                            self.db.adapt_sql(
                                "UPDATE operational_alerts SET status = 'resolved', observed_value = ?, sample_size = ?, "
                                "consecutive_failures = 0, consecutive_ok = ?, last_evaluated_at = ?, resolved_at = ?, updated_at = ? "
                                "WHERE alert_id = ?"
                            ),
                            (
                                obs_val,
                                sample_size,
                                int(existing.get("consecutive_ok") or 0) + 1,
                                now_iso,
                                now_iso,
                                now_iso,
                                existing["alert_id"],
                            ),
                        )
                        cur.execute(
                            self.db.adapt_sql(
                                "INSERT INTO operational_alert_events (event_id, organization_id, alert_id, action, actor_id, note, created_at) "
                                "VALUES (?, ?, ?, ?, ?, ?, ?)"
                            ),
                            (
                                f"ae_{uuid4().hex[:12]}",
                                organization_id,
                                existing["alert_id"],
                                "auto_resolved",
                                "system",
                                f"恢复正常：{obs_val:.3g}",
                                now_iso,
                            ),
                        )
                        self.channel.send({"alert_id": existing["alert_id"], "rule_id": rule.rule_id}, "resolve")
                        resolved.append(rule.rule_id)
        return {
            "evaluatedAt": now_iso,
            "maintenanceMode": False,
            "triggered": triggered,
            "resolved": resolved,
            "suppressed": suppressed,
        }

    def list_alerts(self, organization_id: str, *, status: str | None = None) -> list[dict[str, Any]]:
        with self.db.transaction() as conn:
            cur = conn.cursor()
            if status:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT * FROM operational_alerts WHERE organization_id = ? AND status = ? ORDER BY last_evaluated_at DESC"
                    ),
                    (organization_id, status),
                )
            else:
                cur.execute(
                    self.db.adapt_sql(
                        "SELECT * FROM operational_alerts WHERE organization_id = ? ORDER BY last_evaluated_at DESC"
                    ),
                    (organization_id,),
                )
            return [_row_to_dict(r) for r in cur.fetchall()]

    def update_alert_action(
        self,
        organization_id: str,
        alert_id: str,
        action: str,
        actor_id: str,
        *,
        note: str = "",
        silence_minutes: int = 60,
    ) -> dict[str, Any] | None:
        if action not in {"acknowledge", "silence", "resolve", "reopen"}:
            raise ValueError(f"Unsupported alert action: {action!r}")
        now = datetime.now(UTC)
        now_iso = now.isoformat().replace("+00:00", "Z")
        with self.db.transaction() as conn:
            cur = conn.cursor()
            cur.execute(
                self.db.adapt_sql("SELECT * FROM operational_alerts WHERE organization_id = ? AND alert_id = ?"),
                (organization_id, alert_id),
            )
            row = cur.fetchone()
            if row is None:
                return None
            if action == "acknowledge":
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE operational_alerts SET status = 'acknowledged', acknowledged_by = ?, acknowledged_at = ?, updated_at = ? WHERE alert_id = ?"
                    ),
                    (actor_id, now_iso, now_iso, alert_id),
                )
            elif action == "silence":
                until = (now + timedelta(minutes=max(5, min(silence_minutes, 10080)))).isoformat().replace("+00:00", "Z")
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE operational_alerts SET status = 'silenced', silenced_until = ?, updated_at = ? WHERE alert_id = ?"
                    ),
                    (until, now_iso, alert_id),
                )
            elif action == "resolve":
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE operational_alerts SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE alert_id = ?"
                    ),
                    (now_iso, now_iso, alert_id),
                )
            elif action == "reopen":
                cur.execute(
                    self.db.adapt_sql(
                        "UPDATE operational_alerts SET status = 'firing', resolved_at = NULL, silenced_until = NULL, updated_at = ? WHERE alert_id = ?"
                    ),
                    (now_iso, alert_id),
                )
            cur.execute(
                self.db.adapt_sql(
                    "INSERT INTO operational_alert_events (event_id, organization_id, alert_id, action, actor_id, note, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)"
                ),
                (f"ae_{uuid4().hex[:12]}", organization_id, alert_id, action, actor_id, note[:240], now_iso),
            )
            cur.execute(
                self.db.adapt_sql("SELECT * FROM operational_alerts WHERE organization_id = ? AND alert_id = ?"),
                (organization_id, alert_id),
            )
            return _row_to_dict(cur.fetchone())

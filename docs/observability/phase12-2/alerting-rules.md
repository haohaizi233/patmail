# PatMail Phase 12.2 — 平台运营告警规则

15 条规则定义于 [alerting.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/domain/alerting.py)，全部指标均已在 `POST /api/v1/ops/alerts/evaluate` 接入真实 DB/系统查询：

| 规则 ID | 级别 | 指标键 | 默认阈值 |
| --- | --- | --- | --- |
| `service_unavailable` | critical | `service_available` | `< 1.0` |
| `db_connection_failed` | critical | `db_connected` | `< 1.0` |
| `ingest_error_rate_high` | warning | `ingest_5xx_rate` | `> 0.05` (样本 ≥ 20) |
| `event_rejection_spike` | warning | `event_rejection_rate` | `> 0.10` (样本 ≥ 20) |
| `sync_window_coverage_low` | warning | `sync_window_coverage_rate` | `< 0.70` (样本 ≥ 5) |
| `terminal_backlog_growing` | warning | `backlog_terminal_count` | `>= 3` |
| `consecutive_missed_windows` | warning | `max_consecutive_missed_windows` | `>= 2` |
| `policy_apply_failure` | warning | `policy_failed_terminals` | `>= 1` |
| `catalog_version_mismatch` | warning | `catalog_inconsistent` | `>= 1` |
| `error_fingerprint_spike` | warning | `open_error_fingerprints` | `>= 20` |
| `missing_terminal_ratio_high` | warning | `missing_terminal_ratio` | `> 0.15` (样本 ≥ 10) |
| `projection_drift_detected` | critical | `projection_drift_count` | `> 0` |
| `backup_overdue` | warning | `hours_since_last_backup` | `> 48h` (仅在有备份记录后评估) |
| `api_slow_query_sustained` | warning | `api_p95_ms` | `> 1500ms` (样本 ≥ 20) |
| `disk_space_low` | critical | `disk_free_pct` | `< 15%` |

支持最小样本保护、去重键、连续失败次数、冷却时间、确认（`acknowledge`）、静默（`silence`）、人工恢复（`resolve`）与自动恢复。

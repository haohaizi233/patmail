# PatMail Phase 12.2 — 分层数据质量、保留策略与运营告警

## 1. 四层数据质量模型（[data_quality.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/domain/data_quality.py)）

接口：`GET /api/v1/analytics/data-quality`，客观呈现四层证据（不生成缺乏依据的综合健康分数）：
1. **采集质量（`collection`）**：缺启动、缺终态、非法时间戳、未知结果、未分类错误指纹、不可计量业务事件。
2. **传输质量（`transport`）**：同步失败终端、延迟/久未上报终端、本地积压快照、拒收事件、缺少 post-ACK 同步会话回执。
3. **投影质量（`projection`）**：原始事件与运行投影差异、已归档清单命中的历史运行标注。
4. **管理统计质量（`management`）**：用户身份未采集（仅终端维度）、未分配部门、缺少已审批人工基线。

## 2. 只读历史核查与数据保留预演

- `python -m app.cli inspect-history --org-id <org>`：只读分类 `open_*` 运行（无原始事件标记 `EVIDENCE_MISSING`，**禁止按前缀删除**）、缺终态、未知错误、拒收分布。
- `python -m app.cli plan-repair --org-id <org>`：输出需人工授权和备份的结构化修复计划。
- `python -m app.cli retention-dry-run --org-id <org>` / `GET /api/v1/admin/retention/dry-run`：只读估算可归档/回收行数与体积；永久保护 `policy_audit_logs` 与本地未上传/隔离事件；原始事件归档前需登记 `retention_archive_manifests`。

## 3. 平台自监控与 15 条告警规则

- 低基数运行指标：[ops_metrics.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/domain/ops_metrics.py) + `GET /api/v1/ops/health`（不含 `runId` / `eventId` / `installationId` 高基数标签，零业务遥测递归）。
- 告警引擎：[alerting.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/domain/alerting.py)（15 条规则，支持最小样本保护、连续异常确认、去重键、冷却期、自动恢复、确认 `acknowledge`、静默 `silence`、人工恢复 `resolve` 与审计日志）。默认仅启用站内通知渠道；外部企业微信/邮件/Webhook 适配器默认禁用。

# PatMail Phase 12.2 — 历史数据治理

- **只读检查入口**：
  - CLI：`python -m app.cli inspect-history --org-id <org>` 与 `plan-repair --org-id <org>`
  - API：`GET /api/v1/admin/history/inspect`（权限 `reconciliation:read`）
- **核心红线**：严格只读，不按前缀删除 `open_*` 运行、不伪造缺失终态、不改写审计日志；缺乏原始事件证据的历史记录显式标记 `EVIDENCE_MISSING`。
- **修复计划输出**：每条建议包含实体复合身份（`organization_id` / `installation_id` / `run_id`）、当前状态、预期状态、风险级别、是否需要备份及核验命令。

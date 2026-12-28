# PatMail Phase 12.2 — 实施进度总览

- **Milestone A（审计与基准）**：`PASS` — 完成 `current-state-audit.md`、确定性生成器与优化前基准 `02-query-baseline-before.json`。
- **Milestone B（SQL 下推、连接池、索引与缓存）**：`PASS` — `overview`、`workflow-ranking`、`versions`、`departments`、`list_runs` 全部 SQL 下推；PG 连接池 + 维度索引 + 水位感知 `AnalyticsCache`（含 `ETag`/`304` 与全写路径失效）。
- **Milestone C（百万事件压测、并发与容量）**：`PASS` — PG18 未开缓存 `7/7` 达标，1/5/10/20/50 并发 0 错误，接入 1,393.7 events/s，容量模型产出 `11-window-capacity.json`。
- **Milestone D（动态窗口、重试溯源与 ACK 闭环）**：`PASS` — 修复 `policyId`/`policyRevision` 传播与全部重试分支 `retryOriginPatch`，完成 `POST /api/v1/telemetry/sync-sessions` 与 `pilot.py` 动态窗口核验。
- **Milestone E（四层数据质量、归档感知对账、留存与 15 规则告警）**：`PASS` — 全部 15 条告警指标接入真实查询；对账接入 `retention_archive_manifests` 保护。
- **Milestone F（证据脚本、浏览器 E2E、CI 与文档）**：`PASS` — 完成 `verify_correctness.py`、`run_phase12_2_evidence.py`、22 项证据校验、`observability-phase12-2-ops.e2e.mjs`、17 篇文档与 CI 集成；**真实员工自然午间窗口保持 `PENDING_FIELD`**。

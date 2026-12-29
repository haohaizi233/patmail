# PatMail Phase 12.3 基线差异、调用链路与验收矩阵

## 1. 基线与版本审计
- 起始基线：`0549e2ca6e6ac21b6639874e9bc1992b0d1caf94`（相对上一轮验收基线 `5f59064c` 新增 `app/domain/receipt_verifier.py`、扩展缺失目标计数与 Ruff 格式修复）。
- 执行前 `git status --short --branch` 工作区干净，无冲突或未提交修改。

## 2. 真实端到端调用链
```text
chrome.alarms (TELEMETRY_SYNC_ALARM)
  -> patmail-extension/src/background/index.ts (runCoordinatedTelemetryAlarm)
  -> TelemetrySyncScheduler.runCoordinatedSync / runSync
  -> TelemetryOutboxStore (IndexedDB: captureCohortWatermark -> claimPendingBatch -> settleBatch -> getCohortSummary)
  -> HTTP POST /api/v1/telemetry/events/batch (writes telemetry_batches + events + projections)
  -> HTTP POST /api/v1/telemetry/sync-sessions (writes telemetry_sync_sessions; HTTP 409 on conflicting facts)
  -> patmail-telemetry-server/app/domain/receipt_verifier.py (verify_window_sync_closure — SINGLE source of truth)
     ├── GET /api/v1/reconciliation (windowSyncEvidence)
     ├── GET /api/v1/analytics/window-coverage (read-only N=B+E+U, RBAC-scoped & masked)
     ├── POST /api/v1/ops/alerts/evaluate (reuses _compute_window_coverage_snapshot)
     └── deploy/observability/pilot.py observe-window (consumes server verdict + strict checklist)
```

## 3. 任务书 5 项待核实差异处理结论
| 待核实项 | 结论 | 修复位置 |
|---|---|---|
| 单批 2 条/0 重复，回执自报 99/99 仍通过 | 已复现并修复（新增 `cohort_target_exceeds_server_batches`，保留 ACK 丢失全 duplicate 重放合法路径） | `receipt_verifier.py` |
| 回执接收时间早于目标会话最新批次仍通过 | 已复现并修复（新增 `receipt_precedes_latest_batch`，允许同时间戳） | `receipt_verifier.py` |
| 回执 `trigger=manual` 但 `rootTrigger=scheduled` 仍通过 | 已复现并修复（新增 `receipt_trigger_root_contradiction` 与日期/时区校验） | `receipt_verifier.py` |
| 告警传入预期窗口/策略而对账未传 | 已修复（对账与告警统一调用 `_resolve_org_effective_window`，`/telemetry/config` 按鉴权组织解析） | `app/main.py`、`telemetry_repo.py` |
| 扩展真实空队列能否发出 `scheduled_empty_check` | 已补齐实现与单测（幂等 `lastEmptyCheckKey`、SW 重启去重、HTTP 503 同会话重试、HTTP 409 非重试、回滚开关 `enableEmptyCheckReceipt`） | `scheduler.ts`、`events.ts`、`phase12-3-empty-check.test.ts` |

## 4. A01–A22 用例可追溯矩阵
- **A01–A03, A05–A06, A12**: `tests/test_phase12_2_sync_closure.py`、`tests/unit/telemetry/phase12-2-sync-closure.test.ts`
- **A04, A07–A11, A17, A20–A21**: `tests/test_phase12_3_window_verification.py`
- **A13–A16, A19**: `tests/unit/telemetry/phase12-3-empty-check.test.ts`
- **A18**: `tests/test_phase12_2_sync_closure.py::test_custom_window_1300_1500_observer_no_false_gap`、`tests/test_phase12_3_window_verification.py::test_a17_telemetry_config_resolves_authenticated_org_policy`
- **A20 (Browser E2E)**: `patmail-extension/tests/e2e/observability-phase12-3-closure.e2e.mjs`
- **A22**: `tests/integration/phase10-3-all-workflows-dynamic.test.ts`（动态目录守护）

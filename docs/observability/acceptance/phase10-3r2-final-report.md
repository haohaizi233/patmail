# PatMail Phase 10.3-R2 最终验收报告

> 基线 SHA：`67bd2ee8b60aed158941f36635df18ee1d2a85b5`（`main`）
> 本地环境：Windows PowerShell 5.1 · Node `v26.13.0` · pnpm `12.16.1` · Python `3.13.17` · SQLite `3.50.4` · PostgreSQL `18.6` · Playwright Chromium · Docker 未安装（Docker Compose 冒烟交由 GitHub Actions `observability-docker-smoke` 执行）

## 一、本轮总体结论

完成 **R601（计量准入与旧版隔离）**、**R602（独立工作流生命周期对账）**、**R603（统一对账范围、跨天闭包与 PG `REPEATABLE READ` 快照）**、**R604（管理首页/工作流表/部门表去混算单位与数据质量提示）**、**R605（下载回执完全解耦业务页面、`generated`/`created` 超时与 Alarm 治理、TTL 容量控制）**、**R606/R608（直接测试生产 `TelemetrySyncScheduler` / `isWithinSyncWindow` / 在途 `AbortController` 撤权 / 多页面实时策略热加载）**、**R607（月报独立预声明夹具常量 + 海牙纯业务结果映射器 `mapHagueDraftResults` + 精确 `3v/2u/0f` 分离断言）**、**R610（`schemaVersion: 3` 跨 Job 证据合并、真实 `observability-gate` Artifact 合并任务与反向门禁）**。

所有 P0 缺陷均严格遵循**测试先行（fail-first 复现 → 生产代码修复 → 双后端验证通过）**。

## 二、修复前失败与修复后成功对照

| 编号 | 修复前基线 `67bd2ee8` 失败证据 | 修复后结果 |
| --- | --- | --- |
| R601 | `AssertionError: official verifiedItems polluted: 1999` (`assert 1999 == 1`) | SQLite & PG 18.6 均 `verifiedItems == 1`；`incomplete_contract` / `legacy_unclassified` / `contract_unavailable` 全部隔离并可安全重分类（`POST /api/v1/measurements/reclassify`）；`observability-fullstack.e2e.mjs` 实测 `999` 未分类事件隔离后 `hague_draft.verified == 5` |
| R602 | 篡改 `workflow_runs_v2.status` 为 `failed` 后 `consistent: True`, `projectionDriftCount: 0` | 检出 `RUN_STATUS_MISMATCH`、`RUN_COMPLETENESS_MISMATCH`、`RUN_WORKFLOW_MISMATCH`、`RUN_START_TIME_MISMATCH`、`RUN_COMPLETION_TIME_MISMATCH`、`RUN_ERROR_COUNT_MISMATCH`、`INVALID_TERMINAL_TRANSITION` |
| R603 | 仅含 v2 数据时 `?measurementVersion=1` 报错 `consistent: False, MISSING_OPERATION` | 返回 `consistent: True, expectedOperationCount: 0, actualOperationCount: 0`；跨天 `23:58 → 00:03` 通过实体闭包保持完整且 PG 使用 `REPEATABLE READ READ ONLY` 快照 |
| R605.3 | `generated` 状态回执 1 小时后 `timedOut: 0` | `created` / `generated` / `download_started` 全部按 `timeoutMs` 自动超时，并通过 `TELEMETRY_RECEIPT_CHECK_ALARM` 调度 |

## 三、正式生产调用链证明

1. **计量准入与隔离（R601）**：
   `POST /api/v1/telemetry/events/batch` → `TrustedMeasurementCatalog.validate_business_event()` → `TelemetryRepository.ingest_events_atomic()`（落库 `measurement_classification` / `measurement_eligible`）→ `_rebuild_operation_projection()` / `_rebuild_run_projection()` / `rebuild_org_projections()`（仅计入 `measurement_eligible == 1`）→ `get_overview_metrics()` / `get_workflow_metrics()` / `get_department_metrics()`。
2. **下载回执解耦（R605）**：
   `BillingWorkflowPage.vue`（仅调用 `applyExportResults()`，零遥测协议代码）→ `result-adapters.ts`（附加业务无关 `externalReceipt`）→ `workflowLifecycleBus` → `observer.ts`（`onTrackDownloadReceipt`）→ `runtime-singleton.ts`（策略校验后发送）→ `background/index.ts`（`DownloadReceiptCoordinator` + `chrome.downloads.onChanged` + `TELEMETRY_RECEIPT_CHECK_ALARM`）。
3. **生产调度与 Alarm（R606）**：
   `background/index.ts` → `createTelemetryAlarmCoordinator()`（`src/telemetry/sync/alarm-coordinator.ts`）→ `TelemetrySyncScheduler.runSync()` → `isWithinSyncWindow()` / `computeStableJitterMinutes()` / `claimPendingBatch()` / `AbortController`。
4. **海牙纯业务结果映射（R607）**：
   `HaguePage.vue` `createDrafts()` → `src/hague/draft-telemetry-mapper.ts` `mapHagueDraftResults()`（零 `src/telemetry/` 与 Chrome API 依赖）→ `applyDraftResults()` → `workflowLifecycleBus` → `observer.ts`。

## 四、验收矩阵（AC601–AC630）

| 编号 | 状态 | 证据摘要 |
| --- | :---: | --- |
| AC601 | PASS | `test_r601_incomplete_and_unclassified_events_do_not_pollute_official_metrics` (SQLite + PG 18.6) |
| AC602 | PASS | 同上 + `observability-fullstack.e2e.mjs`（缺失全部字段 `itemCount=999` 不污染 `hague_draft.verified=5`） |
| AC603 | PASS | `measurement_catalog.py` `legacy_valid` 兼容 v1 目录约束 |
| AC604 | PASS | `test_r601_eligibility_matrix_and_rebuild_isolation`（重建前后均为 2） |
| AC605 | PASS | `test_r602_tampered_run_status_detected_by_reconciliation` |
| AC606 | PASS | `test_r602_run_lifecycle_fault_injection_matrix` |
| AC607 | PASS | `test_r603_measurement_version_filter_empty_and_consistent` |
| AC608 | PASS | `test_r603_cross_day_run_and_scope_filters` |
| AC609 | PASS | PG `REPEATABLE READ READ ONLY` + `received_at <= watermark` |
| AC610 | PASS | `patmail-observability-web/src/App.vue` 首页、工作流表与部门表全部按 `volumeByUnit` 分组展示 |
| AC611 | PASS | `DataFreshnessPanel.vue` + `ReconciliationSummary.vue` 展示未分类/契约不完整/不一致诊断 |
| AC612 | PASS | `BillingWorkflowPage.vue` 彻底移除 `patmail-telemetry` / `track-download-receipt`（AST 门禁通过） |
| AC613 | PASS | `applyExportResults()` + `observer.ts` 通用 `externalReceipt` 管线 |
| AC614 | PASS | `phase10-3r2-receipt-lifecycle.test.ts` 验证 `generated`/`created`/`download_started` 超时 |
| AC615 | PASS | `phase10-3r1-download-receipts.test.ts` + `phase10-3r2-receipt-lifecycle.test.ts` |
| AC616 | PASS | `phase10-3r1-offline-and-policy.test.ts` 直接调用生产 `isWithinSyncWindow` / `TelemetrySyncScheduler` |
| AC617 | PASS | `observability-business-ui.e2e.mjs` / `TelemetryOutboxStore` 离线跨重启持久化 |
| AC618 | PASS | `phase10-3r1-offline-and-policy.test.ts`（14:30 错过窗口自动补偿） |
| AC619 | PASS | `phase10-3r1-offline-and-policy.test.ts`（生产 `AbortController` 真实中止并释放租约） |
| AC620 | PASS | `observability-business-ui.e2e.mjs` `E2E-06` 双标签页不刷新实时策略禁用与恢复 |
| AC621 | NOT_RUN | 真实 UI 回归 `observability-monthly-hague-ui.e2e.mjs` 精确验证 `verified=3, unknown=2, failed=0`（不合并 `unknown+failed`），纯映射器 `phase10-3r2-hague-mapper.test.ts` 验证 10 案 `5/3/2`；因 `HaguePage.vue` 在存在历史已保存草稿时点击“批量填写并存草稿”会弹出重新创建确认框（仅在恢复流程/预检跳过时自动跳过），完整 10 案 `5/3/2` 真实 UI 夹具留待后续补充 |
| AC622 | PASS | `observability-monthly-hague-ui.e2e.mjs` 使用独立预声明常量 `EXPECTED_MONTHLY_TASKS = 41`, `EXPECTED_MONTHLY_FILES = 2` |
| AC623 | PASS | `phase10-3-billing-receipts.test.ts`（6/6）+ `observability-business-ui.e2e.mjs`（实测 2 次导出 → `billing_workbook=2`） |
| AC624 | PASS | `phase10-3r1-production-adapters.test.ts` + `phase10-3r2-hague-mapper.test.ts` |
| AC625 | PASS | 22 号虚拟工作流自动发现、策略禁用与 `externalReceipt` 复用 |
| AC626 | PASS | `generate-observability-coverage.mjs` 独立 `L0`–`L6` 分层 |
| AC627 | PASS | `scripts/ci/merge-observability-evidence.mjs` (`schemaVersion: 3`) + `observability-ci.yml` `observability-gate` 跨 Job 合并上传 `observability-merged-evidence` |
| AC628 | PASS | `phase10-3r2-evidence-gate.test.ts`（反向拒绝错 SHA、错 runId、通配符、空结果、冲突、伪造层级） |
| AC629 | PASS | Server 40/40 SQLite + 21/21 PG 18.6 + Web 2/2 & build + Extension `lint` / `architecture:check` (12/12) / telemetry vitest (32/32, 129 tests) / `build:ci` / `build:chrome108` |
| AC630 | IN_PROGRESS | 待推送本次提交后核对远端 GitHub Actions 最终状态 |

## 五、已知限制与试点准入决策

- **准入评级**：**`INTERNAL_PILOT`**（具备 1–3 台内部授权设备试点条件，**不**作为全公司直接推广或个人绩效考核依据）。
- **未执行 / 待观察项**：
  1. 海牙完整 10 案 `5/3/2` 真实 UI 夹具尚未单独运行（当前真实 UI 运行精确 `3v/2u/0f` 回归，映射器单测覆盖完整 10 案 `5/3/2`）。
  2. Docker Compose 冒烟验证因本机无 Docker，由远端 GitHub Actions `observability-docker-smoke` 执行。
  3. 公网 HTTPS 域名 `https://inanshan.sjhcip.com:8443` 正式 TLS 证书需在 VPS `43.138.138.200` 侧配置，目前依赖内置 HTTP 兜底 `http://43.138.138.200:8099`。

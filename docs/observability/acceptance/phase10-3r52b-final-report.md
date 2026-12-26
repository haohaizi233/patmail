# PatMail Phase 10.3-R5.2B 验收报告

> 范围：B1（IndexedDB 10k/50k 批量写入优化与消除 CI 超时）、B4（第 22 个合成工作流真实 Chromium 端到端验证）、B5（100 终端午休窗口并发压测），以及 **生产服务器 `mac@192.168.7.197` 部署验证**。
> B2（360 转文真实浏览器页面业务 E2E）与 B3（海牙 5/3/2 真实浏览器页面业务 E2E）当前保持诚实的 `server-integration` 证据层标记（[observability-scenario-contracts.json](../../../patmail-extension/scripts/ci/observability-scenario-contracts.json)），避免伪造证据层。

## 1. B1 — IndexedDB 万级/五万级性能优化

- 改动文件：[indexed-db.ts](../../../patmail-extension/src/telemetry/persistence/indexed-db.ts)、[phase10-3-idb-backlog-bench.test.ts](../../../patmail-extension/tests/unit/telemetry/phase10-3-idb-backlog-bench.test.ts)
- 核心优化：
  1. 新增 `TelemetryOutboxStore.appendEventsBatch(inputs)`：单事务分配连续单调序号、批量写入 `STORE_EVENTS`、按 `runId` 聚合更新 `STORE_RUN_STATE`、超限事件隔离写入死信队列。
  2. 优化 `recoverExpiredLeases()`：改用 `by_status_sequence` 复合索引范围游标 `['in_flight', -Infinity]..['in_flight', Infinity]`，消除全量 `getAll('in_flight')` 分配。
- 实测对比（`fake-indexeddb`）：
  - **1,000 条**（单条 `appendEvent`）：`writeMs=168ms`、`listMs=2ms`、`claimMs=320ms`
  - **10,000 条**（`appendEventsBatch` 分块 500）：`writeMs` 从 **`26,175ms` 降至 `282ms`（约 93× 加速）**、`listMs=3ms`、`claimMs=4,480ms`（总耗时 `4.77s`，彻底消除 CI 90s 超时抖动）
  - **50,000 条**（`appendEventsBatch` 分块 500）：`writeMs=1,651ms`、`listMs=4ms`、`claimMs=30,009ms`

## 2. B4 — 第 22 个合成工作流真实 Chromium 浏览器 E2E

- 新增脚本：[observability-synthetic-22nd-workflow.e2e.mjs](../../../patmail-extension/tests/e2e/observability-synthetic-22nd-workflow.e2e.mjs)
- 已接入 `.github/workflows/observability-ci.yml` 的 `chromium-observability-e2e`（置于全部 21 工作流 E2E 之后执行，避免影响常规目录状态）。
- 本地实测（真实 Playwright Chromium + 未打包 MV3 扩展 + FastAPI + PostgreSQL 18.6）：
  `[R5.2B B4] E2E-SYNTHETIC-22ND-WORKFLOW PASSED (backend=postgresql, workflowCount=22, verified=3)`
- 生产 `patmail-telemetry-server/app/catalog/measurement-catalog.json` 保持纯净，未混入测试工作流。

## 3. B5 — 100 终端午休窗口并发压测

- 改动文件：[test_phase10_3r5_lunch_window_load.py](../../../patmail-telemetry-server/tests/test_phase10_3r5_lunch_window_load.py)
- 扩展参数 `[10, 50, 100]`，增加 `overview.totalRuns` 与 `reconciliation.consistent == True` 严格断言（`max_workers=16`）。
- 本地 PostgreSQL 18.6 实测：
  - `10` 终端 / `50` 事件：`1,012.3ms`，`consistent=True`
  - `50` 终端 / `250` 事件：`4,763.6ms`，`consistent=True`
  - `100` 终端 / `500` 事件：`9,719.3ms`，`consistent=True`

## 4. B2 / B3 状态说明（诚实声明）

- `E2E-QIHU360-TRANSFER-UI`（360 转文）：当前为真实 `pdfjs-dist` 解析合成 PDF + FastAPI/PG 服务端集成验证（`layer: server-integration`）。
- `E2E-HAGUE-DRAFT-5-3-2-UI`（海牙 5/3/2）：当前为真实 FastAPI/PG 对账集成验证（`layer: server-integration`）；`observability-monthly-hague-ui.e2e.mjs` 已在真实 Chromium UI 验证 5 案（3 成功 / 2 失败）。

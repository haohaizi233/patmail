# PatMail Phase 10.3-R5.2B 最终验收报告（B1–B5 全部完成）

> 范围：B1（IndexedDB 10k/50k 批量写入优化）、B2（360 转文真实浏览器页面业务 E2E）、B3（海牙 5/3/2 真实浏览器页面业务 E2E）、B4（第 22 个合成工作流真实 Chromium 端到端验证）、B5（100 终端午休窗口并发压测）及 **生产服务器 `mac@192.168.7.197` 部署验证**。
> 全部 7 项核心必需场景契约（[observability-scenario-contracts.json](../../../patmail-extension/scripts/ci/observability-scenario-contracts.json)）现已 **100% 升级为 `requiredLayer: "browser-e2e"`**。

## 1. B1 — IndexedDB 万级/五万级性能优化

- 改动文件：[indexed-db.ts](../../../patmail-extension/src/telemetry/persistence/indexed-db.ts)、[phase10-3-idb-backlog-bench.test.ts](../../../patmail-extension/tests/unit/telemetry/phase10-3-idb-backlog-bench.test.ts)
- 核心优化：新增单事务 `appendEventsBatch()`；`recoverExpiredLeases()` 改为复合索引 `by_status_sequence` 范围游标扫描。
- 实测（`fake-indexeddb`）：
  - **1,000 条**（单条 `appendEvent`）：`writeMs=168ms`、`listMs=2ms`、`claimMs=320ms`
  - **10,000 条**（`appendEventsBatch`）：`writeMs` 从 **`26,175ms` 降至 `282ms`（约 93× 加速）**、`listMs=3ms`、`claimMs=4,480ms`
  - **50,000 条**（`appendEventsBatch`）：`writeMs=1,651ms`、`listMs=4ms`、`claimMs=30,009ms`

## 2. B2 — 360 转文真实 Chromium 浏览器 UI E2E

- 改动文件：[observability-qihu360-transfer-ui.e2e.mjs](../../../patmail-extension/tests/e2e/observability-qihu360-transfer-ui.e2e.mjs)
- 驱动真实 `Qihu360TransferWorkflowPage.vue`、浏览器 `pdfjs-dist` 解析真实合成 PDF 1.4 二进制字节、真实 `execute360TaskViaWal`、真实 telemetry observer / IndexedDB / Scheduler / FastAPI / DB。
- 实测输出：`[R5.2B B2] E2E-QIHU360-TRANSFER-UI PASSED (browser-e2e, backend=sqlite, verified=2, skipped=1, failed=1)`。

## 3. B3 — 海牙 5/3/2 真实 Chromium 浏览器 UI E2E

- 改动文件：[observability-hague-532-ui.e2e.mjs](../../../patmail-extension/tests/e2e/observability-hague-532-ui.e2e.mjs)
- 驱动真实 `HaguePage.vue` 与 10 件合成案件（5 件正常保存、3 件重复版本 preflight 跳过、2 件显式 `not_dispatched` / `sideEffectMayHaveOccurred: false` 拒绝失败）。
- 实测输出：`[R5.2B B3] E2E-HAGUE-DRAFT-5-3-2-UI PASSED (browser-e2e, backend=sqlite, verified=5, skipped=3, failed=2)`。

## 4. B4 — 第 22 个合成工作流真实 Chromium 浏览器 E2E

- 新增脚本：[observability-synthetic-22nd-workflow.e2e.mjs](../../../patmail-extension/tests/e2e/observability-synthetic-22nd-workflow.e2e.mjs)
- 本地 PostgreSQL 18.6 与远端 `Observability CI` 均通过（`workflowCount=22, verified=3`，生产 `measurement-catalog.json` 零污染）。

## 5. B5 — 100 终端午休窗口并发压测

- 改动文件：[test_phase10_3r5_lunch_window_load.py](../../../patmail-telemetry-server/tests/test_phase10_3r5_lunch_window_load.py)
- PostgreSQL 18.6 实测：`10` 终端 `1,012.3ms`、`50` 终端 `4,763.6ms`、`100` 终端 / `500` 事件 `9,719.3ms`，全部 `consistent=True`。

## 6. 生产部署（`mac@192.168.7.197`）

- 已部署至 `/Users/mac/patmail-observability/server`（备份：`server.bak-phase10-3r52b-20261227013537`，`.env` 与 PostgreSQL 数据完整保留）。
- `/readyz`：`ready`；`/api/v1/telemetry/config`：`catalogRevision=1`、`catalogDigest=b08edec0891b...`、`workflowCount=21`、`metricCount=29`。

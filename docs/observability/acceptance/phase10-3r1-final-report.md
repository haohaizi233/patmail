# PatMail Phase 10.3-R1 最终验收报告

> 范围：数据可信度专项治理、业务回执闭环、分层覆盖与性能基线、管理看板拆分与 CI 强化。
> 基线 SHA：`c3b19ec790b24551e59d35842eb7620c2b1ea949`

## 1. 环境信息

| 项目 | 版本/配置 |
| --- | --- |
| 操作系统 | Windows (PowerShell 5.1) |
| Node.js | v26.13.0 |
| pnpm | 12.16.1 |
| Python | 3.13.17 |
| PostgreSQL（本地验收） | PostgreSQL 18.6 (`127.0.0.1:5432`) |
| 浏览器 | Chromium（Playwright 托管） |
| 隔离原则 | 全部测试使用临时 SQLite / 独立 PostgreSQL Schema，未触碰生产服务器与员工终端 |

## 2. 已复现并修复的 P0/P1 问题

| 编号 | 问题摘要 | 修复位置 | 回归验证 |
| --- | --- | --- | --- |
| P0-501 | 同一 `operationId` 重复 `verified` 导致 `overview.verifiedItems` 双计 | `app/domain/reconciliation.py`, `app/repositories/telemetry_repo.py` | `test_phase10_3r1_p0_regressions.py`, `test_s501_outcome_progression_and_cross_scope_consistency` |
| P0-502 | 删除 `business_operation_states` 后对账仍返回 `consistent=True` | `app/domain/reconciliation.py` (`reconcile_raw_vs_projections`), `app/repositories/telemetry_repo.py` | `test_r502_fault_injection_and_rebuild_recovery`（篡改/幽灵记录/缺行/指定终端均检出，重建两次幂等一致） |
| P0-503 | 服务端接收未注册业务单位、不支持版本、负数/小数计数值 | `app/domain/measurement_catalog.py`, `app/catalog/measurement-catalog.json`, `app/main.py` | `test_p0_503_catalog_validation_trust_boundary_and_rollback`（摘要校验/RBAC `policy:write`/回滚/拒绝混批无效事件） |
| P0-504 | 同一 `operationId` 上报多指标互相覆盖 | `migrations/005_phase10_3r1_measurement_identity.sql`, `app/core/database.py` (5 列主键) | `test_phase10_3r1_p0_regressions.py`, `test_phase10_3r1_reconciliation_and_migrations.py` |
| P1-505 | `DownloadReceiptCoordinator` 未接入生产链路且 `pending` 折叠为 `unknown` | `src/background/index.ts`, `src/app/pages/BillingWorkflowPage.vue`, `src/telemetry/lifecycle/observer.ts`, `src/telemetry/contracts/events.ts`, `app/security/auth.py` | `tests/unit/telemetry/phase10-3r1-download-receipts.test.ts` (6/6 passed) |
| P1-506 | 覆盖报告缺少独立分层证据与严格 SHA 匹配 | `scripts/ci/generate-observability-coverage.mjs` (`L0_registered`–`L6_endToEndVerified`) | `tests/integration/phase10-3r1-production-adapters.test.ts` (2/2 passed) |
| P1-508 | 午休窗口边界、时钟回拨、多上下文策略同步与撤权竞态测试 | `tests/unit/telemetry/phase10-3r1-offline-and-policy.test.ts` | 4/4 passed |
| P1-509 | PG 18.6 历史数据规模下 HTTP 批处理延迟与索引命中验证、10k IDB 游标基准 | `patmail-telemetry-server/scripts/benchmark_phase10_3r1.py`, `tests/unit/telemetry/phase10-3-idb-backlog-bench.test.ts` | 见第 3 节实测数据 |
| P1-510 | 管理看板 `App.vue` 过胖且缺少对账诊断明细展示 | `src/components/DataFreshnessPanel.vue`, `BusinessVolumeGrid.vue`, `ReconciliationSummary.vue`, `App.vue` | `patmail-observability-web` 2/2 passed + `vue-tsc && vite build` passed |

## 3. 实测性能基准数据

### 3.1 PostgreSQL 18.6 真实 HTTP 批处理 + `EXPLAIN ANALYZE`

脚本：`patmail-telemetry-server/scripts/benchmark_phase10_3r1.py`（每档 5 批 × 100 事件）：

| 历史数据规模 | P50 (ms) | P95 (ms) | P99 (ms) | Mean (ms) | `EXPLAIN ANALYZE` (ms) | 命中 `idx_events_org_inst_wf_op_metric` |
| --- | ---: | ---: | ---: | ---: | ---: | :---: |
| 1,000 事件 | 176.93 | 287.23 | 290.59 | 215.02 | 0.025 | True |
| 10,000 事件 | 167.21 | 289.09 | 291.23 | 208.95 | 0.027 | True |
| 50,000 事件 | 140.70 | 148.95 | 149.61 | 142.94 | 0.032 | True |

数据量增长 50 倍时，单操作多指标投影索引查询耗时保持在 `0.025ms` → `0.032ms`，未发生全工作流扫描退化。

### 3.2 IndexedDB 10,000 事件游标积压基准

测试：`patmail-extension/tests/unit/telemetry/phase10-3-idb-backlog-bench.test.ts`（`fake-indexeddb`）：

- 1,000 事件：431 ms
- 10,000 事件：`writeMs=15661`, `listMs=3`, `claimMs=5031`（总耗时 20,696 ms，通过有界游标分页与认领）

## 4. 验证结果汇总

- **patmail-telemetry-server**：
  - `ruff check app tests`：`All checks passed!`
  - `ruff format --check app tests`：`29 files already formatted`
  - `mypy app`：`Success: no issues found in 17 source files`
  - SQLite `pytest -q`：**33 passed in 9.45s**
  - PostgreSQL 18.6 `pytest -q`（dual-backend / policy / outcome / reconciliation / R1 regressions）：**14 passed in 40.89s**
- **patmail-observability-web**：
  - `pnpm test`：**2 passed / 0 failed**
  - `pnpm build`（`vue-tsc --noEmit && vite build`）：**passed (1.21s)**
- **patmail-extension**：
  - `phase10-3r1-download-receipts.test.ts`：**6/6 passed**
  - `phase10-3r1-offline-and-policy.test.ts`：**4/4 passed**
  - `phase10-3r1-production-adapters.test.ts`：**2/2 passed**
  - `phase10-3-idb-backlog-bench.test.ts`：**2/2 passed**（含 10k 基准）

## 5. 灰度准入结论与残留风险

- **当前评级**：`INTERNAL_PILOT`（具备内部 1–3 台设备试点准入条件）
- **残留风险 / 未本地执行项**：
  1. Docker Compose 冒烟验证因本机未安装 Docker，交由远端 GitHub Actions `observability-docker-smoke` 任务执行。
  2. Windows Native Messaging 宿主实机联调未在本轮自动化回归中覆盖。
  3. 全 21 个工作流中，Billing / Monthly Report / Hague 已具备真实 Chromium UI 端到端闭环；其余工作流当前已达到 `L0_registered` + `L1_staticWired` + `L3_adapterVerified` 分层验证，未冒充全部 `L6_endToEndVerified`。

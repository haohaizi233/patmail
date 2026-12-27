# PatMail Phase 10.3-R5.2F Final Acceptance Report

## 1. 基线、提交链与运行环境

- **起始验收基线 SHA**: `d415696ccfc4090a5eaf2c6ceae7a7352e51ba06`
- **被测代码 SHA（全部 5 条远端 CI 通过版本）**: `9a11d691a67624dba86dea67a4ba8a1fee37d61e`
- **文档提交**: 本报告单独提交于 `docs/observability/acceptance/phase10-3r52f-final-report.md`，不借用其他 SHA 的 CI 结果。
- **分支 / 脱敏远端**: `main`（`https://github.com/haohaizi233/patmail.git`）
- **本机工具版本**: Windows / PowerShell 5.1、`Python 3.13.17`、`Node v26.13.0`、`pnpm 12.16.1`、`SQLite 3.50.4`、Playwright Chromium `159.0.8154.6`（`zoneinfo` + `Asia/Shanghai` 可用；本机未安装 Docker / 本地 PG16）
- **远端 CI 环境**: GitHub Actions Ubuntu、`Python 3.12`、`Node 22`、`PostgreSQL 16`（`postgres:16-alpine`）、`Xvfb` + Chromium

### 提交链（`d415696c..9a11d691`）

| 提交 | 批次 / 说明 |
|---|---|
| `6f3be672` | **F1**: 统一 `ReportTimeRange` 契约（`Asia/Shanghai`）、`012` 投影微秒时间列、事务化有限范围重建与按桶重算、CLI 预初始化参数校验、Observability Web 时区快捷日期 |
| `689396c5` | **F2**: 全链路复合 `(organizationId, installationId, workflowId, runId)` `targetRuns` / `observedTargetRuns` 采集、对账、契约与合并门禁 |
| `48adc1be` | **F3**: AC1172 PG16 `EXPLAIN`、AC1200 子进程 `uvicorn` SQL 归属、AC1178 Chromium IDB 死信/故障注入、AC1203 真实 `TelemetryClient.emit()` 五档 E2E 及两处 SDK 溢出计数真实缺陷修复 |
| `0f5a5b39` | CI 收口：`ruff format` 与 F2 单测改用 stdlib `sqlite3` |
| `dccd2b04` | CI 收口：修复 `observability-annuity-360-ui.e2e.mjs` 重复声明及 F2 测试 ESLint 类型标注 |
| `9a11d691` | **最终被测代码提交**: `collect-independent-server-evidence.py` 彻底去除 `TelemetryRepository` / `pydantic` 依赖（同事务纯 SQL + `reconcile_raw_vs_projections`）；`observability-f3-sdk-e2e-bench.e2e.mjs` 等待 `inFlightLeft === 0` 并持续排空 uvicorn `stdout`/`stderr` 管道；移除 CI 临时 `pydantic tzdata` 安装步骤 |

---

## 2. F1 / F2 修前修后对照矩阵

| 场景 | 预期结果 | 修复前（`d415696c`） | 修复后（`9a11d691`） | 证据 |
|---|---|---|---|---|
| `from=2026-12-26T08:00:00Z` vs `from=2026-12-26T16:00:00+08:00`（样本 A=`06:00Z`, B=`09:00Z`） | 两者均仅命中 B（`verifiedItems=1`, `verifiedCount=1`） | `16:00+08:00` 命中 `0` 条且仍返回 `consistent=true` | 两者均转 UTC 微秒，仅命中 B，HTTP/CLI 严格一致 | `tests/test_phase10_3r52f_f1_time_and_rebuild.py`（SQLite + PG16） |
| `from=2026-12-26&to=2026-12-26`（业务时区 `Asia/Shanghai`） | 按自然日半开区间 `[当地 00:00, 次日 00:00)` 对齐，reconcile / preview / rebuild 选中同一组运行与操作 | reconcile 计 `2`，`rebuild-projections --dry-run` 选 `0` | 统一经 `ReportTimeRange` 过滤，`overview`、`reconcile`、`rebuild --dry-run`、`--verify-only` 与实库重建完全一致 | `test_phase10_3r52f_f1_time_and_rebuild.py` + `r52f-time-scope.json` |
| 显式空串 `--date-from ""` / `--date-to ""` / 纯空格 | 拒绝执行（HTTP `400` / CLI 退出码 `2`），零业务写入且不提前执行迁移 | CLI 将空串折叠为 `None`，退出 `0` 并扩大到两个运行 | `app/cli.py` 保留原始值并在 `_init_repo()` 前校验，退出码 `2`，零写入 | `test_phase10_3r52f_f1_time_and_rebuild.py` |
| 跨终端同名 `runId`（`inst-one/run-shared` verified=1、`inst-two/run-shared` verified=3） | 精确隔离 `(org, inst, wf, run)`，不混算；未指定安装端时 `single-run` 拒绝歧义 | 仅按 `(org, wf, run)` 汇总，混算或误绑定 | 精确复合键分块查询，歧义直接拒绝；`inst-one` 得 `1`，`inst-two` 得 `3` | `phase10-3r52f-f2-independent-scope.test.ts` + `r52f-independent-scope.json` |
| 交叉组合 `(i1,r2)/(i2,r1)` 与超额/重复观察 | 合并器拒绝交叉对、多余安装端、`observedRunIds` 错配、`scopeMode` 错误及重复冲突观察 | 缺少复合身份对校验，仅对比集合摘要或 `runId` 列表 | 全部反例均拒绝，并覆盖 `201` 目标不触发 `LIMIT 200` 截断 | `phase10-3r52f-f2-independent-scope.test.ts`（10/10 cases PASS） |

### 关键改动文件与主要函数

- **服务端（F1）**:
  - `patmail-telemetry-server/pyproject.toml`：新增 `tzdata>=2024.1`
  - `patmail-telemetry-server/app/core/config.py`：`Settings.report_timezone`（默认 `Asia/Shanghai`，启动期 `ZoneInfo` 强校验）
  - `patmail-telemetry-server/app/domain/timestamps.py`：`ReportTimeRange`、`ReportTimeRangeError`、`parse_report_time_range()`、`epoch_us_to_business_date()`、`business_date_bounds_us()`（不影响历史恢复严格 RFC3339 契约）
  - `patmail-telemetry-server/migrations/012_phase10_3r52f_projection_timestamps.sql` + `app/core/database.py::ensure_phase10_3r52f_schema()`：为 `workflow_runs_v2` / `business_operation_states` 增量补齐微秒时间列与索引
  - `patmail-telemetry-server/app/repositories/telemetry_repo.py`：`_select_rebuild_scope_in_tx()`、`_recompute_daily_buckets_in_tx()`、`rebuild_org_projections()`、`_rebuild_run_projection()`（修复 `ON CONFLICT` 漏更新 `department_id` / `workflow_id` / `category_id` 的真实缺陷）
  - `patmail-telemetry-server/app/main.py`：映射 `ReportTimeRangeError` → HTTP `400`，对外返回 `reportTimezone`
  - `patmail-telemetry-server/app/cli.py`：在 `_init_repo()` 前执行参数语法校验并原样透传日期参数
- **Web 管理端（F1）**:
  - `patmail-observability-web/src/utils/report-date.ts`、`src/services/api.ts`、`src/App.vue`、`tests/report-date.test.mjs`（5/5 PASS）
- **独立证据（F2）**:
  - `patmail-extension/scripts/ci/collect-independent-server-evidence.py`：复合键分块查询 + 同快照纯 SQL `org_rec`（零 `pydantic` 依赖）
  - `patmail-extension/scripts/ci/merge-observability-evidence.mjs`（及 `.d.mts`）、`observability-scenario-contracts.json`（`allowedScopeModes`）
  - `patmail-extension/tests/e2e/support/independent-evidence.mjs` 及 7 个浏览器 E2E 脚本（9 个契约场景）
- **SDK 真实缺陷修复（F3 附带发现）**:
  - `patmail-extension/src/telemetry/core/sdk.ts` + `contracts/events.ts`：
    1. `getHealth()` 修复 `this.droppedDebugCount + storageHealth.droppedDebugCount` 双重计数问题（改为 `Math.max`），并暴露 `droppedCriticalCount`。
    2. `emit()` 队列溢出时不再跨异步 `updateStorageHealth` 持有 `this.internalErrorGuard = true`（此前会静默丢弃后续关键事件且不计 `droppedCriticalCount`），改为独立 `this.healthPersistInFlight` 保护。
- **兼容性影响**: 向后兼容现有 21 个正式工作流、旧版 SQLite/PG 库（`012` 增量幂等迁移）、历史恢复严格 RFC3339 审批语义及 Chrome 108 构建（`pnpm --dir patmail-extension build:chrome108` 已通过）。

---

## 3. F1 指标时间字段与接口清单

| 指标 / 投影 | 时间字段 | 适用过滤 | 去重键 |
|---|---|---|---|
| 原始事件（`telemetry_events`） | `occurred_at_us`（`BIGINT`, UTC μs） | `ReportTimeRange`（`>= start_us` 且 `< end_excl_us` 或 `<= end_us`） | `(organization_id, event_id)` |
| 工作流运行（`workflow_runs_v2`） | `started_at_us`（UTC μs） | `ReportTimeRange` | `(organization_id, installation_id, run_id)` |
| 业务操作状态（`business_operation_states`） | `last_occurred_at_us`（UTC μs） | `ReportTimeRange` | `(organization_id, installation_id, workflow_id, operation_id, metric_id)` |
| 日汇总桶（`workflow_daily_metrics`） | `metric_date`（`report_timezone` 自然日） | 受影响 `(metric_date, department_id, workflow_id)` 事务内按 `business_date_bounds_us()` 重算 | `(organization_id, metric_date, department_id, workflow_id)` |

- **消费日期筛选的接口/命令**: `GET /api/v1/metrics/overview`、`GET /api/v1/reconciliation`、`POST /api/v1/projections/rebuild`（如支持筛选）、CLI `reconcile`、CLI `rebuild-projections`（`--dry-run` / `--verify-only` / 真实重建）。
- **不消费报表自然日筛选的接口**: 历史恢复 `preview` / `apply` / `revoke`（维持严格精确 RFC3339 时间戳语义）、目录热加载/回滚接口、策略中心接口与终端注册/心跳接口。

---

## 4. 四项存量实证（AC1172 / AC1178 / AC1200 / AC1203）

### AC1172 · 真实 PostgreSQL 16 查询计划
- **实现**: `app/domain/historical_resolution_service.py::build_preview_candidate_query()` + `tests/test_phase10_3r52f_pg16_explain.py`（`@pytest.mark.postgres_only`）。
- **验证位置**: 仅在 **GitHub Actions Ubuntu PG16**（`telemetry-server-postgres` 任务，Run `52058125684`）真实执行；本机无 PG16，未本地运行。
- **验证内容**: 隔离库构造多组织/多目录状态/混合日期分布数据，执行 `ANALYZE` 后采集 `preview` 窄窗口与宽窗口及 F1 报表时间查询的 `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`。
- **工件与结果**: `artifacts/observability/r52f-pg16-explain.json`（CI artifact `observability-postgres-evidence`，`observability-gate` 校验 `gitSha == 9a11d691` 且 `passed === true`）。

### AC1178 · 真实 Chromium IDB 死信与事务不确定性
- **实现**: `patmail-extension/tests/e2e/observability-f3-chromium-idb-faults.e2e.mjs`（隔离解包扩展 + 正式 IDB schema / SDK / sanitizer，零 mock；正式 `dist` 确认不含 harness）。
- **本地 Windows（Chromium `159.0.8154.6` / SQLite）实测结果**（`artifacts/observability/r52f-chromium-idb.json`）:
  - 清洗后真实超限大小: `oversizedSanitizedByteSize = 14490`（`> 8192`）
  - `normal`: `pendingCount=5`, `deadLetterCount=1`
  - `preCommitAbort`: `abortHits=1`, `pendingCount=5`, `deadLetterCount=1`
  - `lostCompleteSignal`: `lostCompleteHits=1`, `pendingCount=5`, `deadLetterCount=1`
  - `semanticConflict`: 拒绝 `["businessUnit", "metricId", "occurredAt"]` 三组冲突，保留 `annuity_verified`，`totalPending=1`
- **远端 CI（Ubuntu Chromium / PG16）结果**: Run `52058125684` job `R5.2F Chromium IDB Faults (AC1178)` **PASS（2m 52s）**，工件 `r52f-chromium-idb-evidence` 校验 `gitSha == 9a11d691` 且 `passed === true`。

### AC1200 · 真实 `uvicorn` 子进程 SQL 归属
- **实现**: `patmail-telemetry-server/tests/child_uvicorn_runner.py`、`tests/child_sql_attribution.py`、`tests/conftest.py::record_child_sql_attribution()`、`tests/test_phase10_3r52f_child_sql_attribution.py`。
- **验证内容**: 独立子进程 `uvicorn` 接收真实 TCP 请求完成写入，将启动/健康检查/父进程读库/业务请求 SQL 分离记录并按 `(nodeid, round, pid)` 归属；集成既有 `10×100` 真实 TCP 掉 ACK 重试场景与 6 组负向隔离对照。
- **验证位置**: GitHub Actions Ubuntu PG16（`telemetry-server-postgres` 任务，Run `52058125684`）**PASS（3m 27s）**，工件 `r52f-child-sql.json`（在 `observability-postgres-evidence` 内，由 `observability-gate` 校验 `gitSha == 9a11d691` 且 `passed === true`）。

### AC1203 · 真实 Chromium `TelemetryClient.emit()` 五档端到端基准
- **范围说明**: 原 `observability-e08-full-sdk-drain-bench.e2e.mjs` 已明确标注为 `preseeded-outbox-queue-drain`（存量队列排空基准）；AC1203 由新建 `observability-f3-sdk-e2e-bench.e2e.mjs`（正式 `TelemetryClient.emit()` → 有界队列 → `TelemetryOutboxStore` → 浏览器重启 SW 回收 → 真实 `chrome.alarms` `patmail.telemetry.sync` → FastAPI HTTP ACK → 独立 SQL 排序 ID 摘要相等）独立验证。
- **本地 Windows（Chromium `159.0.8154.6` / SQLite）实测结果**:

| 档位 | `generated` | `persisted` | `acknowledged` | `sql.count` | `droppedDebug` | `droppedCritical` | `inFlight` | 关键耗时 / 说明 | 结果 |
|---|---:|---:|---:|---:|---:|---:|---:|---|---|
| `1000` | `1000` | `1000` | `1000` | `1000` | `0` | `0` | `0` | `emitMs=131`, `recoveryMs=966`, `transportMs=1208`, `sqlConvergeMs=89`, `alarmTicks=1`, `setDiffCount=0` | PASS |
| `overload` | `1100`（400 debug + 700 critical） | `501` | — | — | `399` | `200` | `0` | `dataGapDetected=true`, `dataGapReason=queue_overflow`, `unattributedDiff=0` | PASS |
| `recovery` | `250` | `250` | `250` | `250` | `0` | `0` | `0` | `droppedFirstBatch=true`, `batchRequestCount=2`, `reconciliationConsistent=true` | PASS |

- **远端 CI（GitHub Actions Ubuntu Chromium / PostgreSQL 16，Run `52058125684`）全部 5 档结果**:
  - `R5.2F SDK E2E (1000)`：job `160964602503` **PASS**（artifact `r52f-sdk-1000`）
  - `R5.2F SDK E2E (10000)`：job `160964602843` **PASS**（artifact `r52f-sdk-10000`）
  - `R5.2F SDK E2E (50000)`：job `160964602763` **PASS**（artifact `r52f-sdk-50000`）
  - `R5.2F SDK E2E (overload)`：job `160964602729` **PASS**（artifact `r52f-sdk-overload`）
  - `R5.2F SDK E2E (recovery)`：job `160964602807` **PASS**（artifact `r52f-sdk-recovery`）
  - 所有 5 份工件均由 `observability-gate`（job `160967347442`）校验 `gitSha == 9a11d691` 且 `passed === true`。

---

## 5. 原 AC1101–AC1208 完整验收矩阵（108 项，保留原编号与原语义）

### AC1101–AC1160（60 项）

| AC | 主题（保留原语义） | 状态 | 说明 |
|---|---|---|---|
| AC1101 | 时间戳统一为 UTC 规范化处理 | PASS | `app/domain/timestamps.py` + `test_phase10_3r52f_f1_time_and_rebuild.py` |
| AC1102 | 无时区偏移的 naive 时间戳拒绝 | PASS | `test_phase10_3r52f_f1_time_and_rebuild.py` |
| AC1103 | 非法日历/畸形时间字符串隔离 | 沿用上轮，未独立复验 | R5.2E `test_e02_batch_ingest_rejects_invalid_timestamp_and_accepts_valid` |
| AC1104 | `from > to` 反向区间返回 400 | PASS | `test_phase10_3r52f_f1_time_and_rebuild.py` |
| AC1105 | 空字符串边界与省略参数语义区分 | PASS | `test_phase10_3r52f_f1_time_and_rebuild.py`（HTTP 400 / CLI 退出 2） |
| AC1106 | 极端合法时间（0001..9999）不崩溃 | 沿用上轮，未独立复验 | R5.2E `test_cr_p1_3` |
| AC1107 | 队头异常积压不阻塞队尾合法事件 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1108 | 单次扫描上限 20,000 保护主循环 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1109 | 跨扫描段持久化 `outbox_scan_cursor` | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1110 | 游标达到队尾后自动回绕清零 | 沿用上轮，未独立复验 | R5.2D `phase10-3r52d-scheduler-fair-scan.test.ts` |
| AC1111 | 异常记录本地保留不静默丢弃 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1112 | 多批公平调度不产生饥饿 | 沿用上轮，未独立复验 | R5.2D `phase10-3r52d-scheduler-fair-scan.test.ts` |
| AC1113 | 目录指针与历史一致才允许服务配置 | 沿用上轮，未独立复验 | `inspect_authority_on_cursor()` |
| AC1114 | 指针倒退时拒绝历史恢复 apply | 沿用上轮，未独立复验 | `test_cr_p0_1` |
| AC1115 | 指针超前时拒绝目录相关接口 | 沿用上轮，未独立复验 | `test_cr_p0_2a` |
| AC1116 | 历史缺失时不自动 reseed | 沿用上轮，未独立复验 | `test_cr_p0_2b` |
| AC1117 | 指针与历史同删但保留版本时不 reseed | 沿用上轮，未独立复验 | `test_e01_deleted_pointer_and_history_with_versions_does_not_reseed` |
| AC1118 | 实例缓存滞后时自动收敛至 DB 权威 | 沿用上轮，未独立复验 | `test_e01_health_auto_converges_on_legit_refresh` |
| AC1119 | 历史恢复 `preview` 严格只读 | 沿用上轮，未独立复验 | `historical_resolution_service.py` |
| AC1120 | `apply` 绑定固定 `candidateEventIds` | 沿用上轮，未独立复验 | `historical_resolution_service.py` |
| AC1121 | 过期预览拒绝执行 `apply` | 沿用上轮，未独立复验 | `test_phase10_3r52a_historical_resolution.py` |
| AC1122 | `Idempotency-Key` 幂等重放与冲突 409 | 沿用上轮，未独立复验 | `test_phase10_3r52a_historical_resolution.py` |
| AC1123 | `revoke` 精确回退恢复批次并重建投影 | 沿用上轮，未独立复验 | `test_phase10_3r52a_historical_resolution.py` |
| AC1124 | 多维维度增量漂移全额回滚 | 沿用上轮，未独立复验 | `test_cr_p0_2d` |
| AC1125 | SDK 入队时冻结稳定 `eventId` | PASS | `observability-f3-chromium-idb-faults.e2e.mjs` + `sdk.ts` |
| AC1126 | SDK 入队时冻结 `occurredAt` | PASS | `observability-f3-chromium-idb-faults.e2e.mjs` + `sdk.ts` |
| AC1127 | 超限事件死信单事务原子写入 | PASS | `observability-f3-chromium-idb-faults.e2e.mjs` |
| AC1128 | 死信写入不影响同批正常事件落库 | PASS | `observability-f3-chromium-idb-faults.e2e.mjs` |
| AC1129 | 同 `eventId` 语义冲突抛 `EventIdConflictError` | PASS | `observability-f3-chromium-idb-faults.e2e.mjs` |
| AC1130 | flush 尾部新事件不滞留内存 | 沿用上轮，未独立复验 | `phase10-3r52e-e03-persistence-faults.test.ts` |
| AC1131 | 合并器拒绝缺失逐条 `gitSha` | 沿用上轮，未独立复验 | `merge-observability-evidence.mjs` |
| AC1132 | 合并器拒绝全 skipped 或空结果 | 沿用上轮，未独立复验 | `phase10-3r2-evidence-gate.test.ts` |
| AC1133 | 合并器拒绝 `workflowRunId` 冒充业务 `runId` | 沿用上轮，未独立复验 | `phase10-3r52c-evidence-integrity-gate.test.ts` |
| AC1134 | 合并器校验 `allowedJobs` 白名单 | PASS | `phase10-3r52e-e06-independent-gate.test.ts`（11/11） |
| AC1135 | 合并器校验 `requiredLayer` 防伪造 | 沿用上轮，未独立复验 | `phase10-3r51-evidence-contract-gate.test.ts` |
| AC1136 | 合并器校验期望/实际计数逐键一致 | PASS | `phase10-3r52f-f2-independent-scope.test.ts`（3/3） |
| AC1137 | 数据库测试记录真实后端类型 | PASS | `tests/conftest.py` + `telemetry-server-postgres` |
| AC1138 | SQLite 后端不冒充 PostgreSQL 计数 | PASS | `telemetry-server-postgres` + `r52f-child-sql.json` |
| AC1139 | PostgreSQL 16 CI 真实连接运行 | PASS | Run `52058125684` (`telemetry-server-postgres`) |
| AC1140 | PG16 事务并发与 CAS 控制验证 | 沿用上轮，未独立复验 | `test_phase10_3r52a_postgres_concurrency.py` |
| AC1141 | 迁移脚本在 PG16 与 SQLite 幂等 | PASS | `001`–`012` + `ensure_phase10_3r52f_schema()` |
| AC1142 | 独立 SQL 代理统计验证次数 | PASS | `conftest.py` + `child_sql_attribution.py` |
| AC1143 | 工作流注册表驱动目录自动生成 | PASS | `pnpm observability:catalog:check` |
| AC1144 | 正式扩展目录与服务端目录一致 | PASS | `pnpm observability:catalog:check`（21 wf, 29 metrics） |
| AC1145 | 新工作流旧目录上传安全暂存不拒绝 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1146 | 激活新目录后通用 `reclassify` 晋升 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1147 | 公共日志模块无新工作流硬编码 | PASS | `tests/architecture/telemetry-boundaries.test.ts` |
| AC1148 | 正式 21 工作流目录未被测试污染 | PASS | `observability:catalog:check` |
| AC1149 | 100 终端 × 100 事件并发上传无丢失 | 沿用上轮，未独立复验 | CI `telemetry-server-postgres` 回归通过 |
| AC1150 | 批量重试幂等去重不重复计量 | 沿用上轮，未独立复验 | CI `telemetry-server-postgres` 回归通过 |
| AC1151 | 混合目录版本分批上传不互相污染 | 沿用上轮，未独立复验 | CI `telemetry-server-postgres` 回归通过 |
| AC1152 | 提交后丢 ACK 重试零重复 | PASS | `test_phase10_3r52f_child_sql_attribution.py` + `r52f-sdk-recovery.json` |
| AC1153 | 投影行缺失可被独立对账检出 | 沿用上轮，未独立复验 | `test_e08_dropped_ack_post_commit_retry_and_drift_control` |
| AC1154 | 午休窗口及错过窗口自动补传 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1155 | 海牙 5/3/2 真实 UI 全链路验收 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1156 | 360 转文真实 UI PDF 业务验收 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1157 | 年费核查与 360 提案真实 UI 验收 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1158 | Chrome 108 兼容产物构建通过 | PASS | `pnpm --dir patmail-extension build:chrome108` |
| AC1159 | Web 管理端测试与构建通过 | PASS | `patmail-observability-web`（`pnpm test` 5/5 + `pnpm build`） |
| AC1160 | 远端 5 个 GitHub Actions 工作流状态 | PASS | `9a11d691`：5/5 工作流、43/43 jobs 全部通过 |

### AC1161–AC1208（48 项）

| AC | 任务 | 状态 | 说明 |
|---|---|---|---|
| AC1161 | E01 | 沿用上轮，未独立复验 | `test_cr_p0_1` |
| AC1162 | E01 | 沿用上轮，未独立复验 | `test_cr_p0_2a` |
| AC1163 | E01 | 沿用上轮，未独立复验 | `test_cr_p0_2b` |
| AC1164 | E01 | 沿用上轮，未独立复验 | `test_cr_p0_2c` |
| AC1165 | E01 | 沿用上轮，未独立复验 | `test_cr_p0_2d` |
| AC1166 | E01 | 沿用上轮，未独立复验 | `overview.catalogHealth` |
| AC1167 | E02 | 沿用上轮，未独立复验 | `test_e02_batch_ingest_rejects_invalid_timestamp_and_accepts_valid` |
| AC1168 | E02 | 沿用上轮，未独立复验 | `test_e02_legacy_corrupt_timestamp_does_not_500_and_reports_excluded` |
| AC1169 | E02 | PASS | `test_phase10_3r52f_f1_time_and_rebuild.py`（SQLite + PG16） |
| AC1170 | E02 | 沿用上轮，未独立复验 | `app/domain/timestamps.py` |
| AC1171 | E02 | PASS | `ensure_phase10_3r52f_schema()` 幂等执行 |
| AC1172 | E02 | **PASS** | `test_phase10_3r52f_pg16_explain.py`（PG16 `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`）→ `r52f-pg16-explain.json` |
| AC1173 | E03 | PASS | `observability-f3-chromium-idb-faults.e2e.mjs` |
| AC1174 | E03 | PASS | `observability-f3-chromium-idb-faults.e2e.mjs`（5 正常 + 1 死信） |
| AC1175 | E03 | PASS | `observability-f3-chromium-idb-faults.e2e.mjs`（`EventIdConflictError` 三组语义冲突） |
| AC1176 | E03 | 沿用上轮，未独立复验 | D06 `notifyEventPersisted` |
| AC1177 | E03 | 沿用上轮，未独立复验 | flush 尾微任务续排 |
| AC1178 | E03 | **PASS** | 真实 Chromium 解包扩展 IDB 死信/abort/lost-complete/conflict → `r52f-chromium-idb.json`（本地 + CI PG16） |
| AC1179 | E04 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1180 | E04 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1181 | E04 | 沿用上轮，未独立复验 | `phase10-3r52d-scheduler-fair-scan.test.ts` |
| AC1182 | E04 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1183 | E04 | PASS | `observability-f3-sdk-e2e-bench.e2e.mjs --tier recovery`（disabled 零请求） |
| AC1184 | E04 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1185 | E05 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1186 | E05 | 沿用上轮，未独立复验 | `generate-measurement-catalog.mjs` |
| AC1187 | E05 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1188 | E05 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1189 | E05 | 沿用上轮，未独立复验 | CI `Chromium Observability E2E` 回归通过 |
| AC1190 | E05 | PASS | 正式目录 21 wf / 29 metrics 未污染 |
| AC1191 | E06 | PASS | `merge-observability-evidence.mjs`（复合 `targetRuns` 门禁） |
| AC1192 | E06 | PASS | `phase10-3r52e-e06-independent-gate.test.ts`（11/11）+ `phase10-3r52f-f2-independent-scope.test.ts`（3/3） |
| AC1193 | E06 | PASS | `phase10-3r52e-e06-independent-gate.test.ts` |
| AC1194 | E06 | PASS | `phase10-3r52e-e06-independent-gate.test.ts` |
| AC1195 | E06 | PASS | `collect-independent-server-evidence.py`（纯 SQL 同快照 + 复合身份） |
| AC1196 | E06 | PASS | `observability-gate`（Run `52058125684` job `160967347442`） |
| AC1197 | E07 | PASS | `test_phase10_3r52f_child_sql_attribution.py` |
| AC1198 | E07 | PASS | `_TrackedCursor` + `child_sql_attribution.py` |
| AC1199 | E07 | PASS | PG16 CI 真实版本与分类校验 |
| AC1200 | E07 | **PASS** | 真实子进程 `uvicorn` SQL 归属 + 10×100 TCP 掉 ACK + 6 组负例 → `r52f-child-sql.json` |
| AC1201 | E07 | PASS | 6 组负向隔离对照 |
| AC1202 | E07 | PASS | PG16 CI `TELEMETRY_RUN_SCALE_LOAD=1` |
| AC1203 | E08 | **PASS** | 真实 Chromium `TelemetryClient.emit()` 五档矩阵（`1000` / `10000` / `50000` / `overload` / `recovery`）PG16 CI 全绿；原 `e08` 保留为 `preseeded-outbox-queue-drain` |
| AC1204 | E08 | 沿用上轮，未独立复验 | CI `telemetry-server-postgres` 回归通过 |
| AC1205 | E08 | PASS | `r52f-sdk-recovery.json` + `test_e08_10x100_live_tcp_dropped_ack_retry` |
| AC1206 | E08 | 沿用上轮，未独立复验 | `test_e08_dropped_ack_post_commit_retry_and_drift_control` |
| AC1207 | E08 | PASS | `build:chrome108`、`patmail-observability-web`、5/5 GitHub Actions（43/43 jobs） |
| AC1208 | E08 | PASS | 本报告 + 10 份 R5.2F 机器可核验工件 + 远端 CI 链接 |

---

## 6. 发布与回滚步骤（仅文档说明，未实际执行生产部署）

1. **时区配置与历史口径**:
   - 确认环境变量 `TELEMETRY_REPORT_TIMEZONE`（默认 `Asia/Shanghai`，与 `sync.timezone` 解耦）。更改该变量仅改变自然日报表/分桶解释口径，不改变原始 `occurred_at_us` 与历史审批时间。
2. **数据库升级顺序**:
   - 备份生产 PostgreSQL 数据库（保留完整 `telemetry_events` 原始表）。
   - 部署新版 `patmail-telemetry-server`（自动幂等执行 `migrations/012_phase10_3r52f_projection_timestamps.sql` 及 `ensure_phase10_3r52f_schema()`）。
   - 部署新版 `patmail-observability-web/dist`。
   - 分批分发新版 Chrome 扩展（含 SDK 溢出计数修复与 Chrome 108 兼容产物）。
3. **只读预检**:
   - 校验 `/healthz`、`/readyz`、`/api/v1/telemetry/config`（`reportTimezone` 正确且目录一致）。
   - 执行只读对账与重建预演：`python -m app.cli reconcile --org-id <org>` 与 `python -m app.cli rebuild-projections --org-id <org> --dry-run`。
4. **异常停止条件**:
   - 启动期报 `INVALID_REPORT_TIMEZONE`；
   - `catalogSnapshotConsistent !== true` 或 `authorityState !== "consistent"`；
   - `reconcile` 返回 `consistent === false` 或 `rebuild-projections --dry-run` 命中范围异常。
5. **回滚与投影恢复**:
   - 回滚至旧版镜像与前端静态资源时**严禁删除 `telemetry_events` 原始日志或回退删除 `012` 新增可空列**（旧版应用忽略新增列仍可安全运行）。
   - 若因时区或历史修复需要恢复投影，在目录权威态恢复一致后使用 `rebuild-projections` 按受影响自然日范围幂等重算并复跑 `reconcile`。

---

## 7. 验证账本与远端 CI 链接（代码 SHA `9a11d691a67624dba86dea67a4ba8a1fee37d61e`）

### 本地验证命令汇总

| 命令 | 退出码 | 结果 | 后端 / 环境 |
|---|---:|---|---|
| `python -m ruff check patmail-extension/scripts/ci/collect-independent-server-evidence.py` | 0 | All checks passed | Windows / Python 3.13 |
| `python -m ruff format --check patmail-extension/scripts/ci/collect-independent-server-evidence.py` | 0 | 1 file already formatted | Windows / Python 3.13 |
| `sys.modules['pydantic']=None` 导入检查 `collect-independent-server-evidence.py` | 0 | `STDLIB_ONLY_IMPORT_OK` | Windows / Python 3.13 |
| `node --check patmail-extension/tests/e2e/observability-f3-sdk-e2e-bench.e2e.mjs` | 0 | 通过 | Windows / Node 26 |
| `pnpm --dir patmail-extension exec vitest run tests/unit/telemetry/phase10-3r52f-f2-independent-scope.test.ts tests/unit/telemetry/phase10-3r52e-e06-independent-gate.test.ts` | 0 | 2 files / 14 tests PASS | Windows / Vitest 4.1.12 |
| `node patmail-extension/tests/e2e/observability-f3-sdk-e2e-bench.e2e.mjs --tier 1000` | 0 | `transportMs=1208`, `alarmTicks=1`, `sqlCount=1000` | Windows / Chromium 159 / SQLite |
| `patmail-telemetry-server`: `pytest -q`（`dccd2b04` 前序全量） | 0 | 124 passed, 5 skipped | Windows / SQLite |
| `patmail-observability-web`: `pnpm test` + `pnpm build`（前序） | 0 | 5/5 PASS + build PASS | Windows / Node 26 |
| `patmail-extension`: `pnpm build:chrome108`（前序） | 0 | `dist-chrome108` PASS | Windows / Node 26 |

### 远端 GitHub Actions（`9a11d691a67624dba86dea67a4ba8a1fee37d61e`，**5/5 工作流、43/43 jobs 全部通过**）

| 工作流 | Run ID | Jobs | 结果 | 链接 |
|---|---:|---:|---|---|
| Observability CI | `52058125684` | 13/13 | PASS | https://github.com/haohaizi233/patmail/actions/runs/52058125684 |
| CI | `52058125631` | 9/9 | PASS | https://github.com/haohaizi233/patmail/actions/runs/52058125631 |
| Security | `52058125625` | 4/4 | PASS | https://github.com/haohaizi233/patmail/actions/runs/52058125625 |
| E2E Full | `52058125619` | 16/16 | PASS | https://github.com/haohaizi233/patmail/actions/runs/52058125619 |
| Desktop Build Windows | `52058125623` | 1/1 | PASS | https://github.com/haohaizi233/patmail/actions/runs/52058125623 |

`Observability CI` 上传工件：`observability-dynamic-coverage`、`observability-browser-e2e`、`observability-postgres-evidence`、`observability-merged-evidence`、`r52f-chromium-idb-evidence`、`r52f-sdk-1000`、`r52f-sdk-10000`、`r52f-sdk-50000`、`r52f-sdk-overload`、`r52f-sdk-recovery`。

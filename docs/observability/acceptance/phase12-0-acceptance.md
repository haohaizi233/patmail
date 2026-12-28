# PatMail Phase 12.0 工程验收报告

- **实际起始基线 SHA**：`6f48fe975b3b85ac081676d8f70a5273d6c319af`（`HEAD == origin/main`）
- **交付模式**：本地工作区修改与验证（按要求未执行 `git push`、未部署、未写入真实生产库）
- **三个独立结论**：
  - **工程回归**：`PASS`（本地 SQLite `139 passed, 6 skipped`、`mypy` / `ruff` / `format` 全绿、Web `8/8` + `build` 全绿、扩展 `catalog:check` / `architecture:check` / `typecheck` / 遥测 Vitest 均在本地验证；PostgreSQL 16 专项需在 CI 或隔离 PG16 环境运行）
  - **历史样本归因**：`EVIDENCE_MISSING` / `PARTIAL`（本轮在隔离环境复现了 `installation_id` 静默扩域、`/api/v1/workflows/catalog` 404 吞错、`received_at` 缺时间过滤、`cmb-transfer` 桥接无上下文造 `runId`、以及年费无 `error` 返回 `UNKNOWN/UNKNOWN` 等机制；但未读取真实生产库，现场 39 条差额、3 条 `open_` 多余投影、1 条缺失终态、12 条历史拒收逐条原因与 4 条年费错误的实际明细需按 [现场只读核查手册](../operations/field-readonly-verification.md) 在授权只读通道核实）
  - **现场观察**：`PENDING_FIELD`（未接触真实员工设备，未执行完整上海时间 `12:00–14:00` 自然午休窗口观测）

## 1. W1–W6 根因与修复总览

| 工作包 | 根因 | 修复位置 | 本地验证结果 |
| --- | --- | --- | --- |
| W1 逐设备对账与窗口 | `pilot.py` 发送蛇形 `installation_id`，服务端忽略后静默扩大为整组织结果；设备业务量回退读取组织 `verifiedItems` | [main.py](../../../patmail-telemetry-server/app/main.py)、[pilot.py](../../../deploy/observability/pilot.py) | 蛇形参数返回 `400 INVALID_QUERY_PARAM`；响应回显 `effectiveFilter`；`pilot.py` 改用 `urlencode` + `installationId` 并校验回显，移除组织级回退 |
| W2 动态策略目录 | `PolicyCenterPanel.vue` 调用错误路径 `/api/v1/workflows/catalog` 并 `.catch(() => ({ items: [] }))` | [api.ts](../../../patmail-observability-web/src/services/api.ts)、[PolicyCenterPanel.vue](../../../patmail-observability-web/src/components/PolicyCenterPanel.vue)、[App.vue](../../../patmail-observability-web/src/App.vue) | 统一 `fetchWorkflowCatalog()` 调用 `/api/v1/catalog/workflows`（带去重、竞态序号保护、`clearCatalogCache()`），区分加载/合法空/403/错误/搜索无结果并保留草稿 |
| W3 接收统计与拒收归因 | `telemetry_batches` 缺少 `received_at_us` 且对账查询未过滤接收时间；拒收只有总量无安全原因分布 | [013_phase12_0_batch_time_and_rejections.sql](../../../patmail-telemetry-server/migrations/013_phase12_0_batch_time_and_rejections.sql)、[database.py](../../../patmail-telemetry-server/app/core/database.py)、[telemetry_repo.py](../../../patmail-telemetry-server/app/repositories/telemetry_repo.py)、[timestamps.py](../../../patmail-telemetry-server/app/domain/timestamps.py) | F04 查询前日（`2026-12-26`）接收/唯一/重复/拒绝/运行全为 `0`；分离 `occurredUniqueEvents` 与 `receivedBatchEvents`；新增安全 `telemetry_rejected_events` 并标注历史未归因拒收（`EVIDENCE_MISSING`） |
| W4 工作流身份与运行分组 | 桥接层 `cmb-transfer` 与执行层 `cmbTransfer` 不一致，且无上下文预加载会伪造 `runId`；运行列表缺少与 `RunEligibilityPolicy` 一致的互斥分组统计 | [full-page-bridge.ts](../../../patmail-extension/src/app/services/full-page-bridge.ts)、[telemetry_repo.py](../../../patmail-telemetry-server/app/repositories/telemetry_repo.py) | 桥接层从 `getRuntimeWorkflowRegistry()` 归一标准 ID，无上下文请求不造 `runId`（标为 `contextSource: 'unscoped'`）；`list_runs` 返回全量互斥 `groupCounts`（`counted`/`subflow`/`orphan`/`uncounted`）并支持 `runGroup` 筛选；F07/F08 通过 |
| W5 年费错误可定位 | `classifyResult` 仅传状态不传结构化 `errorCode`/`errorCategory`；错误聚类缺少去重 `affectedRunCount` 与 `sampleRuns` | [telemetry-mapper.ts](../../../patmail-extension/src/annuity/telemetry-mapper.ts)、[PatentAnnuityWorkflowPage.vue](../../../patmail-extension/src/app/pages/PatentAnnuityWorkflowPage.vue)、[observer.ts](../../../patmail-extension/src/telemetry/lifecycle/observer.ts)、[telemetry_repo.py](../../../patmail-telemetry-server/app/repositories/telemetry_repo.py) | `mapAnnuityRunResults` 输出结构化 `AnnuityDiagnosticSummary`（不含敏感原文），`observer.ts` 优先消费结构化原因；`list_errors` 返回 `eventCount`、`affectedRunCount` 与 `sampleRuns` |
| W6 管理端可信度 | 混合时间轴展示、缺少拒收归因与 `EVIDENCE_MISSING` 提示、需固化核心分母公式 | [metric-semantics.ts](../../../patmail-observability-web/src/utils/metric-semantics.ts)、[ReconciliationSummary.vue](../../../patmail-observability-web/src/components/ReconciliationSummary.vue)、[metric-semantics.test.mjs](../../../patmail-observability-web/tests/metric-semantics.test.mjs) | 固化 `15/25=60%`、`5/25=20%`、`4/25=16%`、`75/(75+0)=100%`（排除跳过 `1,710`，零分母显示“暂无可核验结果”）；`terminal_only` 显示“未采集” |

## 2. 兼容性与回滚说明

- **向前兼容迁移 `013`**：仅向 `telemetry_batches` 增加可空列 `received_at_us BIGINT` 及索引，并新增 `telemetry_rejected_events` 诊断表；不影响既有 `telemetry_events`、`workflow_runs_v2`、`business_operation_states` 数据和旧版扩展上传。
- **回滚步骤**：若需回退服务端代码，可切回 `6f48fe97` 镜像/目录并重启（`013` 新增可空列与新表对旧版透明，无需删表或删卷）。禁止清空客户端 IndexedDB、重置上传游标或关闭脱敏/鉴权。

## 3. 决策建议

- **能否进入 Phase 12.1 管理驾驶舱开发**：**是（可隔离并行）**——工程契约、时间轴分离、目录修复、互斥分组及分母口径已就绪并经本地回归验证。
- **能否扩大真实试点范围**：**否（`PENDING_FIELD`）**——需先完成 `field-readonly-verification.md` 中的现场只读核查（157/145/0/12、25/64、3 条 `open_` 多余投影、1 条缺失终态、4 条年费错误）以及首批 1–3 台授权设备至少 1 个完整上海时间 `12:00–14:00` 自然窗口观察。

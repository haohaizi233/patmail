# PatMail 统一业务计量契约架构（Phase 10.3）

## 1. 目标与单一事实来源

工作流注册中心（`patmail-extension/src/workflow/registry/metadata.ts` + `runtime-registry.ts`）是工作流身份、默认计量配置及支持指标的唯一事实来源。

- **禁止**在上传器、脱敏器、服务端路由或管理后台另行维护固定数量的工作流映射表。
- 未来新增工作流只需声明注册元数据（`WorkflowMeasurementDescriptor`）及对应结果适配逻辑，自动获得计划解析、脱敏、持久化、聚合及看板展示能力。

## 2. 计量领域模型

核心定义位于 [types.ts](../../../patmail-extension/src/workflow/registry/types.ts)：

- `MeasurementAggregation`: `'sum' | 'distinct' | 'count'`
- `MeasurementConfirmation`: `'immediate' | 'receipt_required' | 'external_confirmation' | 'not_applicable'`
- `MeasurementDefinition`:
  - `metricId`: 工作流内稳定的指标标识（例如 `workbook_export`、`monthly_data_task`、`monthly_report_file`、`hague_draft_save`）
  - `unit`: 规范业务单位（例如 `billing_workbook`、`monthly_report_task`、`monthly_report_file`、`hague_draft`）
  - `unitLabel`: 中文展示单位
  - `measurementVersion`: 语义版本号（不兼容变更必须升版，禁止强行将历史 `billing_record` 改写为 `billing_workbook`）
  - `aggregation`: 聚合方式
  - `confirmation`: 确认级别

## 3. 多单位分离原则

同一工作流可同时输出多个业务单位，跨单位严禁相加：

- **请款（`billing`）**: `workbook_export → billing_workbook`（v2，`distinct`，`receipt_required`）与 `billing_fee_record → billing_record`（v1，`sum`，`immediate`）
- **大客户月报（`monthlyReport`）**: `monthly_data_task → monthly_report_task`（v2）与 `monthly_report_file → monthly_report_file`（v2）严格分离
- **海牙（`hague`）**: `hague_draft_save → hague_draft`（v1，`external_confirmation`）与 `hague_case_review → hague_case`（v1）

## 4. 运行时解析、校验与快照绑定

核心实现位于 [contract-resolver.ts](../../../patmail-extension/src/telemetry/measurement/contract-resolver.ts)：

1. `workflow.started` 时由 `MeasurementSnapshotStore` 绑定冻结快照（`workflowId`、`measurementVersion`、`profileId`、`profileVersion`、`policyRevision`）。
2. `business.item.result` 经 `resolveMeasurementForResult()` 严格校验：拒绝负数、`NaN`、`Infinity`、小数、未注册 `metricId`/单位、`metricId` 与 `unit` 冲突、非法 `measurementVersion`。
3. `status: 'pending'` 映射为 `business.item.unknown` + `certainty: 'unconfirmed'`，绝不提前计入 `verified`。
4. 权限撤销（`CollectionGate`）优先级高于计量快照，立即生效。

## 5. 操作身份与回执状态机

- 每个独立业务操作使用不透明 `operationId`（如 `bill_op_<uuid>`、`mr_task_<hash>`、`hague_op_<hash>`），禁止使用文件名、案件文号或本地路径作为唯一标识。
- 下载回执状态机 [download-receipt.ts](../../../patmail-extension/src/telemetry/receipts/download-receipt.ts) 支持：`created → generated → download_started → download_completed | download_interrupted | cancelled | failed | confirmation_timeout`。
- 迟到回执通过关联原 `operationId` / `runId` 发出补偿事件，不篡改原始不可变事件；Service Worker 重启后通过已有 `chrome.downloads.search` 恢复。

## 6. 服务端幂等投影与历史兼容

- 原始事件写入 `telemetry_events`，幂等业务操作状态写入 `business_operation_states`（主键 `(organization_id, installation_id, workflow_id, operation_id)`）。
- 相同 `operationId` 依次收到 `pending → pending → verified → verified`，有效状态为 `verified = 1`、`pending = 0`。
- 若先 `failed` 后 `verified`，有效结果为 `verified = 1`，同时保留 `failure_attempt_count >= 1` 供开发者排查。

## 7. 可信计量准入、旧版分类与正式统计隔离（Phase 10.3-R2 / R601）

- `business_operation_states` 主键为 5 元组：`(organization_id, installation_id, workflow_id, operation_id, metric_id)`，允许同一次业务操作输出多种独立指标（如月报任务与月报文件）。
- 服务端 `TrustedMeasurementCatalog.validate_business_event()` 对每条业务事件输出 `ContractValidationResult` 并持久化至 `telemetry_events.measurement_classification` / `measurement_eligible`：
  - `valid`：符合当前受信任目录且字段完整 → 进入正式投影与管理指标。
  - `legacy_valid`：符合旧版兼容目录约束 → 标记兼容语义并可受控纳入历史统计。
  - `legacy_unclassified`：缺少 `metricId` / `businessUnit` 等历史未分类事件 → **隔离**（`measurement_eligible = 0`），严禁污染 `volumeByUnit` / `confirmedOperationCount`。
  - `incomplete_contract` / `contract_unavailable` / `unsupported_version` / `invalid_contract` / `rejected`：不进入正式业务投影，并在管理端 `DataFreshnessPanel` 明示。
- 管理员可通过 `POST /api/v1/measurements/reclassify`（支持 `?dryRun=true`）在目录升级后对历史事件执行幂等重分类，不会直接篡改原始事件载荷。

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

## 8. 确定性目录生成、来源分离与跨版本恢复（Phase 10.3-R3）

- **单一事实来源与确定性生成**：`scripts/ci/generate-measurement-catalog.mjs` 从 `buildWorkflowRegistry()` + `resolveTelemetryPlan()` 确定性生成 `schemaVersion: 2` 的 `patmail-telemetry-server/app/catalog/measurement-catalog.json`。目录内**不包含** Git SHA 或动态时间戳，避免提交 SHA 产生无限循环；动态构建来源写入独立 `measurement-catalog-manifest.json`。
- **语义差异分析**：`scripts/ci/measurement-catalog-diff.mjs` 对工作流集合、指标集合、单位、聚合、确认、数量约束、版本与历史别名进行全量比较；支持显式检出同数量 ID 置换（`WORKFLOW_ID_SWAP_SAME_COUNT`）。
- **历史身份兼容**：`qihu360Proposal` / `qihu360Transfer` 合并至 `qihu360Workspace` 后，在 `compatibility.legacyWorkflows` 中显式声明历史别名，历史事件保留原 `workflowId`；`/api/v1/metrics/workflows` 支持 `groupBy=raw`（保留历史）与 `groupBy=canonical`（汇总到新工作台）。
- **跨版本隔离与恢复**：批次协议携带可选 `catalogSchemaVersion` / `catalogVersion` / `catalogDigest`；旧目录服务端收到新目录合法事件时，落库为 `catalog_pending_approval`（不污染正式统计）并在 `BatchResponse.quarantinedEventIds` 明示；非法数量/敏感内容/无版本未知工作流仍直接拒绝。管理员激活新目录后执行幂等 `POST /api/v1/measurements/reclassify` 即可恢复。
- **专利年费与 360 子操作分离**：
  - `patent-annuity-verification`：纯映射器 `src/annuity/telemetry-mapper.ts` 拆分 `annuity_verified` / `annuity_pending` / `annuity_failed` / `annuity_risk_detected`，欠费风险与系统失败分离，断点恢复不重复累计已完成对象，且全部标识使用不透明哈希，禁止包含原始申请号。
  - `qihu360Workspace`：纯映射器 `src/workflow/qihu360-telemetry-mapper.ts` 拆分 `proposal_submitted` / `document_forwarded` / `official_document_processed`，`detected` 不再直接计入完成业务量。

## 9. 构建期目录身份、历史积压快照与年费 v2 状态归约（Phase 10.3-R4）

- **构建期确定性身份**：`generate-measurement-catalog.mjs` 同步生成轻量模块 `src/telemetry/measurement/bundled-catalog-identity.ts`（`schemaVersion` / `catalogVersion` / `catalogDigest` / `generatorVersion`），与服务端 `measurement-catalog.json` 保持完全一致，并在 `--check` 模式下强制校验；`runtime-singleton.ts` 正式注入 `getCatalogIdentity` 与 `requireCatalogIdentity: true`。
- **历史积压不可变快照（`EventCatalogRef`）**：新写入的 `OutboxRecord` 记录产生时的 `catalogRef`；`claimPendingBatch()` 严格按 `catalogRef` 键分批，禁止在同一上传批次混入不同目录版本；升级前缺失 `catalogRef` 且 `extensionVersion` 不同的旧记录保留为独立兼容批次，绝不强行覆盖为最新目录摘要。
- **年费 v2 统一操作状态归约**：`annuity_verified` 升级为 `measurementVersion: 2`（`supportedVersions: [1, 2]`），同一次逻辑核查 `(taskId, scope, recordKey)` 的 `verified` / `pending` / `failed` 共享同一不透明 `operationId`（`anop_*`），由服务端 `business_operation_states` 统一归约终态并保留 `failure_attempt_count`；业务风险 `annuity_risk_detected`（`anrk_*`）继续作为独立附加指标记录。

# PatMail Phase 10.1-R 基线审计报告

- **起始 Git SHA**：`0f77bdb8da979d9f663c7cb014d3fb7bb57dc930`
- **分支**：`main`（已与 `origin/main` 同步）
- **注册表当前工作流数量**：21（4 个系统目录工作流 + 17 个独立工具型工作流；由 `buildWorkflowRegistry()` 动态读取，生产代码不硬编码此数量）

## 1. 全仓调用链审计摘要

| 符号 | 源码命中数 | 审计结论 |
| --- | ---: | --- |
| `createWorkflowTelemetrySession` | 42 | 真实生产调用：17 个独立工作流页面 + `WorkflowPage.vue` + `capabilities/runtime.ts`（存在重复手动埋点） |
| `beginExecution` | 7 | 仅 3 个独立页面（`HaguePage` / `PctNoticeWorkflowPage` / `PublicationIntakeWorkflowPage`）、`capabilities/runtime.ts`、`executor.ts` 使用；其余独立页面仍用共享 `currentHandle` |
| `executeWorkflowAction` | 2 | **仅定义/导出，无生产页面调用** |
| `workflowLifecycleBus` | 3 | **仅定义/导出，无生产发布/订阅链路** |
| `createTelemetryWorkflowObserver` | 1 | **仅定义/导出，未在 SW/UI 启动时注册** |
| `getMeasurementProfile` | 3 | 仅 `plan-builder.ts` 用于元数据解析；**`normalize()` 未在真实业务执行结果链路中调用** |
| `buildWorkflowRegistry` | 多处 | `plan-builder.ts` 默认调用 `buildWorkflowRegistry()`（静态 `defaultWorkflowCatalog()`），未接 `loadWorkflowCatalog()` / `watchWorkflowCatalog()` |
| `TELEMETRY_SYNC_ALARM` | 4 | 策略刷新与目录上报耦合在同一个 `TELEMETRY_SYNC_ALARM` 回调里 |
| `DEFAULT_TELEMETRY_SERVER_URL` | 3+ | `config-store.ts` 写死了公网明文 HTTP 地址 `http://43.138.138.200:8099` |

## 2. 当前注册表工作流清单（动态基线：21 个）

| # | workflowId | 类别 | 类型 | 运行入口 | 量化 Profile / 单位 | 现有遥测接入方式 |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `pct-reminder` | `mail-processing` | catalog | `WorkflowPage.vue` | `mail-draft` / `mail_draft` | `WorkflowPage.vue` `.opened()` + 能力运行时 |
| 2 | `pct-pengcheng` | `mail-processing` | catalog | `WorkflowPage.vue` | `mail-draft` / `mail_draft` | `WorkflowPage.vue` `.opened()` + 能力运行时 |
| 3 | `file-manage` | `mail-processing` | catalog | `WorkflowPage.vue` | `mail-draft` / `mail_draft` | `WorkflowPage.vue` `.opened()` + 能力运行时 |
| 4 | `filing-export` | `data-analytics` | catalog | `WorkflowPage.vue` | `report-export` / `export_row` | `WorkflowPage.vue` `.opened()` + 能力运行时 |
| 5 | `hague` | `patent-application` | tool | `HaguePage.vue` | `mail-draft` / `hague_draft` | 手动 `createWorkflowTelemetrySession` (`beginExecution`) |
| 6 | `jihua` | `customer-collaboration` | tool | `JihuaUploadPage.vue` | `file-upload` / `uploaded_file` | 手动 `createWorkflowTelemetrySession` |
| 7 | `billing` | `finance-billing` | tool | `BillingWorkflowPage.vue` | `validation` / `billing_record` | 手动 `createWorkflowTelemetrySession` |
| 8 | `pctNotice` | `official-sync` | tool | `PctNoticeWorkflowPage.vue` | `composite` / `official_notice` | 手动 `createWorkflowTelemetrySession` (`beginExecution`) |
| 9 | `feeReduce` | `patent-application` | tool | `FeeReduceWorkflowPage.vue` | `business-submit` / `fee_reduce_case` | 手动 `createWorkflowTelemetrySession` |
| 10 | `mismatchCheck` | `quality-inspection` | tool | `MismatchCheckWorkflowPage.vue` | `validation` / `checked_file` | 手动 `createWorkflowTelemetrySession` |
| 11 | `geelyProposal` | `proposal-management` | tool | `GeelyProposalWorkflowPage.vue` | `business-submit` / `proposal_case` | 手动 `createWorkflowTelemetrySession` |
| 12 | `cmbTransfer` | `official-transfer` | tool | `CmbTransferWorkflowPage.vue` | `transfer` / `transfer_notice` | 手动 `createWorkflowTelemetrySession` |
| 13 | `tclTransfer` | `official-transfer` | tool | `TclTransferWorkflowPage.vue` | `transfer` / `transfer_notice` | 手动 `createWorkflowTelemetrySession` |
| 14 | `qihu360Transfer` | `official-transfer` | tool | `Qihu360TransferWorkflowPage.vue` | `transfer` / `transfer_notice` | 手动 `createWorkflowTelemetrySession` |
| 15 | `qihu360Proposal` | `proposal-management` | tool | `Qihu360ProposalWorkflowPage.vue` | `business-submit` / `proposal_case` | 手动 `createWorkflowTelemetrySession` |
| 16 | `yunnanGridProposal` | `proposal-management` | tool | `YunnanGridProposalWorkflowPage.vue` | `business-submit` / `proposal_case` | 手动 `createWorkflowTelemetrySession` |
| 17 | `lawArticleRemarks` | `official-sync` | tool | `LawRemarksWorkflowPage.vue` | `business-submit` / `remark_record` | 手动 `createWorkflowTelemetrySession` |
| 18 | `mideaOaFeedback` | `customer-collaboration` | tool | `MideaOaFeedbackWorkflowPage.vue` | `business-submit` / `feedback_case` | 手动 `createWorkflowTelemetrySession` |
| 19 | `agentQuota` | `data-analytics` | tool | `AgentQuotaWorkflowPage.vue` | `query` / `report_record` | 手动 `createWorkflowTelemetrySession` |
| 20 | `monthlyReport` | `data-analytics` | tool | `MonthlyReportWorkflowPage.vue` | `report-export` / `report_file` | 手动 `createWorkflowTelemetrySession` |
| 21 | `publicationIntake` | `official-sync` | tool | `PublicationIntakeWorkflowPage.vue` | `document-recognition` / `publication_notice` | 手动 `createWorkflowTelemetrySession` (`beginExecution`) |

## 3. R01–R12 根因与修复计划映射

| 编号 | 级别 | 根因 | 目标文件 |
| --- | --- | --- | --- |
| R01 | P0 | `TelemetryClient.emit()` 无统一策略闸门 | `src/telemetry/core/collection-gate.ts`, `sdk.ts`, `runtime-singleton.ts` |
| R02 | P0 | `getDiscoverySnapshot()` 读静态 `defaultWorkflowCatalog()` | `src/workflow/registry/runtime-registry.ts`, `src/telemetry/discovery/plan-builder.ts` |
| R03 | P0 | `config-store.ts` 默认公网明文 HTTP | `src/telemetry/configuration/config-store.ts`, `TelemetrySettingsSection.vue` |
| R04 | P1 | `WorkflowLifecycleBus` / `Observer` / `executeWorkflowAction` 未接入生产链路 | `src/workflow/runtime/*`, `src/telemetry/lifecycle/observer.ts`, `src/background/index.ts` |
| R05 | P1 | 17 个独立页面手动调用 `createWorkflowTelemetrySession` | 全部 17 个 `*Page.vue` + `WorkflowPage.vue` |
| R06 | P1 | `MeasurementProfile.normalize()` 未在真实业务结果链路执行 | `src/telemetry/lifecycle/observer.ts`, `src/workflow/runtime/execution-runtime.ts` |
| R07 | P1 | `applyCandidate()` 无单调 revision 保护与 hydrate 串行锁 | `src/telemetry/policy/manager.ts` |
| R08 | P1 | 策略缺少 `chrome.storage.onChanged` 跨上下文热更新 | `src/telemetry/policy/manager.ts` |
| R09 | P1 | `getActiveDiagnostic()` 未接入 SDK 采样/debug 决策 | `src/telemetry/core/collection-gate.ts`, `sdk.ts` |
| R10 | P1 | 服务端回归测试硬编码 `sqlite:///` | `patmail-telemetry-server/tests/db_factory.py`, `test_phase9_1r_regressions.py`, `test_phase10_regressions.py` |
| R11 | P1 | 策略刷新耦合在 `TELEMETRY_SYNC_ALARM` | `src/telemetry/policy/manager.ts`, `src/background/index.ts` |
| R12 | P0 | 自定义工作流目录直接上报原始 `title` | `src/telemetry/discovery/plan-builder.ts` |

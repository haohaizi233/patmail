# PatMail Phase 14.3 知识海洋运行回放 · 全量事件能力矩阵（21 工作流 / 29 计量）

> 动态口径来源：`patmail-extension/scripts/ci/generate-measurement-catalog.mjs --check`（**21 workflows, 29 metrics, 2 legacy aliases**，digest `b08edec0891b`）。
> 四项能力严格分开记录：**协议允许** ≠ **实际写入** ≠ **存储后仍可读取** ≠ **唯一映射到静态资产**。

## 1. 全量 21 工作流能力矩阵

| 工作流 ID | 协议允许事件 | 源码实际写入点 | 存储后可读（本地只读游标） | 可唯一映射资产 | 当前定位粒度 | 主要缺口 | 最小验证测试 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `pct-reminder` | `workflow.*` / `step.*` / `business.item.*` / `api.request.*` / `wal.*` | 仅 `WorkflowPage.vue` `workflow.opened` + 桥接/网络层 | 需已确认 `subjectRef`/`orgId` | `workflow:pct-reminder` | 工作流级（无运行 `runId`） | 缺独立页面 `executeWorkflowAction` 显式埋点 | T09 空态 |
| `pct-pengcheng` | 同上 | 同上 | 同上 | `workflow:pct-pengcheng` | 工作流级（无运行 `runId`） | 缺独立页面 `executeWorkflowAction` 显式埋点 | T09 空态 |
| `file-manage` | 同上 | 同上 | 同上 | `workflow:file-manage` | 工作流级（无运行 `runId`） | 缺独立页面 `executeWorkflowAction` 显式埋点 | T09 空态 |
| `filing-export` | 同上 | 同上 | 同上 | `workflow:filing-export` | 工作流级（无运行 `runId`） | 缺独立页面 `executeWorkflowAction` 显式埋点 | T09 空态 |
| `hague` | 同上 | `HaguePage.vue` (`executeWorkflowAction`) + `hague-http` | 是 | `workflow:hague`, `http:wipo-ehague:GET:/HagueEFilingWeb/protected/portfolioManager.xhtml`, `metric:hague:*` | 工作流 + HTTP 操作 + 计量 | 条件依赖分支（`offline-pdf`、`zip.js`）无显式步骤 ID | **T02 实测通过** / T06 |
| `jihua` | 同上 | `JihuaUploadPage.vue` (`executeWorkflowAction` + `recordResult`) | 是 | `workflow:jihua`, `metric:jihua:*` | 工作流 + 计量 | 未发射 `handle.span()` 携带 `capabilityId` | T02 / T04 |
| `billing` | 同上 | `BillingWorkflowPage.vue` (`executeWorkflowAction`) | 是 | `workflow:billing` | 工作流级 | 未调用 `recordResult` / `handle.span()` | T04 / T09 |
| `pctNotice` | 同上 | `PctNoticeWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:pctNotice`, `metric:pctNotice:*` | 工作流 + 计量 | WAL 仅写自由文本 `walStep` | T05 |
| `feeReduce` | 同上 | `FeeReduceWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:feeReduce`, `metric:feeReduce:*` | 工作流 + 计量 | 同上 | T05 |
| `mismatchCheck` | 同上 | `MismatchCheckWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:mismatchCheck`, `metric:mismatchCheck:*` | 工作流 + 计量 | 同上 | T05 |
| `geelyProposal` | 同上 | `GeelyProposalWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:geelyProposal`, `metric:geelyProposal:*` | 工作流 + 计量 | 同上 | T05 |
| `cmbTransfer` | 同上 | `CmbTransferWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:cmbTransfer`, `metric:cmbTransfer:*` | 工作流 + 计量 | 同上 | T05 |
| `tclTransfer` | 同上 | `TclTransferWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:tclTransfer`, `metric:tclTransfer:*` | 工作流 + 计量 | 同上 | T05 |
| `qihu360Workspace` | 同上 | `Qihu360ProposalWorkflowPage.vue` + `Qihu360TransferWorkflowPage.vue` + WAL | 是 | `workflow:qihu360Workspace`, 3 个 `metric:qihu360Workspace:*` | 工作流 + 计量 | 合并后的历史 `qihu360Proposal`/`qihu360Transfer` 仅保留别名说明 | T06 / T10 |
| `yunnanGridProposal` | 同上 | `YunnanGridProposalWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:yunnanGridProposal`, `metric:yunnanGridProposal:*` | 工作流 + 计量 | 未发射 `capabilityId` | T04 |
| `lawArticleRemarks` | 同上 | `LawRemarksWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:lawArticleRemarks`, `metric:lawArticleRemarks:*` | 工作流 + 计量 | 未发射 `capabilityId` | T05 |
| `mideaOaFeedback` | 同上 | `MideaOaFeedbackWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:mideaOaFeedback`, `metric:mideaOaFeedback:*` | 工作流 + 计量 | 未发射 `capabilityId` | T05 |
| `agentQuota` | 同上 | `AgentQuotaWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:agentQuota`, `metric:agentQuota:*` | 工作流 + 计量 | 未发射 `capabilityId` | T09 空态 |
| `monthlyReport` | 同上 | `MonthlyReportWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:monthlyReport`, 2 个 `metric:monthlyReport:*` | 工作流 + 计量 | 未发射 `capabilityId` | T04 |
| `publicationIntake` | 同上 | `PublicationIntakeWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:publicationIntake`, `metric:publicationIntake:default@v1` | 工作流 + 计量（若带 `assetNodeId`/`capabilityId` 可精确到解析器） | 生产 `stepId` 未绑定 `inspectPublicationPdfFirstPage` 节点 ID | **E2E 首选纵向样例** |
| `patent-annuity-verification` | 同上 | `PatentAnnuityWorkflowPage.vue` (`executeWorkflowAction` + `recordResult`) + WAL | 是 | `workflow:patent-annuity-verification`, 4 个 `metric:patent-annuity-verification:*` | 工作流 + 计量 | 年费专项另行提交，本轮不改动业务代码 | T04 |

## 2. 关键纵向样例核实

### 2.1 收文公布（`publicationIntake`）
- 真实静态图中存在 5 条可信展示边、6 个可见节点：`workflow:publicationIntake`、`external:pdfjs-dist/legacy/build/pdf.mjs`、`external:vue`、`parser:src/workflow/publication-intake-pdf.ts#base64ToUint8Array`、`parser:src/workflow/publication-intake-pdf.ts#inspectPublicationPdfFirstPage`、`metric:publicationIntake:default@v1`。
- 若线上事件仅携带自由文本 `stepId`，回放严格保持 `unmapped`（`no_exact_node_id`），在底部时间轴完整展示，**不猜测并点亮 PDF 解析器节点**。

### 2.2 海牙条件依赖（`hague`）
- 真实静态图存在 7 条展示边、8 个可见节点，包含唯一 HTTP 操作节点 `http:wipo-ehague:GET:/HagueEFilingWeb/protected/portfolioManager.xhtml`（`systemId: 'wipo-ehague'`）。
- **已修复映射别名**：`classifySystemFromHost` 现将 `hague.wipo.int` 精确映射为 `wipo-ehague`，与真实构建包 ID 100% 一致（已在 **T02** 真实落库链路中验证）。
- 条件依赖边（如 `offline-pdf`、`zip.js`）若无本次直接证据，绝不点亮。

### 2.3 PDF.js 多工作流共享（`external:pdfjs-dist/legacy/build/pdf.mjs`）
- `publicationIntake` 与 `hague` 均在静态图中引用 `pdfjs-dist`。回放通过 `buildOwnedGraphIndex(bundle, workflowNodeId)` 严格限制在当前工作流子图内，**共享资产仅点亮有本次证据的 owner，绝不跨工作流连带点亮**。

## 3. 结论边界
- 当前 21 个工作流中，17 个具备 `executeWorkflowAction` 显式运行采集链路，4 个内置系统工作流（`pct-reminder` / `pct-pengcheng` / `file-manage` / `filing-export`）当前仅具备页面访问/桥接网络事件。
- **严禁**将「21 个入口在探索图可见」表述为「21 条执行路径已在运行态完全还原」。

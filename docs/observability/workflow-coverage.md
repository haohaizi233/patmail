# 工作流遥测覆盖矩阵（动态注册表基准）

基准提交：`c740b536ec4e05bd72da0437a059a2178e1e1227`
门禁测试：`patmail-extension/tests/architecture/telemetry-coverage.test.ts`

| workflowId | 分类 | 业务单元 (`businessUnit`) | 运行方式 | 公共层接入 |
|---|---|---|---|---|
| `pct-reminder` | `mail-processing` | `mail_draft`（已核验提醒邮件） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `pct-pengcheng` | `mail-processing` | `mail_draft`（已核验专案邮件） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `file-manage` | `mail-processing` | `mail_draft`（已核验发文邮件） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `filing-export` | `data-analytics` | `export_row`（已导出递交记录） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `hague` | `patent-application` | `hague_draft`（已创建海牙草稿） | standalone | SDK Adapter |
| `jihua` | `customer-collaboration` | `uploaded_file`（已确认上传文件） | standalone | SDK Adapter |
| `billing` | `finance-billing` | `billing_record`（已校验请款记录） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `pctNotice` | `official-sync` | `official_notice`（已同步PCT官文） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `feeReduce` | `patent-application` | `fee_reduce_case`（已递交费减案件） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `mismatchCheck` | `quality-inspection` | `checked_file`（已筛查附件记录） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `geelyProposal` | `proposal-management` | `proposal_case`（已创建或核对提案） | standalone | SDK Adapter |
| `cmbTransfer` | `official-transfer` | `transfer_notice`（已规划招行官文） | standalone | SDK Adapter |
| `tclTransfer` | `official-transfer` | `transfer_notice`（已归档TCL官文） | standalone | SDK Adapter |
| `qihu360Transfer` | `official-transfer` | `transfer_notice`（已提交360官文） | standalone | SDK Adapter |
| `qihu360Proposal` | `proposal-management` | `proposal_case`（已创建360提案） | standalone | SDK Adapter |
| `yunnanGridProposal` | `proposal-management` | `proposal_case`（已创建云南电网立案） | standalone | SDK Adapter |
| `lawArticleRemarks` | `official-sync` | `remark_record`（已备注处理事项） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `mideaOaFeedback` | `customer-collaboration` | `feedback_case`（已提交美的OA反馈） | standalone | SDK Adapter |
| `agentQuota` | `data-analytics` | `report_record`（已统计代理额度记录） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `monthlyReport` | `data-analytics` | `report_file`（已生成大客户月报） | bridge | `createWorkflowBridge` + `WorkflowWal` |
| `publicationIntake` | `official-sync` | `publication_notice`（已识别公开著录） | standalone | SDK Adapter |

新增工作流若未在 `src/telemetry/adapters/workflow-coverage.ts` 中登记业务单元口径，CI 架构门禁测试 `telemetry-coverage.test.ts` 将直接失败。

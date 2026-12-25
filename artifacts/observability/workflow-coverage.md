# PatMail Workflow Observability Coverage (Registry-Driven)

- Git SHA: `94b74c8bfe99ca1223f1a5a19887d50c9e432ffc`
- Evidence SHA match: `true`
- Source: `buildWorkflowRegistry()` + `resolveTelemetryPlan()` (zero hardcoded workflow lists)
- Total registered workflows: **21**
- Static `executeWorkflowAction` integration: **21/21**
- Static `completionMode: 'explicit'`: **21/21**
- Static `recordResult()` / adapter integration: **21/21**
- Dynamic runtime verified (current SHA): **21/21**
- Dynamic measurement verified (current SHA): **21/21**
- Dynamic real-browser E2E verified (current SHA): **3/21**

| workflowId | kind | profile | unit (v) | explicitMode | recordResult | runtime | measurement | browserE2E | evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `pct-reminder` | catalog | mail-draft | `mail_draft` (v1) | true | true | verified | verified | unverified | ADAPTER-pct-reminder:production-adapter, RT-pct-reminder:dynamic-registry-integration, MS-pct-reminder:dynamic-registry-integration |
| `pct-pengcheng` | catalog | mail-draft | `mail_draft` (v1) | true | true | verified | verified | unverified | ADAPTER-pct-pengcheng:production-adapter, RT-pct-pengcheng:dynamic-registry-integration, MS-pct-pengcheng:dynamic-registry-integration |
| `file-manage` | catalog | mail-draft | `mail_draft` (v1) | true | true | verified | verified | unverified | ADAPTER-file-manage:production-adapter, RT-file-manage:dynamic-registry-integration, MS-file-manage:dynamic-registry-integration |
| `filing-export` | catalog | report-export | `export_row` (v1) | true | true | verified | verified | unverified | ADAPTER-filing-export:production-adapter, RT-filing-export:dynamic-registry-integration, MS-filing-export:dynamic-registry-integration |
| `hague` | standalone | mail-draft | `hague_draft` (v1) | true | true | verified | verified | verified | ADAPTER-hague:production-adapter, RT-hague:dynamic-registry-integration, MS-hague:dynamic-registry-integration, E2E-R13:transport-integration, E2E-R02:transport-integration, E2E-R03:transport-integration, E2E-R04:transport-integration, E2E-04:real-business-ui-e2e |
| `jihua` | standalone | file-upload | `uploaded_file` (v1) | true | true | verified | verified | unverified | ADAPTER-jihua:production-adapter, RT-jihua:dynamic-registry-integration, MS-jihua:dynamic-registry-integration |
| `billing` | standalone | validation | `billing_workbook` (v2) | true | true | verified | verified | verified | ADAPTER-billing:production-adapter, RT-billing:dynamic-registry-integration, MS-billing:dynamic-registry-integration, E2E-07:real-business-ui-e2e, E2E-01-02:real-business-ui-e2e, E2E-05:real-business-ui-e2e, E2E-06:real-business-ui-e2e |
| `pctNotice` | standalone | composite | `official_notice` (v1) | true | true | verified | verified | unverified | ADAPTER-pctNotice:production-adapter, RT-pctNotice:dynamic-registry-integration, MS-pctNotice:dynamic-registry-integration |
| `feeReduce` | standalone | business-submit | `fee_reduce_case` (v1) | true | true | verified | verified | unverified | ADAPTER-feeReduce:production-adapter, RT-feeReduce:dynamic-registry-integration, MS-feeReduce:dynamic-registry-integration |
| `mismatchCheck` | standalone | validation | `checked_file` (v1) | true | true | verified | verified | unverified | ADAPTER-mismatchCheck:production-adapter, RT-mismatchCheck:dynamic-registry-integration, MS-mismatchCheck:dynamic-registry-integration |
| `geelyProposal` | standalone | business-submit | `proposal_case` (v1) | true | true | verified | verified | unverified | ADAPTER-geelyProposal:production-adapter, RT-geelyProposal:dynamic-registry-integration, MS-geelyProposal:dynamic-registry-integration |
| `cmbTransfer` | standalone | transfer | `transfer_notice` (v1) | true | true | verified | verified | unverified | ADAPTER-cmbTransfer:production-adapter, RT-cmbTransfer:dynamic-registry-integration, MS-cmbTransfer:dynamic-registry-integration |
| `tclTransfer` | standalone | transfer | `transfer_notice` (v1) | true | true | verified | verified | unverified | ADAPTER-tclTransfer:production-adapter, RT-tclTransfer:dynamic-registry-integration, MS-tclTransfer:dynamic-registry-integration |
| `qihu360Transfer` | standalone | transfer | `transfer_notice` (v1) | true | true | verified | verified | unverified | ADAPTER-qihu360Transfer:production-adapter, RT-qihu360Transfer:dynamic-registry-integration, MS-qihu360Transfer:dynamic-registry-integration |
| `qihu360Proposal` | standalone | business-submit | `proposal_case` (v1) | true | true | verified | verified | unverified | ADAPTER-qihu360Proposal:production-adapter, RT-qihu360Proposal:dynamic-registry-integration, MS-qihu360Proposal:dynamic-registry-integration |
| `yunnanGridProposal` | standalone | business-submit | `proposal_case` (v1) | true | true | verified | verified | unverified | ADAPTER-yunnanGridProposal:production-adapter, RT-yunnanGridProposal:dynamic-registry-integration, MS-yunnanGridProposal:dynamic-registry-integration |
| `mideaOaFeedback` | standalone | business-submit | `feedback_case` (v1) | true | true | verified | verified | unverified | ADAPTER-mideaOaFeedback:production-adapter, RT-mideaOaFeedback:dynamic-registry-integration, MS-mideaOaFeedback:dynamic-registry-integration |
| `lawArticleRemarks` | standalone | business-submit | `remark_record` (v1) | true | true | verified | verified | unverified | ADAPTER-lawArticleRemarks:production-adapter, RT-lawArticleRemarks:dynamic-registry-integration, MS-lawArticleRemarks:dynamic-registry-integration |
| `agentQuota` | standalone | query | `report_record` (v1) | true | true | verified | verified | unverified | ADAPTER-agentQuota:production-adapter, RT-agentQuota:dynamic-registry-integration, MS-agentQuota:dynamic-registry-integration |
| `monthlyReport` | standalone | report-export | `monthly_report_file` (v2) | true | true | verified | verified | verified | ADAPTER-monthlyReport:production-adapter, RT-monthlyReport:dynamic-registry-integration, MS-monthlyReport:dynamic-registry-integration, E2E-03:real-business-ui-e2e |
| `publicationIntake` | standalone | document-recognition | `publication_notice` (v1) | true | true | verified | verified | unverified | ADAPTER-publicationIntake:production-adapter, RT-publicationIntake:dynamic-registry-integration, MS-publicationIntake:dynamic-registry-integration |

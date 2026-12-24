# 工作流业务计量目录（由注册中心自动生成）

> 本文件由 `patmail-extension/scripts/ci/generate-observability-coverage.mjs --catalog-doc` 从真实 `buildWorkflowRegistry()` 与 `resolveTelemetryPlan()` 动态生成，禁止手工维护固定数量列表。

- 生成基线 SHA: `6b545ec97e52039563d3d10b6efaed14f1c7ff86`
- 当前注册工作流总数: **21**

| workflowId | 名称 | 入口类型 | 运行模式 | 计量 Profile | 主业务单位 (版本) | 支持指标 (metricId → unit / 聚合 / 确认) | 运行验证 | 计量验证 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `pct-reminder` | PCT提醒 | catalog | bridge | `mail-draft` | `mail_draft` (v1) | `default` → `mail_draft` v1 (sum/not_applicable) | verified | verified |
| `pct-pengcheng` | PCT鹏城专案 | catalog | bridge | `mail-draft` | `mail_draft` (v1) | `default` → `mail_draft` v1 (sum/not_applicable) | verified | verified |
| `file-manage` | 文件管理 | catalog | bridge | `mail-draft` | `mail_draft` (v1) | `default` → `mail_draft` v1 (sum/not_applicable) | verified | verified |
| `filing-export` | 递交管理-已完成导出 | catalog | bridge | `report-export` | `export_row` (v1) | `default` → `export_row` v1 (sum/not_applicable) | verified | verified |
| `hague` | 海牙新申请 | tool | standalone | `mail-draft` | `hague_draft` (v1) | `hague_draft_save` → `hague_draft` v1 (distinct/external_confirmation)<br>`hague_case_review` → `hague_case` v1 (distinct/immediate) | verified | verified |
| `jihua` | 季华实验室-文件导入 | tool | standalone | `file-upload` | `uploaded_file` (v1) | `default` → `uploaded_file` v1 (sum/not_applicable) | verified | verified |
| `billing` | 请款 | tool | standalone | `validation` | `billing_workbook` (v2) | `workbook_export` → `billing_workbook` v2 (distinct/receipt_required)<br>`billing_fee_record` → `billing_record` v1 (sum/immediate) | verified | verified |
| `pctNotice` | PCT官文下载上传 | tool | bridge | `composite` | `official_notice` (v1) | `default` → `official_notice` v1 (sum/not_applicable) | verified | verified |
| `feeReduce` | 请求费用减缓 | tool | bridge | `business-submit` | `fee_reduce_case` (v1) | `default` → `fee_reduce_case` v1 (sum/not_applicable) | verified | verified |
| `mismatchCheck` | 货不对板筛查 | tool | bridge | `validation` | `checked_file` (v1) | `default` → `checked_file` v1 (sum/not_applicable) | verified | verified |
| `geelyProposal` | 吉利新建提案 | tool | standalone | `business-submit` | `proposal_case` (v1) | `default` → `proposal_case` v1 (sum/not_applicable) | verified | verified |
| `cmbTransfer` | 招商官文转文 | tool | standalone | `transfer` | `transfer_notice` (v1) | `default` → `transfer_notice` v1 (sum/not_applicable) | verified | verified |
| `tclTransfer` | TCL 官文上传 IPMS | tool | standalone | `transfer` | `transfer_notice` (v1) | `default` → `transfer_notice` v1 (sum/not_applicable) | verified | verified |
| `qihu360Transfer` | 360转文自动化 | tool | standalone | `transfer` | `transfer_notice` (v1) | `default` → `transfer_notice` v1 (sum/not_applicable) | verified | verified |
| `qihu360Proposal` | 360立案 | tool | standalone | `business-submit` | `proposal_case` (v1) | `default` → `proposal_case` v1 (sum/not_applicable) | verified | verified |
| `yunnanGridProposal` | 云南电网立案 | tool | standalone | `business-submit` | `proposal_case` (v1) | `default` → `proposal_case` v1 (sum/not_applicable) | verified | verified |
| `mideaOaFeedback` | 美的OA复审补正反馈 | tool | standalone | `business-submit` | `feedback_case` (v1) | `default` → `feedback_case` v1 (sum/not_applicable) | verified | verified |
| `lawArticleRemarks` | 引用法条自动备注 | tool | bridge | `business-submit` | `remark_record` (v1) | `default` → `remark_record` v1 (sum/not_applicable) | verified | verified |
| `agentQuota` | 代理人数据统计 | tool | bridge | `query` | `report_record` (v1) | `default` → `report_record` v1 (sum/not_applicable) | verified | verified |
| `monthlyReport` | 大客户月度报表 | tool | standalone | `report-export` | `monthly_report_file` (v2) | `monthly_report_file` → `monthly_report_file` v2 (distinct/immediate)<br>`monthly_data_task` → `monthly_report_task` v2 (distinct/immediate) | verified | verified |
| `publicationIntake` | 收文公布 | tool | standalone | `document-recognition` | `publication_notice` (v1) | `default` → `publication_notice` v1 (sum/not_applicable) | verified | verified |

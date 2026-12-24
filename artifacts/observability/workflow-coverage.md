# PatMail Workflow Observability Coverage (Registry-Driven)

- Git SHA: `8ae81313`
- Source: `buildWorkflowRegistry()` (no hardcoded workflow lists)
- Total registered workflows: **21**
- Static `executeWorkflowAction` integration: **21/21**
- Static `completionMode: 'explicit'`: **21/21**
- Static `recordResult()` integration present: **21/21**
- Dynamic runtime verified (current SHA): **0/21**
- Dynamic measurement verified (current SHA): **0/21**
- Dynamic real-browser E2E verified (current SHA): **1/21**

| workflowId | kind | profile | explicitMode | recordResultPresent | runtime | measurement | browserE2E | evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `pct-reminder` | catalog | generic | true | true | unverified | unverified | unverified | - |
| `pct-pengcheng` | catalog | generic | true | true | unverified | unverified | unverified | - |
| `file-manage` | catalog | generic | true | true | unverified | unverified | unverified | - |
| `filing-export` | catalog | generic | true | true | unverified | unverified | unverified | - |
| `hague` | standalone | generic | true | true | unverified | unverified | verified | E2E-R13:real-browser, E2E-R02:real-browser |
| `jihua` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `billing` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `pctNotice` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `feeReduce` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `mismatchCheck` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `geelyProposal` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `cmbTransfer` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `tclTransfer` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `qihu360Transfer` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `qihu360Proposal` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `yunnanGridProposal` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `mideaOaFeedback` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `lawArticleRemarks` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `agentQuota` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `monthlyReport` | standalone | generic | true | true | unverified | unverified | unverified | - |
| `publicationIntake` | standalone | generic | true | true | unverified | unverified | unverified | - |

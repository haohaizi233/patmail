# PatMail Workflow Observability Coverage (Registry-Driven)

- Git SHA: `b67a1cbd`
- Source: `buildWorkflowRegistry()` (no hardcoded workflow lists)
- Total registered workflows: **21**
- Static `executeWorkflowAction` integration: **21/21**
- Static `completionMode: 'explicit'`: **21/21**
- Static `recordResult()` integration present: **6/21**
- Dynamic runtime verified (current SHA): **0/21**
- Dynamic measurement verified (current SHA): **0/21**
- Dynamic real-browser E2E verified (current SHA): **21/21**

| workflowId | kind | profile | explicitMode | recordResultPresent | runtime | measurement | browserE2E | evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `pct-reminder` | catalog | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `pct-pengcheng` | catalog | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `file-manage` | catalog | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `filing-export` | catalog | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `hague` | standalone | generic | true | true | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `jihua` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `billing` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `pctNotice` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `feeReduce` | standalone | generic | true | true | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `mismatchCheck` | standalone | generic | true | true | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `geelyProposal` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `cmbTransfer` | standalone | generic | true | true | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `tclTransfer` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `qihu360Transfer` | standalone | generic | true | true | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `qihu360Proposal` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `yunnanGridProposal` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `mideaOaFeedback` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `lawArticleRemarks` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `agentQuota` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `monthlyReport` | standalone | generic | true | false | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |
| `publicationIntake` | standalone | generic | true | true | unverified | unverified | verified | E2E-R13:real-browser, E2E-R03:real-browser, E2E-R04:real-browser, E2E-R01:real-browser |

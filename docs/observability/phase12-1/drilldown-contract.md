# PatMail Phase 12.1 Drilldown & Filter Contract

All filters synchronize with Vue Router hash query parameters (`from`, `to`, `preset`, `comparison`, `granularity`, `workflowId`, `departmentId`, `installationId`, `extensionVersion`, `category`, `status`, `completeness`, `runGroup`), preserving state across page refreshes, drilldowns, and browser Back/Forward navigation.

| Source | Action | Target Route & Query |
|---|---|---|
| Overview KPI `有效执行次数` | Click | `#/runs?runGroup=counted&...inherited` |
| Overview KPI `活跃工作流` | Click | `#/workflows?...inherited` |
| Overview KPI `完整完成率` | Click | `#/runs?runGroup=counted&status=success&...inherited` |
| Overview KPI `预计节省工时` | Click | `#/baselines?...inherited` |
| Overview Trend Chart | Click date point | `#/runs?runGroup=counted&from=<day>&to=<day>` |
| Overview Outcome Distribution | Click slice | `#/runs?runGroup=counted&status=<mapped>` |
| Overview Workflow Ranking | Click row | `#/workflows/<workflowId>?...inherited` |
| Workflow Efficiency Table / Scatter | Click row / bubble | `#/workflows/<workflowId>?...inherited` |
| Workflow Runs Table | Click row | `#/trace/<installationId>/<runId>` (composite key) |
| Error Analytics Sample Run | Click run button | `#/trace/<installationId>/<runId>` (exact fingerprint only) |

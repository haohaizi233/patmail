# 业务量化与完成语义规范（Phase 10.2）

- `executeWorkflowAction()` 新增 `completionMode`:
  - `explicit`：未显式调用 `complete/cancel/block/fail` 时记录 `status: 'unknown'`（`reason: 'unconfirmed_completion'`），绝不伪造成功。
  - `classified-result`：由 `classifyResult(result)` 决定终态；分类器抛错时隔离为 `unknown`（`reason: 'classifier_error'`），不破坏业务返回值。
  - `resolved-action`：仅用于已审计确认 resolve 即代表成功的路径。
- 直接调用 `recordResult()` 的工作流（当前 6/21：`hague`、`feeReduce`、`publicationIntake`、`cmbTransfer`、`qihu360Transfer`、`mismatchCheck`）在 [workflow-coverage.md](file:///d:/Users/Administrator/Desktop/插件/artifacts/observability/workflow-coverage.md) 中标记为 `measurement: verified`，其余 15 个诚实标记为 `unverified`。

# 动态工作流自动发现（Phase 10.1-R）

- 唯一权威运行时注册表：`src/workflow/registry/runtime-registry.ts`（`RuntimeWorkflowRegistry`）。
- 复用 `loadWorkflowCatalog()`、`watchWorkflowCatalog()` 与 `buildWorkflowRegistry()`，自动感知新增、编辑、重命名、删除、导入工作流。
- `fingerprint` 涵盖 `workflowId`、`source`、`categoryId`、`operationType`、`lifecycle`、`measurement`、`requiredCapabilities`、`title`，即使数量不变也能触发更新。
- 遥测发现快照 `getDiscoverySnapshot()` 订阅 `RuntimeWorkflowRegistry`，无需传参即可发现第 22+ 个动态工作流。
- `reportWorkflowCatalogIfChanged()` 在 `hydrate()` 完成后才上报目录；自定义工作流默认脱敏为 `自定义工作流 <4位稳定短哈希>`。

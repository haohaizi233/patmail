# Phase 10.1-R 工作流覆盖报告

机器可读报告见 `artifacts/observability/workflow-coverage.json`（动态读取真实注册表，共 21 个内置工作流：4 个目录工作流 + 17 个独立工具型工作流）。

- **直接使用 `createWorkflowTelemetrySession` 的业务页面**：改造前 **18**（17 独立 + `WorkflowPage.vue`）→ 改造后 **0**。
- **全部 17 个独立页面**：已全部迁移至 `workflow/runtime/execution-runtime.ts` 的 `executeWorkflowAction()`。
- **`WorkflowPage.vue`**：已迁移至 `recordWorkflowVisit()`。
- **`capabilities/runtime.ts`**：已迁移至 `executeWorkflowAction()`。
- **生命周期观察器注册**：`background/index.ts` 与 `app/main.ts` 均幂等调用 `ensureTelemetryLifecycleObserver()`。
- **架构门禁**：`tests/architecture/telemetry-coverage.test.ts`、`tests/architecture/telemetry-boundaries.test.ts`、`architecture-check.mjs`（773 文件 / 2498 边 / 0 循环依赖 / 0 硬错误）。

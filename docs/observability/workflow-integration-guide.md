# 新增工作流接入指南（Phase 10.1-R）

## 1. 新增普通工作流（通过工作台保存）
只需调用 `saveWorkflowCatalog()` 保存包含唯一 `id`、步骤（如需指定能力，使用 `extra-step-*` 并设置 `capabilityId`）与可选 `measurement` 描述的工作流。无需修改任何遥测或上传代码。

## 2. 新增独立工作流页面
使用 `src/workflow/runtime/execution-runtime.ts` 的 `executeWorkflowAction`：

```ts
import { executeWorkflowAction } from '../../workflow/runtime/execution-runtime'

await executeWorkflowAction({
  workflowId: 'myNewWorkflow',
  action: async handle => {
    const res = await runMyBusiness()
    handle.recordResult({ resultStatus: 'verified', count: res.newlySaved })
    handle.complete({ status: res.failed > 0 ? 'partial_success' : 'success' })
  },
})
```

## 3. 常见问题
- **如何复用已有量化模型？** 在 `metadata.ts` 或自定义工作流的 `measurement.profile` 中填写 `query`、`file-upload`、`file-download`、`document-recognition`、`mail-draft`、`business-submit`、`report-export`、`validation`、`transfer` 或 `composite`。
- **何时需要新增 Profile？** 仅当现有 11 个内置模型无法表达新的结果状态映射时，在 `src/telemetry/profiles/registry.ts` 新增声明式 Profile。
- **如何确认不会重复记账？** 仅调用 `executeWorkflowAction`，不要在页面里再引入 `createWorkflowTelemetrySession`。每次运行拥有独立 `runId` 且保证最多一个终态事件。
- **如何确认不需要改上传模块？** 上传调度器只消费 IndexedDB Outbox 中的标准 `TelemetryEventV1`，不包含任何 `workflowId` 枚举。
- **如何排查自定义工作流未被发现？** 检查 `saveWorkflowCatalog()` 是否保存成功、步骤 `id` 是否满足 `/^extra-step-[a-z0-9-]{1,24}$/`、以及 `getRuntimeWorkflowRegistry().isHydrated()` 是否为 `true`。

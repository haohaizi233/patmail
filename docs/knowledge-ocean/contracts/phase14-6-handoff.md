# Phase 14.6 知识海洋 → 原工作流编辑器可复核临时交接契约

> 状态：已实现（默认关闭，仅受控开启）  
> 基线提交：`a51064234b5281b2e3e70241af28ae0f81318e34`

## 1. 语义边界与五态区分

Phase 14.6 将知识海洋「只读组合预演」中的纯函数能力草稿，经人工核对后映射为原工作流编辑器中的一个**独立、仅内存、临时编辑草稿**。界面与契约严格区分以下五个状态，禁止混淆：

| 状态项 | Phase 14.6 值与含义 |
| --- | --- |
| 已通过结构检查 | 由 `handoff-proposal.ts` 与 `validate-and-map-handoff.ts` 复用 `assessCompositionDraft` + `evaluateTargetBinding` 严格判定；不依赖旧 `compiler.ts` 宽松检查 |
| 待人工核对 | 存在字段证据不足、动态字段名或人工确认提示时必须显式展示为「待人工核对」 |
| 可打开临时编辑 | 仅当 `steps.length > 0`、`blockingCount === 0`、且用户显式勾选确认复选框后成立 |
| 已保存 | **否**（Phase 14.6 禁止保存到工作流目录、`recovery.put`、`localStorage`、`IndexedDB`、`chrome.storage`、URL、剪贴板或遥测） |
| 可执行 | **否**（`executionAllowed: false` 恒定为 `false`；编辑器临时模式下隐藏运行面板、JSON 高级模式、保存、复制和套用模板） |

## 2. 功能开关与回滚

- 默认开关常量（位于 `patmail-extension/src/knowledge-ocean/explorer-gate.ts`）：
  - `KNOWLEDGE_OCEAN_COMPOSITION_ENABLED = false`
  - `KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED = false`
  - `KNOWLEDGE_OCEAN_HANDOFF_ENABLED = false`
- 启用条件：`isKnowledgeOceanHandoffEnabled()` 同时要求探索器与组合预演开关均开启，且禁用键（`patmail.knowledgeOcean.handoff.disabled = '1'`）优先级高于启用键（`patmail.knowledgeOcean.handoff.enabled = '1'`）；存储访问抛错时 fail-closed 返回 `false`。
- 回滚方式：设置 `localStorage.setItem('patmail.knowledgeOcean.handoff.disabled', '1')`，或在代码层保持 `KNOWLEDGE_OCEAN_HANDOFF_ENABLED = false`；已打开的临时会话将在 `storage` 事件或下次提交时立即清空。

## 3. v1 提案与校验约束

1. **能力范围（v1）**：仅允许 `operationType === 'pure'`、`maturity !== 'restricted'`、`requiredContext.length === 0`、`requiredPermissions.length === 0` 的能力。
2. **绑定来源（v1）**：仅允许 `const`、`input`、`step`。显式拒绝 `variable`、`context`、`template` 与未知来源。
3. **安全常量与体积限制**：
   - `HANDOFF_LIMITS`: `maxSteps = 32`、`maxBindings = 128`、`maxInputs = 32`、`maxBytes = 262144`（256 KiB）、`maxConstDepth = 4`、`maxConstStringLength = 256`。
   - 拒绝 `__proto__` / `constructor` / `prototype` 键，拒绝凭证、Cookie、邮箱、绝对路径、带查询参数的 URL、长十六进制/JWT 等疑似敏感值。
4. **严格双射与语义等价**：
   - `validateAndMapHandoff()` 忽略所有上游自声明字段（如 `executionAllowed`、`saved`、`canOpenTempEditor`、`readiness`），从权威 `CAPABILITY_DEFINITIONS` 重新解析。
   - 建立 `sourceToEditorStepId` / `editorToSourceStepId` 严格双射，使用非系统临时 ID（`ko-temp-*`），并通过 `verifyHandoffSemanticEquivalence()` 校验步骤顺序、能力版本与绑定值完全等价。
   - 旧 `compileWorkflowDefinition(..., { allowWrite: false, availableContext: new Set() })` 仅作辅助诊断，绝不用于放行或授予可执行权限。
5. **会话与持久化隔离（A3）**：
   - `WorkflowPage.vue` 将临时会话存放在独立内存 `ref`（`handoffSession`）中，不触碰 `draft`、`selectedId`、`dirty`、`rememberedViews`、`rememberedSteps` 或 `catalog`。
   - `deskState()` 在 `screen === 'explore'` 时映射为 `draft.value ? 'flow' : 'sea'`，防止进入知识海洋或临时编辑器覆盖普通工作流草稿。
   - `workspaceOperatorId` 变化、`patmail_telemetry_scope_epoch_v1` 变更、或交接开关关闭时，**无确认弹窗立即清空**临时会话并递增 `handoffScopeEpoch`。

## 4. A0/A1/A2 基线缺陷修复记录

- **A0**：`KnowledgeOceanExplorer.vue` 的 `isCompositionDirty()` 改为复用 `hasEffectiveCompositionContent(draft)`（涵盖 `steps > 0 || inputs > 0 || variables > 0`），两处加载失败「返回工作台」按钮均改为走 `requestExitComposition('workbench')`。
- **A1**：针对旧 `compiler.ts` 在 `inputs=[]` 时跳过未声明输入检查并返回 `runnable: true` 的行为，交接层在调用辅助编译前执行严格输入声明校验并阻断。
- **A2**：针对旧 `compiler.ts` 不校验步骤输出到目标参数类型（如 `total: integer -> records: array`）并返回 `runnable: true` 的行为，交接层先由 `assessCompositionDraft` + `evaluateTargetBinding` 严格阻断。

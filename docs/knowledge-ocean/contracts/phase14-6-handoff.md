# Phase 14.6 知识海洋 → 原工作流编辑器可复核临时交接契约

> 状态：已实现（默认关闭，仅受控开启；已包含 Phase 14.6-R2 收尾加固）  
> 基线提交：`a7b1ded7b5f9b6d995c407e24d89e155e2e716b4`（基于 `14.6-A..D` 与 `14.6-R`）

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
- 回滚方式：设置 `localStorage.setItem('patmail.knowledgeOcean.handoff.disabled', '1')`，或在代码层保持 `KNOWLEDGE_OCEAN_HANDOFF_ENABLED = false`。
- 开关失效同步语义（R2-07）：
  - **同页调用设置函数**（`setKnowledgeOceanHandoffEnabled` / `setKnowledgeOceanCompositionEnabled` / `setKnowledgeOceanExplorerEnabled`）：通过 `notifyKnowledgeOceanGateChange()` 触发 `patmail:knowledge-ocean-gate-change` 自定义事件（无 DOM 环境回退内存 `Set` 订阅），同页立即生效并无确认清空临时会话。
  - **跨标签页修改存储**：通过 `window` 的 `storage` 事件监听即时失效。
  - **开发者手动执行 `localStorage.setItem(...)`**：浏览器不会向当前页面自身派发 `storage` 事件；手动写入需刷新页面、派发 `patmail:knowledge-ocean-gate-change` 或 `storage` 事件，或在下次操作触发开关读取时生效。

## 3. v1 提案与校验约束

1. **能力范围（v1）**：仅允许 `operationType === 'pure'`、`maturity !== 'restricted'`、`requiredContext.length === 0`、`requiredPermissions.length === 0` 的能力。
2. **绑定来源（v1）**：仅允许 `const`、`input`、`step`。显式拒绝 `variable`、`context`、`template` 与未知来源。
3. **安全常量与体积限制**：
   - `HANDOFF_LIMITS`: `maxSteps = 32`、`maxBindings = 128`、`maxInputs = 32`、`maxBytes = 262144`（256 KiB，按 **UTF-8 实际字节**计量：`measureUtf8ByteLength` / `measureSerializedJsonUtf8Bytes`，基于 `TextEncoder` 与纯 JS 代理对回退，不依赖 Node `Buffer`）、`maxConstDepth = 4`、`maxConstStringLength = 256`。
   - 接收端在处理/过滤任何字段之前先对原始载荷执行 UTF-8 体积校验与递归深度/原型链检查（上限 12 层，拒绝循环引用、`__proto__` / `constructor` / `prototype` 键），错误信息禁止回显完整载荷。
   - 严格校验必需信封字段的存在性与精确类型：`schemaVersion`、`rulesVersion`、`catalogSignature`、`scopeToken`、`sourceRevision`（非负安全整数，禁止回退为 `0`），当宿主预期 `graphContentId` 时不可省略；拒绝非布尔 `required`、非字符串 `label`、含非字符串元素的 `itemFields`、非布尔 `itemFieldsComplete`、非对象/非数组输出键的 `declaredOutputItemFields`。
   - 拒绝凭证、Cookie、邮箱、绝对路径、带查询参数的 URL、长十六进制/JWT 等疑似敏感值。
4. **严格双射、内容摘要与宿主一次性审阅凭据（R2-04 / R2-05）**：
   - `HandoffProposal` 携带基于规范化内容计算的 `contentDigest`（排除 `selectedSourceStepId`，因此同一份已审阅内容内切换定位不重置勾选，内容/规则/目录/图谱/作用域/修订变化立即重置勾选）。
   - `WorkflowPage.vue` 通过 `createHandoffReviewAuthority()` 在宿主侧登记一次性内存审阅凭据，提交时核对开关、宿主 `hostEpoch`、凭据未消费与权威上下文；成功后立即消费凭据，禁止重复提交或迟到回调覆盖已编辑会话。
   - `validateAndMapHandoff()` 忽略所有上游自声明字段（如 `executionAllowed`、`saved`、`canOpenTempEditor`、`readiness`），从权威 `CAPABILITY_DEFINITIONS` 重新解析。
   - 建立 `sourceToEditorStepId` / `editorToSourceStepId` 严格双射（仅覆盖初始源图步骤），使用非系统临时 ID（`ko-temp-*`），并通过 `verifyHandoffSemanticEquivalence()` 校验步骤顺序、能力版本、绑定值及 `declaredOutputItemFields` 映射完全等价。
   - 旧 `compileWorkflowDefinition(..., { allowWrite: false, availableContext: new Set() })` 仅作辅助诊断，绝不用于放行或授予可执行权限。
5. **会话内单调不复用身份、断链保留与权威输入模型（R2-01 / R2-02 / R2-03）**：
   - 临时会话通过 `src/app/workflow-handoff/session-commands.ts` 的纯命令维护：`nextStepSeq` + `issuedStepIds` + `removedStepTombstones` 保证会话内步骤 ID 单调递增且永不复用。
   - 新建本地步骤标记为 `origin = 'local'`，不写入 `sourceToEditorStepId` / `editorToSourceStepId`。
   - 删除上游步骤前展示所有受影响消费者预览（取消不变更状态与 `dirty`）；确认删除后将下游绑定主动解绑并记录 `brokenBindingsByStepId`（必填和可选参数均保留断链提示，不用默认值替代，不自动改接），旧 ID 记录于墓碑表且不再参与活动绑定解析。
   - 临时模式下 `WorkflowCapabilityEditor.vue` 禁止通过 `v-model` 直接改写嵌套 `workflow.inputs`；`session.inputs` 为权威声明模型，`workflow.inputs` 由 `projectWorkflowInputsFromEvidence()` 投影产生。输入从 `array` 切换为非数组时清空原 `itemFields` 与 `itemFieldsComplete`（切回数组从 `unknown` 开始）；行内字段完整性显式区分 `unknown`（字段未知）/ `partial`（仅部分已知）/ `complete`（明确完整集合）。
   - 步骤输出字段声明深拷贝保存在 `declaredOutputItemFieldsByStepId`（按 `editorStepId` 索引，与输入字段和派生 `fieldEvidence` 分离）；无修改连续调用 `reassessHandoffSession()` 严格幂等。
6. **会话与持久化隔离（A3 / R2-07 / R2-08）**：
   - `WorkflowPage.vue` 将临时会话存放在独立内存 `ref`（`handoffSession`）中，不触碰 `draft`、`selectedId`、`dirty`、`rememberedViews`、`rememberedSteps` 或 `catalog`。
   - `WorkflowPage.vue` 的 `deskState()` 直接复用纯函数 `buildWorkflowDeskSnapshot()`（位于 `src/app/pages/workflow-desk-snapshot.ts`），在 `screen === 'explore'` 时映射为 `draft ? 'flow' : 'sea'`，防止进入知识海洋或临时编辑器覆盖普通工作流草稿。
   - `workspaceOperatorId` 变化、`patmail_telemetry_scope_epoch_v1` 变更、路由离开 `/workflow`、或交接开关关闭（同页通知/跨页 `storage`）时，**无确认弹窗立即清空**临时会话与审阅凭据并递增 `handoffScopeEpoch`。

## 4. A0/A1/A2 基线缺陷修复记录

- **A0**：`KnowledgeOceanExplorer.vue` 的 `isCompositionDirty()` 改为复用 `hasEffectiveCompositionContent(draft)`（涵盖 `steps > 0 || inputs > 0 || variables > 0`），两处加载失败「返回工作台」按钮均改为走 `requestExitComposition('workbench')`。
- **A1**：针对旧 `compiler.ts` 在 `inputs=[]` 时跳过未声明输入检查并返回 `runnable: true` 的行为，交接层在调用辅助编译前执行严格输入声明校验并阻断。
- **A2**：针对旧 `compiler.ts` 不校验步骤输出到目标参数类型（如 `total: integer -> records: array`）并返回 `runnable: true` 的行为，交接层先由 `assessCompositionDraft` + `evaluateTargetBinding` 严格阻断。

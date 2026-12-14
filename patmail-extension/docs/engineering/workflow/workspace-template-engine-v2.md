# Workspace Template Engine V2 架构规范

## 1. 架构总览

Workspace Template Engine V2 将工作台布局从“一次性静态拷贝”升级为“**系统模板定义默认规则，用户偏好定义个性化覆盖，最终工作台由纯函数解析器实时计算**”的三层模型：

```mermaid
flowchart TB
  R["WorkflowRegistry（单一元数据事实来源）"] --> M["resolveTemplateMatch() + Customer Factory"]
  T["System / Custom Dynamic Template"] --> M
  M --> L1["L1: 模板默认布局 & 规则基线"]
  L2["L2: WorkspaceTemplateBinding（绑定关系与更新策略）"] --> Res["resolveWorkspace() 纯函数解析器"]
  L1 --> Res
  L3["L3: WorkspaceUserOverrides（三态个性化覆盖）"] --> Res
  Res --> UI["useResolvedWorkspace() -> WorkflowCenter.vue"]
  UI -->|交互保护队列| Drag["拖拽/编辑互斥与 Web Locks 提交"]
```

## 2. 统一业务元数据与分类治理

- **稳定岗位 ID (`WorkflowRoleId`)**：`domestic-process`、`international-process`、`customer-specialist`、`finance`、`custom`，与中文展示名称解耦（定义于 `src/workflow/registry/taxonomy.ts`）。
- **客户注册表 (`WORKFLOW_CUSTOMER_REGISTRY`)**：统一维护客户 ID、展示名称、EASY 客户实体 ID 映射与别名。
- **元数据单一事实来源 (`SYSTEM_METADATA`)**：每个系统工作流维护 `roleIds`、`customerIds`、`categoryId`、`recommendation`（`priority`、`defaultPinForRoleIds`、`defaultPinForCustomerIds`、`lifecycle`），不再在模板中手工维护重复的工作流 ID 清单。

## 3. 声明式动态规则与匹配语义

规则匹配引擎（`src/workflow/templates/matcher.ts`）采用确定性优先级：

1. **生命周期限制**：`disabled` / `deprecated` 工作流直接排除并记录 `excludedBy: lifecycle:*`。
2. **明确排除 (`excludeWorkflowIds`)**：记录 `excludedBy: rule:excludeWorkflowIds`。
3. **明确包含 (`includeWorkflowIds`)**：绕过维度条件直接匹配。
4. **声明式维度匹配**：同维度 OR、跨维度 AND；空规则且未设置 `matchAll: true` 时不匹配任何工作流。
5. **默认置顶策略**：优先使用 `rules.pinnedWorkflowIds`，否则按 `recommendation.defaultPinForRoleIds` / `defaultPinForCustomerIds` 与 `priority` 降序选出默认快捷区。

## 4. 客户专案模板工厂

`buildCustomerTemplate(customerId, registry)` 与 `buildAllCustomerTemplates(registry)`（`src/workflow/templates/customer-factory.ts`）根据客户注册表与工作流元数据自动生成确定性模板（如 `sys-customer-qihu360`、`sys-customer-geely`、`sys-customer-midea`），无有效工作流的客户不生成空模板。

## 5. 三态用户覆盖与三方合并

```mermaid
flowchart LR
  Base["Base（上次应用基线）"] --> Diff["computeWorkspaceUpdateDiff()"]
  Remote["Remote（最新模板计算结果）"] --> Diff
  Local["Local（三态 UserOverrides）"] --> Reconcile["reconcileWorkspaceLayout()"]
  Remote --> Reconcile
  Reconcile --> Out["EffectiveLayout"]
```

- **置顶三态**：`pinnedAdditions` 与 `pinnedRemovals`。用户主动取消置顶记录在 `pinnedRemovals`，模板升级不会再次强行置顶。
- **隐藏三态**：`hiddenWorkflowIds` 与 `explicitlyVisibleWorkflowIds`；分类同理。
- **排序优先级**：用户自定义顺序 → 模板优先级 → 业务默认顺序 → 稳定 ID。新增工作流追加到合理位置，不打乱历史卡片顺序。

## 6. 更新策略与动态热更新生命周期

- **智能跟随 (`follow`)**：自动接收符合规则的新工作流与新分类，保留用户全部覆盖项。
- **手动确认 (`manual`)**：检测到基线变化时生成 `WorkspaceUpdateDiff` 与非阻塞更新提示，由用户确认接受或暂缓。
- **冻结工作台 (`frozen`)**：锁定当前模板基线快照，不随模板规则自动增减成员，可随时恢复动态跟随。
- **拖拽/编辑保护**：`useResolvedWorkspace()` 在用户拖拽或编辑期间冻结后台布局变更至待处理队列，避免中断交互。

## 7. V1 → V2 无损迁移与回滚

- `migrateWorkspacePreferencesV1ToV2()`（`src/workflow/preferences/migration.ts`）将中文岗位名称与 `客户专案人员:<id>` 映射为稳定模板 ID，保守保留全部已有排序、置顶、隐藏与收藏记录。
- `ensurePreferencesMigrated()` 在 `navigator.locks` 保护下执行一次性备份（`patmail.workspacePreferences.v1.backup.<scope>`）并原子写入 V2 结构；存储失败时不标记迁移完成。
- 每次模板应用或确认更新前均保存 `lastRollbackSnapshot`，支持一键回退至上次布局与绑定状态。

## 8. 模板导入导出格式

`docs/schemas/patmail-workspace-template.schema.json` 同时兼容 `schemaVersion: 1` 与 `schemaVersion: 2`，支持导出规则优先的动态模板（可选附带 `snapshotLayout`）、静态快照、个人配置快照与批量模板包，继续执行敏感字段扫描、体积限制与原型污染防护。

## 9. 新增工作流接入规范

1. 在 `src/workflow/registry/metadata.ts` 的 `SYSTEM_METADATA` 中登记 `categoryId`、`operationType`、`roleIds`、`customerIds` 及 `recommendation`。
2. 无需修改 `src/workflow/templates/registry.ts` 中的岗位模板清单。
3. 运行 `pnpm architecture:check` 与 `pnpm test` 验证元数据完整性与模板匹配结果。

# PatMail 知识海洋 · Phase 14.5 / 14.5-R 只读能力组合预演契约

- **规则版本**：`14.5.0-composition-v1`（Phase 14.5-R 加固版）
- **真源绑定**：`patmail-extension/src/workflow/capabilities/registry.ts`（`CAPABILITY_DEFINITIONS`）。预演不维护第二套固定能力目录，不回写 `v2` 图谱 `projection`、`layout`、`proofStore` 或 `membershipLinks`。
- **默认开关**：默认关闭（`KNOWLEDGE_OCEAN_COMPOSITION_ENABLED = false`）。
  - 显式启用：`localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')`
  - 独立禁用（优先级高于启用）：`localStorage.setItem('patmail.knowledgeOcean.composition.disabled', '1')`
  - 总开关禁用（优先级最高）：`localStorage.setItem('patmail.knowledgeOcean.disabled', '1')`
  - 存储不可用或读取抛错时按关闭处理。

## 兼容矩阵与统一字段证据规则（R02）

唯一纯函数判定入口位于 `patmail-extension/src/knowledge-ocean/composition/field-evidence.ts`（`resolveBindingFieldEvidence` / `evaluateTargetBinding`），同时供 `validator.ts`、`candidates.ts`、`overlay.ts` 及所有 UI 连接入口复用。

| 源类型 | 目标类型 | 容器兼容性 | 说明 |
|---|---|---|---|
| `T` | `T` | `match` | 精确匹配（`array → array` 容器层匹配与字段可信度独立：未声明行内字段或仅含无关字段如 `otherOnly` 时 `review = 'needs_review'`） |
| `integer` | `number` | `match`（单向拓宽） | 输出 `SAFE_TYPE_WIDENING` 信息提示 |
| `enum` | `string` | `match`（单向拓宽） | 输出 `SAFE_TYPE_WIDENING` 信息提示 |
| `array` | `multi-select` | `unknown` | 需人工核对选项集合 |
| `date` | `string` | `unknown` | 需人工核对日期格式 |
| 其余不同类型 | — | `mismatch` | 阻断确认（如 `parse.total → filter.records`、`tableText:string → filter.records:array`） |

- **全来源统一**：`input`、`variable`、`step`、`const`、`context`、`template` 与未知来源均走同一套 `FieldEvidence` + `evaluateTargetBinding`。
- **行内字段规则唯一真源**（`resolveRequiredRowFields`）：
  - `data.filter-records.records`：`field` 为静态常量时取该键，否则默认 `status`；非静态常量时保持 `needs_review`。
  - `data.deduplicate-records.records`：`keyField` 为静态常量时取该键，否则默认 `caseVolume`；非静态常量时保持 `needs_review`。
  - `file.extract-wenhao.records`：`fileName`、`caseVolume`、`customerVolume`。
- **完整性语义**：未声明完整性或 `partial` 仅产生 `UNCONFIRMED_ARRAY_ITEM_FIELDS`（`needs_review`）；仅显式封闭 `itemFieldsComplete: true` 且缺失必需字段时产生 `MISSING_REQUIRED_ROW_FIELD`（阻断）。
- **禁止推断**：绝不从 `rawText: string` 推断解析后存在 `status` 或 `caseVolume`；嵌套路径（如 `meta.status`）和未知输出保持 `needs_review`。

## 身份、历史与安全移动/删除模型（R01、R05、R06）

- **单调不回收步骤实例 ID**：`DraftState` 维护 `revision`、`nextStepSeq`、`issuedStepIds`（跨删除、撤销、重做与新分支只增不减）。删除 `parse-table-2` 后再复制 `parse-table-1` 必得新 ID（如 `parse-table-3`），旧消费者绝不会自动重连到新副本。
- **失效上游显式语义**：删除被引用步骤时保留消费端的 `brokenBindings` 元数据并触发 `MISSING_UPSTREAM_STEP`；`overlay.ts` 将失效引用独立放入 `brokenLinks`（标记 `isBroken: true`、`compatibility: 'mismatch'`、`review: 'blocked'`），绝不计入有效 `links`。
- **原子单命令历史**：`addStepAndBind` 在候选副本上完成校验与绑定后仅提交 **1 条** 历史快照；失败时 0 副作用、0 孤立步骤。一次「撤销」即可从 `4 步 3 线` 完整回退到 `3 步 2 线` 并恢复原选中步骤。
- **移动与删除预告**：
  - `previewMoveStep` / `moveDraftStep` 在提交前同时检查上游依赖与下游引用；非法移动直接拒绝（`ILLEGAL_STEP_ORDER`）并给出依赖名称与可行范围，按钮与键盘（`Alt+ArrowLeft` / `Alt+ArrowRight`）共用同一入口。
  - `previewRemoveStep` 在删除被引用步骤前展示受影响步骤与具体参数并要求确认；取消保持草稿与历史不变；删除后自动选中存活邻居。
- **边界上限**：默认最多 `32` 步、`128` 条绑定（到达上限时覆盖已有绑定不消耗额外额度）、`50` 条撤销/重做历史。

## 统一确认状态机、退出与路径可读性（R03、R04、R07、R08）

- **四入口统一**：推荐卡、试连下拉、输入绑定按钮（`绑 <input>`）与键盘触发全部经由 `PendingBindingProposal` / `verifyPendingProposal`（携带 `draftRevision`、`originalBindingSignature`）。试连点击不改草稿；已有绑定须显式确认替换（并提示跳过的中介步骤）；同源绑定为 no-op（0 历史）；类型冲突/过期提案直接拒绝且保留原连线。
- **瞬态清理与退出**：
  - Inspector 瞬态（`trialError`、`trialNotice`、`pendingProposal`、`trialSourceRef`）绑定 `(selectedStepId, draft.revision, viewMode)`，切换步骤即清空，不影响真实诊断。
  - 步骤栏「结束预演」、顶部「返回工作台」、`Esc` 与路由离开共享同一可取消的脏草稿确认。
  - 进入「能力」标签前捕获 `savedCompositionSnapshot`（含原 `sidebarTab`、锁定节点、搜索、筛选、滚动位置、相机与 `contentId`），退出时安全恢复。
  - 账号/组织范围变更（`chrome.storage.onChanged` 的 `patmail_telemetry_scope_epoch_v1`）立即无确认销毁草稿、搜索词 `compositionSearchQuery`、筛选条件与快照。
- **二维与三维共享标记层（R08）**：
  - `label-placer.ts` 的 `placeCompositionStepMarkers` 先放置 4 个有序编号标记（安全区避让），并将矩形作为 `reservedBoxes` 传入 `placeScreenLabels`，在 `1280×720`、`1366×768`、`1920×1080` 的 3D 与 2D 回退中均保证 0 标记间重叠、0 标记与普通标签（如 `货不对板筛查`）重叠。
  - 支持 `聚焦预演 / 回到全景` 相机切换（手动拖拽/滚轮后不强制拉回）。
  - 尊重 `prefers-reduced-motion: reduce` 与节能模式，复用现有 `OceanRenderScheduler`。

## 只读隔离

- 预演草稿严格驻留内存，禁止写入 `localStorage`、`IndexedDB`、`chrome.storage`、URL、剪贴板、日志或遥测。
- 静态架构门禁（`knowledge-ocean-composition-isolation.test.ts`）验证被测根集合非空、包含 `field-evidence.ts`，并通过合成直连 + 两跳传递禁止依赖负例确保空集合无法恒通过。
- `PreviewAssessment.executionAllowed` 恒为 `false`。

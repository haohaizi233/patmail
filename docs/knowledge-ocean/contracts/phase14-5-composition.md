# PatMail 知识海洋 · Phase 14.5 只读能力组合预演契约

- **规则版本**：`14.5.0-composition-v1`
- **真源绑定**：`patmail-extension/src/workflow/capabilities/registry.ts`（`CAPABILITY_DEFINITIONS`）。预演不维护第二套固定能力目录，不回写 `v2` 图谱 `projection`、`layout`、`proofStore` 或 `membershipLinks`。
- **默认开关**：默认关闭（`KNOWLEDGE_OCEAN_COMPOSITION_ENABLED = false`）。
  - 显式启用：`localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1')`
  - 独立禁用（优先级高于启用）：`localStorage.setItem('patmail.knowledgeOcean.composition.disabled', '1')`
  - 总开关禁用（优先级最高）：`localStorage.setItem('patmail.knowledgeOcean.disabled', '1')`
  - 存储不可用或读取抛错时按关闭处理。

## 兼容矩阵与规则

| 源类型 | 目标类型 | 结论 | 说明 |
|---|---|---|---|
| `T` | `T` | `match` | 精确匹配（`array → array` 仅证明容器类型，未声明行内字段时保留 `UNCONFIRMED_ARRAY_ITEM_FIELDS`） |
| `integer` | `number` | `match`（单向拓宽） | 输出 `SAFE_TYPE_WIDENING` 信息提示 |
| `enum` | `string` | `match`（单向拓宽） | 输出 `SAFE_TYPE_WIDENING` 信息提示 |
| `array` | `multi-select` | `unknown` | 需人工核对选项集合 |
| `date` | `string` | `unknown` | 需人工核对日期格式 |
| 其余不同类型 | — | `mismatch` | 阻断确认（如 `parse.total → filter.records` 输出「是整数，需要数组」） |

## 已知契约差异（自动检出，不做擅自改写）

1. **`easy.query-records`**：`inputSchema` 声明了 `query: string`，而 `parameterSchema` 接受 `customer`、`keyword`、`limit`、`records`；当前实现仅过滤传入的 `records`，预演不会访问任何在线业务站点。
2. **`manual.confirm`**：`inputSchema` 声明了 `payload: object`，而 `parameterSchema` 接受 `confirmed`、`note`；即使默认值存在 `true`，预演也始终输出 `MANUAL_REVIEW_REQUIRED`，不能视为已完成人工确认。

## 限制与只读隔离

- 内存上限（默认可配置）：最多 `32` 步、`128` 条绑定、`50` 次撤销/重做历史。
- 预演草稿严格驻留内存，禁止写入 `localStorage`、`IndexedDB`、`chrome.storage`、URL、剪贴板、日志或遥测。
- 静态架构门禁（`knowledge-ocean-composition-isolation.test.ts`）保证 `src/knowledge-ocean/composition/**` 及 3 个新 Vue 组件到 `workflow/capabilities/runtime.ts`、`workflow/runtime/execution-runtime.ts`、`customer/xlsx-table.ts`、`telemetry/persistence/indexed-db.ts` 等执行/写路径的可达性为 **0**。
- `PreviewAssessment.executionAllowed` 恒为 `false`。

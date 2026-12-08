# PatMail Workflow Center V3.1 — 架构与工程交付文档

## 1. 总体架构

Workflow Center V3.1 在保留 V3.0 注册中心（`workflow/registry/*`）、个人偏好（`workflow/preferences/*`）、账号隔离与海洋主题的基础上，新增三大核心子系统与一项交互稳定性治理：

```mermaid
flowchart LR
  UI["WorkflowCenter.vue / WorkflowPage.vue"] --> Nav["WorkflowViewNav.vue (稳定四视图导航)"]
  UI --> Drag["useRealtimeGridDrag.ts (Pointer + RAF + 2D 碰撞 + FLIP)"]
  UI --> TplUI["WorkflowRoleTemplate.vue / WorkflowTemplateEditor.vue"]
  UI --> CapUI["WorkflowCapabilityEditor.vue"]

  Drag --> DragCore["workflow/drag/{types,collision,anchor}.ts"]
  DragCore --> PrefStore["workflow/preferences/store.ts (Web Locks)"]

  TplUI --> TplCore["workflow/templates/{registry,schema,matcher,apply,store,import-export}.ts"]
  TplCore --> Reg["workflow/registry/registry.ts"]

  CapUI --> CapCore["workflow/capabilities/{registry,resolver,compiler,runtime}.ts"]
  CapCore --> Domain["xlsx-table / mismatch-check / geely-proposal"]
```

---

## 2. 岗位模板管理系统（`workflow/templates/*`）

- **数据隔离与格式**：模板存储独立于个人工作台偏好（`patmail.workspaceTemplates.v1.<scope>`），使用 Web Locks 与 `revision` 并发控制。
- **交换格式与 Schema**：单模板使用 `format: "patmail.workspace-template"`，模板包使用 `format: "patmail.workspace-template-bundle"`，均固定 `schemaVersion: 1`，正式 Schema 见 [patmail-workspace-template.schema.json](../schemas/patmail-workspace-template.schema.json)。
- **安全校验**：导入严格限制文件大小（2MB）、禁止 `__proto__`/`constructor`/`prototype` 及 `cookie`/`token`/`apiKey`/`usageStatistics`/`userScope` 等敏感字段，未知 `schemaVersion` 显式报错拒绝静默降级。
- **应用策略**：支持 `merge` 与 `replace`，应用前展示差异预览及隐藏工具冲突，默认 `keep-hidden` 不静默覆盖用户隐藏设置。

---

## 3. 实时二维拖拽排序引擎（`workflow/drag/*` + `useRealtimeGridDrag.ts`）

- **生命周期**：`idle → armed（5px 启动阈值）→ dragging（RAF 合并帧）→ settling → committed / cancelled`。
- **二维碰撞检测**：综合 `pointerWithin`、`rectIntersection`、平方中心距 `closestCenter` 与 `closestCorners`，并结合拖动方向偏置与 `18%` 滞回阈值防止边界振荡。
- **浮层与 FLIP 分离**：被拖动项保留 `.is-drag-placeholder` 占位，视觉浮层通过 `Teleport` 挂载 `body` 并仅使用 `translate3d` 更新位置；`.wfc-reorder-move` 仅驱动列表位移（160ms），与悬浮/拖拽样式彻底解耦。
- **防冲突持久化**：拖拽期间零 Storage 写入；点击「完成」时通过 `applyAnchorMove()` 在 Web Lock 内基于前后锚点邻居重放变更，避免多标签页互相覆盖。

---

## 4. 四按钮导航稳定性修复（`WorkflowViewNav.vue`）

- 固定 `font-weight: 600`、固定 `min-height: 34px` 与边框宽度，移除会引起文字宽/背景插值闪烁的 `transition: all` 与 `background-color` 过渡。
- 为 `.workspace` 启用 `scrollbar-gutter: stable`，消除长短列表切换导致的水平跳动。
- 引入 `navSeq` 请求序号与 `scopeLandingCache` 账号隔离缓存，阻断过期异步回调反向覆盖最新视图。

---

## 5. 开放能力基础设施（`workflow/capabilities/*`）

- **契约与参数 Schema**：支持 `string` / `number` / `integer` / `boolean` / `enum` / `multi-select` / `array` / `object` / `date` / `dateRange` / `fileRef` / `artifactRef` 等类型，支持 `const` / `input` / `variable` / `step` / `context` / `template` 结构化数据绑定（禁止 `eval` / `Function`）。
- **编译器与运行层**：`compileWorkflowDefinition()` 检查能力注册、版本、参数必填与类型、循环依赖、写权限边界；`runCompiledWorkflowPlan()` 通过 `ArtifactStore` 传递二进制产物（如 XLSX），支持 `AbortSignal` 取消、重试策略与安全覆盖优先级。
- **真实复用能力**：接入 `xlsx-table.ts`（Excel 导出）、`mismatch-check.ts`（文号提取与货不对板筛查）、`geely-proposal.ts`（委托邮件解析）等现有纯函数与基础设施。

---

## 6. 已知限制与后续规划

- 涉及原站写操作的能力（如直接提交 EASY / IPMS）当前仍保持 `write` 安全隔离，需通过既有业务适配器与 WAL 确认门禁逐步开放。
- 跨分页拖动目前通过「移至首位 / 移至末位 / 上移 / 下移」完成，后续可扩展拖拽边缘定时翻页预览。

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
- **交换格式与 Schema**：单模板使用 `format: "patmail.workspace-template"`，模板包使用 `format: "patmail.workspace-template-bundle"`，均固定 `schemaVersion: 1`，正式 Schema 见 [patmail-workspace-template.schema.json](../../schemas/patmail-workspace-template.schema.json)。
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
- **运行时参数覆盖**：工作流声明输入仍按 `input` 绑定传递；运行面板的逐步骤参数覆盖使用独立的 `{ stepId: { parameterKey: value } }`，可覆盖可编辑参数的常量、变量和步骤绑定。只读/禁止覆盖参数、受信任 `context` 绑定和安全策略覆盖保持优先。
- **编译器与运行层**：`compileWorkflowDefinition()` 检查能力注册、版本、参数必填与类型、循环依赖、写权限边界；`runCompiledWorkflowPlan()` 通过 `ArtifactStore` 传递二进制产物（如 XLSX），支持 `AbortSignal` 取消、重试策略与安全覆盖优先级。
- **真实复用能力**：接入 `xlsx-table.ts`（Excel 导出）、`mismatch-check.ts`（文号提取与货不对板筛查）、`geely-proposal.ts`（委托邮件解析）等现有纯函数与基础设施。

---

## 6. V3.1.3 稳定性收口与模块复用规范

1. **拖拽引擎职责（`useRealtimeGridDrag.ts`）**：管理 Pointer 捕获（`armed → dragging → settling / cancelled → idle`）、5px 启动阈值、RAF 合并帧、容器边界自动滚动与异常退出清理。
2. **FLIP 动画引擎职责（`useGridReorderAnimation.ts`）**：基于 WAAPI `el.animate()` 为按钮换位（`button`）、首尾移动（`edge`）与键盘方向键预览（`keyboard`）提供平滑动画，支持飞行中读取 live `getBoundingClientRect()` 重定向及异常 `finally` 令牌清理。
3. **稳定槽位碰撞算法（`workflow/drag/collision.ts`）**：`buildLayoutSlots()` 从自然布局构建无固定列数假设的二维槽位；`resolveInsertionSlot()` 结合 `22%` 滞回区间、方向偏置与 `CONTAINER_OUTSIDE_TOLERANCE = 48` 越界判定，防止边缘抖动与越界误吸附。
4. **逻辑排序与视觉布局分离**：拖拽激活与 `settling` 期间渲染冻结的 `visualSnapshotOrder`，被拖节点保持 `.is-drag-origin` 占位，视觉浮层（`.wfc-drag-overlay`）以 `opacity: 1` 通过 `Teleport` 独立跟随；`settling` 结束后于 `nextTick()` 原子交接为真实逻辑顺序。
5. **动画生命周期屏障（`dragAnimationBarrier.ts`）**：`waitForTransitionBarrier()` 通过 `Promise.allSettled` 等待本次交互所有目标（240ms 浮层 + 260ms/320ms 相邻卡片 `transitionend`/`transitioncancel` + 有限超时兜底），支持 `AbortController` 取消，杜绝浮层先完成导致跨行卡片最后帧吸附。
6. **编辑草稿及排序事务**：合法 `pointerup` 时立即生成单次 `SortTransaction` 并通过 `onCommit` 纳入 `WorkflowCenter.vue` 的 `updates` 草稿，实现“松手即确认事务、动画仅作视觉呈现”；`WorkflowCenter` 通过 `SORT_BARRIER_KEY` 在 `finishEdit()` 前调用 `flushAllSorts()`，确保“松手后 0–20ms 立即点击完成”零丢单、不重复提交，并受 `editSessionId` 与 `scope` 隔离保护。
7. **Tooltip 互斥协议（`hint.ts`）**：保留全局 `.patmail-hint` 气泡与原生 `title` 接管；拖拽手柄移除静态 `title` 保留 `aria-label`；`acquireHintSuppression()` 通过 `Document / ShadowRoot` 级引用计数与 `dismissActiveHint()` 在 `pointerdown` 同步隐藏旧气泡并阻止新悬停/焦点触发，释放令牌后仅允许新悬停重新触发，并在 `hideBubble()`/`showBubble()` 中清理旧 `scroll` 监听。
8. **键盘排序机制**：`Space / Enter` 拾取并激活 `keyboard-sorting` 会话，方向键经 `onKeyboardAnimate` 调用 WAAPI FLIP 动画并保持 `.workflow-grip` 焦点，`Escape` 回退预览且不落盘，`Enter / Space` 提交一次事务。
9. **异常退出与资源清理**：覆盖 `pointercancel`、`lostpointercapture`（按 `pointerId` 与 `isReleasingCapture` 防重入）、`blur`、`visibilitychange`、页面切换、分页/筛选/搜索变更、`sortable=false`、卡片移除与账号切换，幂等释放监听、RAF、`ResizeObserver`、动画屏障与 Tooltip 抑制令牌。
10. **新模块复用接入方式**：
    - 拖拽排序：挂载 `useRealtimeGridDrag({ groupId, container, getOrder, isEnabled, onCommit, onKeyboardAnimate })`，在宿主容器绑定 `data-drag-id` 槽位与 `.wfc-drag-overlay[data-drag-group]`，可选注入 `SORT_BARRIER_KEY` 注册 `{ flush, cancel }` 参与页面保存屏障。
    - 按钮/键盘 FLIP：挂载 `useGridReorderAnimation(container)`，通过 `animateReorder({ activeId, previousOrder, nextOrder, reason }, applyOrder)` 包裹逻辑变更函数。
11. **测试命令与性能验证方式**：
    - 静态与架构门禁：`pnpm --dir patmail-extension typecheck`、`lint`、`format:check`、`architecture:check`
    - 单元测试：`pnpm --dir patmail-extension test:unit`
    - 浏览器 E2E 与性能：`pnpm --dir patmail-extension test:e2e:smoke`、`node patmail-extension/scripts/ci/run-e2e.mjs workflow-drag-realtime`、`workflow-center-performance`
12. **已知限制**：
    - 跨分页拖动仍通过「移至首位 / 移至末位 / 上移 / 下移」完成，暂未开放拖拽边缘自动翻页。
    - 涉及原站写操作的能力仍保持 `write` 安全隔离，需经既有业务适配器与 WAL 确认门禁执行。

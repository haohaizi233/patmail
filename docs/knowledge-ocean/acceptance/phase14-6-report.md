# Phase 14.6 验收报告：知识海洋 → 原工作流编辑器可复核临时交接

> 基线提交：`a51064234b5281b2e3e70241af28ae0f81318e34`  
> 环境：`Windows PowerShell 5.1` · `node v26.13.0` · `pnpm 12.16.1` · Playwright Chromium `159.0.8154.6`（SwiftShader WebGL）

## 1. 交付提交清单

| 提交阶段 | SHA | 内容 |
| --- | --- | --- |
| `14.6-A` | `7ec92f67` | 交接开关（默认关/fail-closed）、A0 退出保护修复、纯提案契约 `handoff-proposal.ts`、严格校验与等价映射 `validate-and-map-handoff.ts`、单元测试 |
| `14.6-B` | `418955ff` | 只读交接检查抽屉 `KnowledgeOceanHandoffReview.vue`、`KnowledgeOceanCompositionBar.vue` 入口按钮、点击定位高亮、作用域/存储/Esc/active 守卫 |
| `14.6-C` | `9ffb2557` | `WorkflowCapabilityEditor.vue` 临时交接模式、`WorkflowPage.vue` 独立内存 `handoffSession`、A3 `deskState` 隔离修复、切号/开关关闭即时清空、隔离单元测试 |
| `14.6-D` | `9cb07095` | `WorkflowWorkspace` `#steps` 具名插槽修复、架构隔离测试扩展、E2E 分片接入、`knowledge-ocean-handoff.e2e.mjs`、契约与验收报告 |
| `14.6-R` | （本报告所在提交） | 深度 CR 加固：`proposalId`/`graphContentId`/`selectedSourceStepId`、参数级常量安全与禁止多行正文常量、中文绑定句式、字段完整性等价校验、空步骤禁用提示、自动选中刚定位步骤、临时草稿/步骤标题可编辑、真实 120ms 定时器 A3 测试、全量 §7 矩阵与 `chrome108` 9/9 E2E 复核（含修复 `isEditableEventTarget` 误拦运行回放按钮 `ArrowRight` 回归） |

## 2. 验收矩阵（T01–T18 + A0–A3）

| 编号 | 验收项 | 结论 | 依据 |
| --- | --- | --- | --- |
| A0 | 0 步骤但已声明输入/变量时，顶部「返回工作台」及加载失败返回按钮触发退出确认 | `PASS` | `hasEffectiveCompositionContent` + E2E（`default`/`chrome108`）实测取消后保留草稿 |
| A1 | 旧 `compiler.ts` 在 `inputs=[]` 下对未声明输入返回 `runnable: true`，交接层必须严格阻断 | `PASS` | `local-baseline-boundary.log` 复现旧行为；`knowledge-ocean-handoff.test.ts` 验证交接拒绝 |
| A2 | 旧 `compiler.ts` 不校验 `total(integer) -> records(array)` 返回 `runnable: true`，交接层必须严格阻断 | `PASS` | `local-baseline-boundary.log` 复现旧行为；`knowledge-ocean-handoff.test.ts` 验证交接拒绝 |
| A3 | 进入知识海洋/临时交接编辑器时，`deskState()` 不得写入 `explore` 或覆盖普通草稿 | `PASS` | `WorkflowPage.vue` 映射 `screen === 'explore' ? (draft ? 'flow' : 'sea') : screen`；`knowledge-ocean-handoff-isolation.test.ts` 含正向对照 |
| T01 | 默认关闭开关（`KNOWLEDGE_OCEAN_HANDOFF_ENABLED = false`），依赖组合开关，禁用覆盖启用，存储异常 fail-closed | `PASS` | 单测 + E2E 验证仅开组合开关时按钮不可见 |
| T02 | 0 步骤输入保护与退出确认 | `PASS` | 单测 + E2E |
| T03 | 4 步纯函数链（`file.parse-table` → `data.filter-records` → `data.deduplicate-records` → `excel.export-sheet`）生成诚实核对摘要 | `PASS` | 单测 + E2E（`default`/`chrome108`） |
| T04 | `stepLinkCount` 排除 `input -> step` 引用 | `PASS` | 单测断言 `stepCount=4, stepLinkCount=3, inputCount=1` |
| T05 | 忽略上游自声明字段，重新从权威 `CAPABILITY_DEFINITIONS` 解析并分配非系统 `ko-temp-*` ID | `PASS` | 单测（伪造 `executionAllowed: true, saved: true, readiness: 'ready'` 仍输出 `false`/`false`） |
| T06 | 非 `pure`（`readonly`/`manual`）、`variable`/`context`/`template` 来源、不安全常量、受限能力均被阻断 | `PASS` | 单测 + E2E（追加 `easy.query-records` 后提交按钮禁用） |
| T07 | 过期 `scopeToken`、非法版本、超体积、原型链键、未勾选人工确认均被拒绝 | `PASS` | 单测 |
| T08 | 显式未勾选人工确认复选框，随提案/revision/阻断状态变化自动重置 | `PASS` | 组件实现 + E2E 断言未勾选前提交禁用 |
| T09 | `renameHandoffInput` 同步更新引用；`moveHandoffStep` 拦截依赖顺序破坏 | `PASS` | 单测 |
| T10 | 核对抽屉点击定位高亮步骤/光路，Esc 仅关闭一层抽屉 | `PASS` | E2E 断言 `compositionHeldStepId` 非空且 Esc 后步骤栏仍可见 |
| T11 | 临时编辑模式永久展示「来自知识海洋 · 仅本次会话 · 未保存 · 未执行」，隐藏保存/复制/模板/JSON/运行 | `PASS` | E2E + 截图核验 |
| T12 | 临时编辑与普通草稿持久化完全隔离 | `PASS` | 单测正向对照 + E2E 全量存储审计 |
| T13 | 编辑 `field` 参数为 `SENTINEL_HANDOFF_146` 后实时重算诊断，仍保持 `未保存 · 未执行` | `PASS` | 单测 + E2E + 截图核验 |
| T14 | 脏草稿返回弹窗（「继续编辑」保留 /「放弃并返回原预演」恢复原 4 步光路） | `PASS` | E2E 实测通过 |
| T15 | 3 种子随机语义等价校验 + 4 类负向变异预言机（互换兄弟步骤/丢绑定/破双射/篡改常量） | `PASS` | 单测（种子 `14601`、`14602`、`14603`） |
| T16 | 真实 `chrome.storage.local.set({ patmail_telemetry_scope_epoch_v1 })` 切号无确认弹窗立即清空临时编辑器 | `PASS` | E2E（`default`/`chrome108`） |
| T17 | 零持久化审计：`SENTINEL_HANDOFF_146` 与 `ko-temp-` 在 `localStorage`、`chrome.storage.local`、IndexedDB、URL 中均为 0 命中 | `PASS` | E2E（`default`/`chrome108`） |
| T18 | 1280×800 / 1366×768 / 1920×1080 视口几何检查与 `default`/`chrome108` 截图审查 | `PASS` | E2E 断言无裁切；截图已人工审阅 |
| — | 真实 Chrome 108 / 360 浏览器二进制实机测试 | `NOT RUN` | 本机无独立 Chrome 108 / 360 浏览器二进制 |
| — | 物理 GPU（非 SwiftShader）帧率与显存压测 | `NOT RUN` | 无头环境使用 SwiftShader WebGL |
| — | 远端 GitHub Actions CI（未推送） | `NOT RUN` | 按任务要求仅本地提交，不 push / deploy |

## 3. 命令与退出码汇总

| 命令 | 退出码 | 关键结果 |
| --- | --- | --- |
| `pnpm --dir patmail-extension observability:catalog:check` | `0` | 21 workflows, 29 metrics, 2 legacy aliases, digest `b08edec0891b` |
| `pnpm --dir patmail-extension ocean:scan` | `0` | 2995 nodes, 9634 edges, 11849 evidence, 0 failedFiles |
| `pnpm --dir patmail-extension ocean:check` | `0` | `ok: true, errors: []` |
| `pnpm --dir patmail-extension exec vitest run tests/architecture/knowledge-ocean` | `0` | 13/13 文件，74/74 通过（含 `handoff-proposal.ts` 与 `KnowledgeOceanHandoffReview.vue` 隔离） |
| `pnpm --dir patmail-extension exec vitest run tests/unit/knowledge-ocean tests/unit/workflow/capabilities-engine.test.ts tests/unit/qa-reaccept.test.ts tests/integration/e2e-shards.test.ts --maxWorkers=2` | `0` | 10/10 文件，88/88 通过（含 `handoff-bench`） |
| `pnpm --dir patmail-extension exec vitest run tests/unit/telemetry tests/integration/telemetry-e2e-runtime.test.ts --maxWorkers=1` | `0` | 57/57 文件，331/331 通过（50k IDB 写入+读取+认领 `24.070s` vs 90s 上限） |
| `pnpm --dir patmail-extension test:e2e:chrome108`（加修后复测 `replay` + `handoff`） | `0` | 9/9 兼容组场景全部通过（`extension`、`limits`、`workflow-center-v3`、`qihu360-pdf-compat`、`explorer`、`impact`、`composition`、`handoff`、`runtime-replay`） |
| `pnpm --dir patmail-extension docs:check` | `0` | 0 errors, 0 legacyIssues, 0 grandfathered |
| `pnpm --dir patmail-extension architecture:check` | `0` | 25/25 文件，109/109 通过 |
| `pnpm --dir patmail-extension typecheck` | `0` | 0 错误 |
| `pnpm --dir patmail-extension lint` | `0` | ESLint 基线门禁通过（0 errors, 0 warnings） |
| `pnpm --dir patmail-extension format:check` | `0` | 全部匹配 Prettier |
| `SME_SNAPSHOT_STUB=1 pnpm --dir patmail-extension build:ci` | `0` | `dist/` 构建成功 |
| `pnpm --dir patmail-extension verify:dist` | `0` | 校验通过 |
| `SME_SNAPSHOT_STUB=1 pnpm --dir patmail-extension build:chrome108` | `0` | `dist-chrome108/` 构建成功 |
| `pnpm --dir patmail-extension verify:chrome108` | `0` | 509 个 JS 文件校验通过 |
| `SME_SNAPSHOT_STUB=1 pnpm --dir patmail-extension build:e2e` | `0` | `dist-e2e/` 构建成功 |
| `SME_SNAPSHOT_STUB=1 pnpm --dir patmail-extension build:e2e:chrome108` | `0` | `dist-e2e-chrome108/` 构建成功 |
| 生产产物 `__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__` 扫描 | `0` | `dist`: 0 命中；`dist-chrome108`: 0 命中 |
| `knowledge-ocean-handoff` E2E (`default` / `chrome108`) | `0` / `0` | 均 PASS，0 consoleErrors，资源零泄漏 |
| `knowledge-ocean-composition` E2E (`default` / `chrome108`) | `0` / `0` | 均 PASS，`ioWrites=0 downloads=0 externalRequests=0` |
| `knowledge-ocean-explorer` E2E (`default` / `chrome108`) | `0` / `0` | 均 PASS，`workflows=21 externalRequests=0` |
| `workflow-custom-capabilities` E2E (`default` / `chrome108`) | `0` / `0` | 均 PASS（Scenario A + Scenario B） |

## 4. 分阶段性能数据（`default` vs `chrome108`）

### 4.1 交接流程（`knowledge-ocean-handoff.e2e.mjs`，20 轮分阶段测量）

| 指标 | `default` | `chrome108`（修后复测） |
| --- | --- | --- |
| 页面冷启（`coldPageLoad`, n=20） | `p50=496.7 ms / p95=1204.6 ms / max=1209.2 ms` | `p50=484.0 ms / p95=1166.2 ms / max=9834.5 ms` |
| 进入海洋（`coldEnterOcean`, n=20） | `p50=999.3 ms / p95=1072.5 ms / max=1143.6 ms` | `p50=987.8 ms / p95=1048.8 ms / max=1102.8 ms` |
| 热打开核对抽屉（`warmReviewOpen`, n=20） | `p50=477.1 ms / p95=661.0 ms / max=665.6 ms` | `p50=468.9 ms / p95=659.7 ms / max=6093.7 ms` |
| 打开临时编辑器（`handoffOpenEditor`, n=20） | `p50=473.9 ms / p95=495.5 ms / max=501.7 ms` | `p50=476.1 ms / p95=491.2 ms / max=1517.7 ms` |
| 退出返回原预演（`handoffReturnOcean`, n=20） | `p50=40.8 ms / p95=196.0 ms / max=220.9 ms` | `p50=39.2 ms / p95=199.4 ms / max=201.3 ms` |
| 纯计算基准（`handoff-bench`, n=200） | `review p50=0.038 / p95=0.075 ms`；`map p50=0.063 / p95=0.133 ms` | 同左（纯 JS） |
| 20 轮前后资源计数（`trackedResources`） | `225 → 225`（0 泄漏） | `225 → 225`（0 泄漏） |
| 零持久化 / 控制台报错 | `true / 0` | `true / 0` |

### 4.2 组合预演回归（`knowledge-ocean-composition.e2e.mjs`）

| 指标 | `default` | `chrome108` |
| --- | --- | --- |
| 冷打开（p50 / p95） | `454.104 ms / 503.905 ms` | `433.534 ms / 487.456 ms` |
| 热打开（p50 / p95） | `228.511 ms / 328.351 ms` | `188.894 ms / 350.245 ms` |
| 纯计算基准（`composition-bench`） | 8 caps `p95=0.094 ms`；100 caps / 32 steps / 128 binds `p95=1.529 ms` | 同左（纯 JS 无关目标） |

## 5. 影响范围与回滚

- **受影响的既有功能**：仅在显式开启 `patmail.knowledgeOcean.handoff.enabled = '1'` 时激活新按钮与抽屉；默认状态下普通工作流编辑/保存/运行、`workflow-custom-capabilities`、知识海洋探索器与组合预演行为完全不变。唯一全局修复为 A0（空步骤但有输入/变量的退出保护）与 A3（`deskState()` 对 `explore` 屏幕的保守映射）。
- **紧急回滚**：设置 `localStorage.setItem('patmail.knowledgeOcean.handoff.disabled', '1')` 立即关闭并清空临时会话，无需重新发版。

## 6. 五分钟人工演示步骤

1. 在工作流页打开 DevTools Console，执行：
   `localStorage.setItem('patmail.knowledgeOcean.composition.enabled', '1'); localStorage.setItem('patmail.knowledgeOcean.handoff.enabled', '1')` 并刷新页面。
2. 点击「探索知识海洋」→ 左侧「能力」标签页 → 在 `file.parse-table` 中先声明一个输入 `onlyInputDraft`（不加步骤），点击左上「返回工作台」确认出现 A0 退出保护弹窗，点「继续编辑」保留。
3. 依次加入 `file.parse-table` → `data.filter-records` → `data.deduplicate-records` → `excel.export-sheet` 并完成上游输出绑定。
4. 点击底部栏「检查并交给编辑器」，核对四态网格（`已通过结构检查` / `待人工核对` / `已保存: 否` / `可执行: 否`），点击「定位步骤」观察光路高亮，按 `Esc` 验证只关闭抽屉一层。
5. 重新打开抽屉，勾选确认复选框，点击「在编辑器中打开临时草稿」：确认顶部常驻警告条且无保存/运行/JSON 按钮；修改过滤字段后确认诊断列表实时更新；点击「返回知识海洋预演」→「放弃并返回原预演」确认原 4 步光路完好无损。

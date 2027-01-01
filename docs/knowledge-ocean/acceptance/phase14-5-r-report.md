# PatMail 知识海洋 · Phase 14.5-R 验收报告

- **日期**：2027-01-01
- **分支 / 基线 SHA**：
  - 上一版：`e3fa3973900c10fe17c924e2f4eb766ddac03399`
  - 修复前参考基线（`origin/main`）：`76aaf2ca7d67a32aaa7de58e0531a43e806d93d1`
  - Commit 1（`14.5-R1` 身份、历史与安全移动/删除）：`270986fd`
  - Commit 2（`14.5-R2` 统一字段证据与确认状态机）：`27f56174`
  - Commit 3（`14.5-R3` 退出/瞬态清理与 2D/3D 路径可读性）：`34fbb31a`
  - Commit 4（`14.5-R4` 隔离自检、E2E、基准、契约与本报告）：当前提交 `H`
- **验证环境**：Windows 10 (`win32 10.0.19045 x64`) · PowerShell 5.1 · Playwright Chromium `159.0.8154.6`（SwiftShader 软件渲染）
- **未修改与保护项**：
  - `patmail-extension/src/assets/sme-customers.json` 未修改（使用 `SME_SNAPSHOT_STUB=1` 占位复用）
  - `artifacts/observability/benchmark-results.json` 未暂存
  - 未推送、未部署、未发版、未打标签
  - `KNOWLEDGE_OCEAN_COMPOSITION_ENABLED = false`、`KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED = false`、`executionAllowed = false`

---

## 1. R01–R08 红绿灯对照结论

| 编号 | 问题 | 修复前（`76aaf2ca`） | 修复后（`14.5-R`） | 结论 |
|---|---|---|---|---|
| R01 | 删除 `parse-table-2` 后复制 `parse-table-1` 复用旧 ID 静默重连 `filter` | `review145.test.ts` 失败，错误消失 | 单调 `issuedStepIds` + `brokenBindings` + `brokenLinks`；新副本不复用 `B.id`，旧消费者显式报 `MISSING_UPSTREAM_STEP`；`review145.test.ts` 7/7 通过 | PASS |
| R02 | `rows:array` 无声明或仅 `otherOnly` 绑过滤显示 `structurally_valid` | `review145.test.ts` 2 条负例失败 | 统一 `field-evidence.ts` 覆盖 `input`/`variable`/`step`/`const`/`context`/`template`；8 行矩阵全部一致，容器匹配与字段待核对分离 | PASS |
| R03 | 导出上试连 `parse.records` 无确认直接改写 `dedup` | `prompt=false` 直接改写 | 试连不改草稿；已有绑定须确认替换并提示跳过「记录条件过滤」「记录去重」；取消 0 改动；确认后 1 次撤销还原 `dedup` | PASS |
| R04 | 过滤 `records` 点 `绑 tableText` 先覆盖原连线再报错 | 原 `parse.records` 丢失 | 四入口统一校验与拒绝，提示文本 vs 数组，原连线/链接数/历史 100% 保留 | PASS |
| R05 | 「加入并连接」导出后按 1 次撤销变 `4 步 2 线` | 留下孤立导出步骤 | 原子 `addStepAndBind` 仅记录 1 次历史；1 次撤销恢复 `3 步 2 线` 及原选中步骤，失败回滚 0 残留 | PASS |
| R06 | 非法左移先改草稿再报错；删除被引用步骤无预告 | 先写入 `FORWARD_STEP_REFERENCE` | `previewMoveStep` / `moveDraftStep` 事前拒绝（按钮 + `Alt+ArrowLeft`）；`previewRemoveStep` 展示受影响步骤与参数并支持取消；128 绑定上限覆盖已有键成功 | PASS |
| R07 | 试连错误跨步残留；顶栏「返回工作台」跳过确认；切账号未清搜索词；进入后才记标签 | 多处瞬态泄露与状态丢失 | Inspector 按 `(stepId, revision, viewMode)` 清理；顶栏/步骤栏/`Esc`/路由离开统一确认；`savedCompositionSnapshot` 在切入能力前捕获并恢复 `assets`；`chrome.storage.onChanged` 立即无确认销毁草稿与搜索词 | PASS |
| R08 | 2D `1280/1366` 序号 1 与 `货不对板筛查` 重叠；3D 缺编号与箭头；无聚焦按钮 | 2D 重叠，3D 仅环与线 | 共享 DOM `.ko-composition-marker-layer` + `placeCompositionStepMarkers` + `reservedBoxes`；修复 2D `canvas.offsetTop` 坐标系偏差；3D/2D 在 `1280`/`1366`/`1920` 全部 4 标记 0 重叠可点击；支持 `聚焦预演 / 回到全景` 与 `prefers-reduced-motion` | PASS |

**额外根因修复**：真实扩展内 `src/shell/components/hint.ts` 会全局剥离原生 `title` 属性并转为 `data-patmail-hint`，导致无 `aria-label` / `data-testid` 的步骤操作按钮无法被选择器定位。已在 `KnowledgeOceanCompositionBar.vue` 为左移/右移/复制/移除 4 个按钮补齐 `aria-label` 与稳定 `data-testid`。

---

## 2. 实际命令与退出码（`PASS` / `FAIL` / `SKIP` / `NOT RUN`）

| 检查项 | 命令 / 场景 | 结果 | 状态 |
|---|---|---|---|
| 基线红灯复现 | `review145.test.ts` on `76aaf2ca` | `3 failed \| 4 passed`, `EXIT=1` | PASS (已复现) |
| 修复后红转绿 | `review145.test.ts` on `14.5-R` | `7 passed`, `EXIT=0` | PASS |
| 计量目录检查 | `pnpm observability:catalog:check` | 21 工作流 / 29 指标, `EXIT=0` | PASS |
| 图谱扫描与校验 | `pnpm ocean:scan` / `pnpm ocean:check` | 2983 节点 / 9583 边, `EXIT=0` | PASS |
| 单元与集成测试 | `tests/unit/knowledge-ocean` 等 8 个文件 | `70 passed`, `EXIT=0` | PASS |
| 遥测套件（串行） | `tests/unit/telemetry` + `telemetry-e2e-runtime` | `331 passed`, `EXIT=0`（50k IDB 用例 `25627ms` ≤ `90s`） | PASS |
| 架构与隔离自检 | `pnpm architecture:check`（含非空根与两跳负例） | `109 passed`, `EXIT=0` | PASS |
| 类型/Lint/格式 | `typecheck` / `lint` / `format:check` | `0 errors / 0 warnings`, `EXIT=0` | PASS |
| 默认/兼容/E2E 构建 | `build:ci` + `verify:dist` + `build:chrome108` + `verify:chrome108` + `build:e2e` + `build:e2e:chrome108` | 全部 `EXIT=0` | PASS |
| 生产包钩子扫描 | 扫描 `dist` 与 `dist-chrome108` | `HOOK_HITS_DEFAULT=0`, `HOOK_HITS_CHROME108=0` | PASS |
| 默认目标 E2E | `composition` / `explorer` / `impact` (8/8) / `runtime-replay` / `workflow-custom-capabilities` | 全部 `EXIT=0`（`ioWrites=0`, `downloads=0`, `externalRequests=0`） | PASS |
| 兼容目标 E2E | `composition` / `explorer` / `impact` (8/8) / `runtime-replay`（`dist-chrome108` / `dist-e2e-chrome108`） | 全部 `EXIT=0`（`ioWrites=0`, `downloads=0`, `externalRequests=0`） | PASS |
| G1 / G2 / G3 | `knowledge-ocean-impact.test.ts` (13/13) + E2E 三档宽度 | `G1/G2` 通过；`G3` 在 `1280/1366/1920` 均为 `1` 行（宽 `155/155/191px`） | PASS |
| 真实 360 / Chrome 108 实体浏览器 | 本机无实体旧版浏览器二进制 | 仅完成 `chrome108` 兼容目标产物 + Chromium 159 验证 | NOT RUN |
| 物理 GPU 渲染 | 本机无头环境 | 仅完成 SwiftShader 软件渲染 | NOT RUN |
| 远端 GitHub Actions CI | 未推送远端 | 按授权边界未推送 | NOT RUN |

---

## 3. 性能与生命周期实测（20 冷 / 20 热 / 20 进出循环）

| 目标 | `coldPageLoad` P50/P95 | `coldExplorerOpen` P50/P95 | `coldOpen`（面板） P50/P95/Max | `warmOpen` P50/P95/Max | 20 次循环资源/画布 |
|---|---|---|---|---|---|
| `default` | `1371.2 / 2106.5 ms` | `1880.0 / 2175.0 ms` | `429.0 / 585.6 / 638.6 ms` | `206.1 / 378.4 / 533.1 ms` | `214 -> 214` / `1 -> 1` |
| `chrome108` | `1348.7 / 2576.2 ms` | `1720.5 / 2135.8 ms` | `445.1 / 507.8 / 674.6 ms` | `226.9 / 358.3 / 384.5 ms` | `214 -> 214` / `1 -> 1` |

- 纯规则与候选计算（`composition-bench`）：
  - `8` 能力 4 步链：`p50=0.060ms`, `p95=0.087ms`, `max=0.095ms`
  - 合成 `100` 能力 / `32` 步 / `128` 绑定：`p50=0.773ms`, `p95=1.543ms`, `max=1.752ms`
- **偏差说明**：`coldOpen` P95（`default: 585.6ms`、`chrome108: 507.8ms`）仍略高于原提议的 `500ms` 预算。分解测量显示纯计算耗时 `< 1.6ms`，主要开销来自新标签页冷启动时 Vue 面板挂载与 SwiftShader 软件渲染帧调度竞争。未放宽断言或剔除样本，如实记录。

---

## 4. 影响面与回滚开关

- **影响面**：仅限 `src/knowledge-ocean/composition/**`、知识海洋 4 个 Vue 组件与 `explorer-engine.ts` / `label-placer.ts` / CSS 及对应测试与文档；未改动 21 个工作流、执行器、导出器、业务存储或遥测上传。
- **回滚开关**：
  - 独立关闭组合预演：`localStorage.setItem('patmail.knowledgeOcean.composition.disabled', '1')`（立即隐藏「能力」标签，静态反查 `PDF.js` 仍返回 3 个工作流）
  - 总开关关闭：`localStorage.setItem('patmail.knowledgeOcean.disabled', '1')`
- **副作用差量**：所有组合预演操作期间 `ioWrites=0`、`downloads=0`、`externalRequests=0`、`pageErrors=0`。

---

## 5. 开发者可复现步骤（4 组核心状态对照）

1. **一次删除再复制（R01）**：声明 `tableText` 与 `otherTable`（文本），加入解析 A 绑 `tableText`，复制得 B 绑 `otherTable`，连过滤 F 到 B；移除 B（确认预告）→ F 显式报 `MISSING_UPSTREAM_STEP`（0 有效连线 / 1 失效连线）；再复制 A 得 C → `C.id !== B.id`，F 仍保持缺上游，无静默重连。
2. **一次错误输入拒绝（R04）**：四步链中选中过滤 F（已绑 `parse.records`），点击 `绑 tableText` → 弹出中文错误说明「文本 vs 数组」，`compositionLinkCount` 保持 `3`，原绑定与撤销栈不变。
3. **一次试连取消（R03）**：四步链中选中导出 E（已绑 `dedup.records`），试连 `parse.records` → 弹出替换确认并提示跳过「记录条件过滤」「记录去重」，未改动草稿；点击「取消」后来源仍为 `dedup.records`。
4. **一次撤销（R05）**：从 `解析 → 过滤 → 去重`（3 步 2 线）点击「加入并连接」导出得到 `4 步 3 线`；按 1 次「撤销」→ 立即回到 `3 步 2 线`，无孤立导出步骤，且选中态回到去重。

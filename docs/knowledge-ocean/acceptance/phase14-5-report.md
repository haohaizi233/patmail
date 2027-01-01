# PatMail 知识海洋 · Phase 14.5 验收报告

> **日期**：2027-01-01  
> **参考起点**：`e3fa3973900c10fe17c924e2f4eb766ddac03399`  
> **环境**：Windows 10 x64（`win32 10.0.19045 x64`）· PowerShell 5.1 · Playwright Chromium `159.0.8154.6`（SwiftShader 软件 WebGL）

## 01　提交序列（本地 `main`，未推送远端）

| 阶段 | 提交 SHA | 内容 |
|---|---|---|
| `14.5-0` | `2de5c7f3` | 关闭 G1（逐侧目标/证明路径强绑定）、G2（`partial_with_snapshots` 如实报告 + 构建强制双侧完整验证）、G3（窄栏回归标题分行排版） |
| `14.5-A` | `f0115dec` | `explorer-gate.ts` 独立开关（默认 OFF）+ 只读能力目录适配层（`src/knowledge-ocean/composition/{types,catalog-adapter}.ts`）+ `T01`/`T02` |
| `14.5-B` | `c1a16123` | 独立静态校验器（拦截编译器 4 类漏判）、候选推荐器、内存可撤销草稿存储、共享覆盖层模型 + `T03`–`T11` + 纯函数基准 |
| `14.5-C` | `fbf2da2d` | 3 个独立 Vue 组件（`KnowledgeOceanCapabilityCatalog.vue`、`KnowledgeOceanCompositionInspector.vue`、`KnowledgeOceanCompositionBar.vue`）+ 3D/2D 共享覆盖层接入 |
| `14.5-D/E` | 本次提交 | 架构隔离门禁、独立 E2E 与分片接入、契约文档与本验收报告 |

## 02　G1–G3 遗留问题闭合

| 编号 | 复现输入 | 修复前 | 修复后 | 状态 |
|---|---|---|---|---|
| `G1` | `repro144r-final` 的 `DH` 报告中仅将 `FileManageMail.vue` 下 `workflow:pct-pengcheng` 的 `witness` 替换为 `indexed-db.ts` 合法路径 | `verify=0`，隔离打包 `=0` | `verify` 退出 **`3`**（`WITNESS_TARGET_MISMATCH`）；双快照/改 `scope.targetId`/改 `entry` 元数据/base 侧错配均被拒绝；构建开启 `requireFullSnapshots: true` | PASS |
| `G2` | 双版本报告仅提供 `base` 或仅提供 `head` | 误报 `full_with_snapshots` 且无警告 | 仅单侧时返回 `partial_with_snapshots` 并明确指出缺失侧（如 `缺少 base 快照，未复验旧版图谱证据链。`）；0 侧返回 `structure_and_digest_only`；单资产报告按所需侧判定 | PASS |
| `G3` | 19 行回归建议含「代理人数据统计」7 字标题 | `1280×720`、`1366×768` 宽 `16px`、折 `7` 行 | `1280×720`：**宽 `155px` / `1` 行**；`1366×768`：**宽 `155px` / `1` 行**；`1920×1080`：**宽 `191px` / `1` 行**（DOM `Range.getClientRects()` 实测） | PASS |

## 03　T01–T12 用例结果

- **`T01`（PASS）**：参考 8 个能力在业务与工程视图均可发现，均显示「当前静态图未发现已声明绑定」，0 虚构边，原有 21 个工作流数量不变；自动识别 `easy.query-records`（`query` vs `keyword`/`records`）与 `manual.confirm`（`payload` vs `confirmed`/`note`）契约差异。
- **`T02`（PASS）**：追加合成第 9 个能力并乱序传入后自动发现且排序稳定；重复 ID（`DUPLICATE_CAPABILITY_ID`）、缺节点、缺定义（`MISSING_CAPABILITY_DEFINITION`，不可连线）、版本不一致均有明确诊断。
- **`T03` & `T10`（PASS）**：声明 `tableText: string` 绑定 `parse.rawText`，连接 `parse.records → filter.records → dedup.records → export.records`，3 条容器连接匹配，导出端口显示 `artifactRef`；未声明行内字段时明确提示「数组类型匹配，尚未确认 status、caseVolume 字段」，声明后消除警告。
- **`T04` & `T05`（PASS）**：完整拦截原编译器 4 类漏判：`parse.total → filter.records`（错误码 `TYPE_MISMATCH`，中文提示「解析文本/表格记录的 total 是整数，记录条件过滤的 records 需要数组」）、`parse.unknown`（`MISSING_OUTPUT_PORT`）、重复 `stepId`（`DUPLICATE_STEP_ID`）、空 `inputs[]` 引用 `tableText`（`UNDECLARED_WORKFLOW_INPUT`）。
- **`T06`（PASS）**：自引用（`SELF_REFERENCE`）、前向引用（`FORWARD_STEP_REFERENCE`）、3 节点环（`CYCLE_DETECTED`，并修复递归字段穿透时的栈溢出保护）与合法菱形 DAG 全部正确区分。
- **`T07`–`T09`（PASS）**：未来版本（`FUTURE_CAPABILITY_VERSION`）、`""`/`0`/`false` 显式常量不误判缺失、6 类来源及未知来源（`UNSUPPORTED_BINDING_SOURCE`）、路径防护（拒绝 `__proto__` / 空段 / 越界深度）、`manual` 始终需人工、`write`/`internal`/`restricted` 始终阻断（`supportsDryRun=true` 不可绕过）。
- **`T11`（PASS）**：删除被引用步骤不自动改接相邻同名能力、撤销/重做、推荐排序（兼容/待核对/不兼容）与上限（32 步 / 128 绑定 / 50 历史）均通过。
- **`T12`（PASS）**：`knowledge-ocean-impact.test.ts`（13/13）与 `knowledge-ocean-publish.test.ts`（1/1，7 场景）覆盖 G1、G2 及 `C0`–`C6`。

## 04　纯函数与浏览器性能基准

### 纯函数基准（预热 10 次后连续 100 次，固定结构）

- `8 caps`（4 步演示链）：P50 = `0.016ms`、P95 = `0.028ms`、max = `0.035ms`
- `100 caps / 32 steps / 128 bindings`：P50 = `0.183ms`、P95 = `0.548ms`、max = `1.713ms`（远低于 `16ms` 目标）

### 浏览器 E2E 矩阵（9/9 全部通过，0 外部请求，0 下载，0 页面错误）

| 套件 | 目标 | 关键结果 | 状态 |
|---|---|---|---|
| `knowledge-ocean-composition.e2e.mjs` | `default` | `coldP50=414.682ms`, `coldP95=460.92ms`, `warmP50=172.224ms`, `warmP95=250.799ms`, `G3=1L/1L/1L`, `20 cycles: 214→214` | PASS |
| `knowledge-ocean-composition.e2e.mjs` | `chrome108` | `coldP50=428.001ms`, `coldP95=525.275ms`, `warmP50=183.16ms`, `warmP95=319.257ms`, `G3=1L/1L/1L`, `20 cycles: 214→214` | PASS |
| `knowledge-ocean-explorer.e2e.mjs` | `default` / `chrome108` | `coldEnterMs=1290` / `1228`, `workflows=21`, `externalRequests=0` | PASS |
| `knowledge-ocean-impact.e2e.mjs` | `default` / `chrome108` | `scenarios=8/8`, `sync500Ms=434.98` / `421.28`, `frame500Ms=117474.3` / `108629.7` | PASS |
| `knowledge-ocean-runtime-replay.e2e.mjs` | `dist-e2e` / `dist-e2e-chrome108` | `coldEnterMs=921` / `1004.69`, `forbidden=0` | PASS |
| `workflow-custom-capabilities.e2e.mjs` | `default` | Scenario A + Scenario B passed | PASS |

### 完整 `composition` 20 轮冷/热样本（ms）

- **`default` `coldOpen`**：`[304.684, 423.051, 381.831, 429.817, 407.139, 405.25, 423.534, 414.682, 328.442, 460.92, 458.624, 436.915, 325.688, 411.9, 405.873, 434.77, 411.804, 430.452, 593.791, 423.597]`
- **`default` `warmOpen`**：`[28.518, 226.715, 154.751, 155.682, 36.066, 108.53, 153.788, 227.292, 153.129, 227.292, 155.719, 162.683, 172.239, 172.876, 362.226, 249.332, 172.224, 250.799, 173.051, 173.175]`
- **`chrome108` `coldOpen`**：`[392.264, 369.324, 525.275, 384.845, 603.514, 456.064, 411.321, 502.017, 458.898, 507.707, 406.451, 423.2, 428.001, 439.659, 440.412, 409.306, 417.092, 490.291, 460.228, 418.185]`
- **`chrome108` `warmOpen`**：`[501.105, 223.784, 223.276, 225.606, 154.292, 225.551, 152.365, 211.691, 152.876, 223.731, 224.879, 107.147, 153.032, 160.652, 170.957, 83.022, 245.303, 183.16, 173.814, 319.257]`

## 05　静态门禁与隔离证明

- `observability:catalog:check`（21 workflows / 29 metrics）：**PASS**
- `ocean:scan`（2,974 节点 / 9,555 边 / 11,760 证据 / 8 capability）与 `ocean:check`：**PASS**
- `knowledge-ocean-composition-isolation.test.ts`：6 个纯模块 + 3 个 Vue 组件对 `workflow/capabilities/runtime.ts`、`workflow/runtime/execution-runtime.ts`、`customer/xlsx-table.ts`、`telemetry/persistence/indexed-db.ts` 等执行/持久化/遥测写路径的传递运行时可达性为 **0**：**PASS**
- `vitest`：`knowledge-ocean` + `capabilities-engine` + `qa-reaccept` + `e2e-shards`（**7/7 files, 63/63 tests PASS**）；`telemetry`（**57/57 files, 331/331 tests PASS**）；`architecture`（**24/24 files, 107/107 tests + isolation PASS**）
- `lint`（0 errors, 0 warnings）/ `format:check` / `scan:secrets`（0 errors）：**PASS**
- `build:ci` / `verify:dist` / `build:chrome108` / `verify:chrome108` / `build:e2e` / `build:e2e:chrome108`：**PASS**；递归扫描 `dist` 与 `dist-chrome108` 测试钩子 **0 命中**
- 真实 Chrome 108 / 360 浏览器二进制、物理 GPU 渲染、远端 GitHub Actions CI：**NOT RUN**

## 06　四项放行建议

1. **静态探索**：**建议放行**（双目标探索、PDF.js 3→1→3、G3 窄栏排版修复均通过）。
2. **可选变更摘要**：**G1、G2 已闭合，允许按需试用**（跨目标证明借用已拦截、单侧验证范围已如实披露；保留 `patmail.knowledgeOcean.changeSummary.disabled` 独立回滚开关）。
3. **只读预演试用**：**建议按显式开关开放试用**（默认 OFF，`patmail.knowledgeOcean.composition.enabled = '1'` 启用，`patmail.knowledgeOcean.composition.disabled = '1'` 一键关闭；四步演示、双目标 E2E、只读隔离与 0 下载/0 持久化全部通过）。
4. **正式分发**：**暂不放行**（未推送远端 CI、未在真机 Chrome 108/360 与物理 GPU 验证；自动执行与保存为正式工作流不在本阶段范围）。

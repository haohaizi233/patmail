# PatMail 知识海洋 · Phase 14.4 验收报告

**资产变更影响分析、依赖证据与复用检索（含 Phase 14.3-R 稀疏回放空首页修复与测试钩子隔离）**

- **起点基线**：`a53b8db8c4d4d244fe644a198b5c6d41f94ab852`
- **历史对照基线**：`d87e8d75218b051212586117c7c7fa44a7457722`
- **运行回放默认状态**：`KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED = false`（保持关闭）

## 1. 逻辑提交链

| 提交 | 阶段 | 说明 |
| --- | --- | --- |
| `595f2dab` | `14.4-0` | `fix(ocean): fix sparse replay empty-page continuation and isolate production E2E test hooks` |
| `66d23c76` | `14.4-A1/A2` | `feat(ocean): add snapshot binding, safe git diff, and three-source change attribution` |
| `c44e0c78` | `14.4-A3/A4` | `feat(ocean): add credible reverse-impact engine, witness verifier, and ocean:impact CLI` |
| `c58b8834` | `14.4-B` | `feat(ocean): add on-demand asset impact drawer, ranked search, path isolation, and 2D fallback parity` |
| 本提交 | `14.4-C` | `feat(ocean): add impact E2E, CI sharding, perf benchmarks, contracts, and Phase 14.4 acceptance report` |

## 2. 固定历史样例对照（`d87e8d75..a53b8db8`）

在两个独立的临时 detached `git worktree` 上使用统一扫描器构建并校验（执行后已彻底清理临时 worktree）。脱敏摘要见 [phase14-4-historical-sample.json](phase14-4-historical-sample.json)。

- `base`（`d87e8d75`）：`2,928` 节点 / `9,434` 边 / `11,641` 证据 / `110` 诊断 / `21` 工作流 / `857` 扫描文件 / `90` 未解析 / `generatorVersion=14.0.0`
- `head`（`a53b8db8`）：`2,928` 节点 / `9,434` 边 / `11,643` 证据 / `110` 诊断 / `21` 工作流 / `857` 扫描文件 / `90` 未解析 / `generatorVersion=14.0.0`
- Git 改动文件：`24`（`mapped_src_module=14`、`unmapped_other=1`、`tests=7`、`docs=1`、`ci_or_scripts=1`；`src` 下共 `15` 个文件，`14` 个文件路径直接命中 `evidence.json`；总桶守恒 `24 === 24`）
- 图差异：六类节点/边语义变化均为 `0`，展示变化 `0`，定位变化 `187`
- `ocean:impact compare` 生成 `14` 个文件级种子、`19` 行去重工作流（`P3_file_level`），`reportDigest=c6d1c42ff3509cf22987346cebf12b1b37689c3bab75111c4cfa64bc498338e5`
- `ocean:impact verify`：`{ "ok": true, "errors": [] }`（exit `0`）

### 关键资产核对（`I10`）

| 目标资产 | 直接上游节点数 | 可达工作流去重数 | 说明 |
| --- | ---: | ---: | --- |
| `external:pdfjs-dist/legacy/build/pdf.mjs` | 3 | 3 | `lawArticleRemarks`、`publicationIntake`、`qihu360Workspace`；全图与 `business` / `engineering` 投影完全一致 |
| `module:src/app/components/FileManageMail.vue` | 2 | 3 | `file-manage`、`pct-pengcheng`、`pct-reminder`；直接上游数（2）与去重工作流数（3）不同 |
| `module:src/app/pages/FeeReduceWorkflowPage.vue` | 2 | 1 | 仅 `feeReduce`；同一工作流的多条引用路径去重为 1 |
| `module:src/telemetry/persistence/indexed-db.ts` | 5 | 19 | 公共底层基础设施；静态可达不代表所有工作流分支在运行时均实际调用，复用页签显式提示分层约束 |

另含受控删除边样例（`I11`：`entry:alpha -> module:shared` 在 `base` 存在、`head` 移除），确认标注 `only_in_base` 且可通过 `baseSnapshot` 独立复验。

## 3. 验收矩阵

| 编号 | 验收项 | 状态 | 直接证据 |
| --- | --- | --- | --- |
| R01 | 首批 0 条、`done=false`、第二页命中 | **PASS** | `knowledge-ocean-runtime-replay.test.ts` (0/1/4999/5000/5001) + 原包 `qa143R-extra.test.ts` 6/6 + `sparse-plus.mjs` 双目标 exit 0 |
| R02 | 跨账号切换、撤权、并发追加、异常重试 | **PASS** | `knowledge-ocean-runtime-replay.test.ts` (25/25) + 原包 `qa143.test.ts` 17/17 + 双目标 replay E2E |
| I01 | 图语义零差异时文件种子仍进入分析 | **PASS** | `knowledge-ocean-impact-changes.test.ts` + 历史 `d87e8d75..a53b8db8`（0 语义变化 / 14 种子） |
| I02 | 语义/文件/定位三类变化独立 | **PASS** | `knowledge-ocean-impact-changes.test.ts` + 历史样例（187 定位变化零误报） |
| I03 | 删除、重命名、中文路径、同名文件、桶守恒 | **PASS** | `knowledge-ocean-impact-changes.test.ts` (4/4) |
| I04 | 单调用点边变更隔离（含条件调用点不误报 confirmed） | **PASS** | `knowledge-ocean-impact.test.ts` |
| I05 | 强证明优先（长确认胜短条件）、环、菱形、候选排除、穷举对照 | **PASS** | `knowledge-ocean-impact.test.ts` brute-force oracle |
| I06 | 排除 `reExports`/`contains`/`measuredBy`/`observed`/未知边与默认 `importsType` | **PASS** | `knowledge-ocean-impact.test.ts` |
| I07 | `N-1/N/N+1` 深度/节点/边/witness 预算独立精确 | **PASS** | `knowledge-ocean-impact.test.ts` |
| I08 | `unknown_target`/`isolated_no_references`/`candidate_only`/`credible_impact`/`budget_limited` | **PASS** | `knowledge-ocean-impact.test.ts` |
| I09 | 摘要/视图/owner/断链/未绑定证据/重复工作流/绝对路径篡改拒绝 | **PASS** | `knowledge-ocean-impact.test.ts`（CLI exit `3`）+ `knowledge-ocean-impact-ui.test.ts` |
| I10 | PDF.js 及 3 个核心资产全图与两投影一致 | **PASS** | `knowledge-ocean-impact.test.ts`（`[3,3]` / `[2,3]` / `[2,1]` / `[5,19]`） |
| I11 | 旧版删除边受控样例与 `catalogDigest` 变化提示 | **PASS** | `knowledge-ocean-impact.test.ts` + `knowledge-ocean-impact-changes.test.ts` |
| I12 | 乱序输入确定性、零绝对路径 | **PASS** | `knowledge-ocean-impact.test.ts` |
| U01 | 真实入口搜索 PDF.js → 按住/释放工作流隔离 → 三页签 → 跳转与返回 → Esc | **PASS** | `knowledge-ocean-impact.e2e.mjs`（`dist` 与 `dist-chrome108` 均 PASS） |
| U02 | 2D 兼容模式、键盘操作、`prefers-reduced-motion`、`1366×768` / `1920×1080` | **PASS** | `knowledge-ocean-impact.e2e.mjs`（真实 360/Chrome 108 硬件真机为 **NOT RUN**） |
| U03 | 快速 `business → engineering → business`、未提供变更摘要优雅提示 | **PASS** | `knowledge-ocean-impact.e2e.mjs` + `knowledge-ocean-impact-ui.test.ts` |
| U04 | 回放关闭、无账号、离线状态下静态反查 0 外网请求/0 报错 | **PASS** | `knowledge-ocean-impact.e2e.mjs`（`externalRequests=0`） |
| U05 | 静态模式与运行回放互切、测试钩子生产隔离 | **PASS** | `dist` & `dist-chrome108` 零测试钩子命中；`dist-e2e` & `dist-e2e-chrome108` replay E2E PASS |
| P01 | 500 次切换 + 20 轮冷/热采样 + 资源无持续增长 | **PASS** | 见下表（`trackedResources: 178 → 178`、`layoutSolveCount: 0`） |
| HW | 物理 360 / Chrome 108 浏览器二进制与实体 GPU 真机测试 | **NOT RUN** | 本机仅使用 Playwright Chromium `159.0.8154.6` + `chrome108` 构建目标 + SwiftShader 软件 WebGL |

## 4. 性能样本与产物体积增量

原始样本见 [phase14-4-perf-samples.json](phase14-4-perf-samples.json)（nearest-rank `ceil(n*p)-1`，软件渲染环境：Playwright Chromium `159.0.8154.6` / SwiftShader / `win32 10.0.19045 x64` / 20 CPU / 31.8 GB RAM）：

| 指标 | 默认目标（`dist`） | 兼容目标（`dist-chrome108`） |
| --- | ---: | ---: |
| 20 轮隔离页冷进 P50 / P95 / Max | `452.715ms` / `810.832ms` / `849.32ms` | `438.502ms` / `661.173ms` / — |
| 20 轮同页重进 P50 / P95 / Max | `201.913ms` / `452.944ms` / `605.231ms` | `415.377ms` / `485.496ms` / — |
| 500 次切换总耗时 / `layoutSolveCount` | `537.01ms` / `0` | `913.94ms` / `0` |
| `trackedResources`（500 次前 → 后） | `178 → 178`（零增长） | — |
| 检索 / 首屏证据（单次采样） | `12.065ms` / `322.254ms` | — |

### 产物体积变化（Phase 14.4-0 → Phase 14.4-C）

| 产物 | 变化前 | 变化后 | 增量 |
| --- | ---: | ---: | ---: |
| `KnowledgeOceanExplorer.js` | `162.24 kB` / `50.75 kB gz` | `194.23 kB` / `60.38 kB gz` | `+31.99 kB` / `+9.63 kB gz` |
| `KnowledgeOceanExplorer.css` | `8.45 kB` / `2.27 kB gz` | `10.11 kB` / `2.60 kB gz` | `+1.66 kB` / `+0.33 kB gz` |
| `business` v2 bundle | `445.5 kB` / `45.9 kB gz` | `445.7 kB` / `46.0 kB gz` | `+0.2 kB` / `+0.1 kB gz` |
| `engineering` v2 bundle | `9964.7 kB` / `1050.1 kB gz` | `9964.9 kB` / `1050.2 kB gz` | `+0.2 kB` / `+0.1 kB gz` |
| `impact-summary.json`（默认构建） | `0 B` | `0 B` | 默认按需/可选，未内置 |

## 5. 主要验证命令与退出码

- `pnpm --dir patmail-extension build:ci` && `verify:dist`：**exit 0**
- `pnpm --dir patmail-extension build:chrome108` && `verify:chrome108`：**exit 0**
- `pnpm --dir patmail-extension build:e2e` && `build:e2e:chrome108`：**exit 0**
- 生产测试钩子扫描（`dist/` 与 `dist-chrome108/`）：**0 命中**（`TEST_HOOK_ISOLATION=PASS`）
- `pnpm --dir patmail-extension observability:catalog:check`：**exit 0**（21 workflows, 29 metrics）
- `pnpm --dir patmail-extension architecture:check`：**exit 0**（862 files, 2,752 edges, 0 cycles, 23 test files / 101 tests）
- `pnpm --dir patmail-extension typecheck`：**exit 0**
- `pnpm --dir patmail-extension exec vitest run tests/unit/telemetry tests/integration/telemetry-e2e-runtime.test.ts --maxWorkers=2`：**exit 0**（57 files / 331 tests）
- `node patmail-extension/scripts/ci/run-e2e.mjs knowledge-ocean-explorer`（`dist`）：**exit 0**（80.8s）
- `node patmail-extension/scripts/ci/run-e2e.mjs knowledge-ocean-impact`（`dist`）：**exit 0**（95.0s）
- `node patmail-extension/scripts/ci/run-e2e.mjs knowledge-ocean-runtime-replay`（`dist-e2e`）：**exit 0**（72.0s）
- `$env:PATMAIL_BUILD_TARGET='chrome108'; $env:PATMAIL_CHROME108_COMPAT_SHIM='1'` 三套 E2E：**exit 0**（78.7s / 99.0s / 66.0s）

## 6. 独立回滚开关

所有新能力均支持独立关闭，无需清理数据库或改动遥测队列：

- 关闭静态资产影响抽屉：`localStorage.setItem('patmail.knowledgeOcean.impact.disabled', '1')`
- 关闭「本次变更」摘要页签：`localStorage.setItem('patmail.knowledgeOcean.changeSummary.disabled', '1')`
- 关闭探索器入口：`localStorage.setItem('patmail.knowledgeOcean.disabled', '1')`
- 关闭运行回放：默认即为 `false`，若曾开启则执行 `localStorage.removeItem('patmail.knowledgeOcean.runtimeReplay.enabled')`

## 7. 放行三问

1. **能否开放静态影响分析？**
   **可以（限只读静态探索用途）。** 全流程离线只读、零外网请求、零业务/遥测副作用，已通过 `I01–I12`、`U01–U04`、`P01` 与双构建目标验证，并具备独立回滚开关。真机 360/GPU 环境仍建议后续补充实测。
2. **能否开放回放？**
   **暂不开放，保持默认关闭（`false`）。** 14.4-0 稀疏分页空首页 P1 缺陷已闭环、测试钩子已从生产构建彻底隔离；但面向真实员工开放仍需完成真实授权链与目标真机 360/Chrome 108 验证。
3. **是否具备发布产物？**
   **尚非正式发布产物，仅具备本机预发布验证构建。** 本机 `dist/` 与 `dist-chrome108/` 已通过 `verify:dist` / `verify:chrome108` 且零测试钩子泄露；按任务约束未执行推送、打包发布或打标签，且物理 Chrome 108 / 360 与实体 GPU 真机为 `NOT RUN`。

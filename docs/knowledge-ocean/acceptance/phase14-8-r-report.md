# PatMail Phase 14.8-R 受控沙箱试运行最终收口验收报告

- 日期：2027-01-02
- 仓库：`haohaizi233/patmail`（`main`）
- 基线 SHA：`1aef2b3b08891b2a1d8b91b2c821b8d6f111fcef`
- 工程修复提交：`5123f170` → `1e983039` → `4cb031ea` → `14c9fd09` → `fde7e118` → `0d9801c7` → `c306d877`
- 默认开关：`KNOWLEDGE_OCEAN_TRIALS_ENABLED = false`（保持默认关闭，未发布、未部署、未开启生产 gate）

## 1. 结项结论

Phase 14.8-R 九项验收项（`R01`–`R09`）已全部完成工程化修复与独立验证：
- 未修改的 Phase 14.8 独立复现探针（`repro14.8/trial-probe.test.ts`）从基线 **8 failed | 1 passed (9)** 提升至 **9 passed (9)**（退出码 `0`）。
- 未修改的 Phase 14.7 独立复现探针（`previous-14.7/{repo,ui}-probe.test.ts`）保持 **5 passed (5)**（退出码 `0`）。
- 双目标（`default` / `chrome108`）真实 Chromium MV3 沙箱 + 强制零跳过真实 UI 端到端测试（`knowledge-ocean-trials.e2e.mjs`）10/10 必经步骤全部 **PASS**，全存储域零持久化审计 **0 命中**。
- `KNOWLEDGE_OCEAN_TRIALS_ENABLED` 仍默认关闭；物理 Chrome 108 / 360 浏览器真机仍标注 **NOT RUN**（兼容构建已在现代 Chromium 完成验证，不等同于真机实测）。

## 2. R01–R09 处置总表

| ID | 严重度 | 处置 | 主要变更路径 | 负例验证 | 基线观测 (`1aef2b3b`) | 修复后观测 | CI / 门禁 | 残余风险 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R01 | P1 | 已修复 | `src/app/composables/useDesignTrials.ts` | `qa149-independent.test.ts` R01；`trials-session-fencing.test.ts` | 关闭抽屉后切账号，`plan=kd_qa_a`、`inputRetained=true`、`headRetained=true` | `plan=null`、`activeHead=null`、`rawInputs={}`，所有 watcher 无条件执行 `invalidateSession` | 独立探针 PASS；本地全绿 | 无已知内存残留 |
| R02a | P1 | 已修复 | `src/app/composables/useDesignTrials.ts` | `qa149-independent.test.ts` R02a；`trials-session-fencing.test.ts` | A load 延迟，B 先完成，A 晚到覆盖为 `kd_qa_a` | `expected='kd_qa_b', actual='kd_qa_b'`；仅当前 `activeFence` 可写入状态或清除 `loadingPlan` | 独立探针 PASS；本地全绿 | 无 |
| R02b | P1 | 已修复 | `src/app/composables/useDesignTrials.ts` | `qa149-independent.test.ts` R02b；`trials-session-fencing.test.ts` | 关闭抽屉后晚到 load 写入隐藏 `plan=kd_qa_a` | `closed=true, plan=null`；resolve/reject 均无副作用 | 独立探针 PASS；本地全绿 | 无 |
| R03 | P1 | 已修复 | `src/app/composables/useDesignTrials.ts`；`src/app/workflow-trials/review-authority.ts` | `qa149-independent.test.ts` R03；`trials-authoritative-start.test.ts`；E2E `r03-live-missing-version-blocks-start` | `version=null, health=missing_version` 仍 `transports=1, summary=succeeded` | `transports=0` 阻断；全量重验 `health/head/version/lifecycle/compatibility/digest/source/planDigest/policy/catalog/inputs` | 独立探针 PASS；真实 IDB 删版本 E2E 0 iframe | 本地 IDB 事务非跨端线上锁 |
| R04 | P1 | 已修复 | `src/app/composables/useDesignTrials.ts` | `qa149-independent.test.ts` R04；`trials-session-fencing.test.ts` | A 取消完成迟到，将 B 的 `review` 覆盖为 `result/cancelled` | `plan='kd_qa_b', phase='review', summary=null`；按 `runOwner` 隔离全部回调与 `finally` | 独立探针 PASS；本地全绿 | 无 |
| R05a | P1 | 已修复 | `src/app/workflow-trials/runner.ts` | `qa149-independent.test.ts` R05a；`trials-retention-budgets.test.ts`（含末步人工暂停撤销） | 末步返回前 scope 失效，仍返回 `succeeded` | `status='revoked'`，输出被丢弃且不进入 trace/summary | 独立探针 PASS；本地全绿 | 无 |
| R05b | P1 | 已修复 | `src/app/workflow-trials/runner.ts`；`sandbox-host.ts`；`sandbox-entry.ts`；`sandbox-protocol.ts` | `qa149-independent.test.ts` R05b；`trials-retention-budgets.test.ts` | `chainBudgetMs=5`、实际耗时 `28ms`，仍返回 `succeeded` | `status='timed_out'`；宿主单调时钟 (`performance.now`) 强校验并主动终止 | 独立探针 PASS；本地全绿 | 无 |
| R06 | P1 | 已修复 | `src/workflow/trials/limits.ts`；`resolver.ts`；`useDesignTrials.ts`；`runner.ts`；`DesignTrialDrawer.vue` | `qa149-independent.test.ts` R06；`trials-retention-budgets.test.ts`（含 262144/262145 边界与未声明键） | 聚合输入 `300638 > 262144`，`parsedOK=true, canStart=true` | UI `parsedOK=false, canStart=false`，runner 独立拒绝且 `transports=0` | 独立探针 PASS；本地全绿 | 无 |
| R07 | P1 风险 (CR) | 已修复 | `src/app/pages/WorkflowPage.vue`；`KnowledgeOceanExplorer.vue`；`PersonalDesignsPanel.vue`；`DesignTrialDrawer.vue`；`contracts.ts` | `trials-graph-locate.test.ts`（真正进入定位态后测 A→B、connectionVersion、route、gate） | 非空 scope A→B 不清理 `trialLocateTarget`；Explorer 收到 `null` 不解锁节点 | 完整 `TrialLocateOwnerContext` 监听全部 epoch/route/gate；Explorer 对称恢复视角与 `unpin()`；无资产显示「当前版本无对应资产」 | 单测 PASS；E2E 定位与退出 PASS | 无 |
| R08 | P1 缺口 (CR) | 已修复 | `src/workflow/trials/limits.ts`；`trace.ts`；`runner.ts`；`contracts.ts` | `trials-retention-budgets.test.ts`（R08a 8 步可释放链 + R08b 并行 >1MiB 显式失败） | 仅终态 summary 裁剪，运行时无实时预算与消费后释放 | `TrialMemoryBudgetLedger` + `computeStepLastConsumerIndex` 实时减账；超限显式失败 `TRIAL_MEMORY_BUDGET_EXCEEDED` | 单测 PASS；20x 循环 `residualIframes=0` | JS heap 精确字节不可直接度量，以 UTF-8 序列化字节核算 |
| R09 | P1 证据缺口 | 已修复 | `tests/e2e/knowledge-ocean-trials.e2e.mjs`；`docs/knowledge-ocean/acceptance/phase14-8-perf-samples.json` | 双目标真实 Chromium 10/10 强制步骤（无 `if` 跳过） | 原 UI Flow 存在 `if` 跳过；sentinel 仅查 LS 与 `chrome.storage.local` | 强制走完保存→卡片试运行→输入变更失票→运行→定位→编辑器契约失败→定位→A→B→A→全量零持久化审计→R03 删版本→回退与 4 视口 | `default` 13.0s PASS；`chrome108` 25.8s PASS | 物理 Chrome 108/360 真机待测 |

## 3. 未修改独立探针复测结果（修复前后对比）

- Phase 14.8 独立探针（`repro14.8/trial-probe.test.ts`，Node v26 使用 `--localstorage-file` 提供标准 Web Storage，测试源码未做任何修改）：
  - 基线 (`1aef2b3b`)：退出码 `1`，**8 failed | 1 passed (9)**（仅 `CONTROL` 通过，`R01`、`R02a`、`R02b`、`R03`、`R04`、`R05a`、`R05b`、`R06` 失败）
  - 修复后 (`0d9801c7`)：退出码 `0`，**9 passed (9)**（`CONTROL succeeded`、`R01` 清理、`R02a actual='kd_qa_b'`、`R02b plan=undefined`、`R03` 阻断、`R04 phase='review'`、`R05a status='revoked'`、`R05b status='timed_out'`、`R06` 拒绝）
- Phase 14.7 独立探针（`previous-14.7/{repo,ui}-probe.test.ts`，未修改）：
  - 基线 (`1aef2b3b`)：退出码 `0`，**5 passed (5)**
  - 修复后 (`0d9801c7`)：退出码 `0`，**5 passed (5)**

## 4. 双目标真实 Chromium E2E 与零持久化审计（`docs/knowledge-ocean/acceptance/phase14-8-perf-samples.json`）

| 指标 | `default` (`minChrome=114`, HeadlessChrome `159.0.8154.6`) | `chrome108` (`minChrome=108`, HeadlessChrome `159.0.8154.6`) | 预算 | 结论 |
| --- | --- | --- | --- | --- |
| 沙箱建立到 ready (`n=21`) | 53.4 / 59.1 / 81.5 ms | 50.7 / 56.5 / 72.1 ms | ≤ 800 ms | PASS |
| 三步 1,000 行试运行 (`n=20`) | 8.6 / 10.3 / 11.5 ms | 8.3 / 9.3 / 11.1 ms | ≤ 500 ms | PASS |
| 取消/销毁到关闭 (`n=21`) | 0.1 / 0.2 / 0.2 ms | 0.1 / 0.2 / 0.3 ms | ≤ 150 ms | PASS |
| 无限循环强制终止 | 82.5 ms | 87.2 ms | 可终止 | PASS |
| 20 次开闭残留 iframe | `0` | `0` | `0` | PASS |
| 零下载 / 零外部请求 / 试运行期零 EASY 请求 | `true / true / true` | `true / true / true` | 全部为 `0` | PASS |
| 全存储域唯一 sentinel 审计 | `0` 命中 | `0` 命中 | `0` 命中 | PASS |

检查的存储域（均 **0 命中**，且设计库 `heads`/`versions`/`receipts` 与 `patmail-recovery` 计数前后一致）：
- `localStorage`、`sessionStorage`、`chrome.storage.local`、`chrome.storage.session`
- IndexedDB：`patmail-automation-tasks`、`patmail-execution-ledger`、`patmail-ocean-designs`、`patmail-rag`、`patmail-recovery`、`patmail-telemetry`

## 5. 本地全量质量门禁结果

- `vitest` 专项单元与集成回归（`workflow-trials` / `workflow-designs` / `knowledge-ocean` / `capabilities-engine` / `qa-reaccept` / `e2e-shards`）：**26/26 文件，189/189 用例 PASS**
- `architecture:check`（含全部知识海洋隔离与架构测试）：**27/27 文件，113/113 用例 PASS**
- `vue-tsc --noEmit`：**0 errors（PASS）**
- `eslint-ratchet`：**0 errors / 0 warnings（PASS）**
- `prettier format:check`：**PASS**
- `docs:check`：**PASS（0 errors, 0 legacyIssues, 0 grandfathered）**
- `ocean:check`：**PASS（`ok: true, errors: []`）**
- `scan:secrets`：**PASS（0 errors）**
- `licenses:check`：**PASS（29/29）**
- `build:ci` / `verify:manifest` / `verify:dist`：**PASS**
- `build:chrome108` / `verify:chrome108`：**PASS（510 个 JS 文件校验通过，`minimum_chrome_version=108`）**
- 双目标 E2E 产物（`dist-e2e`、`dist-e2e-chrome108`）与 `knowledge-ocean-trials`：**PASS（13.0s / 25.8s）**

## 6. 已知限制与回退方式

1. **物理 Chrome 108 / 360 浏览器真机尚未实测（NOT RUN）**：当前 `chrome108` 兼容产物在 HeadlessChrome `159.0.8154.6` 中通过静态兼容审计与运行时 E2E，不等同于物理 Chrome 108 真机验证。
2. **默认保持关闭**：`KNOWLEDGE_OCEAN_TRIALS_ENABLED` 保持为 `false`，未提前进入 Phase 14.9（发布候选与生产执行资格审核）。
3. **回退方式**：写入 `localStorage.setItem('patmail.knowledgeOcean.trials.disabled', '1')` 并刷新页面即可立即隐藏全部试运行入口并撤销活跃会话，历史个人设计与普通工作台不受影响（已在双目标 E2E `rollback-and-viewports` 步骤实测通过）。

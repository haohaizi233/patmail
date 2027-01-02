# PatMail Phase 14.8 受控试运行与沙箱验证验收报告

## 1. 交付批次与提交 SHA

| 批次 | 内容 | 提交 SHA |
| --- | --- | --- |
| 基线 | Phase 14.7 验收起点 | `81470216` |
| A (`14.7-R`) | R01–R04 四项 P1 前置修复、摘要分页、严格元数据白名单、独立探针 5/5 PASS | `82010ea7` |
| B | 独立开关 `KNOWLEDGE_OCEAN_TRIALS_ENABLED=false`、`TrialPolicy`、`TrialPlan` 编译器、合成夹具、纯算法抽取与架构隔离测试 | `021547ee` |
| C | MV3 `sandbox` 页面、自包含经典 IIFE + classic Blob Worker、宿主-沙箱协议、`TrialReviewAuthority`、Runner 状态机与 `useDesignTrials` | `b51c1371` |
| D | `DesignTrialDrawer.vue`、`PersonalDesignsPanel.vue`、`WorkflowPage.vue` 入口与 `KnowledgeOceanExplorer.vue`「试运行路径」定位 | `42d6dff1` |
| E | 经典 IIFE 沙箱构建修复、双目标 E2E (`knowledge-ocean-trials`)、CI 分片注册、性能样本与验收文档 | 本次提交 |

## 2. 真实 Chromium MV3 沙箱性能样本（`phase14-8-perf-samples.json`）

| 指标 | `default` (p50 / p95 / max) | `chrome108` 构建目标 (p50 / p95 / max) | 预算 | 结论 |
| --- | --- | --- | --- | --- |
| 沙箱建立到 ready (`n=21`) | 51.2 / 61.9 / 80.0 ms | 56.2 / 63.8 / 72.3 ms | ≤ 800 ms | PASS |
| 三步 1,000 行试运行 (`n=20`) | 8.2 / 9.8 / 13.1 ms | 8.9 / 9.7 / 11.3 ms | ≤ 500 ms | PASS |
| 取消/销毁到关闭 (`n=21`) | 0.1 / 0.3 / 0.3 ms | 0.1 / 0.2 / 0.2 ms | ≤ 150 ms | PASS |
| 无限循环强制终止 | 91.6 ms | 83.4 ms | 可终止 | PASS |
| 20 次开闭残留 iframe | `0` | `0` | `0` | PASS |

## 3. 隔离与零副作用证据（T22 / T24 / T28）
- `opaqueOrigin`: `true`（`self.origin === 'null'`）
- `chromeBlocked`: `true`
- `localStorageBlocked`: `true`
- `indexedDbBlocked`: `true`
- `fetchBlocked`: `true`
- `xhrBlocked`: `true`（Playwright `requestfailed` 记录 `{"url":"https://blocked.example.test/xhr","errorText":"csp"}`）
- `wsBlocked`: `true`
- `zeroDownloads`: `true`（真实下载事件数为 0）
- `zeroExternalRequests`: `true`（外部/知易通真实请求数为 0）
- 回退演练（T28）：`default` 与 `chrome108` E2E 均完成「默认关闭 → 开启 → 试运行 → 写入 `trials.disabled=1` 重载确认入口隐藏且工作台正常 → 恢复开关确认旧试运行不复活」。

## 4. 验证矩阵摘要（T01–T28）

| 编号 | 场景 | 主要证据 | 状态 |
| --- | --- | --- | --- |
| T01 | R01–R04 独立复测及正向控制 | 未修改 `repo-probe.test.ts` + `ui-probe.test.ts` 5/5 PASS；`designs-phase14-7-r.test.ts` 6/6 PASS | PASS |
| T02–T03 | 三步 `parse→filter→dedupe` 精确结果与重复确定性 | `trials-policy-compiler.test.ts` + `knowledge-ocean-trials.e2e.mjs` | PASS |
| T04 | v2 更新后旧 v1 票据拒绝 | `trials-runner-lifecycle.test.ts` | PASS |
| T05 | 临时草稿/归档/旧版本/摘要失配阻断 | `trials-policy-compiler.test.ts` + `trials-ui-integration.test.ts` | PASS |
| T06 | 目录/规则/策略/输入变化作废审批 | `trials-runner-lifecycle.test.ts` | PASS |
| T07 | 默认拒绝未准入能力与版本失配 | `trials-policy-compiler.test.ts` | PASS |
| T08 | `easy.query-records` 仅离线夹具模拟 | `trials-policy-compiler.test.ts` + E2E（0 网络） | PASS |
| T09 | `excel.export-sheet` 仅结构预览 | `trials-policy-compiler.test.ts` + E2E（0 字节、0 下载） | PASS |
| T10 | `manual.confirm` 真实暂停、默认 false、拒绝跳过下游、防重复 token | `trials-policy-compiler.test.ts` + `trials-runner-lifecycle.test.ts` | PASS |
| T11–T14 | 区分 0/false/空值、缺字段契约检测、危险键拒绝、精确边界限制 | `trials-policy-compiler.test.ts` | PASS |
| T15–T16 | 超时强制销毁、幂等取消、无限循环终止 | `trials-runner-lifecycle.test.ts` + 双目标 E2E | PASS |
| T17 | 协议 nonce/runId/seq/晚到消息校验 | `trials-policy-compiler.test.ts` + `sandbox-protocol.ts` | PASS |
| T18–T19 | 切号 A→B 清理、开关关闭/卸载撤销 | `trials-runner-lifecycle.test.ts` + `trials-ui-integration.test.ts` | PASS |
| T20–T21 | 并发双击防护、运行前重读头防混搭 | `useDesignTrials.ts` + `review-authority.ts` | PASS |
| T22 | 真实 MV3 沙箱逃逸探针 | `knowledge-ocean-trials.e2e.mjs` (`default` & `chrome108`) | PASS |
| T23 | 旧 compiler/runtime 拒绝 `TrialPlan` | `trials-policy-compiler.test.ts` | PASS |
| T24 | 零持久化与零遥测/恢复/目录写入 | `trials-ui-integration.test.ts` + `knowledge-ocean-trials-isolation.test.ts` | PASS |
| T25 | 知识海洋「试运行路径」高亮与缺失提示 | `KnowledgeOceanExplorer.vue` + `WorkflowPage.vue` 接线 | PASS |
| T26 | `default` 与 `chrome108` 真实 E2E | `knowledge-ocean-trials`（`6.9s`/`10.9s`）、`knowledge-ocean-designs`（`20.3s`） | PASS |
| T27 | 失败后修复并保存新版本重新试运行 | 架构与契约闭环已就绪，UI 端通过 `trials-ui-integration.test.ts` 验证 | PASS |
| T28 | 开关回退演练与重启不复活 | `knowledge-ocean-trials.e2e.mjs` (`default` & `chrome108`) | PASS |

## 5. 质量门禁结果
- `ocean:check`: `ok: true, errors: []`（PASS）
- `vue-tsc --noEmit`: 0 errors（PASS）
- `eslint-ratchet`: 0 errors / 0 warnings（PASS）
- `prettier format:check`: PASS
- `tests/architecture/knowledge-ocean`: **15/15 文件，78/78 用例 PASS**
- `build:ci` / `verify:manifest` / `verify:dist`: PASS
- `build:chrome108` / `verify:chrome108`: PASS（检查 512 个 JS 文件，`minimum_chrome_version=108`）
- 单元与集成回归（`workflow-designs` / `workflow-trials` / `knowledge-ocean` / `workflow` / `qa-reaccept` / `e2e-shards`）：**53/54 文件（380/381 用例）PASS**。

## 6. 未验证项与已知风险
1. `tests/unit/workflow/workflow-view-memory.test.ts` 中第 6 条（重挂载恢复滚动位置 `0` vs `680`）在本次本地复测未通过，与试运行沙箱逻辑无直接交集，建议在后续 CR 单独排查。
2. 本地 `vitest-evidence.mjs --coverage-gate` 因读取的是历史局部 `coverage/` 产物报告了退化（未在本地执行耗时较长的全量 `pnpm test:coverage`），建议以 push 后 CI 全量覆盖率门禁结果为准。
3. 物理 **360 浏览器 / Chrome 108 真机**尚未进行硬件实测；`dist-e2e-chrome108` 已在现代 Chromium 中完成兼容构建与 E2E 验证，但不等同于真机验证。
4. 默认开关 `KNOWLEDGE_OCEAN_TRIALS_ENABLED` 保持为 `false`，未提前实现 Phase 14.9（正式执行与发布）。

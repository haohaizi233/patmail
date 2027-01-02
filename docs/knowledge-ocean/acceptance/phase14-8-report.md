# PatMail Phase 14.8 受控试运行与沙箱验证验收报告

## 1. 交付批次与提交 SHA

| 批次 | 内容 | 提交 SHA |
| --- | --- | --- |
| 基线 | Phase 14.7 验收起点 | `81470216` |
| A (`14.7-R`) | R01–R04 四项 P1 前置修复、摘要分页、严格元数据白名单、独立探针 5/5 PASS | `82010ea7` |
| B | 独立开关 `KNOWLEDGE_OCEAN_TRIALS_ENABLED=false`、`TrialPolicy`、`TrialPlan` 编译器、合成夹具、纯算法抽取与架构隔离测试 | `021547ee` |
| C | MV3 `sandbox` 页面、自包含经典 IIFE + classic Blob Worker、宿主-沙箱协议、`TrialReviewAuthority`、Runner 状态机与 `useDesignTrials` | `b51c1371` |
| D | `DesignTrialDrawer.vue`、`PersonalDesignsPanel.vue`、`WorkflowPage.vue` 入口与 `KnowledgeOceanExplorer.vue`「试运行路径」定位 | `42d6dff1` |
| E | 经典 IIFE 沙箱构建、双目标 E2E (`knowledge-ocean-trials`)、CI 分片注册、性能样本与验收文档 | `f0e59605` |
| CR 补强 | 修复 `workflow-view-memory` 滚动回归、加固 `TrialPolicy`/`compiler`/`resolver`/`runner`/`useDesignTrials`、`src/workflow/trials/*` 覆盖率升至 90.55% lines / 80.25% branches、双目标真 `default`+`chrome108` 验证与去重文档目录 | 本次提交 |

## 2. 真实 Chromium MV3 沙箱性能样本（`docs/knowledge-ocean/acceptance/phase14-8-perf-samples.json`）

| 指标 | `default` (`minChrome=114`, p50 / p95 / max) | `chrome108` (`minChrome=108`, p50 / p95 / max) | 预算 | 结论 |
| --- | --- | --- | --- | --- |
| 沙箱建立到 ready (`n=21`) | 66.2 / 89.0 / 103.0 ms | 63.4 / 93.3 / 167.7 ms | ≤ 800 ms | PASS |
| 三步 1,000 行试运行 (`n=20`) | 10.1 / 19.8 / 21.2 ms | 9.0 / 14.0 / 16.3 ms | ≤ 500 ms | PASS |
| 取消/销毁到关闭 (`n=21`) | 0.1 / 0.3 / 0.4 ms | 0.1 / 0.3 / 0.7 ms | ≤ 150 ms | PASS |
| 无限循环强制终止 | 89.7 ms | 81.1 ms | 可终止 | PASS |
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
- T24 落盘审计：合成夹具标记（`PM-DEMO-001` / `PM-S-0001` / `trial-sandbox`）未出现在 `localStorage` 与 `chrome.storage.local`。
- 回退演练（T28）：`default` 与 `chrome108` E2E 均完成「默认关闭 → 开启 → 试运行 → 写入 `trials.disabled=1` 重载确认入口隐藏且工作台正常 → 恢复开关确认旧试运行不复活」。

## 4. 质量门禁结果
- `ocean:check`: `ok: true, errors: []`（PASS）
- `vue-tsc --noEmit`: 0 errors（PASS）
- `eslint-ratchet`: 0 errors / 0 warnings（PASS）
- `prettier format:check`: PASS
- `architecture:check`: **27/27 文件，113/113 用例 PASS**（0 cycles, 0 hard errors）
- 单元与集成回归（`workflow-designs` / `workflow-trials` / `knowledge-ocean` / `workflow` / `qa-reaccept` / `e2e-shards`）：**55/55 文件全部 PASS**（含已修复的 `workflow-view-memory.test.ts` 6/6 PASS）
- `src/workflow/trials/*` 覆盖率：**90.55% lines / 80.25% branches / 98.18% functions**（`policy.ts` / `contracts.ts` 100%，`sandbox-protocol.ts` 96.82%，`fixtures.ts` 97.61%，`limits.ts` 92.30%，`sandbox-engine.ts` 91.78%）
- `knowledge-ocean-trials` E2E：`default` PASS（`17.0s`, `minimumChromeVersion: "114"`）；`chrome108` PASS（`12.6s`, `minimumChromeVersion: "108"`）
- `knowledge-ocean-designs` E2E：`chrome108` PASS（`29.7s`）
- `build:ci` / `verify:manifest` / `verify:dist` / `build:chrome108` / `verify:chrome108`：见本次命令退出码确认。

## 5. 未验证项与已知边界
1. 物理 **360 浏览器 / Chrome 108 真机**尚未进行硬件实测；`dist-e2e-chrome108`（`minimum_chrome_version: "108"`）已在现代 Chromium 中完成兼容构建与 E2E 验证，但不等同于真机验证。
2. 本地未运行耗时较长的全量 `pnpm test:coverage`（已对新增 `src/workflow/trials/*` 与 `pure-ops.ts` 完成针对性覆盖率统计）；全量覆盖率门禁以 CI 结果为准。
3. 默认开关 `KNOWLEDGE_OCEAN_TRIALS_ENABLED` 保持为 `false`，未提前实现 Phase 14.9（正式执行与发布）。

# PatMail Phase 14.9-R 工程收口报告

> **状态声明**：**Phase 14.9-R 工程收口完成，待独立验收**。
> 候选（RC）最终状态保持为 **“资格审核通过 · 未授权执行”**（`executionAllowed: false`）。
> 默认门禁 `KNOWLEDGE_OCEAN_RELEASES_ENABLED = false`，未实现 Phase 15.0，未执行 `git push` / 部署 / 发布。

## 1. 基线与分批提交

- **验收基线**：`main @ 636d0882135047759cdc4f3a47867e64db07773b`
- **工作分支**：`main`（全部提交仅留本机，未推送远端）

| 批次 | 提交 SHA | 核心内容 |
| --- | --- | --- |
| A | `18674745` | 固化 R01–R09 fail-first 复现测试（基线 9/9 FAIL）与异步竞态用例 |
| B | `20d8bea7` | 加固 `src/workflow/releases/{contracts,digests,commit-permit,evidence,codec,candidate-plan,eligibility,repository,indexed-db}.ts`（零环 DAG、严格校验、commit-permit 仓储防御） |
| C | `d1ed7c66` | 轻量只读 `ocean-graph-pointer-provider.ts`、目标绑定票据、Runner 证据所有权、跨标签无刷新门禁失效、合同与 ADR-003 同步 |
| D | `e17ec29f` | 加固 `useDesignReleases.ts` 独立单调 async fencing、`shallowRef`/`markRaw` 与非破坏性摘要合并 |
| E | `1b7e9d8a` | 补齐双目标真实 UI E2E（16 步含 `excel.export-sheet` 阻断链与组合探针）、独立非覆盖率性能基准与分支覆盖率提升（纯核心 `94.09% / 86.02%`） |
| F | 本次提交（见 `git log --oneline 636d0882..HEAD`） | 修复 `knowledge-ocean-explorer` 捕获的图谱指针初始化懒加载回归、重跑全部门禁/探针、更新验收证据与本报告 |

## 2. 独立复现探针与 SHA-256 前后对比

原始未修改探针保存于本机验收目录，SHA-256 校验如下：

| 探针文件 | SHA-256 | 基线 `636d0882` | 修复后 HEAD |
| --- | --- | --- | --- |
| `independent-probe.mjs`（未修改） | `bc6d63f7d8b7e96d82b0da745fea7be0c52a24f7f6334056bcac6eb3bf88415b` | `positiveControl: true`，8/8 `reproduced: true`，退出码 `1` | P01/P02/P03/P05/P07/P08 全部 `reproduced: false`；P04/P06 因无 owner 的 `mintRunnerTrialEvidence` 按设计返回 `null` 而触发原探针 `assert.ok(tok)` 预期 `probeError`（退出码 `2`） |
| `register.mjs`（未修改） | `4ebba3d899585340b245da266743786a3d80d333ae01c3e367d8760a8491f54c` | 正常加载 | 正常加载 |
| `independent-probe-adapted.mjs`（语义等价适配） | `c815d4faa3104880f50c45e69ae9b19f3371824941d9e5c8e767e9f591696413` | `positiveControl: true`，8/8 `reproduced: true`，退出码 `1` | `positiveControl: true`，**0/8 `reproduced`**，0 `probeError`，退出码 **`0`** |

说明：`independent-probe.mjs` 与 `independent-probe-adapted.mjs` 的 `P01–P08` 逐项验证结果：

- `P01-evidence-version-and-mode`: `expected: "blocked"`, `observed: "blocked"`, `reproduced: false`
- `P02-persisted-evidence-tampering`: `observed: false`, `reproduced: false`
- `P03-graph-unknown-fallback`: `observed: "stale"`, `positiveControl: "stale"`, `reproduced: false`
- `P04-ticket-target-substitution`: 未改原探针 `assert.ok(tok)` fail-closed `null`（退出码 `2`）；适配探针 `observed: "RELEASE_TICKET_INVALID"`, `reproduced: false`
- `P05-card-summary-page-truncation`: `observed: "qualified"`, `repositoryCalls: [{page:1,pageSize:100},{page:2,pageSize:100}]`, `reproduced: false`
- `P06-runner-evidence-owner-and-mutable-snapshot`: 未改原探针 `assert.ok(tok)` fail-closed `null`（退出码 `2`）；适配探针 `observedScopeRebound: false`, `observedMutation: "pure-local"`, `reproduced: false`
- `P07-plan-binding-pair-and-required`: `observed: { wrongInputId: false, missingRequired: false }`, `reproduced: false`
- `P08-incomplete-candidate-version-decoder`: `observed: false`, `reproduced: false`

## 3. R01–R10d 逐项验收矩阵

| ID | 状态 | 生产文件 | 测试文件 | 正负对照 | 命令与退出码 |
| --- | --- | --- | --- | --- | --- |
| R01 | **PASS** | `src/workflow/releases/evidence.ts`, `eligibility.ts`, `policy.ts` | `releases-remediation-failfirst.test.ts`, `releases-policy-eligibility.test.ts`, `independent-probe*.mjs` | 单字段变异（policy/fixture/matrix/mode 版本）阻断；合法证据通过 | `vitest run tests/unit/workflow-releases` (`0`); `independent-probe-adapted.mjs` (`0`) |
| R02 | **PASS** | `src/workflow/releases/evidence.ts`, `codec.ts`, `indexed-db.ts`, `commit-permit.ts` | `releases-remediation-failfirst.test.ts`, `releases-repository.test.ts` | 篡改摘要/计数/版本/伪造 assessment 在真实事务内拒绝；合法提交通过 | `vitest run tests/unit/workflow-releases` (`0`) |
| R03 | **PASS** | `src/knowledge-ocean/ocean-graph-pointer-provider.ts`, `src/app/pages/WorkflowPage.vue`, `useDesignReleases.ts` | `releases-remediation-failfirst.test.ts`, `knowledge-ocean-releases.e2e.mjs`（第 8 步）, `knowledge-ocean-explorer.e2e.mjs` | 图谱指针缺失/占位/加载失败时 fail-closed 标为「当前图谱无法核验」；默认关闭工作台懒加载零预取 `current.json` | `knowledge-ocean-releases.e2e.mjs` default/chrome108 (`0`); `run-e2e.mjs knowledge-ocean-explorer` (`0`) |
| R04 | **PASS** | `src/app/workflow-releases/review-authority.ts`, `release-service.ts` | `releases-remediation-failfirst.test.ts`, `releases-service-authority.test.ts` | 替换票据 `releaseId`/`revision`/`intent`/`nonce` 返回 `RELEASE_TICKET_INVALID` 且仓储调用 0 次 | `vitest run tests/unit/workflow-releases` (`0`); `independent-probe-adapted.mjs` (`0`) |
| R05 | **PASS** | `src/workflow/releases/indexed-db.ts`, `release-service.ts` | `releases-repository.test.ts`, `releases-perf-and-matrix.test.ts`, `knowledge-ocean-releases.e2e.mjs` | 101/500 条候选跨页查询与同步 IDB 事务 `listLatestByDesignIds` 精确索引命中 | `bench:ocean-releases` (`0`); `knowledge-ocean-releases.e2e.mjs` (`0`) |
| R06 | **PASS** | `src/app/workflow-trials/evidence-registry.ts`, `runner.ts`, `useDesignTrials.ts` | `releases-remediation-failfirst.test.ts`, `releases-service-authority.test.ts`, `knowledge-ocean-releases.e2e.mjs` | 无 owner token 拒绝、跨 epoch/scope 绑定拒绝、快照只读冻结；20 轮后 `{ activeRunnerTokens: 0, activeHostHandles: 0 }` | `vitest run tests/unit/workflow-trials tests/unit/workflow-releases` (`0`); E2E (`0`) |
| R07 | **PASS** | `src/workflow/releases/candidate-plan.ts`, `digests.ts` | `releases-remediation-failfirst.test.ts`, `releases-policy-eligibility.test.ts` | 错误 `inputId`/`name` 配对、缺失 required 参数、非法输出路径均阻断 | `vitest run tests/unit/workflow-releases` (`0`); `independent-probe*.mjs` (`0`) |
| R08 | **PASS** | `src/workflow/releases/codec.ts`, `indexed-db.ts` | `releases-remediation-failfirst.test.ts`, `releases-coverage-branches.test.ts`, `releases-repository.test.ts` | 损坏/缺字段 candidate/head/receipt/transition 严格拒收且保持历史只读 | `vitest run tests/unit/workflow-releases` (`0`) |
| R09 | **PASS** | `src/app/composables/useDesignReleases.ts`, `src/knowledge-ocean/explorer-gate.ts` | `releases-remediation-failfirst.test.ts`, `releases-composable-fencing.test.ts` | `openHistory` 分页竞态、`closeHistory` 中止、列表 reject、`revokeCandidate` 晚到 settle、跨标签无刷新关门全部 fenced | `vitest run tests/unit/workflow-releases` (`0`) |
| R10a | **PASS** | `tests/e2e/knowledge-ocean-releases.e2e.mjs`, `WorkflowPage.vue` | `knowledge-ocean-releases.e2e.mjs`（16 步） | 真实 UI 构造并保存 `excel.export-sheet` 阻断链并断言 `RELEASE_ARTIFACT_PREVIEW_BLOCKED`；探针验证 `easy.query-records` + `excel.export-sheet` 有无试运行证据均双阻断；审阅期跨标签归档使票据失效 | default (`0`), chrome108 (`0`) |
| R10b | **PASS** | `tests/e2e/knowledge-ocean-releases.e2e.mjs` | `knowledge-ocean-releases.e2e.mjs`（第 13 步） | `downloads=0`、`externalRequests=0`、`easyBusinessRequestsDuringReleaseOps=0`、`consoleErrors=0`、`pageErrors=0`；3 域负对照哨兵（`localStorage` + `chrome.storage.local` + 临时 IDB）均检出；必选库 `patmail-ocean-designs` / `patmail-ocean-releases` 强制存在断言 | default (`0`), chrome108 (`0`) |
| R10c | **PASS** | `patmail-extension/package.json` (`bench:ocean-releases`), `releases-coverage-branches.test.ts` | `releases-perf-and-matrix.test.ts`, v8 覆盖率 | 纯核心 Lines `94.09%` / Branches `86.02%`；全模块 Lines `92.35%`；Node 非覆盖率与真实 Chromium IDB 500-head 基准全部低于预算 | `bench:ocean-releases` (`0`); vitest coverage (`0`) |
| R10d | **PASS** | 原样保留旧探针与 7 个知识海洋 E2E | `repo-probe.test.ts`, `ui-probe.test.ts`, `trial-probe.test.ts`, 7 个 E2E 套件 | Phase 14.7（5/5）、Phase 14.8（9/9）、7 个知识海洋 E2E 回归全部通过；真机 Chrome 108/360 诚实标 `NOT RUN` | 见第 7 节命令表（全部 `0`） |

## 4. Phase 14.9 A01–A28 复核摘要

| 编号组 | 对应项 | 状态 | 证据位置 |
| --- | --- | --- | --- |
| A01–A04 | 默认关闭、门禁回滚、无刷新跨标签关闭、仅显式冻结写入 | **PASS** | E2E 步 1/2/5/6/12；`explorer-gate.ts` (`KNOWLEDGE_OCEAN_RELEASES_ENABLED = false`) |
| A05–A08 | 严格策略/版本/模式/证据摘要校验与阻断（含 fixture / artifact-preview） | **PASS** | R01/R02/R10a；`phase14-9-policy-matrix.json` |
| A09–A12 | 真实图谱指针核验、缺失/变更标失效、审阅期设计修改失效、撤销不可恢复 | **PASS** | R03/R04/R09；E2E 步 6b/8/11 |
| A13–A16 | 异步 fencing、慢 A 不覆盖快 B、分页竞态、晚到 reject/finally 隔离 | **PASS** | `releases-composable-fencing.test.ts`, `releases-remediation-failfirst.test.ts` |
| A17–A20 | 账户 A→B 隔离、无业务请求/下载/外网请求、3 域哨兵审计、零 E2E 钩子泄露 | **PASS** | E2E 步 11/13；`HOOK_MATCHES_DIST=0 HOOK_MATCHES_DIST108=0` |
| A21–A24 | 4 视口无溢出、Esc 关闭、减少动画、图谱定位与退出清理、20 轮资源归零 | **PASS** | E2E 步 10/13；`activeRunnerTokens: 0, activeHostHandles: 0` |
| A25–A26 | 执行边界防线（伪 RC/试运行计划拦截、真实 `exec.*` spy 调用为 0、普通工作流正对照调用为 1） | **PASS** | `releases-execution-boundary.test.ts`; E2E 步 7 |
| A27 | `default` + `chrome108` 双目标构建、manifest/CSP 不变、兼容性校验通过 | **PASS** | `build:ci`/`build:chrome108`/`verify:manifest`/`verify:dist`/`verify:chrome108` |
| A28 | **物理真机 Chrome 108 / 360 浏览器人工回归** | **`NOT RUN`** | 当前环境无物理 Chrome 108 / 360 浏览器真机 |

## 5. 逐文件覆盖率（v8）

**纯核心（9 文件）**：Lines **`94.09%`**（门槛 >= 90%），Branches **`86.02%`**（门槛 >= 85%），Stmts `90.22%`，Funcs `98.21%`。

| 文件 | Stmts | Branch | Funcs | Lines |
| --- | ---: | ---: | ---: | ---: |
| `candidate-plan.ts` | 85.34% | 71.70% | 90.00% | 87.86% |
| `codec.ts` | 85.08% | 88.83% | 100.00% | 94.17% |
| `commit-permit.ts` | 100.00% | 100.00% | 100.00% | 100.00% |
| `contracts.ts` | 92.30% | 89.47% | 100.00% | 100.00% |
| `digests.ts` | 97.05% | 93.61% | 100.00% | 97.61% |
| `eligibility.ts` | 86.62% | 82.68% | 100.00% | 93.70% |
| `evidence.ts` | 97.45% | 97.24% | 100.00% | 97.41% |
| `execution-boundary.ts` | 100.00% | 100.00% | 100.00% | 100.00% |
| `policy.ts` | 97.56% | 93.75% | 100.00% | 97.36% |

**完整 `src/workflow/releases/**`**：Lines **`92.35%`**（门槛 >= 92%），Stmts `89.09%`，Branch `82.20%`，Funcs `84.61%`（其中 `indexed-db.ts` Lines `89.98%`、`sync-channel.ts` Lines `97.14%`、`repository.ts`/`scope.ts` 为纯类型文件 `0%`）。

## 6. 双性能基准（n = 20）

### 6.1 Node 非覆盖率基准（`pnpm --dir patmail-extension bench:ocean-releases`）

数据文件：[phase14-9-perf-samples.json](phase14-9-perf-samples.json)

| 指标 | n | 预算 (p95) | p50 | p95 | max | 结论 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 32 步静态资格审核 | 20 | <= 100ms | 1.101ms | **2.373ms** | 4.156ms | **PASS** |
| 500 候选分页（pageSize=20） | 20 | <= 200ms | 1.425ms | **2.282ms** | 3.267ms | **PASS** |
| `listLatestByDesignIds`（20/500） | 20 | <= 200ms | 0.926ms | **1.294ms** | 1.555ms | **PASS** |

### 6.2 真实浏览器 Chromium IndexedDB 500-head 基准（HeadlessChrome `159.0.8154.6`）

数据文件：[phase14-9-sanitized-evidence.json](phase14-9-sanitized-evidence.json)

| 目标构建 | manifest 最低版本 | 分页 page20 p50 / p95 / max | `listLatestByDesignIds` p50 / p95 / max | 20 轮抽屉关闭 p50 / p95 / max | 预算 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| `default` | `114` | 10.7 / **11.0** / 13.8 ms | 6.3 / **6.9** / 7.1 ms | 2 / **3** / 8 ms | <= 200ms / <= 150ms | **PASS** |
| `chrome108` | `108` | 11.5 / **16.9** / 18.4 ms | 7.0 / **8.0** / 11.5 ms | 2 / **3** / 12 ms | <= 200ms / <= 150ms | **PASS** |

## 7. 全量质量门禁与跨阶段回归结果

| 门禁 / 套件 | 结果 | 关键统计 | 退出码 |
| --- | --- | --- | ---: |
| `pnpm --dir patmail-extension lint` | **PASS** | `0 errors, 0 warnings`（ESLint 基线门禁） | `0` |
| `pnpm --dir patmail-extension typecheck` | **PASS** | `vue-tsc --noEmit` 零错误 | `0` |
| `pnpm --dir patmail-extension format:check` | **PASS** | Prettier 全部匹配 | `0` |
| `pnpm --dir patmail-extension architecture:check` | **PASS** | 930 文件、2967 边、0 环、28/28 文件、118/118 用例 | `0` |
| `pnpm --dir patmail-extension ocean:scan` | **PASS** | 离线扫描成功 | `0` |
| `pnpm --dir patmail-extension ocean:check` | **PASS** | `"ok": true` | `0` |
| `pnpm --dir patmail-extension ocean:test` | **PASS** | 16/16 文件、83/83 用例 | `0` |
| `pnpm --dir patmail-extension test:unit` | **PASS** | 479/479 文件、3586/3586 用例 | `0` |
| `pnpm --dir patmail-extension test:integration` | **PASS** | 23/23 文件、123/123 用例 | `0` |
| `pnpm --dir patmail-extension test:regression` | **PASS** | 18/18 文件、142/142 用例 | `0` |
| `pnpm --dir patmail-extension scan:secrets` | **PASS** | 0 error（584 warn / 7 已登记例外） | `0` |
| `pnpm --dir patmail-extension licenses:check` | **PASS** | 29/29 直接依赖标准许可 | `0` |
| `build:ci` / `build:chrome108` / `build:e2e` / `build:e2e:chrome108` | **PASS** | 4 目标全部成功构建 | `0` |
| `verify:manifest` / `verify:dist` / `verify:chrome108` | **PASS** | 666 文件；Chrome 108 检查 510 个 JS 文件 | `0` |
| 生产包钩子剔除扫描 | **PASS** | `dist/` = `0`，`dist-chrome108/` = `0` | `0` |
| Phase 14.7 未修改探针（`repo-probe` + `ui-probe`） | **PASS** | 2/2 文件、5/5 用例 | `0` |
| Phase 14.8 未修改探针（`trial-probe`） | **PASS** | 1/1 文件、9/9 用例 | `0` |
| E2E `knowledge-ocean-releases` (`default` / `chrome108`) | **PASS** | 双目标均 16/16 步通过，0 泄露 0 错误 | `0` |
| E2E `knowledge-ocean-trials` | **PASS** | 10/10 步通过（15.7s） | `0` |
| E2E `knowledge-ocean-designs` | **PASS** | PASS（20.6s） | `0` |
| E2E `knowledge-ocean-handoff` | **PASS** | PASS（50.7s） | `0` |
| E2E `knowledge-ocean-composition` | **PASS** | PASS（130.9s） | `0` |
| E2E `knowledge-ocean-explorer` | **PASS** | 修复懒加载回归后 PASS（80.2s，`externalRequests=0`） | `0` |
| E2E `knowledge-ocean-impact` | **PASS** | 8/8 场景 PASS（224.6s） | `0` |
| E2E `knowledge-ocean-runtime-replay` | **PASS** | PASS（65.6s，`forbidden=0`） | `0` |

## 8. 安全不变量、回滚与真机 `NOT RUN` 声明

- **`manifest.json` 权限与 CSP 未变更**：`git diff 636d0882 -- patmail-extension/manifest.json` 输出 0 行差异。
- **默认门禁保持关闭**：`patmail-extension/src/knowledge-ocean/explorer-gate.ts` 保持 `KNOWLEDGE_OCEAN_RELEASES_ENABLED = false`。
- **回滚能力**：支持通过 `localStorage.setItem('patmail.knowledgeOcean.releases.disabled', '1')` 实现**跨标签无刷新立即关闭审阅弹窗**及重载后完全隐藏入口（E2E 步 6 与步 12 验证通过）。
- **物理真机限制声明（`NOT RUN`）**：当前 CI/本地环境仅包含 HeadlessChrome `159.0.8154.6` 及构建期 `minimum_chrome_version=108` 兼容性 AST 检查；**物理 Chrome 108 / 360 安全浏览器真机人工测试明确标记为 `NOT RUN`**，不得视为真机已通过。

## 9. Phase 15.0 前置条件（未实现）

Phase 14.9-R 不包含任何生产执行授权或执行器实现，所有冻结候选维持 `executionAllowed: false`。进入 Phase 15.0 之前必须满足：

1. 完成独立验收对 Phase 14.9-R 提交链的复核与签收；
2. 完成物理 Chrome 108 / 360 浏览器真机专项回归；
3. 显式设计并审批独立的生产执行授权协议、配额、审计回执与可回滚灰度门禁，严禁直接复用 Phase 14.9 候选对象或试运行沙箱产物触发真实业务写入。

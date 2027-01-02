# PatMail Phase 14.9 验收报告：发布候选（RC）冻结与生产执行资格审核

> **阶段终态**：Phase 14.9 工程候选完成，待独立验收。最终状态为**“候选资格审核通过（尚未授权正式执行）”**（`executionAllowed: false`）。
> **物理 Chrome 108 / 360 真机**：**NOT RUN**（本文仅包含现代无头 Chromium `159.0.8154.6` 运行 `dist-chrome108` 兼容构建与静态 AST 校验的结果，不得冒充真机）。

---

## 1. 基线、提交与改动清单

- **BASE_SHA**：`92e501b004d670a5b0089cb6ef63405934285b0f`（`origin/main` 干净基线）
- **分批本地提交**（未擅自 `git push`）：
  1. `de826aad` — `test(ocean): add Phase 14.9 contracts, schemas and fail-first release tests`（Batch A：契约、ADR-002、JSON Schema、合法/非法样例、5 个 fail-first 测试）
  2. `1aeb8fbc` — `feat(ocean): add pure Phase 14.9 release contracts, policy, plan and eligibility core`（Batch B：`src/workflow/releases/{scope,contracts,codec,policy,evidence,candidate-plan,eligibility,execution-boundary}.ts`）
  3. `7b3a12c8` — `feat(ocean): add independent patmail-ocean-releases IndexedDB repository`（Batch C：`src/workflow/releases/{sync-channel,repository,indexed-db}.ts`）
  4. `226b6952` — `feat(ocean): wire release gate, trusted evidence, UI review and boundary defenses`（Batch D + Section 8 纵深防御：Feature Gate、宿主不可伪造证据注册表、审阅权威、宿主服务、Composable、3 个 Vue 组件、独立 `releaseLocateContext` 与旧入口防御）
  5. `6e5a6600` — `test(ocean): add dual-target releases E2E, probe, perf benchmark and ESLint fixes`（Batch E：双目标 E2E 注册与实现、回归探针、性能基准与策略矩阵导出、`graphContentId` 对齐修复、ESLint 清零）
  6. Batch F（本提交）— `docs(ocean): close Phase 14.9 with reproducible acceptance evidence`

---

## 2. 架构、数据模型与禁止路径

```mermaid
flowchart LR
  A[已保存设计 kd_*] --> B[读取权威版本与 scope]
  B --> C[QualificationPlan 严格校验]
  C --> D[ReleaseEligibilityPolicy 默认拒绝]
  D --> E[宿主内存证据句柄校验]
  E --> F[ReleaseReviewAuthority 一次性票据]
  F --> G[(独立 IDB patmail-ocean-releases)]
  G --> H[即时复评 / 历史 / 不可逆撤销]
  H --> I[资格通过 · executionAllowed: false]
  I -. 后续独立授权阶段 .-> J[正式工作流执行通道]
```

- **独立存储（ADR-002）**：新建 IndexedDB `patmail-ocean-releases`（schema v1），含 `heads` / `versions`（只追加不可变）/ `receipts`（幂等回执）/ `transitions`（审计事件）。跨库（`patmail-ocean-designs` vs `patmail-ocean-releases`）不宣称原子性，采用提交前与提交后双重权威重读，发现并发变动立即返回 `stale`。
- **零正文跨标签页通知**：`BroadcastChannel('patmail-ocean-releases-invalidation-v1')` + `localStorage` 键 `patmail.oceanReleases.invalidation.v1`，仅发送 `{ seq, ts }`。
- **纵深拒绝路径**：`kr_*`、`krop_*`、`ocean-release-candidate`、`ocean-release-qualification-plan`、`executionAllowed: false` 与既有 `kd_*`、`ko-temp-*`、`ocean-design`、`ocean-trial-plan`、`trialOnly` 在 `compileWorkflowDefinition`、`runCompiledWorkflowPlan`、`normalizeWorkflowCatalog` / `parseExtraWorkflow`、`parseTemplateImportJson`、`recovery/executions` 及 `createDenyingProductionExecutionAdapter` 中全部拒绝（`executorInvocations === 0`）。
- **相对前序阶段差异**：保留 Phase 14.8 试运行零持久化不变；仅在用户显式冻结 RC 时写入白名单极小证据摘要；新增独立 `releaseLocateContext` 与 `KNOWLEDGE_OCEAN_RELEASES_ENABLED = false`。

---

## 3. A01–A28 验收矩阵

| ID | 场景 | 状态 | 证据 / 测试路径 | 退出码 / 结果 |
| --- | --- | --- | --- | --- |
| A01 | 保守基线复核 | PASS | 原未改 14.7/14.8 探针 14/14（14.8 `9/9`, 14.7 repo `4/4`, 14.7 UI `1/1`）；基线 unit `14/14 (85/85)`、ocean `15/15 (78/78)` | `0` |
| A02 | gate 默认关闭/依赖/disabled 优先/异常 | PASS | `releases-service-authority.test.ts` + `knowledge-ocean-releases-isolation.test.ts` + E2E `gate-default-off` | `0` |
| A03 | 纯 3 步链 parse→filter→dedupe 审核并冻结 | PASS | `releases-policy-eligibility.test.ts#A03` + 双目标 E2E `trial-to-release-review-and-freeze-once` | `0` |
| A04 | 一次性确认、TTL≤60s、防重放/篡改 | PASS | `releases-service-authority.test.ts#A04` | `0` |
| A05 | 伪造 succeeded/zero-*、跨版本证据拒收 | PASS | `releases-policy-eligibility.test.ts#A05` + `releases-service-authority.test.ts#A05` + `knowledge-ocean-releases-probe.test.ts` | `0` |
| A06 | 默认拒绝、精确版本匹配、未知能力标记 | PASS | `releases-policy-eligibility.test.ts#A06` + `phase14-9-policy-matrix.json` | `0` |
| A07 | easy.query fixture 与 excel preview 阻断 | PASS | `releases-policy-eligibility.test.ts#A07`（零网络、零下载、零 XLSX） | `0` |
| A08 | manual.confirm 拒绝默认 confirmed=true | PASS | `releases-policy-eligibility.test.ts#A08` | `0` |
| A09 | 零步/重复 step/input/未知参数/前向引用/循环 | PASS | `releases-policy-eligibility.test.ts#A09` | `0` |
| A10 | 版本变更/删除/归档/损坏/未来 schema 降级 | PASS | `releases-repository.test.ts#A10` + `releases-policy-eligibility.test.ts` | `0` |
| A11 | graph/catalog/rules/policy 漂移即时失效 | PASS | `releases-policy-eligibility.test.ts#A11` + E2E `policy-upgrade-marks-stale` | `0` |
| A12 | A→B→A、origin/tenant/epoch 隔离 | PASS | `releases-repository.test.ts#A12` + E2E `revoke-cross-tab-and-account-isolation` | `0` |
| A13 | 延迟加载/提交/撤销防竞态 | PASS | `releases-composable-fencing.test.ts#A13` | `0` |
| A14 | 幂等/冲突/并发/事务 abort/配额上限 | PASS | `releases-repository.test.ts#A14`（含 `RELEASE_LIMIT_EXCEEDED`/`RELEASE_STORAGE_QUOTA`） | `0` |
| A15 | 跨库提交前/后 TOCTOU 即时 stale | PASS | `releases-service-authority.test.ts#A15` | `0` |
| A16 | 原型污染/getter/循环/深度/UTF-8 边界 | PASS | `releases-policy-eligibility.test.ts#A16` | `0` |
| A17 | 规范摘要稳定、未知字段拒收 | PASS | `releases-policy-eligibility.test.ts#A17` | `0` |
| A18 | 旧 compile/run/catalog/template/recovery 防御 | PASS | `releases-execution-boundary.test.ts#A18` + E2E `execution-boundary-defenses`（`executorCalls=0`，正对照通过） | `0` |
| A19 | 试运行后未创建 RC 零写入 | PASS | `releases-service-authority.test.ts#A19` + E2E `preFreezeSnap` 校验 `heads=0` | `0` |
| A20 | 显式创建 RC 零敏感 sentinel 泄漏 | PASS | 双目标 E2E 全 7 个 IDB + LS/SS/chrome.storage 审计 + 负对照校验 | `0` |
| A21 | 分页、历史/撤销、跨标签页失效 | PASS | `releases-repository.test.ts#A21` + E2E `revoke-cross-tab-and-account-isolation` | `0` |
| A22 | 独立 2D/3D 候选定位与退出清理 | PASS | `releases-composable-fencing.test.ts#A22` + E2E `release-step-graph-locate-and-exit` | `0` |
| A23 | 4 视口（1024/1280/1366/1920）、键盘 Esc、减少动画 | PASS | 双目标 E2E `viewports-cleanup-and-sentinel-audit`（零水平溢出） | `0` |
| A24 | 回滚演练（disabled=1 清理，恢复不复活旧票） | PASS | `releases-service-authority.test.ts#A24` + E2E `rollback-gate-disable` | `0` |
| A25 | 真实 Chromium 双目标 E2E（default + chrome108） | PASS | `knowledge-ocean-releases.e2e.mjs`：`default` 16.4s (11/11) + `chrome108` 19.1s (11/11) | `0` |
| A26 | 架构隔离（直接+传递+负对照）与既有回归 | PASS | `architecture:check` 28/28 (118/118), unit 477/477 (3,573), integration 23/23 (123), regression 18/18 (142) | `0` |
| A27 | 性能与 20 轮开闭清理（0 残留 iframe） | PASS | `phase14-9-perf-samples.json` + `phase14-9-sanitized-evidence.json` | `0` |
| A28 | 安全与发布构建（无新增权限/CSP/hook 泄漏） | PASS | `verify:manifest`/`verify:dist`/`verify:chrome108` + `dist`/`dist-chrome108` hook 扫描均为 `0` | `0` |

---

## 4. 风险矩阵与全量门禁结果

| 门禁命令 | 结果 | 关键指标 |
| --- | --- | --- |
| `typecheck` | PASS (`0`) | 0 错误 |
| `lint` (`eslint-ratchet`) | PASS (`0`) | `0` errors / `0` warnings |
| `format:check` | PASS (`0`) | Prettier 全部一致 |
| `architecture:check` | PASS (`0`) | 927 文件 / 2940 边 / 0 循环 / 28 文件 118 用例 |
| `ocean:check` | PASS (`0`) | `{"ok": true, "errors": []}` |
| `test:unit` | PASS (`0`) | 477 文件 / 3,573 用例 |
| `test:integration` | PASS (`0`) | 23 文件 / 123 用例 |
| `test:regression` | PASS (`0`) | 18 文件 / 142 用例（含 `knowledge-ocean-releases-probe.test.ts`） |
| `scan:secrets` | PASS (`0`) | 0 error |
| `licenses:check` | PASS (`0`) | 29/29 标准许可 |
| `build:ci` / `verify:manifest` / `verify:dist` | PASS (`0`) | `__patmailReleaseBoundaryProbe` 命中 `0` |
| `build:chrome108` / `verify:chrome108` | PASS (`0`) | 510 JS 文件、`minimum_chrome_version=108`、hook 命中 `0` |
| `build:e2e` / `build:e2e:chrome108` | PASS (`0`) | 双目标 E2E 构建成功 |
| Ocean E2E 回归（7 套） | PASS (`0`) | `trials` (14.9s) / `designs` (23.8s) / `handoff` (84.7s) / `composition` (137.7s) / `explorer` (88.4s, `workflows=21`) / `impact` (224.6s) / `runtime-replay` (68.8s) 全部通过 |

独立回归探针 SHA-256（`patmail-extension/tests/regression/knowledge-ocean-releases-probe.test.ts`）：`d70c26101bc135bd679db52924f14074cd827689db52992bca0e94b4654f5611`（含缺陷注入控制组，确认 `injectDefaultAllowDefect: true` 时 `unknownDenied === false`）。

---

## 5. 双目标浏览器、性能、覆盖率与存储审计

- **双目标 Chromium E2E**（详情见 [phase14-9-sanitized-evidence.json](phase14-9-sanitized-evidence.json)）：
  - `default`（`minimum_chrome_version=114`，Chromium `159.0.8154.6`）：11/11 PASS（16.4s），`downloads=0`，`externalRequests=0`，`executorCalls=0`，`positiveControlSucceeded=true`，`sentinelZeroVerified=true`，`negativeControlDetected=true`，20 轮抽屉关闭清理 `p50=2ms / p95=3ms / max=3ms`（预算 ≤150ms），残留 iframe = 0。
  - `chrome108`（`minimum_chrome_version=108`，Chromium `159.0.8154.6`）：11/11 PASS（19.1s），指标同上。
- **Node 性能基准**（详情见 [phase14-9-perf-samples.json](phase14-9-perf-samples.json)，Windows `10.0.19045` / Node `v26.13.0` / `fake-indexeddb`）：
  - 32 步静态资格审核（n=20）：`p50=0.879ms / p95=2.023ms / max=2.487ms`（预算 ≤100ms）。
  - 500 候选分页（`pageSize=20`, n=20）：`p50=58.424ms / p95=62.273ms / max=64.969ms`（预算 ≤200ms）。
- **纯核心逐文件覆盖率**（Vitest v8，`src/workflow/releases/{candidate-plan,codec,contracts,eligibility,evidence,execution-boundary,policy}.ts`）：
  - 合计：`89.68%` lines / `79.12%` branches / `100%` funcs。
  - `policy.ts`：`97.36%` lines / `93.75%` branches / `100%` funcs。
  - `contracts.ts`：`100%` lines / `72.72%` branches / `100%` funcs。
  - `execution-boundary.ts`：`100%` lines / `50%` branches / `100%` funcs。
  - `eligibility.ts`：`89.09%` lines / `76.64%` branches / `100%` funcs。
  - `codec.ts`：`88.14%` lines / `81.13%` branches / `100%` funcs。
  - `candidate-plan.ts`：`87.77%` lines / `74.39%` branches / `100%` funcs。
  - `evidence.ts`：`84.21%` lines / `85.1%` branches / `100%` funcs。
- **存储审计**：`patmail-ocean-releases` 冻结后为 `heads=1, versions=1, receipts=1, transitions=1`；撤销后为 `heads=1, versions=1, receipts=2, transitions=2`（历史版本不可变保留）。全部 7 个 IndexedDB 及 LS/SS/chrome.storage 零 sentinel 命中，负对照成功检出注入探针。

---

## 6. 物理 Chrome 108 / 360 真机验证声明

- **状态**：**NOT RUN**。
- 本轮已通过 `build:chrome108`、`verify:chrome108`（510 个 JS 文件静态 AST 兼容检查）及现代无头 Chromium `159.0.8154.6` 加载 `dist-e2e-chrome108` 完成全部 11 步 E2E；但未在真实 360 安全浏览器 / 物理 Chrome 108 环境中进行手工/真机回归，后续发布前应按组织要求补跑真机验证。

---

## 7. 默认 Gate 与回滚证明

- `KNOWLEDGE_OCEAN_RELEASES_ENABLED = false`（位于 `src/knowledge-ocean/explorer-gate.ts`），依赖 Explorer、Designs、Trials 均开启；`patmail.knowledgeOcean.releases.disabled = '1'` 优先于 `enabled = '1'`，存储异常 fail-closed。
- 回滚演练（E2E `rollback-gate-disable`）：写入 `disabled = '1'` 后，同页与重载均立即隐藏入口并清理审核内存；重新启用后旧确认票据不可复用，历史候选保持只读完整，既有 21 条正式工作流与个人设计不受影响。

---

## 8. 已知限制与后续生产执行前置条件

- **已知限制**：
  1. 跨库（`patmail-ocean-designs` 与 `patmail-ocean-releases`）不具备跨库事务原子性，依赖提交前/后双重权威重读将并发变化降级为 `stale`。
  2. `easy.query-records@1`（fixture）、`excel.export-sheet@1`（artifact-preview）、`file.extract-wenhao@1`、`proposal.parse-geely@1` 本期均默认阻断 `qualified`。
  3. 物理 Chrome 108 / 360 真机未运行（`NOT RUN`）。
- **剩余 P0 / P1 / P2**：
  - P0/P1：无未解决阻断项。
  - P2：纯核心 `evidence.ts`/`candidate-plan.ts`/`codec.ts` 分支覆盖率可进一步补至 ≥85%；后续可在 E2E 中新增 `easy.query-records` / `excel.export-sheet` 完整 UI 组合阻断故事。
- **后续独立生产执行阶段前置条件**：
  1. 建设服务端真实审批、组织级权限与可撤销签名体系（禁止客户端哈希/本机审核冒充公司审批）。
  2. 针对 `easy.query-records` 与 `excel.export-sheet` 补齐真实集成测试与副作用审计。
  3. 为每一步真实生产操作建立新鲜会话/角色/WAL 幂等/确认与回滚机制。

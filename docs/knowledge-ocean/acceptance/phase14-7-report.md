# Phase 14.7 验收报告：个人工作流设计保存、版本比较与恢复

> 基线提交：`6ff581c2923f892491c68210c12f2f4a6ebfe5da`（知识海洋专项基线 `1a90606`）
> 工作区状态：**未提交 / 未推送 / 未部署**（按任务边界保持本地工作区差异待独立验收）
> 环境：`Windows PowerShell 5.1` · `win32 10.0.19045 x64` · Playwright Chromium（SwiftShader WebGL）

## 1. 五项核心验收结论

| 核心问题 | 结论 | 关键证据 |
| --- | --- | --- |
| 保存的三步设计重开后是否仍为三步 | **是** | `designs-contracts-codec.test.ts`（T02 往返保留 3 步、`ds_*` / `di_*`、`bindings` 及 `declaredOutputItemFields`）、`designs-workflow-page-integration.test.ts`（真实挂载保存 v1 后 `heads=1, versions=1, receipts=1`） |
| 恢复是否生成 v3（保留 v1/v2） | **是** | `designs-idb-repository.test.ts`（T15：`v1 -> v2 -> restore v1` 追加 `v3`，`parentVersion=2`、`restoredFromVersion=1`、`intent='restore'`，摘要与 v1 一致，历史共 3 条） |
| 账号 B 能否看见账号 A | **不能** | `designs-idb-repository.test.ts`（T13/T14：B 列表为空、按已知 ID 读取返回 `DESIGN_NOT_FOUND`、同账号换站点隔离）、`designs-workflow-page-integration.test.ts`（切号 A→B→A）、`knowledge-ocean-designs.e2e.mjs`（真实 IndexedDB `IDBKeyRange` 计数 B 为 0） |
| 存储失败是否会显示成功 | **不会** | `designs-idb-repository.test.ts`（T11 在 `afterVersionAdd` / `afterHeadPut` / `afterReceiptPut` 注入 `tx.abort()` 后三表全回滚、T12 `QuotaExceededError` 返回 `DESIGN_STORAGE_QUOTA`）、`knowledge-ocean-designs.e2e.mjs`（真实 IndexedDB 事务 `abort` 后记录不存在） |
| 设计是否可能进入执行器 | **不可能** | `compiler.ts` 与 `runtime.ts` 纵深拦截 `isDesignOnlyWorkflowRef`（`kd_*` / `ko-temp-*` / `ocean-design` / `executionAllowed: false`）；`designs-contracts-codec.test.ts`（T21/T22 执行器 spy 调用 0 次，普通流程正向编译运行通过）；`knowledge-ocean-designs-isolation.test.ts` 证明零传递依赖到执行器、`catalog-store`、`recovery` 与遥测写入 |

## 2. 真实 Chromium 性能基准（100 设计 × 20 版本 = 2,000 版本 + 32 步/128 绑定上限设计）

数据文件：[phase14-7-perf-samples.json](phase14-7-perf-samples.json)（`win32 10.0.19045 x64`，每项 `n=20`）：

| 指标 | p50 | p95 | max | 预算 p95 | 结果 |
| --- | --- | --- | --- | --- | --- |
| 列表首批摘要（`listFirstPageMs`，20/页，不读 `versions`） | 1.5 ms | **3.6 ms** | 3.7 ms | ≤ 300 ms | 达标 |
| 确认到事务完成（`confirmToTxCompleteMs`，3 表原子写） | 0.4 ms | **0.9 ms** | 6.0 ms | ≤ 250 ms | 达标 |
| 双版本比较读取（`twoVersionCompareReadMs`，仅读 2 版） | 0.2 ms | **0.4 ms** | 0.5 ms | ≤ 150 ms | 达标 |
| 32 步 / 128 绑定上限设计写入（`maxDesignWriteMs`，单次） | — | — | **0.9 ms**（`default` 轮为 9.9 ms） | — | 已实测 |

## 3. CR 复核修复汇总（CR-01 ～ CR-09）

- **CR-01（输出字段声明 UI 闭环）**：在 `draft-store.ts` 新增 `setStepDeclaredOutputFields`，在 `session-commands.ts` 新增 `updateHandoffStepOutputFields`，并在 `KnowledgeOceanCompositionInspector.vue`（`ko-composition-output-fields-*`）与 `WorkflowCapabilityEditor.vue`（`wfc-handoff-output-fields-*`）补齐数组输出字段声明输入，消除“解析表格 → 筛选记录”无法通过 UI 清除 `review` 诊断的问题。
- **CR-02（IDB 事务内守卫）**：在 `indexed-db.ts` 的 `archive`/`unarchive` 事务回调内补充 `isValidScope` 核验；在 `restore` 事务内增加同步 `validateDesignContent(srcVersion.content, { requireZeroReview: true })`；清理未使用导入。
- **CR-03（惰性列表与全纪元失效）**：`usePersonalDesigns.ts` 增加 `designsTabActive` / `setDesignsTabActive`，在 `designsEnabled`/`scopeKey`/`connectionVersion`/`accountEpoch`/`telemetryEpoch` 任一变化时清空状态，且仅在「我的设计」页签激活时拉取列表。
- **CR-04（漂移检测、会话重建与导航修复）**：`usePersonalDesigns.ts` 区分弹窗内编辑标记（`titleEditedInModal`/`descEditedInModal`）防止覆盖编辑器后台改动，并在 `append` 提交后通过 `createDesignEditingSessionFromVersion` 重建规范 `ds_*` 会话；`WorkflowCenter.vue` 暴露 `openDesignsView()` 与 `view-change`；`WorkflowPage.vue` 的「返回我的设计」直接回到列表页，且 `onDesignDiffLocate` 支持从卡片历史打开并滚动到目标参数。
- **CR-05（焦点恢复与 Escape）**：`DesignSaveReviewModal.vue` 与 `DesignVersionHistoryDrawer.vue` 关闭时恢复打开前焦点；`WorkflowPage.vue` 支持 `Escape` 关闭 `designPendingRemove`/`designExitConfirmOpen` 并聚焦「继续编辑」。
- **CR-06（Diff 防碰撞与图谱定位 TDZ 修复）**：`diff.ts` 为空 `inputId` 分配不可匹配的唯一键避免碰撞；`KnowledgeOceanExplorer.vue` 为 `designLocateTarget` 监听补充能力存在/版本校验、退出恢复 `lockedNodeId`，并将 `{ immediate: true }` 的 `watch` 移到 `let controller` 声明之后（真实 UI E2E 捕获并修复了 `ReferenceError` TDZ 缺陷）。
- **CR-07（边界/故障/损坏/竞争单测补齐）**：补充 `128/129` 绑定、`64/65` 输入与输出字段声明、中文多字节精确 `262143/262144/262145` 字节、T12 `close()`/`resolveReceipt`/`onblocked`、T17 单条损坏头/`missing_version`/`missing_head`、T18 恢复与编辑并发竞争/过期取消归档/恢复无效能力，以及 `diff.ts` 空 `inputId` 防碰撞测试。
- **CR-08（真实 UI E2E 升级）**：`tests/e2e/knowledge-ocean-designs.e2e.mjs` 全面改为真实 `easyPage` 登录、真实组合 + 输出字段声明 + 交接 + 保存 v1、重载列表核验、编辑保存 v2、历史差异定位与恢复 v3、「回到图谱」定位 2 项能力与退出、「返回我的设计」、真实切号弹窗 A→B（`pm_fixture_user=b`）→A、双页真实 UI 冲突横幅（`DesignConflictBanner` 保留本地修改）+ 原始 IDB 并发竞争与事务中止回滚、开关回退演练、3 视口 + 125% 缩放与性能压测。

## 4. T01–T24 覆盖汇总

- **纯契约/编解码/校验/非执行防护**：`tests/unit/workflow-designs/designs-contracts-codec.test.ts`（7/7 PASS）
- **语义差异与恢复等价**：`tests/unit/workflow-designs/designs-diff-and-restore.test.ts`（5/5 PASS）
- **IndexedDB 事务/并发/回滚/作用域隔离**：`tests/unit/workflow-designs/designs-idb-repository.test.ts`（9/9 PASS）
- **真实挂载 `WorkflowPage.vue` 集成**：`tests/unit/workflow-designs/designs-workflow-page-integration.test.ts`（2/2 PASS）
- **架构隔离**：`tests/architecture/knowledge-ocean/knowledge-ocean-designs-isolation.test.ts`（1/1 PASS）；`pnpm architecture:check`（26/26 文件，110/110 用例 PASS）
- **真实浏览器双目标 E2E**：
  - `node scripts/ci/run-e2e.mjs --suite knowledge-ocean-designs --target default`：`PASS`（22.2s，0 下载，0 控制台错误）
  - `node scripts/ci/run-e2e.mjs --suite knowledge-ocean-designs --target chrome108`：`PASS`（23.7s，0 下载，0 控制台错误）
  - `node scripts/ci/run-e2e.mjs --suite knowledge-ocean-handoff --target default`：`PASS`（141.4s，`zeroPersistence: true`，`consoleErrors: 0`）
  - `node scripts/ci/run-e2e.mjs --suite knowledge-ocean-handoff --target chrome108`：`PASS`（114.7s，`zeroPersistence: true`，`consoleErrors: 0`）
  - `node scripts/ci/run-e2e.mjs --suite workflow-custom-capabilities --target default`：`PASS`（5.8s，Scenario A + Scenario B）
  - CI 分片注册：已加入 `scripts/ci/run-e2e.mjs`（`SUITES`、`GROUPS.full`、`GROUPS.chrome108`）与 `tests/integration/e2e-shards.test.ts`（`4/4 PASS`）

## 5. 命令与退出码

| 命令（`patmail-extension`） | 退出码 | 结果 |
| --- | --- | --- |
| `pnpm ocean:scan` | `0` | 3027 节点，9719 边，11966 条证据，0 failedFiles |
| `pnpm ocean:check` | `0` | `ok: true, errors: []` |
| `pnpm typecheck` | `0` | 0 错误 |
| `pnpm lint` | `0` | ESLint 基线门禁通过（0 errors, 0 warnings） |
| `pnpm format:check` | `0` | All matched files use Prettier code style |
| `pnpm architecture:check` | `0` | 26/26 文件，110/110 用例通过，0 cycles |
| `pnpm exec vitest run tests/unit/workflow-designs tests/unit/knowledge-ocean tests/unit/workflow/capabilities-engine.test.ts tests/unit/qa-reaccept.test.ts tests/integration/e2e-shards.test.ts` | `0` | 16/16 文件，126/126 用例通过（另补 T12 `onblocked` 后 `designs-idb-repository.test.ts` 9/9 PASS） |
| `pnpm build:ci` / `build:chrome108` / `build:e2e` / `build:e2e:chrome108` | `0` | 四目标全部构建成功 |
| `node scripts/ci/run-e2e.mjs --suite knowledge-ocean-designs --target default` / `chrome108` | `0` | 双目标均 PASS（22.2s / 23.7s） |
| `node scripts/ci/run-e2e.mjs --suite knowledge-ocean-handoff --target default` / `chrome108` | `0` | 双目标均 PASS（141.4s / 114.7s） |
| `node scripts/ci/run-e2e.mjs --suite workflow-custom-capabilities --target default` | `0` | PASS（5.8s） |

## 6. 明确的未测项与边界

- **未在物理 360 浏览器 / 真机 Chrome 108 硬件环境运行**（本机为 Chromium 兼容构建目标 `dist-e2e-chrome108`）。
- **未修改服务端代码**：本轮未改动 `patmail-telemetry-server` 或 `patmail-observability-web`，未执行测试机部署。
- **未提交 / 未推送**：工作区保留所有改动供独立审阅与签收。
- **14.7 范围边界**：个人设计仍处于**仅设计、不可执行**状态，未引入跨设备同步、部门共享、导入导出或业务执行权。

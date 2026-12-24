# PatMail Phase 10.2 基线审计报告

- **起始 Git SHA**：`a3501bfd`（`origin/main`）
- **本地工具链**：Node `v26.13.0` / pnpm `12.16.1` / Python `3.13.17`
- **动态工作流数量**：21（由 `buildWorkflowRegistry()` 读取，生产代码无硬编码）

## R101–R112 复现与根因确认

| 编号 | 级别 | 根因确认 | 目标修复模块 |
| --- | --- | --- | --- |
| R101 | P0 | `runtime-singleton.ts` 初始化 `localTelemetryEnabled = true`，冷启动 `loadTelemetryConfig()` 返回前仍允许入队 | `effective-permissions.ts`, `runtime-singleton.ts`, `collection-gate.ts` |
| R102 | P0 | `refreshTelemetrySchedulerConfig()` 与策略订阅直接 `{ ...cfg.syncPolicy, ...policyPatch }`，远端默认 `sync.enabled=true` 覆盖本地禁用 | `runtime-singleton.ts`, `scheduler.ts` |
| R103 | P0 | 本地 `enabled` / `collectionEnabled` / `syncEnabled` 缺少独立权限计算纯函数 | `effective-permissions.ts`, `config-store.ts` |
| R104 | P0 | `collection-gate.ts` 的 `resolveActiveDiagnostic()` 使用 `!workflowId \|\| ...`，导致无归属 debug 事件被放行 | `collection-gate.ts` |
| R105 | P1 | 页面/SW 冷启动时未主动调用 `getRuntimeWorkflowRegistry().hydrate()` | `runtime-singleton.ts`, `main.ts`, `background/index.ts` |
| R106 | P1 | `phase10_repo.py` 的 `record_policy_ack` 直接覆盖 `target_revision` 与 `state='applied'`，且 `get_effective_policy` 未把落后设备设为 `pending` | `phase10_repo.py`, `main.py` |
| R107 | P1 | `workflow-coverage.json` 缺少可复核测试证据分级（静态 vs 动态） | `scripts/ci/generate-observability-coverage.mjs` |
| R108 | P1 | `executeWorkflowAction()` 未显式区分 `explicit` / `classified-result` / `resolved-action` | `execution-runtime.ts` |
| R109 | P1 | `PolicyCenterPanel.vue` 缺少动态工作流三态覆盖（`inherit`/`enabled`/`disabled`）、草稿保留未编辑字段、发布前变更摘要与在线/应用双维状态 | `PolicyCenterPanel.vue`, `api.ts` |
| R110 | P1 | 缺少真实 Playwright Chromium + IndexedDB + FastAPI 全栈 E2E 脚本 | `tests/e2e/observability-fullstack.e2e.mjs` |
| R111 | P1 | `telemetry-benchmark.mjs` 使用简化替代判断而非真实生产函数 | `phase10-2-production-benchmark.test.ts` |
| R112 | P1 | `.github/workflows/observability-ci.yml` `paths` 未包含 `patmail-extension/tests/**`、`scripts/ci/**`、`ci/**` 等 | `.github/workflows/observability-ci.yml` |

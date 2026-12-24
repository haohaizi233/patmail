# Phase 10.2 缺陷修复报告（R101–R112）

| 编号 | 状态 | 修复提交 | 回归证据 |
| --- | --- | --- | --- |
| R101 | 已修复（本地单测 PASS） | `d791874` | `phase10-2-bootstrap-permissions-diagnostics.test.ts` |
| R102 | 已修复（本地单测 PASS） | `d791874` | `phase10-2-bootstrap-permissions-diagnostics.test.ts` |
| R103 | 已修复（本地单测 PASS） | `d791874` | `computeEffectivePermissions()` + 权限矩阵单测 |
| R104 | 已修复（本地单测 PASS） | `d791874` | `phase10-2-bootstrap-permissions-diagnostics.test.ts` |
| R105 | 已修复（本地单测 PASS） | `d791874` | `phase10-2-bootstrap-permissions-diagnostics.test.ts` |
| R106 | 已修复（SQLite PASS，PG16 待 CI 确认） | `0f2e235` | `test_phase10_2_policy_rollout.py` |
| R107 | 已修复（诚实生成覆盖报告） | `b983ef0` | `scripts/ci/generate-observability-coverage.mjs`（6/21 `recordResult`） |
| R108 | 已修复（本地单测 PASS） | `1ffd0276` | `phase10-2-completion-semantics.test.ts` |
| R109 | 部分完成（展示/汇总已补齐） | `1ffd0276` | `PolicyCenterPanel.vue` + `pnpm build` PASS |
| R110 | 未执行完整真实浏览器+PG E2E | — | 现有 runtime-integration 已通过，完整浏览器全栈 E2E 待补充 |
| R111 | 已修复（直接基准真实生产函数） | `b983ef0` | `phase10-2-production-benchmark.test.ts` + `benchmark-results.json` |
| R112 | 已修复（扩大 CI 触发路径） | 当前提交 | `.github/workflows/observability-ci.yml` |

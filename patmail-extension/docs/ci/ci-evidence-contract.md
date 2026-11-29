# CI 证据契约

`scripts/ci/ci-report.mjs` 汇总各 Job 的真实产出，生成 `test-results/ci/summary.json` 与 `summary.md`。
核心原则：**没有本次执行报告的检查一律 NOT RUN，绝不显示为 PASS**。

## 1. Gate Profile

`--profile=<FAST|FULL|SECURITY|RELEASE>` 定义必需检查项（required checks），缺失即 fail-closed。
合法的不适用项由 profile 显式排除，不得由单项把失败重分类为 `NOT_APPLICABLE` 放行。

| Profile | 必需检查 |
| --- | --- |
| FAST | Typecheck, Lint, Format, Unit, Integration, Regression, Security, Artifacts, Python Ruff/Format/Typecheck/Tests |
| FULL | FAST 全部 + E2E, Coverage, Build, Python Coverage, Python Coverage Gate |
| SECURITY | Security, Python Security |
| RELEASE | FULL 主要项 + Python Security（发布前安全复核） |

- `ci.yml` 的 CI Gate 用 `--gate --profile=FAST`；`e2e.yml` 的 Full Gate 用 `--gate --require-complete --profile=FULL`。
- Profile 未指定时保持向后兼容（只按 FAIL/BLOCKED 与 `--require-complete` 判定）。

## 2. 证据身份与完整性

对每个必需检查，门禁要求同时满足：

1. 对应 Job 结果为 success（由 Workflow 的 `needs` 与 `toJSON(needs)` 检查保证）。
2. 报告存在且可解析（JSON 损坏 → 失败而非忽略）。
3. 检查项身份合法且不重复（汇总行键唯一）。
4. 状态明确（PASS/FAIL/BLOCKED/NOT RUN）；`exitCode` 与状态一致。
5. Commit SHA 记录于 `summary.environment.commit`，与当前检出一致。
6. 所需 Artifact 存在（上传步骤失败可能连坐，但 Python 报告走独立目录与独立 Artifact）。

以下情况阻断：报告缺失、损坏、为空、旧 Commit 报告、必需项被跳过、工具崩溃、分片不足或重复。

## 3. 报告目录隔离（重名防护）

不同 Job 可能生成同名 `ci-check.json`/`summary.json`。约定：

- 各 Job 的报告上传使用独立 Artifact 名（`report-static`、`report-python`、`report-python-full`、
  `report-python-security`、`report-e2e-*` 等），下载侧 `merge-multiple: true` 合并。
- Python 证据落在独立目录 `test-results/python/`，与 `test-results/ci/`、`test-results/coverage/`（Vitest）物理隔离，禁止混算。
- Python 棘轮基线（`ci/python/*.json`）受版本控制，门禁只读，不能由 CI 自动改写。

## 4. Python 证据结构

`test-results/python/quality-evidence.json` 记录工具版本与各子命令执行结果；
`steps/python-*.json` 记录单项 `status/exitCode/durationMs`。
`summary.json` 的 Python 行（Python Ruff / Format / Typecheck / Tests / Coverage / Coverage Gate / Security）
由这些报告派生，未执行即 NOT RUN。

## 5. 耗时口径

- `summary.json.durationMs` 是各检查/步骤耗时的**累计计算耗时**（`durationModel=aggregate-compute`）。
- 它不是流水线墙钟等待时间：并行 Job 的耗时不能相加当作 CI 实际等待。
- 如需墙钟/排队时间，应从 GitHub Actions API 的 run/job `started_at`/`completed_at` 读取，当前报告不提供该指标（不编造）。

## 6. 故障注入验收

见 `tests/unit/scripts/python-quality-gates.test.ts`、`python-coverage-gate.test.ts`、
`python-ruff-ratchet.test.ts`、`python-ci-evidence.test.ts`：用真实脚本 + 隔离目录验证
棘轮新增阻断、覆盖率退化阻断、报告缺失/损坏 fail-closed、Profile 必需项缺失阻断。

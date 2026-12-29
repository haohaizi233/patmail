# CI 证据契约

`scripts/ci/ci-report.mjs` 汇总各 Job 的真实产出，生成 `test-results/ci/summary.json` 与 `summary.md`。
核心原则：**没有本次执行报告的检查一律 NOT RUN，绝不显示为 PASS**；
**门禁只由可验证的版本化证据裁决，任何身份矛盾或格式不明的证据一律 FAIL/BLOCKED**。

## 1. 版本化证据记录（P0-01）

每份步骤证据都是 `scripts/ci/evidence/` 写入端产出的版本化记录：

```json
{
  "schemaVersion": 1,
  "checkId": "python:typecheck",
  "status": "pass",
  "exitCode": 0,
  "durationMs": 18500,
  "startedAt": "…ISO…",
  "finishedAt": "…ISO…",
  "identity": {
    "executionEnvironment": "github-actions | local",
    "repository": "…",
    "commitSha": "…（实际检出 Commit 优先于 GITHUB_SHA）",
    "runId": "…",
    "runAttempt": 1,
    "jobInstanceId": "python-full（matrix 用 EVIDENCE_JOB_INSTANCE 显式命名）"
  },
  "execution": { "exitCode": 0, "signal": null, "status": "pass" },
  "scope": { "executedTests": 34, "discoveredTests": 34 }
}
```

- **写入端 fail-closed**：`status=pass` 必须 `exitCode=0` 且无 signal；signal 终止 → `BLOCKED`；
  schema 非法即抛错，不落盘坏证据。
- **校验端 18 条规则**（`tests/unit/scripts/evidence-contract.test.ts` E01–E17）：旧 Commit、
  run/attempt 不一致、未授权 Job 实例、PASS 与 exitCode 矛盾、同一 Job 实例内重复成功证据、
  损坏 JSON 等全部阻断；`validateEvidenceCollection` 对重复成功证据 fail-closed。
- **Authority**：`ci/gate-profiles.json` 以证据 `checkId` 映射允许产生该证据的 Job 实例；
  本地执行（非 GitHub Actions 环境）authority 放宽为任意实例，身份仍强制 local 语义。

## 2. Gate Profile（单一真值来源）

`ci/gate-profiles.json`（schemaVersion 2）以**证据 checkId 单一命名空间**定义
`checks`（注册表 + 展示名 label）、`required`（必需检查）、`authority`（checkId → 授权 Job 实例）。
三者键空间完全一致，杜绝行名与 checkId 双命名空间漂移；工作流漂移由
`tests/unit/scripts/gate-profiles.test.ts` 检测（gate job 存在、`--profile=` 调用一致、
authority 实例真实存在、matrix 显式 `EVIDENCE_JOB_INSTANCE`、下载侧 `merge-multiple: false`）。

| Profile | workflow / gate job | 必需检查（checkId） |
| --- | --- | --- |
| FAST | ci.yml / ci-gate | typecheck, lint, format, unit, integration, regression, secrets, licenses, dist, e2e, python:lint/format/typecheck/test |
| FULL | e2e.yml / e2e-gate | FAST 主体 + e2e:windows-smoke, e2e:chrome108, vitest:full, vitest:coverage-gate, build, python:coverage, python:coverage:gate, python:security, windows:tests |
| SECURITY | security.yml / security-gate | secrets, licenses, python:security |
| RELEASE | release-check.yml / release-check | FAST 主体 + build, repro, python:coverage, python:coverage:gate, python:security |

- `ci.yml` 的 CI Gate 用 `--gate --profile=FAST`；`e2e.yml` 用 `--gate --require-complete --profile=FULL`；
  `security.yml` 用 `--gate --profile=SECURITY`；`release-check.yml` 用 `--gate --profile=RELEASE`。
- Profile 模式下门禁只由必需项裁决（SECURITY 不被无关 Unit 失败阻断）；非必需项的 FAIL 仍完整呈现。
- `profileStatus`（必需项是否全 PASS）与 `overallAvailableEvidenceStatus`（全部已见证据状态）分离。

## 3. Artifact 命名空间（P1-05）

不同 Job 可能生成同名报告。约定：

- 各 Job 上传独立 Artifact（`report-static`、`report-python`、`report-python-full`、
  `report-python-security`、`report-e2e-*`、`report-repro` 等）；门禁下载 `merge-multiple: false`
  + `path: patmail-extension/test-results/reports`，每个 Artifact 落在独立 `report-*/` 目录，
  同名覆盖物理不可能。
- collector 同时兼容旧平铺布局；命名空间布局下根层混入 steps/ 或检查 JSON 判为 corrupted（fail-closed）。
- Release 等单 Job 的本地报告保留原目录布局。只有 `reports/` 下实际存在 `report-*` 目录时才选择命名空间布局。
- GitHub Actions 证据门禁默认要求同一轮次（`exact-attempt`）。在 `ci.yml` / `e2e.yml` / `security.yml` 门禁中显式传入 `--allow-prior-attempts` 后，支持 GitHub 的 **Re-run failed jobs**（`same-run-prior-attempts`）：仅允许同一 `repository`、同一 `commitSha`、同一 `runId` 下 `1..currentAttempt` 范围内的历史 attempt 证据，仍拒绝其他 Run、其他 Commit 或未来 attempt。`summary.json.evidence` 记录 `attemptPolicy`、`allowedAttempts` 与 `observedAttempts` 供审计。
- `vitest-evidence.mjs --merged --allow-prior-attempts` 使用相同的同 Run 历史 attempt 策略，并在 `vitest:full` 的 `scope.shardAttempts` 中记录每个分片的实际 attempt。
- 必需证据报告 `report-*` 的 `upload-artifact` 禁止静默 `continue-on-error: true`，确保上传服务故障会显式失败并可单独局部重跑。
- Vitest 分别记录发现数与执行数。合并检查比对各分片与最终报告的文件、用例名称、状态和重复次数。
- Python 证据落在独立目录 `test-results/python/`，与 `test-results/ci/`、`test-results/coverage/`（Vitest）物理隔离，禁止混算。
- Python 棘轮/覆盖率/Bandit 基线（`ci/python/*.json`）受版本控制，门禁只读，不能由 CI 自动改写。
- Artifact 目录可附带 `evidence-manifest.json`（文件清单 + SHA-256），`verifyManifest` 校验路径穿越、
  重复路径、大小与摘要，防传输截断与篡改。

## 4. Python 证据结构

`test-results/python/quality-evidence.json` 记录工具版本与各子命令执行结果；
`steps/python-*.json` 为版本化证据记录（含 scope：`executedTests/discoveredTests`、
`checkedFiles/fileCount`（mypy）、`sourceDirs/fileCount`（coverage）、`banditCheckedFiles`、
`scopeDigest`（assets）等）。`summary.json` 的报告行键 = 证据 checkId（展示名由 checks 注册表
label 承载），未执行即 NOT RUN；`python:test` 行额外强制 `scope.executedTests>0`（零测试/全跳过阻断）。

## 5. 耗时口径

- `summary.json.durationMs` 是各检查/步骤耗时的**累计计算耗时**（`durationModel=aggregate-compute`）。
- 它不是流水线墙钟等待时间：并行 Job 的耗时不能相加当作 CI 实际等待。
- `ci-check.json` 的 `totalMs` 本身即步骤耗时之和，汇总侧不再叠加（防双重计数）。
- 墙钟/排队耗时（`workflowWallClockMs/jobDurationMs/runnerQueueMs`）如实标注 `unavailable`，
  需从 GitHub Actions API 读取；报告不估算伪装。

## 6. 故障注入验收

- Evidence Contract：`tests/unit/scripts/evidence-contract.test.ts`（E01–E17 + manifest）。
- Profile 门禁与授权漂移：`tests/unit/scripts/python-ci-evidence.test.ts`、`tests/integration/e2e-shards.test.ts`。
- 契约/工作流漂移：`tests/unit/scripts/gate-profiles.test.ts`。
- Python 资产纳管：`tests/unit/scripts/python-asset-scope.test.ts`（A01–A13）。
- 棘轮与覆盖率门禁：`tests/unit/scripts/python-quality-gates.test.ts`、`python-ruff-ratchet.test.ts`、
  `python-coverage-gate.test.ts`。

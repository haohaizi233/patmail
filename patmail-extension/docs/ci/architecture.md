# CI 架构（Phase 6 / Phase 8）

## 1. 分层与触发

| 层 | Workflow | 触发 | 内容 |
| --- | --- | --- | --- |
| **Fast Gate** | `.github/workflows/ci.yml` | PR、push main、手动 | 静态检查、单测/集成、回归、密钥+许可扫描、**Python Quality（Ruff/Format/mypy/桥接单测）**、**Desktop Python Quality（Windows）**、构建与产物校验、E2E Smoke、CI Gate |
| **Full Gate** | `.github/workflows/e2e.yml` | push main、手动 | 静态检查、密钥与许可检查、三片 Vitest 与合并覆盖率、构建与 Chrome 108 兼容校验、Full E2E、Legacy 桥接兼容、**Windows Chromium Smoke E2E**、**Chrome 108 API 裁剪运行时 E2E**、**Python Full Quality（含覆盖率与防退化）+ Python Windows 兼容**、构建可复现性 |
| **Observability CI** | `.github/workflows/observability-ci.yml` | push/PR（可观测性路径）、手动 | Telemetry Server（SQLite/PG16）、Docker Smoke、Observability Web（构建并共享产物）、**共享扩展构建（build-extension）**、5 个 Chromium Observability/R5.2F Job、声明式 **Observability Gate** |
| **Scheduled Security** | `.github/workflows/security.yml` | 每周一 03:23 UTC、手动、push main | 工作树+Git 历史密钥扫描、pnpm audit、许可策略、**Python Security（pip-audit / Bandit）** |
| **Release Check** | `.github/workflows/release-check.yml` | 手动、tag `v*` | 版本一致性、可复现构建、产物安全、**Python 质量与安全门禁**、E2E Smoke、打包归档、SHA-256 清单 |

Python 工具链版本真值来源为仓库根 `requirements-dev.txt`，Python 固定 3.12；详见 [Python 质量门禁](python-quality-gate.md) 与 [CI 证据契约](ci-evidence-contract.md)。

## 2. Job 依赖（Mermaid DAG）

### Fast Gate（ci.yml）

```mermaid
flowchart TD
    TRIG[PR / push main / dispatch] --> S[Static Checks]
    TRIG --> U[Unit & Integration]
    TRIG --> R[Regression]
    TRIG --> SEC[Security Secrets/Licenses]
    TRIG --> PY[Python Quality Fast]
    TRIG --> DPY[Desktop Python Quality Win]
    TRIG --> B[Build & Artifact]
    B --> E2E[E2E Smoke]
    S --> G[CI Gate FAST]
    U --> G
    R --> G
    SEC --> G
    PY --> G
    DPY --> G
    B --> G
    E2E --> G
```

`CI Gate` 的 `needs` 包含全部 Job（含 `python-quality`、`desktop-python-quality`），`if: always()`；任一 Job 非 success、报告 FAIL/BLOCKED，或 FAST Profile 必需检查缺失即失败。`python-quality` 被跳过/取消时其结果非 success，Gate 拒绝放行。

### Full Gate（e2e.yml）

```mermaid
flowchart TD
    T[push main / dispatch] --> B[Build + Chrome 108 Verify]
    T --> C[Checks matrix static/security]
    T --> CS[Coverage Shard 1/2/3]
    T --> PY[Python Full Quality]
    T --> PW[Python Windows Compat]
    T --> REP[Reproducible Build]
    B --> EF[E2E Full functional-1..3/lifetime]
    B --> EL[E2E Legacy]
    B --> EW[E2E Windows Smoke]
    B --> EC[E2E Chrome 108 Compat]
    CS --> COV[Coverage Merge & Gate]
    B --> FG[Full Gate FULL]
    C --> FG
    EF --> FG
    EL --> FG
    EW --> FG
    EC --> FG
    PY --> FG
    PW --> FG
    COV --> FG
    REP --> FG
```

构建、可复现性、静态/安全检查、三个 Vitest 分片、Python Full 与 Python Windows 全部并行启动；浏览器回归（含 Windows 原生 Smoke 与 Chrome 108 API 裁剪兼容测试）依赖构建，覆盖率合并依赖三个分片。Full Gate 的 `needs` 包含 `e2e-windows-smoke`、`e2e-chrome108`、`python-full`、`python-windows`，任一非 success 或 FULL Profile 必需检查缺失即失败。

### Observability CI（共享构建与声明式门禁）

- `build-extension` 构建一次 `patmail-extension/dist` 并上传 `observability-extension-dist`；`observability-web` 上传 `observability-web-dist`。
- 5 个 Chromium E2E/R5.2F Job 优先下载共享构建产物（仅下载失败时本地构建兜底），复用 `.github/actions/setup-playwright-chromium`。
- `observability-gate` 读取 `ci/observability-gate-manifest.json`（SSOT）与 `scripts/ci/observability-scenario-contracts.json`，通过 `scripts/ci/verify-observability-gate.mjs` 与 `scripts/ci/merge-observability-evidence.mjs` 动态校验产物与必需场景。

## 3. 复用的本地能力（不重复造轮子）

| 能力 | 实现 | Workflow 消费方式 |
| --- | --- | --- |
| 工具链安装 | `.github/actions/setup-patmail`（pnpm 锁 packageManager，Node 22，`pnpm install --frozen-lockfile`） | 所有 Node Job 首步 |
| Playwright 浏览器安装 | `.github/actions/setup-playwright-chromium`（Linux/Windows 缓存 + Linux deps 超时重试） | 所有 Chromium E2E Job |
| Python 工具链安装 | `.github/actions/setup-python-quality`（Python 3.12 + `requirements-dev-lock.txt` 传递锁定安装 + pip 缓存） | 所有 Python Job 首步 |
| Python 统一入口 | `scripts/quality/python-quality-check.mjs assets\|lint\|format:check\|typecheck\|test\|coverage\|coverage:gate\|security\|windows\|check` | 本地 `pnpm python:*` 与 CI 共用同一实现 |
| 统一门禁 | `scripts/ci/ci-check.mjs --steps a,b,c` | 每个 Job 只跑自己的步骤，结果写 `test-results/ci/steps/<name>.json` |
| E2E 分组 | `scripts/ci/run-e2e.mjs smoke\|full\|legacy` | E2E Job |
| 报告汇总 | `scripts/ci/ci-report.mjs [--gate] [--coverage-gate]` | Gate Job / Coverage Job |
| 隔离执行 | `tests/e2e/support/paths.mjs`（mkdtemp 扩展副本 + 独立下载目录）、动态端口、`easy-mock.mjs` 路由拦截 | 全部 E2E |
| 打包归档 | `scripts/release/pack-source.mjs` / `pack-delivery.mjs` / `verify-archive.mjs`（`TAR=bsdtar`） | release-check |

## 4. 权限与安全（Action 层）

- 所有 Workflow `permissions: contents: read`；不使用 `pull_request_target`；不向 PR 传递任何 Secret。
- 第三方 Action 全部锁 **完整 Commit SHA**（注释标注对应 tag）：checkout v5、setup-node v5、pnpm/action-setup v5.0.0、setup-python v5、upload/download-artifact v5、cache v4。
- `concurrency` 按 `workflow + ref` 分组，`cancel-in-progress: true`（release-check 除外，避免取消发布校验）；只影响同分支/同 PR。
- 制品保留：常规报告 14 天，安全与发布制品 30 天。

## 5. 缓存

| 缓存 | Key | 说明 |
| --- | --- | --- |
| pnpm store | `actions/setup-node` 内置（`cache: pnpm` + lockfile hash） | OS + Node + `patmail-extension/pnpm-lock.yaml` 参与 key |
| Playwright Chromium | `~/.cache/ms-playwright`，key `playwright-{os}-{lockfile hash}` | 浏览器版本随 playwright 锁定；缓存键含 lockfile hash |
| **不缓存** | 浏览器 Profile、下载目录、IndexedDB、任何凭据/配置 | 每次 E2E 全新 mkdtemp |

## 6. 报告产物布局

```text
patmail-extension/test-results/
├── ci/
│   ├── summary.json / summary.md      # ci:report 汇总（Gate 判据）
│   ├── artifact-manifest.json         # 构建产物 SHA-256 清单（verify:dist）
│   ├── ci-check.json + steps/*.json   # 各门禁步骤执行记录
│   ├── eslint.json                    # ESLint JSON 报告
│   ├── manifest-report.json           # MV3 合规审计记录
│   ├── dist-report.json               # 产物校验
│   ├── repro-report.json              # 双构建比对
│   ├── secret-scan.json               # 密钥扫描（仅指纹）
│   ├── license-report.json            # 许可策略
│   ├── e2e-{smoke,full,legacy}.json   # E2E 分组结果
│   └── release-report.json            # 发布前校验
├── junit/{unit,integration,regression}.xml
├── coverage/                          # text/json/json-summary/html/lcov（Vitest）
├── python/                            # Python 质量独立证据（不与 Vitest 混合）
│   ├── quality-evidence.json          # 统一入口执行结果 + 工具版本
│   ├── steps/python-*.json            # 各子命令版本化证据记录（含 scope 摘要）
│   ├── ruff-report.json / mypy-report.json
│   ├── unittest-summary.json
│   ├── coverage.json / coverage.xml / coverage-summary.json
│   ├── coverage-boundary.json         # 子进程覆盖边界（COLLECTED：sitecustomize + combine）
│   ├── security-report.json / bandit-report.json
│   ├── asset-inventory.json           # Python 资产清单盘点（scopeDigest + 分类计数）
│   └── .coverage / .coverage.*        # coverage.py parallel 数据（combine 后合并）
└── extension-*/                       # E2E 隔离扩展副本（不入 Git）
```

`test-results/` 由 `.gitignore`（仓库根与 patmail-extension）排除，不进入提交。
Python 棘轮基线在 `patmail-extension/ci/python/`（`ruff-baseline.json`、`coverage-baseline.json`、`bandit-baseline.json`），属于受版本控制的审计资产，只能显式 `--update` 变更。

普通 CI / E2E 显式设置 `SME_SNAPSHOT_STUB=1`，允许无客户数据的检出生成、校验空占位快照。`GITHUB_ACTIONS` 本身不提供豁免。
GitHub Release Check 使用干净检出和 `SME_SNAPSHOT_STUB=1`。使用 `--public` 打包、校验时只接受标准空快照，源码包排除本机客户快照。内部交付使用默认的 `pack:delivery` 和 `release:check`，继续拒绝空名单。

## 7. 报告口径（Phase 10）

`summary.md` 报告行键 = 证据 checkId（展示名由 `ci/gate-profiles.json` checks 注册表 label 承载），
固定包含：Typecheck、Lint、Format、Unit、Integration、Regression、E2E、Vitest Full（合并）、Coverage、
Build、Secrets、Licenses、Artifacts、Reproducible Build、Windows Compatibility、
Python Ruff/Format/Typecheck/Tests/Coverage/Coverage Gate/Security、Duration。
状态口径：**PASS**=已执行且通过；**FAIL**=已执行且失败或证据身份矛盾；**NOT RUN**=本次未执行（绝不显示为 PASS）；**BLOCKED**=工具被信号终止或前置条件缺失被阻断。

`summary.json` 带 `profile`（FAST/FULL/SECURITY/RELEASE）与 `durationModel=aggregate-compute`；`durationMs` 是检查耗时累计值，**不是**流水线墙钟等待时间（并行 Job 不可相加）。Gate Profile 的必需检查项缺失一律 fail-closed，详见 [CI 证据契约](ci-evidence-contract.md)。

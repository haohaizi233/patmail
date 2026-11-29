# PatMail 多语言工程质量治理验收报告

执行日期：2026-11-30。任务分支：`codex/python-quality-gate`。

## A. 基线

| 项 | 值 |
| --- | --- |
| 实际基线 Commit | `c425148109c8031224d722b55242dc9ef67c1fed`（与参考基线一致，fetch 后 `origin/main` 同点） |
| 最终 Commit | `74728fab87368dbf16979d9e16f86d4d94612358`（含并行会话 `haohaizi554` 的 `74728fa 更新` 提交） |
| 分支 | `codex/python-quality-gate`（已推送远端） |
| 提交数 | 13 |
| 修改文件 | 42（+3041 / -661 行） |
| 工作区 | 干净（无未提交改动） |

提交链（职责拆分）：
1. `48df9f3` chore(python): 统一工具链配置
2. `675e8e2` refactor(python): 全仓格式化 + Ruff/mypy 诊断真修
3. `1b12664` feat(quality): Python lint/typecheck/coverage/security 门禁
4. `d462025` ci(workflow): 四工作流集成
5. `f7fdee2` ci(report): Profile 证据完整性
6. `c49ee57` test(ci): 故障注入与 Windows 路径测试
7. `bc19a06` docs(ci): 治理文档与 live:readonly 废弃
8-13. `4a78fba`/`11c1dc4`/`39fba10`/`a287b82`/`6c96f9a`/`74728fa`：CI 真实运行暴露的跨平台/布局/作用域修复（含并行会话提交）。

## B. Python 资产统计

Git 跟踪 Python 文件共 **11 个**（原 10 + 新增 Windows 专项测试 1）：

| 类别 | 数量 | 文件 |
| --- | --- | --- |
| bridge（生产） | 1 | `scripts/download/bridge/stream-download-bridge.py`（930 行） |
| launcher | 2 | `start.py`、`scripts/stream-download-bridge.py`（7 行 runpy 兼容转发） |
| tooling | 1 | `scripts/data/pull-sme-customers.py` |
| research/诊断 | 2 | `count_code.py`（2569 行）、`tmp-db-probe.py`（含主机信息，仅本机） |
| tests | 4 | `tests/stream_bridge_test.py`、`tests/start_stream_bridge_test.py`、`tests/stream_bridge_metadata_benchmark.py`、`tests/test_count_code.py` |
| Windows 专项 | 1 | `tests/windows/windows_path_bridge_test.py`（4 项） |

覆盖决策：Ruff/Format 覆盖全部 11 个；mypy 只覆盖 2 个生产文件（bridge + start.py，兼容转发脚本无类型边界且同名会触发重复模块）；coverage.py 只覆盖生产桥接模块；Bandit 只覆盖生产代码。排除原因均写在 `pyproject.toml` 配置注释中，无生产代码被整体归类为历史。

## C. 质量治理结果

| 检查项 | 改造前 | 改造后 | 实际状态 |
| --- | --- | --- | --- |
| Ruff Lint | 无 | 显式规则集 + 27 条存量棘轮 | PASS（本机 + CI） |
| Ruff Format | 无 | 11 个 tracked 文件全合规 | PASS（本机 + CI） |
| mypy | 无 | 生产代码 0 错误硬门禁 | PASS（本机 + CI） |
| Python Tests | 34 项，无结构化报告 | 34 项 + `unittest-summary.json` | PASS（本机 + CI） |
| Python Line Coverage | 无 | 88.41%（语句口径）/ 85.66% 阈值 | PASS（本机 + CI） |
| Python Branch Coverage | 无 | 79.03% | PASS（本机 + CI） |
| pip-audit | 无 | 标准库-only 事实 + dev 依赖零漏洞 | PASS（本机 + CI） |
| Bandit | 无 | 8 条告警全部登记，生产桥接零告警 | PASS（本机 + CI） |
| Windows Compatibility | 无专项 | Windows Job：启动器单测 + 4 项路径专项 | PASS（CI windows-latest） |

## D. 基线债务统计

- **Ruff 存量**：27 条，登记于 `patmail-extension/ci/python/ruff-baseline.json`。分布：SIM105×9、S603×5、PERF401×4、S607×2、SIM103×2、SIM112×2、SIM102×1、SIM109×1、SIM108×1。主要是 `count_code.py`/`start.py` 的容错写法与子进程安全规则，均为合理存量，非生产协议问题。
- **mypy 存量**：0（全部真修，无 mypy 基线）。仅 1 处 `type: ignore[attr-defined]`（POSIX 专有 fcntl，固定 platform=win32 下必需，带理由）。
- **Bandit 告警**：8 条，全部在 `ci/python/bandit-baseline.json` 按 `test_id + basename + 触发行源码` 登记，每条带理由与复审要求；生产桥接零告警。
- **覆盖率阈值**：lines 85.66% / branches 79.03%（取 Ubuntu/Python 3.12 与 Windows/Python 3.13 实测较低值）。
- **已修复**：E701×162（格式化）、I001/UP017/UP035/F401/F841（安全 autofix）、PTH105×3、B904×3、RUF005×2、mypy 类型错误 30 项。
- **未解决/已知债务**：子进程 main 入口覆盖率未采集（`coverage-boundary.json` 记为 `NOT_COLLECTED`，本机 shim 抢占 COVERAGE_PROCESS_START 注入点）；mypy 未全局启用 `disallow_untyped_defs`；Ruff 27 条存量为可后续按文件真修的技术债。

## E. CI 架构变化

改造前：`Static/Unit/Regression/Security → Build → E2E Smoke → CI Gate`；Full Gate 为 Vitest 三分片 + Coverage Merge + E2E + Reproducible。

改造后新增：
- Fast Gate 并行 `Python Quality (Fast)`（Ruff/Format/mypy/桥接单测），纳入 `CI Gate` 的 needs。
- Full Gate 并行 `Python Full Quality Gate`（六项全检）+ `Python Windows Compatibility`（启动器 + 路径专项），均纳入 `Full Gate` needs。
- Security 新增 `Python Security` Job（pip-audit + Bandit）。
- Release Check 新增 Python 质量与安全门禁步骤。
- Gate Profile（FAST/FULL/SECURITY/RELEASE）定义必需检查，fail-closed；`ci-report.mjs` 呈现 7 个 Python 独立检查项。

改造前后 DAG 的 Mermaid 图见 `docs/ci/architecture.md`。

## F. 真实验收结果

### 本地（Windows / Python 3.13.14 / Node 22 / pnpm 12.16.1）

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | PASS（0 错误） |
| `pnpm architecture:check` | PASS |
| `pnpm lint` | PASS（0 errors / 0 warnings，基线 0/0） |
| `pnpm format:check` | PASS |
| `pnpm docs:check` | PASS（errors 0） |
| `pnpm test:unit` | PASS（321 文件 / 2258 用例） |
| `pnpm test:integration` | PASS（14 文件 / 73 用例） |
| `pnpm test:regression` | PASS（17 文件 / 141 用例） |
| `pnpm test:coverage` | PASS（2496 用例；Vitest Lines 73.33% / Branches 64.77%） |
| `pnpm build:ci` / `verify:manifest` / `verify:dist` | PASS（458 文件） |
| `pnpm python:check` | PASS（7 项：lint/format/typecheck/test/coverage/coverage:gate/security） |
| 新增 4 个故障注入测试文件 | PASS（22 项测试） |
| Windows 路径专项 | PASS（4 项） |
| CI Evidence `--profile=FAST / SECURITY` | PASS；FULL 因本地无 full-lifetime 报告为 NOT RUN（诚实 fail-closed） |

### 远端 GitHub Actions（`haohaizi233`，最终 Commit `74728fa`）

| 工作流 | Run ID | 结果 | Wall-clock |
| --- | --- | --- | --- |
| CI（Fast Gate） | 46295589823 | **success** | 4.4 min |
| E2E Full（Full Gate） | 46295595223 | **success** | 8.9 min |
| Security | 46295598958 | **success** | 0.9 min |
| Release Check | 46295602072 | **success** | 6.2 min |

所有 Job（含 Python Quality Fast、Python Full、Python Windows、Coverage、全部分片与 E2E）均 success。
Fast Gate 关键路径 Python Quality Fast 48s，与 Static（131s）/Unit（135s）并行；Full Gate 的 Python Full 71s、Python Windows 48s 与 Build（60s）并行，未显著增加关键路径。

## G. 剩余风险

| 项 | 原因 | 影响 | 优先级 | 建议 |
| --- | --- | --- | --- | --- |
| 子进程覆盖率未采集 | 本机 shim 抢占 sitecustomize 注入点 | bridge main 入口不计入分母 | 低 | CI（ubuntu）无 shim，可后续加 COVERAGE_PROCESS_START + 专用 sitecustomize |
| Ruff 27 条存量 | 历史工具/启动器写法 | 技术债可视化，不影响新增 | 中 | 按文件逐步真修并 `--update` 收紧基线 |
| mypy 未全局 strict | 避免为存量函数编造类型 | 部分历史函数类型不完整 | 低 | 新模块主动补注解，按文件收紧 |
| PR 级 Python 安全检查 | Security 走定时/推送，不在 PR Fast Gate 跑 pip-audit | PR 阶段不阻断已知漏洞 | 中 | 评估在 Fast Gate 加轻量 pip-audit（需网络） |
| Windows 全量桥接测试 | runner 上偶发超时 | Windows Job 只跑启动器 + 路径专项 | 低 | 完整 34 项由 Ubuntu Legacy / Python Full 覆盖 |
| 并行会话改动 | `74728fa` 在我推送后变更 5 个质量文件 | 验收对象为最终树 | 已处理 | 已按最终树重新本地验收 + 四工作流验证全绿 |

所有结论基于真实命令与真实远端运行结果；未运行项已明确标记 NOT RUN，无 mock 冒充。

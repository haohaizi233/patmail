# Python 质量门禁

Python 工具链的唯一配置真值来源是仓库根 `pyproject.toml`；工具版本锁定在仓库根 `requirements-dev.txt`。
禁止在 `patmail-extension/` 下另起 Ruff / mypy / coverage / bandit 配置。

## 1. 支持版本

| 场景 | 版本 | 来源 |
| --- | --- | --- |
| 生产运行（下载桥接 / 启动器） | Python 3.12 兼容（3.10+ 语法） | `pyproject.toml` `target-version=py312`、`[tool.mypy] python_version=3.12` |
| CI 全工作流 | 3.12 | `.github/actions/setup-python-quality` |
| 开发机 | 3.12 推荐；3.13 已实测兼容 | 本机 3.13.14 通过全部 Python 检查 |
| Legacy Compatibility | 3.12 | `.github/workflows/e2e.yml` `e2e-legacy` |

Python 解释器发现：Windows 启动器 `scripts/download/bridge/start-stream-download.ps1` 用 `Get-Command python`，
启动器 `start.py` 用 `sys.executable` 启动桥接子进程。CI 与本机均验证了该发现机制（Windows Job 与本机实测）。

## 2. 安装与一键命令

```bash
# 仓库根：安装锁定版本工具（生产代码无第三方依赖，这里只装开发工具）
python -m pip install -r requirements-dev.txt

# patmail-extension 下：一键全部门禁
pnpm python:check
```

| 命令 | 子命令 | 作用 |
| --- | --- | --- |
| `pnpm python:lint` | `lint` | Ruff 棘轮：新增诊断失败 |
| `pnpm python:format:check` | `format:check` | Ruff 格式（Git 跟踪的 Python 文件） |
| `pnpm python:typecheck` | `typecheck` | mypy 硬门禁（生产代码零错误） |
| `pnpm python:test` | `test` | unittest 桥接测试 + 结构化报告 |
| `pnpm python:coverage` | `coverage` | coverage.py 分支覆盖率 + JSON/XML/summary |
| `pnpm python:coverage:gate` | `coverage:gate` | 覆盖率防退化门禁 |
| `pnpm python:security` | `security` | pip-audit + Bandit |
| `pnpm python:check` | `check` | 以上全部 |

本地与 CI 共用 `scripts/quality/python-quality-check.mjs` 同一实现；工具未安装、配置缺失、报告损坏一律明确失败。
`PYTHON_BIN` 环境变量可指定 Python 解释器（跨平台）。

## 3. Python 资产分类与覆盖

全仓 10+ 个 Git 跟踪 Python 文件（详见 `pyproject.toml` 与资产盘点报告）：

| 类别 | 文件 | Ruff | Format | mypy | coverage | Bandit |
| --- | --- | --- | --- | --- | --- | --- |
| bridge（生产） | `scripts/download/bridge/stream-download-bridge.py` | ✓ | ✓ | ✓ | ✓ | ✓ |
| launcher（启动器） | `start.py` | ✓ | ✓ | ✓ | 子进程边界 | ✓ |
| launcher（兼容转发） | `scripts/stream-download-bridge.py` | ✓ | ✓ | 排除（7 行 runpy 转发，无类型边界且同名会触发重复模块） | — | ✓ |
| tooling | `scripts/data/pull-sme-customers.py` | ✓（S608 例外） | ✓ | — | 排除 | — |
| research/诊断 | `count_code.py`、`tmp-db-probe.py` | ✓（S608 例外） | ✓ | — | 排除 | — |
| tests | `tests/*bridge_test.py`、`tests/test_count_code.py`、`scripts/quality` 测试等 | ✓ | ✓ | — | 排除 | — |
| Windows 专项 | `tests/windows/windows_path_bridge_test.py` | ✓ | ✓ | — | 排除 | — |

排除理由均写在 `pyproject.toml` 的配置注释中；没有把生产代码整体归类为历史代码。

## 4. Ruff 规则与棘轮

- 规则集显式声明（`select`）：`E4,E7,E9,F,I,UP,B,SIM,C4,PTH,RUF,S,PERF`；不依赖 Ruff 隐式默认。
- `E501` 行宽交给 formatter，不重复报；`RUF001-003`（中文歧义字符）对中文项目是误报，明确排除。
- `per-file-ignores` 仅用于有明确理由的最小范围（诊断脚本硬编码 SQL、测试惯用法）。
- **棘轮**：`ci/python/ruff-baseline.json` 冻结存量诊断；指纹 = `code + message + basename + 触发行源码 + 出现序号`，不含行号。
  - 新增诊断阻断；修复一条旧诊断同时引入一条新诊断，即使总数不变也阻断。
  - 文件内插入/删除代码导致行号漂移不误判；同 basename 文件移动目录不误判。
  - 基线只能 `node scripts/quality/ruff-ratchet.mjs --update` 显式重建；门禁永不自动扩大基线。
- 当前存量：27 条（见 `ci/python/ruff-baseline.json`），主要是 `count_code.py`/`start.py` 的 SIM/PERF/S603/S607 与桥接的 SIM105 容错写法，均已在基线登记。

## 5. Ruff Format

- 范围：`git ls-files '*.py'` 的确定性文件清单（不进本机 `_diff_tmp/`、`log/` 等临时目录）。
- 已全仓格式化一次（独立变更），CI 只做 `--check`，不自动修复。
- quote-style=preserve，不改变字符串引号语义；格式化前后桥接 34 项单测通过，协议无损。

## 6. mypy

- 范围：`[tool.mypy] files` 固定为生产桥接与 `start.py`；兼容转发脚本明确排除。
- 已启用：`check_untyped_defs`、`no_implicit_optional`、`warn_return_any`、`warn_unused_ignores`、
  `warn_redundant_casts`、`strict_equality`；**当前 0 错误（硬门禁，无 mypy 基线）**。
- 存量类型问题全部真修：Handler 的 `server` 用 `TYPE_CHECKING` 收窄为 `BridgeServer`（零运行时影响）；
  平台条件导入 `fcntl` 用 1 处带理由的 `type: ignore[attr-defined]`；可空会话加防御性收窄；变量类型精确化。
- 未启用 `disallow_untyped_defs` 全局：避免为存量函数编造类型；新模块/新函数应主动补齐注解，后续按文件收紧。

## 7. Python 覆盖率口径

- 工具：coverage.py，分支覆盖率（`branch=true`）。
- 分母：生产桥接模块 `scripts/download/bridge/stream-download-bridge.py`（`--source` 精确限定）。
- 排除：测试文件、`__pycache__`、`pull-sme-customers.py`、`sitecustomize` 等环境注入文件。
- 实测基线：`lines 85.81% / branches 79.3%`（34 项 unittest）。
- **防退化**：`ci/python/coverage-baseline.json`；行/分支覆盖率任一低于基线即失败；分母为 0、报告缺失/损坏、基线缺失均 fail-closed。
- **子进程边界（如实记录）**：`start_stream_bridge_test.py` 经 launcher 启动桥接子进程，该子进程 main 入口未纳入分母
  （`coverage-boundary.json` 记录为 `NOT_COLLECTED`）。本机 WorkBuddy 环境的 `sitecustomize` shim 抢占 `COVERAGE_PROCESS_START`
  注入点，CI（ubuntu）无此 shim 可后续扩展；不把未采集部分伪装成覆盖。
- 与 Vitest 覆盖率完全独立，禁止混合计算。

## 8. Python 安全

- **pip-audit**：审计 `requirements-dev.txt`（开发工具链）。生产代码经 AST 验证为标准库-only（无第三方生产依赖）。
  审计服务不可访问（退出码非 0/1）明确报工具错误，绝不伪装零漏洞。
- **Bandit**：只跑生产运行代码（桥接 + 启动器）；8 条告警全部在 `ci/python/bandit-baseline.json` 按
  `test_id + basename + 触发行源码` 登记（带理由与复审要求），生产桥接零告警。新增告警阻断。
- 职责划分：Ruff `S` 覆盖全仓（含工具/测试），Bandit 只覆盖生产代码；两者不互相替代。

## 9. Windows 与 Linux 兼容边界

- Windows 属于 Full Gate 的轻量 Job（`python-windows`）：桥接单测 + Unicode/空格路径专项 + Ruff/Format/mypy。
- Windows 专项测试在隔离临时目录验证：中文/空格路径原子写入、句柄释放、journal 持久化、任务 ID 路径穿越防护。
- **明确边界**：模拟 Windows 路径测试不等于真实 SMB/企业共享盘集成测试；禁止连接真实业务共享盘或读取客户文件。
- 决策与成本：Windows runner 成本高于 Ubuntu，故只放 Full Gate（main 推送/手动），不放 PR Fast Gate；
  Python 检查本身跨平台同配置，Windows Job 只增加约 2–3 分钟关键路径。

## 10. 已知技术债

- Ruff 27 条存量诊断（见基线），后续可按文件真修并收紧基线。
- 子进程 main 入口覆盖率未采集（见第 7 节）。
- `mypy` 未对全部历史函数启用 `disallow_untyped_defs`。
- `live:readonly` 命令与实现已在 f933b3c 后同步废弃删除（无等效入口；现场只读联调须在授权环境单独审批，不进普通 CI）。

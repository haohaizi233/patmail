# Python 质量门禁

Python 工具链的唯一配置真值来源是仓库根 `pyproject.toml`；直接依赖版本锁定在仓库根 `requirements-dev.txt`，
传递依赖锁定在 `requirements-dev-lock.txt`（fresh venv `pip freeze` 生成，P1-08）。
禁止在 `patmail-extension/` 下另起 Ruff / mypy / coverage / bandit 配置。

## 1. 支持版本

| 场景 | 版本 | 来源 |
| --- | --- | --- |
| 生产运行（下载桥接 / 启动器） | Python 3.12 兼容（3.10+ 语法） | `pyproject.toml` `target-version=py312`、`[tool.mypy] python_version=3.12` |
| CI 全工作流 | 3.12 | `.github/actions/setup-python-quality`（安装锁文件） |
| 开发机 | 3.12 推荐；3.13 已实测兼容 | 本机 3.13.12 通过全部 Python 检查 |
| Legacy Compatibility | 3.12 | `.github/workflows/e2e.yml` `e2e-legacy` |

Python 解释器发现：Windows 启动器 `scripts/download/bridge/start-stream-download.ps1` 用 `Get-Command python`，
启动器 `start.py` 用 `sys.executable` 启动桥接子进程。CI 与本机均验证了该发现机制（Windows Job 与本机实测）。

## 2. 安装与一键命令

```bash
# 仓库根：安装锁定版本工具（生产代码无第三方依赖，这里只装开发工具）
python -m pip install -r requirements-dev-lock.txt

# patmail-extension 下：一键全部门禁
pnpm python:check
```

| 命令 | 子命令 | 作用 |
| --- | --- | --- |
| `pnpm python:assets` | `assets` | 资产纳管门禁：未分类/分类冲突/依赖违约 fail-closed（P0-02） |
| `pnpm python:lint` | `lint` | Ruff 棘轮：新增诊断失败；已修复诊断必须同轮收紧（单调递减） |
| `pnpm python:format:check` | `format:check` | Ruff 格式（Git 跟踪的 Python 文件） |
| `pnpm python:typecheck` | `typecheck` | mypy 硬门禁（范围由资产清单动态派生） |
| `pnpm python:test` | `test` | unittest 桥接测试 + 结构化报告（零测试/全跳过阻断） |
| `pnpm python:coverage` | `coverage` | coverage.py 分支覆盖率（含子进程采集合并）+ JSON/XML/summary |
| `pnpm python:coverage:gate` | `coverage:gate` | 覆盖率防退化门禁 v3（平台分段 + 全局+逐模块） |
| `pnpm python:security` | `security` | 依赖锁一致性 + pip-audit + Bandit |
| `pnpm python:windows` | `windows` | Windows 原生兼容（启动器 + 路径专项，独立结构化报告） |
| `pnpm python:check` | `check` | 以上全部 |

本地与 CI 共用 `scripts/quality/python-quality-check.mjs` 同一实现；工具未安装、配置缺失、报告损坏一律明确失败。
`PYTHON_BIN` 环境变量可指定 Python 解释器（跨平台）。

## 3. Python 资产单一真值来源（P0-02）

全仓 Git 跟踪 Python 文件由 `ci/python/asset-policy.json` 统一分类与裁决检查范围：

| 类别 | 文件 | Ruff | Format | mypy | coverage | Bandit | 依赖策略 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| production（生产桥接） | `scripts/download/bridge/stream-download-bridge.py` | ✓ | ✓ | ✓ | ✓ | ✓ | stdlib-only |
| launcher（启动器） | `start.py` | ✓ | ✓ | ✓ | 排除（coverage.py 不支持仓库根单文件；子进程端到端实测） | ✓ | stdlib-only |
| bridge（兼容转发） | `scripts/stream-download-bridge.py` | ✓ | ✓ | 排除（7 行 runpy 转发，无类型边界且同名会触发重复模块） | — | ✓ | stdlib-only |
| tooling（fallback 兜底） | `scripts/**` 工具、`count_code.py` | ✓ | ✓ | — | — | — | tooling-declared |
| research/诊断 | `tmp-db-probe.py`、`pull-sme-customers.py` | ✓（S608 例外） | ✓ | — | — | — | tooling-declared |
| tests | `tests/**`、`tests/*.py` | ✓ | ✓ | — | — | — | tests-stdlib |

治理规则：

- **自动纳管**：新增 `patmail-extension/scripts/**` 下工具脚本由 fallback 规则兜底分类，零配置进入
  Ruff/Format/dependencyAudit；新增生产模块（production 规则命中）自动进入 mypy/coverage/Bandit/AST 全部检查。
- **fail-closed**：未分类文件、分类冲突（多个非 fallback 规则命中不同 category）、清单违规一律阻断，
  各检查入口（mypy/Bandit/coverage）在清单违规时拒绝给出范围。
- **范围裁决**：`assetScope(checkKey)` / `productionScope()` 由 `scripts/quality/python-assets.mjs` 导出，
  是 mypy / Bandit / coverage / AST 依赖检查范围的唯一派生源；`pyproject.toml` 的 `files`/`source`
  仅作 IDE 本地参考（注释标注漂移时以资产清单为准）。
- **依赖策略**：production/launcher/bridge 强制标准库-only（AST 逐模块校验，标准库自动豁免）；
  tooling/research 只允许 `dependencyPolicies` 显式登记的第三方（rich/tomli/pymssql）；
  `exec/eval/__import__/import_module` 与相对导入无法静态验证，一律 fail-closed。

## 4. Ruff 规则与棘轮（指纹 v2）

- 规则集显式声明（`select`）：`E4,E7,E9,F,I,UP,B,SIM,C4,PTH,RUF,S,PERF`；不依赖 Ruff 隐式默认。
- `E501` 行宽交给 formatter，不重复报；`RUF001-003`（中文歧义字符）对中文项目是误报，明确排除。
- `per-file-ignores` 仅用于有明确理由的最小范围（诊断脚本硬编码 SQL、测试惯用法）。
- **棘轮（v2，P1-03）**：`ci/python/ruff-baseline.json` 冻结存量诊断；
  指纹 = `code + message + 完整相对路径 + 触发行源码 + 出现序号`，不含行号（basename 不再参与身份，
  跨目录同名文件互不混淆）。基线 schemaVersion 2，含结构/自洽/integrity 摘要多层校验，篡改 exit 2。
  - 新增诊断阻断；修复一条旧诊断同时引入一条新诊断，即使总数不变也阻断。
  - **技术债单调递减**：已修复诊断必须同轮 `--update` 收紧基线（否则门禁失败），修复后的指纹离开基线，
    同一条诊断日后"复活"会被再次阻断。
  - `--update` 拒绝向基线新增指纹（只收紧）；扩面豁免必须直接编辑基线文件走 PR 审查。
- 当前存量：30 条（见 `ci/python/ruff-baseline.json`），主要是 `count_code.py`/`start.py` 的
  SIM/PERF/S603/S607 与桥接的 SIM105 容错写法，均已在基线登记。

## 5. Ruff Format

- 范围：`git ls-files '*.py'` 的确定性文件清单（不进本机 `_diff_tmp/`、`log/` 等临时目录）。
- 已全仓格式化一次（独立变更），CI 只做 `--check`，不自动修复。
- quote-style=preserve，不改变字符串引号语义；格式化前后桥接 34 项单测通过，协议无损。

## 6. mypy

- 范围：资产清单 `checks.mypy=true` 动态派生（当前 2 个文件：生产桥接 + `start.py`），
  新增生产模块自动进入检查，固定列表无法逃逸（P0-02）；清单违规时入口拒绝运行。
- 已启用：`check_untyped_defs`、`no_implicit_optional`、`warn_return_any`、`warn_unused_ignores`、
  `warn_redundant_casts`、`strict_equality`；**当前 0 错误（硬门禁，无 mypy 基线）**。
- 未启用 `disallow_untyped_defs` 全局：避免为存量函数编造类型；新模块/新函数应主动补齐注解，后续按文件收紧。

## 7. Python 覆盖率口径（v3，P1-07）

- 工具：coverage.py，分支覆盖率（`branch=true`）。
- 分母：资产清单 `checks.coverage=true` 动态派生的目录集合（当前为生产桥接模块）。
- **子进程采集（已落地）**：测试进程与 launcher 启动的桥接子进程均经 `COVERAGE_PROCESS_START` +
  sitecustomize shim 自动测量；sitecustomize 周期性 flush parallel 数据（Windows `terminate()` 跳过
  atexit，不周期 flush 短命子进程会丢全部数据），结束后 `coverage combine` 合并主进程与全部子进程数据。
  配置中 `source` 用绝对路径（桥接子进程 cwd 是 `patmail-extension`，相对路径会静默零数据）。
- **平台分段（v3）**：子进程覆盖率采集跨平台与非确定差异显著。win32 多轮稳定（88.2~88.41，
  ±0.2pp）；ubuntu 呈**双峰**：atexit 完整轮 ≈88.3（与 win32 一致），flush 竞态轮 79.4~80.15
  （相邻两轮相差可达 0.75pp、跨 job 可达 9pp）。单一全局基线必然一边恒红。基线按
  `process.platform` 分段，各平台只与自己的历史比较；**linux 段取观测下界**（竞态轮数据），
  pct 容差 1.0pp（> 观测波动），真实退化（整块代码失去覆盖 ≫1pp）仍被拦截；分母两平台一致
  （932 语句 / 372 分支），分母防缩不受容差影响。缺当前平台段 fail-closed，不接受跨段比较。
  `--platform=<id>` 允许离线为其他平台写段（如从 CI artifact 或观测下界生成 linux 段）。
- **防退化门禁 v3**：`ci/python/coverage-baseline.json`（schemaVersion 3 + platforms 段 + integrity 摘要，
  integrity 覆盖全部平台段）：
  - 全局与逐模块的 lines/branches pct 任一低于**当前平台段**基线即失败；模块从数据中消失即失败。
  - **分母防缩**：任何模块的语句/分支总数低于基线即失败（覆盖范围缩水即使 pct 上升也不放行）。
  - **计数一致性**：pct 必须与 covered/total 重算一致，伪造数字 exit 2。
  - **新模块强制收录**：覆盖率数据中出现基线外的新文件必须 `--update` 显式收录，不允许静默纳入。
  - `--update` 只收紧当前平台段（pct 下降、分母扩大），其余平台段原样保留；放宽必须直接编辑基线走 PR 审查。
- 实测基线（各段独立棘轮）：win32 `lines 88.3% / branches 79.57%`；linux `lines 79.4% / branches 78.23%`
  （观测下界；34 项 unittest，含子进程合并数据）。
- 与 Vitest 覆盖率完全独立，禁止混合计算。

## 8. Python 安全

- **依赖锁一致性**：`requirements-dev.txt` 每条直接依赖必须与 `requirements-dev-lock.txt` 同版本；
  漂移（改声明不重新生成锁）fail-closed。
- **pip-audit**：审计 `requirements-dev-lock.txt`（传递依赖全部纳入漏洞扫描）。生产代码经 AST 验证为
  标准库-only（无第三方生产依赖）。审计服务不可访问（退出码非 0/1）明确报工具错误，绝不伪装零漏洞。
- **Bandit**：只跑资产清单 `checks.bandit=true` 的生产运行文件，范围与 `bandit-baseline.json` 的
  `productionFiles` 快照强一致校验（单侧缩小范围即失败）；8 条告警全部按
  `test_id + 完整相对路径 + 触发行源码` 登记（path 身份防跨目录同名混淆），每条豁免带 `expires`
  复审日期，到期自动重新失败。生产桥接零告警，新增告警阻断。
- 职责划分：Ruff `S` 覆盖全仓（含工具/测试），Bandit 只覆盖生产代码；两者不互相替代。

## 9. Windows 与 Linux 兼容边界

- Windows 属于 Full Gate 的轻量 Job（`python-windows`）：桥接单测 + Unicode/空格路径专项 + Ruff/Format/mypy，
  证据 checkId 为 `python:lint`/`python:format:check`/`python:typecheck`（钉住 `python-windows` 实例）与
  `windows:tests`；FULL Profile 必需，其余 Profile 合法不适用。
- Windows 专项测试在隔离临时目录验证：中文/空格路径原子写入、句柄释放、journal 持久化、任务 ID 路径穿越防护。
- **明确边界**：模拟 Windows 路径测试不等于真实 SMB/企业共享盘集成测试；禁止连接真实业务共享盘或读取客户文件。
- 决策与成本：Windows runner 成本高于 Ubuntu，故只放 Full Gate（main 推送/手动），不放 PR Fast Gate；
  Python 检查本身跨平台同配置，Windows Job 只增加约 2–3 分钟关键路径。

## 10. 已知技术债

- Ruff 30 条存量诊断（见基线），后续可按文件真修并同轮收紧基线（单调递减已强制）。
- `mypy` 未对全部历史函数启用 `disallow_untyped_defs`。
- `live:readonly` 命令与实现已在 f933b3c 后同步废弃删除（无等效入口；现场只读联调须在授权环境单独审批，不进普通 CI）。

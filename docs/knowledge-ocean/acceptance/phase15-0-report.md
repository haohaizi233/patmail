# Phase 15.0 企业工作流发布审批与合成授权控制面验收报告

> **Phase 15.0 控制面待独立验收；生产执行仍禁用**
>
> - **基线提交（HEAD == origin/main）**：`da49e1b1b67446a25058b2d35d891f9548b3b9cc`
> - **发布与部署声明**：**NO `git push` · NO 部署（未执行 `remote-deploy.py`） · NO 真实生产执行**
> - **硬锁门禁**：`KNOWLEDGE_OCEAN_RELEASES_ENABLED = false`、`KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLED = false`、`KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLED = false`、`KNOWLEDGE_OCEAN_PRODUCTION_EXECUTION_ENABLED = false as const`；服务端 `OCEAN_*` 全默认 `false`，`executionAllowed: false`，`executorInvocations: 0`
> - **真机状态**：**A33（真实 Chrome 108 / 360 物理真机）为 `NOT RUN`** —— 独立验收与真机专项完成前严禁上线。

---

## 1. 分批提交记录（仅本地 `main`，未推送）

| 批次 | Commit | 说明 |
| --- | --- | --- |
| A | `f7ad1d9f` | W0 现状盘点、ADR/威胁模型、5 份 JSON Schema、25 条跨语言黄金向量、Fail-First 测试 |
| B | `39d8527e` | W1/W2 规范化/契约/策略/RBAC 纯核心、独立门禁、执行边界守卫、`AdminUserCreate` 角色白名单 |
| C | `b49b4b97` | W3/W4 服务端控制面配置、`025_phase15_0_ocean_control.sql`（14 表）、ES256/CAS/SoD/审计路由 |
| D | `635556cf` | W5 ES256 签名与撤销、20 路并发一次性兑换、`BIGINT` 修复、独立黑盒 HTTP 探针 |
| E | `50df7861` | W6 扩展控制面抽屉/Composable Fencing 与 W7 可观测性后台 `/#/ocean-approvals` 工作台 |
| F | *本报告所在提交* | W8–W10 覆盖率补齐、A29 真实 PG 18.6 备份恢复、规模基准、双目标 3 层 E2E、全量回归与验收报告 |

基线至 Batch E 累计变更：`58 files changed, 10558 insertions(+), 8 deletions(-)`；`patmail-extension/manifest.json` 差异为 **0 行**。

---

## 2. 运行环境与实际后端版本

| 组件 | 版本 / 形态 |
| --- | --- |
| Python / Server | Python `3.13.17` · FastAPI `0.162.0` · Pydantic `2.14.3` · `cryptography 50.0.2` · `psycopg2 2.9.13` · `pytest 9.1.1` · `pytest-cov 7.1.0` · `ruff 0.17.6` · `mypy 2.4.1` |
| SQLite | 内置临时隔离文件库（零业务数据） |
| PostgreSQL（真实） | `PostgreSQL 18.6 on x86_64-windows, compiled by msvc-19.44.35228, 64-bit`（本机临时集群 `127.0.0.1:15439`，测毕立即停止并销毁） |
| Chromium（E2E） | `159.0.8154.6`（`default`: `minimum_chrome_version=114`；`chrome108` 兼容构建: `minimum_chrome_version=108`） |
| 真实 Chrome 108 / 360 物理机 | **`NOT RUN`** |

---

## 3. A01–A34 验收矩阵

| ID | 验收项 | 结果 | 关键证据与正负对照 |
| --- | --- | --- | --- |
| A01 | 默认关闭（UI 隐藏、API 拒绝、0 控制面请求） | **PASS** | `test_a01_a03`（SQLite+PG 18.6）；双目标 E2E `default_off_gate_hidden` 断言按钮为 0、`/api/v1/ocean-control/` 请求 0 |
| A02 | 显式提交纯候选，源 RC 与设计 DB 不变 | **PASS** | 双目标 E2E `compose_trial_and_freeze_real_rc` + `extension_drawer_submit_real_ui` 显式勾选确认提交 |
| A03 | 未登录/过期/遥测凭据/伪造 `X-Org`/`X-Role`/`X-Actor` 拒绝 | **PASS** | `test_a01_a03`（SQLite+PG 18.6）+ 黑盒 HTTP 探针 `BB01` |
| A04 | 真实登录 + 已核准设备绑定可进入；撤销/错账号/伪 scope 拒绝 | **PASS** | `test_a04_device_binding_and_client_session`（SQLite+PG 18.6） |
| A05 | 跨组织、跨部门、同名 ID、分页/历史/audit 隔离 | **PASS** | `test_a05_a06_a10_a14`（SQLite+PG 18.6）+ 黑盒探针 `BB02` |
| A06 | 自审/自签发/自升权/双审同人/复用旧角色拒绝 | **PASS** | `test_a05_a06_a10_a14`（SQLite+PG 18.6）+ `AdminUserCreate` 角色白名单 + Web `usePermissions` 隔离测试 |
| A07 | Phase 14.9 原八组反例保持关闭 | **PASS** | 原始未改探针 `ORIG_EXIT=2`（P04/P06 fail-closed）；适配探针 `ADAPT_EXIT=0`（0/8 复现，0 error）；`releases` 双目标 E2E 16/16 + 16/16 |
| A08 | 单字段替换 version/revision/releaseId/digest/graph/catalog/rules/policy 阻断 | **PASS** | `test_phase15_0_control_plane.py` + `enterprise-control-coverage-branches.test.ts` |
| A09 | 25 条跨语言黄金向量与严格 JSON/DAG 校验 | **PASS** | `phase15-0-golden-vectors.json`（15 valid + 10 invalid）Python 与 TS 逐字节一致；循环/重复键/禁用键/非有限数全拒 |
| A10 | 伪造客户端摘要不能获 `server_verified_artifact`；登记制品正对照通过 | **PASS** | `test_a05_a06_a10_a14`（SQLite+PG 18.6）+ 黑盒探针 `BB03` |
| A11 | fixture/excel/disabled/unknown/write/network 阻断；`manual.confirm` 仅审阅 | **PASS** | `test_phase15_0_coverage_branches.py` + `policy.py`（98% 覆盖） |
| A12 | 策略/制品/图谱变化与撤销后不显示当前，旧审批不转移 | **PASS** | `test_a18_a21_a28` + `knowledge-ocean-releases` 双目标 E2E `policy-and-graph-unavailable-marks-stale` |
| A13 | 合法提交 → 独立审批 → `APPROVED`（未授权执行，`executorInvocations=0`） | **PASS** | 双目标 E2E `03-approved-unauthorized-{default,chrome108}.png` |
| A14 | 并发审批 + CAS + 幂等唯一决定 | **PASS** | `test_a05_a06_a10_a14`（SQLite+PG 18.6） |
| A15 | 旧 revision/nonce/审批/制品替换签发拒绝 | **PASS** | `test_a16_a19_a20`（SQLite+PG 18.6） |
| A16 | 隔离组织签发合成 ES256 授权（TTL ≤ 120s，纯计算白名单） | **PASS** | `test_a16_a19_a20`（SQLite+PG 18.6）+ 双目标 E2E 实测签发与兑换 |
| A17 | JWS 篡改/alg=none/额外 header/未知 kid/撤销密钥拒绝 | **PASS** | `test_a17_jws_tampering_and_algorithm_confusion` + `test_crypto_error_branches`（`crypto.py` 98%） |
| A18 | 有效签名但组织/主体/设备/policy/gateEpoch/key 变化仍拒绝 | **PASS** | `test_a18_a21_a28`（SQLite+PG 18.6） |
| A19 | 20 路并发兑换同一 grant：恰好 1 个新 receipt，其余 19 个 409 | **PASS** | SQLite & PG 18.6 pytest + 黑盒探针 `BB05`（`winners=1, replays=19`）+ 规模基准 |
| A20 | 同 `operationId` 不同载荷 409；重放只读回执 | **PASS** | `test_a16_a19_a20`（SQLite+PG 18.6） |
| A21 | 撤销/签发/兑换并发与 Kill Switch 原子升 `gateEpoch`，恢复不复活 | **PASS** | `test_a18_a21_a28`（SQLite+PG 18.6） |
| A22 | 生产模式拒绝 test key、`OCEAN_SYNTHETIC_AUTH_ENABLED`、`OCEAN_PRODUCTION_EXECUTION_ENABLED` | **PASS** | `test_a22_production_mode_fail_closed_config` + `crypto.py` |
| A23 | 服务故障/断网/损坏响应 fail-closed，无本地缓存放行 | **PASS** | `enterprise-control-composable-fencing.test.ts` + `decoder.ts`（98.14%/97.00%） |
| A24 | 跨标签关闭门禁、A→B 无刷新切换、迟到响应 fencing | **PASS** | `enterprise-control-composable-fencing.test.ts` + 双目标 E2E `escape_20_cycles_viewports_and_crosstab_disable` |
| A25 | 三端 UI 贯通（扩展抽屉 ↔ FastAPI ↔ Web `/#/ocean-approvals`） | **PASS** | `default`+SQLite（8/8, exit 0）与 `chrome108`+PG 18.6（8/8, exit 0），无误导“运行”按钮 |
| A26 | 双目标真实浏览器：正对照兑换 + 撤销授权阻断（HTTP 409） | **PASS** | `extension_drawer_redeem_and_revoked_block`（双目标均 PASS） |
| A27 | 零真实 EASY 业务请求/下载/执行器调用 | **PASS** | `easyBusinessRequestsDuringControlOps: 0`，`executorInvocations: 0`，`executionOccurred: false` |
| A28 | 敏感哨兵零泄露 + 故意污染负对照 | **PASS** | DB/审计/备份 SQL/HTTP/DOM/`localStorage`/`sessionStorage`/`chrome.storage.local` 均零命中，负对照必检出 |
| A29 | 真实 PG 18.6 `pg_dump`/`psql` 备份恢复后终态不复活、无原始 JWS | **PASS** | `test_a29_pg_backup_restore_no_resurrection`（PG 18.6 独立双库，exit 0，5.22s） |
| A30 | 10k 申请 / 50k 决策 / 20k 回执规模基准与索引计划 | **PASS** | 见 §5：`listPage20 p95=18.06ms`、`listPage100 p95=19.21ms`、`issueAndRedeem p95=71.46ms`、覆盖索引 |
| A31 | 双目标构建、测试钩子剔除、manifest/CSP 不变、零新增循环 | **PASS** | `HOOK_HITS=0`、`verify:manifest`/`verify:dist`/`verify:chrome108` PASS、`manifest.json` diff=0、`architecture:check` 0 环 |
| A32 | 4 视口无溢出、`Escape`、reduced-motion、20 轮开关无泄漏 | **PASS** | 双目标 E2E `1440×900`/`1280×720`/`1024×768`/`768×900` 全通过，`overflow <= 2px`，0 console/page error |
| **A33** | **真实 Chrome 108 / 360 物理真机验证** | **`NOT RUN`** | 当前无物理真机环境；**禁止据此放行上线**（无头 Chromium ≠ 真机 Chrome 108） |
| A34 | 生产执行边界拒绝所有新增对象/篡改 `executionAllowed:true`/合成回执 | **PASS** | `enterprise-execution-boundary-full.test.ts` + E2E `enable_gates_and_boundary_defenses`（`allDenied: true, executorInvocations: 0`） |

---

## 4. 覆盖率汇总

### 4.1 服务端核心（`pytest --cov-branch`，SQLite）

| 模块 | Stmts | Miss | Branch | BrPart | Cover |
| --- | ---: | ---: | ---: | ---: | ---: |
| `app/ocean_control/canonical.py` | 113 | 7 | 48 | 5 | **93%** |
| `app/ocean_control/contracts.py` | 185 | 9 | 36 | 6 | **93%** |
| `app/ocean_control/crypto.py` | 123 | 2 | 36 | 1 | **98%** |
| `app/ocean_control/policy.py` | 91 | 1 | 24 | 1 | **98%** |
| `app/ocean_control/rbac.py` | 54 | 4 | 20 | 4 | **89%** |
| **TOTAL** | **566** | **23** | **164** | **17** | **95%** |

### 4.2 扩展端 Phase 15.0 核心（`vitest --coverage`，V8）

| 文件 | Stmts | Branch | Funcs | Lines |
| --- | ---: | ---: | ---: | ---: |
| `src/workflow/enterprise-control/artifact.ts` | 88.05% | 87.42% | 100% | **95.53%** |
| `src/workflow/enterprise-control/canonical.ts` | 82.97% | 79.25% | 100% | **86.14%** |
| `src/workflow/enterprise-control/contracts.ts` | 100% | 100% | 100% | **100%** |
| `src/workflow/enterprise-control/decoder.ts` | 96.82% | 97.00% | 100% | **98.14%** |
| `src/workflow/enterprise-control/execution-boundary.ts` | 100% | 100% | 100% | **100%** |
| **TOTAL** | **88.20%** | **89.00%** | **100%** | **92.05%** |

### 4.3 Phase 14.9 非回归覆盖率

- `src/workflow/releases/**`：**92.41% lines**（保持 `>= 92%` 阈值，无回退）。

---

## 5. 规模基准测试（非覆盖率模式）

脚本：`patmail-telemetry-server/scripts/performance/run_phase15_0_benchmark.py` · 产物：[phase15-0-perf-samples.json](phase15-0-perf-samples.json)

- **数据规模**：5 组织 · **10,000** submissions · **50,000** approval decisions · **20,000** authorizations · **20,000** receipts（导入耗时 `894.8 ms`）
- **预热 / 样本**：5 次预热，`n = 30` 次计时

| 指标 | p50 | p95 | max | 预算 | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| `listPage20` | `14.812 ms` | **`18.06 ms`** | `20.543 ms` | `<= 250 ms` | **PASS** |
| `listPage100` | `15.278 ms` | **`19.206 ms`** | `19.893 ms` | `<= 250 ms` | **PASS** |
| `issueAndRedeem` | `60.387 ms` | **`71.455 ms`** | `280.539 ms` | `<= 300 ms` | **PASS** |
| `singleGrantRace20` | — | — | — | `winners=1, replays=19` | **PASS**（`winners=1, replays=19`） |
| `independentGrant20`（20 独立账号） | — | — | `919.63 ms` | 全成功 | **PASS**（`20/20`, `21.75/s`） |

- **查询计划（`EXPLAIN QUERY PLAN`）**：`SEARCH ocean_submissions USING COVERING INDEX idx_ocean_submissions_org_status_time (organization_id=? AND status=?)`（无全表扫描、无 N+1）。
- 注：本基准为隔离本机控制面模拟数据，不可外推真实 WAN 或生产业务吞吐。

---

## 6. 独立黑盒探针与双目标 3 层 E2E 证据

- **Phase 15.0 独立黑盒 HTTP 探针**（`patmail-telemetry-server/scripts/probes/phase15_0_blackbox_probe.py`，零 `app.ocean_control` 内部导入）：Batch D 已在真实 PG 18.6 live uvicorn 上通过 **6/6**（`BB01`..`BB06`，20 路竞争 `winners=1, replays=19`）。
- **Phase 14.9-R 独立复验探针**：
  - 原始未改探针（SHA-256 `bc6d63f7...`）：`ORIG_EXIT=2`（`positiveControl=true`，P01/P02/P03/P05/P07/P08 `reproduced: false`，P04/P06 预期 fail-closed）。
  - 独立适配探针（SHA-256 `049a1e5d...`）：`ADAPT_EXIT=0`（`positiveControl=true`，**0/8 复现**，0 `probeError`）。
- **双目标 3 层真实 UI E2E**（[phase15-0-sanitized-evidence.json](phase15-0-sanitized-evidence.json)）：
  - `default` + SQLite：8/8 步骤 PASS，exit 0，Chromium `159.0.8154.6`，`minimumChromeVersion=114`，`consoleErrorCount=0`，`pageErrorCount=0`，`easyBusinessRequestsDuringControlOps=0`。
  - `chrome108` + 真实 PostgreSQL 18.6：8/8 步骤 PASS，exit 0，`minimumChromeVersion=108`，`backend=postgresql`，`consoleErrorCount=0`，`pageErrorCount=0`，`easyBusinessRequestsDuringControlOps=0`。
- **合成脱敏截图（`screenshots-phase15-0/`）**：
  - 待审阅列表：[default](screenshots-phase15-0/01-pending-list-default.png) · [chrome108](screenshots-phase15-0/01-pending-list-chrome108.png)
  - 审批详情抽屉：[default](screenshots-phase15-0/02-approval-detail-default.png) · [chrome108](screenshots-phase15-0/02-approval-detail-chrome108.png)
  - 审核通过（未授权执行）：[default](screenshots-phase15-0/03-approved-unauthorized-default.png) · [chrome108](screenshots-phase15-0/03-approved-unauthorized-chrome108.png)
  - 合成授权已撤销/阻断：[default](screenshots-phase15-0/04-synthetic-auth-revoked-default.png) · [chrome108](screenshots-phase15-0/04-synthetic-auth-revoked-chrome108.png)

---

## 7. 跨项目全量回归结果

| 项目 / 命令 | 结果 |
| --- | --- |
| Server `ruff check` / `ruff format --check` / `mypy app` | **PASS**（0 错误；126 文件已格式化；45 源文件 0 问题） |
| Server `pytest -q`（SQLite） | **PASS**（`260 passed, 7 skipped, 0 failed`，244.26s） |
| Server `pytest -v -m "dual_backend or postgres_only"`（真实 PG 18.6） | **PASS**（5/5 双后端 + 1/1 A29 `postgres_only`，0 失败，0 跳过） |
| Web `typecheck` / `test` / `build` | **PASS**（51/51；`WorkflowApprovalsPage` 懒加载 chunk `17.28 kB / 5.86 kB gz`） |
| Extension `build:ci` / `build:chrome108` / `build:e2e` / `build:e2e:chrome108` | **PASS**；`HOOK_HITS=0`；`verify:manifest`/`verify:dist`/`verify:chrome108` 全过 |
| Extension `typecheck` / `architecture:check` | **PASS**（938 文件 / 2979 边 / 0 环 / 29/29 文件 120/120 测试） |
| Extension `ocean:scan` / `ocean:check` / `ocean:test` | **PASS**（3222 节点 / 10376 边 / 0 失败；17/17 文件 85/85 测试） |
| Extension `test:unit` / `test:integration` / `test:regression` | **PASS**（unit **483/483 文件 3598/3598**；integration **23/23 文件 123/123**；regression **18/18 文件 142/142**） |
| Extension `scan:secrets` / `licenses:check` | **PASS**（0 error；29/29 标准许可，0 例外） |
| Prior Ocean E2E `knowledge-ocean-releases`（`default` + `chrome108`） | **PASS**（16/16 + 16/16） |
| Prior Ocean E2E 其余 7 套（`trials`/`designs`/`handoff`/`composition`/`explorer`/`impact`/`runtime-replay`） | **PASS**（7/7 全绿，`ALL_7_OCEAN_E2E_PASS`） |

---

## 8. 变更资产清单

- **数据库迁移**：`patmail-telemetry-server/migrations/025_phase15_0_ocean_control.sql`（14 张控制面独立表，SQLite + PG 18.6 双兼容，epoch ms 使用 `BIGINT`）。
- **API 路由**：`/api/v1/ocean-control/*`（gate、capabilities、memberships、device-bindings、artifacts、policy、submissions、review/approve/reject/withdraw/revoke、authorizations issue/redeem/revoke、keys、audit）。
- **权限与角色**：`ocean_governance_admin`、`ocean_registry_steward`、`ocean_submitter`、`ocean_reviewer`、`ocean_authorizer`、`ocean_auditor`；与旧遥测 `ROLE_PERMISSIONS` 完全隔离。
- **Web 路由**：`/#/ocean-approvals`（懒加载，受 `oceanControlEnabled` 与 `ocean_release:read` 双门禁保护）。
- **新增依赖**：`cryptography>=42.0.0`（ES256 P-256 JWS）、`pytest-cov>=5.0.0`（dev 覆盖率）。
- **环境变量 / Feature Flags**：`OCEAN_CONTROL_ENABLED=false`、`OCEAN_SUBMISSION_ENABLED=false`、`OCEAN_SYNTHETIC_AUTH_ENABLED=false`、`OCEAN_PRODUCTION_EXECUTION_ENABLED=false`（硬拒）、`OCEAN_SIGNING_KEY_*`；扩展端 `KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLED=false`、`KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLED=false`、`KNOWLEDGE_OCEAN_PRODUCTION_EXECUTION_ENABLED=false as const`。
- **Chrome 108 兼容性**：`build:chrome108` + `verify:chrome108`（510 JS 文件，`minimum_chrome_version=108`）通过；客户端无 ES2023+ 裸调用或 WebCrypto 依赖（验签权威在服务端）。
- **已知局限**：数据库管理员权限不等同于外部锚定防篡改 WORM；当前无真实 Chrome 108 / 360 物理真机环境（A33 为 `NOT RUN`）；无头 Chromium + 108 兼容包不等同物理真机。

---

## 9. Phase 15.1 前置条件（本期严禁实现）

在进入任何真实纯计算能力试点之前，必须先满足：
1. 完成 Phase 15.0 独立第三方验收与真机专项（A33 Chrome 108 / 360 物理机实测）。
2. 用户另行明确批准开启独立阶段设计。
3. 单独设计可信执行器身份、输入约束、隔离沙箱、配额/取消与不确定结果对账协议；**禁止从本期合成兑换回执推导真实执行许可**。

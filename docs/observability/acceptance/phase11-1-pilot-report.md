# PatMail Phase 11.1 工程演练与内部试点验收报告

- **基线提交（Phase 10.3-R5.2F 报告）**：`7cc7510c06aac245e3acca311f5922e51f27a5bc`
- **基线代码提交**：`0e2c08a22e6ab31c870377a2a6becaf28d76d872`
- **本轮最终受测代码提交**：`ba1bb70b1f8fffe9a56f2390c0b2c86fd7e0741b`
- **分支**：`main`
- **结论口径**：
  - **工程演练**：通过（W1–W6 代码、本地与远端 `Observability CI` / `Security` / `E2E Full` 验证闭环；`CI` 中无关的 `Desktop Python Quality` `pip_audit` 失败详见下方说明）
  - **现场试点**：`PENDING_FIELD`（缺少授权测试主机、内网域名与可信 CA 证书、历史密钥轮换确认及 1–3 台物理试点终端）
  - **是否可扩大范围**：否（须先完成首批 1–3 台授权终端至少 1 个完整上海时间 `12:00–14:00` 自然窗口观察）

---

## 1. 提交拆解（`7cc7510c..ba1bb70b`）

| 提交 | 内容 |
| --- | --- |
| `dbe89a57` | W1/W2：对齐 Compose/env/`Settings`（严格布尔解析、PostgreSQL 口令 URL 编码）、升级 `preflight-observability.py`（覆盖 `001`–`012` 与 `READY`/`UNINITIALIZED`/`NOT_READY`）、新增统一运维入口 `deploy/observability/pilot.py`、参数化 Nginx 与 FRP 模板（移除硬编码公网 IP） |
| `3168b531` | W3：默认一次性注册凭证有效期调整为 `72h`、管理端自动清理明文凭证并区分设备数与人数及“未知（尚未上报）”、扩展设置页引导式绑定与本地停用开关、补齐 RBAC/并发凭证消费测试 |
| `6ebc930f` | W4/W5/W6：修复 `scheduler.ts` `fullyDrained` 判定、保护更早重试闹钟、新增窗口内 60s 有界续扫、新增午间容量估算脚本、PG16 备份恢复演练与脱敏日报测试、Chromium lab 试点演练 E2E、接入 `observability-ci.yml`、更新 `internal-pilot.md` 与新增 `employee-pilot-guide.md` |
| `4d8f5c21` | 修复 `pilot.py` / `preflight-observability.py` 的 Ruff 检查问题，并在 PG16 恢复演练中保留 `search_path` schema |
| `7e575d0d` | 在 W5 备份/日报测试中按 `org_id` 隔离业务 ID，并处理 `pg_dump` 版本不匹配跳过保护 |
| `ba1bb70b` | 在 PG16 Smoke CI 中优先使用/安装 PostgreSQL 16 客户端工具、`pg_restore` 直接传入 dump 文件路径、对 `restored_url` 凭据做 URL 编码，并上传 `artifacts/observability/phase11-1/restore-check.json` |

---

## 2. 交付入口清单

- **运维与演练入口**：`deploy/observability/pilot.py`（支持 `plan` / `doctor` / `up` / `status` / `smoke` / `backup` / `restore-check` / `render-nginx` / `collect-evidence` / `observe-window` / `stop`；`stop` 默认保留数据卷）
- **配置与环境预检**：`deploy/observability/preflight-observability.py`、`deploy/observability/docker-compose.yml`、`deploy/observability/env.example`
- **HTTPS 与跨网模板**：`deploy/observability/nginx.conf.template`、`deploy/observability/frpc.toml.template`（支持 `intranet-direct` 与 `controlled-cross-net` 两种拓扑）
- **操作与员工文档**：
  - `docs/observability/deployment/internal-pilot.md`
  - `docs/observability/deployment/employee-pilot-guide.md`
- **估算与演练脚本**：
  - `patmail-extension/scripts/ci/estimate-lunch-capacity.mjs`
  - `patmail-extension/tests/e2e/observability-phase11-1-pilot-drill.e2e.mjs`
  - `patmail-telemetry-server/tests/test_phase11_1_backup_and_report.py`

---

## 3. 真实设备 vs 模拟演练口径

| 维度 | 数值 / 状态 | 说明 |
| --- | --- | --- |
| 真实物理试点终端（`physicalDevices`） | `0` | 无现场授权设备，标为 `PENDING_FIELD` |
| 隔离演练浏览器配置（`simulatedProfiles`） | `1` | 本地 Chromium lab profile |
| 演练环境（`environment`） | `lab` | 隔离临时实例与临时数据 |
| 窗口模式（`windowMode`） | `accelerated-lab` | 确定性时钟与加速演练，**不可**替代真实自然午休窗口 |
| 真实自然午休窗口（`12:00–14:00 Asia/Shanghai`） | `PENDING_FIELD` | 待授权试点终端连续观察 |

本地演练工件 `artifacts/observability/phase11-1/pilot-drill-e2e.json`（运行于 `7cc7510c` 基线工作树）：
- `enrollmentPersistedAfterRestart`: `true`
- `policyHotUpdateRevision`: `2`
- `localDisableVerified`: `true`
- `adminRevokeVerified`: `true`
- `passed`: `true`

---

## 4. 午间同步容量估算（合成假设）

来源：`artifacts/observability/phase11-1/lunch-capacity-estimate.json`（`dataSource = synthetic-assumption`，**尚无现场真实基线**）：

默认策略参数：`maxBatchEvents=250`、`maxBatchBytes=524288`、`maxBatchesPerNonManualRun=10`、`baseAlarmPeriodMinutes=15`、`boundedContinuationGapSeconds=60`。

| 场景 | 假设日事件数 | 活跃分钟 | 仅 15m 基础节拍上限 | 含 60s 有界续扫上限 | 单窗口可排空 |
| --- | ---: | ---: | ---: | ---: | --- |
| `normal_daily` | 800 | 75 | 15,000 | 180,000 | 是 / 是 |
| `latest_jitter_1330` | 3,500 | 30 | 7,500 | 70,000 | 是 / 是 |
| `multi_day_offline_backlog` | 12,000 | 60 | 12,500 | 140,000 | 是 / 是 |

---

## 5. 备份恢复与脱敏日报验证

- **脱敏日报测试**（`test_w5_sanitized_pilot_daily_report_no_secrets_leaked`）：本地 SQLite 与远端 CI 均通过，确认响应中不包含管理员令牌、设备令牌、密码及数据库连接串。
- **PostgreSQL 16 隔离备份恢复演练**（`test_w5_pg16_dump_restore_isolated_and_negative_controls`）：
  - 本地无 Docker / PostgreSQL 16，该用例按 `postgres_only` 跳过。
  - 在 `ba1bb70b` 的远端 `Observability CI` → `Telemetry Server (PostgreSQL 16 Smoke)` 中实际执行通过（包含 `pg_dump -Fc`、`corruptedDumpRejected` 负对照校验、新建隔离库 `pg_restore`、`rebuild_org_projections(verify_only=True)` 一致性核对及 `artifacts/observability/phase11-1/restore-check.json` 上传）。

---

## 6. 本地验证摘要

- **服务端（`patmail-telemetry-server`）**：
  - `ruff check` / `ruff format --check` / `mypy app`：通过
  - `pytest -q`（SQLite）：`133 passed, 6 skipped`
  - `pytest test_phase11_1_backup_and_report.py -v`（针对 `ba1bb70b`）：`1 passed, 1 skipped`（`postgres_only`）
- **管理端（`patmail-observability-web`）**：`pnpm test`（`5/5`）、`pnpm build` 通过
- **扩展端（`patmail-extension`）**：
  - `pnpm observability:catalog:check`（21 workflows、29 metrics、2 legacy aliases、`b08edec0891b`）通过
  - `pnpm typecheck`、`pnpm architecture:check`（804 files、2572 edges、0 cycles、35/35 架构测试）通过
  - Vitest 遥测与集成测试通过
  - `pnpm build:ci`、`pnpm build:chrome108`（`dist-chrome108`）通过
- **本地 Chromium**：`observability-phase11-1-pilot-drill.e2e.mjs` 与 `estimate-lunch-capacity.mjs` 通过

---

## 7. 远端 CI 结果（受测代码 SHA：`ba1bb70b1f8fffe9a56f2390c0b2c86fd7e0741b`）

| Workflow | Run ID | 状态 | 说明 |
| --- | --- | --- | --- |
| [Observability CI](https://github.com/haohaizi233/patmail/actions/runs/52083650045) | `52083650045` | **PASS** | `12/12` 检查标签成功（`failed=0`、`in_progress=0`、`queued=0`），含 `Telemetry Server (PostgreSQL 16 Smoke)`（`2m 49s`）、`Docker Compose Deploy & Restart Persistence Smoke`、`Chromium Observability E2E (PostgreSQL 16)`、`R5.2F Chromium IDB Faults (AC1178)`、`Observability Gate`（`15s`） |
| [Security](https://github.com/haohaizi233/patmail/actions/runs/52083650013) | `52083650013` | **PASS** | `7/7` 检查标签成功 |
| [E2E Full](https://github.com/haohaizi233/patmail/actions/runs/52083649984) | `52083649984` | **PASS** | `8/8` 检查标签成功 |
| [CI](https://github.com/haohaizi233/patmail/actions/runs/52083650022) | `52083650022` | **FAIL（无关依赖审计）** | `7/9` 任务通过（含 `E2E Smoke`）；仅 `Desktop Python Quality` 的 `step:9:181`（`python -m pip_audit`）失败并级联 `CI Gate`。本阶段未修改 `patmail-desktop-manager`；前序提交 `7e575d0d` 的 `CI`（`52081847470`）为 `9/9` 通过 |
| Desktop Build Windows | — | Path-filtered | 本提交未触发该 workflow；`6ebc930f` 已通过 |

> 注：以上 GitHub Actions 状态基于 `ba1bb70b` 实时抓取；由于未认证 API 限流，未在本地下载远端 CI 私有日志，恢复演练的具体字节数与耗时字段以远端工件 `observability-postgres-evidence` 中的 `restore-check.json` 为准。

---

## 8. `PENDING_FIELD` 现场试点检查清单

在进入真实试点前，由有权限的运维人员确认以下条件并按顺序执行：

1. **前置条件**：
   - 授权测试主机（Docker + Docker Compose 可用）
   - 内网域名与受信任 CA TLS 证书
   - 确认所有历史暴露的令牌/口令已完成轮换（禁止复用历史聊天中的密钥）
   - 1–3 台授权物理试点终端（Windows + Chrome）
2. **部署与核验命令**：
   ```powershell
   python deploy/observability/pilot.py doctor --profile pilot --json
   python deploy/observability/pilot.py plan --profile pilot
   python deploy/observability/pilot.py up --profile pilot
   python deploy/observability/pilot.py status --profile pilot --json
   python deploy/observability/pilot.py backup --profile pilot
   python deploy/observability/pilot.py observe-window --profile pilot
   ```
3. **准入下一阶段条件**：
   - 1–3 台授权终端按 `docs/observability/deployment/employee-pilot-guide.md` 完成绑定
   - 至少完成 1 个完整上海时间 `12:00–14:00` 自然窗口的自动增量同步观察，核对终端上报、管理端业务量及对账一致性
   - 演练停用单台设备确认不再接收新数据，并完成一次真实主机备份恢复校验

---

*本报告仅覆盖 Phase 11.1，未启动 Phase 11.2。*

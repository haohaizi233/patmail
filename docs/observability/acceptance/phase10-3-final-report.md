# PatMail Phase 10.3 最终工程验收报告

- **基线 SHA**: `35fb22ec667bf11a86b461d60e59ebe4366121f3`
- **环境**: Windows 11, Node `v26.13.0`, pnpm `12.16.1`, Python `3.13.17`, PostgreSQL `18.6`（本地）/ `16-alpine`（CI）
- **Docker**: 本机未安装 Docker / Docker Compose；已在 GitHub Actions `observability-docker-smoke` 作业验证。
- **动态注册工作流总数**: `21`（通过 `buildWorkflowRegistry()` + `resolveTelemetryPlan()` 动态读取，生产代码与脚本零硬编码）

## 1. 分阶段提交与核心修复
1. `6eead1e2` — **P0-401 统一业务计量契约**: 扩展 `MeasurementDefinition`，为 `billing`（`billing_workbook` / `billing_record`）、`monthlyReport`（`monthly_report_task` / `monthly_report_file`）、`hague`（`hague_draft` / `hague_case`）声明多指标契约；新增 `contract-resolver.ts`（`resolveMeasurementForResult` + `MeasurementSnapshotStore`）；更新 `observer.ts`、`sanitizer.ts`、`app/security/auth.py`（新增手机号/专利申请号模式与 `metricId`、`confirmationId` 等白名单）。
2. `4bb742eb` — **P0-402 & P0-404 业务操作身份与回执状态机**: 新增 `result-adapters.ts` 与 `download-receipt.ts`；修复 `BillingWorkflowPage.vue`（移除脆弱 `fileName` 快照差，改为 `BillingExportRunReport` + 独立 `operationId`）、`MonthlyReportWorkflowPage.vue`（分离取数任务与生成文件）、`HaguePage.vue`（不透明 `operationId` + `applyDraftResults`）。
3. `d0921ea` — **P0-403 服务端按单位投影与对账**: 新增迁移 `004_phase10_3_measurement_projections.sql`（`business_operation_states`）、`app/domain/reconciliation.py`、`_rebuild_operation_projection()`、`volumeByUnit`、`GET /api/v1/reconciliation`（RBAC `reconciliation:read`）、`POST /api/v1/projections/rebuild`、CLI `reconcile`；修复 `psycopg2` 对字面 `%` 的 `LIKE` 参数化缺陷。
4. `6b545ec` — **P1-405/406 热更新、撤权中止与 IDB 治理**: 调度器默认 fail-closed 并在 `bootstrapTelemetryRuntime()` / `hydrate()` 完成后自动恢复；在途撤权通过 `AbortController` 立即中止并释放租约（不计失败）；新增 HTTP `409` 处理；`listPendingEvents`/`listRecentEvents` 改为有界游标并新增 `enforceCapacityBudget()`。
5. `5e3c11c` — **P1-407 动态覆盖率与 AST 护栏**: 修复 `generate-observability-coverage.mjs`（40 位 SHA、真实 `resolveTelemetryPlan`、`--strict`、`--catalog-doc`）；新增 `phase10-3-all-workflows-dynamic.test.ts`（含第 22 个虚拟工作流测试）；`telemetry-boundaries.test.ts` 升级为 `@babel/parser` AST 检查；`telemetry-coverage.test.ts` 移除硬编码页面表。
6. `98a60d5` — **P1-409 可观测性管理后台**: 新增 `volumeByUnit` 按单位分组卡片、数据新鲜度、`"暂未配置人工处理基线"`、`"仅终端标识"`、快捷日期预设、链路脱敏 JSON 复制、`数据对账` 标签页与契约单测。
7. **Stage 6 & 8（见本报告提交后的 Git log）**: 新增 `refreshPolicy` 受控后台动作、`observability-business-ui.e2e.mjs`（无 `action: 'emit'`，实测 PostgreSQL 18.6）、增强 `preflight-observability.py`、新增 IDB 1k 游标基准、强化 `.github/workflows/observability-ci.yml`（新增 `chromium-observability-e2e` 与严格动态证据门禁）。

## 2. 真实测试与基准结果
- **扩展端单测与架构检查**:
  - `phase10-3-measurement-contract.test.ts`: `4/4 PASS`（先复现 `4/4 FAIL` 后修复转绿）
  - `phase10-3-billing-receipts.test.ts` (B01–B12): `6/6 PASS`
  - `phase10-3-monthly-hague.test.ts`: `3/3 PASS`
  - `phase10-3-policy-sync-reliability.test.ts` + `phase10-2r2-upload-bootstrap-race.test.ts`: `6/6 PASS`
  - `phase10-3-all-workflows-dynamic.test.ts`: `2/2 PASS`（21/21 工作流 + 虚拟第 22 个工作流）
  - `generate-observability-coverage.mjs --strict`: `21/21` 静态/运行/计量全部 `verified`
  - `pnpm --dir patmail-extension architecture:check`: `777 files, 2504 runtime edges, 0 cycles, 0 hard errors`, `12/12`（`34/34`）通过
  - `pnpm --dir patmail-extension build:ci` & `build:chrome108`: 均退出码 `0`
  - `pnpm --dir patmail-extension scan:secrets`: `0 error`
- **服务端（SQLite & PostgreSQL 18.6）**:
  - `ruff format` / `ruff check` / `mypy app`: 通过
  - SQLite `pytest -v`: `25/25 PASS`
  - PostgreSQL 18.6 `pytest -v`（含 `test_phase10_3_measurement_reconciliation.py`）: `6/6 PASS`
- **管理后台**:
  - `pnpm --dir patmail-observability-web test`: `2/2 PASS`
  - `pnpm --dir patmail-observability-web build`: 通过
- **真实 Chromium E2E（PostgreSQL 18.6）**:
  - `observability-fullstack.e2e.mjs`（`transport-integration`）: `4` 场景 `PASS`
  - `observability-business-ui.e2e.mjs`（无 `action: 'emit'`）: `4` 场景 `PASS`（真实 Billing 2 次导出 → `totalRuns=2`、`billing_workbook=2`、离线重启恢复、策略热更新、`reconciliation.consistent=true`、Web 控制台登录/单位卡片/对账零报错）
- **性能基准（严格区分）**:
  - IndexedDB 1,000 事件有界游标（`fake-indexeddb`）: `write=200ms`, `list100=2ms`, `claim250=310ms`
  - FastAPI 真实 HTTP 管道（PostgreSQL 18.6）:
    - 1,000 条（910 唯一 / 90 重复）: **`703.8 events/s`**, `p50=144.3ms`, `p95=154.4ms`, `overview=109.7ms`
    - 10,000 条（9,010 唯一 / 990 重复）: **`573.5 events/s`**, `p50=153.8ms`, `p95=278.1ms`, `p99=374.5ms`, `overview=249.9ms`
  - 50 终端午休容量估算（基于上述实测估算）：50 × 2,000 = 100,000 条/日，120 分钟平均仅需 `~13.9 events/s`，当前单进程吞吐余量 > 40×。
- **Windows 部署预检查（只读）**: `preflight-observability.py` 验证 PostgreSQL 18.6 连接、Phase 10.3 表结构、`security_config`、`timezone=+08:00`、`158.62 GiB free` 及 `windows_native_host`（Manifest 已注册且文件存在）均 `PASS`（本地库 `admin_bootstrap` 为 `WARN: 0 active admin user(s)`）。

## 3. 已知限制与试点准入判断
- **月报/海牙真实浏览器 UI E2E**：本轮真实浏览器全链路 E2E 已完整覆盖 Billing（2 次真实导出 + 离线重启 + 策略热更新 + Web 控制台）；月报与海牙已通过单元测试和动态集成测试验证精确口径，尚待补充独立 Chromium 页面点击 E2E 脚本。
- **公网受信任 HTTPS 证书**：远端演示环境仍使用 Caddy `tls internal` 自签名证书，未绑定正式域名。
- **本机 Docker Compose**：未在 Windows 本机执行（由 CI `observability-docker-smoke` 覆盖）。
- **最终试点准入判断**: **`DEVELOPER_PILOT`**（可立即支持 1～3 台授权开发/测试终端在隔离或受控内网环境下完整试用；待补充月报/海牙独立浏览器 E2E 并绑定正式受信任 HTTPS 证书后可升级为 `INTERNAL_PILOT`）。

# PatMail Phase 10.3-R5.2A 最终验收报告

> 范围：严格收敛于 **A01–A04**（多实例目录一致性、CI 证据完整性门禁、统一双后端 PostgreSQL 测试与自动发现、历史未知身份受控恢复闭环）。
> 明确不包含 R5.2B 范围项（360 转文真实浏览器页面业务 E2E、海牙 5/3/2 真实浏览器页面业务 E2E、第 22 个工作流完整浏览器贯通、IndexedDB 五万级性能调优、大规模午休并发压测、Web 控制台视觉重构）。

## 1. 基线与执行环境

- 基线提交：`c472cf260202ee92fe330193c8a4bbb2d9afca9e`（`main` == `origin/main`）
- 操作系统：Windows（PowerShell 5.1）
- 本地数据库：PostgreSQL **18.6**（`127.0.0.1:5432`）与 SQLite 3
- CI 数据库：PostgreSQL **16**（`postgres:16-alpine`）
- Python / Node / pnpm：Python 3.13.17、Node v26.13.0、pnpm 12.16.1
- 生产环境安全声明：全程仅在隔离 schema / 临时 SQLite 文件运行，未连接或修改任何生产服务器或真实客户数据。

## 2. 先复现后修复（RED → GREEN）

| 缺陷 | 复现测试 | 修复前（RED） | 根因 | 修复后（GREEN） |
| --- | --- | --- | --- | --- |
| **A01** 多实例目录不一致 | `patmail-telemetry-server/tests/test_phase10_3r52a_multi_instance_consistency.py` | `GET /api/v1/telemetry/config` 在实例 B 返回 `workflowCount=21`（预期 `22`） | `telemetry_config()` 直接调用 `measurement_catalog.summary()`，未与 DB 权威指针同步；批次接收重复读取可变全局目录 | 引入不可变 `ActiveCatalogSnapshot` 与 `acquire_active_snapshot()`，全端点统一切换；双 FastAPI 实例 + 双独立 Uvicorn 进程在 PostgreSQL 18.6 均 100% 通过 |
| **A02** CI 证据门禁漏检 | `patmail-extension/tests/unit/telemetry/phase10-3r52a-evidence-completeness.test.ts` | 缺失 `assertionCount`、`expectedCounts`、`actualCounts`、`runId` 的最小证据返回 `ok: true, errors: []` | 仅在 `assertionCount !== undefined` 时检查，且仅在 `expectedCounts`/`actualCounts` 同时存在时比较 | 合同升级至 `schemaVersion: 2`，门禁强制自校验与安全整数 / 非空 `runId` / 键集合一致性校验；28 + 8 = 36 项单测全部通过 |
| **A03** PG 任务混入硬编码 SQLite | 自动化扫描 `patmail-telemetry-server/tests/test_phase10_3r*.py` | 14 个 R* 测试文件中有 10 个硬编码 `sqlite:///`，忽略 `TELEMETRY_TEST_BACKEND=postgresql` | 测试文件绕过 `tests/db_factory.py`，CI 使用硬编码文件列表 | 注册 `dual_backend` / `postgres_only` / `sqlite_only` 标记，新增 `tests/conftest.py` 与 `verify_database_backend()`，迁移全部 10 个 R3/R4/R5/R5.1 文件至 `managed_db_url`，CI 改为 `-m "dual_backend or postgres_only"` 自动发现并强制断言 `actualPostgresTests > 0 && actualSqliteTests == 0 && backendMismatchCount == 0` |

## 3. A01–A04 核心改动清单

### A01：统一不可变目录快照 (`ActiveCatalogSnapshot`)
- `patmail-telemetry-server/app/domain/measurement_catalog.py`：新增 `TrustedMeasurementCatalog.clone_immutable_view()` 与 `from_snapshot()`，生成互不干扰的只读单快照视图。
- `patmail-telemetry-server/app/domain/catalog_service.py`：新增 `CatalogUnavailableError`、`ActiveCatalogSnapshot`、`MeasurementCatalogService.acquire_active_snapshot()`（每请求/每批次仅 1 次轻量 DB revision 检查，O(1) 无关事件数量；异常时 fail-closed 抛出错误，绝不返回已知过期目录）。
- `patmail-telemetry-server/app/main.py`：`GET /api/v1/telemetry/config`（新增 `catalogRevision` 字段，异常返回 HTTP 503 `CATALOG_UNAVAILABLE`）、`POST /api/v1/telemetry/events/batch`、`GET /api/v1/metrics/workflows`、`GET /api/v1/measurement-catalog`、`POST /api/v1/measurements/reclassify`、`GET /api/v1/diagnostics/catalog` 全部切换至 `acquire_active_snapshot()`。

### A02：严格 CI 证据完整性门禁
- `patmail-extension/scripts/ci/observability-scenario-contracts.json`：升级 `schemaVersion: 2`，明确声明 `requiresRunId`、`requiresExpectedCounts`、`requiresActualCounts`、`requiredCountKeys` 与诚实的 `requiredLayer`。
- `patmail-extension/scripts/ci/merge-observability-evidence.mjs`（同步 `.d.mts`）：新增合同自校验（拒绝重复 `scenarioId`、非法 `requiredLayer`、非法 `minAssertionCount`、空 `allowedBackends`）；严格校验 `Number.isSafeInteger(assertionCount)`、非空 `runId`、非空普通对象 `expectedCounts`/`actualCounts` 及逐键一致。
- 5 个真实 E2E 脚本补充输出真实的 `runId`、`expectedCounts`、`actualCounts`。

### A03：统一双后端测试基础设施与自动发现
- `patmail-telemetry-server/pyproject.toml`：注册 `dual_backend`、`postgres_only`、`sqlite_only` pytest 标记。
- `patmail-telemetry-server/tests/db_factory.py`：新增 `verify_database_backend()`（执行 `SELECT version(), current_database(), current_schema()` 并在不匹配时 fail-closed）。
- `patmail-telemetry-server/tests/conftest.py`：提供 `managed_db_url` fixture、标记自动跳过与 `TELEMETRY_PG_EVIDENCE_OUT` 证据输出。
- `patmail-telemetry-server/tests/test_phase10_3r52a_postgres_concurrency.py`：新增真实 PostgreSQL 多连接 `threading.Barrier` 并发 CAS 竞态与批次/激活并发测试。
- `.github/workflows/observability-ci.yml`：`telemetry-server-postgres` 改为自动发现并上传验证后的 `postgres-test-evidence.json`。

### A04：历史未知身份受控恢复闭环
- `patmail-telemetry-server/migrations/010_phase10_3r52a_historical_resolution.sql` 与 `Database.ensure_phase10_3r52a_schema()`：新增 `historical_resolution_batches` 表及 `telemetry_events` 解析追踪列（`resolution_id`、`resolved_catalog_version`、`resolved_catalog_digest`、`resolution_source`、`resolved_at`、`resolved_by`）。
- `patmail-telemetry-server/app/domain/historical_resolution_service.py`：实现 `preview` / `apply` / `inspect` / `revoke`：
  - 普通 `reclassify` 保持不变，继续跳过 `legacy_unknown` / `capture_unavailable` / `invalid_reference`。
  - 仅允许 `measurement_catalog_versions` 中已登记的可信历史目录摘要。
  - `preview` 零副作用，固定 `candidate_event_ids_json` 与 `scope_digest` 并设置过期时间。
  - `apply` 单事务执行，验证 `Idempotency-Key` 与过期时间，不静默纳入预览后新到达事件，跳过与更新可信 `known` 操作冲突的事件，**严格保留**原始 `catalog_identity_state = 'legacy_unknown'`。
  - `revoke` 单事务幂等回退至隔离态，配合 `TelemetryRepository._rebuild_operation_projection()` 在无合格事件时删除旧投影行，确保计数精确恢复。
- `patmail-telemetry-server/app/main.py` 与 `patmail-telemetry-server/app/cli.py`：接入 `/api/v1/measurements/historical-resolution/{preview,apply,{id},{id}/revoke}` API 与 `historical-resolution` CLI 子命令；同时补齐 `cli.py` 缺失的 R4/R5/R5.1 schema 初始化调用。
- `patmail-telemetry-server/tests/test_phase10_3r52a_historical_resolution.py`：10 阶段数据守恒测试 + 过期/RBAC/跨组织隔离测试，SQLite 与 PostgreSQL 18.6 双绿。

## 4. 验证摘要（AC1001–AC1040）

| 验收范围 | 结果 | 证据 |
| --- | --- | --- |
| **AC1001–AC1010** A01 多实例与快照一致性 | PASS | 双 `create_app()` + 双独立 Uvicorn 子进程（PostgreSQL 18.6）均通过；O(1) revision check；HTTP 503 安全降级 |
| **AC1011–AC1020** A02 证据完整性门禁 | PASS | `phase10-3r52a-evidence-completeness.test.ts` (28/28) + `phase10-3r51-evidence-contract-gate.test.ts` (8/8)；`observability:catalog:check` (21 workflows / 29 metrics / 2 legacy aliases) |
| **AC1021–AC1030** A03 双后端与 PG 并发 | PASS | 本地 PostgreSQL 18.6 自动发现 53 项测试与 CI PostgreSQL 16 自动发现均验证 `actualPostgresTests > 0 && actualSqliteTests == 0 && backendMismatchCount == 0` |
| **AC1031–AC1040** A04 历史未知身份受控恢复 | PASS | `test_phase10_3r52a_historical_resolution.py` 10 阶段守恒测试在 SQLite 与 PostgreSQL 18.6 均通过 |

## 5. 已知遗留（明确留待 R5.2B）

1. 360 转文真实浏览器页面业务 E2E（当前为 `server-integration` 证据层）。
2. 海牙 5/3/2 真实浏览器页面业务 E2E（当前为 `server-integration` 证据层）。
3. 第 22 个工作流完整浏览器端到端贯通。
4. IndexedDB 万级/五万级领取性能专项优化。
5. 大规模午休窗口并发压测（100+ 终端）。

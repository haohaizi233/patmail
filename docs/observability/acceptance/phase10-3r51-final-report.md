# PatMail Phase 10.3-R5.1 生产准入专项补丁验收报告

- **基线提交**：`d7983cb0e0a74fab7e45181bbfbc6efdbacc03b9`（Phase 10.3-R5，5/5 CI 全绿）
- **验证环境**：Windows PowerShell 5.1 / Node `v26.13.0` / pnpm `12.16.1` / Python `3.13.17` / PostgreSQL `18.6`（本地隔离临时库）

## 一、B01 / B02 / B03 修复前 RED 与修复后 GREEN 证据

| 编号 | 缺陷 | 修复前 RED 输出 | 修复后 GREEN |
| --- | --- | --- | --- |
| **B01-1 (P0)** | `legacy_unknown` 年费事件直接计入 `verified` | `AssertionError: assert 'ev-b01-ann-1' in []` | **PASSED**（可靠暂存，不进入正式 `verified`） |
| **B01-2 (P0)** | `legacy_unknown` 未知工作流被永久拒绝 | `WORKFLOW_UNKNOWN, permanent: True` | **PASSED**（`rejectedEvents == []`，进入暂存） |
| **B02 (P0)** | 重放旧 `Idempotency-Key` 导致内存 `runtimeRevision` 倒退 | `databaseRevision=3` 但 `runtimeRevision=2` | **PASSED**（不重发旧快照，返回 `operation` 与 `active`） |
| **B03 (P1)** | `server-integration` 可冒充 `browser-e2e` 场景契约 | `AssertionError: expected true to be false` | **PASSED**（声明式契约强制校验 `layer`/`metricId`/`backend`/`runId`/`assertionCount`） |

## 二、核心修改摘要

1. **B01**：新增 [catalog_identity.py](../../../patmail-telemetry-server/app/domain/catalog_identity.py)（`CatalogIdentityResolver` 七态分类）与迁移 [009_phase10_3r51_catalog_identity.sql](../../../patmail-telemetry-server/migrations/009_phase10_3r51_catalog_identity.sql)；在 `measurement_catalog.py`、`main.py`、`telemetry_repo.py` 强制隔离 `legacy_unknown`、`capture_unavailable`、`invalid_reference`，普通 `reclassify` 禁止自动提升未知历史事件。
2. **B02**：在 `measurement_catalog.py` 的 `publish_snapshot()` 增加 Revision 严格单调性保护与同 Revision 摘要冲突检测（`CATALOG_REVISION_REGRESSION` / `CATALOG_SNAPSHOT_CONFLICT`）；在 `catalog_service.py` 禁止幂等重放重新发布旧快照，增加 `action` 冲突检查（`idempotency_key_action_mismatch`），区分返回 `operation` 与 `active`。
3. **B03**：新增 [observability-scenario-contracts.json](../../../patmail-extension/scripts/ci/observability-scenario-contracts.json)，在 `merge-observability-evidence.mjs` 支持 `--scenario-contracts`，新增负向测试 [phase10-3r51-evidence-contract-gate.test.ts](../../../patmail-extension/tests/unit/telemetry/phase10-3r51-evidence-contract-gate.test.ts)（G01–G20 核心矩阵 8/8 通过）。
4. **B06**：新增 [phase10-3r51-synthetic-onboarding-e2e.test.ts](../../../patmail-extension/tests/unit/telemetry/phase10-3r51-synthetic-onboarding-e2e.test.ts)，验证在隔离 `WorkflowRegistry` 注册第 22 个工作流（2 个指标）后完整穿透 `executeWorkflowAction -> Bus -> Observer -> SDK -> IDB -> Scheduler`，且生产目录无污染。
5. **B07**：更新 `.github/workflows/observability-ci.yml` 的 `telemetry-server-postgres` Job，纳入 R4/R5/R5.1 全部关键事务、幂等、单调性与数据守恒测试。
6. **B08 / B09**：
   - IndexedDB 10k 基准实测（R5 优化后）：`writeMs=15457 listMs=6 claimMs=4607`（较 `20708ms` 降低 25%）。
   - PostgreSQL 18.6 实测：`100 终端 × 20 事件 = 2000 事件` 全部接收无丢失（`totalMs=9611.0ms`, `p50=932.6ms`, `p95=1090.2ms`, `p99=1127.4ms`）。
   - 数据守恒测试 [test_phase10_3r51_data_conservation.py](../../../patmail-telemetry-server/tests/test_phase10_3r51_data_conservation.py)：100 个唯一 `operationId`（70 verified / 10 failed / 8 skipped / 7 pending / 5 unknown）重放幂等、叠加 `legacy_unknown` 与普通 `reclassify` 后统计完全守恒且对账一致。

## 三、诚实范围说明（B04 / B05）

- `E2E-QIHU360-PROPOSAL-UI` 与 `E2E-ANNUITY-UI` 为真实 Chromium `browser-e2e`。
- `E2E-QIHU360-TRANSFER-UI`（真实合成 PDF 1.4 + `pdfjs-dist` + PostgreSQL）与 `E2E-HAGUE-DRAFT-5-3-2-UI`（5/3/2 幂等与对账）在声明式契约中如实标注为 `server-integration`，未以 `server-integration` 冒充 `browser-e2e`。

## 四、AC951–AC990 核心状态汇总

- **AC951–AC960（B01 身份隔离与对账）**：PASS（SQLite & PostgreSQL 18.6 验证）。
- **AC961–AC970（B02 幂等重放、单调性与多实例）**：PASS（含并发乱序延迟发布与双实例 PostgreSQL 18.6 验证）。
- **AC971–AC974（B03 声明式场景契约与负向门禁）**：PASS（G01–G20 核心用例通过）。
- **AC975–AC976（B04/B05 真实浏览器 360 转文 & 海牙 5/3/2）**：PARTIAL（服务端+PDF/映射器全链路 PASS，声明式契约诚实标记为 `server-integration`；待独立外部 HTTP 夹具接入真实页面 UI 后升级为 `browser-e2e`）。
- **AC977–AC981（B06 第 22 个工作流注册到上传）**：PASS（零公共特判，生产构建零污染）。
- **AC982–AC983（B07 PostgreSQL CI 扩充）**：PASS。
- **AC984–AC985（B08 IndexedDB 10k 性能）**：PASS（10k 优化至 `writeMs=15457ms`, `claimMs=4607ms`）。
- **AC986–AC988（B09 PostgreSQL 100 终端并发与数据守恒）**：PASS（100×20=2000 零丢失）。
- **AC989–AC990（构建与远端 CI）**：待推送后确认 5/5 GitHub Actions 绿色。

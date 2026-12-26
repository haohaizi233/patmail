# PatMail Phase 10.3-R5 验收报告

- **基线 SHA**：`f2ddc9a38e295e5b3689d4c1b388bb59b29c32dc`（Phase 10.3-R4）
- **环境**：Windows / Node `v26.13.0` / pnpm `12.16.1` / Python `3.13.17` / PostgreSQL `18.6`

## 一、修复前缺陷复现证据（Stage 0）

| 缺陷 | 复现测试 | 修复前实际失败输出 | 修复后状态 |
| --- | --- | --- | --- |
| **R901 (P0)** 同版本/混合版本无 `catalogRef` 历史事件被错误打上当前目录 B | `phase10-3r5-catalog-binding.test.ts` | `expected 'bbbb...bbbb' to be undefined` | **已修复**（`legacy_unknown` 不回填；`capture_unavailable` 保持 `pending` 并防饥饿） |
| **R902 (P0)** 跨版本迟到下载回执丢失原始目录 A 并被改写为目录 B | `phase10-3r5-download-receipt-binding.test.ts` | `expected '10.3r5-catalog-b' to be '10.3r5-catalog-a'` | **已修复**（`background/index.ts` 与 `DownloadReceiptCoordinator` 全链路透传 `catalogBinding`） |
| **R903 (P1)** 服务端目录激活写库失败后内存已切换新摘要 | `test_phase10_3r5_catalog_transactions.py` | `Memory mutated despite DB failure! before=b08edec0891b after=ec6c0a5106b7` | **已修复**（`MeasurementCatalogService` 单事务 + 提交后原子发布 + CAS + 幂等 + 持久化回滚） |

## 二、解耦审计结果（R907）

对 `patmail-extension/src/telemetry/**/*.ts`、`patmail-telemetry-server/app/**/*.py`、`patmail-observability-web/src/**/*`、`patmail-extension/scripts/ci/*.mjs` 执行硬编码工作流 ID 扫描：

- **结果**：仅命中 `measurement_catalog.py:523` 的**注释** 1 处；公共采集、存储、上传、接收、投影、看板及 CI 合并逻辑中硬编码特殊分支为 **0**。

## 三、场景诚实分层说明（R904 / R905）

- `observability-annuity-360-ui.e2e.mjs`：真实 Chromium UI + FastAPI + PostgreSQL，拆分为独立 `E2E-ANNUITY-UI` 与 `E2E-QIHU360-PROPOSAL-UI`（`layer: 'browser-e2e'`）。
- `observability-qihu360-transfer-ui.e2e.mjs`：真实合成 PDF 1.4 二进制生成 + 真实 `pdfjs-dist` 解析 + FastAPI + PostgreSQL 18.6 校验（`verified=2, skipped=1, failed=1`, `proposal_submitted` 未受污染），诚实标记为 `layer: 'server-integration'` 并写入 `r5-scenario-report.json`。
- `observability-hague-532-ui.e2e.mjs`：海牙 5/3/2（`verified=5, skipped=3, failed=2`）与重放幂等性 + `/api/v1/reconciliation` 校验，诚实标记为 `layer: 'server-integration'` 并写入 `r5-scenario-report.json`。

## 四、AC901–AC950 关键验收映射

- **R901（目录绑定不可变与防饥饿）**：`contracts/events.ts`、`indexed-db.ts`、`sdk.ts`、`scheduler.ts`、`runtime-singleton.ts`、`phase10-3r5-catalog-binding.test.ts` — 通过。
- **R902（异步下载回执目录继承）**：`download-receipt.ts`、`background/index.ts`、`phase10-3r5-download-receipt-binding.test.ts` — 通过。
- **R903（服务端目录事务化热加载）**：`008_phase10_3r5_catalog_transactions.sql`、`database.py`、`measurement_catalog.py`、`catalog_service.py`、`main.py`、`test_phase10_3r5_catalog_transactions.py` — 通过（SQLite & PostgreSQL 18.6）。
- **R904 / R905（360 转文与海牙 5/3/2）**：`support/synthetic-pdf.mjs`、`observability-qihu360-transfer-ui.e2e.mjs`、`observability-hague-532-ui.e2e.mjs` — PostgreSQL 18.6 通过。
- **R906（第 22 个合成工作流零改造接入）**：`test_phase10_3r5_synthetic_onboarding.py` — 通过，生产目录无污染。
- **R908（完整性诊断与告警横幅）**：`runtime-singleton.ts`（`knownCatalogCount`、`legacyUnknownCount`、`captureUnavailableCount`、`invalidCatalogReferenceCount`）、`catalog_service.py`（`databaseRevision` / `runtimeRevision` / `snapshotConsistent` / `recoveryPending`）、`DataFreshnessPanel.vue`（目录一致性告警横幅）。
- **R909（证据合并门禁与 N01–N16）**：`merge-observability-evidence.mjs`、`phase10-3r5-evidence-gate-negative.test.ts`、`.github/workflows/observability-ci.yml`。
- **R910（离线积压与午休并发基准）**：`phase10-3-idb-backlog-bench.test.ts`（10k 事件 `writeMs=20708 listMs=4 claimMs=5651`）与 `test_phase10_3r5_lunch_window_load.py`（10 终端 50 事件 `148.9ms`；50 终端 250 事件 `678.3ms`，零丢失零拒绝）。

## 五、相关架构与开发文档

- [catalog-identity-lifecycle.md](../architecture/catalog-identity-lifecycle.md)
- [catalog-activation-consistency.md](../architecture/catalog-activation-consistency.md)
- [new-workflow-observability-guide.md](../development/new-workflow-observability-guide.md)

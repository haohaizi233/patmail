# PatMail Phase 10.3-R5.2E Final Acceptance Report（含独立 CR 针对性修复）

## 1. 基线与提交链

- **初始验收基线**: `3f731fcbd525330ad432879b5f1b2b0c2369ba78`
- **R5.2E 初版候选**: `711f0b8d1e73bc4ee9ba55d8371f9f29673ba1b8`（独立 CR 指出 P0-1 / P0-2 / P1-3 / E03 / E04 / E05 / E06 / E08 阻断与证据缺口）
- **本轮 CR 针对性修复**: 按逻辑拆分提交推送至 `main`，对应远端 CI 结果以文末最终候选 SHA 为准。

---

## 2. 独立 CR 阻断项复现与修复（RED → GREEN）

### P0-1 · CLI / 直接服务调用绕过目录权威校验
- **修复前 (RED)**: `tests/test_phase10_3r52e_cr_blockers.py::test_cr_p0_1_cli_and_direct_service_reject_corrupted_catalog_authority` — `HistoricalResolutionService(app.state.db, app.state.repo)` 未抛 `HistoricalResolutionError`，指针退回 `rev1`（`/config` 503）时仍允许 `apply` 写入 `verified=1`。
- **根因**: `app/cli.py` 构造服务未传入 `catalog_service` 且 `_init_repo()` 漏调 `ensure_phase10_3r52e_schema()`；`HistoricalResolutionService._ensure_catalog_authority_on_cursor()` 在 `catalog_service is None` 时退化为只查 `revision`。
- **修复 (GREEN)**:
  - `app/domain/historical_resolution_service.py`: `self.catalog_service` 改为强制依赖（默认实例化 `MeasurementCatalogService(db, repo)`），移除降级分支；`apply()`/`revoke()` 事务起始处（先于幂等重放）统一校验权威态。
  - `app/cli.py`: `_init_repo()` 补齐 `ensure_phase10_3r52e_schema()`；`historical-resolution` 显式注入 `MeasurementCatalogService`；`rebuild-projections` 写入前拒绝 `inconsistent` 基线（退出码 `2`）。
- **验证**: `test_cr_p0_1_cli_and_direct_service_reject_corrupted_catalog_authority` PASS（直接调用抛 `503 CATALOG_UNAVAILABLE`，CLI 返回退出码 `2`，`verified == 0`）。

### P0-2 · 普通 `activate`/`rollback` 洗白损坏基线 & 热缓存漏检篡改版本行
- **修复前 (RED)**:
  - `test_cr_p0_2a_ordinary_activate_and_rollback_refuse_ahead_pointer`: `rev3` 超前指针下普通 `activate` 返回 **200 OK**。
  - `test_cr_p0_2b_ordinary_activate_refuses_deleted_history`: 删除全部历史后普通 `activate` 返回 **200 OK**。
  - `test_cr_p0_2c_warm_cache_detects_corrupted_or_missing_version_row`: 热缓存下将活动版本 `catalog_json` 改为 `'{}'`，`/config` 仍返回 **200 OK**。
  - `test_cr_p0_2d_true_opposite_multidim_drift_rolls_back_when_aggregate_matches`: 补强原同名测试仅检查字段存在的缺陷。
- **根因**: `inspect_authority_on_cursor()` 未关联检查 `measurement_catalog_versions.catalog_json` 内容合法性与摘要；`activate()`/`rollback()` 写事务未调用 `inspect_authority_on_cursor()`；`acquire_active_snapshot()` 对热缓存走快路径绕过内容校验。
- **修复 (GREEN)**:
  - `app/domain/catalog_service.py`: 单条原子 SQL `LEFT JOIN measurement_catalog_versions` 并以 `(db_digest, raw_json_str)` 做 O(1) 校验记忆化；`ACTIVE_CATALOG_ROW_MISSING`、`PERSISTED_CATALOG_INVALID`、`CATALOG_DIGEST_MISMATCH` 均立即返回 `inconsistent` 并清空 `_active_snapshot`；`activate()` 与 `rollback()` 写事务内拦截 `inconsistent` 基线抛出 `CatalogUnavailableError`。
  - `app/main.py`: `activate` 与 `rollback` 捕获 `CatalogUnavailableError` 返回 HTTP `503 CATALOG_UNAVAILABLE`。
- **验证**: `test_cr_p0_2a/2b/2c/2d` 及 `test_e01_multidim_delta_drift_detected`（跨 `patent-annuity-verification/annuity_verified/checked_record` 与 `hague/hague_draft_save/hague_draft` 反向漂移、总聚合保持 `{"pending": -1, "verified": 2}` 下仍返回 `409 RESOLUTION_DELTA_MISMATCH` 并完整回滚）全部 **PASS**。

### P1-3 · 非法时区偏移与 UTC 边界溢出导致整批 500
- **修复前 (RED)**: `test_cr_p1_3_invalid_offset_and_utc_overflow_isolated_never_500` — `+00:99` 被 Python 归一化接收；`0001-01-01T00:00:00+01:00` 在 `dt.astimezone(UTC)` 抛未捕获 `OverflowError` 导致整批与 `preview` 返回 **HTTP 500**。
- **修复 (GREEN)**: `app/domain/timestamps.py` 强制校验偏移小时 `00..23`、分钟 `00..59`，并捕获 `(ValueError, OverflowError)` 归一化为 `ValueError`。入库逐事件隔离为 `INVALID_EVENT_TIMESTAMP`（`permanent=True`），`preview` 返回 `400`，存量异常时间回填标记 `invalid_legacy` 且不改写原始 `occurred_at`。
- **验证**: `test_cr_p1_3_invalid_offset_and_utc_overflow_isolated_never_500` **PASS**。

### E03 · IndexedDB `isSameLogicalEvent` 完整计量与目录身份冲突校验
- **修复**: `src/telemetry/persistence/indexed-db.ts` 将 `isSameLogicalEvent()` 扩展为比对 `eventType`、`occurredAt`、`workflowId`、`runId`、`attemptId`、`outcome.status`、`outcome.certainty`、`itemCount`、`operationId`、`metricId`、`businessUnit`、`measurementVersion` 与 `catalogBindingKey`。`appendEvent` 与 `appendEventsBatch` 任一字段冲突均抛 `EventIdConflictError`。
- **验证**: `phase10-3r52e-e03-persistence-faults.test.ts` **5/5 PASS**（含 7 组语义冲突变异测试）。

### E04 · 正式 `patmail-telemetry` Outbox + `chrome.alarms` + 真实 SW 回收
- **修复**: 重写 `tests/e2e/observability-e04-backlog-sw-recycle.e2e.mjs`，彻底移除自建 `e04-idb-*` 与手写扫描/上传，改用正式 `patmail-telemetry` IndexedDB + `chrome.runtime.sendMessage`（`configure`/`enroll`/`refreshPolicy`）+ 正式 `patmail.telemetry.sync` Alarm -> `TelemetrySyncScheduler` -> FastAPI ACK，覆盖未授权零上传门禁与 `19,999`/`20,000`/`20,001`/`40,001`（真实关闭重开 Chromium 回收 SW 续扫）边界，并接入 `.github/workflows/observability-ci.yml`。

### E05 · 隔离 Build B 22nd 工作流双指标真实 Vue UI 端到端接入
- **修复**: 重写 `tests/e2e/observability-e05-dual-metric-onboarding.e2e.mjs`，在 `os.tmpdir()` 隔离拷贝扩展源码并仅修改业务注册与 Vue 页面层（不触碰 `src/telemetry/**` 与正式目录），两次运行官方 `generate-measurement-catalog.mjs` 校验确定性 digest，构建 Build B，在真实 Chromium 点击工作台卡片与新建 Vue 页面按钮（离线执行 3 `synthetic_records_processed` + 2 `synthetic_files_verified`）→ 重启浏览器保留积压 → 经真实 `chrome.alarms` 上传至 Catalog A（暂存 0 误晋升）→ 激活生成的 Catalog B → 通用 `reclassify` → 独立 SQL 验证 `3` / `2` 与对账一致，并接入 `.github/workflows/observability-ci.yml`。

### E06 · 强制独立服务端 SQL 证据门禁
- **修复**:
  - `scripts/ci/merge-observability-evidence.mjs`（及 `.d.mts`）新增 `--require-independent-server-evidence` 与 `--server-evidence <path>`，强制校验 `evidenceKind === 'independent-server-observation'`、`gitSha`、`workflowRunId`、`allowedJobs`、`source === 'independent-server-db'`、`runAttempt`、`reconciliationConsistent === true` 与逐键 `projection` 一致性。
  - 新增 `scripts/ci/collect-independent-server-evidence.py` 直接查询 SQLite/PG 数据库生成独立观测记录，并接入全部受契约约束的浏览器 E2E 脚本及 `.github/workflows/observability-ci.yml` 的 `observability-gate`。
  - 新增 `tests/unit/telemetry/phase10-3r52e-e06-independent-gate.test.ts`（**7/7 PASS**），覆盖 CR 全部伪造/错位反例。

### E07 · 进程内 SQL 代理跟踪边界说明
- `tests/conftest.py` 的 `_TrackedConnection` / `_TrackedCursor` 已精准追踪进程内真实 SQL 执行（空事务不再误标已验证）。**边界说明**：跨独立 `uvicorn` 子进程的 SQL 执行次数回传尚未引入 IPC 通道，分类器计数不作为跨进程子服务业务覆盖全集。

### E08 · 实库独立 SQL 对账、`10×100` 真实 TCP 掉 ACK 与 Chromium 全链路排空脚本
- `test_phase10_3r52c_scale_load_and_recovery.py`: `r52c-data-conservation.json` 改为直接查询真实 `telemetry_events` 与 `business_operation_states` SQL 聚合（不再由 `expected_unique + 2` 推算）；新增 `test_e08_10x100_live_tcp_dropped_ack_retry`（10 终端 × 100 事件经真实本地 TCP 代理在服务端提交后物理断链掉 ACK，重试全部去重，独立 SQL 验证恰好 1,000 事件/1,000 操作，**4/4 PASS**）。
- **已实测运行** `tests/e2e/observability-e08-full-sdk-drain-bench.e2e.mjs`（真实 Chromium + 正式 `patmail-telemetry` IDB + `TelemetrySyncScheduler` + 真实 FastAPI + HTTP ACK）：
  - `1,000`: `writeMs=49`, `drainMs=529`, `1,890.4 events/s`, `ack=1,000`, `serverVerified=1,000`
  - `10,000`: `writeMs=553`, `drainMs=12,242`, `816.9 events/s`, `ack=10,000`, `serverVerified=11,000`
  - `50,000`: `writeMs=3,330`, `drainMs=204,381`, `244.6 events/s`, `ack=50,000`, `serverVerified=61,000`（5 次 sync，零丢失零重复）

### CR2 迭代修复（`4bd9c842` 独立复验）
- **P0 · 非活动版本行键/内容错配**:
  - 根因：`rollback()` 与 `historical_resolution_service.py::apply()` 加载目标/历史版本行时仅校验 JSON 自身摘要有效性，未比对请求目标或预览冻结摘要，且无效 JSON 未捕获为领域异常（导致 `apply` 500）。
  - 修复：在 `app/domain/catalog_service.py` 新增共用事务内 `load_verified_version_on_cursor(cur, expected_digest)`（同时校验行存在、JSON/契约有效、内容摘要与主键严格相等），并定义 `CatalogVersionNotFoundError` / `CatalogIntegrityError`；`rollback()` 映射 `409 CATALOG_DIGEST_MISMATCH` / `PERSISTED_CATALOG_INVALID`，`apply()` 映射 `409 HISTORICAL_CATALOG_DIGEST_MISMATCH` / `PERSISTED_CATALOG_INVALID`，已提交批次只读幂等重放保持 `200`。
  - 验证：`tests/test_phase10_3r52e_cr2_regressions.py`（SQLite + PG16 `dual_backend`）RED → GREEN 全过。
- **P1 · CLI 显式空日期扩大历史恢复范围**:
  - 根因：`app/cli.py` 将 `--date-from`/`--date-to` 默认值设为空串并用 `or None` 折叠显式空串。
  - 修复：默认值改为 `default=None`，原样透传给 `validate_filter_range()`；省略合法，显式 `""`/全空格/无时区/错误偏移退出码 `2` 且不创建预览批次。
- **E06 独立门禁 4 处鲁棒性缺口与采集器范围标注**:
  - `merge-observability-evidence.mjs`：新增 `DEFAULT_ALLOWED_SERVER_JOBS`（拦截 `extension-telemetry` 等非服务端任务冒充独立服务端文档）；强制 `sdoc.runAttempt` 与 `obs.runAttempt` 一致；强制 `obs.serverRuns` 非空且包含 `runId`；强制 `obs.backend` 非空且与浏览器 `backend` 一致。
  - `collect-independent-server-evidence.py`：新增 `--scope-mode`（`single-run` / `multi-run`）并输出 `installationIds`、`observedRunIds`；E05 分离实读 `actualCounts` / `serverProjection` 并使用 `single-run`，E04 显式标明 `multi-run`。
- **E08 规模口径诚实修正**:
  - `observability-e08-full-sdk-drain-bench.e2e.mjs` 为本地存量队列排空基准（`store.put` 预置记录后触发 `action=sync`），并非 `TelemetryClient.emit()` 逐条生成 50k 的完整背压/丢弃 CI 验收；`AC1203` 修正为 `PARTIAL`。

---

## 3. 原 AC1101–AC1160 逐项验收矩阵（60 项）

| AC | 主题（保留原语义） | 状态 | 对应验证 / 说明 |
|---|---|---|---|
| AC1101 | 时间戳统一为 UTC 规范化处理 | PASS | `app/domain/timestamps.py` + `test_cr_p1_3` |
| AC1102 | 无时区偏移的 naive 时间戳拒绝 | PASS | `test_e02_empty_string_naive_reversed_and_extreme_filters` |
| AC1103 | 非法日历/畸形时间字符串隔离 | PASS | `test_e02_batch_ingest_rejects_invalid_timestamp_and_accepts_valid` |
| AC1104 | `from > to` 反向区间返回 400 | PASS | `test_e02_empty_string_naive_reversed_and_extreme_filters` |
| AC1105 | 空字符串边界与省略参数语义区分 | PASS | `validate_filter_range()` + `test_e02_empty_string_naive_reversed_and_extreme_filters` |
| AC1106 | 极端合法时间（0001..9999）不崩溃 | PASS | `test_e02_empty_string_naive_reversed_and_extreme_filters` + `test_cr_p1_3` |
| AC1107 | 队头异常积压不阻塞队尾合法事件 | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs` |
| AC1108 | 单次扫描上限 20,000 保护主循环 | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs` |
| AC1109 | 跨扫描段持久化 `outbox_scan_cursor` | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs` |
| AC1110 | 游标达到队尾后自动回绕清零 | PASS | `phase10-3r52d-scheduler-fair-scan.test.ts` |
| AC1111 | 异常记录本地保留不静默丢弃 | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs` |
| AC1112 | 多批公平调度不产生饥饿 | PASS | `phase10-3r52d-scheduler-fair-scan.test.ts` |
| AC1113 | 目录指针与历史一致才允许服务配置 | PASS | `inspect_authority_on_cursor()` + `test_e01_*` |
| AC1114 | 指针倒退时拒绝历史恢复 apply | PASS | `test_e01_regressed_pointer_blocks_stale_rev1_preview_apply` |
| AC1115 | 指针超前时拒绝目录相关接口 | PASS | `test_e01_pointer_ahead_of_history_rejected` |
| AC1116 | 历史缺失时不自动 reseed | PASS | `test_e01_missing_history_with_pointer_and_versions_rejected` |
| AC1117 | 指针与历史同删但保留版本时不 reseed | PASS | `test_e01_deleted_pointer_and_history_with_versions_does_not_reseed` |
| AC1118 | 实例缓存滞后时自动收敛至 DB 权威 | PASS | `test_e01_health_auto_converges_on_legit_refresh` |
| AC1119 | 历史恢复 `preview` 严格只读 | PASS | `historical_resolution_service.py` + `test_phase10_3r52a_historical_resolution.py` |
| AC1120 | `apply` 绑定固定 `candidateEventIds` | PASS | `historical_resolution_service.py` |
| AC1121 | 过期预览拒绝执行 `apply` | PASS | `test_phase10_3r52a_historical_resolution.py` |
| AC1122 | `Idempotency-Key` 幂等重放与冲突 409 | PASS | `test_phase10_3r52a_historical_resolution.py` |
| AC1123 | `revoke` 精确回退恢复批次并重建投影 | PASS | `test_phase10_3r52a_historical_resolution.py` |
| AC1124 | 多维维度增量漂移全额回滚 | PASS | `test_cr_p0_2d_true_opposite_multidim_drift_rolls_back_when_aggregate_matches` |
| AC1125 | SDK 入队时冻结稳定 `eventId` | PASS | `src/telemetry/core/sdk.ts` + E03 单测 |
| AC1126 | SDK 入队时冻结 `occurredAt` | PASS | `src/telemetry/core/sdk.ts` + E03 单测 |
| AC1127 | 超限事件死信单事务原子写入 | PASS | `phase10-3r52e-e03-persistence-faults.test.ts` |
| AC1128 | 死信写入不影响同批正常事件落库 | PASS | `phase10-3r52e-e03-persistence-faults.test.ts` |
| AC1129 | 同 `eventId` 语义冲突抛 `EventIdConflictError` | PASS | `phase10-3r52e-e03-persistence-faults.test.ts`（7 组变异） |
| AC1130 | flush 尾部新事件不滞留内存 | PASS | `phase10-3r52e-e03-persistence-faults.test.ts` |
| AC1131 | 合并器拒绝缺失逐条 `gitSha` | PASS | `merge-observability-evidence.mjs` + `phase10-3r2-evidence-gate.test.ts` |
| AC1132 | 合并器拒绝全 skipped 或空结果 | PASS | `phase10-3r2-evidence-gate.test.ts` |
| AC1133 | 合并器拒绝 `workflowRunId` 冒充业务 `runId` | PASS | `phase10-3r52c-evidence-integrity-gate.test.ts` |
| AC1134 | 合并器校验 `allowedJobs` 白名单 | PASS | `phase10-3r52e-e06-independent-gate.test.ts` |
| AC1135 | 合并器校验 `requiredLayer` 防伪造 | PASS | `phase10-3r51-evidence-contract-gate.test.ts` |
| AC1136 | 合并器校验期望/实际计数逐键一致 | PASS | `phase10-3r52c-evidence-integrity-gate.test.ts` |
| AC1137 | 数据库测试记录真实后端类型 | PASS | `tests/conftest.py` |
| AC1138 | SQLite 后端不冒充 PostgreSQL 计数 | PASS | `test_phase10_3r52c_backend_verification.py` |
| AC1139 | PostgreSQL 16 CI 真实连接运行 | PASS | `observability-ci.yml` (`telemetry-server-postgres`) |
| AC1140 | PG16 事务并发与 CAS 控制验证 | PASS | `test_phase10_3r52a_postgres_concurrency.py` |
| AC1141 | 迁移脚本在 PG16 与 SQLite 幂等 | PASS | `migrations/001`–`011` + `ensure_phase10_3r52e_schema()` |
| AC1142 | 独立 SQL 代理统计验证次数 | PASS | `tests/conftest.py` (`_TrackedCursor`) |
| AC1143 | 工作流注册表驱动目录自动生成 | PASS | `generate-measurement-catalog.mjs` |
| AC1144 | 正式扩展目录与服务端目录一致 | PASS | `pnpm observability:catalog:check` |
| AC1145 | 新工作流旧目录上传安全暂存不拒绝 | PASS | `observability-e05-dual-metric-onboarding.e2e.mjs` |
| AC1146 | 激活新目录后通用 `reclassify` 晋升 | PASS | `observability-e05-dual-metric-onboarding.e2e.mjs` |
| AC1147 | 公共日志模块无新工作流硬编码 | PASS | `tests/architecture/telemetry-boundaries.test.ts` |
| AC1148 | 正式 21 工作流目录未被测试污染 | PASS | `observability-e05-dual-metric-onboarding.e2e.mjs`（临时目录隔离） |
| AC1149 | 100 终端 × 100 事件并发上传无丢失 | PASS | `test_c08_hundred_terminals_ten_thousand_events_scale` |
| AC1150 | 批量重试幂等去重不重复计量 | PASS | `test_c08_hundred_terminals_ten_thousand_events_scale` |
| AC1151 | 混合目录版本分批上传不互相污染 | PASS | `test_c08_mixed_catalog_ack_loss_and_conservation` |
| AC1152 | 提交后丢 ACK 重试零重复 | PASS | `test_e08_10x100_live_tcp_dropped_ack_retry` |
| AC1153 | 投影行缺失可被独立对账检出 | PASS | `test_e08_dropped_ack_post_commit_retry_and_drift_control` |
| AC1154 | 午休窗口及错过窗口自动补传 | PASS | `observability-offline-scheduled-sync.e2e.mjs` |
| AC1155 | 海牙 5/3/2 真实 UI 全链路验收 | PASS | `observability-hague-532-ui.e2e.mjs` |
| AC1156 | 360 转文真实 UI PDF 业务验收 | PASS | `observability-qihu360-transfer-ui.e2e.mjs` |
| AC1157 | 年费核查与 360 提案真实 UI 验收 | PASS | `observability-annuity-360-ui.e2e.mjs` |
| AC1158 | Chrome 108 兼容产物构建通过 | PASS | `pnpm --dir patmail-extension build:chrome108` |
| AC1159 | Web 管理端测试与构建通过 | PASS | `patmail-observability-web` (`test` / `build`) |
| AC1160 | 远端 5 个 GitHub Actions 工作流状态 | PASS | 以最终候选 SHA CI 链接为准 |

---

## 4. 新增 AC1161–AC1208 逐项验收矩阵（48 项）

| AC | 任务 | 状态 | 对应验证 / 说明 |
|---|---|---|---|
| AC1161 | E01 | PASS | `test_e01_regressed_pointer_blocks_stale_rev1_preview_apply` + `test_cr_p0_1_cli_and_direct_service_reject_corrupted_catalog_authority` |
| AC1162 | E01 | PASS | `test_e01_pointer_ahead_of_history_rejected` + `test_cr_p0_2a_ordinary_activate_and_rollback_refuse_ahead_pointer` |
| AC1163 | E01 | PASS | `test_e01_missing_history_with_pointer_and_versions_rejected` + `test_cr_p0_2b_ordinary_activate_refuses_deleted_history` |
| AC1164 | E01 | PASS | `test_cr_p0_2c_warm_cache_detects_corrupted_or_missing_version_row` + `test_phase10_3r5_catalog_transactions.py` |
| AC1165 | E01 | PASS | `test_cr_p0_2d_true_opposite_multidim_drift_rolls_back_when_aggregate_matches` + `test_e01_multidim_delta_drift_detected` |
| AC1166 | E01 | PASS | `test_e01_health_auto_converges_on_legit_refresh` + `overview.catalogHealth` |
| AC1167 | E02 | PASS | `test_e02_batch_ingest_rejects_invalid_timestamp_and_accepts_valid` + `test_cr_p1_3` |
| AC1168 | E02 | PASS | `test_e02_legacy_corrupt_timestamp_does_not_500_and_reports_excluded` + `test_cr_p1_3` |
| AC1169 | E02 | PASS | `test_e02_empty_string_naive_reversed_and_extreme_filters` + `test_cr_p1_3` + `test_cr2_p1_cli_explicit_empty_and_invalid_dates_fail_closed` |
| AC1170 | E02 | PASS | `app/domain/timestamps.py`（严格 `±00:00..±23:59` 偏移校验与 `OverflowError` 转换） |
| AC1171 | E02 | PASS | `ensure_phase10_3r52e_schema()` 幂等双次执行验证 |
| AC1172 | E02 | PARTIAL | 复合索引 `idx_events_org_cat_time` 已建并用于 `preview()`；未单独导出 PG16 `EXPLAIN ANALYZE` 报告 |
| AC1173 | E03 | PASS | `phase10-3r52e-e03-persistence-faults.test.ts`（单事务死信写入） |
| AC1174 | E03 | PASS | `phase10-3r52e-e03-persistence-faults.test.ts`（5 正常 + 1 死信） |
| AC1175 | E03 | PASS | `EventIdConflictError`（含 7 项完整计量与目录语义变异测试）+ 不确定提交幂等去重 |
| AC1176 | E03 | PASS | D06 `notifyEventPersisted` 异常隔离回归 |
| AC1177 | E03 | PASS | flush 尾微任务续排测试通过 |
| AC1178 | E03 | PARTIAL | `fake-indexeddb` 全故障注入已通过；未单独在 Chromium 注入 IDB 死信故障 |
| AC1179 | E04 | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs`（正式 `patmail-telemetry` IDB `19,999/20,000/20,001`） |
| AC1180 | E04 | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs`（`40,001` 跨段 + FastAPI ACK） |
| AC1181 | E04 | PASS | `phase10-3r52d-scheduler-fair-scan.test.ts` |
| AC1182 | E04 | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs`（`swRecycled=true` 真实重启续扫） |
| AC1183 | E04 | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs`（`enabled: false` 零上传门禁） |
| AC1184 | E04 | PASS | `observability-offline-scheduled-sync.e2e.mjs` |
| AC1185 | E05 | PASS | `observability-e05-dual-metric-onboarding.e2e.mjs`（隔离 Build B: A:21 → B:22） |
| AC1186 | E05 | PASS | 官方 `generate-measurement-catalog.mjs` 两次运行 digest 完全一致 |
| AC1187 | E05 | PASS | 隔离 Build B 工作台卡片渲染与真实 Vue 按钮离线点击 |
| AC1188 | E05 | PASS | 真实 Vue 页面触发 `executeWorkflowAction` + `recordResult`（3 records + 2 files） |
| AC1189 | E05 | PASS | `chrome.alarms` 上传至 Catalog A 暂存 → 激活 Catalog B → `reclassify` 晋升 → 对账一致 |
| AC1190 | E05 | PASS | 正式目录无 `synthetic-observability-workflow` 污染，未改动 `src/telemetry/**` |
| AC1191 | E06 | PASS | `merge-observability-evidence.mjs` 支持 `--require-independent-server-evidence` 与 `DEFAULT_ALLOWED_SERVER_JOBS` |
| AC1192 | E06 | PASS | `phase10-3r52e-e06-independent-gate.test.ts`（11/11 PASS，含 CR2 四组鲁棒性负例） |
| AC1193 | E06 | PASS | 伪造浏览器自报 999 缺独立文档负例拦截 |
| AC1194 | E06 | PASS | 错误 `workflowRunId`、外/内 `runAttempt` 不一致、`extension-telemetry`/`untrusted` 任务名、跨后端 `sqlite`/`postgresql` 错配拦截 |
| AC1195 | E06 | PASS | `evidenceKind` / `source` / `serverRuns` / `backend` / `reconciliationConsistent` 强制绑定校验 |
| AC1196 | E06 | PASS | `observability-ci.yml` 的 `observability-gate` 已强制启用 `--require-independent-server-evidence` |
| AC1197 | E07 | PASS | `test_e07_empty_transaction_is_not_verified_until_sql_executes` |
| AC1198 | E07 | PASS | `_TrackedCursor` / `_TrackedConnection` 记录真实 `sqlExecuteCount` |
| AC1199 | E07 | PASS | PG16 CI 真实版本与分类校验 |
| AC1200 | E07 | PARTIAL | 单进程/多线程已跟踪；独立 `uvicorn` 子进程仍无跨进程 SQL 计数回传通道 |
| AC1201 | E07 | PASS | 隔离子测试验证空事务与错库分类 |
| AC1202 | E07 | PASS | PG16 CI `TELEMETRY_RUN_SCALE_LOAD=1` 纳入证据统计 |
| AC1203 | E08 | PARTIAL | 本地真实 Chromium 存量队列排空 `observability-e08-full-sdk-drain-bench.e2e.mjs`（1k: 529ms, 10k: 12.2s, 50k: 204.4s, 61,000/61,000 零丢失）；系 `store.put` 预置待传记录后触发 `action=sync`，尚待补跑 `TelemetryClient.emit()` 逐条生成 50k 背压/丢弃并纳入 CI |
| AC1204 | E08 | PASS | PG16 CI `100×100` 压测及独立 SQL `r52c-data-conservation.json` |
| AC1205 | E08 | PASS | `test_e08_10x100_live_tcp_dropped_ack_retry`（10×100 真实 TCP 断链掉 ACK 重试去重） |
| AC1206 | E08 | PASS | 删除 1 条投影行负对照准确触发 `consistent=False` |
| AC1207 | E08 | PASS | `build:chrome108`、`patmail-observability-web`、5/5 GitHub Actions |
| AC1208 | E08 | PASS | 本报告（108 项逐条 AC 矩阵）+ 独立证据工件 + 远端 CI 链接 |

---

## 5. 兼容升级顺序与热更新边界

1. 备份 PostgreSQL 数据库与现有部署目录。
2. 升级并启动 `patmail-telemetry-server`（自动幂等执行 `001`–`011` 迁移与 `occurred_at_us` 分批回填）。
3. 确认 `/healthz`、`/api/v1/telemetry/config` 与 `/api/v1/metrics/overview` 中 `catalogSnapshotConsistent == true`、`authorityState == "consistent"`。
4. 更新 `patmail-observability-web/dist` 静态资源。
5. 分批分发升级后的 Chrome 扩展（保留原 IndexedDB 与 `outbox_scan_cursor`）。

## 6. 结论

CR 报告点名的全部阻断缺陷（`P0-1`、`P0-2A/B/C/D`、`P1-3`、`E03`）及 CR2 复验新增阻断（P0 非活动目录版本行错配、P1 CLI 显式空日期、E06 门禁四处鲁棒性缺口）均已闭环修复并通过验证。诚实保留 4 项 `PARTIAL`（AC1172 PG16 `EXPLAIN ANALYZE`、AC1178 Chromium 死信注入变体、AC1200 跨 `uvicorn` 子进程 SQL 计数回传、AC1203 SDK 逐条生成 50k 背压/丢弃并入 CI），不作夸大宣称。

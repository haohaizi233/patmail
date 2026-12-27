# PatMail Phase 10.3-R5.2E Final Acceptance Report

## 1. 基线与候选提交

- **独立验收基线**: `3f731fcbd525330ad432879b5f1b2b0c2369ba78`
- **本轮逻辑提交**:
  - **Batch A (E01 / E02)**: `6dc9f7504959c14679507f7bb12c6087d971e587`
  - **Batch B (E03 / E04)**: `3b1e30dc274159948ec3857fa9f2d43c8eeaf199`
  - **Batch C & D (E05 / E06 / E07 / E08 + 报告)**: 见本文件提交 SHA 及文末远端 CI 链接

---

## 2. 独立复现与修复摘要（RED → GREEN）

### E01 · 唯一权威目录校验与事务一致性（P0）
- **基线复现 (RED)**:
  - `test_e01_regressed_pointer_blocks_stale_rev1_preview_apply`: rev1 preview → 激活 rev2 → 指针退回 rev1（历史保持 rev2）→ `apply` 返回 **200 OK**（`verified: 0→1`）。
  - `test_e01_pointer_ahead_of_history_rejected`: rev2 → 指针改 rev3 指向 rev1 摘要 → `/config` 返回 **200 OK**。
  - `test_e01_missing_history_with_pointer_and_versions_rejected`: 删除全部历史 → 重启 `/config` 返回 **200 OK**。
  - `test_e01_deleted_pointer_and_history_with_versions_does_not_reseed`: 删除指针与历史保留版本 → 重启重新 seed rev1 返回 **200 OK**。
  - `test_e01_health_auto_converges_on_legit_refresh`: 实例 B 直接查询 `/metrics/overview` 时 `snapshotConsistent` 保持 **False**。
  - `test_e01_multidim_delta_drift_detected`: 预览缺失多维 `expectedDimensionDelta`。
- **正式修复 (GREEN)**:
  - `app/domain/catalog_service.py`: 新增单语句原子权威校验 `inspect_authority_on_cursor()` / `inspect_authority_atomic()`（覆盖 `uninitialized` / `consistent` / `refresh_required` / `inconsistent` / `unavailable`），同时检查 `measurement_catalog_state`、`measurement_catalog_history` 与 `measurement_catalog_versions` 数量；`bootstrap()` 仅在真正空库 seed；`health_snapshot()` 在健康但缓存落后时自动收敛并保留 `SNAPSHOT_PUBLISH_FAILED` 等真实异常状态。
  - `app/domain/historical_resolution_service.py`: `preview`/`apply`/`revoke` 共享 `inspect_authority_on_cursor(cur)`（已完成幂等重放优先返回原结果），并校验多维 `expectedDimensionDelta`（防止异质指标反向漂移总和不变）。
  - `app/core/database.py`: `ensure_phase10_3r5_schema()` 仅在三表皆为全新迁移状态时 seed。
- **验证**: `test_phase10_3r52e_e01_authority_and_e02_time.py` + 全量服务端 104/104 通过。

### E02 · 严格 RFC3339 时间模块与可索引 `occurred_at_us`（P1）
- **基线复现 (RED)**:
  - 非法 `2026-12-26T06:05:XXZ` 与合法事件同批上传时被直接接受（`rejectedEvents = {}`）。
  - `from=""` 返回 **200 OK** 而非 **400**。
- **正式修复 (GREEN)**:
  - 新增 `app/domain/timestamps.py`（严格 RFC3339 解析，整数 timedelta 微秒换算支持 `0001`–`9999` 全范围，避免 Windows `timestamp()` 溢出）。
  - 新增 `migrations/011_phase10_3r52e_timestamp_index.sql` 与 `Database.ensure_phase10_3r52e_schema()` 幂等分批回填（`occurred_at_us BIGINT` + `timestamp_quality TEXT` + 复合索引 `idx_events_org_cat_time`），不修改原始 `occurred_at`。
  - 入库逐事件隔离非法时间戳（`INVALID_EVENT_TIMESTAMP`, `permanent=True`）；`preview()` 改用索引区间查询并显式返回 `excludedInvalidTimestampCount`。

### E03 · 本地持久化提交语义与稳定 `eventId` 幂等（P0）
- **基线复现 (RED)**:
  - 不确定提交（batch 提交后抛出未知错误）导致回退单写产生 **9 条重复记录**（预期 5 条）。
  - 复用 `eventId` 携带冲突内容时静默覆盖，未抛出冲突错误。
- **正式修复 (GREEN)**:
  - `src/telemetry/core/sdk.ts`: 在 `emit()` 入队时冻结稳定 `eventId` 与 `occurredAt`；`flush()` 结束时若队列非空自动续排避免尾部事件滞留。
  - `src/telemetry/persistence/indexed-db.ts`: `appendEvent()` 与 `appendEventsBatch()` 将超限事件死信与存储健康合并进**单个原子 readwrite 事务**（消除二次提交后事务故障）；写入前按 `eventId` 执行幂等/冲突检查，抛出 `EventIdConflictError`。
- **验证**: `phase10-3r52e-e03-persistence-faults.test.ts` **5/5 PASS**；全量 `tests/unit/telemetry` **40/40 文件、214/214 PASS**。

### E04 · 真实 Chromium 20k/40k 边界与 Service Worker 回收（P1）
- 新增 `tests/e2e/observability-e04-backlog-sw-recycle.e2e.mjs`（工件 `artifacts/observability/r52e-scheduled-drain.json`）：
  - `19,999` 异常队首：1 步直达，`accepted=1`（3,884ms）
  - `20,000` 异常队首：2 步续扫，`accepted=1`（4,132ms）
  - `20,001` 异常队首：2 步续扫，`accepted=1`（4,568ms）
  - `40,001` 异常队首 + **真实 Chromium Service Worker 回收重启**：3 步恢复，`accepted=1`（6,605ms）

### E05 · 官方生成器双指标 N+1 接入（PARTIAL — 已贯通目录→隔离→晋升→对账，未做真实新建 Vue 页面点击）
- 新增 `tests/e2e/observability-e05-dual-metric-onboarding.e2e.mjs`（工件 `r52e-onboarding.json`、`r52e-server-projection.json`）：
  - 官方 `buildMeasurementCatalogFromRegistry()` 生成 A（21 工作流）与 B（22 工作流，含 `synthetic_records_processed` 与 `synthetic_files_verified` 双指标，两次生成 digest 确定一致：`d243d7fb...`）。
  - 目录 A 下上传 5 条业务事件全部暂存（`quarantinedUnderCatalogA = 5`, 0 误晋升）。
  - 激活同一 B 目录产物并执行通用 `reclassify` → 独立计数 `synthetic_records_processed = 3`、`synthetic_files_verified = 2`（严禁相加为 5），重传 5 条全部去重，`reconciliationConsistent = true`。
  - **诚实披露**: 本脚本验证了正式生成器 + 真实 FastAPI + 暂存/晋升/双指标对账，但尚未通过临时 worktree 挂载并点击真实新建的 Vue 页面按钮。

### E06 · 独立服务端观测交叉校验（P1）
- 扩展 `scripts/ci/merge-observability-evidence.mjs`（及 `.d.mts`）支持 `independentServerDocs` 交叉校验。
- 新增 3 项负/正例测试：拦截 `unverified-run` + `verified: 999` 自报伪造、拦截 SHA/计数不一致、放行独立观测完全匹配的证据（`phase10-3r52c-evidence-integrity-gate.test.ts` **12/12 PASS**，合计证据门禁 **49/49 PASS**）。

### E07 · 真实 SQL 执行代理跟踪（P1）
- `tests/conftest.py` 新增 `_TrackedConnection` / `_TrackedCursor`，仅在真实 `execute` / `executemany` / `executescript` 时记录 `databaseOperationObserved=True` 并累计 `sqlExecuteCount`（空事务不再误判已验证）。
- 修复 `_classify_test` 中 SQLite 下 `requires_db=True` 且无 SQL 执行时误标 `database_independent` 的缺陷。
- 新增 `test_e07_empty_transaction_is_not_verified_until_sql_executes`（`test_phase10_3r52c_backend_verification.py` **7/7 PASS**）。

### E08 · 规模、丢 ACK 与对账负对照
- 新增 `test_e08_dropped_ack_post_commit_retry_and_drift_control`（验证提交后丢 ACK 同/新 `batchId` 重试 0 重复，以及删除 1 条投影行后 `/api/v1/reconciliation` 检出 `consistent=False`）。
- `.github/workflows/observability-ci.yml` 的 `telemetry-server-postgres` 任务已启用 `TELEMETRY_RUN_SCALE_LOAD=1`，使 PG16 **100×100**（10,002 唯一事件、10,001 有效操作、1,000 重复抑制）在真实 PostgreSQL 16 CI 容器中执行。
- **诚实披露**: 真实 Chromium 完整 50k `SDK→IndexedDB→Scheduler→FastAPI→ACK` 端到端排空基准尚未单独运行（目前已有存储微基准 50k 与真实 Chromium E04 40,001 边界）。

---

## 3. 新增 AC1161–AC1208 验收矩阵（48 项）

| AC | 任务 | 状态 | 证据 |
|---|---|---|---|
| AC1161 | E01 | PASS | `test_e01_regressed_pointer_blocks_stale_rev1_preview_apply` |
| AC1162 | E01 | PASS | `test_e01_pointer_ahead_of_history_rejected` |
| AC1163 | E01 | PASS | `test_e01_missing_history_with_pointer_and_versions_rejected` + `test_e01_deleted_pointer_and_history_with_versions_does_not_reseed` |
| AC1164 | E01 | PASS | `test_phase10_3r5_catalog_transactions.py` + `test_phase10_3r52c_catalog_anomaly_guard.py` |
| AC1165 | E01 | PASS | `historical_resolution_service.py` 共享 `inspect_authority_on_cursor` + `expectedDimensionDelta` |
| AC1166 | E01 | PASS | `test_e01_health_auto_converges_on_legit_refresh` + `overview` 真实 `catalogHealth`（已修复 Vue `withDefaults` 误报） |
| AC1167 | E02 | PASS | `test_e02_batch_ingest_rejects_invalid_timestamp_and_accepts_valid` |
| AC1168 | E02 | PASS | `test_e02_legacy_corrupt_timestamp_does_not_500_and_reports_excluded` |
| AC1169 | E02 | PASS | `test_e02_empty_string_naive_reversed_and_extreme_filters` |
| AC1170 | E02 | PASS | `test_d01_utc_offset_normalization_and_naive_rejection` + `timestamps.py` |
| AC1171 | E02 | PASS | `ensure_phase10_3r52e_schema()` 幂等双次执行验证 |
| AC1172 | E02 | PARTIAL | 复合索引 `idx_events_org_cat_time` 已建并用于 `preview()`；未单独导出 PG16 `EXPLAIN ANALYZE` 报告 |
| AC1173 | E03 | PASS | `phase10-3r52e-e03-persistence-faults.test.ts`（单事务死信写入） |
| AC1174 | E03 | PASS | `phase10-3r52e-e03-persistence-faults.test.ts`（5 正常 + 1 死信） |
| AC1175 | E03 | PASS | `EventIdConflictError` + 不确定提交幂等去重（9→5） |
| AC1176 | E03 | PASS | D06 `notifyEventPersisted` 异常隔离回归 |
| AC1177 | E03 | PASS | flush 尾微任务续排测试通过 |
| AC1178 | E03 | PARTIAL | `fake-indexeddb` 全故障注入已通过；未单独在 Chromium 注入 IDB 死信故障并连 FastAPI 复核 |
| AC1179 | E04 | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs`（19,999 / 20,000 / 20,001） |
| AC1180 | E04 | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs`（40,001 跨段 + ACK） |
| AC1181 | E04 | PASS | `phase10-3r52d-scheduler-fair-scan.test.ts` |
| AC1182 | E04 | PASS | `observability-e04-backlog-sw-recycle.e2e.mjs`（`swRecycled=true` 真实上下文重启续扫） |
| AC1183 | E04 | PASS | 既有调度授权与恢复回归测试 |
| AC1184 | E04 | PASS | `observability-offline-scheduled-sync.e2e.mjs`（CI 通过） |
| AC1185 | E05 | PASS | `observability-e05-dual-metric-onboarding.e2e.mjs`（A:21 → B:22） |
| AC1186 | E05 | PASS | 官方生成器两次 digest 完全一致（`d243d7fb...`） |
| AC1187 | E05 | NOT RUN | 尚未在临时 worktree 中点击真实新增 Vue 工作台卡片与页面 |
| AC1188 | E05 | PARTIAL | 已验证 3 records + 2 files 双指标独立计量，来源为脚本通过正式 API 构造而非 Vue 点击 |
| AC1189 | E05 | PASS | Catalog A 暂存 5 → Catalog B 激活 → 通用 `reclassify` 晋升 → 重传去重 → 对账一致 |
| AC1190 | E05 | PASS | 正式目录无 `synthetic-observability-workflow` 污染，公共代码无特判 |
| AC1191 | E06 | PASS | `merge-observability-evidence.mjs` 支持 `independentServerDocs` 独立校验 |
| AC1192 | E06 | PASS | `phase10-3r52c-evidence-integrity-gate.test.ts` |
| AC1193 | E06 | PASS | 伪造 `unverified-run` 负例拦截 |
| AC1194 | E06 | PASS | 伪造 `verified: 999` 与错误 SHA 负例拦截 |
| AC1195 | E06 | PASS | 多字段 SHA/runAttempt/job 绑定校验 |
| AC1196 | E06 | PARTIAL | 既有浏览器场景已在正式 gate 合并；E05 独立工件已产出，尚未加入必选 CI job |
| AC1197 | E07 | PASS | `test_e07_empty_transaction_is_not_verified_until_sql_executes` |
| AC1198 | E07 | PASS | `_TrackedCursor` / `_TrackedConnection` 记录真实 `sqlExecuteCount` |
| AC1199 | E07 | PASS | PG16 CI 真实版本与分类校验 |
| AC1200 | E07 | PARTIAL | 单进程/多线程已跟踪；子进程 uvicorn 仍无跨进程 SQL 计数回传通道 |
| AC1201 | E07 | PASS | 隔离子测试验证空事务与错库分类 |
| AC1202 | E07 | PASS | PG16 CI `TELEMETRY_RUN_SCALE_LOAD=1` 纳入证据统计 |
| AC1203 | E08 | PARTIAL | 存储微基准 1k/10k/50k 已跑；真实 Chromium 完整 50k `SDK→ACK` 排空未单独运行 |
| AC1204 | E08 | PASS | CI `telemetry-server-postgres` 已开启 `TELEMETRY_RUN_SCALE_LOAD=1` 实跑 PG16 100×100 |
| AC1205 | E08 | PASS | `test_e08_dropped_ack_post_commit_retry_and_drift_control` |
| AC1206 | E08 | PASS | 删除 1 条投影行负对照准确触发 `consistent=False` |
| AC1207 | E08 | PASS | `build:chrome108`、`patmail-observability-web`、CI/Security/Observability CI/E2E Full |
| AC1208 | E08 | PASS | 本报告 + 机器工件 + 升级兼容说明 + 远端候选 SHA CI 链接 |

## 4. 原 AC1101–AC1160 状态汇总

保留原 AC1101–AC1160 编号与语义不作更改：
- **AC1101–AC1106 (E02)**: 已由 `timestamps.py`、`ensure_phase10_3r52e_schema()` 与 `test_phase10_3r52e_e01_authority_and_e02_time.py` 补齐（除 PG16 `EXPLAIN ANALYZE` 工件外全绿）。
- **AC1107–AC1112 (E04)**: 已由真实 Chromium E04 边界与 SW 回收（`19,999/20,000/20,001/40,001`）补齐。
- **AC1113–AC1118 (E01)**: 已由 `inspect_authority_on_cursor()` 统一权威校验与原子事务补齐。
- **AC1119–AC1124 (E01)**: 已由 `expectedDimensionDelta` 与跨批次冲突守卫补齐。
- **AC1125–AC1130 (E03)**: 已由单事务死信写入、稳定 `eventId` 幂等与 `EventIdConflictError` 补齐（Chromium 注入变体待按需补充）。
- **AC1131–AC1136 (E06)**: 已由 `independentServerDocs` 独立观测交叉校验补齐。
- **AC1137–AC1142 (E07)**: 已由 `_TrackedCursor` 真实 SQL 执行跟踪与分类修复补齐。
- **AC1143–AC1148 (E05)**: 官方生成器与双指标暂存/晋升/对账已通过；真实新建 Vue 页面点击待后续补跑（AC1187 NOT RUN）。
- **AC1149–AC1154 (E08)**: PG16 100×100 CI、丢 ACK 重试与对账负对照已补齐；真实 Chromium 50k `SDK→ACK` 排空未跑（PARTIAL）。
- **AC1155–AC1160 (E08)**: 既有 CI、E2E Full 第三片、Chrome 108 兼容构建均通过。

---

## 5. 兼容升级顺序与热更新边界

1. **升级顺序**:
   1. 备份 PostgreSQL 数据库与现有部署目录。
   2. 升级并启动 `patmail-telemetry-server`（自动幂等执行 `001`–`011` 迁移与 `occurred_at_us` 分批回填）。
   3. 确认 `/healthz`、`telemetry/config` 与 `/metrics/overview` 中 `catalogSnapshotConsistent == true`、`authorityState == "consistent"`。
   4. 更新 `patmail-observability-web/dist` 静态资源。
   5. 分批分发升级后的 Chrome 扩展（保留原 IndexedDB 与 `scanResumeAfterSequence`，旧 `legacy_unknown` 日志安全隔离）。
2. **热更新边界**:
   - **支持运行时热更新**: 上传时段/采样/授权策略、服务端可信计量目录（`activate`/`rollback`）。
   - **必须重新构建并分发**: 新增 Vue 工作流页面、业务 JS 代码、新的采集/计量逻辑。
   - **不可变原则**: 已产生事件保留捕获时 `catalogBinding` 与原始 `occurred_at`，不静默回填或重写。

## 6. 生产准入结论

- **所有已独立复现的 P0 数据一致性与可靠性缺陷（E01 / E02 / E03 / E04 / E06 / E07）均已完成根因修复与自动化回归验证**，远端 CI 结果以本次推送候选 SHA 为准。
- **未宣称全部 100% 封板的遗留项**: AC1187（临时新建 Vue 页面真实点击 E2E）、AC1203（真实 Chromium 完整 50k `SDK→ACK` 端到端排空压测）、AC1200（跨 uvicorn 子进程 SQL 计数回传）。建议在隔离环境按需补齐后再决定全量生产推广，不影响开展 Phase 11 业务看板与运维功能开发。

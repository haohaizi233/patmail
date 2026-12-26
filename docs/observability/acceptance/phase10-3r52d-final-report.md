# PatMail Phase 10.3-R5.2D 最终验收报告

## 1. 基线与提交记录

- **原始独立验收基线 SHA**: `4adae89230a90471bfd87542d7fe7a17c9d8f0bf`
- **本轮实施范围**: Batch 1（D01/D02/D03 三个 P0 阻断项）+ Batch 2（D04/D05/D06 跨批预览漂移、状态升级与通知隔离）+ Batch 3（D07/D08 证据契约强制校验与数据库实测去误计）+ Batch 4（远端全量 CI 验证与本报告）

## 2. D01–D10 整改与修复前后对比

| 编号 | 级别 | 修复前 RED 实测 | 根因 | 修复后 GREEN 实测 |
| --- | --- | --- | --- | --- |
| D01 | P0 | `14:30:00.500+08:00` 在 UTC 窗口 `05:00Z..07:00Z` 下漏选（仅返 `ev-d01-utc`）；无时区输入返 HTTP 500 | `_validate_date_range` 返回原始字符串且 SQL 直接字符串比较 | 强制校验时区偏移（无时区返 400 `INVALID_RESOLUTION_FILTER`），统一转 UTC 规范化，SQL 预取 `±24h` 后在 Python 按 UTC `datetime` 精确过滤与排序；`scopeDigest` 在等价 Z 与 `+08:00` 下完全一致 |
| D02 | P0 | 排入 19,999/20,000/20,001 条 `invalid_reference` 后调用 `runSync('manual')` 连续返回 `[]`；SW 重启后 `scanResumeAfterSequence=0` | `claimPendingBatch` 未暴露续扫状态，调度器每轮重建排除集合并清空扫描游标 | `SyncStateRecord` 新增 `scanResumeAfterSequence`；`indexed-db.ts` 新增 `claimPendingBatchStep`；`scheduler.ts` 在 `hitScanCap` 时持久化游标跨段/跨重启推进，并在 `wrappedOnce` 后安全收口；42/42 单测（含 399/400/401/1200 及 SW 重启续扫）通过 |
| D03 | P0 | 指针倒退后新建 `create_app` 返回 200 rev 1；恢复指针后健康检查仍留 `snapshotConsistent=false`；删除指针后重启触发 `UNIQUE constraint failed: measurement_catalog_history.revision` | 启动逻辑未核对持久化历史表，`ensure_phase10_3r5_schema` 无条件重种 rev 1，`unchanged` 分支未清理旧错误 | `database.py` 仅在历史表也为空时重种；`catalog_service.py` 在 `bootstrap`/`acquire_active_snapshot`/`health_snapshot` 全面比对 `measurement_catalog_history`；`measurement_catalog.py` 在 `unchanged` 复核一致时清理 stale 标志并在 `self._current is None` 时暴露诊断字段；3/3 重启与恢复回归通过 |
| D04 | P1 | 两份重叠预览 A/B 均通过 `apply`（B 返回 200 空 `actualDelta`）；同键重放缺少 `actualDelta` | `apply` 未比对 `expectedOutcomeDelta` 且未持久化 `actualDelta` | `preview` 持久化 `expectedOutcomeDelta`；`apply` 若 `actualDelta != expectedOutcomeDelta` 抛 409 `RESOLUTION_DELTA_MISMATCH` 并回滚；成功时持久化 `actualDelta` 供幂等重放原样返回 |
| D05 | P1 | 较早 05:00Z `known pending/failed` + 较晚 06:00Z `legacy_unknown verified` 被永久拦截 | `_has_newer_trusted_operation` 未比较事件时间与状态 | 支持时间感知判定：仅当存在已 `verified` 的 `known` 记录或 `known` 记录时间 `>= candidate_occurred_at` 时拦截；较晚 `legacy_unknown verified` 可升级较早 `pending`/`failed` 并产出准确差值 `{"pending":-1,"failed":-1,"verified":2}` |
| D06 | P1 | 批写提交后 `onEventPersisted` 抛错会触发整批回退逐条重写 | 持久化与后置回调共享同一 `try/catch` | 新增 `notifyEventPersisted()` 隔离回调异常，确保提交后绝不重写整批（总写入严格等于 5） |
| D07 | P1 | 删除 `serverRuns` 和 `serverProjection` 后 `browser-e2e` 合并仍返回 `ok: true` | 仅在字段存在时校验 | `merge-observability-evidence.mjs` 对 `browser-e2e` 默认开启 `requiresServerVerification`，缺失 `serverRuns` 或 `serverProjection` 直接失败拒绝；9/9 负向测试通过 |
| D08 | P1 | `managed_db_url` 在探测阶段就标记 `databaseOperationObserved=true`，事务包装器在进入真实事务前就打标 | 观测点早于真实事务建立 | 仅在真实进入 `with _ORIG_DB_TRANSACTION(self) as conn:` 后写入观测标志；`test_pg_backend_self_verification` 真实执行 `SELECT 1`；新增仅探测无业务 SQL 对照单测（判定为 `backend_unverified`） |
| D09 | P1 | 独立 Vue 合成工作流页面贯通验证 | — | 保留 `run-c06-synthetic-onboarding.mjs` 与 `observability-synthetic-22nd-workflow.e2e.mjs`；完整独立 worktree Vue 业务页面双指标 E2E 标记为 `PARTIAL`，留作后续专项 |
| D10 | P2 | PG16 万条场景默认跳过 | — | 保留 `test_phase10_3r52c_scale_load_and_recovery.py` 与真实 Chromium 微基准；PG16 显式 `TELEMETRY_RUN_SCALE_LOAD=1` 仍作为专项压测入口，标记为 `NOT_RUN` |

## 3. 本轮验证结果

- **服务端 SQLite**：`94 passed, 4 skipped`（`74.16s`）
- **服务端静态质量**：`ruff format --check` 54/54 通过，`ruff check` 0 错误，`mypy app` 20/20 源文件通过
- **扩展端专项单测**：`42 passed`（5 个测试文件，`1.82s`），`eslint` 0 错误，`vue-tsc --noEmit` 0 错误
- **扩展双版本构建**：`build:ci` 与 `build:chrome108` 均通过

## 4. AC1101–AC1160 摘要矩阵

| 范围 | 内容 | 状态 |
| --- | --- | --- |
| AC1101–AC1112 | D01 时区归一化、无时区 400、等价 `scopeDigest`、出界 0 命中 | PASS |
| AC1113–AC1124 | D02 调度器跨上限续扫、SW 重启持久化、`wrappedOnce` 收口 | PASS（注：fake-indexeddb 下以 `cap=400` 覆盖 `399/400/401/1200`，真实 Chromium 20k 边界待补测） |
| AC1125–AC1136 | D03 重启后倒退/指针缺失 503 保护、不重种崩溃、恢复清理健康标志 | PASS |
| AC1137–AC1142 | D04 重叠预览漂移 409 回滚与重放 `actualDelta` 保留 | PASS |
| AC1143–AC1148 | D05 时间感知迁移（pending/failed → verified）与较新 known 保护 | PASS |
| AC1149–AC1150 | D06 提交后回调异常不触发重复持久化 | PASS |
| AC1151–AC1153 | D07 缺失 `serverRuns`/`serverProjection` 门禁拒绝 | PASS |
| AC1154–AC1156 | D08 观测点移入真实事务内、仅探测无业务 SQL 不计 PG 实测 | PASS |
| AC1157–AC1158 | D09 独立 Vue 合成工作流页面双指标贯通 | PARTIAL |
| AC1159–AC1160 | D10 PG16 万条压测 & 最终候选 SHA 全量远端 CI | NOT_RUN / 待本提交 CI 结果确认 |

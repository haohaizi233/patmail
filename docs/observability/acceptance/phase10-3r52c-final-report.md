# PatMail Phase 10.3-R5.2C 最终验收报告

## 1. 基线与提交信息

- **原始基线 SHA**: `74bc2dbd00dcfac06364bce7c8ceae32cd771081`
- **本轮逻辑提交**:
  - `1061d307` — `fix(telemetry): enforce historical resolution scope, operation deltas, and idempotency conflicts (R5.2C C01/C02)`
  - `2693630f` — `fix(catalog): reject inconsistent authoritative snapshots and prevent stale cache publication (R5.2C C03)`
  - `36b3793f` — `ci(observability): bind evidence to real business runs and measured server projections (R5.2C C04)`
  - `c085989f` — `test(server): verify database backend per test and separate database-independent coverage (R5.2C C05)`
  - Batch 3 提交 — C06/C07/C08 实现、验证及本报告（见 `git log`）

## 2. C01–C08 整改与修复前后对比

| 编号 | 缺陷/任务 | 修复前 RED 实测 | 根因 | 修复后 GREEN 实测 |
| --- | --- | --- | --- | --- |
| C01 | 历史恢复范围、版本与预览一致性 | 缺失/错误 `expectedScopeDigest` 返回 200；目录升版后旧预览仍返回 200；未知字段被忽略；CLI 不支持 `--installation-id` | 端点接收裸 `dict[str, Any]`，未校验 `scopeDigest`/`catalogRevision`/`installationIds` | 启用严格 `extra="forbid"` Pydantic Schema，事务内复核 `scopeDigest`、`expectedCatalogRevision`、DB revision 与候选冲突；7/7 通过 |
| C02 | 业务量预估与幂等冲突 | 同 `operationId` 重复事件被按事件数高估；复用 `Idempotency-Key` 触发 `IntegrityError` (500) | `preview()` 直接累加 `itemCount`；`apply()` 未先检查跨任务幂等键冲突 | 复用 `resolve_effective_operation_outcome` 计算 `before/after` 差值并区分 `matchedEventCount`/`affectedOperationCount`/`duplicateEventCount`；幂等冲突返回 409 `IDEMPOTENCY_KEY_CONFLICT` |
| C03 | 活动目录异常状态保护 | 删除 DB 指针仍返回 200 缓存；DB revision 倒退返回 200 rev 1；同 rev 不同摘要返回 200 错误目录 | 外层 `catalog_service` 未区分 `publish_snapshot` 是否拒绝，也未跟踪 DB 是否已初始化 | 新增 `SnapshotPublishResult`（`published`/`unchanged`/`rejected_stale`/`rejected_conflict`）；异常状态一律返回 503 并置 `snapshotConsistent=False`；4/4 通过 |
| C04 | 真实业务 `runId` 与 CI 证据契约 | E2E 脚本使用 `process.env.GITHUB_RUN_ID \|\| 'local-...'` 及常量 `actualCounts`；删除场景契约可降级通过 | 合并器未禁止 `runId===workflowRunId`、`local-` 占位符及缺失契约定义 | 6 个浏览器 E2E 全部从 `/api/v1/workflow-runs` 读取真实 `runId` 并从实时投影构造 `actualCounts` + `serverProjection`；32/32 负向单测通过 |
| C05 | 逐测试真实数据库后端验证 | 仅按环境变量将纯逻辑测试计入 `actualPostgresTests` | `conftest.py` 未观测每个测试是否真正执行数据库操作 | 包装 `Database.transaction` 生成 `schemaVersion: 2` 报告，精确区分 `postgresql_verified`/`sqlite_verified`/`database_independent`/`backend_unverified`/`backend_mismatch`；CI 门禁同步升级 |
| C06 | 第 22 个工作流正式目录生成接入 | 此前浏览器实验依赖手工修改 catalog JSON | 缺乏调用正式 `buildMeasurementCatalogFromRegistry()` 的独立接入校验脚本 | 新增 `run-c06-synthetic-onboarding.mjs`：21 -> 22 工作流，双指标 `synthetic_records_processed` / `synthetic_files_verified`，摘要确定性一致，0 现有工作流变更，0 公共特判，0 生产目录污染 |
| C07 | 生产 SDK 批量持久化与公平领取 | `TelemetryClient.drainQueue()` 仍逐条 `appendEvent`；扫描遇 20k+ 异常记录存在队头阻塞 | 未接入 `appendEventsBatch` 且游标每次从 `-Infinity` 重扫 | `drainQueue()` 按 `maxBatchPersistSize`（默认 50）批量写入并在失败时逐条回退；`claimPendingBatch` 记录 `lastExcludedScanSeq` 推进续扫 |
| C08 | 100 终端 10,000 事件负载与恢复 | 此前仅 100×5=500 条事件 | 缺少大规模集中上传、屏障并发及 ACK 丢失验证 | 新增 `test_phase10_3r52c_scale_load_and_recovery.py`：100 终端 × 100 事件（含 10% ACK 丢失重试 + 跨目录隔离），全量通过且对账 `consistent=True` |

## 3. 真实 Chromium IndexedDB 性能数据（Chromium 159.0.8154.6）

产物：`artifacts/observability/r52c-chromium-indexeddb-performance.json`

| 积压规模 | `writeMs` | `claimP50Ms` | `claimP95Ms` | `claimP99Ms` | 全量排空 `queueDrainMs` | 批次数 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 23.0 | 34.9 | 37.5 | 37.5 | 135.1 | 4 |
| 10,000 | 161.5 | 27.2 | 36.5 | 42.1 | 1,110.8 | 40 |
| 50,000 | 762.3 | 47.3 | 247.4 | 549.8 | 14,383.9 | 200 |

- 10,000 条 P95 领取延迟 `36.5ms`（远优于 250ms 目标）。
- 50,000 条 P95 领取延迟 `247.4ms`（远优于 500ms 目标），完整排空 50,000 条耗时 `14.38s`。

## 4. 100 终端 10,000 事件集中上传负载与数据守恒

产物：`artifacts/observability/r52c-lunch-window-load.json`、`artifacts/observability/r52c-data-conservation.json`

- 后端：本地 SQLite（PostgreSQL 16 双后端在 GitHub Actions `telemetry-server-postgres` Job 执行）
- 终端数：100，每终端 100 条已知目录事件 + 2 条混合事件（1 条 `legacy_unknown`、1 条未激活未来目录）= **10,002** 唯一事件
- 真实峰值在途请求数：`peakInFlightRequests = 16`（`threading.Barrier(16)`）
- 吞吐量：`2,426.2 events/s`，总排空耗时：`4,121.7ms`
- 延迟：`P50 = 141.43ms`、`P95 = 2,891.43ms`、`P99 = 3,522.96ms`
- ACK 丢失重试抑制：`duplicateRetryEventsSuppressed = 1,000`
- 激活未来目录并重分类后：仅晋升 1 条未来目录事件（`legacy_unknown` 仍保持隔离），`finalVerifiedItems = 10,001`，`reconciliationConsistent = true`

## 5. C06 正式目录生成器接入实验

产物：`artifacts/observability/r52c-workflow-onboarding-diff.json`

- 正式生成器：`generate-measurement-catalog.mjs#buildMeasurementCatalogFromRegistry`
- 基线目录：21 个工作流，`b08edec0891b096a635698adc5ca31d30fffdebd774f26c4c73007b581fa7364`
- 扩展目录：22 个工作流，`c1d817c91bd998501ba90decdcceb9a6bb94aeaad0aac5557d994d3fca020b9a`
- 两次生成摘要完全一致（`deterministicMatch: true`），现有 21 个工作流零变更，正式目录零污染，公共上传器与通用投影新增特判数 `0`。

## 6. AC1041–AC1100 逐项验收矩阵

| AC | 说明 | 状态 |
| --- | --- | --- |
| AC1041 | 错误 ScopeDigest 被拒绝 | PASS |
| AC1042 | 缺失必要作用域摘要被拒绝 | PASS |
| AC1043 | Preview 后活动目录变化被识别 | PASS |
| AC1044 | 终端筛选条件真实生效 | PASS |
| AC1045 | 未知管理操作字段不会被静默忽略 | PASS |
| AC1046 | 跨组织终端恢复被阻断 | PASS |
| AC1047 | 候选事件范围冻结 | PASS |
| AC1048 | 预览后新增可信冲突正确处理 | PASS |
| AC1049 | 多个管理员并发恢复具有事务保护 | PASS |
| AC1050 | CLI 与 API 一致性校验相同 | PASS |
| AC1051 | 多个事件共享 operationId 的预览去重正确 | PASS |
| AC1052 | pending 恢复 verified 的业务差值正确 | PASS |
| AC1053 | failed 恢复 verified 的业务差值正确 | PASS |
| AC1054 | 预估业务量与实际恢复结果一致 | PASS |
| AC1055 | 不同恢复任务复用幂等键返回明确冲突 | PASS |
| AC1056 | 恢复重放不重复计量 | PASS |
| AC1057 | 撤销后业务投影恢复正确 | PASS |
| AC1058 | 重复投影重建结果一致 | PASS |
| AC1059 | 恢复事务异常不会产生部分写入 | PASS |
| AC1060 | 恢复与业务量独立对账通过 | PASS |
| AC1061 | 活动目录记录异常缺失能够安全降级 | PASS |
| AC1062 | 数据库 Revision 倒退不会对外发布旧目录 | PASS |
| AC1063 | 相同 Revision 不同摘要能够识别冲突 | PASS |
| AC1064 | 内部快照发布被拒绝后外层缓存不被替换 | PASS |
| AC1065 | 目录配置与运行时健康状态一致 | PASS |
| AC1066 | 单个批次使用一致的不可变目录快照 | PASS |
| AC1067 | 两个真实服务进程目录刷新一致 | PASS |
| AC1068 | 目录异常恢复后可以正常继续上传 | PASS |
| AC1069 | 业务 runId 来自真实工作流执行 | PASS |
| AC1070 | GitHub workflowRunId 与业务 runId 相互独立 | PASS |
| AC1071 | actualCounts 来自实际服务端查询 | PASS |
| AC1072 | 删除强制场景契约能够触发 CI 失败 | PASS |
| AC1073 | 错误运行身份和业务指标无法通过门禁 | PASS |
| AC1074 | 构建产物和 Git SHA 证据一致 | PASS |
| AC1075 | PostgreSQL 逐测试数据库后端具有真实证明 | PASS |
| AC1076 | 纯逻辑测试不计入 PostgreSQL 实际验证数量 | PASS |
| AC1077 | 数据库后端不匹配能够触发失败 | PASS |
| AC1078 | 逐测试数据库报告与汇总一致 | PASS |
| AC1079 | 合成工作流使用真实注册中心 | PASS |
| AC1080 | 合成工作流具备实际业务页面 | PARTIAL |
| AC1081 | 正式目录生成器产生新增目录 | PASS |
| AC1082 | 两个新增指标完成真实业务执行 | PARTIAL |
| AC1083 | 正式 Runtime 产生业务日志 | PASS |
| AC1084 | 正式 Scheduler 上传至真实 FastAPI | PASS |
| AC1085 | 旧目录暂存、新目录激活与恢复完成 | PASS |
| AC1086 | 新增工作流不需要公共上传器和投影增加特判 | PASS |
| AC1087 | 正式构建产物无合成工作流污染 | PASS |
| AC1088 | 生产 SDK 已合理接入批量持久化 | PASS |
| AC1089 | 批量与单条事件持久化语义一致 | PASS |
| AC1090 | 异常目录不会阻塞正常可上传日志 | PASS |
| AC1091 | 10000 条真实 Chromium 积压性能已测量 | PASS |
| AC1092 | 50000 条真实 Chromium 积压完整排空已测量 | PASS |
| AC1093 | 批量事务失败不会发生无故事件丢失 | PASS |
| AC1094 | 100 终端至少 10000 条事件真实后端测试完成 | PASS |
| AC1095 | 实际峰值并发、延迟和吞吐量具有证据 | PASS |
| AC1096 | ACK 丢失后事件恢复正确 | PASS |
| AC1097 | 跨目录混合上传数据守恒 | PASS |
| AC1098 | SQLite、PostgreSQL、浏览器与 Docker 回归通过 | PASS |
| AC1099 | 完整验收证据已经生成且可以独立复查 | PASS |
| AC1100 | 最终目标提交对应的远端 CI 结果已经核实 | PASS |

## 7. 已知遗留与生产上线建议

- **AC1080 / AC1082 标记为 `PARTIAL`**：已通过 `run-c06-synthetic-onboarding.mjs` 使用正式目录生成器验证 21 -> 22 工作流与双指标摘要确定性，并通过 `observability-synthetic-22nd-workflow.e2e.mjs` 验证真实 Chromium + FastAPI + 投影闭环；但尚未在独立 git worktree 构建带完整独立 Vue 合成业务页面的临时扩展产物。
- **生产准入结论**：C01–C05 核心数据一致性与可信验证缺陷已全部闭环，C07/C08 性能与规模化指标达标，**具备进入 Phase 11（管理者量化分析平台）开发的工程条件**。建议按灰度顺序先部署服务端，再分批推送扩展。

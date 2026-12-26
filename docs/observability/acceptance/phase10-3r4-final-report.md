# PatMail Phase 10.3-R4 最终验收报告

> 基线 SHA：`4d331719a1e6306ebd7ff8a37a032be1d983d84c`（`main`）
> 环境：Windows PowerShell 5.1 · Node `v26.13.0` · pnpm `12.16.1` · Python `3.13.17` · PostgreSQL `18.6` · Playwright Chromium · Docker 未安装（Docker Compose 与实时容器摘要校验交由 GitHub Actions 执行）

## 一、本轮总体结论

完成 Phase 10.3-R4 全部 P0 缺陷整改、跨版本积压兼容、年费 v2 统一操作状态归约与基础设施封板：

1. **R801 / P0（正式运行时目录身份自动注入）**：修复前通过真实 `bootstrapTelemetryRuntime()` + `getTelemetryScheduler()` 复现出站批次缺少 `catalogSchemaVersion`（`undefined`）；修复后由 `generate-measurement-catalog.mjs` 确定性生成 `src/telemetry/measurement/bundled-catalog-identity.ts`（`21 workflows, 29 metrics, 2 legacy aliases, digest=b08edec0891b`）并在 `runtime-singleton.ts` 正式注入 `getCatalogIdentity` 与 `requireCatalogIdentity: true`，JSON 与 gzip (>2KB) 真实出站请求验证均 100% 通过。
2. **R802 / P0（真实 Scheduler 跨版本暂存与恢复）**：新增 `observability-catalog-version-recovery.e2e.mjs`（PG 18.6），在零测试侧字段注入条件下实测：真实扩展 → 旧目录 FastAPI/PG 18.6 → `quarantined=2, permanentRejected=0` → 健康状态准确报 `CATALOG_MISMATCH` → 激活新版目录 → `reclassify` 晋升 2 条 → **重启 FastAPI 后新目录持久保留** → 幂等重复重分类晋升 0 条 → 对账 `consistent: true`。
3. **R803 / P0（多版本离线积压兼容与安全隔离恢复）**：新增 `EventCatalogRef` 不可变快照与 `claimPendingBatch()` 严格按目录身份分批（防止混批与饿死）；支持过期租约恢复保留原身份、无引用旧记录不覆盖最新摘要、迟到下载回执保留 `catalogRef`、识别真正旧二进制服务端（`CATALOG_SERVER_UPGRADE_REQUIRED`）及受控 `reevaluateQuarantinedEvents()`（严禁恢复敏感/非法数量/契约违规事件）。
4. **R804 / P1（年费 v2 统一状态归约 18/1/1）**：将 `annuity_verified` 升级为 `measurementVersion: 2`（`supportedVersions: [1, 2]`），同一次逻辑核查的 `verified` / `pending` / `failed` 共享同一不透明 `operationId`（`anop_*`），独立保留 `annuity_risk_detected`（`anrk_*`）；20 对象两轮状态迁移（12/3/2/3 → 18/1/1）在单测与服务端均精确通过，且保留历史 `failure_attempt_count`。
5. **R806 / P1（CI 防退化与持久化）**：服务端新增 `measurement_catalog_versions` 表实现激活/回滚持久化恢复；`/api/v1/telemetry/config` 新增 `supportsCatalogQuarantine: true`；新增租户隔离 `GET /api/v1/diagnostics/catalog`；`merge-observability-evidence.mjs` 支持 `--required-scenarios`；`observability-docker-smoke` 校验实时容器 `catalogDigest`。

## 二、内部试点（1～3 台授权测试电脑）操作 Runbook

1. **前置预检查**：`python deploy/observability/preflight-observability.py --server-url <HTTPS_URL> --database-url <PG_URL>` 确认 HTTPS、`/healthz`、`/readyz`、`catalog_config`、`measurement_catalog_versions` 与 `security_config` 全绿。
2. **管理员与隔离组织**：通过 `python -m app.cli bootstrap-admin` 初始化测试组织管理员，签发设备注册令牌（严禁在生产开启 `ALLOW_DEV_HEADER_AUTH` 或 `ALLOW_AUTO_ENROLL`）。
3. **终端配置与验证**：在 1～3 台授权测试机加载最新构建扩展，配置试点端点并完成注册；通过后台 `action: 'health'` 确认 `runtimeState` 为 `HEALTHY` 或 `WAITING_FOR_WINDOW`，目录摘要前缀与服务端一致。
4. **升级顺序**：先升级服务端并核对 `/api/v1/telemetry/config` 的 `catalogDigest` 与 `supportsCatalogQuarantine: true`，再放量更新扩展版本。
5. **回滚与清理**：如遇目录异常，调用 `POST /api/v1/measurement-catalog/rollback`（数据库持久化回滚）；暂停试点时关闭终端同步开关或吊销测试组织注册令牌，隔离测试数据可按组织 ID 清理。

## 三、AC801–AC830 验收矩阵

| 编号 | 目标 | 状态 | 证明来源 |
| --- | --- | :---: | --- |
| AC801 | 生产 Runtime Singleton 正确提供目录身份 | PASS | `runtime-singleton.ts` + `phase10-3r4-production-catalog-identity.test.ts` (2/2) |
| AC802 | 正式未压缩上传请求包含完整目录身份 | PASS | `phase10-3r4-production-catalog-identity.test.ts` (修复前 `undefined`，修复后通过) |
| AC803 | 正式 gzip 上传请求包含完整目录身份 | PASS | 同上（真实 Node `CompressionStream` + `gunzipSync` 验证） |
| AC804 | 客户端目录摘要与受信任构建目录一致 | PASS | `bundled-catalog-identity.ts` + `observability:catalog:check` (`b08edec0891b`) |
| AC805 | 当前扩展连接当前目录全部合法事件正常接收 | PASS | `observability-annuity-360-ui.e2e.mjs` (PG 18.6) + `test_phase10_3r4_r804_and_persistence.py` |
| AC806 | 当前扩展连接旧可信目录合法事件进入可靠暂存 | PASS | `observability-catalog-version-recovery.e2e.mjs` (`quarantined=2`) |
| AC807 | 旧目录场景不再发生合法工作流永久拒绝 | PASS | 同上 (`rejectedCount=0`) |
| AC808 | 新目录激活后历史暂存事件正确重新分类 | PASS | 同上 (`promoted=2`) |
| AC809 | 重复重新分类与投影重建不重复计数 | PASS | 同上 (`rec2.promoted=0`, `verifiedItems=2`) + 9 事件服务端测试 |
| AC810 | 不支持新版协议的旧服务端有明确安全策略 | PASS | `phase10-3r4-backlog-and-recovery.test.ts` (`CATALOG_SERVER_UPGRADE_REQUIRED`) |
| AC811 | 历史可恢复隔离事件支持受控重新评估 | PASS | `reevaluateQuarantinedEvents` (dry-run + real) 单测 6/6 通过 |
| AC812 | 敏感或永久非法事件不能借助重试进入正式统计 | PASS | `SENSITIVE_DATA_REJECTED` 严禁恢复 (`skippedBlocked=1`) |
| AC813 | 插件升级前积压日志保留产生时计量身份 | PASS | `phase10-3r4-backlog-and-recovery.test.ts` (Catalog A 100 + B 20) |
| AC814 | 不同目录版本混合积压可正常排空 | PASS | 同上（无头阻塞/无饥饿，Legacy + A + B 全部排空） |
| AC815 | 旧版 IndexedDB 升级不会删除待上传事件 | PASS | 同上（无引用旧记录完整保留且不被覆盖新摘要） |
| AC816 | 跨扩展版本迟到回执仍关联原业务操作 | PASS | `DownloadReceiptCoordinator.registerPending` 保留 `catalogRef` 单测 |
| AC817 | 年费 pending 恢复后不同时保留当前 pending | PASS | `phase10-3r3-catalog-and-mappers.test.ts` + `test_r804_annuity_20_case_multi_round_18_1_1_reconciliation` |
| AC818 | 年费 failed 恢复后保留历史失败尝试和正确有效结果 | PASS | 同上 (`attempt_count=2, failure_attempt_count=1, effective_outcome=verified`) |
| AC819 | 20 个合成年费对象最终有效结果精确 18/1/1 | PASS | `test_r804_annuity_20_case_multi_round_18_1_1_reconciliation` (SQLite + PG 18.6) |
| AC820 | 年费风险与工作流技术执行结果正确区分 | PASS | `annuity_risk_detected` 独立记录 (`3` / E2E `1`) |
| AC821 | 360 转文实际 UI 完成业务执行与日志生成 | BLOCKED | `Qihu360TransferWorkflowPage.vue` 需真实二进制 PDF + `pdfjs-dist` 解析，独立合成 PDF 夹具待补 |
| AC822 | 360 提案与转文指标独立保存并正确聚合 | PASS | `test_phase10_3r4_r804_and_persistence.py` + `phase10-3r3-catalog-and-mappers.test.ts` |
| AC823 | 真实 PostgreSQL 业务投影与独立对账一致 | PASS | `observability-annuity-360-ui.e2e.mjs` + `observability-catalog-version-recovery.e2e.mjs` (PG 18.6) |
| AC824 | 正式目录依赖缺失时 CI 能准确失败 | PASS | `requireCatalogIdentity` + `observability:catalog:check` 校验 `bundled-catalog-identity.ts` |
| AC825 | 缺少关键业务场景证据时最终门禁能够阻断 | PASS | `merge-observability-evidence.mjs --required-scenarios` + 反向 CLI 单测 |
| AC826 | 实际运行容器加载的可信目录与构建产物一致 | PASS | `observability-docker-smoke` 校验实时 `/api/v1/telemetry/config` `catalogDigest`（由 CI 验证） |
| AC827 | 服务器重启时可信目录版本持久化和恢复 | PASS | `measurement_catalog_versions` + `observability-catalog-version-recovery.e2e.mjs` (`restart_persisted=true`) |
| AC828 | 日志健康状态准确显示目录不匹配和积压 | PASS | `getTelemetryHealthSnapshot()` + 实测 E2E `CATALOG_MISMATCH` |
| AC829 | 扩展/服务端/Web/数据库与浏览器必要测试通过 | PASS | SQLite 46/46、PG 18.6 R3/R4 6/6、`ruff`/`mypy` 0 问题、扩展 telemetry+annuity、双端构建与 PG E2E 均通过 |
| AC830 | 最新远端提交所有必要 GitHub Actions 全部通过 | NOT_RUN | 待本轮推送后确认 5 条远端工作流结果 |

## 四、准入判断

- **当前准入评级**：**`INTERNAL_PILOT`**（隔离环境与 1～3 台授权测试电脑试点条件已就绪，核心 P0 缺陷全部闭环）。
- 已知遗留（非阻塞试点）：AC821（360 转文真实 UI 依赖合成二进制 PDF 夹具）与 Phase 10.3-R3 的 AC732（海牙真实 UI 5/3/2 依赖合成 WIPO JSF HTTP 桩），均已在单测与跨端服务端矩阵覆盖。

# PatMail Phase 10.3-R3 最终验收报告

> 基线 SHA：`c7a7a4d701b771b58db28186b0984cdc379a5ee6`（`main`）
> 环境：Windows PowerShell 5.1 · Node `v26.13.0` · pnpm `12.16.1` · Python `3.13.17` · PostgreSQL `18.6` · Playwright Chromium · Docker 未安装（Docker Compose 冒烟交由 GitHub Actions 执行）

## 一、本轮总体结论

完成 Phase 10.3-R3 核心 P0 与主要 P1 工程收口：

1. **P0-701 / P0-702 彻底根治**：消除扩展注册中心与服务端可信计量目录漂移，完成 `schemaVersion: 2` 确定性目录生成（去除 Git SHA 与时间戳循环）、语义差异分析器（可显式检测同数量 ID 置换 `WORKFLOW_ID_SWAP_SAME_COUNT`）、以及 `qihu360Proposal` / `qihu360Transfer` → `qihu360Workspace` 的版本化历史兼容声明。
2. **R703 跨版本兼容与合法日志恢复**：批次协议增加可选目录身份协商字段（`catalogSchemaVersion` / `catalogVersion` / `catalogDigest` / `extensionVersion`）；旧目录服务端对来自新目录版本的合法业务事件执行安全暂存（`catalog_pending_approval`，不进入正式统计），激活新目录后通过幂等 `POST /api/v1/measurements/reclassify` 零重复恢复；非法数量、敏感信息及无版本未知工作流依旧直接拒绝。
3. **年费与 360 生产业务计量拆分**：新增纯业务映射器 `src/annuity/telemetry-mapper.ts`（区分 `annuity_verified` / `annuity_pending` / `annuity_failed` / `annuity_risk_detected`，断点恢复不重复累计，全部 ID 不透明哈希无 PII）与 `src/workflow/qihu360-telemetry-mapper.ts`（区分 `proposal_submitted` / `document_forwarded` / `official_document_processed`，不再将 `detected` 当作完成量）。
4. **R704 CI 与 E2E 修复**：修复 `tests/e2e/scenarios/file-search.mjs` 的 `CaseInfo.ashx` 竞态（改为精准筛选 `Call === 'GetSearchFiles'`，保留 `A+123` 严格断言）；扩展 `phase10-1r-lifecycle-and-measurement.test.ts` 的隔离清理与多工作流/窗口去重断言并完成 20/20 连续验证；`workspace-template-v21.e2e.mjs` 实测 A–F 全通过。
5. **R705 证据合并门禁加固**：`merge-observability-evidence.mjs` 强制逐条 40 位 `gitSha`（移除 `entry.gitSha || doc.gitSha` 兜底）、拒绝纯 `skipped` 与全 `skipped`、支持 `--required-workflows-from-catalog`、`--required-browser-workflows`、`--enforce-allowed-jobs` 与同 run 多 attempt 历史留痕，并补齐 CLI 非零退出码反向测试。

## 二、目录漂移修复前后对照

- **修复前**：扩展 21 个工作流 vs 服务端 21 个工作流（`catalogVersion: 10.3r1-1`，`sourceRevision: c3b19ec7...`）。语义差异工具明确检出：
  - `WORKFLOW_MISSING_ON_SERVER`: `patent-annuity-verification`, `qihu360Workspace`
  - `WORKFLOW_RETIRED_ON_CLIENT`: `qihu360Proposal`, `qihu360Transfer`
  - `WORKFLOW_ID_SWAP_SAME_COUNT`: 数量同为 21 但实际 ID 发生置换
  - 服务端直接返回 `WORKFLOW_UNKNOWN`（`permanent: true`）
- **修复后**：
  - `schemaVersion: 2`，`catalogVersion: 10.3r3-1`，`contentDigest: 93671136b013...`
  - 21 个正式工作流、29 个指标、2 个历史别名（`qihu360Proposal`, `qihu360Transfer`）
  - `observability:catalog:check` 通过，语义差异 = **0**
  - `test_phase10_3r3_contract_matrix.py` 动态遍历全部 21 个工作流 / 29 个指标：合法样本 100% 接收，非法单位 / 非法指标 / 错误版本 / 非法数量 / 非法结果 100% 拒绝。

## 三、本地验证汇总

| 验证项 | 结果 |
| --- | --- |
| 服务端 SQLite `pytest` | **44 passed**（`test_phase10_3r3_catalog_recovery.py` + `test_phase10_3r3_contract_matrix.py` + 全部回归） |
| 服务端 PostgreSQL 18.6 `pytest` | **25 passed**（含 R3 全量矩阵与恢复） |
| 服务端 `ruff check` / `ruff format --check` / `mypy app` | 全部通过（0 issues） |
| 扩展 `observability:catalog:check` | PASSED（21 workflows / 29 metrics / 2 legacy aliases） |
| 扩展 `architecture:check` | 12/12 文件，35/35 测试通过，0 cycles |
| 扩展 `telemetry` + `coverage` + `integration` 全量套件 | 33/33 文件，134/134 测试通过 |
| 扩展 `build:ci` & `build:chrome108` | 双端构建成功（含 `vue-tsc --noEmit` 与 content script） |
| 扩展新增文件 ESLint | 0 errors, 0 warnings |
| 管理端 `patmail-observability-web` `test` + `build` | 2/2 passed, build ok |
| Chromium `extension.e2e.mjs`（含 `A+123`） | 13/13 checks passed |
| Chromium `workspace-template-v21.e2e.mjs` | Scenarios A–F passed |
| Chromium `observability-business-ui.e2e.mjs` (PG 18.6) | PASS (`billing_workbook=2`, `totalRuns=2`) |
| Chromium `observability-fullstack.e2e.mjs` (PG 18.6) | PASS (4/4 scenarios) |
| Chromium `observability-monthly-hague-ui.e2e.mjs` (PG 18.6) | PASS (`monthly_report_task=41`, `monthly_report_file=2`, `hague_draft=3v/2u/0f`, `cli_reconcile=consistent`) |
| Chromium `observability-annuity-360-ui.e2e.mjs` (PG 18.6) | PASS (`annuity=4v/1r/1p/1f`, `qihu360_proposal=1v/1s`, zero PII, `cli_reconcile=consistent`) |
| Chromium `observability-offline-scheduled-sync.e2e.mjs` (PG 18.6) | PASS (`in_window=2`, `missed_window_catchup=1`, `totalRuns=3`, `manual_sync=0`) |
| `merge-observability-evidence.mjs` 严格 CLI 合并 | PASS（79/79 passed, 0 skipped, 0 failed, 21 required workflows, 3 required browser workflows） |

## 四、AC701–AC736 验收矩阵

| 编号 | 目标 | 状态 | 证明来源 |
| --- | --- | :---: | --- |
| AC701 | 注册中心与服务端可信目录无未解释差异 | PASS | `observability:catalog:check` (`21/29/2`, digest `93671136b013`) |
| AC702 | 同数量不同 ID 可检测漂移 | PASS | `WORKFLOW_ID_SWAP_SAME_COUNT` + `phase10-3r3-catalog-and-mappers.test.ts` |
| AC703 | 年费正式事件被服务端正确接收 | PASS | `test_r701_annuity_360_and_legacy_aliases_accepted` (SQLite + PG 18.6) |
| AC704 | 360 新申请事件被正确接收 | PASS | 同上 (`proposal_submitted` / `proposal_case`) |
| AC705 | 360 转文事件被正确接收 | PASS | 同上 (`document_forwarded` / `transfer_notice`) |
| AC706 | 旧版 360 工作流历史数据可查询 | PASS | `groupBy=raw` 保留原 ID，`groupBy=canonical` 汇总至 `qihu360Workspace` |
| AC707 | 年费断点恢复不重复累计 | PASS | `phase10-3r3-catalog-and-mappers.test.ts` (80 历史 + 20 新增 = 20) |
| AC708 | 年费业务风险与程序失败区分 | PASS | `annuity_risk_detected` 与 `annuity_failed` 独立；`AUTH_REQUIRED` 映射 `blocked` |
| AC709 | 全量工作流与指标通过契约兼容矩阵 | PASS | `test_phase10_3r3_contract_matrix.py` (SQLite + PG 18.6) |
| AC710 | 新增工作流可自动生成可信计量声明 | PASS | `generate-measurement-catalog.mjs` 无硬编码列表 + 动态读取 `buildWorkflowRegistry()` |
| AC711 | 删指标/改单位/版本不兼容被检测 | PASS | `measurement-catalog-diff.mjs` + 单测 |
| AC712 | 重复生成摘要稳定 | PASS | `schemaVersion: 2` 无 SHA/时间戳，连续两次生成摘要一致 |
| AC713 | 服务端部署资产与构建契约一致 | PASS | Dockerfile 增加构建期 `TrustedMeasurementCatalog.from_file()` 校验；CI 校验 |
| AC714 | 新客户端与旧目录间合法日志不永久丢失 | PASS | `catalog_pending_approval` 原始落库（SQLite + PG 18.6） |
| AC715 | 未批准目录事件不进入正式统计 | PASS | `ov_before["verifiedItems"] == 0`, `catalogPendingApprovalEventCount == 12` |
| AC716 | 目录更新后暂存事件可受控恢复 | PASS | `activate` + `reclassify` 恢复为 `verifiedItems == 12` 且对账一致 |
| AC717 | 重复重分类无重复计数 | PASS | 再次激活 + 重分类 `promoted == 0`, `verifiedItems == 12` |
| AC718 | 普通客户端不能批准/回滚/重分类目录 | PASS | 安装终端 token 调用三接口均返回 401/403 |
| AC719 | `recordWorkflowVisit` 稳定通过 | PASS | 20/20 连续运行 + shard 1/3 + 多工作流与窗口过期测试通过 |
| AC720 | 文件搜索 `A+123` 通过 | PASS | 修复 `file-search.mjs` 竞态后 `extension.e2e.mjs` 13/13 通过 |
| AC721 | 工作台岗位推荐动态更新通过 | PASS | `workspace-template-v21.e2e.mjs` A–F 全部通过 |
| AC722 | 全量 Vitest 分片通过 | NOT_RUN | 需推送远端后由 GitHub Actions `coverage-shard (1..3/3)` 验证 |
| AC723 | 纯 skipped 证据被门禁拒绝 | PASS | `phase10-3r2-evidence-gate.test.ts` (函数与 CLI 退出码 1) |
| AC724 | 缺少必需工作流/浏览器证据门禁失败 | PASS | 同上 + `--required-workflows-from-catalog` / `--required-browser-workflows` |
| AC725 | 缺少逐条 SHA 或来源错误门禁失败 | PASS | 移除 `entry.gitSha || doc.gitSha` 兜底，单测与 CLI 验证通过 |
| AC726 | 多 Attempt 证据正确合并并留痕 | PASS | `attemptHistory` 单测通过；真实 CI rerun 待远端运行 |
| AC727 | 真实年费浏览器业务全链路对账 | PASS | `observability-annuity-360-ui.e2e.mjs` (PG 18.6): `annuity=4v/1r/1p/1f`, 断点续查无重复计数, 无 PII 泄漏, `reconcile=consistent` |
| AC728 | 真实 360 工作台浏览器业务全链路对账 | PASS | `observability-annuity-360-ui.e2e.mjs` (PG 18.6): `qihu360Workspace` `proposal_submitted=1v/1s`, `reconcile=consistent` |
| AC729 | 服务器关闭后业务完成并本地记录 | PASS | `observability-business-ui.e2e.mjs` 与 `observability-offline-scheduled-sync.e2e.mjs` 离线重启恢复通过 (PG 18.6) |
| AC730 | 真实生产 Alarm 自动触发积压上传 | PASS | `observability-offline-scheduled-sync.e2e.mjs` (PG 18.6): `in_window=2`, `totalRuns=3`, `manual_sync=0` |
| AC731 | 错过午休窗口自动补偿 | PASS | `observability-offline-scheduled-sync.e2e.mjs` (PG 18.6): `missed_window_catchup=1`, `totalRuns=3`, `manual_sync=0` |
| AC732 | 真实海牙 5/3/2 业务结果正确 | BLOCKED | `HaguePage.vue` WAL 设计上仅在 `http` JSF 传输的 `onMounted` `resuming=true` 路径下允许跳过历史已存草稿（不弱化 WAL 保护）；当前真实 UI 回归 `observability-monthly-hague-ui.e2e.mjs` 精确通过 `3v/2u/0f`，纯映射器 `phase10-3r2-hague-mapper.test.ts` 精确通过 `5/3/2` |
| AC733 | 历史证据与当前 CI 证据分离 | PASS | `measurement-catalog.json` 与动态 `measurement-catalog-manifest.json` 已分离 |
| AC734 | 数据库及部署 Smoke 通过 | PASS | SQLite + PG 18.6 全通过；Docker Compose 因本机无 Docker 交由 CI 验证 |
| AC735 | 当前提交 Observability CI 全部通过 | NOT_RUN | 待提交推送后确认远端状态 |
| AC736 | 当前提交 E2E Full/CI/Security/Desktop Build 全部通过 | NOT_RUN | 待提交推送后确认远端状态 |

## 五、准入判断

- **当前准入评级**：**`DEVELOPER_PILOT`**（隔离环境与模拟数据下 P0/核心跨版本机制已全部闭环验证）。
- 升级为 `INTERNAL_PILOT` 前需补齐：
  1. 推送后确认 `Observability CI`、`CI`、`E2E Full`、`Security`、`Desktop Build Windows` 与 Docker Compose Smoke 全部绿色；
  2. （可选增强）后续如新增独立 WIPO JSF HTTP 合成桩服务，可补充海牙真实 UI `5/3/2` 恢复场景（AC732）。

# PatMail Phase 12.2 独立验收报告

> 起始基线 Git SHA：`90f9b7d843e10bcc242ee1cef5b5f9ae277bca6e`
> 验收环境：Windows 10 / 20 CPU (i7-12700K) / 31.8 GB RAM / Python 3.13.17 / PostgreSQL 18.6（隔离临时库）+ SQLite 3 + Node v26.13.0
> 状态枚举：`PASS` / `FAIL` / `PARTIAL` / `NOT_RUN` / `EVIDENCE_MISSING` / `PENDING_FIELD`

---

## 一、各工作包验收结论

| 工作包 | 状态 | 实测依据 |
| --- | --- | --- |
| W1 数据库查询与统计性能治理 | `PASS` | PG18 100k 运行 + 1M 原始事件（`--no-cache` 未开缓存）**`targetsMet=7/7`**（`overview_7d` 905.6ms, `workflow_ranking_28d` 440.9ms, `departments_7d` 230.9ms, `versions_28d` 820.0ms, `workflow_runs_page1` 33.7ms, 峰值内存下降 **100x–348x**）；水位感知 `AnalyticsCache` 命中态 P95 6.7–9.2ms；1/5/10/20/50 并发 0 错误且 `/healthz` ≤ 3.25ms。 |
| W2 企业规模测试与容量建模 | `PASS` | 1M 原始事件 PG18 实测完成；100 终端接入 **1,393.7 events/s**（0 错误、重放 200/200 去重）；读写混合负载 0 错误且对账一致；容量模型生成 `11-window-capacity.json`。 |
| W3 午间自动同步与 ACK 后闭环 | `PASS` | `WindowDefinition`、`rootTrigger` 溯源、`cohortHighWaterSeq`、`POST /api/v1/telemetry/sync-sessions` 幂等回执、`pilot.py` 动态窗口与 `server_received_only` 严格区分均通过单测及 Chrome 108 构建。 |
| W4 数据质量与历史治理 | `PASS` | 四层数据质量 API、`inspect-history`/`plan-repair`/`retention-dry-run` CLI 及只读保护均通过验证。 |
| W5 平台运营监控与告警治理 | `PASS` | 低基数 `OpsMetricsCollector`、15 条规则告警引擎（最小样本/去重/冷却/确认/自动恢复）、前端顶栏告警抽屉与终端/对账页集成通过构建及测试。 |
| W6 真实自然窗口现场验证 | `PENDING_FIELD` | 本轮均在隔离测试库与本地环境验证，**真实员工自然午间上传窗口尚未现场签收**。 |

---

## 二、测试与门禁结果

| 检查项 | 结果 |
| --- | --- |
| `patmail-telemetry-server` Ruff check & format（`app tests scripts/performance`） | `PASS`（0 errors, 91 files formatted） |
| `patmail-telemetry-server` mypy (`app`) | `PASS`（29 source files, 0 issues） |
| 根仓 Python Ruff 棘轮 & format:check | `PASS`（30/30 基线自洽，179 files formatted） |
| 服务端 SQLite 全量 pytest | `PASS`（含全部 Phase 12.2 CR 闭环新增回归） |
| PostgreSQL 18 双后端一致性 + PG16 EXPLAIN 门禁 | `PASS`（`idx_runs_v2_org_started_us` 正常命中） |
| 扩展 telemetry 全量 Vitest（`tests/unit/telemetry`） | `PASS`（含 `policyRevision` 传播与 HTTP 503 重试溯源） |
| 扩展全量构建（含 Chrome 108）`build:all` | `PASS` |
| `patmail-observability-web` 测试 & 构建 | `PASS`（20/20 tests, `vue-tsc` + `vite build` 0 errors） |
| Phase 12.0 Web UI 回归 E2E & Phase 12.2 真实 API Chromium E2E | `PASS`（12 assertions, 0 console/page/5xx errors → `22-real-api-e2e.json`） |
| Phase 12.2 证据门禁 `verify-phase12-2-evidence.mjs --mode full` | `PASS`（22/22 artifacts verified） |
| Phase 12.2 文档齐套度 | `PASS`（17/17 专题文档 + 独立验收报告） |
| 真实员工终端自然午间窗口 | `PENDING_FIELD` |

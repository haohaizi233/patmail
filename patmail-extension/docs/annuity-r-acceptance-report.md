# PatMail Annuity-R 验收与工程修复报告

- **起始基线 SHA**：`905e4ca78d3dea8cb9a8451d6775cc0e789cf1f2`（`main`）
- **修复范围**：Annuity-R（收口 `905e4ca` 独立验收报告中的 A01–A18 断言、3 条正控制与 S01–S07 静态发现）
- **边界声明**：本轮全部为纯只读 CNIPA/EASY 修复与本地合成/Mock 验证，**未**新增任何写接口、自动缴费或写回 EASY 逻辑，**未**访问真实生产账号或用户日常 Chrome，**未**修改 `patmail-telemetry-server`、`patmail-observability-web` 或桌面管理器。

## 1. 修前 / 修后复现对比

| 测试套件 | 修前（`905e4ca`） | 修后（Annuity-R） |
| --- | --- | --- |
| `tests/unit/qa142-acceptance.test.ts`（原样导入，零改动断言） | 3 PASS / 18 FAIL（exit 1） | **21/21 PASS** |
| 原有 4 个目标测试（`annuity-domain` / `cnipa-contract` / `cnipa-rate-limiter` / `annuity-batch-recovery`） | 42/42 PASS（exit 0） | **42/42 PASS** |
| 新增专项回归（`annuity-coverage-verdict` / `annuity-export-bytes` / `annuity-r-hardening`） | — | **21/21 PASS**（11 + 2 + 8） |
| 隔离浏览器合成 E2E（`tests/e2e/annuity-r-verification.e2e.mjs`） | — | **PASS**（0 越权外网请求） |

## 2. A01–A18 与 S01–S07 追踪矩阵

| ID | 级别 | 根因修复位置 | 验证测试 | 状态 |
| --- | --- | --- | --- | --- |
| 正控制 1–3 | — | 保留既有语义（`verdict.ts` 兼容纯单测直传） | `qa142-acceptance.test.ts:35-37` | PASS |
| A01 | P0 | `src/annuity/easy-source.ts` 拆分 `classifyEasyProcDisposition` 与支付事实，禁止 `_finishedYears` 覆写明确未缴 | `qa142-acceptance.test.ts:40`, `annuity-coverage-verdict.test.ts` | PASS |
| A02 | P0 | `src/annuity/easy-source.ts` `parseEasyPaymentStatus` 部分支付优先于通用「已缴」 | `qa142-acceptance.test.ts:41` | PASS |
| A03 | P1 | `src/annuity/easy-source.ts` 未识别状态保持 `UNKNOWN` | `qa142-acceptance.test.ts:42` | PASS |
| A04 | P0 | `src/annuity/easy-source.ts` `extractEasyNearestAnnualFee` fallback 排除已缴（即使无付款日期） | `qa142-acceptance.test.ts:43` | PASS |
| A05 | P0 | `src/cnipa/parsers.ts` `fyxx` 校验必需 `yingjiaofei` / `yijiaofei` 区块 | `qa142-acceptance.test.ts:44` | PASS |
| A06 | P0 | `src/cnipa/parsers.ts` 未知付款状态或坏行绝不判定为 `no_payable_record` | `qa142-acceptance.test.ts:45` | PASS |
| A07 | P0 | `src/cnipa/parsers.ts` `mapCpqueryPaymentStatus` 部分已缴优先 | `qa142-acceptance.test.ts:46` | PASS |
| A08 | P1 | `src/cnipa/parsers.ts` `parseCpqueryBasicInfo` 校验 `code === 200` 且禁止仅凭本地推断类型返回对象 | `qa142-acceptance.test.ts:47` | PASS |
| A09 | P0 | `src/annuity/verdict.ts` `deriveVerdict` 缺失应缴金额标 `NEEDS_REVIEW` | `qa142-acceptance.test.ts:48`, `annuity-export-bytes.test.ts` | PASS |
| A10 | P0 | `src/annuity/verdict.ts` `selectNearestPayableAnnualFee` 排除滞纳金/其他费用 | `qa142-acceptance.test.ts:49`, `annuity-export-bytes.test.ts` | PASS |
| A11 | P1 | `src/annuity/verdict.ts` 仅选 `UNPAID`/`PARTIALLY_PAID`，历史已缴独立 `selectLatestHistoricalPaidAnnualFee` | `qa142-acceptance.test.ts:50`, `annuity-export-bytes.test.ts` | PASS |
| A12 | P0 | `src/annuity/runner.ts` + `src/annuity/verdict.ts` R010 导出 `【待核查】` | `qa142-acceptance.test.ts:51-56` | PASS |
| A13 | P0 | `src/annuity/runner.ts` R010 落 `MANUAL_REVIEW_REQUIRED`（保留已证实 `OVERDUE`/`URGENT` 高危风险） | `qa142-acceptance.test.ts:57-60`, `annuity-r-hardening.test.ts` | PASS |
| A14 | P0 | `src/api/client.ts` `TableRows` 坏 JSON 第 1 页显式返回 `INVALID_RESPONSE` | `qa142-acceptance.test.ts:61-65` | PASS |
| A15 | P1 | `src/shared/message.ts` `isEasyCaseAnnuityResult` 逐元素有界校验 | `qa142-acceptance.test.ts:66` | PASS |
| A16 | P0 | `src/cnipa/rate-limiter.ts` 服务端 `Retry-After` 作为绝对下限不被 `maxBackoffMs` 截断 | `qa142-acceptance.test.ts:67` | PASS |
| A17 | P1 | `src/cnipa/rate-limiter.ts` FIFO 互斥序列化 `acquire()` 防同 tick 超发 | `qa142-acceptance.test.ts:68-83` | PASS |
| A18 | P0 | `src/cnipa/parsers.ts` `fjba` 坏行或 `total>0` 但无有效记录返回 `parse_error` | `qa142-acceptance.test.ts:84` | PASS |
| S01 | P0 | `src/api/client.ts` + `src/annuity/easy-fetcher.ts` 全分页、循环检测、页上限标 `PARTIAL` | `annuity-r-hardening.test.ts` | PASS |
| S02 | P0 | `src/annuity/easy-fetcher.ts` 每 `appNo × system × subquery` 独立 `SourceCoverageRecord` | `annuity-r-hardening.test.ts` | PASS |
| S03 | P0 | `src/annuity/reconciliation.ts` + `src/annuity/runner.ts` R009 阻断自动对账与身份自动回填、复合键去重 | `annuity-r-hardening.test.ts`, `annuity-domain.test.ts` | PASS |
| S04 | P1 | `src/annuity/fee-reduction-runner.ts` 可恢复分页任务、保留 pending、账号切换阻断 | `annuity-r-hardening.test.ts`, `annuity-r-verification.e2e.mjs` | PASS |
| S05 | P1 | `src/cnipa/scheduler.ts` + `src/background/cnipa-http.ts` delta-seconds/HTTP-date、共享冷却、长等待暂停 | `annuity-r-hardening.test.ts` | PASS |
| S06 | P1 | `src/annuity/telemetry-mapper.ts` + `src/annuity/store.ts` 账号隔离、配额错误显式提示、零 PII 泄漏 | `annuity-coverage-verdict.test.ts`, `annuity-export-bytes.test.ts`, `annuity-r-hardening.test.ts` | PASS |
| S07 | P1 | `src/annuity/verdict.ts` 单一事实源 `deriveCoverage` / `deriveVerdict` / `deriveTaskSummary` | `annuity-coverage-verdict.test.ts`, `annuity-export-bytes.test.ts`, `annuity-r-hardening.test.ts` | PASS |

## 3. 旧测试断言语义变更说明（R00.7）

1. `tests/unit/annuity-domain.test.ts`（一对多歧义 `ambiguous` 用例）：按 S03 要求，命中 `R009` 多案卷冲突后必须立即阻断自动费用合并与金额对账，因此将断言更新为验证 `R009 === true && R003 === false`，同时新增独立的单案卷匹配缺失 `R003 === true` 正向测试。
2. `tests/unit/annuity-domain.test.ts`（代理费 `agency` 用例）：原测试复用 `baseRow` 的 `payStatus: '未缴'` 并覆写 `payDate: '2026-12-20'`，按 R02.1 语义这属于来源状态矛盾。修正代理费用例为 `payStatus: '已缴'`，并新增断言验证 `payStatus: '未缴'` + `payDate: '2026-12-20'` 返回 `UNKNOWN` 且 `paymentStatusConflict === true`。

## 4. 本地验证门禁记录

| 命令 | 退出码 / 结果 |
| --- | --- |
| `pnpm --dir patmail-extension exec vitest run tests/unit/qa142-acceptance.test.ts ...`（8 文件） | exit 0，80/80 PASS |
| `pnpm --dir patmail-extension typecheck` | exit 0 |
| `pnpm --dir patmail-extension architecture:check` | exit 0（843 文件，2703 边，0 cycles，0 hard errors，20 文件 79/79 PASS） |
| `pnpm --dir patmail-extension build:ci` | exit 0 |
| `pnpm --dir patmail-extension build:chrome108` | exit 0 |
| `pnpm --dir patmail-extension verify:manifest` | exit 0 |
| `pnpm --dir patmail-extension verify:dist` | exit 0（653 文件，86.07 MB / 120.00 MB） |
| `pnpm --dir patmail-extension verify:chrome108` | exit 0（507 JS 文件，minimum_chrome_version=108） |
| `pnpm --dir patmail-extension observability:catalog:check` | exit 0（21 workflows, 29 metrics, 2 legacy aliases） |
| `pnpm --dir patmail-extension ocean:scan` / `ocean:check` | exit 0（2859 nodes, 9222 edges, 11415 evidence, 21 workflows, failedFiles=0, errors=[]） |
| `pnpm --dir patmail-extension ocean:layout` / `ocean:layout:check`（`--view business`） | exit 0（106 placements, 21 anchors, 9 clusters, 158 displayLinks, 0 unverifiedLinks, errors=[]） |
| `pnpm --dir patmail-extension test`（完整 Vitest 套件） | exit 0（522/522 files, 3,802/3,802 tests PASS） |
| `node patmail-extension/tests/e2e/annuity-r-verification.e2e.mjs` | exit 0（`ANNUITY_R_E2E_OK`, 0 forbidden external requests） |
| `pnpm --dir patmail-extension scan:secrets` | exit 0（0 errors） |

## 5. 未验证边界（待授权业务人员手工低量核对）

本轮严格遵循不访问真实日用浏览器与生产站点的约束，以下场景**尚未**在实站验证，不视为已生产签收：
1. 真实 CNIPA `cpquery` / `zlswfw` 登录态下已知结果的低量样本核对（正常未缴、已缴历史、部分已缴、滞纳金、无记录、已备案/无备案）。
2. 真实 EASY 大客户 / 中小客户账号下多页 `GetProcList` / `GetFeeListByCase` 及真实多案卷冲突样本核对。
3. 实际 Chrome 108 / 360 浏览器真机安装回归（本轮已完成 `build:chrome108` 与 `verify:chrome108` 静态兼容校验）。

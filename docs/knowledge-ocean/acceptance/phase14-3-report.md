# PatMail Phase 14.3 知识海洋 · 运行回放、失败定位和版本对照验收报告

## 1. 基线与逻辑提交链

- **任务参考基线**：`origin/main` = `cdcd017c176ca9e8fc91239d5a339f0b5ac16128`
- **接手前本地草稿头**：`96c51b811ab8250f9f3336ce923097dbce6f4bd2`
- **保留的用户未提交改动（16 个年费/CNIPA 文件，全程零触碰、零混入）**：
  - `patmail-extension/src/annuity/{easy-fetcher,export,fee-model,fee-reduction-runner,reconciliation,risk-rules,runner,store}.ts`
  - `patmail-extension/src/app/pages/PatentAnnuityWorkflowPage.vue`
  - `patmail-extension/src/background/cnipa-http.ts`
  - `patmail-extension/src/cnipa/{parsers,types}.ts`
  - `patmail-extension/tests/unit/{annuity-coverage-verdict,annuity-domain,annuity-export-bytes,cnipa-contract}.test.ts`
- **本轮逻辑提交链（14.2-R → 14.3-A → 14.3-B → 测试/CI → 文档 → CR 修复）**：
  1. `39e2c70d` `fix(ocean): harden bundle loader race invalidation and add O1-O6 qa-reaccept suite`
  2. `d6d4c161` `feat(ocean): default replay flag off and harden scoped readonly telemetry reader`
  3. `ef7f653a` `feat(ocean): add 4-stage timeline pipeline, checkpoints, WAL fidelity, and step-aligned comparator`
  4. `beaebc47` `feat(ocean): add sidebar run list, keyboard/Esc layers, hold preview, and step-aligned comparison UI`
  5. `6e642e0c` `test(ocean): complete T01-T12 replay tests, 20-round bench, and CI shard integration`
  6. `3ef9c4f1`（外部提交）`feat(annuity): add cancellation-aware prefetch, O(1) fee dedup, surcharge summary, and CNIPA parser hardening`
  7. `a223c03a`（外部提交）`fix(lint): remove unused vars and unnecessary type assertions blocking the ESLint ratchet`
  8. `4531f811` `docs(ocean): add Phase 14.3 event matrix and sanitized replay sample artifacts`
  9. `acbf8838` `docs(ocean): publish Phase 14.3 event matrix, perf samples, sanitized sample, and full acceptance report`
  10. `eca107a8` `fix(ocean): resolve repoRoot locally in replay benchmark script`
  11. `e8ea65c0` `fix(ocean): fix IDB run cursor boundary, run-switch races, chronological diff, and replay drawer evidence`
  12. `812e3354` `fix(ocean): harden replay timeline diff ordering, E2E evidence, and T-series regression coverage`
  13. `708f1b94` `fix(tests): stub knowledge-ocean-runtime-replay script in e2e-shards sandbox`
  14. `959d712d` `chore(observability): refresh benchmark and adapter verification artifacts`
  15. 本报告提交：`docs(ocean): record Phase 14.3 CR fixes and final verification results`

## 2. 14.2-R 加载一致性（O1–O6）

在共用纯校验器 [ocean-bundle-validator.mjs](file:///d:/Users/Administrator/Desktop/插件/patmail-extension/src/knowledge-ocean/ocean-bundle-validator.mjs) 与浏览器加载器 [ocean-bundle-loader.ts](file:///d:/Users/Administrator/Desktop/插件/patmail-extension/src/knowledge-ocean/ocean-bundle-loader.ts) 中加固：

- `clearCache(view?)` 同步递增 `requestSeqByView`，阻断清理前的在途响应回写缓存或 `lastValid`。
- `STALE_REQUEST` 与 `ABORTED` 明确 `rolledBack: false`、`fallbackBundle: null`，不产生虚假回退提示。
- [qa-reaccept.test.ts](file:///d:/Users/Administrator/Desktop/插件/patmail-extension/tests/unit/qa-reaccept.test.ts) 覆盖 O1–O6（含真实 `dist/assets/knowledge-ocean/` 集成校验）：**7/7 PASS**。

| 用例 | 结果 | 依据 |
| --- | --- | --- |
| O1 合法 v2 包连续读取两次（首次校验、二次命中缓存） | **PASS** | `qa-reaccept.test.ts` |
| O2 缓存后保持 `contentId` 替换摘要 -> 拒绝且不返回缓存成功 | **PASS** | 浏览器与 Node 双端断言 |
| O3 首次缺 `projectionDigest` / `geometryDigest` / `layoutDigest` | **PASS** | `INVALID_GENERATION_POINTER` |
| O4 请求/指针为 `engineering`，实际清单为 `business` | **PASS** | `VIEW_MISMATCH`，零跨视图兜底 |
| O5 同视图可控 Promise A/B 乱序 + 后续坏包 -> 保持 B | **PASS** | `STALE_REQUEST`，仅回退 B |
| O6 `clearCache()` / `AbortController` 期间迟到响应 | **PASS** | 无缓存/UI/`lastValid` 污染 |

## 3. T01–T12 验证矩阵

| 编号 | 验证项 | 状态 | 关键证据 / 命令 |
| --- | --- | --- | --- |
| T01 | O1–O6（Node 与浏览器读取器） | **PASS** | `vitest run tests/unit/qa-reaccept.test.ts -t "generation coherence"` → 7/7 PASS, exit 0 |
| T02 | 真实采集链路（`executeWorkflowAction` → `observer` → `TelemetryClient` → IDB → `createOceanRuntimeReader`） | **PASS** | `knowledge-ocean-runtime-replay.test.ts`，样例见 [phase14-3-sanitized-sample.json](file:///d:/Users/Administrator/Desktop/插件/docs/knowledge-ocean/acceptance/phase14-3-sanitized-sample.json) |
| T03 | A/B 同 `runId` 隔离、同账号两终端同 `runId` 分离、A→B→A 延迟响应丢弃 | **PASS** | 单测 + 双目标 E2E（`runCount === 3`） |
| T04 | 重复、同 ID 冲突、乱序、时钟逆序、并发重叠、孤立 span、缺终态、>200 条分页 + `snapshotMaxSeq` | **PASS** | 单测断言全部通过 |
| T05 | 失败后重试恢复 + WAL `intent_persisted` / `dispatched` / `receipt_received`（未确认）/ `verified` | **PASS** | `wal.receipt.received` 严格标 `writeConfirmed: false` |
| T06 | 海牙条件未发生不点亮、PDF.js 按 owner 隔离、无版本退化 `version_unknown` | **PASS** | 单测 + 矩阵 [phase14-3-event-matrix.md](file:///d:/Users/Administrator/Desktop/插件/docs/knowledge-ocean/acceptance/phase14-3-event-matrix.md) |
| T07 | 64 步检查点随机 seek 等价、快捷键/输入框忽略、分层 `Esc`、按住预览恢复、2D 切换、退出恢复 | **PASS** | 单测 + 双目标 E2E |
| T08 | 回放零副作用（IDB 快照无变更、外网/遥测上传/业务/WAL 写入均为 0） | **PASS** | 单测 + E2E `forbidden=0` |
| T09 | 默认关闭开关、显式开启/关闭、`collection_disabled`/`unauthenticated`/`conflict`/空态 | **PASS** | 默认无 `[data-testid="ko-enter-replay"]`，显式开启后可进入 |
| T10 | 同工作流跨版本、缺版本、按稳定 `stepKey + attemptOrdinal` 对齐（非数组下标） | **PASS** | `onlyInBase`/`onlyInOther`/`commonSteps`/`firstDifference` + 非因果声明 |
| T11 | 500 次切换、20 次进出、1 万条合成事件（检查点 seek P95 ≤ 100ms） | **PASS** | `layoutSolveCount === 0`，10k seek PASS |
| T12 | 现代 `dist/` 与 `dist-chrome108/` 构建校验 + 隔离浏览器 E2E（已接入 `run-e2e.mjs` `full` 与 `chrome108` 分片） | **PASS** | 见下表（物理 360/Chrome 108 硬件真机为 **NOT RUN**） |

## 4. 命令与退出码记录（`patmail-extension/` 目录执行）

| 命令 | 退出码 / 结果 |
| --- | --- |
| `pnpm architecture:check` | **exit 0**（857 files, 2,743 edges, 0 cycles, 21/21 arch tests / 89/89 passed） |
| `pnpm observability:catalog:check` | **exit 0**（21 workflows, 29 metrics, 2 legacy aliases, digest `b08edec0891b`） |
| `pnpm typecheck` | **exit 0** |
| `pnpm format:check` | **exit 0** |
| `pnpm exec eslint <9 个 Phase 14.3 文件>` | **exit 0**（0 errors, 0 warnings） |
| `pnpm exec vitest run tests/unit/knowledge-ocean` | **exit 0**（12/12 passed） |
| `$env:SME_SNAPSHOT_STUB='1'; pnpm build:ci` | **exit 0** |
| `pnpm verify:dist` | **exit 0** |
| `pnpm exec vitest run tests/unit/qa-reaccept.test.ts -t "generation coherence"` | **exit 0**（7/7 passed） |
| `$env:SME_SNAPSHOT_STUB='1'; pnpm build:chrome108` | **exit 0** |
| `pnpm verify:chrome108` | **exit 0**（509 JS files） |
| `node scripts/ci/run-e2e.mjs knowledge-ocean-explorer` | **exit 0**（`coldEnterMs=2850 workflows=21 externalRequests=0`） |
| `node scripts/ci/run-e2e.mjs knowledge-ocean-runtime-replay` | **exit 0**（CR 后：`coldEnterMs=1296.73 warmP50=1589.71 warmP95=1642.55 warmMax=1668.44 semP95=66.82 forbidden=0`，含 `1920×1080` 工程视图 `overlapLabelCount=0`） |
| `$env:PATMAIL_BUILD_TARGET='chrome108'; $env:PATMAIL_CHROME108_COMPAT_SHIM='1'; node scripts/ci/run-e2e.mjs knowledge-ocean-runtime-replay` | **exit 0**（CR 后：`coldEnterMs=1029.16 warmP50=580.97 warmP95=657.06 warmMax=663.91 semP95=84.58 forbidden=0`） |
| `pnpm docs:check` | **exit 0**（0 errors） |
| `pnpm scan:secrets` | **exit 0**（0 errors） |
| `pnpm exec vitest run tests/integration/e2e-shards.test.ts tests/unit/qa-reaccept.test.ts tests/unit/knowledge-ocean` | **exit 0**（CR 后 4 files, 24/24 passed） |

## 4.1 全面 CR（CR-01 ~ CR-08）修复与验证汇总

| 编号 | 问题描述 | 修复提交 | 状态 |
| --- | --- | --- | --- |
| CR-01 | `e2e-shards.test.ts` 缺少 `knowledge-ocean-runtime-replay` 脚本桩导致 CI 失败 | `708f1b94` | **PASS** |
| CR-02 | T02 单测每次运行写入已跟踪的 `phase14-3-sanitized-sample.json` | `812e3354` | **PASS** |
| CR-03 | `listAuthorizedWorkflowRunsPage` 反向游标在 `pageSize` 边界处跳过一条记录 | `e8ea65c0` + `812e3354` | **PASS** |
| CR-04 | `compareRuntimeTimelines` 按字母序而非时间序计算 `firstDifference` | `e8ea65c0` + `812e3354` | **PASS** |
| CR-05 | `mapSingleStep` 未拦截 `step.buildId` 与 `bundle.manifest.buildId` 不一致 | `e8ea65c0` + `812e3354` | **PASS** |
| CR-06 | `loadSelectedRunTimeline` 主/对比通道共享 `replayAbort` 缺少竞态防护 | `e8ea65c0` | **PASS** |
| CR-07 | 侧栏/证据抽屉/对比面板/标签后缀/1920×1080 工程视图回放覆盖补全 | `e8ea65c0` + `812e3354` | **PASS** |
| CR-08 | 验收报告提交链与 CR 验证记录同步更新 | 本提交 | **PASS** |

## 4.2 独立复验包（`PatMail-Phase14.3-d87e8d75-repro.zip`）CR-09 ~ CR-16 修复与验证汇总

| 编号 | 问题描述 | 修复文件 | 状态 |
| --- | --- | --- | --- |
| CR-09 | `listAuthorizedRunEventsPage` 在 `afterSequence === snapshotMaxSeq`（精确 250 / 500 条）时触发 `IDBKeyRange.bound` DataError | `indexed-db.ts` | **PASS** |
| CR-10 | `listAuthorizedRunEventsPage` / `listAuthorizedWorkflowRunsPage` `maxScanRecords` 边界 off-by-one 跳过边界匹配记录 | `indexed-db.ts` | **PASS** |
| CR-11 | 交错运行的 `runId` 跨默认运行列表分页重复出现，或新 `TelemetryOutboxStore` 实例翻页重复 | `indexed-db.ts` | **PASS** |
| CR-12 | `ocean-runtime-reader.ts` 预中止 `AbortSignal` 仍命中缓存，且跨页 `truncated` 误锁存 | `ocean-runtime-reader.ts` | **PASS** |
| CR-13 | `business.item.*` 显式 `measurementVersion` 不匹配时错误回退到旧版本计量节点 | `ocean-runtime-timeline.mjs` / `ocean-domain-view.d.mts` | **PASS** |
| CR-14 | 仅终态且无显式 `durationMs` 的运行伪造 `0ms` 耗时差；缺 `outcome` 的 `cancelled`/`interrupted`/`blocked`/`partially_completed` 误判为 `success` | `ocean-runtime-timeline.mjs` / `indexed-db.ts` | **PASS** |
| CR-15 | 探索器空刷新 / 错误刷新保留旧选择、旧对比面板与旧高亮覆盖层，且支持自对比 | `KnowledgeOceanExplorer.vue` | **PASS** |
| CR-16 | `A09` 与 `e2e-shards.test.ts` 超时加固及 `setup-playwright-chromium` `apt-get` dpkg 锁超时重试 | `knowledge-ocean-layout.test.ts` / `e2e-shards.test.ts` / `action.yml` | **PASS** |

复验命令与最新结果（`patmail-extension/`）：

- `qa143.test.ts`（原包独立复验，用完已移除）：**17/17 PASS**（1.59s，exit 0）。
- `browser.mjs`（原包独立复验，Windows 适配 `path.sep` 后运行）：`after empty refresh` 清空 `selectedRunKey`/`compareRunKey`/`comparisonAvailable`/`observedNodeIds`/`failedNodeIds` 且 `old compare visible false` / `old TIMEOUT visible false`；`browser exact 250` 状态 `ready`/`authorized`/`runStatus: 'success'`/`external []`（exit 0）。
- `pnpm build:ci` + `pnpm verify:dist` + `pnpm build:chrome108` + `pnpm verify:chrome108`：**exit 0**（509 个 JS 文件校验通过）。
- `pnpm exec vitest run tests/unit/knowledge-ocean tests/unit/qa-reaccept.test.ts tests/integration/e2e-shards.test.ts`：**4 files / 39 tests PASS**（exit 0）。
- `pnpm architecture:check`：**exit 0**（857 files, 2,745 edges, 0 cycles, 21/21 arch tests / 89/89 passed）。
- `node scripts/ci/run-e2e.mjs knowledge-ocean-runtime-replay`（含空刷新清空断言与精确 250 边界断言）：**exit 0**（`coldEnterMs=1102.91 warmP50=2127.25 warmP95=6340.48 warmMax=9340.58 semP95=73.75 forbidden=0`）。
- `$env:PATMAIL_BUILD_TARGET='chrome108'; $env:PATMAIL_CHROME108_COMPAT_SHIM='1'; node scripts/ci/run-e2e.mjs knowledge-ocean-runtime-replay`：**exit 0**（`coldEnterMs=1017.22 warmP50=2524.77 warmP95=3623.15 warmMax=4286.52 semP95=81.86 forbidden=0`）。
- 二轮 CR 加固已覆盖：IDB `pruneAcknowledged` / soft-limit 裁剪 / 隔离恢复后清理 `replayRunsSeenAboveCache` 及空白 `outcome.status` trim 回退；探索器对比失败同步清 `replayCompareRunKey`、“加载更多”鉴权/冲突/禁用立即清空、追加分页去重、侧栏警告色分级；`setup-playwright-chromium` `timeout 240` + `DPkg::Lock::Timeout "90"` + `dpkg --configure -a` 重试；用例 H 绝对路径解耦与用例 J 空白 `outcome.status` 断言。
- 遥测全量回归 `pnpm exec vitest run tests/unit/telemetry tests/integration/telemetry-e2e-runtime.test.ts`：**57 files / 331 tests PASS**（exit 0）。

## 5. 20 轮独立冷启动 / 热重进 / 语义交互性能实测（nearest-rank：`ceil(n×p)−1`）

> **环境声明**：`win32 10.0.19045 x64` · Node `v26.13.0` · Chromium `159.0.8154.6` · `ANGLE (SwiftShader Device (Subzero))` **软件渲染**（不等同于真机 GPU 成绩）。原始 20 样本数组完整保存在 [phase14-3-perf-samples.json](file:///d:/Users/Administrator/Desktop/插件/docs/knowledge-ocean/acceptance/phase14-3-perf-samples.json)。

| 指标（终点：首帧可交互，无固定等待） | 样本数 | P50 | P95 | Max | 预算对照 |
| --- | ---: | ---: | ---: | ---: | --- |
| 独立冷启动首帧（`coldStartFirstInteractiveMs`） | 20 | `863.05 ms` | `1,193.69 ms` | `1,274.90 ms` | 基线记录 |
| 同页热重进首帧（`warmReenterFirstInteractiveMs`） | 20 | `519.82 ms` | `607.08 ms` | `809.43 ms` | 基线记录 |
| 纯语义回放交互（`semanticReplayInteractionMs`） | 20 | `33.97 ms` | `62.25 ms` | `124.31 ms` | **P95 ≤ 100 ms（PASS）** |

## 6. 诚实的 NOT RUN 边界与回滚说明

- **NOT RUN**：
  - 物理 Chrome 108 / 360 浏览器硬件 GPU 终端真机回归（当前通过 `build:chrome108` + `verify:chrome108` + Chromium `PATMAIL_CHROME108_COMPAT_SHIM=1` 隔离 E2E 模拟覆盖）。
  - 连接真实生产账号 / 日用 Chrome 浏览器采样（严格遵守隔离安全规则）。
- **回滚与默认安全开关**：
  - 运行回放**默认关闭**（`KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED = false`），未显式开启时零 IDB 读取、零 UI 入口。
  - 运行时强制关闭（免发版）：`localStorage.setItem('patmail.knowledgeOcean.runtimeReplay.disabled', '1')`。
  - 显式开启（验收/内部试用）：`localStorage.setItem('patmail.knowledgeOcean.runtimeReplay.enabled', '1')`。
  - 代码级回滚：按顺序 `git revert` 提交 `6e642e0c` → `beaebc47` → `ef7f653a` → `d6d4c161` → `39e2c70d`。

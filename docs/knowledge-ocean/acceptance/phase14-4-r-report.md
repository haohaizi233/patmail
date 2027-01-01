# PatMail 知识海洋 · Phase 14.4-R 验收报告

> **日期**：2027-01-01  
> **参考仓库**：`haohaizi233/patmail`  
> **修复区间**：`B = 3e95e5a9b9b5706612f74a70ff73c6e76d68cb04` → `H_code = a544d1fc6dbaa7e00bb2b9cd677edb18ab0811ac`  
> **环境**：Windows x64（PowerShell 5.1）· Node `process.version`（本地 LTS）· Playwright Chromium `159.0.8154.6`（SwiftShader 软件 WebGL）

## 01　固定版本与提交序列

| 代号 | 提交 SHA | 说明 |
|---|---|---|
| `D` | `d87e8d75218b051212586117c7c7fa44a7457722` | Phase 14.3 基线（2928 节点 / 9434 边 / 11641 证据） |
| `A` | `a53b8db8c4d4d244fe644a198b5c6d41f94ab852` | Phase 14.3-R（2928 节点 / 9434 边 / 11643 证据） |
| `B` | `3e95e5a9b9b5706612f74a70ff73c6e76d68cb04` | Phase 14.4 修复前基线（2942 节点 / 9468 边 / 11679 证据） |
| `R1` | `e0fcac42` | 规则排除与覆盖缺口分离 + `excludedChanges` + `seedAccounting` + 逐工作流 `side` 诚实性 |
| `R2` | `a74d7860` | 全入口快照校验（`asset`/`compare`/`verify`/API）+ 独立内部一致性核验 |
| `R3` | `d59f8fe6` | `impact-summary` schema v2 强来源绑定 + 同文件系统双视图原子发布 + UTF-8 字节上限 |
| `R4` (`H_code`) | `a544d1fc6dbaa7e00bb2b9cd677edb18ab0811ac` | 「本次变更」6 种中文状态、中文标签、13+ 原因截断说明、复制门禁、8 场景 E2E 与契约更新 |

快照 `H_code`（`artifacts/knowledge-ocean`）：`2944` 节点 / `9472` 边 / `11681` 证据 / `110` 诊断 / `contentDigest = 1d76da825f6e3c0af17a98de0e62c40694e43e06f5f04a7c0decf72ec42ef13a`。

## 02　C0–C6 与 B → H 复验对比

| 编号 | 输入 | 修复前（基线 `B`） | 修复后（`H_code`） | 结论 |
|---|---|---|---|---|
| `C0` | `D → A` | `compare=0`, `verify=0`（24 文件 / 14 种子 / 19 工作流） | `compare=0`, `verify=0`, `strict=0`, `strict_verify=0`（`digest=ad22f163993a`，24 文件 / 14 种子 / 19 工作流 / 0 排除 / 0 缺口） | PASS |
| `C1` | `A → B`（普通 & `--strict-complete`） | `compare=0`, `strict=0`, **`verify=3`**（12 条 `DISHONEST_COMPLETE_COVERAGE`） | `compare=0`, `verify=0`, `strict=0`, `strict_verify=0`（`digest=9ece8b952489`，47 文件 / 57 种子 / 0 工作流 / **12 排除** / 0 缺口） | PASS |
| `C2` | 在 `B` 构建器传入已核验的 `D → A` 报告 | 双视图均打包并改标新图谱 ID | 拒绝发布（退出码 `1`，`IMPACT_REPORT_HEAD_SOURCE_MISMATCH`），旧代 `current.json` SHA-256 不变 | PASS |
| `C3` | 在 `B` 构建器传入修复前 `verify=3` 的 `A → B` 报告 | 双视图均打包成功 | 拒绝发布（退出码 `1`，`IMPACT_REPORT_VERIFY_FAILED` / `DISHONEST_COMPLETE_COVERAGE`），旧代指针不变 | PASS |
| `C4` | 损坏快照（移除 PDF.js 3 条入边，保留原 manifest） | **`asset=0`**（误报完整 / 0 引用），`compare=2` | `asset=2`（`HEAD_MANIFEST_COUNTS_MISMATCH` + `HEAD_DIGEST_MISMATCH`），`compare=2`，`verify=3`（`HEAD_SNAPSHOT_INVALID:*`） | PASS |
| `C5` | 6 类受控负例（原摘要 & 重算摘要）+ 同图不同提交 | 全部被误接受 | 原摘要全部触发 `REPORT_DIGEST_MISMATCH` + 结构错误；重算摘要全部触发对应结构错误码；无快照 `verify` 明确标注 `verificationScope: "structure_and_digest_only"` | PASS |
| `C6` | `B → B` 无差异 | `compare=0`, `verify=0` | `compare=0`, `verify=0`, `strict=0`, `strict_verify=0`（`digest=d7a106e5911c`，0 文件 / 0 种子 / 0 工作流） | PASS |
| `B → H` | `3e95e5a9 → a544d1fc` | — | `compare=0`, `verify=0`, `strict=0`, `strict_verify=0`（`digest=a901e45520b4`，19 文件 / 10 种子 / 0 工作流 / 2 排除 / 0 缺口） | PASS |

### A → B 的 12 个规则排除项明细（`totalSeeds=57`：`analyzedZeroCredible=45` + `excludedByRule=9` + `excludedTypeOnly=3`）

| 边类型 | 处置 | 侧 | 边 ID | 说明 |
|---|---|---|---|---|
| `contains` | `excluded_non_traversable` | `head` | `edge:contains:module:src/knowledge-ocean/explorer-gate.ts->symbol:src/knowledge-ocean/explorer-gate.ts#isKnowledgeOceanChangeSummaryEnabled` | 结构/元数据边不进入运行时调用依赖通路 |
| `contains` | `excluded_non_traversable` | `head` | `edge:contains:module:src/knowledge-ocean/explorer-gate.ts->symbol:src/knowledge-ocean/explorer-gate.ts#isKnowledgeOceanImpactAnalysisEnabled` | 结构/元数据边不进入运行时调用依赖通路 |
| `contains` | `excluded_non_traversable` | `head` | `edge:contains:module:src/knowledge-ocean/ocean-impact-summary-loader.ts->symbol:src/knowledge-ocean/ocean-impact-summary-loader.ts#createOceanImpactSummaryLoader` | 结构/元数据边不进入运行时调用依赖通路 |
| `contains` | `excluded_non_traversable` | `head` | `edge:contains:module:src/knowledge-ocean/ocean-impact-view.mjs->symbol:src/knowledge-ocean/ocean-impact-view.mjs#deriveAssetImpactDetail` | 结构/元数据边不进入运行时调用依赖通路 |
| `contains` | `excluded_non_traversable` | `head` | `edge:contains:module:src/knowledge-ocean/ocean-impact-view.mjs->symbol:src/knowledge-ocean/ocean-impact-view.mjs#formatDesensitizedRegressionSummaryText` | 结构/元数据边不进入运行时调用依赖通路 |
| `contains` | `excluded_non_traversable` | `head` | `edge:contains:module:src/knowledge-ocean/ocean-impact-view.mjs->symbol:src/knowledge-ocean/ocean-impact-view.mjs#searchOceanAssetsRanked` | 结构/元数据边不进入运行时调用依赖通路 |
| `contains` | `excluded_non_traversable` | `head` | `edge:contains:module:src/knowledge-ocean/ocean-impact-view.mjs->symbol:src/knowledge-ocean/ocean-impact-view.mjs#validateImpactSummaryPayload` | 结构/元数据边不进入运行时调用依赖通路 |
| `contains` | `excluded_non_traversable` | `head` | `edge:contains:module:src/knowledge-ocean/ocean-impact-view.mjs->symbol:src/knowledge-ocean/ocean-impact-view.mjs#verifyImpactSummaryDigestAsync` | 结构/元数据边不进入运行时调用依赖通路 |
| `contains` | `excluded_non_traversable` | `head` | `edge:contains:module:src/knowledge-ocean/ocean-replay-pagination.ts->symbol:src/knowledge-ocean/ocean-replay-pagination.ts#fetchSparseReplayRunsBatch` | 结构/元数据边不进入运行时调用依赖通路 |
| `importsType` | `excluded_type_only` | `head` | `edge:importsType:module:src/app/components/knowledge-ocean/KnowledgeOceanExplorer.vue->module:src/knowledge-ocean/ocean-bundle-loader.ts` | 纯类型导入，默认不纳入运行时影响（可选 `--include-types`） |
| `importsType` | `excluded_type_only` | `head` | `edge:importsType:module:src/app/components/knowledge-ocean/KnowledgeOceanImpactDrawer.vue->module:src/knowledge-ocean/ocean-impact-view.mjs` | 纯类型导入，默认不纳入运行时影响（可选 `--include-types`） |
| `importsType` | `excluded_type_only` | `head` | `edge:importsType:module:src/knowledge-ocean/ocean-impact-summary-loader.ts->module:src/knowledge-ocean/ocean-bundle-loader.ts` | 纯类型导入，默认不纳入运行时影响（可选 `--include-types`） |

## 03　构建原子性与指针校验（R3）

- 干净构建（无 `--impact-summary`）退出码 `0`：
  - `business/current.json` SHA-256（前后不变）：`83AA3A9F34F7DB5A0B967C4A58FBAC132F3ACC111AFCA42F091A32E9697768B7`
  - `engineering/current.json` SHA-256（前后不变）：`39AEFD23DF3FE45BD7FFB6A403F5D0AE1DCF805DD0ED37ACE507B8BA266126AE`
- 错代 `D → A` 报告：退出码 `1`（`IMPACT_REPORT_HEAD_SOURCE_MISMATCH`），双视图指针哈希完全不变。
- 修复前无效 `A → B` 报告：退出码 `1`（`IMPACT_REPORT_VERIFY_FAILED` / `DISHONEST_COMPLETE_COVERAGE`），双视图指针哈希完全不变。
- 递归扫描 `dist/**/*.js` 与 `dist-chrome108/**/*.js` 的测试钩子（`__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__` / `configureReplayReaderForTest`）：**0 命中**。

## 04　主要错误码对照表

| 错误码 | 触发场景 |
|---|---|
| `SNAPSHOT_VALIDATION_FAILED` / `HEAD_SNAPSHOT_INVALID:*` | 损坏快照（计数/摘要/引用不闭合）被 `asset`/`compare`/`verify` 拒绝 |
| `REPORT_DIGEST_MISMATCH` | 报告字节内容被篡改且未重算摘要 |
| `EMPTY_WORKFLOW_REASONS` / `INVALID_WORKFLOW_REASON_SEED` / `CROSS_OWNER_REASON_BORROWED` | 报告内部原因清单为空、引用不存在种子或跨所有者借用 |
| `FILE_TOTAL_MISMATCH` / `HEAD_COMMIT_MISMATCH` / `MISSING_BY_WORKFLOW` | 文件总数矛盾、提交来源不匹配或缺少 `byWorkflow` |
| `WITNESS_MISSING_CALLSITE_EDGE` | 调用点变更证明未包含对应调用边 |
| `IMPACT_REPORT_HEAD_SOURCE_MISMATCH` / `IMPACT_REPORT_MISSING_BASE_SNAPSHOT` | 构建期拒绝错代报告或缺少 `--base-snapshot` 的跨提交报告 |
| `SUMMARY_SCHEMA_UNSUPPORTED` / `SUMMARY_UNKNOWN_FIELD` / `SUMMARY_DEPTH_EXCEEDED` | 摘要 schema v1 旧版、未知字段或嵌套超深 |
| `SUMMARY_SIZE_EXCEEDED` / `SUMMARY_HEAD_COMMIT_MISMATCH` | 摘要 UTF-8 字节数越界（含多字节中文/表情）或完整 `headCommit` 不匹配 |

## 05　端到端与性能验证（SwiftShader 软件 WebGL）

### 6 套顺序 E2E（全部通过，0 外部请求，0 页面错误）

| 套件 | 目标 | 关键结果 | 状态 |
|---|---|---|---|
| `knowledge-ocean-explorer.e2e.mjs` | `default` | `coldEnterMs=1569`, `workflows=21`, `externalRequests=0` | PASS |
| `knowledge-ocean-impact.e2e.mjs` | `default` | `scenarios=8/8`, 真实 DOM 按住/释放 `1↔3`, `sync500Ms=710.5`, `frame500Ms=146699.8` | PASS |
| `knowledge-ocean-runtime-replay.e2e.mjs` | `default` (`dist-e2e`) | `coldEnterMs=1125.12`, `warmP50=1900.43`, `warmP95=2019.55`, `forbidden=0` | PASS |
| `knowledge-ocean-explorer.e2e.mjs` | `chrome108` | `coldEnterMs=1365`, `workflows=21`, `externalRequests=0` | PASS |
| `knowledge-ocean-impact.e2e.mjs` | `chrome108` | `scenarios=8/8`, 真实 DOM 按住/释放 `1↔3`, `sync500Ms=549.06`, `frame500Ms=128521.3` | PASS |
| `knowledge-ocean-runtime-replay.e2e.mjs` | `chrome108` (`dist-e2e-chrome108`) | `coldEnterMs=923.84`, `warmP50=1591.5`, `warmP95=1629.69`, `forbidden=0` | PASS |

### 500 次交互与 20 轮冷/热进入性能样本

- **500 次逐帧确认（`default` 与 `chrome108`）**：`resources: 178 → 178`（`max=178`）、`solves: 0`、`links: 3 → 3`、`canvases: 1 → 1`。
- **`default` 样本（Chromium `159.0.8154.6`）**：
  - `searchMs=22.954`, `proofMs=345.946`, `sync500Ms=710.5`, `frame500Ms=146699.8`
  - `coldEnter`: P50=`467.284ms`, P95=`512.547ms`, max=`533.91ms`  
    `[502.431, 509.713, 436.514, 384.498, 474.077, 462.618, 497.515, 444.237, 457.755, 474.551, 495.412, 414.324, 512.547, 473.065, 467.284, 533.91, 452.488, 377.194, 467.479, 400.424]`
  - `warmReenter`: P50=`728.741ms`, P95=`969.563ms`, max=`1869.58ms`  
    `[348.382, 864.91, 949.547, 373.9, 897.372, 774.925, 728.741, 462.89, 887.491, 950.31, 574.36, 364.278, 931.009, 782.024, 434.984, 596.984, 969.563, 567.139, 459.07, 1869.58]`
- **`chrome108` 样本（Chromium `159.0.8154.6`）**：
  - `searchMs=37.197`, `proofMs=295.138`, `sync500Ms=549.06`, `frame500Ms=128521.3`
  - `coldEnter`: P50=`451.168ms`, P95=`564.242ms`, max=`6240.926ms`  
    `[442.372, 425.083, 457.903, 411.832, 494.38, 446.309, 440.383, 451.168, 450.994, 495.779, 564.242, 467.429, 475.845, 432.914, 6240.926, 501.37, 417.725, 461.418, 432.079, 470.739]`
  - `warmReenter`: P50=`515.864ms`, P95=`692.861ms`, max=`696.134ms`  
    `[263.807, 692.861, 668.879, 346.494, 539.069, 356.581, 690.756, 550.035, 644.912, 459.771, 515.864, 441.54, 345.884, 677.72, 348.536, 692.231, 358.527, 696.134, 675.019, 354.753]`

## 06　验收状态总表（PASS / FAIL / SKIP / NOT RUN）

| 检查项 | 结果 |
|---|---|
| `observability:catalog:check`（21 workflows / 29 metrics） | PASS |
| `ocean:scan` / `ocean:check` / `architecture:check`（24 files / 106 tests） | PASS |
| `typecheck` / `lint`（0 errors, 0 warnings）/ `format:check` / `scan:secrets`（0 errors） | PASS |
| `build:ci` / `verify:dist` / `build:chrome108` / `verify:chrome108` / `build:e2e` / `build:e2e:chrome108` | PASS |
| `vitest`（`knowledge-ocean` + `qa-reaccept` + `e2e-shards`：5 files / 49 tests；`telemetry`：57 files / 331 tests） | PASS |
| 6 套顺序 E2E（含 8 场景摘要、真实 DOM 按住/释放、500 次逐帧回归、20 轮冷/热样本） | PASS |
| 真实 Chrome 108 / 360 浏览器二进制及物理 GPU 渲染 | NOT RUN（环境无真机二进制） |
| 远端 GitHub Actions CI | NOT RUN（按约束未推送远端） |

## 07　四项独立发布建议

1. **静态资产反查**：**建议开放**（PDF.js 3 位所有者、真实 DOM 按住/释放、二维/三维一致性及 500 次逐帧回归全部通过，且具备独立开关 `patmail.knowledgeOcean.impact.disabled`）。
2. **可选变更摘要（「本次变更」）**：**允许按需灰度启用（默认不附带摘要）**。P1-01/02/03 全部闭合，`schemaVersion=2` 强来源绑定、同文件系统原子发布、UTF-8 字节限制与 8 场景浏览器测试均已通过；如遇异常可独立通过 `patmail.knowledgeOcean.changeSummary.disabled` 关闭，不影响静态反查。
3. **运行回放**：**保持默认关闭**（`KNOWLEDGE_OCEAN_RUNTIME_REPLAY_ENABLED = false`）。
4. **正式发版**：**不执行发版/推送/部署**，待远端 CI 跑通与真机 Chrome 108/360 抽检后再由维护者决定。

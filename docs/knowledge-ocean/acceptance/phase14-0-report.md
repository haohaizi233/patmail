# PatMail Knowledge Ocean Phase 14.0-R 验收报告

> [!NOTE]
> 本报告基于 Phase 14.0-R（R1–R7 工程化修复）后的离线实测产物生成，所有数字均直接来自 `artifacts/knowledge-ocean/` 与本地验收命令输出。本阶段不包含正式三维渲染开发。

## 1. 基线与范围

- **源提交**：`7c3e458fffb63346bc59eb770b54657ca5ad6cbc`（基于 `7c3e458f` 之上的本地 R8–R11 收口修复，业务源码 `patmail-extension/src/**` 零改动）
- **运行环境**：Node `v26.13.0`、pnpm `12.16.1`、Windows PowerShell 5.1
- **Schema 版本**：`v1`（生成器 `14.0.0`）
- **内容摘要**：`285ae5fbd7ce40b3a17703021d9bf7fcd475f9bb260855ec43936f417d28be7d`
- **计量目录摘要**：`b08edec0891b096a635698adc5ca31d30fffdebd774f26c4c73007b581fa7364`
- **扫描范围**：
  - 模块级与 AST 级扫描：`patmail-extension/src`（`git-ls-files` 规范化清单 + `realpathSync` 越界防护）
  - 边界级盘点：`patmail-telemetry-server`、`patmail-observability-web`、`patmail-desktop-manager`
- **硬边界**：未修改 `patmail-extension/src/**`，未执行 `pnpm build`（避免启动 CDP 监听），未读取 `HAR/`、`DOM/`、`API/`、`UI/`、`data/`、`log/`、`.env` 与证书内容。

## 2. 实测普查（来自 `manifest.json` 与 `report.md`）

| 指标 | 实测值 |
| --- | ---: |
| 规范工作流 | 21（动态模板提取绑定 21，未绑定入口 0） |
| 计量目录工作流（注册表/目录对账） | 21（缺漏 0 / 重复 0） |
| 历史工作流迁移映射（`legacyWorkflowMigrations`） | 2（`qihu360Proposal`、`qihu360Transfer` → `qihu360Workspace`） |
| 显式声明能力（`CAPABILITY_DEFINITIONS`） | 8（默认内置工作流声明引用 0） |
| 图节点总数 | 2830 |
| 图边总数 | 9153 |
| 源码证据条目 | 11307 |
| 诊断与未解析项 | 110（其中 `unresolvedCount`: 90） |
| 可静态证实 HTTP 操作（下界） | 3 |
| 桥接消息与命名通道 | 97（无 `handledBy` 仅 4 个广播/页面通道） |
| 已扫描源码文件 | 836 |
| 跳过文件 / 解析失败 | 339 / 0 |

## 3. R1–R7 阻断项修复结果

| 编号 | 修复内容 | 实测复验结果 |
| --- | --- | --- |
| **R1** | 移除 `MessageType.X` 与 `{ channel }` 宽泛匹配，仅从 `bridge.request()`、`sendToBackground()`、`chrome.runtime/tabs.sendMessage()` 及同文件发送封装建立 `dispatches`；通道 `handledBy` 收窄至具体处理器或隔离符号（`handleTelemetry` 不再扩散至 `shared/guards.ts`）；`explainPath` 遵循 `edgeAffectsImpact` 跳过非影响 `contains` 边 | `shared/message.ts` `dispatches` = **0**；`full-page-bridge.ts` 无 `ReadHagueCase` 伪发送；全工作流可达桥接消息 **0/97**（原 181/201）；`printOfflineHague` 影响工作流 **1**（仅 `workflow:hague`，原 21）；`lawArticleRemarks → readXlsxSheets` 仅走真实 `calls` 链路 |
| **R2** | `ocean-inventory.mjs` 与 `architecture-check.mjs` 共享规范化 `git-ls-files` 清单与 `realpathSync` 边界保护；`fs-walk` 修正软链接目录判断（`statSync`）并加环保护；HTTP 查询参数对齐 Phase 13 白名单；`publishValidatedSnapshot` 先全量校验内存产物与敏感模式，通过后再原子写盘 | 未跟踪文件排除；软链逃逸仓库排除；`FAKE_OCEAN_CANARY_77` 未入图；失败不覆盖上一版产物 |
| **R3** | AST 提取 `metadata.ts`（21/21）与 `capabilities/registry.ts`（8/8）精确行号；JSON AST 索引 `measurement-catalog.json` 指标行号并生成 RFC 6901 数组索引指针 `/workflows/<idx>/metrics/<idx>`，建图时执行回读核验；历史 ID 独立于 `legacyMigrations` 支持 CLI 回溯与报告分列；同工作流同指标同版本不同单位冲突报错 | **29/29** 指标指针可回读；`workflow-registry` / `capability-registry` 零行号 1 占位；CLI `query workflow qihu360Proposal` 返回 `workflow:qihu360Workspace` 与 `resolvedMigration`；指标冲突 `validate().ok === false` |
| **R4** | `getWorkflowFocus` 与 `getNeighbors` 先接纳目标节点再提交边，返回前二次闭合校验；`report.md` 与 `inventory.csv` 显式输出查询参数与截断状态 | 21/21 工作流在 `(4,300)`、`(5,300)`、`(6,500)`、`(4,2)` 下 **0 悬空端点边** |
| **R5** | 访问事件 `workflow.opened` 分离至 `visits`；`(org, inst, eventId)` 作用域去重并统计 `crossScopeEventIdConflicts`；父子 span 按 `(scopeRunKey, traceId)` 校验；支持真实 `apiHost` 字段，要求 method+path+system 才可 `mapped`；逆序无启动 API 样本保留起点差并标 `incomplete: true` | `visit` → `0 runs`；跨 trace 缺父 → `isOrphan: true`；仅有 `POST` 或错误主机 → `unmapped`；真实 CNIPA `apiHost` → `mapped`；逆序无启动样本 → `[1000,3500]`、`[0,3000]`、`durationSpanMs: 3500` |
| **R6** | 多星号重导出遍历全部候选并拒绝歧义/未命中猜测；`fetch` 忽略参数/块级/导入/顶层遮蔽；动态 `method` 或对象展开记 `UNRESOLVED_HTTP_METHOD`；`httpOperation` 保留 `transports` 数组；上报 SFC 与 TS 语法解析诊断 | 第二星号导出 `bar` 准确解析至 `b.ts`；局部 `fetch` 与动态方法不误判；共享接口保留 `content-fetch,ext-fetch`；语法错误 `failedFiles: 1, valid: false` |
| **R7** | `ocean-validator.mjs` 补齐 `manifest`、`evidence`、`graph`、`diagnostics`、`runtime-overlay` 必填字段、类型与 `additionalProperties` 校验；`ocean-diff.mjs` 增加 `semanticChanges.updatedNodes` / `updatedEdges`；同步更新本报告 Top 10 复用榜 | 删除 `evidence.extractor` 并重算摘要后 CLI `check` 拒绝（`MISSING_EVIDENCE_FIELD`）；删除 `overlay.coverage` 拒绝（`MISSING_OVERLAY_COVERAGE`）；无条件→条件调用在 `updatedEdges` 中报 `confirmed -> conditional` |
| **R8** | `ocean-selectors.mjs` 抽出共享 `isTraversableDependencyEdge`，在 `getWorkflowFocus`、`getImpact`、`explainPath` 中统一排除 `contains`（保留在底图供 `getNeighbors` 工程浏览）；`report.md` 同步口径 | `invariants.mjs`（原始模式）`(5,300)`：`pairs: 78`、`viaContains: 0`、`withoutImpactPath: 0`、`missingInReverse: 0`、`affectedWorkflowCount: 0`；`agentQuota` 不含 `downloadXlsxRows`（含 `downloadXlsxSheets`）；5 项基准反查全部精确未截断 |
| **R9** | `ocean-static-extractor.mjs` 与 `ocean-graph-builder.mjs` 分离注册证据（`bridge-registration` / `channel-registration`）与处理器声明证据（`bridge-handler` / `channel-handler`），AST 定位 `background/workspace.ts` 分支；`ocean-validator.mjs` 支持 `repoRoot` 实文件行号越界校验，`ocean:scan` 发布前默认校验 | `locators.py`：`11,307` 条引用 `nonexistent locations: 0`、`out of bounds: Counter()`、`bridge-handler` 行号 1 为 **0**；`PATMAIL_HAGUE_HTTP` 同时附着 `message-registry.ts:352` 与 `hague-http.ts:58`；`checkDualSystems` / `openDualLogin` 定位至真实分支行 |
| **R10** | `ocean-inventory.mjs` 输出 `acceptedRepoPaths` 先验允许清单；`ocean-metadata-loader.mjs` 对 `measurement-catalog.json`、定位器及 Vite SSR 入口/模块（`enforce: 'pre'` 插件）统一执行读取前边界与允许清单核验 | `metadata-scope.mjs`：`Control true valid true`、`PASS rejected before loading external catalog`（`EXIT=0`）；未跟踪目录与越界软链接均在读取前抛 `OCEAN_BOUNDARY_REJECTED` |
| **R11** | `knowledge-ocean-regressions.test.ts` 移除固定 `29` 断言，改为与 `measurement-catalog.json` 做 `(workflowId, metricId, unit, measurementVersion)` 双向集合差、唯一性与指针内容回读校验 | 双向集合差 `[]`，唯一性通过，指针内容逐项匹配 |

## 4. Top 复用资产（与当前 `artifacts/knowledge-ocean/report.md` 同步）

查询参数：`maxDepth=12, limit=500, includeTypeOnly=false`，按规范工作流去重。

### 业务资产（全部未截断）

1. `parser:src/customer/xlsx-table.ts#downloadXlsxSheets` — 直接引用 `14`，可达工作流 **`19`**（截断：否）
2. `parser:src/customer/xlsx-table.ts#readXlsxSheets` — 直接引用 `5`，可达工作流 **`6`**（截断：否）
3. `rule:src/mail/rules/file-description-leaf.ts#fileDescriptionBase` — 直接引用 `3`，可达工作流 **`4`**（截断：否）
4. `rule:src/mail/rules/subject-builder.ts#buildSubject` — 直接引用 `2`，可达工作流 **`4`**（截断：否）
5. `parser:src/customer/xlsx-table.ts#downloadXlsxRows` — 直接引用 `5`，可达工作流 **`3`**（截断：否）

### 基础设施依赖（全部未截断）

1. `external:vue` — 直接引用 `163`，可达工作流 **`21`**（截断：否）
2. `external:sql.js` — 直接引用 `2`，可达工作流 **`12`**（截断：否）
3. `external:sql.js/dist/sql-wasm.wasm?url` — 直接引用 `2`，可达工作流 **`12`**（截断：否）
4. `external:@zip.js/zip.js` — 直接引用 `9`，可达工作流 **`8`**（截断：否）
5. `external:pdfjs-dist/legacy/build/pdf.mjs` — 直接引用 `3`，可达工作流 **`3`**（截断：否）
6. `external:saxes` — 直接引用 `2`，可达工作流 **`1`**（截断：否）
7. `external:@babel/parser` — 直接引用 `1`，可达工作流 **`1`**（截断：否）

## 5. 性能实测

- **全量离线扫描**：`6150.42 ms`（CLI wall `6759.75 ms`，`836` 文件，`0` 解析失败），进程峰值 RSS **`837380 KiB`**（约 `818 MiB`），快照总大小 `8,123,285` 字节。
- **独立 3 轮 Node 查询基准（`measure.mjs`，`depth=5, limit=300, view=engineering`，每轮 105 次查询）**：

| 轮次 | 读取+导入 (ms) | 索引 (ms) | P50 (ms) | P95 (ms) | 截断次数 | 进程峰值 RSS (KiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 35.35 | 5.55 | 0.25 | 0.60 | 80 / 105 | 96812 |
| 2 | 21.14 | 5.67 | 0.26 | 0.54 | 80 / 105 | 96480 |
| 3 | 21.16 | 5.70 | 0.25 | 0.53 | 80 / 105 | 96720 |

- **合成 10,000 节点 / 30,000 边 / 1,000 度 Hub 3 轮基准（A18）**：

| 轮次 | 索引 (ms) | Focus P50 (ms) | Focus P95 (ms) | Hub Impact (ms) | 进程峰值 RSS (KiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 8.93 | 0.01 | 0.03 | 0.26 | 65376 |
| 2 | 5.00 | 0.01 | 0.01 | 0.14 | 75204 |
| 3 | 3.24 | 0.01 | 0.01 | 0.08 | 78808 |

> 注：以上仅代表 Node 离线查询进程性能，不包含浏览器布局与三维渲染帧率。

## 6. 验证矩阵与复验结果

- **独立复验包 `acceptance-extra.mjs`**：**18 passed / 0 failed**（`EXIT=0`）
- **独立复验脚本 `invariants.mjs`（原始模式）**：全部 PASS（`EXIT=0`），`withoutImpactPath: 0`、`bad evidence: 0`、`First-line handler evidence: []`
- **独立复验脚本 `metadata-scope.mjs`**：`Control true valid true`、`PASS rejected before loading external catalog`（`EXIT=0`）
- **独立复验脚本 `locators.py`**：`11,307` 条引用 `nonexistent locations: 0`、`out of bounds: Counter()`（`EXIT=0`）
- **确定性双扫**：两次独立输出目录 `manifest.json`、`graph.json`、`evidence.json`、`diagnostics.json` SHA-256 逐字节一致
- **`ocean:check --repo-root .`**：`{"ok": true, "errors": []}`
- **Node Draft 2020-12 交叉校验**：`graph.json` **0 项错误**、`evidence.json` **0 项错误**
- **`ocean:test`**：5 个测试文件（含 R1–R11 回归套件 `knowledge-ocean-regressions.test.ts`）
- **`observability:catalog:check`**：21 workflows / 29 metrics / 2 legacy aliases 通过
- **工作台兼容测试**：`workflow-ocean.test.ts` + `workflow-ocean-v21.test.ts` 11/11 通过
- **未运行项说明**：本机 Python 环境未安装 `jsonschema`，未执行 `real-check.py`；已使用等效 Node Draft 2020-12 校验器对 `graph.json` 与 `evidence.json` 完成逐字段交叉校验（均 0 错误），且 `ocean-validator.mjs` 已按最新契约完成全量严格字段与实文件行号边界校验。

## 7. 相关产物与契约

- 工具入口：`patmail-extension/scripts/architecture/knowledge-ocean/ocean-cli.mjs`
- 产物目录：`artifacts/knowledge-ocean/`（已被 `.gitignore` 忽略）
- Schema：`docs/knowledge-ocean/contracts/graph.schema.json`、`evidence.schema.json`、`runtime-overlay.schema.json`
- 渲染复用矩阵：[rendering-reuse-matrix.md](rendering-reuse-matrix.md)
- 接入模式架构决策记录：[adr-001-ocean-integration-mode.md](adr-001-ocean-integration-mode.md)

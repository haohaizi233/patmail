# PatMail Knowledge Ocean Phase 14.0 验收报告

> [!NOTE]
> 本报告基于离线实测产物生成，所有数字均直接来自 `artifacts/knowledge-ocean/` 与本地验收命令输出。本阶段不包含正式三维渲染开发。

## 1. 基线与范围

- **基线提交**：`ce24b5ebe3e62ce6d75b866c8546bf3906b00c0f`（`main`）
- **运行环境**：Node `v26.13.0`、pnpm `12.16.1`、Windows PowerShell 5.1
- **Schema 版本**：`v1`（生成器 `14.0.0`）
- **内容摘要**：`fa5df771b8410539c31b4595d93e10f9f3ab325a4ef9480e15aedcf5b21dc88d`
- **计量目录摘要**：`b08edec0891b096a635698adc5ca31d30fffdebd774f26c4c73007b581fa7364`
- **扫描范围**：
  - 模块级与 AST 级扫描：`patmail-extension/src`
  - 边界级盘点：`patmail-telemetry-server`、`patmail-observability-web`、`patmail-desktop-manager`
- **硬边界**：未修改 `patmail-extension/src/**`，未执行 `pnpm build`（避免启动 CDP 监听），未读取 `HAR/`、`DOM/`、`API/`、`UI/`、`data/`、`log/`、`.env` 与证书内容，生成器与测试均不读取参考基线附件 `PatMail-Phase14.0-ce24b5eb-Baseline.json`。

## 2. 实测普查（来自 `manifest.json` 与 `report.md`）

| 指标 | 实测值 |
| --- | ---: |
| 规范工作流 | 21（动态模板提取绑定 21，未绑定入口 0） |
| 计量目录工作流（注册表/目录对账） | 21（缺漏 0 / 重复 0） |
| 显式声明能力（`CAPABILITY_DEFINITIONS`） | 8（默认内置工作流声明引用 0） |
| 图节点总数 | 2869 |
| 图边总数 | 9815 |
| 源码证据条目 | 12294 |
| 诊断与未解析项 | 106（其中 `unresolvedCount`: 86） |
| 可静态证实 HTTP 操作（下界） | 3 |
| 桥接消息与命名通道 | 201 |
| 已扫描源码文件 | 836 |
| 跳过文件 / 解析失败 | 339 / 0 |

## 3. 三条路径与盲区说明

- **Path A（`publicationIntake` / `lawArticleRemarks` 共享 `pdfjs-dist`）**：两条工作流均追踪到同一外部依赖子路径 `external:pdfjs-dist/legacy/build/pdf.mjs`；`ocean:query impact "pdfjs-dist/legacy/build/pdf.mjs"` 反向命中 3 个规范工作流：`workflow:lawArticleRemarks`、`workflow:publicationIntake`、`workflow:qihu360Workspace`（`directCount: 3`、`transitiveWorkflowCount: 3`、`visitedNodeCount: 18`、`truncated: false`）。业务视图折叠返回真实边链 `collapsedEdgePaths` 与 `collapsedCount: 120`。`PublicationIntakeWorkflowPage.vue` 中的 `publication-intake` 桥接 ID 与规范 ID `publicationIntake` 不同，工具输出 `BRIDGE_ID_CANDIDATE_NORMALIZED` 候选诊断，不自动合并为确定事实。
- **Path B（`qihu360Workspace` 一对多与跨进程桥接）**：建模为 1 个规范工作流节点、2 个懒加载子页面（`Qihu360ProposalWorkflowPage.vue`、`Qihu360TransferWorkflowPage.vue`）及 3 个独立计量指标节点；可达 `bridge:` 消息经 `handledBy` 指向 `module:src/background/` 处理器并经 `crossesBoundary` 标注 `boundary:service-worker`。
- **Path C（能力声明诚实报告）**：显式能力定义共 `8` 个，默认内置工作流定义中显式声明引用数为 `0`，按真实状态输出，不伪造能力连边。
- **静态盲区**：动态拼接 URL、运行期动态路由与外部网关内部路径无法静态完全解析，统一计入 `diagnostics.json`（`unresolvedCount: 86`，总诊断 `106`），HTTP 操作数 `3` 明确标注为可静态证实下界。

## 4. Top 复用资产（按规范工作流去重）

### 业务资产

1. `parser:src/customer/xlsx-table.ts#downloadXlsxSheets` — 直接引用 `14`，可达工作流 **`19`**
2. `parser:src/customer/xlsx-table.ts#readXlsxSheets` — 直接引用 `5`，可达工作流 **`6`**
3. `rule:src/mail/rules/file-description-leaf.ts#fileDescriptionBase` & `rule:src/mail/rules/subject-builder.ts#buildSubject` — 可达工作流 **`4`**

### 基础设施依赖

1. `external:vue` — 直接引用 `163`，可达工作流 **`21`**
2. `external:sql.js` / `external:sql.js/dist/sql-wasm.wasm?url` — 可达工作流 **`12`**
3. `external:@zip.js/zip.js` — 直接引用 `9`，可达工作流 **`7`**
4. `external:pdfjs-dist/legacy/build/pdf.mjs` — 直接引用 `3`，可达工作流 **`3`**

## 5. A01–A18 验收矩阵

| 用例 | 测试文件 / 验证命令 | 状态 |
| --- | --- | --- |
| A01 确定性（两次扫描核心产物字节一致） | `knowledge-ocean-real-repo.test.ts` | PASS |
| A02 注册表 / 计量目录 / 能力 / 动态入口四向对账 | `knowledge-ocean-real-repo.test.ts` | PASS |
| A03–A04 核心契约、悬空边与循环/证据校验 | `knowledge-ocean-fixtures.test.ts` | PASS |
| A05 `qihu360Workspace` 1 工作流 / 2 子页 / 3 指标 / `handledBy` 桥接 | `knowledge-ocean-real-repo.test.ts` | PASS |
| A06 `publicationIntake` & `lawArticleRemarks` 共享 `pdfjs-dist` 与候选 ID 诊断 | `knowledge-ocean-real-repo.test.ts` | PASS |
| A07–A12 正反双向查询、块级遮蔽、契约样例校验、严格 schema 字段约束 | `knowledge-ocean-fixtures.test.ts` | PASS |
| A13–A14 只读运行覆盖层适配、隔离与 `validateRuntimeOverlay` 校验 | `knowledge-ocean-runtime-overlay.test.ts` | PASS |
| A15–A16 只读聚焦、`collapsedEdgePaths`、隐私脱敏与 CSV 公式注入防护 | `knowledge-ocean-fixtures.test.ts` | PASS |
| A17 真实仓库离线扫描不污染无关文件 | `knowledge-ocean-real-repo.test.ts` | PASS |
| A18 规模基准（10k 节点 / 30k 边 / 1k 度 hub） | `knowledge-ocean-scale.test.ts` | PASS（36ms） |

**`ocean:test` 实测汇总**：4 个测试文件，**18 passed (18)**，总耗时 `25.88s`。

## 6. 性能基准与复用评估

- 真实仓库离线扫描耗时：`8140.67ms`（`836` 个文件，`0` 解析失败）。
- 合成规模测试（10,000 节点 / 30,000 边 / 1,000 度 hub）：`36ms` 通过。
- 渲染复用矩阵：[rendering-reuse-matrix.md](rendering-reuse-matrix.md)
- 接入模式架构决策记录：[adr-001-ocean-integration-mode.md](adr-001-ocean-integration-mode.md)

## 7. 相关产物与契约

- 工具入口：`patmail-extension/scripts/architecture/knowledge-ocean/ocean-cli.mjs`
- 产物目录：`artifacts/knowledge-ocean/`（已被 `.gitignore` 忽略）
- Schema：`docs/knowledge-ocean/contracts/graph.schema.json`、`evidence.schema.json`、`runtime-overlay.schema.json`

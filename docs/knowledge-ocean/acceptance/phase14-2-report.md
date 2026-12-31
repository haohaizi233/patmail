# PatMail Phase 14.2 知识海洋正式三维探索模式 · 工程验收报告

## 1. 基线与提交链

- **Annuity-R 基线起始 SHA**：`523af2b2`（远端 `main` 当前基线 `c5615ec6`，未推送本轮 CR 收口提交）
- **Phase 14.2 本地逻辑提交链**（按任务书第 11 节顺序）：
  1. `4a596378` `test(ocean): reproduce per-owner proof, integrity and interrupted publication failures`
  2. `9deb9bad` `fix(ocean): complete owner-level proof and source validation contracts`
  3. `4ff55403` `fix(ocean): publish immutable validated generations atomically`
  4. `126104ff` `feat(ocean): build shared browser-safe loader and offline artifacts`
  5. `8d3bd45d` `feat(ocean): add independent three-dimensional explorer using existing renderer`
  6. `b1993448` `feat(ocean): implement focus, reverse impact, evidence and accessible fallback`
  7. `b6f07136` `fix(ocean): isolate browser camera math, compact dist bundles, and fix beam disposal`
  8. `ad9f4142` `test(ocean): verify renderer lifecycle, offline packaging, compatibility and E2E`
  9. `7bc71a10` `docs(ocean): record phase14-2 acceptance and rollout`
  10. `0591e3ee` `test(ocean): sync e2e shard fixture and eliminate lint errors in new suites`
  11. CR 收口提交：同步 v2 schema/示例/`.d.mts`、修复 `ocean-preview-server.mjs` 与控制器兼容接口、复用 `OceanCameraRig` / 动态工作流晶体图标 / 3D 中文分类标签 / 工程 `membershipLinks` 弱化层、修复侧栏长按松手误锁 bug、补充 20 轮冷进入与纯语义 P50/P95 采样，以及修复 Annuity-R 4 处全局 ESLint 报错。
- **环境**：Node v26.13.0，pnpm 12.16.1，Windows 11（20 核），Playwright Chromium（ANGLE/SwiftShader 软件 WebGL），未连接日常浏览器 / CDP / 真实业务账号 / 远程部署。

## 2. 架构复用与新增边界

严格沿用 `adr-001-ocean-integration-mode.md` 方案 A（普通工作台完全独立，按需懒加载进入 3D 探索）：

- **浏览器安全共享纯核心**（`patmail-extension/src/knowledge-ocean/`，零 `node:*`、零扫描器、零 DOM/Vue）：
  - `ocean-canonical.mjs` / `.d.mts`：`canonicalJson`、`fnv1a32`、`weakestResolution`、`sha256HexBrowser`
  - `ocean-camera-math.mjs` / `.d.mts`：`LAYOUT_CAMERA_PILOT`、`projectWorldToScreen`（供 CLI 与 Canvas 2D 兜底共用，彻底消除 `src/ -> scripts/` 依赖）
  - `ocean-domain-view.mjs` / `.d.mts`：`createOceanDomainView`、`buildCategoryPalette`、`getLinkOwnerProof`、`deriveHighlight`、`searchOceanNodes`
  - `ocean-bundle-validator.mjs` / `.d.mts`：Layers 1/2/4 结构/引用/语义校验与异步 WebCrypto 摘要校验
  - `ocean-interaction-controller.mjs` / `.d.mts`：唯一 `held > locked > hovered > idle` 状态机
  - `ocean-bundle-loader.ts`：本地代次指针读取、generation 缓存、AbortController、24 MB 限额、损坏回退与零外网校验
  - `explorer-gate.ts`：`KNOWLEDGE_OCEAN_EXPLORER_ENABLED` 与 `localStorage['patmail.knowledgeOcean.disabled'] = '1'` 一键回退开关
- **复用现有渲染基础设施**（`patmail-extension/src/app/components/workflow-ocean/rendering/`）：
  - `OceanCameraRig`、`OceanResourceManager`（主场景 + 独立 `beamResources` 管理器，防止聚焦切换泄漏）、`OceanRenderScheduler`、`QUALITY_PROFILES`、`OceanAdaptiveQuality`、`OceanRendererStateMachine`、`createOceanSurface`、`createKnowledgePlanet`、`createOceanParticles`、`createOceanLighting`、`buildOceanCrystalModel`（按 `buildWorkflowRegistry(defaultWorkflowCatalog().workflows)` 动态解析图标，未知/合成工作流自动回退 `'custom-crystal'`）。
- **新增探索组件**（`patmail-extension/src/app/components/knowledge-ocean/`）：
  - `rendering/label-placer.ts`：纯屏幕空间 AABB 避让（0 重叠）与同名异 ID 消歧
  - `rendering/explorer-engine.ts`：Three.js 3D 场景、动态分类扇区、工作流晶体、`InstancedMesh` 资产层、有向光束与脉冲、`Raycaster` 拾取、上下文丢失恢复与资源回收
  - `KnowledgeOceanFallback2D.vue`：共享同一 `OceanDomainView` 与 `InteractionController` 的 Canvas 2D 兜底视图
  - `KnowledgeOceanExplorer.vue` + `knowledge-ocean-explorer.css`：顶栏、可折叠左栏（显式 `固定` 按钮）、主舞台、纯文本右栏证据抽屉（无 `v-html`）

## 3. 契约 v2、真实动态计数与摘要

- **契约版本**：`schemaVersion: 2`，`algorithmVersion: 14.2.0-layered-ocean-v2`（新增 `docs/knowledge-ocean/contracts/proof-store.schema.json`，补齐 `projection.schema.json` 全量属性定义，同步升级 `valid-layout-minimal.json` 与 `invalid-layout-dangling-link.json` 为 v2 并对齐 `.d.mts` 声明；迁移说明见 `docs/knowledge-ocean/contracts/MIGRATION-14.2.md`，旧 v1 包显式返回 `LEGACY_SCHEMA_VERSION_UNSUPPORTED`）。
- **实时源快照（`ocean:scan` + `ocean:check`）**：
  - 节点：`2,911` ｜ 原始边：`9,375` ｜ 证据：`11,563` ｜ 工作流：`21` ｜ 分类：`9` ｜ 计量：`29` ｜ 能力：`8`（未绑定 `8`）｜ HTTP 操作：`3` ｜ 桥接消息：`98`
  - 扫描覆盖：`scannedFiles=853`, `skippedFiles=347`, `failedFiles=0`, `unresolvedCount=93`
  - 源摘要（`sourceDigest`）：`a8e5f6e9198c2ea1433bdaf0127007580c9050ecfa9636dccb49203eb95dc0e6`
- **业务视图（`view: business`）**：
  - `placements=106`, `anchors=21`, `clusters=9`, `displayLinks=158`（依赖 `129` + 计量 `29`，条件 `29`）, `unverifiedLinks=0`, `proofStore=158`, `evidenceRefs=450`, `outOfBudgetPaths=12`, `unexplainedGaps=0`
  - `projectionDigest`: `21a90bb78f7375921bbf9dd3fff1fa759096fa80c08b05d9a476138ea32dc157`
  - `geometryDigest`: `7b325f3f7d3393e23c2156010a17036a49980fd8bc524248c525edc2caad343a`
  - `layoutDigest`: `ed52e4b1b914668b46d36b8952f0cf1721e97fc4cee61be970aa853af1e7a850`
- **工程视图（`view: engineering`）**：
  - `visibleNodes=1,456`, `displayLinks=2,720`, `membershipLinks=896`, `checkOk=true`
  - `ownerIndex` + `proofStore` 在 `maxAlternatives=1 / 4 / 50` 下全量覆盖 **7,560 / 7,560** 个「工作流 × 展示关系」配对（旧版 cap=1/4 分别缺失 4,930 / 3,386）。

## 4. A1 / A2 / A3 红绿验证记录

- **先红后绿提交 `4a596378`**：6/6 用例按预期失败（缺 `proofStore`、工程 `cap=1` 覆盖 `0/7,560`、`expandOutOfBudgetPath` 漏放 candidate、旧 `schemaVersion: 1`、未拒绝 legacy v1、未实现 `current.json` 原子切换）。
- **修复后 `knowledge-ocean-phase14-2.test.ts`**：**8/8 PASS**
  - `A1.1`：2 / 5 / 50 工作流共享解析器在 `cap=1/4/50` 下均保留完整 `ownerIndex`，且显式区分 `segmentGrade=confirmed`、`rootPathGrade=conditional`、`grade=conditional`。
  - `A1.2`：真实工程视图 `cap=1/4/50` 全量 **7,560 / 7,560** owner proof 完整可查。
  - `A1.3`：`expandOutOfBudgetPath` 默认 `credibleOnly: true`，拦截 candidate-only 与 unresolved-only 路径；显式 `credibleOnly: false` 时返回真实未核验等级。
  - `A2.1`：全部 8 类 `deep.mjs` 篡改绕过（改 label、改 evidence 行号、伪造/删 `assetIndex`、伪造 `outOfBudgetPaths`、删 `stats`、删 `clusters` 并重算哈希、向海牙关系注入伪 owner 并重算全部公开哈希、conditional 改 confirmed 并重算全部公开哈希）均被拒绝。
  - `A2.2`：显式拒绝 `schemaVersion: 1`（`LEGACY_SCHEMA_VERSION_UNSUPPORTED`），拒绝 `null`/`NaN`/`-0`/缺字段/超长字符串/重复 ID/非法快照（`SOURCE_SNAPSHOT_INVALID`），增量前序损坏时安全回退 canonical（`fallbackApplied=true`）。
  - `A3.1`：首次发布失败无残留 `current.json`；写入崩溃、generation rename `EBUSY`、pointer swap `EBUSY` 均完整保留旧代；`pinnedContentIds` + `retainGenerations` 安全 GC；重叠目录拒绝。
  - `A3.2`：双进程并发发布 + 读者读取始终指向完整合法代次。
  - `C18`：仅在夹具元数据新增合成工作流与指标，自动入图、分类、检索、保留独立单位 `case` 并生成可查 `ownerIndex` 证明。

## 5. C01–C20 验收矩阵

| ID | 状态 | 验证证据 |
|---|---|---|
| C01 | PASS | 全部动态工作流自动发现（21 个），无硬编码列表；原复验脚本 `routes.mjs`（exit 0，业务 `158/158`、工程 `5066/5066`，`lost=0, missingLinks=0`）、`extra.mjs`（exit 0，9 分类增量 0 碰撞 + 5 类篡改拦截）、`live.mjs`（exit 0，监听 `142 → 142`、画布外松手零漂移）全绿；`publish.mjs` 针对旧原地 `layout.json` rename 返回 `SKIP`（exit 2），A3 不可变代次故障注入由 `knowledge-ocean-phase14-2.test.ts` A3.1/A3.2 完整覆盖 |
| C02 | PASS | `A1.1`/`A1.2`：真实工程视图 `cap=1/4/50` 全量 7,560/7,560 owner proof 与等级一致 |
| C03 | PASS | `A1.3` + E2E：candidate/unresolved 不入可信链；`agentQuota` 命中 Sheets 排除 Rows；`pdfjs-dist` 精确反查 3 个工作流；`hague` 条件依赖保留 |
| C04 | PASS | `A2.1`/`A2.2`：8 类篡改与重算哈希伪 ownership 全拒；legacy v1 显式拒绝 |
| C05 | PASS | `ocean:layout` 双进程确定性摘要完全一致（`ed52e4b1...`），`diff` 全 0 漂移；`incremental` `fallbackApplied=false` |
| C06 | PASS | `A3.1`/`A3.2`：写入/rename/切换故障注入、首次失败、双写并发与安全 GC 全通过 |
| C07 | PASS | E2E：`#workflow` 默认态 `oceanRequestsOnWorkbench=0`，`workflow-ocean-canvas=0`；`workflow-center-v3.e2e.mjs` 通过 |
| C08 | PASS | 双视口（`1366×768` & `1920×1080`）Three.js `rendererState="ready"`，21 工作流可查，`overlapLabelCount=0` |
| C09 | PASS | E2E 实测按住、短按固定、反查、画布外松手恢复原 lock、工程视图切换 |
| C10 | PASS | E2E 鼠标点击 `ko-pin-publicationIntake` 并展开当前所有者证据链，仅展示脱敏仓库相对路径与行号 |
| C11 | PASS | E2E 实测拖动 >6px 不误锁、移出画布松手恢复原 lock、`blur` 清理临时 hold、`Escape` 分层退出、`reducedMotion` 保留语义 |
| C12 | PASS | E2E：500 次快速切换 `layoutSolveCount=0`、`trackedResources` `169 → 169`；10 次进出 `206 → 206` 且退出后诊断对象归零 |
| C13 | PASS | E2E 模拟 WebGL 上下文丢失后自动切 Canvas 2D 兜底并完成锁定与证据查看，点击 `重试 3D 渲染` 恢复 |
| C14 | PASS（说明见第 8 节） | `build:ci` + `verify:manifest` + `verify:dist` 及 `build:chrome108` + `verify:chrome108`（509 JS）及 Chromium `PATMAIL_CHROME108_COMPAT_SHIM=1` E2E 全部通过；物理 Chrome 108 终端不可用 |
| C15 | PASS | E2E `externalRequests=0`；`verify:dist` 0 `node:*`/密钥/禁入物；`src/` 0 `node:*`、0 扫描器/服务/原始产物导入 |
| C16 | PASS | `ocean:layout:bench --rounds 5`（业务 / 工程 / 10k）+ E2E 双构建实测采样（见第 6 节） |
| C17 | PASS | `architecture-check`（854 文件 / 0 环 / 0 错误）、`scripts-layout-check`（92 实现）、`observability:catalog:check`、`docs:check`、`scan:secrets`、`format:check`、全量 Vitest、`workflow-center-v3` 均通过 |
| C18 | PASS | `knowledge-ocean-phase14-2.test.ts` `C18` 合成新增工作流与计量自动入图、分类、检索与证明 |
| C19 | PASS | `knowledge-ocean-core.test.ts` `BundleLoader`：非法外链拒绝、损坏 JSON 回退旧代、legacy v1 拒绝、缓存命中 |
| C20 | PASS | 本报告、`MIGRATION-14.2.md`、更新后的 `docs/knowledge-ocean/README.md` 与回退开关说明完整 |

## 6. 性能采样与资源基线

### 构建期 5 轮基准（`ocean:layout:bench --rounds 5`）

| 场景 | 中位投影+布局耗时 | 规模 |
|---|---:|---|
| 业务视图（真实图） | `52.82 ms`（round 5） | `106` 节点 / `158` 边 |
| 工程视图（真实图） | `649.51 ms` | `1,456` 节点 / `2,720` 边 / `896` membership |
| 合成 10k 压力图 | `1,282.45 ms`（交互 P95 `0.03 ms`） | `10,000` 节点 / `30,000` 边 / 1,000 度 hub 50 工作流全可达 |

### 真实浏览器 E2E 采样（SwiftShader 软件渲染，20 轮冷进入）

| 指标 | `dist/` (default) | `dist-chrome108/` |
|---|---:|---:|
| 原工作台基线加载耗时（`workbenchLoadMs`） | `4,387 ms` | `3,164 ms` |
| 首次冷进入（click → ready） | `1,706 ms` | `1,397 ms` |
| 20 轮进入 P50 / P95 | `2,204 ms` / `12,302 ms` | `1,779 ms` / `1,855 ms` |
| 纯语义锁/释放 P50 / P95（预算 ≤100ms） | `3.5 ms` / `7.4 ms` | `1.7 ms` / `3.8 ms` |
| 视觉稳定等待 P50（含截图 settle） | `281.11 ms` | `277.92 ms` |
| `drawCalls` / `triangles` | `106` / `56,224` | `106` / `56,224` |
| 500 次聚焦切换 `trackedResources` | `167 → 167` | `167 → 167` |
| 20 次进出 `trackedResources`（首/末） | `204 → 204` | `204 → 204` |
| `layoutSolveCountAfter500` | `0` | `0` |
| `overlapLabelCount` | `0` | `0` |
| `externalRequests` / `oceanRequestsOnWorkbench` | `0` / `0` | `0` / `0` |

## 7. 构建产物体积（紧凑 JSON）

- `dist/app.js`：`1.71 MB` / 上限 `3.50 MB`（未将图谱或 3D 探索器打入主包）
- `KnowledgeOceanExplorer-*.js`：`82.21 KB`（gzip `26.94 KB`，完全懒加载）
- `KnowledgeOceanExplorer.css`：`6.22 KB`（gzip `1.85 KB`）
- 业务视图离线包：`445.3 KB`（gzip `45.9 KB`）
- 工程视图离线包：`9,947.1 KB`（gzip `1,048.1 KB`，仅切换至「工程视图」时按需拉取）
- `dist-chrome108/`：509 个 JS 文件通过 `verify:chrome108`，`minimum_chrome_version=108`

## 8. 视觉证据路径、回退开关与已知局限

- **双视口实机截图（各 8 类视图 × 2 视口 × 2 构建）与录制视频**：
  - `patmail-extension/test-results/reports/phase14-2-visuals/{1366x768,1920x1080}/01..08-*.png` 与 `demo/*.webm`
  - `patmail-extension/test-results/reports/phase14-2-visuals-chrome108/{1366x768,1920x1080}/01..08-*.png` 与 `demo/*.webm`
- **发布与一键回退**：
  - 代码级开关：`patmail-extension/src/knowledge-ocean/explorer-gate.ts` 中 `KNOWLEDGE_OCEAN_EXPLORER_ENABLED`
  - 运行时免发版回退：设置 `localStorage.setItem('patmail.knowledgeOcean.disabled', '1')` 后刷新页面即隐藏入口按钮，普通工作台完全不受影响。
- **范围与诚实声明**：
  - 本阶段仅呈现静态代码依赖事实；运行态遥测/WAL 回放覆盖层属于 Phase 14.3，未在本轮引入。
  - 当前环境无真实物理 Chrome 108 GPU 终端，Chrome 108 兼容性通过 `build:chrome108` + `verify:chrome108` + Chromium `PATMAIL_CHROME108_COMPAT_SHIM=1` E2E 验证，未宣称已在真实 360 浏览器硬件 GPU 上压测。
  - 源码基线保留 `93` 条已知静态未解析诊断与 `8` 项未绑定能力，未通过删除边或提升未证实关系掩盖诊断。

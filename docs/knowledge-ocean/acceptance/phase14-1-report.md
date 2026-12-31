# PatMail 知识海洋（Knowledge Ocean）Phase 14.1 验收报告

> 状态：**已完成（全部 CR 修复、7 支复验脚本、双进程确定性、6 张真实浏览器截图复核与全仓门禁通过；未修改 `patmail-extension/src/**`）**

## 1. 基线与执行环境

- **基线提交（Phase 14.0-R 已签收）**：`bac8427dbd0bf73d340ce5d4546c88b206f46c72`
- **输入快照摘要（`input-a/manifest.json`，布局前后未变）**：
  - `contentDigest`: `1e71e5f82500b992a2feb99a3b9d0d25a44d226662870ac461074f25b7472261`
  - `catalogDigest`: `b08edec0891b096a635698adc5ca31d30fffdebd774f26c4c73007b581fa7364`
  - 规模：`2830` nodes、`9153` edges、`11307` evidence、`110` diagnostics、`21` workflows、`8` capabilities、`97` bridgeMessages、`3` httpOperations、`90` unresolvedCount
- **执行环境**：
  - OS / Platform：`win32 10.0.19045`（Windows 10 Pro）
  - CPU：`12th Gen Intel(R) Core(TM) i7-12700K`（20 logical cores）
  - 内存：`32532 MB`
  - Node：`v26.13.0`
  - Playwright Chromium：`chromium-1255`

## 2. 模块路径与契约映射

| 模块路径 | 职责 | 浏览器安全 |
| --- | --- | --- |
| `patmail-extension/scripts/architecture/knowledge-ocean/ocean-rules.mjs` (+ `.d.mts`) | 纯 JS 共享常量、RFC 6234 `sha256HexPure`、`compareStable`、`EDGE_RULES`、`BUSINESS_VISIBLE_KINDS`、分辨率优先级与布局版本常量 | ✅ 零 `node:*` |
| `patmail-extension/scripts/architecture/knowledge-ocean/ocean-schema.mjs` | 复用 `ocean-rules.mjs` 导出共享常量，保持 14.0 契约兼容 | Node 工具链 |
| `patmail-extension/scripts/architecture/knowledge-ocean/ocean-selectors.mjs` | 改用 `ocean-rules.mjs` 并对拷贝后的集合做 `compareStable` 稳定排序（三组预算逆序均为 0 变化） | ✅ 零 `node:*` |
| `patmail-extension/scripts/architecture/knowledge-ocean/layout/ocean-projection.mjs` (+ `.d.mts`) | 业务/工程投影、折叠关系（`displayLinks` 含 `representativeOnly`）、精确反向 BFS 高亮派生、`outOfBudgetPaths`（复用选择器零重复建索引）、`budgetStatus` 与 `scopeCertainty` | ✅ 零 `node:*` |
| `patmail-extension/scripts/architecture/knowledge-ocean/layout/ocean-layout-core.mjs` (+ `.d.mts`) | 确定性三维分层海洋布局、垂直错层分类扇区、工作流锚点固定、有限空间哈希松弛、增量继承与显式回退、双摘要 | ✅ 零 `node:*` |
| `patmail-extension/scripts/architecture/knowledge-ocean/layout/ocean-layout-diff.mjs` (+ `.d.mts`) | 两份布局产物的节点/锚点位移分布与结构差异对比 | ✅ 零 `node:*` |
| `patmail-extension/scripts/architecture/knowledge-ocean/layout/ocean-layout-check.mjs` (+ `.d.mts`) | 布局包一致性、参数边界、`projectionDigest` 关联、`manifest.counts`、锚点唯一性与坐标、悬空链路与证据闭合校验 | ✅ 零 `node:*` |
| `patmail-extension/scripts/architecture/knowledge-ocean/layout/ocean-layout-io.mjs` (+ `.d.mts`) | 重叠目录防护、快照/布局读写、HTML 转义静态摘要与原子发布 | Node 工具链 |
| `patmail-extension/scripts/architecture/knowledge-ocean/layout/ocean-layout-bench.mjs` (+ `.d.mts`) | `readMs` / `validateMs` / `indexMs` 分离计时、真实业务图、工程图（`1402` 节点）与 10k/30k/1k-hub 合成图基准 | Node 工具链 |
| `patmail-extension/scripts/architecture/knowledge-ocean/layout/ocean-layout-cli.mjs` (+ `.d.mts`) | `layout` / `check` / `diff [--out]` / `bench` / `preview` CLI 入口 | Node 工具链 |
| `patmail-extension/scripts/architecture/knowledge-ocean/layout/preview/ocean-preview-controller.mjs` (+ `.d.mts`) | 纯状态机（悬停、按住聚焦、锁定反查、拖拽阈值、两段 Escape、`reducedMotion`、`generationId` 防并发） | ✅ 零 `node:*` |
| `patmail-extension/scripts/architecture/knowledge-ocean/layout/preview/ocean-preview-app.mjs` (+ `.d.mts`) | 3D 透视 Canvas、响应式布局与 display 层 auto-fit 缩放、纯 `textContent` DOM、`展开路径` 按钮、待核验/未绑定层开关、空状态、键盘与对称释放 | ✅ 零 `node:*` |
| `patmail-extension/scripts/architecture/knowledge-ocean/layout/preview/ocean-preview-server.mjs` (+ `.d.mts`) | 仅回环地址（loopback）只读静态服务器、路由白名单、`CSP: default-src 'self'`、路径穿越拒绝 | Node 工具链 |

契约文件位于 `docs/knowledge-ocean/contracts/`：
- `layout-manifest.schema.json`
- `projection.schema.json`
- `layout.schema.json`
- `examples/valid-layout-minimal.json`
- `examples/invalid-layout-dangling-link.json`
- `MIGRATION-14.1.md`

## 3. 算法、坐标系与最新摘要

- **算法版本**：`14.1.0-layered-ocean-v1`（`schemaVersion: 1`，`seed: "patmail-v1"`）
- **坐标系**：右手系，`upAxis: +Y`，`forwardAxis: -Z`，`oceanSurfaceY: -1.35`，`precisionDecimals: 3`
- **摘要**：
  - `sourceDigest`: `1e71e5f82500b992a2feb99a3b9d0d25a44d226662870ac461074f25b7472261`
  - `projectionDigest`: `7a0f510390a29f39d47db0d7c6fae133be97141b6ff3dd76057589451273688f`
  - `configDigest`: `8421c9337bdedc942cf49ad33c8961bd4242312e8779321f829248ef479f7aa5`
  - `geometryDigest`: `e0aaea901eaf331b63e395a96f834a2933815ea289c1a6130db7ae862da337e0`
  - `layoutDigest`: `9bf74dbc693ff31b3f03e44435ccffb32580e9236711c29f30790001d71b407a`

## 4. 三组预算对照与 21 条工作流投影总览

### 4.1 三组业务预算对照（`layout-input.mjs` 实测）

| 深度 / 访问上限 | 唯一可见节点（去重） | 工作流-目标配对 | 仅可见 `edgeIds` 不可达 | 折叠路径不连续 | 逆序节点变化 | 逆序路径/节点变化 | 截断工作流数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `5 / 300` | 96（含未绑定能力共 104） | 156 | 127 | 0 | **0**（基线 2） | **0**（基线 3） | 5 |
| `5 / 2831` | 107 | 178 | 149 | 0 | **0** | **0**（基线 3） | 0 |
| `12 / 2831` | 119 | 218 | 189 | 0 | **0** | **0**（基线 4） | 0 |

### 4.2 21 条工作流明细（`5 / 300`，取自 `layout-a/projection.json`）

| workflowId | 标题 | 分类 | 可见目标 | 有效路径目标 | 条件路径 | 计量挂件 | 达到深度上限 | 命中访问上限 |
| --- | --- | --- | ---: | ---: | ---: | ---: | :---: | :---: |
| `workflow:agentQuota` | 代理人数据统计 | `data-analytics` | 6 | 6 | 0 | 1 | 是 | 否 |
| `workflow:billing` | 请款 | `finance-billing` | 8 | 8 | 1 | 2 | 是 | 是 |
| `workflow:cmbTransfer` | 招商官文转文 | `official-transfer` | 5 | 5 | 0 | 1 | 是 | 否 |
| `workflow:feeReduce` | 请求费用减缓 | `patent-application` | 4 | 4 | 0 | 1 | 是 | 否 |
| `workflow:file-manage` | 文件管理 | `mail-processing` | 9 | 9 | 8 | 1 | 是 | 是 |
| `workflow:filing-export` | 递交管理-已完成导出 | `data-analytics` | 3 | 3 | 2 | 1 | 是 | 否 |
| `workflow:geelyProposal` | 吉利新建提案 | `proposal-management` | 7 | 7 | 1 | 1 | 是 | 否 |
| `workflow:hague` | 海牙新申请 | `patent-application` | 7 | 7 | 2 | 2 | 否 | 是 |
| `workflow:jihua` | 季华实验室-文件导入 | `customer-collaboration` | 3 | 3 | 0 | 1 | 是 | 否 |
| `workflow:lawArticleRemarks` | 引用法条自动备注 | `official-sync` | 12 | 12 | 2 | 1 | 是 | 否 |
| `workflow:mideaOaFeedback` | 美的OA复审补正反馈 | `customer-collaboration` | 6 | 6 | 0 | 1 | 是 | 否 |
| `workflow:mismatchCheck` | 货不对板筛查 | `quality-inspection` | 4 | 4 | 0 | 1 | 是 | 否 |
| `workflow:monthlyReport` | 大客户月度报表 | `data-analytics` | 6 | 6 | 0 | 2 | 是 | 否 |
| `workflow:patent-annuity-verification` | 专利年费智能核查 | `quality-inspection` | 11 | 11 | 0 | 4 | 是 | 否 |
| `workflow:pct-pengcheng` | PCT鹏城专案 | `mail-processing` | 11 | 11 | 2 | 1 | 否 | 是 |
| `workflow:pct-reminder` | PCT提醒 | `mail-processing` | 11 | 11 | 2 | 1 | 否 | 是 |
| `workflow:pctNotice` | PCT官文下载上传 | `official-sync` | 4 | 4 | 1 | 1 | 是 | 否 |
| `workflow:publicationIntake` | 收文公布 | `official-sync` | 5 | 5 | 0 | 1 | 是 | 否 |
| `workflow:qihu360Workspace` | 360 专利工作台 | `proposal-management` | 14 | 14 | 5 | 3 | 是 | 否 |
| `workflow:tclTransfer` | TCL 官文上传 IPMS | `official-transfer` | 5 | 5 | 0 | 1 | 是 | 否 |
| `workflow:yunnanGridProposal` | 云南电网立案 | `proposal-management` | 15 | 15 | 3 | 1 | 是 | 否 |

汇总（跨工作流按规范 ID 去重）：可见节点 `104`（含 8 项未绑定能力）、折叠关系 `156`（`dependency: 127` 含 `conditional: 29`、`measurement: 29`）、`unverifiedLinks: 0`、`danglingDisplayLinks: 0`、`containsInConfirmedDeps: 0`、`unexplainedGaps: 0`、`representativeOnly: true`。

## 5. 三个可展开真实链路示例

1. **`workflow:agentQuota` → `parser:src/customer/xlsx-table.ts#downloadXlsxSheets`**（`confirmed`，不含 `downloadXlsxRows`）：`opensEntry → loads → calls`（3 边，折叠 2 个隐藏节点；UI 标注「代表路径（非穷举）」）。
2. **`workflow:hague` → `parser:src/background/hague-offline-pdf.ts#printOfflineHague`**（`conditional`）：4 边，折叠 3 个隐藏节点；UI 虚线 + `[条件]` 文本提示。
3. **`external:pdfjs-dist/legacy/build/pdf.mjs` 反向影响**（单一共享节点）：精确反向 BFS 仅高亮 **3 条**指向它的折叠关系（`引用法条自动备注`、`收文公布`、`360 专利工作台`），无无关兄弟边。

## 6. A/B 确定性与基准测试（`bench/bench.json`）

### 6.1 A/B 逐字节一致（`layout-a` vs `layout-b`）

- `layout-manifest.json`: `9087D2288E4EB25F8F29685F03B6C9119E210249A643319A3251ED8F44749210`
- `projection.json`: `7AC52F371AC3F668D81DA5143D2E40E6EF2278D4913AD908A91EA2AAA45BA964`
- `layout.json`: `21E916D97E625A1F4BEA3408A6E2C00E1035C9ACCB579798ED2EB31EB1AD6EA0`
- `layout-check.json`: `A7607909C829734FDF16BB46074AC7FC4B5070E5E9E6BF64C9A4BE0CC2D3B7CF`
- `preview/static-summary.html`: `D0B538135C778FBDF20D89E511D99A673C12B7C6287A9DC3707F5C023F454998`
- `layout-diff.json`: 104 个共有节点与 21 个锚点位移均为 `0`；`layout-inc` 无变更增量模式 `fallbackApplied: false`、`relaxationIterations: 1`。

### 6.2 真实业务图（warmup + 5 轮）

- 分离计时：`readMs = 28.82 ms`、`validateMs = 159.32 ms`、`indexMs = 7.21 ms`
- 中位投影+布局：**`53.85 ms`**（目标 ≤ 2000 ms）；中位交互 P95：**`0.04 ms`**（目标 ≤ 16 ms）
- 峰值 RSS：`360540 KiB`；输出体积：`327845 bytes`；`shuffleMismatches = 0`；增量无变化最大位移：`0`
- 空间质量：`workflowAnchorOverlapCount = 0`、`worldOverlapCount = 0`、`minWorkflowDistance = 1.778`、`minNodeDistance = 0.619`、`bounds.diagonal = 25.248`、`anchorsVisibleCount = 21/21`、`anchorsBelowOceanCount = 0`
- 屏幕标签遮挡率：`1920×1080` 为 **`0.095`（2/21）**（优化前 `0.19`）；`1366×768` 为 **`0.476`（10/21）**（优化前 `0.524`）
- 浏览器首帧（Playwright Chromium 1255，`browser-preview.json`）：`firstFrameMs = 646.95 ms`、`renderedVisibleNodes = 104`、`renderedDisplayLinks = 156`

### 6.3 真实工程图（`view: 'engineering'`，warmup + 3 轮）

- `visibleNodes = 1402`、`displayLinks = 2630`、`membershipLinks = 851`、`checkOk = true`、`medianProjectionLayoutMs = 472.09 ms`

### 6.4 合成 10k 压力图（`10,000` 节点 / `30,000` 边 / `1,000` 度 Hub，warmup + 5 轮）

- `hubInDegree = 1000`、`hubReachedWorkflowCount = 50`
- 实际每工作流访问量：`min = 5`、`median = 11`、`max = 32`、`total = 579`
- 中位投影+布局：**`2355.52 ms`**（目标 ≤ 10000 ms）；中位交互 P95：**`0.04 ms`**（目标 ≤ 16 ms）

## 7. 真实浏览器截图复核（6 张 PNG，gitignored）

- `01-overview.png`（1920×1080）：21/21 工作流与标签全部在画布安全区内，**无边缘裁切**。
- `02-hold-agentQuota.png`：按住聚焦高亮 6/6 可信依赖，右侧展开 `downloadXlsxSheets` 并标注「代表路径（非穷举）」，不含 `downloadXlsxRows`。
- `03-lock-pdf-hold-hague.png`：锁定 `pdfjs-dist` 期间按住 `hague`，虚线橙色标注 `[条件]` 依赖。
- `04-restored-pdf-lock.png`：松开后恢复 `pdfjs-dist` 反向影响，**仅高亮精确指向它的 3 条粉色依赖线**（修复了此前连带高亮 26 条无关边的问题）。
- `05-overview-1366x768.png`（1366×768）：响应式三栏 + display 层 auto-fit 缩放生效，**左右边缘锚点与标签均无裁切**。
- `06-oob-expand-zip.png`：锁定 `external:@zip.js/zip.js`，点击 `请款（当前范围外）` 的 `展开路径` 按钮后展开完整 8 跳路径与源码行号证据。

自动断言：`consoleErrors=[]`、`pageErrors=[]`、`blockedExternal=[]`、`pdfActiveLinkCount=3`、`aqHasRepresentativeLabel=true`、`oobExpandWorked=true`、退出码 `0`。

## 8. Phase 14.0-R 复验包（7 支脚本）复核

| 脚本 | 结果 |
| --- | --- |
| `acceptance-extra.mjs` | `passed 18 failed 0 of 18`（exit `0`） |
| `invariants.mjs` | 摘要一致、`11307` 证据全部存在、`78` 解析器/规则配对全有影响路径、首行处理器证据 `[]`（exit `0`） |
| `browser-smoke.mjs` | `selector.js bytes 14163 imports [] hasNodeOrStub false`（exit `0`） |
| `layout-input.mjs` | 三组预算逆序变化全为 **0**、`420` 次状态循环通过、源摘要未变（exit `0`） |
| `metadata-scope.mjs` | `Control true valid true`、`PASS rejected before loading external catalog`（exit `0`） |
| `locators.py` | `all references 11307 nonexistent locations 0`、`out of bounds Counter()`（exit `0`） |
| `real-check.py`（Python `jsonschema 4.26.0` Draft 2020-12） | `graph schema errors 0`、`evidence schema errors 0`、`Unusable source locators Counter()`、`Catalog metrics 29 29 graph-only 0 catalog-only 0`、`entry target count 21`（exit `0`） |
| Phase 14.1 三份 Schema Draft 2020-12 校验 | `layout-manifest.json`、`projection.json`、`layout.json`、`valid-layout-minimal.json` 均为 `0` errors；`invalid-layout-dangling-link.json` 按预期拒绝（`7` errors） |

## 9. 验收项矩阵（A01–A18，严格对应任务书 D3）

| 编号 | D3 验收条件 | 状态 | 证据 / 产物 |
| --- | --- | :---: | --- |
| A01 | 老命令、架构检查、工作台测试保持通过，原图和原始证据逐字节相同 | ✅ 通过 | `input-a` 摘要未变；`ocean:check` / `architecture:check` / `workflow-ocean` 全过 |
| A02 | 真实工作流全量遍历，直接边对照暴露隐藏路径，未解释缺口 0 | ✅ 通过 | 三组预算（`5/300`、`5/2831`、`12/2831`）均为 `unexplainedGaps=0` |
| A03 | 代理人数据统计含 Sheets 不含 Rows，展开可见 `opensEntry → loads → calls` | ✅ 通过 | `knowledge-ocean-projection.test.ts` + 截图 `02-hold-agentQuota.png` |
| A04 | 海牙离线打印反查仅海牙；PDF.js 三项精确反查；两条 360 历史别名归并且计量独立 | ✅ 通过 | `pdfActiveLinkCount=3` + 截图 `03`/`04` |
| A05 | `W→入口→模块→P→符号→R` 分两段；多路径合并保留来源等级，不跨工作流串线 | ✅ 通过 | 含双工作流抗串线单测 |
| A06 | 归属/类型/重导出/计量/运行观测/条件/候选分层；未绑定能力无伪引用 | ✅ 通过 | `containsInConfirmedDeps=0`、`unboundCapabilities=8`、`ko-toggle-unverified` 面板 |
| A07 | 空图/单节点/孤岛/双向环/深链/同名异 ID/多重边/缺分类/长中文标签受控；非法输入拒绝 | ✅ 通过 | `knowledge-ocean-layout.test.ts` A07 |
| A08 | `depth`/`limit`/`maxPaths` 分别收紧，区分裁剪，0 悬空线，支持范围外展开 | ✅ 通过 | `budgetStatus` + `06-oob-expand-zip.png` |
| A09 | 双进程、逆序与 10 轮洗牌规范几何一致 | ✅ 通过 | 双子进程 CLI 5 文件逐字节一致 + 10 轮洗牌 + `layout-input.mjs` 逆序 0 变化 |
| A10 | 标签/行号变更不重排；增删、新分类、跨类、共享度变化给出锚点位移和 P95 | ✅ 通过 | 锚点位移 `0`、未受影响 `P95 <= 0.02` |
| A11 | 破损前序/版本不兼容/未知摘要/重复 ID/异常坐标拒绝或显式回退，不覆盖旧结果 | ✅ 通过 | 含 `invalid-layout-dangling-link.json` 与原子发布保护 |
| A12 | 按住→移出→释放、锁定→临时聚焦→恢复、丢焦/中断/Esc/键盘/低动效 | ✅ 通过 | `knowledge-ocean-preview.test.ts` A12 + 截图 `02`/`03`/`04` |
| A13 | ≥500 次切换 0 次布局求解，源图摘要不变，异步 `generationId` 防护 | ✅ 通过 | `layoutSolveCount=0` |
| A14 | ≥10 次挂载/销毁监听、观察者、定时器、RAF 归零，无 WebGL 可读兜底 | ✅ 通过 | `static-summary.html`（`escapeHtml` 加固） |
| A15 | 全部 8 个浏览器安全模块 Vite `chrome108` 构建 0 警告/0 `node:*`；`src/` 0 引用 | ✅ 通过 | `knowledge-ocean-projection.test.ts` + `preview.test.ts` |
| A16 | 双视口首屏可找到全部工作流，4+ 真实画面可复查，回环/CSP/防穿越 | ✅ 通过 | `01`/`05` 双视口无裁切；回环/CSP/穿越拒绝通过 |
| A17 | 真实业务图、工程图与 10k/30k/1k-hub 合成图均可运行并输出访问量/截断数 | ✅ 通过 | `bench/bench.json` + 自动化 10k 测试 |
| A18 | 新增合成工作流与计量仅改 fixture 即可自动入图 | ✅ 通过 | `knowledge-ocean-layout.test.ts` A18 |

## 10. 已知局限与 Phase 14.2 建议

1. `1366×768` 视口下所有 21 个工作流锚点与标签已无边缘裁切，但密集区域默认标签重叠率仍为 `0.476`（`1920×1080` 为 `0.095`），建议 Phase 14.2 在 Three.js 标签层引入屏幕空间力避让与按优先级动态折叠。
2. 5 条工作流（`billing`、`file-manage`、`hague`、`pct-pengcheng`、`pct-reminder`）命中 `visitLimit=300`，范围外路径已支持按需展开；正式场景可复用同一交互模式。
3. 源图 90 项静态未解析项按既有口径保留为已知覆盖边界，待后续独立专项处理。

## 11. Phase 14.1-R 复验包修复记录（`cb158aa5` → 二次 CR 收口）

针对 `PatMail-Phase14.1-cb158aa5-repro.zip` 暴露的 4 组反例及二次 CR 发现的边界问题，已完成全部修复与验证：

1. **可达性与待核验边隔离（`routes.mjs`）**：
   - `ocean-selectors.mjs` 新增可选 `credibleOnly` 选项；`ocean-projection.mjs` 在 `finalizeLinks` 先对全量 `sortedProofs` 聚合完整 `workflowIds` 与 `worstGrade` 再截断 UI 备选路径。
   - `forwardAdj`/`inDegreeByNode` 与 `unboundCapabilities` 均排除 `candidate`/`unresolved` 边，防止待核验边虚增基础设施度数或错误绑定能力。
   - 真实工程图（`maxAlternatives=4`）从 `lost: 2117 / missingLinks: 3386` 修复为 **`0 / 0`**；全部 6 个合成反例 PASS。
2. **增量空位、脏前序回退、深度语义校验与源快照门禁（`extra.mjs`）**：
   - `ocean-layout-core.mjs` 采用两阶段工作流锚点分配（先继承并占用全部已有锚点，再分配新增/迁类节点），9/9 分类增量测试 `collisions: []`；`validatePreviousLayoutForIncremental` 校验 `anchors` 一致性并复算 `geometryDigest`/`layoutDigest`。
   - `ocean-layout-check.mjs` 强制要求 `projection.config`、复算 `projectionDigest`、校验 `link.resolution` 与 `proofs` 最弱等级、`proof.workflowId` 归属（含中间段反向可达性 `PROOF_OWNER_UNREACHABLE`）以及源快照边等级/证据闭合（**即使重算摘要后篡改依然被拦截**）。
   - `ocean-layout-cli.mjs` 在 `layout` 与 `check --snapshot` 统一执行 `validateKnowledgeOceanSnapshot` 拒绝过期源快照。
3. **多文件事务回滚发布（`publish.mjs`）**：
   - `ocean-layout-io.mjs` 覆盖发布前备份原字节，任意 `renameSync` 失败（如 `EBUSY`）时逆序回滚并清理临时文件：`{"refused":true,"thrown":true,"changed":[],"postValid":true,"codes":[]}`。
4. **预览监听泄漏、RAF 合并与画布外释放（`live.mjs` / `screen.mjs`）**：
   - `ocean-preview-app.mjs` 拆分 `listCleanups`/`inspectorCleanups`/`cleanups` 作用域清理，合并重复 `requestAnimationFrame`，在 `window` 上接管拖拽与按住释放，并在 `loadBundle`/`searchQuery` 变化时刷新列表。
   - 20 次 `Space` 与 500 次按住/释放循环监听数恒定 `142`、`activeRafs: 1`、`afterDispose` 全 `0`、画布外释放零漂移（`drift: false`）。

# PatMail Phase 14.3 知识海洋运行回放（第一期）验收报告

## 1. 基线与逻辑提交链

- **验收起始基线**：`origin/main` = `cdcd017c176ca9e8fc91239d5a339f0b5ac16128`（保留工作区 11 个既有未提交年费/CNIPA 文件，零触碰、零混入）
- **逻辑提交链**：
  1. `96abd6cd` `fix(ocean): enforce pointer, view, and triple-digest consistency in bundle loaders`
  2. `1010e251` `feat(ocean): add read-only paginated local telemetry reader with account scope isolation`
  3. `8596bb6c` `feat(ocean): add pure verifiable runtime timeline projection and run comparator`
  4. `a0e5dfdb` `feat(ocean): integrate runtime replay timeline, 3D/2D overlays, and evidence drawer`
  5. `test(ocean): add runtime replay unit, integration, and isolated browser E2E suites`
  6. 本报告提交：`docs(ocean): document Phase 14.3 runtime replay contract, field matrix, and acceptance report`

## 2. Phase 14.2 加载一致性修复（先红后绿）

统一提取并共用于浏览器 `ocean-bundle-loader.ts` 与 Node `ocean-layout-io.mjs` 的纯校验逻辑（[ocean-bundle-validator.mjs](file:///d:/Users/Administrator/Desktop/插件/patmail-extension/src/knowledge-ocean/ocean-bundle-validator.mjs)）：

- `validateGenerationPointer(pointer, expectedView)`：严格校验 `schemaVersion === 2`、`contentId` / `generationDir` 格式与对应关系、`view` 与请求视图一致、以及 **`layoutDigest` / `projectionDigest` / `geometryDigest` 三个摘要齐全** 且 `contentId === "v2-" + layoutDigest.slice(0, 24)`。
- `validatePointerBundleConsistency(...)`：校验目录名、指针、清单、`projection.config.view` 及三项摘要完全一致；缓存 key 包含三项摘要且**缓存命中时同样执行一致性校验**。
- **并发与取消**：`requestSeqByView` + `isLatestRequest(view, seq)` 防止先发后到覆盖新状态/缓存（过期请求返回 `STALE_REQUEST`）；`AbortController` 取消返回 `ABORTED`；失败时仅允许回退到**同视图**最近一次验证成功的包并显式标记 `rolledBack: true`。

## 3. 真实本地遥测事件与字段审计矩阵

基于 `src/telemetry/contracts/events.ts`、`persistence/indexed-db.ts`、`core/run-context.ts`、`adapters/workflow-session.ts`、`lifecycle/observer.ts`、`network/normalizer.ts` 与 `src/workflow/wal.ts` 源码核实（**不凭类型声明猜测线上一定有值**）：

| 事件类型 | 协议声明 | 源码实际采集位置 | 可映射至静态图谱的稳定标识 | 局限 / 说明 |
| --- | --- | --- | --- | --- |
| `workflow.opened` | 是 | `workflow-session.ts` / `observer.ts` | 无（仅页面访问） | **不含 `runId`**，仅计入 `visitEvents`，不进入运行步骤 |
| `workflow.started` | 是 | `observer.ts` / `sdk.ts` | `workflow:${workflowId}` | **只点亮工作流自身节点**，不点亮整条静态下游路径 |
| `workflow.completed` / `failed` / `cancelled` / `blocked` / `interrupted` / `partially_completed` | 是 | `observer.ts` / `sdk.ts` | `workflow:${workflowId}` | 缺终态时标为 `incomplete`（`记录不完整`），不推断成功或失败 |
| `step.started` / `completed` / `failed` / `skipped` / `retried` | 是 | `observer.ts` / `workflow-session.ts` | `trace.capabilityId`、`attributes.assetNodeId` 或精确 `trace.stepId`（含 `:` 规范 ID） | 普通自由文本 `stepId` **无法精确映射**，保留在时间轴并标 `no_exact_node_id`；`step.skipped` 永不点亮 |
| `business.item.*` | 是 | `observer.ts` | `metric:${workflowId}:${metricId}@v${measurementVersion}` | 仅当 `attributes.metricId` 唯一命中当前工作流子图计量节点时映射 |
| `api.request.*` / `agent.request.*` | 是 | `network/normalizer.ts` | `httpMethod` + `apiPath` + `systemId`/`apiHost`（+ `apiAction`） | 多候选标 `ambiguous`，缺签名或主机冲突标 `unmapped` |
| `wal.intent.persisted` / `wal.request.dispatched` / `wal.receipt.verified` / `wal.not_sent` / `wal.pending_verification` | 是 | `src/workflow/wal.ts` | 默认无（仅含 `walStep` 文本） | 区分请求发出/收到回执/核验成功/待核验/未发送；**不调用 WAL 恢复或重放** |

## 4. `sequence` 作用域、排序与严格映射规则

- **`sequence` 作用域**：在 `indexed-db.ts` 中由本地 `installations` 单例 `nextSequence` 原子递增，**仅在单个终端 `installationId` 内单调**。跨终端同账号同 `runId` 时间线**绝不比较不同 `installationId` 的 `sequence`**，且保留每步终端来源。
- **稳定排序**：(1) `occurredAt` 解析毫秒数升序；(2) 同 `installationId` 时按 `sequence` 升序；(3) 生命周期阶段序（`visit < workflow_start < step_start < dispatched < receipt_received < retried < step_completed < verified < pending < skipped < failed < workflow_end`）；(4) `installationId`、`attemptId`、`eventId` 稳定字典序。
- **只读与隔离**：`TelemetryOutboxStore.listAuthorizedWorkflowRunsPage` / `listAuthorizedRunEventsPage` 全程使用 `'readonly'` 事务与 `by_sequence` 游标分页（禁止全表 `getAll()`）；强制校验 `subjectRef`、`organizationId`、`bindingVersion` 与 `isRecordInActiveOrg`；账号切换/退出/冲突/授权失效时立即停止播放、中止读取并清空旧数据。
- **默认关闭与回退开关**：
  - 进入探索页默认处于静态模式（`replayActive = false`），0 次 IndexedDB 读取。
  - 运行时免发版回退开关：`localStorage.setItem('patmail.knowledgeOcean.runtimeReplay.disabled', '1')`。

## 5. 验证结果与性能/资源实测

| 验证项 | 命令 / 场景 | 结果 |
| --- | --- | --- |
| 类型检查 | `pnpm --dir patmail-extension typecheck` | **exit 0** |
| 架构检查 | `pnpm --dir patmail-extension architecture:check` | **exit 0**（857 文件 / 2,743 边 / 0 环 / 0 错误） |
| 目录 / 文档 / 密钥 | `observability:catalog:check` / `docs:check` / `scan:secrets` | **全部 exit 0**（21 workflows / 29 metrics，0 errors） |
| ESLint（本轮修改文件） | `pnpm --dir patmail-extension exec eslint ...` | **exit 0**（0 errors, 0 warnings） |
| 核心单测与架构测试 | `knowledge-ocean-core` (6/6) / `knowledge-ocean-runtime-replay` (4/4) / `knowledge-ocean-phase14-2` (10/10) / `telemetry-boundaries` (6/6) | **全部 PASS** |
| 双目标构建与校验 | `build:ci` + `verify:manifest` + `verify:dist` / `build:chrome108` + `verify:chrome108`（509 JS） | **全部 exit 0** |
| 静态探索 E2E | `node patmail-extension/tests/e2e/knowledge-ocean-explorer.e2e.mjs` | **exit 0**（`coldEnterMs=1317ms, workflows=21, externalRequests=0`） |
| 运行回放 E2E（默认 `dist/`） | `node patmail-extension/tests/e2e/knowledge-ocean-runtime-replay.e2e.mjs` | **exit 0**（`forbidden=0`） |
| 运行回放 E2E（`dist-chrome108/`） | `PATMAIL_BUILD_TARGET=chrome108 ... node ...` | **exit 0**（`forbidden=0`） |

### 隔离浏览器性能与资源稳定性（SwiftShader，终点为首帧可交互，无固定等待）

| 指标 | `dist/` (default) | `dist-chrome108/` |
| --- | ---: | ---: |
| 冷进入首帧可交互（`coldEnterMs`） | `1,373.51 ms` | `1,197.35 ms` |
| 20 轮同页重新进入 P50 / P95 | `2,508.3 ms` / `8,133 ms` | `2,628.06 ms` / `7,963.52 ms` |
| 500 次快速切换 `trackedResources` | `175 → 175` | `175 → 175` |
| 500 次切换 `layoutSolveCount` | `0` | `0` |
| 回放期外网/遥测上传/业务/WAL 副作用 | `0` | `0` |

## 6. 未执行项与第一期剩余限制

- 未执行物理 Chrome 108 / 360 浏览器硬件 GPU 终端真机回归（当前通过 `build:chrome108` + `verify:chrome108` + Chromium `PATMAIL_CHROME108_COMPAT_SHIM=1` E2E 覆盖）。
- 未连接真实生产账号与日常 Chrome 浏览器进行线上回放采样。
- 现有 `step.started` / `wal.*` 多数仅携带自由文本步骤名而非规范图谱节点 ID，第一期严格保持 `unmapped` 呈现并说明原因，不做模糊名称或时间邻近猜测；后续若需提高自动映射率，应在采集端显式写入稳定的 `capabilityId` / `assetNodeId` / 完整 HTTP 签名。
- 本期不包含自动修复、业务重执行或工作流编排，且**未**推送、打标签或部署生产。

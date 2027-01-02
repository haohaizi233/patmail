# Phase 14.6-R2 验收报告：临时编辑器来源正确性、字段证据、交接校验与真实隔离验证

> 基线提交：`a7b1ded7b5f9b6d995c407e24d89e155e2e716b4`（基于 `14.6-A..D` 与 `14.6-R`）  
> 工作区状态：**未提交 / 未推送 / 未部署**（按任务边界保持工作区差异待独立验收与签收）  
> 环境：`Windows PowerShell 5.1` · `node v26.13.0` · `pnpm 12.16.1` · Playwright Chromium `159.0.8154.6`（SwiftShader WebGL）

## 1. 基线复现与修复前后对照（6 缺陷 + 4 对照）

独立复现包（`PatMail-Phase14.6-a7b1ded7-Repro.zip`）在基线 `a7b1ded7` 上精确复现 `6 failed | 4 passed (10)`（退出码 `1`，探针文件运行后已自动清理）。

| 编号 | 级别 | 修复前（`a7b1ded7`） | 修复后（本轮工作区） | 真实代码入口 / 永久回归 |
| --- | --- | --- | --- | --- |
| R2-01 | P1 | 删除 B、A 后新建 C 复用 `step-2`，移到 F 前后 F 静默改读 `a`，阻断项为 0 | 会话内单调序号 `nextStepSeq` + `issuedStepIds` + `removedStepTombstones` 保证新建 C 为 `step-4`；删除 B 先预览受影响消费者，确认后主动解绑并记录 `brokenBindingsByStepId`（必填和可选均保留断链提示）；移动 C 至 F 前仍保持断链，仅显式确认改接后清除 | `session-commands.ts`、`WorkflowCapabilityEditor.vue`、`WorkflowPage.vue`；单测 3 种子随机属性序列 + 双目标 E2E Story 1 |
| R2-02 | P1 | `WorkflowCapabilityEditor.vue` 用 `v-model="inp.type"` 直接改写 `workflow.inputs`，`session.inputs` 仍为 `string`，`dirty=false`，阻断项 0 | 临时模式全面改为受控 `:model-value` / `:value` 与显式事件；`session.inputs` 为权威模型，`workflow.inputs` 由 `projectWorkflowInputsFromEvidence()` 投影；仅改一次类型同步更新双模型、立刻产生 `TYPE_MISMATCH` 阻断、`dirty=true`、返回触发放弃确认（默认焦点在「继续编辑」），改回文本阻断消失；array→非array 清空原字段与完整性，支持三态完整性（`unknown`/`partial`/`complete`），保留 `number`/`object` 等类型不降级，重命名冲突时控件自动回弹 | `WorkflowCapabilityEditor.vue`、`session-commands.ts`；真实 SFC 挂载测试（含仅传 `onUpdateInputs` 的最小挂载）+ 双目标 E2E Story 2 |
| R2-03 | P2 | 调用 `reassessHandoffSession` 后 `declaredOutputItemFields` 丢失为 `undefined`，`structurally_valid` 降级为 `review` | 深拷贝保存 `declaredOutputItemFieldsByStepId`（按 `editorStepId` 索引，与输入字段及派生 `fieldEvidence` 分离）；连续复评严格幂等；更名/改标题/改无关参数保留状态；语义等价校验新增交换输出字段负例检测 | `validate-and-map-handoff.ts`；`knowledge-ocean-handoff-r2.test.ts` + 双目标 E2E Story 3 |
| R2-04 | P2 | 将 `rulesVersion` 改为 `outdated` 仍被接受 | 先校验 `rulesVersion` 为非空字符串，再与权威 `catalogIndex.rulesVersion`（及宿主预期值）严格匹配；同时严格校验 `sourceRevision` 为非负安全整数（禁止非法值回退为 `0`） | `validate-and-map-handoff.ts`；`knowledge-ocean-handoff-r2.test.ts` |
| R2-05 | P2 | 删除 `catalogSignature` 仍被接受；`graphContentId` 省略可跳过比对 | 先校验 `catalogSignature` 为非空字符串再比对；宿主预期 `graphContentId` 时不可省略；`HandoffProposal` 携带规范化 `contentDigest`（排除 `selectedSourceStepId`，同一内容定位保留勾选、内容/规则/目录变化重置勾选）；宿主 `WorkflowPage.vue` 通过 `createHandoffReviewAuthority()` 管理一次性审阅凭据，错误提示提供「重新检查」 | `validate-and-map-handoff.ts`、`session-commands.ts`、`KnowledgeOceanHandoffReview.vue`、`KnowledgeOceanExplorer.vue`、`WorkflowPage.vue` |
| R2-06 | P2 | 90,000 个「例」JSON 长度 91,276，实际 UTF-8 **271,276 字节** (>262,144) 仍被接受 | 源端与接收端统一调用纯函数 `measureUtf8ByteLength` / `measureSerializedJsonUtf8Bytes`（`TextEncoder` + 纯 JS 代理对回退，不依赖 Node `Buffer`）；接收端在读取/过滤前对原始载荷执行 UTF-8 字节与深度/循环引用检查，且严格拒绝非布尔 `required`、非字符串 `label`/`itemFields`、非法 `declaredOutputItemFields` | `handoff-proposal.ts`、`validate-and-map-handoff.ts`；含 `262143`/`262144`/`262145` 精确边界测试 |
| 对照 1–4 | — | 合法声明映射（`executionAllowed=false`、`saved=false`）、过期修订、错误目录签名、整数输出接数组参数均正确 | 全部继续保持正确通过/拒绝 | `knowledge-ocean-handoff.test.ts` + `knowledge-ocean-handoff-r2.test.ts` |

## 2. 场景映射表（原场景 → 本轮用例 → 真实入口 → 结果）

| 场景编号 | 原验收故事 | 本轮永久用例 | 真实入口 | 结果 |
| --- | --- | --- | --- | --- |
| R2-01 | 不同来源 A/B → F，删 B/A、建 C、移到 F 前、显式重绑、返回保留原图 | `knowledge-ocean-handoff-r2.test.ts`（含 3 种子随机序列、多消费者删除预览、可选参数断链、32 步/128 绑定上限） + `knowledge-ocean-handoff.e2e.mjs` Story 1 | `WorkflowPage.vue` + `session-commands.ts` + `WorkflowCapabilityEditor.vue` | `PASS` |
| R2-02 | 输入类型改为整数，双模型/诊断/dirty/返回确认同步 | `knowledge-ocean-handoff-r2.test.ts` 真实 SFC 挂载（含重复重命名回弹、`number`/`object`、`array→string→array` 清空、三态完整性、最小挂载） + E2E Story 2 | `WorkflowCapabilityEditor.vue` + `ThemeSelect.vue` + `WorkflowPage.vue` | `PASS` |
| R2-03 | 输出字段声明保留与幂等复评 | `knowledge-ocean-handoff-r2.test.ts`（双次幂等、改名/标题、字段改坏与恢复、交换输出负例） + E2E Story 3 | `validate-and-map-handoff.ts` | `PASS` |
| R2-04/05 | 规则/目录/图谱/修订严格匹配与审阅失效 | `knowledge-ocean-handoff-r2.test.ts`（含 `KnowledgeOceanHandoffReview.vue` 挂载与 `createHandoffReviewAuthority`） + E2E Story 4 | `validate-and-map-handoff.ts` + `KnowledgeOceanHandoffReview.vue` + `KnowledgeOceanExplorer.vue` | `PASS` |
| R2-06 | UTF-8 实际字节 256 KiB 限制与严格类型 | `knowledge-ocean-handoff-r2.test.ts`（ASCII/中文/Emoji、262143/262144/262145、循环引用、错误类型） | `handoff-proposal.ts` + `validate-and-map-handoff.ts` | `PASS` |
| R2-07 | 开关同页通知 / 跨页 `storage` / 账号切换 / 路由离开即时清空 | `knowledge-ocean-handoff-isolation.test.ts` + E2E Story 4（含捕获并修复同页 `CustomEvent` 未监听缺陷） | `explorer-gate.ts` + `KnowledgeOceanExplorer.vue` + `WorkflowPage.vue` | `PASS` |
| R2-08 | 生产快照构建函数 + 假时钟 120ms/500ms/`pagehide`/卸载 + 实时写调用监听与非跳过 IDB 审计 | `knowledge-ocean-handoff-isolation.test.ts`（直接导入生产 `buildWorkflowDeskSnapshot` + 负对照） + E2E `installWriteCallSpy` & `auditZeroPersistence` | `workflow-desk-snapshot.ts` + `WorkflowPage.vue` | `PASS` |
| 6 步/完整演示 | 4 步 3 线 1 输入（解析→过滤→去重→导出）、2D/3D、减少动画、1280×720/1366×768/1920×1080 | `knowledge-ocean-handoff.e2e.mjs` Story 6 + 几何/焦点断言 + `default` & `chrome108` | 完整扩展 `dist/` 与 `dist-chrome108/` | `PASS` |

## 3. 命令与退出码汇总

| 命令（`patmail-extension`） | 退出码 | 关键结果 |
| --- | --- | --- |
| `pnpm observability:catalog:check` | `0` | 21 workflows, 29 metrics, 2 legacy aliases, digest `b08edec0891b` |
| `pnpm ocean:scan` | `0` | 2995 nodes, 9639 edges, 11860 evidence, 0 failedFiles |
| `pnpm ocean:check` | `0` | `ok: true, errors: []` |
| `pnpm exec vitest run tests/unit/knowledge-ocean tests/unit/workflow/capabilities-engine.test.ts tests/unit/qa-reaccept.test.ts tests/integration/e2e-shards.test.ts --maxWorkers=2` | `0` | 12/12 文件，104/104 通过（含 `knowledge-ocean-handoff-r2.test.ts` 14/14 与真实挂载 `WorkflowPage.vue` 的 `knowledge-ocean-handoff-workflow-page.test.ts` 1/1） |
| `pnpm exec vitest run tests/architecture/knowledge-ocean --maxWorkers=1` | `0` | 13/13 文件，74/74 通过，0 跳过 |
| `pnpm architecture:check` | `0` | 25/25 文件，109/109 通过（0 cycles, 0 hard errors） |
| `pnpm typecheck` | `0` | 0 错误 |
| `pnpm lint` | `0` | ESLint 基线门禁通过（0 errors, 0 warnings） |
| `pnpm format:check` | `0` | All matched files use Prettier code style |
| `pnpm docs:check` | `0` | 0 errors, 0 legacyIssues, 0 grandfathered |
| `SME_SNAPSHOT_STUB=1 pnpm build:ci` + `verify:dist` | `0` | `dist/` 664 文件校验通过 |
| `SME_SNAPSHOT_STUB=1 pnpm build:chrome108` + `verify:chrome108` | `0` | `dist-chrome108/` 509 JS 文件校验通过（`minimum_chrome_version=108`） |
| 生产包 `__PATMAIL_KNOWLEDGE_OCEAN_TEST_API__` 扫描 | `0` | `dist`: 0 命中；`dist-chrome108`: 0 命中 |
| `SME_SNAPSHOT_STUB=1 pnpm build:e2e` + `build:e2e:chrome108` | `0` | 均构建成功 |
| `node scripts/ci/run-e2e.mjs knowledge-ocean-handoff`（`default` / `chrome108`） | `0` / `0` | `default` 82.7s PASS；`chrome108` 91.0s PASS（含真实普通脏草稿 `recovery.put` 正向对照、全三档视口几何断言，0 errors，0 leaks） |
| `pnpm test:e2e:chrome108` | `0` | 9/9 全部通过（`extension`, `limits`, `workflow-center-v3`, `qihu360-pdf-compat`, `knowledge-ocean-explorer`, `knowledge-ocean-impact`, `knowledge-ocean-composition`, `knowledge-ocean-handoff`, `knowledge-ocean-runtime-replay`） |
| `default` 关联 E2E（`workflow-custom-capabilities` / `composition` / `explorer` / `runtime-replay` / `workflow-center-v3`） | `0` | 均 PASS（5.6s / 141.8s / 86.0s / 74.9s / 107.3s） |

## 4. 读写审计与边界声明

- **实时写入监听与非跳过审计**：`knowledge-ocean-handoff.e2e.mjs` 在 `page.addInitScript` 注入写调用监听（`Storage.prototype.setItem`、`IDBObjectStore.prototype.put/add`、`chrome.storage.local.set`、`PATMAIL_RECOVERY_RPC` put），且 `auditZeroPersistence` 不再吞掉 `IndexedDB` 读取异常。同时包含负向自检（合成 `ko-temp-probe-selfcheck` 必须命中）与正向对照（正常页面写入必须被捕获）。实测 `lsHits=[]`、`csHits=[]`、`idbHits=[]`、`spyHits=[]`、`urlHit=false`、`downloads=[]`。
- **同页开关修复记录**：实测 E2E 过程中捕获并修复了 `explorer-gate.ts` 的真实同页通知缺陷（原 `subscribeKnowledgeOceanGateChange` 仅注册内存 `Set`，未监听 `window` 的 `patmail:knowledge-ocean-gate-change` 自定义事件）。修复后浏览器环境走 `window` 事件、无 DOM 环境回退 `Set`，单次触发不重复。
- **未运行项（NOT RUN）**：
  - 远端 GitHub Actions CI（按要求不提交/不推送）。
  - 完整 `test:e2e:full` 全仓 35 场景（本轮已跑通 `chrome108` 9/9 及 `default` 关联 4 场景；未修改其他业务工作流）。
  - 实体 360 / Chrome 108 浏览器二进制实机测试、物理 GPU（非 SwiftShader）帧率压测、真实生产账号验收。

## 5. 分阶段性能数据（20 轮原始样本，纯计算与 E2E 分开）

### 5.1 纯计算微基准（Vitest，无 UI/等待，200 轮）

- `buildHandoffReview`: `p50=0.053 ms / p95=0.152 ms / max=3.386 ms`
- `validateAndMapHandoff`: `p50=0.079 ms / p95=0.210 ms / max=1.620 ms`
- `composition-bench`（8 caps）: `p50=0.081 ms / p95=0.155 ms / max=0.194 ms`
- `composition-bench`（100 caps / 32 steps / 128 binds）: `p50=0.843 ms / p95=1.596 ms / max=3.690 ms`

### 5.2 端到端交互时长（`knowledge-ocean-handoff.e2e.mjs`，20 轮，含自动化等待与 SwiftShader 渲染）

| 指标 | `default` | `chrome108`（`test:e2e:chrome108` 轮次） |
| --- | --- | --- |
| `coldPageLoad` (n=20) | `p50=328.999 / p95=1114.363 / max=1136.065 ms` | `p50=347.831 / p95=1191.894 / max=1202.272 ms` |
| `coldEnterOcean` (n=20) | `p50=951.136 / p95=1091.348 / max=8941.478 ms` | `p50=958.339 / p95=1258.669 / max=8257.3 ms` |
| `warmReviewOpen` (n=20) | `p50=148.421 / p95=185.605 / max=226.221 ms` | `p50=149.88 / p95=217.354 / max=246.001 ms` |
| `handoffOpenEditor` (n=20) | `p50=57.68 / p95=68.235 / max=69.685 ms` | `p50=44.046 / p95=56.523 / max=59.25 ms` |
| `handoffReturnOcean` (n=20) | `p50=43.246 / p95=171.476 / max=173.026 ms` | `p50=34.364 / p95=48.472 / max=66.059 ms` |
| `trackedResources`（20 轮前后） | `225 → 225`（0 泄漏） | `225 → 225`（0 泄漏） |
| `zeroPersistence / consoleErrors` | `true / 0` | `true / 0` |

## 6. 深度 CR 修复清单（二轮收口）

- **CR-1**：`WorkflowCapabilityEditor.vue` 临时模式切换参数来源时按类型兼容挑选默认输入/上游输出，并统一走 `bindParam` 原子事件；`session-commands.ts` 的 `updateHandoffStepBindings` 增加等价无操作判定，且仅对新增/变更键执行阻断校验（避免同一步另一参数因类型变更失效时锁死合法兄弟参数编辑）。
- **CR-2**：`validateAndMapHandoff` 与 `WorkflowPage.vue` 增加 `expectedContentDigest` 严格核验，杜绝同 `scopeToken` / `sourceRevision` 下的内容篡改。
- **CR-3**：`updateHandoffInputFields` 增加归一化无操作判定，无实质变化时不递增 `sessionRevision`。
- **CR-4 / CR-5**：扩充 `knowledge-ocean-handoff-r2.test.ts` 至 14/14，新增真实挂载 `WorkflowPage.vue` 的 `knowledge-ocean-handoff-workflow-page.test.ts`（1/1，覆盖真实 120ms/500ms 定时器、目录热更新、`Escape` 不丢弃、`pagehide`、同页开关/`chrome.storage`/账号 A→B→A/路由离开强制清空及全部 `recovery.put` 载荷审计）。
- **CR-6**：升级 `knowledge-ocean-handoff.e2e.mjs` 补齐 Story 5 真实普通脏草稿 `recovery.put` 正向对照（捕获 `ORDINARY_DIRTY_EDIT_R2`），并在 `1280×720` / `1366×768` / `1920×1080` 三档视口核验审阅摘要、断链提示与重绑确认按钮、临时编辑横幅、输入类型下拉、返回按钮、滚动定位参数与退出确认弹窗。

> 长尾说明：`coldPageLoad` / `coldEnterOcean` 存在约 `850–1010 ms` 的双峰分布（`~100–270 ms` 快路径 vs `~900 ms` WebGL/SwiftShader 首帧或后台调度冷启），热路径 `handoffOpenEditor` / `handoffReturnOcean` 稳定在 `30–59 ms`。

## 6. 剩余风险与回滚步骤

- **剩余风险**：真实 360 / Chrome 108 实体浏览器与物理 GPU 尚未实测；若需开发者手工在 DevTools 改写 `localStorage` 开关，需同时派发 `patmail:knowledge-ocean-gate-change` 或刷新页面（已写入契约文档）。
- **紧急回滚**：设置 `localStorage.setItem('patmail.knowledgeOcean.handoff.disabled', '1')` 并派发 `patmail:knowledge-ocean-gate-change`（或刷新页面），默认开关常量始终保持 `false`。

# Phase 14.8 受控试运行与沙箱验证契约

## 1. 目标与硬边界
- 仅允许对已保存、兼容、未归档的个人设计版本（`kd_*`）发起一次显式、只读、无业务副作用的本地沙箱试运行。
- 严禁发起真实知易通接口请求、读取业务 Cookie/Token、写入 IndexedDB/localStorage/chrome.storage/telemetry/recovery/catalog-store、生成真实 XLSX 字节或触发浏览器下载。
- `KNOWLEDGE_OCEAN_TRIALS_ENABLED` 默认关闭（`false`），并依赖 `explorer` 与 `designs` 开关均开启。
- 不扩大 `manifest.json` 的 `permissions` 与 `host_permissions`；不提前实现 Phase 14.9（正式业务执行与发布）。

## 2. 隔离架构（MV3 Sandbox + Classic Blob Worker）
- `trial-sandbox.html` 在 `manifest.json` 中声明为 `"sandbox": { "pages": ["trial-sandbox.html"] }`，并受严格 CSP 约束：
  `sandbox allow-scripts; default-src 'none'; script-src 'self' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'`
- 由 `vite.trial-sandbox.ts` 打包为自包含经典 IIFE（`trial-sandbox.js`），内部通过经典 Blob Worker 启动可强制终止的隔离线程（无 `type="module"`、无 `crossorigin`、无 `eval`、无 `new Function`）。
- 实测逃逸探针（T22）在真实 Chromium 中确认：
  - `origin === 'null'`（不透明来源）
  - `chrome === undefined`
  - `localStorage` / `indexedDB` 不可用
  - `fetch` / `XMLHttpRequest` / `WebSocket` 全部被 CSP 拒绝（`errorText: "csp"`）

## 3. 默认拒绝的能力准入策略（`TrialPolicy`）
以 `(capabilityId, capabilityVersion)` 为键，未知能力或版本一律拒绝：

| 能力 | 模式 | 默认状态 | 边界说明 |
| --- | --- | --- | --- |
| `file.parse-table@1` | `pure-local` | 启用 | 复用 `parseTablePure`，拒绝重复/危险表头及超限行列 |
| `data.filter-records@1` | `pure-local` | 启用 | 复用 `filterRecordsPure`，区分缺失与 `0`/`false`/`''` |
| `data.deduplicate-records@1` | `pure-local` | 启用 | 复用 `deduplicateRecordsPure`，保留首条顺序 |
| `easy.query-records@1` | `fixture` | 启用 | 仅使用离线合成夹具，零网络请求，结果带 `simulation: true` |
| `excel.export-sheet@1` | `artifact-preview` | 启用 | 仅返回行列/表头预览，`bytesGenerated: 0, downloaded: false` |
| `manual.confirm@1` | `manual-pause` | 启用 | 强制真实暂停，默认 `confirmed = false`，单次 token |
| `file.extract-wenhao@1` | `pure-local` | 禁用 | 默认未准入 |
| `proposal.parse-geely@1` | `pure-local` | 禁用 | 默认未准入 |

## 4. `TrialPlan` 与状态机
- 独立 `kind: 'ocean-trial-plan'`、`executionAllowed: false`、`trialOnly: true`，不含 `trustedContext`、`allowWrite`、`executors`。
- 旧 `compileWorkflowDefinition` 与 `runCompiledWorkflowPlan` 对 `ocean-trial-plan` / `ocean-sandbox-trial` / `trialOnly: true` / `kd_*` / `ko-temp-*` 一律拒绝（T23）。
- 状态机：`ready → running → waiting_confirmation → running → terminal`（`succeeded` / `failed` / `cancelled` / `timed_out` / `revoked` / `rejected`）。
- 任一时刻取消、超时、切号（`scopeKey` / `connectionVersion` / `authEpoch` / `telemetryEpoch` 变更）、关闭开关或卸载组件均幂等终止沙箱并清理内存缓冲。

## 5. 资源预算（`TRIAL_LIMITS`）
- 结构：最多 32 步、32 输入、128 绑定。
- 数据：输入 ≤ 256 KiB UTF-8、≤ 1,000 行、≤ 64 字段/行、单字符串 ≤ 4 KiB、嵌套深度 ≤ 8。
- 输出与消息：单步输出 ≤ 256 KiB、总保留结果 ≤ 1 MiB、单条协议消息 ≤ 512 KiB。
- 时间：单步 2s、纯计算链 15s、人工确认等待 60s、整次会话 90s。

# Phase 14.9 发布候选（RC）与生产执行资格审核契约

> 状态：已设计并实现（默认关闭，仅受控开启；**候选资格审核通过 ≠ 授权正式执行**）
> 参考基线：`main @ 92e501b004d670a5b0089cb6ef63405934285b0f`

## 1. 目标与硬边界

Phase 14.9 将个人已保存设计版本（`kd_*`）经过显式、只读、可复算的资格审核后，冻结为独立且不可变的**发布候选**（`kr_*`，`kind: 'ocean-release-candidate'`）。

| 语义维度 | Phase 14.9 约定 |
| --- | --- |
| 候选冻结 | 仅允许当前已验证知易通账号下的活跃、兼容、非归档设计版本冻结为 `kr_*` |
| 执行授权（`executionAllowed`） | **恒为 `false`**。资格通过仅表示“候选资格审核通过（尚未授权正式执行）” |
| 试运行持久化 | Phase 14.8 试运行保持零持久化；仅在用户显式确认创建 RC 时保存极小白名单证据摘要 |
| 生产目录 / 恢复 / 遥测 | 严禁写入 `catalog-store`、`recovery`、`telemetry`、`chrome.storage.local` 或普通工作台 |
| 权限与 CSP | 不扩大 `manifest.json` 的 `permissions` / `host_permissions`，不放宽沙箱 CSP |

## 2. ADR-002：独立 IndexedDB `patmail-ocean-releases`

- **决策**：新建独立 IndexedDB `patmail-ocean-releases`（schema v1），不复用 `patmail-ocean-designs`。
- **理由**：
  1. 隔离发布候选生命周期（`qualified` / `revoked`）与设计版本历史（`active` / `archived`），避免变更既有设计库 schema 与事务语义。
  2. 独立配额与降级：候选库异常或未来 schema 不会破坏已有个人设计读写。
  3. 诚实处理跨库边界：设计库与候选库分属两 DB，**不宣称具备跨库原子性**；宿主在提交前重读权威设计 head/version，提交后再次重读，若发生并发变化立即标记实时有效态为 `stale`。
- **Stores**：
  - `heads`：`keyPath: ['scopeKey', 'releaseId']`（索引 `by_scope_updated`、`by_scope_design`、`by_scope_state_updated`）
  - `versions`：`keyPath: ['scopeKey', 'releaseId', 'candidateVersion']`（只 `add`，严禁覆盖）
  - `receipts`：`keyPath: ['scopeKey', 'operationId']`（幂等回执与冲突检测）
  - `transitions`：`keyPath: ['scopeKey', 'releaseId', 'transitionSeq']`（不可变状态转移审计）
- **跨标签页失效通道**：`BroadcastChannel('patmail-ocean-releases-invalidation-v1')` + `localStorage` 键 `patmail.oceanReleases.invalidation.v1`，仅广播 `{ seq, ts }`，严禁携带 `scopeKey`、`releaseId`、输入输出或任何敏感正文。

## 3. 身份、状态机与非执行契约

- `releaseId` 前缀：`kr_*`
- `operationId` 前缀：`krop_*`
- `ReleaseCandidateV1`：`kind: 'ocean-release-candidate'`，`schemaVersion: 1`，`executionAllowed: false`
- `QualificationPlan`：`kind: 'ocean-release-qualification-plan'`，`schemaVersion: 1`，`executionAllowed: false`（仅用于静态审核与摘要绑定，不含 executor / headers / Cookie / Token / URL / `allowWrite`）

### 状态机（禁止任意 `setState`）

```text
draft_review (仅内存)
  ├─ blocked (含明确阻断原因)
  └─ eligible_for_confirmation
        └─ pending_commit
              ├─ qualified (资格已通过 · 未授权执行)
              ├─ conflict / rejected
              └─ cancelled
qualified → stale (即时重验计算) | revoked (不可逆)
stale → 新一轮审核 → 新不可变候选版本
revoked → 不可恢复为 qualified（重新审核仅产生新版本）
```

### 持久化状态 vs 即时有效状态

- **持久化状态**：`qualified` 或 `revoked`（写入不可变历史）。
- **即时有效状态**：`qualified` / `stale` / `revoked` / `blocked`。
  - 即使历史记录持久化为 `qualified`，只要源设计版本/修订/摘要/生命周期/兼容性、图谱 `graphContentId`、能力目录 `catalogSignature`、规则 `rulesVersion`、或策略 `policyVersion`/`policyDigest` 任一发生漂移，即时有效状态必须计算为 `stale`（展示“历史审核通过 · 当前已失效”）。

## 4. 权威生产资格策略（`ReleaseEligibilityPolicy`）

默认拒绝（`defaultDecision: 'deny'`），严格按 `(capabilityId, capabilityVersion)` 精确相等匹配（`step.capabilityVersion === entry.capabilityVersion === registryCap.version`）。

| 能力及精确版本 | 沙箱模式 | 策略结论 | Effect Taxonomy | 核验等级 |
| --- | --- | --- | --- | --- |
| `file.parse-table@1` | `pure-local` | 候选可审核 | `pure-computation` | `verified_by_code_and_test` |
| `data.filter-records@1` | `pure-local` | 候选可审核 | `pure-computation` | `verified_by_code_and_test` |
| `data.deduplicate-records@1` | `pure-local` | 候选可审核 | `pure-computation` | `verified_by_code_and_test` |
| `manual.confirm@1` | `manual-pause` | 可审核（禁止默认值 `confirmed: true` 充当人工确认） | `manual-confirmation` | `verified_by_code_and_test` |
| `easy.query-records@1` | `fixture` | **阻断**（`RELEASE_FIXTURE_ONLY_BLOCKED`） | `fixture-read`, `business-read`, `network`, `credential-access` | `declared_only` |
| `excel.export-sheet@1` | `artifact-preview` | **阻断**（`RELEASE_ARTIFACT_PREVIEW_BLOCKED`） | `artifact-preview`, `artifact-bytes`, `download` | `verified_by_code_and_test` |
| `file.extract-wenhao@1` | `disabled` | **阻断**（`RELEASE_CAPABILITY_UNCOVERED`） | `unknown` | `unverified` |
| `proposal.parse-geely@1` | `disabled` | **阻断**（`RELEASE_CAPABILITY_UNCOVERED`） | `unknown` | `unverified` |

任何未知能力、未知/不匹配版本、`write`/`internal`/`coupled`/`restricted` 风险级、未知副作用或额外权限需求一律 fail-closed。

## 5. 试运行证据与隐私白名单

- 宿主证据注册表（`src/app/workflow-trials/evidence-registry.ts`）使用私有内存 `Symbol` 令牌签发不可伪造的 `TrustedTrialEvidenceHandle`；UI 传入的任意 JSON（如 `{ succeeded: true, zeroBusinessWrites: true }`）一律拒收。
- 证据绑定完整作用域与 epochs、设计 ID/版本/修订/摘要、`planDigest`、`graphContentId`、`catalogSignature`、`rulesVersion`、策略/夹具版本、全部步骤能力与终态 `succeeded`。
- 抽屉正常关闭、切号、关开关、离开路由、设计被修改/归档/删除时立即吊销内存证据句柄。
- 允许落盘的 `PersistedTrialEvidenceSummary` 仅含版本、枚举、计数、时间戳、摘要与诚实免责声明：“受控合成试运行通过，未执行真实业务接口，不能替代生产集成测试”。严禁落盘原始输入/输出/样本/备注/堆栈/Cookie/Token/路径。

## 6. 独立审阅权威与 Feature Gate

- `createReleaseReviewAuthority()` 签发独立一次性内存票据（TTL ≤ 60 秒），绑定完整作用域/epoch/路由代次/开关代次/设计基线/图谱/目录/规则/策略/计划摘要/证据句柄/`operationId`/意图/nonce。
- Feature Gate：`KNOWLEDGE_OCEAN_RELEASES_ENABLED = false`（键：`patmail.knowledgeOcean.releases.enabled` / `patmail.knowledgeOcean.releases.disabled`），依赖 Explorer、Designs、Trials 全部开启，禁用优先，异常 fail-closed。
- 回滚：设置 `patmail.knowledgeOcean.releases.disabled = '1'` 或调用 `setKnowledgeOceanReleasesEnabled(false)`，同页与跨标签页立即失效并清空内存，历史候选保留只读。

## 7. 纵深防御边界

所有 `kr_*`、`krop_*`、`ocean-release-candidate`、`ocean-release-qualification-plan`、`executionAllowed: false` 与既有 `kd_*`、`ko-temp-*`、`ocean-design`、`ocean-trial-plan`、`trialOnly` 均在以下入口被显式拒绝：

- `compileWorkflowDefinition`
- `runCompiledWorkflowPlan`
- `normalizeWorkflowCatalog` / `parseExtraWorkflow`
- `parseTemplateImportJson`
- `recovery/executions`（`mirrorLocalExecutions` / `restoreLocalExecutions`）
- `createDenyingProductionExecutionAdapter`（测试/契约拒绝型适配器，`executorInvocations === 0`）

## 8. ADR-003：应用层提交凭据边界与权威图谱指针契约（Phase 14.9-R）

- **应用层 `commitPermit` 边界（R08）**：`src/workflow/releases/commit-permit.ts` 提供基于模块私有 `WeakMap` 的一次性 `ReleaseCommitPermit`，仅由 `release-service.ts` 在完成权威设计读取、资格重算与一次性审阅票据消费后签发；`createIndexedDbReleaseRepository()` 默认开启 `requireCommitPermit: true`，拒绝缺少或复用凭据的直写调用。需诚实说明：该机制是**应用层完整性边界**，防止业务代码或误用路径绕过审阅服务直写仓储，**不能替代**对拥有设备本地 JS 执行权限攻击者的防护。
- **权威图谱指针契约（R03）**：`src/knowledge-ocean/ocean-graph-pointer-provider.ts` 为轻量只读提供者（零 Three.js、零全量图谱扫描），仅以 `cache: 'no-store'` 读取 `assets/knowledge-ocean/business/current.json` 并复用 `validateGenerationPointer` 校验。任何加载中、网络失败、字段非法或占位值（如 `'graph-current'`、`'unknown'`、`'default'`、`''`）一律 fail-closed 视为不可用（资格审核阻断 `RELEASE_GRAPH_UNAVAILABLE`；实时有效态降级为 `stale` + `graph_unavailable`，展示「当前图谱无法核验」），严禁回退至历史 `version.source.graphContentId` 或 `head.graphContentId`。

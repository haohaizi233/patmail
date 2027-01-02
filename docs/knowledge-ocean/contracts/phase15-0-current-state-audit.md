# PatMail Phase 15.0 W0 现状审计与差异表

- **审计基线**：`main @ da49e1b1b67446a25058b2d35d891f9548b3b9cc`（`HEAD == origin/main`，ahead 0，behind 0）
- **上一阶段结论**：Phase 14.9-R 独立复验允许进入 Phase 15.0 隔离研发；**不是生产上线签收**。
- **物理真机状态**：**物理 Chrome 108 / 360 浏览器真机人工测试仍为 `NOT RUN`**；发布禁令保持不变。
- **本期定位**：仅实现企业发布审批与独立授权控制面（合成兑换正对照），**不开放任何真实生产执行**。

## 1. W0 前置探针复核（基线 `da49e1b1`）

| 探针 | SHA-256 | 退出码 | 实测结论 |
| --- | --- | ---: | --- |
| 原样 `original/independent-probe.mjs`（未修改） | `bc6d63f7d8b7e96d82b0da745fea7be0c52a24f7f6334056bcac6eb3bf88415b` | `2` | `positiveControl=true`；P01/P02/P03/P05/P07/P08 均 `reproduced: false`；P04/P06 因无 runner owner 被 `mintRunnerTrialEvidence` 拒绝返回 `null`，触发原探针 `assert.ok(tok)` 预期 fail-closed（**不将退出码 2 宣称为完整 PASS**） |
| 辅助 `register.mjs`（未修改） | `4ebba3d899585340b245da266743786a3d80d333ae01c3e367d8760a8491f54c` | — | 正常加载 |
| 独立适配 `adapted/independent-probe.mjs`（未修改） | `049a1e5d897cc152981e3136b9561d0d60fffd0180ac4fa91caa209931746a81` | `0` | `positiveControl=true`，**0/8 `reproduced`**，0 `probeError`；P04 6 项单字段变异均 `RELEASE_TICKET_INVALID`（0 写调用），正对照到达写边界返回 `PROBE_STOP`；P06 scope 重绑/重放/错 scope/错 epoch 全部 `false`，变异隔离 `pure-local` |

默认门禁复核：`KNOWLEDGE_OCEAN_RELEASES_ENABLED = false`（`patmail-extension/src/knowledge-ocean/explorer-gate.ts`）；拒绝型生产执行适配器返回 `executionAllowed: false`、`executorInvocations: 0`。

## 2. 三端现状与 W0 差异表

| 层 | 已有可复用资产 | 现状约束与风险 | Phase 15.0 新增落位 | 明确禁止扩展 |
| --- | --- | --- | --- | --- |
| **扩展（`patmail-extension`）** | `src/workflow/releases/{contracts,digests,eligibility,evidence,codec,candidate-plan,indexed-db,execution-boundary}.ts`；`src/app/workflow-releases/{release-service,review-authority}.ts`；`useDesignReleases.ts`；`ocean-graph-pointer-provider.ts`；`manifest.json`（含 `http://127.0.0.1/*`、`http://localhost/*`、`http://43.138.138.200:8099/*`） | 浏览器私有 `WeakMap`/token 不可跨设备证明身份或制品可信；EASY `operatorId`/`scopeKey` 不是企业人类主体；`executionAllowed: false` 不可改变 | `src/workflow/enterprise-control/{contracts,canonical,artifact,decoder,execution-boundary}.ts`；`src/app/enterprise-control/`（后续批次 E）；`explorer-gate.ts` 独立 3 个门禁（默认全 `false`，生产执行门禁硬锁 `false`） | 不改 `manifest.json` 权限、`host_permissions` 或 CSP；不把 `ers_*`/`eap_*`/`eau_*`/`ear_*` 接进 `compiler`/`runtime`/`catalog`/`template-import`；不自动上传历史 RC/设计/试运行证据 |
| **服务端（`patmail-telemetry-server`）** | FastAPI `app/main.py`；`app/security/auth.py`（`AuthPrincipal`、`TenantScope`、`ROLE_PERMISSIONS`）；真实 Bearer session（`resolve_principal`）；`app/core/database.py`（SQLite + PostgreSQL `psycopg2 2.9.13`）；`migrations/001..024`；本地 `PostgreSQL 18.6`（`127.0.0.1:5432`）；`cryptography 50.0.2`；`pytest-cov 7.1.0` | `releases:read` 是**扩展版本回归**权限，绝不能复用作工作流发布审批权限；普通遥测安装凭据不可作为企业人类审批身份；`POST /api/v1/admin/users` 当前未限制 `roles` 必须落在合法 `ROLE_PERMISSIONS` 白名单 | `app/ocean_control/{canonical,policy,contracts,rbac,crypto,repository,service,router}.py`；独立迁移 `025_phase15_0_ocean_control.sql` + `db.ensure_phase15_0_schema()`；在 `pyproject.toml` 显式声明 `cryptography>=42.0.0` | 不借用 `enrollment:write` 或 `releases:read` 取得审批/签发权；生产模式拒绝 dev header、synthetic fixture key 与 `ocean.authorization.production-execution.v1` |
| **Web 后台（`patmail-observability-web`）** | Vue 3 + Vue Router + Vite；`src/app/{routes,navigation,AppShell,AppSidebar}.ts/.vue`；`useSession`、`usePermissions`、`useRuntimeConfig`、`useRequestCancellation`；`services/api-client.ts`；`components/common/{StatusBadge,EmptyState,ErrorState,DetailDrawer,Pagination,ConfirmDialog,BaseModal}.vue` | 后台首屏不得因新路由自动预取审批数据；`usePermissions` 仅用于 UI 显隐，最终判定必须在服务端 | `src/pages/administration/WorkflowApprovalsPage.vue`（懒加载路由 + 门禁与 `ocean_*` 权限双重控制）；独立 API service/model（后续批次 E） | 不引入新 UI 框架；不重排现有侧栏；不把合成授权回执计入现有工作流效能 KPI |

## 3. 本机工具与数据库环境说明

- Python `3.13.17`、`fastapi 0.162.0`、`pydantic 2.14.3`、`cryptography 50.0.2`、`psycopg2 2.9.13`、`pytest 9.1.1`、`pytest-cov 7.1.0`、`ruff 0.17.6`、`mypy 2.4.1`。
- 本地 PostgreSQL：`127.0.0.1:5432` 在线（`PostgreSQL 18.6` 运行中，`psql`/`pg_dump`/`pg_restore`/`initdb` 可用）；GitHub CI 使用 `postgres:16-alpine` 执行真实 PG16 双后端门禁。
- 当前环境无物理 Chrome 108 / 360 浏览器真机（`NOT RUN`）。

## 4. 关键风险与应对摘要

1. **客户端伪造证据/摘要**：服务端不信任客户端 `success:true`、`executionAllowed`、`canConfirm` 或自行计算的 `artifactDigest`；试点仅接受 `server_verified_artifact`（从受控 `ocean_artifact_registry` 独立重算校验）。
2. **跨语言 canonical JSON 分歧**：统一按 UTF-16 code unit 排序键名、禁止 `-0`/非有限数/安全范围外整数/重复键/危险键，并用 25 组跨语言 golden vectors 双向校验。
3. **身份提权与自审**：新增独立 `ocean_*` 角色与权限命名空间；硬化 `POST /api/v1/admin/users` 拒绝任何 `ocean_*` 角色；审批/签发/登记均强制服务端 SoD 校验。
4. **并发兑换与重放**：签名授权与 DB 状态双核验，单次 `jti` 在真实事务内原子消耗（SQLite `BEGIN IMMEDIATE` / PG `SELECT ... FOR UPDATE` + 唯一约束）。
5. **生产误执行**：`executionAllowed: false` 字面量锁死；扩展 `compiler`/`runtime`/`catalog`/`template-import` 全链路拒绝 `ers_*`/`eap_*`/`eau_*`/`ear_*`/`art_*`；合成兑换回执固定 `receiptKind: "synthetic_authorization_validation"`、`executionOccurred: false`、`executorInvocations: 0`。

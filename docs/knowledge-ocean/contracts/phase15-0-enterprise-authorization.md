# PatMail Phase 15.0 企业级工作流发布审批与正式执行授权控制面契约

- **基线**：`main @ da49e1b1b67446a25058b2d35d891f9548b3b9cc`
- **阶段定位**：**授权协议与控制面（仅合成兑换正对照 · 生产执行硬禁用）**
- **状态标签**：`executionAllowed: false`、`executorInvocations: 0`
- **默认门禁**：`KNOWLEDGE_OCEAN_RELEASES_ENABLED = false`、`KNOWLEDGE_OCEAN_ENTERPRISE_APPROVAL_ENABLED = false`、`KNOWLEDGE_OCEAN_SYNTHETIC_AUTH_ENABLED = false`、`KNOWLEDGE_OCEAN_PRODUCTION_EXECUTION_ENABLED = false`（硬锁）

---

## ADR-15.0-01：五类独立对象与信任边界

```mermaid
flowchart LR
  subgraph Ext["扩展端（不可信客户端）"]
    RC["LocalReleaseCandidate (kr_*)"]
    EcClient["enterprise-control API Client"]
    Boundary["拒绝型执行边界 (0 调用)"]
  end
  subgraph Srv["FastAPI 控制面 (app/ocean_control)"]
    Auth["企业身份桥接 + ocean_* RBAC/SoD"]
    Reg["受信制品登记 + 策略版本"]
    Sub["EnterpriseReleaseSubmission (ers_*)"]
    Dec["EnterpriseApprovalDecision (eap_*)"]
    Iss["ExecutionAuthorization (eau_*, ES256)"]
    Rec["AuthorizationReceipt (ear_*, 合成回执)"]
    Aud["不可变审计追加表"]
  end
  subgraph Web["Observability Web 审批台"]
    UI["独立审批 / 授权 / 审计视图"]
  end
  RC -->|"显式预览并提交最小信封"| EcClient
  EcClient -->|"HTTPS/localhost 受控控制面"| Auth
  Auth --> Sub
  Reg --> Sub
  UI -->|"真实 Bearer 会话"| Auth
  Auth --> Dec
  Dec -->|"审批不等于授权"| Iss
  Iss -->|"在线原子兑换 (jti 一次性)"| Rec
  Rec -.->|"executionOccurred: false"| Boundary
  Sub --> Aud
  Dec --> Aud
  Iss --> Aud
  Rec --> Aud
```

### 五类对象生命周期与边界

| 对象 | ID 前缀 | `kind` | 权威来源 | 核心用途 | 明确禁止 |
| --- | --- | --- | --- | --- | --- |
| `LocalReleaseCandidate` | `kr_*` | `ocean-release-candidate` | 本地 IDB（只读历史） | 本地资格证据与申请来源 | 直接执行、改 `executionAllowed` 为 `true` |
| `EnterpriseReleaseSubmission` | `ers_*` | `ocean-enterprise-submission` | 服务端 DB | 组织发布申请与不可变修订版本 | 用客户端字段覆盖服务器主体或组织 |
| `EnterpriseApprovalDecision` | `eap_*` | `ocean-enterprise-approval` | 服务端 DB | 对精确修订/制品摘要/策略的审批结论 | 审批即授权、编辑历史、回写本地 RC |
| `ExecutionAuthorization` | `eau_*` | `ocean-execution-authorization` | 服务端 DB + ES256 私钥 | 短时（<= 120s）、一次性、精确作用域合成授权 | 离线复用、签名即执行、用于生产执行 |
| `AuthorizationReceipt` | `ear_*` | `ocean-authorization-receipt` | 服务端事务 | 在线兑换结果证明（仅合成验证） | 表示业务执行成功、触发真实执行器 |

### 威胁模型与诚实局限

| 威胁 | 防御措施 |
| --- | --- |
| 伪造身份（EASY `operatorId`、`scopeKey`、`X-Org`/`X-Role` dev header、遥测安装 key） | 仅接受真实服务端用户 Bearer 会话或受控控制面专用短期客户会话（`audience: ocean-control-client`），拒绝 dev header 与遥测安装凭据 |
| 客户端篡改 RC / 摘要 / 试运行结论 | 服务端仅将受控 `ocean_artifact_registry` 登记并独立重算的制品标记为 `server_verified_artifact`；客户端上报永不作为授权依据 |
| 自审、自签发、通过 `enrollment:write` 提权 | 独立 `ocean_*` 角色与权限；`POST /api/v1/admin/users` 拒绝任何 `ocean_*` 角色；强制 `submitter != reviewer`、`submitter != issuer`、`registered_by != reviewer`、双审 reviewer 去重 |
| 授权重放与并发兑换 | 单次 `jti` + 真实事务锁（SQLite `BEGIN IMMEDIATE` / PG `FOR UPDATE`）+ 唯一约束，并发 20+ 最多 1 个新回执成功 |
| 跨组织/跨部门枚举与越权 | 服务层与 SQL 双层 `organization_id` / `department_id` 过滤，跨组织资源统一返回 404/403，禁止计数泄露 |
| 凭据/业务数据泄露 | 凭据仅内存短暂持有、不入 storage/URL/日志/审计/遥测；严格白名单 DTO 拒绝邮件、手机、专利号、路径、URL 查询串与自由文本业务值 |
| 诚实局限 | 应用层 RBAC 与审计表无法防范拥有宿主机/数据库超级管理员权限的攻击者；任意被篡改的本地客户端 IDB 不可远程证明，留待后续可信执行环境设计 |

---

## ADR-15.0-02：企业身份桥接与独立 `ocean_*` RBAC

- **身份桥接表**：`ocean_control_memberships`（主体、组织、部门、显式 `ocean_*` 角色、revision、status、expires_at）、`ocean_device_actor_bindings`（已登记安装实例与企业人类主体的显式绑定、核准人、revision、status）、`ocean_control_client_sessions`（短期、内存专用控制面客户会话，仅存 token SHA-256 哈希）。
- **独立权限命名空间**（严禁复用 `releases:read` 或任何遥测权限）：
  - `ocean_release:submit`、`ocean_release:read`、`ocean_release:review`、`ocean_release:approve`、`ocean_release:reject`、`ocean_release:withdraw`、`ocean_release:revoke`
  - `ocean_artifact:register`、`ocean_policy:manage`
  - `ocean_authorization:request`、`ocean_authorization:issue`、`ocean_authorization:redeem`、`ocean_authorization:revoke`、`ocean_authorization:read`
  - `ocean_audit:read`、`ocean_control:manage`
- **6 个逻辑角色**：
  - `ocean_submitter`：`submit`, `read`, `withdraw`, `authorization:request`, `authorization:read`
  - `ocean_reviewer`：`read`, `review`, `approve`, `reject`, `authorization:read`
  - `ocean_authorizer`：`read`, `revoke`, `authorization:issue`, `authorization:redeem`, `authorization:revoke`, `authorization:read`
  - `ocean_auditor`：`read`, `authorization:read`, `audit:read`
  - `ocean_registry_steward`：`read`, `artifact:register`, `policy:manage`, `audit:read`
  - `ocean_governance_admin`：`read`, `revoke`, `policy:manage`, `authorization:revoke`, `authorization:read`, `audit:read`, `control:manage`（不含 `submit`/`approve`/`issue`/`redeem`，防止单人闭环）

---

## ADR-15.0-03：`ApprovalArtifactV1`、证据级别与跨语言 Canonical JSON

- **证据级别**：
  - `client_reported_synthetic`：仅来自客户端只读 RC 摘要与结构申报，**不可批准签发授权**。
  - `server_verified_artifact`：来自受控 `ocean_artifact_registry` 已登记制品，服务端独立重新校验 DAG、绑定、精确能力版本并重算 `artifactDigest`；**试点签发必须满足此级**。
- **能力策略矩阵**：
  - 允许合成授权试点（精确版本，低风险 `pure_local`）：`file.parse-table@1`、`data.filter-records@1`、`data.deduplicate-records@1`。
  - 仅允许申请与审阅（本期不签发试点授权）：`manual.confirm@1`。
  - 绝对拒绝（阻断授权）：`easy.query-records@1`（fixture）、`excel.export-sheet@1`（artifact-preview）、`file.extract-wenhao@1`、`proposal.parse-geely@1` 及任何未知/副作用能力。
- **跨语言 Canonical JSON**：
  - 严格 UTF-8、键名按 **UTF-16 code unit 序**排序（与 JavaScript `Array.prototype.sort()` 及 Python `key=lambda s: s.encode('utf-16-be')` 严格一致）。
  - 紧凑格式 `,` 与 `:` 无多余空白；`-0` 归一化为 `0`；禁止 `NaN`/`Infinity`/越界整数（超过 `±9007199254740991`）/重复键/`__proto__`/`constructor`/`prototype`；最大深度 `16`，最大体积 `262144` bytes。
  - 域分离 SHA-256 格式：`<domainTag>:<sha256(domainTag + "\n" + canonicalJson)>`。
  - 域标签：`ec-artifact`、`ec-submit`、`ec-decision`、`ec-auth-payload`、`ec-receipt`、`ec-request`、`ec-policy`、`ec-approval-set`。
- **数据最小化**：`ApprovalArtifactV1` 不包含自由文本标题、客户名、邮件、手机号、路径、URL 查询串、默认值或业务字面量；`const` 绑定仅允许受控字段标识符（`field_identifier`）与短枚举令牌（`enum_token`）。

---

## ADR-15.0-04：ES256 JWS 签名协议与一次性在线兑换

- **算法选择**：**ES256（ECDSA P-256 + SHA-256）**。服务端使用 `cryptography` 标准库签发/验签，Chrome 108+ 原生 WebCrypto 支持 P-256 验签。固定 `alg: "ES256"` 与 `kid` 白名单；拒绝 `alg: "none"`、算法混淆、未知 `kid`、远程 `jku`/`x5u` 与重复键。
- **用途硬隔离**：本期唯一允许 `purpose = "ocean.authorization.synthetic-redemption.v1"`；`purpose = "ocean.authorization.production-execution.v1"` 永久硬拒绝。
- **密钥治理**：私钥仅由受控环境变量/临时测试文件加载，禁止入库/入包/入日志；`production` 模式硬拒绝任何 synthetic test key；支持 `ACTIVE` / `VERIFY_ONLY` / `REVOKED` 轮换，撤销后立即阻断未来兑换。
- **在线兑换原子性**：服务端事务重验控制面/组织门禁 `gateEpoch`、策略 `policyRevision`、制品状态、审批集合、主体/设备绑定、权限、TTL（`now < exp`）、`jti` 未使用与限额，原子写入 `ocean_authorization_receipts` 并标记 `REDEEMED`。回执固定 `receiptKind: "synthetic_authorization_validation"`、`executionOccurred: false`、`executorInvocations: 0`。

---

## ADR-15.0-05：状态机、并发锁序、配额、回滚与错误码

- **申请状态**：`SUBMITTED -> IN_REVIEW -> APPROVED | REJECTED | WITHDRAWN`；正交有效性 `CURRENT | STALE | REVOKED`。旧 revision 审批不可转移。
- **授权状态**：`ISSUED -> REDEEMED | REVOKED | EXPIRED`（终态不可复活）。
- **一致性锁序**：`ocean_control_org_state -> ocean_policy_revisions -> ocean_submissions -> ocean_authorizations`。
- **硬上限**：授权 TTL `<= 120s`；兑换次数 `= 1`；每制品申请历史 `<= 100`；每申请每分钟命令 `<= 10`；单主体未兑换 `<= 3`；单组织未兑换 `<= 100`。
- **紧急回滚**：原子提升 `gateEpoch`（kill switch）使所有未兑换授权立即失效；撤销策略或密钥可独立封禁；恢复门禁不复活历史授权。
- **稳定错误码**：
  - `OCEAN_CONTROL_DISABLED` (503)
  - `OCEAN_IDENTITY_UNVERIFIED` (401)
  - `OCEAN_SCOPE_DENIED` (403)
  - `OCEAN_ARTIFACT_UNVERIFIED` (422)
  - `OCEAN_INVALID_PAYLOAD` (422)
  - `OCEAN_POLICY_STALE` (409)
  - `OCEAN_APPROVAL_CONFLICT` (409)
  - `OCEAN_SELF_REVIEW_FORBIDDEN` (403)
  - `OCEAN_QUORUM_NOT_MET` (409)
  - `OCEAN_AUTH_EXPIRED` (410)
  - `OCEAN_AUTH_REVOKED` (409)
  - `OCEAN_AUTH_REPLAY` (409)
  - `OCEAN_AUTH_BINDING_MISMATCH` (403)
  - `OCEAN_AUTH_UNAVAILABLE` (503)
  - `OCEAN_RATE_LIMITED` (429)
  - `OCEAN_PRODUCTION_EXECUTION_FORBIDDEN` (403)

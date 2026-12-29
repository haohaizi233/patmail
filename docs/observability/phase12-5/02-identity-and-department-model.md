# 02 身份模型、部门历史与时序图

## 唯一键与隔离原则

- 账号逻辑键：`(organization_id, source_system_id, source_subject_key, key_version)`
- `source_system_id` 通过 `easySystemKey(origin)` 归一化（`large_ip` 与 `large_domain` 归为 `large`；`sme` 与 `pcl` 独立；未登记来源拒绝归入共享 `unknown`）。
- 确定性假名键：`SHA-256("v{ver}:{orgId}:{sourceSystemId}:{normalizedGuid}")`，不含 `installationId` 或单机盐，支持同企业跨设备合并且不同企业/系统严格隔离。
- 安装绑定：`(organization_id, installation_id, source_system_id, subject_ref, binding_version) -> account_id`，不可改绑给其他账号（冲突返回 `409 SUBJECT_REF_REBIND_DENIED`）。
- 业务部门 `business_department_id` 与设备登记部门 `installations.department_id` 彻底解耦，绝不使用设备部门兜底。

## 流程 1：会话确认到事件聚合

```mermaid
sequenceDiagram
    participant Easy as EASY Login/Common API
    participant Conn as EasyConnectionController
    participant IdMgr as TelemetryIdentityManager
    participant WF as executeWorkflowAction
    participant SDK as TelemetryClient / IDB v3
    participant Srv as Telemetry Server

    Easy->>Conn: GetUserModel (IsLogin=true)
    Conn->>IdMgr: onConnectionUpdated(ctx, connectionVersion)
    IdMgr->>IdMgr: 校验 GUID / sourceSystemId / connectionVersion
    IdMgr->>SDK: 持久化 identity_bindings + identity_outbox
    WF->>IdMgr: captureRunIdentitySnapshot() (同步零网络)
    WF->>WF: 冻结身份快照至 RunContext
    WF->>SDK: emit() 深拷贝 actor 到 outbox（切号不污染）
    SDK->>Srv: POST /api/v1/telemetry/identity/observations
    SDK->>Srv: POST /api/v1/telemetry/events/batch
    Srv->>Srv: 批量预取绑定 -> 写 event_attributions / business_outcome_facts / workflow_runs_v2
```

## 流程 2：离线切号后按账号远程补传

```mermaid
sequenceDiagram
    participant Admin as 管理员
    participant Srv as Telemetry Server
    participant Dev as 共享终端 D2 (当前登录 B)
    participant IDB as IndexedDB v3

    Admin->>Srv: POST /api/v1/admin/sync-commands (account=A)
    Srv->>Srv: 解析 A 的绑定 -> 冻结 D2 的 identityScope=[A]
    Dev->>Srv: claim (supportedCapabilities=["identity_scope_v1"])
    Srv-->>Dev: 下发 command + filter.identityScope=[A]
    Dev->>IDB: freezeRemoteCommandCohort (仅匹配 A，排除 B)
    Dev->>Srv: batch (仅含 A 事件；若混入 B 则 400 COMMAND_IDENTITY_SCOPE_VIOLATION)
    Dev->>Srv: finish (服务端核验唯一证明集)
```

## 部门变更历史规则

- 所有区间采用 UTC 半开区间 `[valid_from_us, valid_to_us)`。
- 重复心跳上报相同部门不生成新历史行（T14）。
- 晚到的较早时间观测插入历史区间，但不回退 `current_business_department_id`（T13）。
- 同一生效时刻出现不同部门时双方标记 `status='conflict'` 并记录 `SAME_TIME_CONFLICT`，进入人工复核。

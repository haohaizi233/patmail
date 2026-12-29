# 06 灰度上线与回退手册（Phase 12.5-R 更新）

## 推荐上线顺序

1. **备份并隔离预演**：先对数据库做快照/备份，应用兼容性增量迁移 `020_phase12_5_account_identity.sql`、`021_phase12_5r_hardening.sql` 与 `022_phase12_5r2_dept_isolation_and_backfill.sql`（升级 `departments` 主键为 `(organization_id, department_id)`，新增 `item_count_source` 列，不删除旧列、不改写旧事件）。
2. 部署服务端，确认 `/healthz`、`/readyz`、`/api/v1/telemetry/config` 返回 `supportsIdentityProtocol: true` 与 `protocolCapabilities: ["identity_scope_v1"]`。
3. **已有历史数据组织的强制归属修复与数量回填门禁（开放部门报表前必做）**：
   - 预检：`python -m app.cli rebuild-attributions --org-id <ORG_ID> --verify-only` 与 `python -m app.cli backfill-outcome-item-counts --org-id <ORG_ID> --verify-only`（只读模式下即可完整输出事件、成果、运行三类漂移数及未恢复证据行）。
   - 核准影响范围后，按组织执行修复：`python -m app.cli rebuild-attributions --org-id <ORG_ID>` 与 `python -m app.cli backfill-outcome-item-counts --org-id <ORG_ID>`。
   - 二次复核：`python -m app.cli rebuild-attributions --org-id <ORG_ID> --verify-only` 必须返回 `driftCount: 0` / `consistent: true`，再执行 `python -m app.cli identity-audit --org-id <ORG_ID>` 确认 `orphanDepartmentMappings: 0` 与 `missingEvidenceOutcomes`。
   - **审核期间不得向受影响的部门经理开放业务部门报表**。
4. 小范围灰度部署支持 `identity_scope_v1`、能力协商与 DB v3 的扩展包。
5. 上线管理后台 `/accounts`、`/accounts/:accountId`、`/identity-governance` 页面及按账号/业务部门远程同步入口。
6. 最后开启按账号/业务部门的远程同步任务。

## 停止条件与回退策略

出现以下任一情况立即暂停新范围任务下发并关闭新入口：
- 发现跨账号数据串号或跨部门越权可见；
- `COMMAND_IDENTITY_SCOPE_VIOLATION` 未能阻断越界写入；
- 重复计入运行或唯一成果数异常。

### 首选回退方式（无损）
1. 关闭组织策略 `remoteSync.enabled` 或停用管理后台新部门明细/账号范围任务入口，保留兼容接收层。
2. 取消排队中的账号/业务部门范围命令。
3. **严禁删库或批量清除本地 IndexedDB outbox**；保留原始事件、归属证据与审计修订记录。

### 若必须回退服务端版本
- 新版扩展通过 `/api/v1/telemetry/config`、`/api/v1/telemetry/identity/observations`（404/405）、`/api/v1/telemetry/events/batch` 响应能力字段及 `sync-commands/claim` / `reconcile`（422 回退）进行协议协商：
  - 含新版 `actor` 字段的业务事件不会被旧服务端永久拒绝为坏数据，而是**无损保留在本地 `pending` 队列**，并记录 `IDENTITY_SERVER_UPGRADE_REQUIRED` 状态；
  - 领取请求会自动回退为不含 `supportedCapabilities` 的旧协议格式；
  - 传统非账号范围的保留期对账会自动省略身份字段重试一次；
  - 服务端重新升级至 Phase 12.5-R 后，本地积压的身份观测与业务事件会自动补传并幂等收敛，不重复计量。

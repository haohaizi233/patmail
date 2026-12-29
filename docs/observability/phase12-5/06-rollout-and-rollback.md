# 06 灰度上线与回退手册

## 推荐上线顺序

1. 应用兼容性增量迁移 `020_phase12_5_account_identity.sql`（不删除旧列、不改写旧事件）。
2. 部署服务端，确认 `/healthz`、`/readyz` 与既有指标接口正常。
3. 小范围灰度部署支持 `identity_scope_v1` 与 DB v3 的扩展包。
4. 并行执行 `python -m app.cli identity-audit --org-id <ORG_ID>` 核对新旧口径。
5. 上线管理后台新增的 `/accounts`、`/accounts/:accountId`、`/identity-governance` 页面。
6. 最后开放按账号/业务部门的远程同步任务。

## 停止条件与回退步骤

出现以下任一情况立即暂停新范围任务下发并回退新读取入口：
- 发现跨账号数据串号或跨部门越权可见；
- `COMMAND_IDENTITY_SCOPE_VIOLATION` 未能阻断越界写入；
- 重复计入运行或唯一成果数异常。

回退操作：
1. 关闭组织策略 `remoteSync.enabled`，取消排队中的账号/部门范围命令。
2. 保留本地 IndexedDB outbox 与服务端原始事件、归属证据、审计修订记录（严禁删库或批量清除待传队列）。
3. 回退服务端/Web 应用版本后，既有设备上传、午间检查和旧口径报表仍可正常读取。

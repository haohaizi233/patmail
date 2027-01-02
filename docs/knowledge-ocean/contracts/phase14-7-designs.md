# Phase 14.7 个人工作流设计保存、版本比较与恢复契约

> 状态：已实现（默认关闭，仅受控开启；仅设计 · 暂不可运行）
> 基线提交：`6ff581c2923f892491c68210c12f2f4a6ebfe5da`（知识海洋专项基线 `1a90606`）

## 1. 语义与权限矩阵

Phase 14.7 将知识海洋临时组合交接后的编辑结果，经用户显式确认保存为**独立个人设计**（`kind: 'ocean-design'`，主键域 `kd_*`）。本期将四种能力严格分离：

| 状态 / 权限 | Phase 14.7 约定 |
| --- | --- |
| 可查看（`canView`） | 仅当前扩展配置文件、已验证知易通账号（`easyOrigin` + `tenantId` + `operatorId`）作用域下可读 |
| 可编辑（`canEdit`） | 活跃（`active`）且能力仍存在时可编辑；归档（`archived`）与能力缺失（`view_only`）为只读 |
| 可保存（`canSave`） | 经 `validateDesignContent` 全量复评（结构有效、0 阻断、0 待核对、无断链）且经独立 `DesignReviewAuthority` 确认后允许写入 |
| 可执行（`canExecute`） | **恒为 `false`**。编译器 `compileWorkflowDefinition` 与执行器 `runCompiledWorkflowPlan` 均通过 `isDesignOnlyWorkflowRef` 纵深拒绝 |

## 2. 功能开关与回滚

位于 `patmail-extension/src/knowledge-ocean/explorer-gate.ts`：

- `KNOWLEDGE_OCEAN_DESIGNS_ENABLED = false`（默认关闭）
- 启用键：`patmail.knowledgeOcean.designs.enabled = '1'`
- 禁用键：`patmail.knowledgeOcean.designs.disabled = '1'`（优先级高于启用键；存储异常时 fail-closed）
- 依赖：同时要求 `isKnowledgeOceanExplorerEnabled()` 为 `true`。
- 回滚方式：设置 `patmail.knowledgeOcean.designs.disabled = '1'` 或调用 `setKnowledgeOceanDesignsEnabled(false)`，立即隐藏「我的设计」入口并清空内存编辑态与确认凭据，已提交 IndexedDB 历史保持完整且不影响普通工作流目录。

## 3. 数据模型与独立存储

专用 IndexedDB 数据库：`patmail-ocean-designs`（schema v1），绝不写入 `catalog-store`、`recovery.put`、`chrome.storage.local` 或遥测。

| Store | 主键 | 索引 / 约束 |
| --- | --- | --- |
| `heads` | `['scopeKey', 'designId']` | `by_scope_updated`、`by_scope_lifecycle_updated`；列表仅读摘要，不预读版本正文 |
| `versions` | `['scopeKey', 'designId', 'version']` | 只追加不可变（`versions.add`，严禁覆盖）；恢复旧版追加 `vNext` |
| `receipts` | `['scopeKey', 'operationId']` | 幂等回执；同请求重放原结果，异内容复用拒绝（`DESIGN_IDEMPOTENCY_CONFLICT`） |

### 3.1 作用域隔离（`src/workflow/designs/scope.ts`）

- 持久 `scopeKey` 格式：`kd-scope:v1:<origin>:<tenantId>:<operatorId>`。
- 仅接受 `sessionStatus === 'authenticated'`、有效 `http:`/`https:` origin 与非空小写 `operatorId`。
- 绝不回退至 `local:default`、`lastOperatorId`、`displayName`、`deptId` 或 `accountOffer`。
- `connectionVersion`、`accountEpoch`、`telemetryScopeEpoch` 仅用于内存会话有效性校验，不写入持久主键，避免重登录后找不到历史。
- 逻辑隔离边界：浏览器本地逻辑隔离用于防止应用层跨账号串读；不声称抵御直接读取整个浏览器配置文件本机数据的行为。

### 3.2 原子事务与冲突协议（`src/workflow/designs/indexed-db.ts`）

1. 所有 UTF-8 体积校验（正文 `<= 262,144 bytes`，元数据 `<= 16,384 bytes`）、纯 JS SHA-256 摘要计算与 `validateDesignContent` 校验均在事务外完成。
2. 单一 `readwrite` 事务覆盖 `['heads', 'versions', 'receipts']`，内部仅用 `onsuccess` 回调链式执行，绝不 `await` 外部 Promise。
3. 事务内顺序：校验作用域 → 检查幂等回执（早于冲突检查） → 校验 `head` 存在/归档/`expectedHeadVersion`/`expectedRevision` → `versions.add` → `heads.put` → `receipts.add`。
4. 仅在 `tx.oncomplete` 后视为提交成功，随后通过零正文 `BroadcastChannel` + `localStorage` 失效信号通知其他标签页。
5. 并发冲突返回 `DESIGN_CONFLICT` 并携带 `currentHead`，本地未提交改动保留在内存，提供「查看差异」「加载最新版（二次确认）」「另存为新设计」。

## 4. 版本差异与恢复语义

- `diffDesignContents` / `diffDesignVersions`（`src/workflow/designs/diff.ts`）基于 `stableStepId` 与 LCS 计算最小差异：前插步骤不会导致后续步骤误报移动；改名保留原 ID；删旧建新（即使同名）明确报告删除、新增和上游重绑；相同规范化摘要报告无语义变化。
- 恢复操作在事务内重读目标版本并校验 `expectedTargetDigest`，追加 `vNext`（`parentVersion = head.headVersion`、`restoredFromVersion = targetVersion`、`intent = 'restore'`），绝不改写历史版本或回拨头指针。
- 历史损坏、未来 `schemaVersion` 或缺失能力分别标记为 `corrupted`、`unsupported_schema`、`view_only`，不会自动删除、覆盖或迁入可执行目录。

## 5. 隐私与安全边界

- 常量白名单在复用 `isSafeHandoffConstValue` 基础上，进一步拦截 `File`/`Blob`/`Date`/`ArrayBuffer`、非空数组/对象实例值、控制字符/换行、邮箱、手机号（使用 `[0-9A-Za-z]` 边界防止十六进制误报）、专利号、路径、带查询参数 URL、JWT 与长十六进制凭据。
- 禁止原型链键（`__proto__`、`constructor`、`prototype`）、循环引用与任何执行/临时字段（`executionAllowed`、`runnable`、`scopeToken`、`ko-temp-` 等）。
- 错误提示不回显原始敏感正文或 `scopeKey`。

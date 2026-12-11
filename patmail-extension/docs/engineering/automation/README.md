# 自动化事务与恢复规范

本规范基于 `src/automation/`、`src/recovery/` 与 `src/workflow/wal.ts` 实际实现编写，说明 PatMail 的任务身份、WAL 写入门禁、检查点恢复与当前业务接入边界。

## 核心机制

1. **任务与 WAL 持久化（`src/workflow/wal.ts`）**：
   - `WorkflowWal<Result, Progress>` 通过 `RecoveryTransport` 操作 `slot: 'workflow-write'`，以 `expectedRevision` 乐观并发控制记录 `pending` / `not-sent` / `completed` 状态。
   - 若上一次记录停留在 `pending` 且无法直接恢复进度，会调用 `verifyPending` 核对；未确认前拦截重复执行，避免重复写库或重复发文。
2. **后台调度与账本（`src/automation/` & `src/recovery/`）**：
   - `src/automation/coordinator.ts`、`checkpoint-service.ts`、`ledger.ts`、`live-readonly-policy.ts` 等负责任务规划、检查点、状态流转与只读策略门禁。
   - `src/recovery/wal-ledger.ts` 与 `src/recovery/client.ts` 提供浏览器扩展与 SQLite/本地存储间的持久化恢复通道。

## 当前业务接入边界（基于当前源码核验）

- **已接入 `WorkflowWal` / 独立恢复账本的工作流**：
  - 360 转文（`src/workflow/qihu360-recovery.ts`、`src/app/services/qihu360-automation-client.ts`）
  - 吉利新建提案（`src/workflow/geely-proposal-recovery.ts`）
  - 美的 OA 反馈（`src/workflow/midea-oa-recovery.ts`）
  - 费用减缓（`src/workflow/fee-reduce-inspection-recovery.ts`）
- **明确边界**：`WorkflowWal` 提供单工作流/单范围的乐观锁日志与断点续跑保护，**不构成跨多个外部异构系统（EASY + 客户 IPMS + 企微邮箱）的全局两阶段分布式事务**；跨系统写操作仍遵循各系统独立幂等防重与先核对后写入原则。

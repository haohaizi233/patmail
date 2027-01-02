# Phase 14.7-R 前置修复验收报告

## 基线与范围
- 起点基线：`8147021669ee71e61515e92f1124cc80c000d923`（`main`）
- 依据：`PatMail-Phase14.7-81470216-Acceptance.md` 与 `PatMail-Phase14.7-81470216-Repro.zip`
- 目标：完成四项 P1 修复（R01–R04）及评审建议（#1–#4），为 Phase 14.8 受控试运行提供可靠基线。

## 修复清单

| 编号 | 问题 | 修复方案 | 验证 |
| --- | --- | --- | --- |
| R01 | 幂等重试在版本头被他端推进后返回不一致的 head/version | `handleExistingReceipt` 返回与原回执及版本一致的 `committedHead`，同时附带 `currentHead: liveHead` 与 `staleHead: true`；`usePersonalDesigns.ts` 仅在非 stale replay 时刷新编辑器基线 | 独立探针 PASS；`designs-phase14-7-r.test.ts` PASS |
| R02 | 事务写版本前或写后撤销作用域仍可能提交 | `assertScopeOrAbort` 在事务入口及全部故障注入点（`beforeVersionAdd` / `afterVersionAdd` / `afterHeadPut` / `afterReceiptPut`）校验会话有效性，失效应立即 `tx.abort()` | 独立探针 PASS；`designs-phase14-7-r.test.ts` PASS |
| R03 | 持久化 `source` / `verificationBasis` 未严格过滤未知/敏感字段 | 在 `validation.ts` 新增 `sanitizeAndValidateDesignSource` 与 `sanitizeAndValidateVerificationBasis` 白名单校验，拒绝未知键、原型键、控制字符、换行/制表符、内部作用域前缀及敏感模式；`catalogSignature` 上限 4096 字符，其余字段上限 256 字符 | `repo.create` 拒绝并返回 `DESIGN_VALIDATION_FAILED`（0 写入、未建表）；`designs-phase14-7-r.test.ts` PASS |
| R04 | 脏设计点击「回到图谱」未弹确认即丢失未保存上下文 | `WorkflowPage.vue` 增加统一 `pendingDesignNav` 与 `designInspectingGraphWithDirtyDraft`，弹出 `role="alertdialog"`（继续编辑 / 保留修改并查看图谱 / 放弃修改并查看图谱），支持 `Escape` 取消与从图谱返回保留脏草稿 | 独立探针 PASS（`editor true confirm true`）；UI 集成测试 PASS |
| Review #1 | `isSessionScopeValid` 缺少 `authEpoch` 校验 | `TrustedDesignScope` 增加 `authEpoch`，`isSessionScopeValid` 强校验一致；`usePersonalDesigns.ts` 挂载时同步 `chrome.storage.local` 并监听 `onChanged` 更新 `telemetryEpoch` | `designs-phase14-7-r.test.ts` PASS |
| Review #2 | `review-authority` 未校验来源图谱/目录签名/规则版本/操作模式 | `verifyTicket` 增加 `expectedMode`、`graphContentId`、`catalogSignature`、`rulesVersion` 校验 | `designs-phase14-7-r.test.ts` PASS |
| Review #3 | 版本分页读取完整版本正文 | `DESIGN_DB_VERSION` 升至 `2`，新增 `version_summaries` 仓库并在 v1→v2 升级时回填；`listVersions` 优先基于 `version_summaries` 有界游标分页 | `designs-phase14-7-r.test.ts` PASS |
| Review #4 | 缺少真实仓储端口基准测试 | 在 `designs-phase14-7-r.test.ts` 增加真实 `createIndexedDbDesignRepository` 端口 `list` / `listVersions` / `compare` 计时断言 | `designs-phase14-7-r.test.ts` PASS |

## 独立复测结果（未修改探针）
- `repo-probe.test.ts` + `ui-probe.test.ts`：**5 passed (5)**，退出码 `0`，无未捕获异常。
  - `control`：PASS
  - `R01`：`replay versions 2 2 2`（PASS）
  - `R02`：`revoked mutation result false committed heads 0`（PASS）
  - `R03`：`source candidate committed false raw contains sentinel false`（PASS）
  - `R04`：`after locate: editor true confirm true`（PASS）
- 物理 360 / Chrome 108 真机回归将在后续批次统一标注未验证范围。

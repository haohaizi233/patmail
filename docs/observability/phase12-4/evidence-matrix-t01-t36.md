# Phase 12.4 验收矩阵（T01–T36）

| ID | 场景 | 真实测试位置 | 断言要点 | 状态 |
|---|---|---|---|---|
| T01 | 5 台设备中 1 台全部永久拒收且自报成功 | `patmail-telemetry-server/tests/test_phase12_4_w0_zero_accepted.py` | 名单 5、业务 1、空检查 1、待核实 3、覆盖 40%、业务占比 20% | PASS |
| T02 | 正常/99/99/时序冲突/错误日期 | `patmail-telemetry-server/tests/test_phase12_3_window_verification.py` | 原正例通过，异常分别拒绝 | PASS |
| T03 | ACK 丢失后全 duplicate 重放 | `test_phase12_3_window_verification.py` | 合法正例通过且业务不重复 | PASS |
| T04 | 同工作流双页面、嵌套、重复/乱序终态 | `patmail-extension/tests/unit/telemetry/activity-coordinator.test.ts` | 活动数精确、无提前空闲/负数 | PASS |
| T05 | 仅打开页面、等待用户、WAL 恢复 | `activity-coordinator.test.ts` | 访问不阻塞，等待/恢复阻塞远程执行 | PASS |
| T06 | SW 重启、页面崩溃、心跳延迟 | `activity-coordinator.test.ts` | 先进入 UNKNOWN probing，无僵尸锁 | PASS |
| T07 | 30 分钟到期但持续忙碌 | `remote-sync-poller.test.ts` | 任务接口 0 次请求 | PASS |
| T08 | 空闲 119s / 120s / 期间重启 | `remote-sync-poller.test.ts` | 仅 120s 后发出 1 次 claim | PASS |
| T09 | 跨休眠合并 / 离线不发包 | `remote-sync-poller.test.ts` (`T09`) | 离线跳过且不消耗重试，唤醒后合并为 1 次 claim | PASS |
| T10 | 双上下文/多线程同时抢占同一设备 | `test_phase12_4_remote_sync_protocol.py` (`test_t10_concurrent_threads_single_winner`, `test_t10_dual_backend_claim_and_events_timeline`) | 4 线程并发仅 1 赢家；双库标记测试 | PASS |
| T11 | 领取重放、租约过期、旧代次迟到 | `test_phase12_4_remote_sync_protocol.py` | 幂等找回原租约，旧 gen 返回 409 | PASS |
| T12 | 领取期间业务启动 | `remote-sync-poller.test.ts` (`T12`) | 不启动首批，进入 paused_busy 并保留 activeCommand | PASS |
| T13 | 第 1 批在途时业务启动 | `remote-sync-poller.test.ts` (`T13/T15/T19`) | 结算当批后暂停，空闲后续传 | PASS |
| T14 | 手动/远程并发锁保护 | `remote-sync-poller.test.ts` (`T14/T18`) | 上传并发上限严格 ≤ 1 | PASS |
| T15 | 远程同步不污染自然午间空检查 | `test_phase12_4_w0_zero_accepted.py` + `remote-sync-poller.test.ts` | `lastSyncedWindowKey` 不变 | PASS |
| T16 | 午间失败不被远程补传洗绿 | `test_phase12_4_w0_zero_accepted.py` (`test_t16_scheduled_failure_not_washed_green_by_later_remote_backfill`) | 源分组独立判定，午间失败不被远程洗绿 | PASS |
| T17 | 远程空任务 / 无匹配 | `remote-sync-reconcile.test.ts` (`T17`) | 返回 empty，零上传、零新业务事件、零递归 | PASS |
| T18 | 冻结水位收敛 | `remote-sync-poller.test.ts` (`T14/T18`) | 新事件保留普通队列不丢失、不误计 | PASS |
| T19 | `ackRetentionMs=0` 结算后清理 | `remote-sync-poller.test.ts` (`T13/T15/T19`) | `remote_command_cohorts` 固化证据 | PASS |
| T20 | 断线与 finish 回包丢失重放 | `test_phase12_4_remote_sync_protocol.py` + `remote-sync-poller.test.ts` (`T20`) | `finish_digest` 幂等，409 终态冲突不死循环 | PASS |
| T21 | 401/403/409/413/429/503/坏 JSON | `remote-sync-poller.test.ts` (`T21`) | 分别暂停/冲突/拆批 2→1/退避/拒绝坏 JSON | PASS |
| T22 | 管理员取消 | `test_phase12_4_remote_sync_protocol.py` | 幂等取消未执行目标 | PASS |
| T23 | 策略热更新禁用远程同步 | `phase12-4-dynamic-workflows-and-compat.test.ts` | 立即停止下一批 | PASS |
| T24 | 幂等键同内容/异内容冲突 | `test_phase12_4_remote_sync_protocol.py` | 同内容重放，异内容 409 | PASS |
| T25 | 跨组织越权访问 | `test_phase12_4_remote_sync_protocol.py` | 跨租户返回 404 | PASS |
| T26 | 非法类型/额外 URL 字段 | `test_phase12_4_remote_sync_protocol.py` + `compat.test.ts` | 严格拒绝 | PASS |
| T27 | 工作流过滤负向断言 | `remote-sync-reconcile.test.ts` | 他工作流事件不出现在请求体 | PASS |
| T28 | 跳过已确认与隔离事件 | `remote-sync-reconcile.test.ts` | 不重发历史、不放行隔离 | PASS |
| T29 | 保留期对账分类与定向补传 | `test_phase12_4_remote_sync_protocol.py` + `reconcile.test.ts` | 仅补 missingRecoverable | PASS |
| T30 | 保留期为 0 诚实报告 | `remote-sync-reconcile.test.ts` | 标记 `limitedRetentionNotice` | PASS |
| T31 | 冻结名单后新增设备 | `test_phase12_4_remote_sync_protocol.py` | `frozenTargetCount` 不漂移 | PASS |
| T32 | 看板 700 台互斥合计 | `patmail-observability-web/tests/phase12-4-remote-sync.test.mjs` | 120+35+30+510+5=700，领取 580 独立 | PASS |
| T33 | 管理台交互/取消提示/脱敏 CSV | `phase12-4-remote-sync.test.mjs` + `protocol.py` | 脱敏且防公式注入 | PASS |
| T34 | 标准/Chrome108 与旧服务端回退 | `compat.test.ts` + `build:chrome108` | 404 退避，能力协商 | PASS |
| T35 | 动态 22/50/100 工作流 & 关采集 | `phase12-4-dynamic-workflows-and-compat.test.ts` | 零调度器改动，忙闲仍有效 | PASS |
| T36 | 真实打包 MV3 扩展 + SW 重启 + IDB + 管理台端到端 | `observability-phase12-4-remote-sync.e2e.mjs` | 20 assertions，`realExtensionLoaded=true`、`busyClaimRequests=0`、`swRestartRecovered=true`、`server_batch_zero_accepted`（`clockMode=LAB`） | LAB PASS |

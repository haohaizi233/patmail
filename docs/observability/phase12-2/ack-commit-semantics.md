# PatMail Phase 12.2 — ACK 提交后语义

- **发送前快照（`preSendQueueRemaining`）**：仅反映批次发出前的本地队列估算，不可作为最终排空证据。
- **ACK 后回执（`queueSnapshotStage: 'after_ack_commit'`）**：在 `settleBatch()` 完成 IndexedDB 事务提交后，通过独立幂等接口 `POST /api/v1/telemetry/sync-sessions` 上报，**不写入业务事件 outbox**，避免递归采集；回执失败不影响已 ACK 业务事件。
- **固定 Cohort 水位（`cohortHighWaterSeq`）**：会话开始时冻结待传水位，执行过程中新增事件（`sequence > highWaterSeq`）不污染本轮 `cohortDrained` 判定。
- **对账区分**：仅存在服务端接收但无 ACK 后回执时标记 `server_received_only`，严禁将发送前快照冒充最终排空。

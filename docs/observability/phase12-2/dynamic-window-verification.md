# PatMail Phase 12.2 — 动态窗口核验

- **统一区间模型**：服务端 [sync_window.py](file:///d:/Users/Administrator/Desktop/插件/patmail-telemetry-server/app/domain/sync_window.py) 与扩展 [window.ts](file:///d:/Users/Administrator/Desktop/插件/patmail-extension/src/telemetry/sync/window.ts) 均严格采用 `[start, end)` 半开区间，拒绝跨午夜（`end <= start`）或非法时区配置。
- **下发链路**：`GET /api/v1/telemetry/config` 动态返回当前组织已发布策略的 `effectiveWindow`（`policyId`, `policyRevision`, `windowStart`, `windowEnd`, `timezone`, `staggerMinutes`, `batchLimit`, `maxBatchBytes`）。
- **扩展版本同步**：`runtime-singleton.ts` 调用 `scheduler.updatePolicy(patch, { policyId, policyRevision })`，确保每个批次与 ACK 后会话回执均携带真实生效策略版本。
- **现场观察**：`deploy/observability/pilot.py observe-window` 支持动态读取服务端窗口，对策略版本不一致终端标记 `policy_version_mismatch`。

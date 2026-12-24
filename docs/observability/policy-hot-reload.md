# 策略热加载与版本一致性（Phase 10.1-R）

- `TelemetryPolicyManager` 实现单调 revision 保护：拒绝 `candidate.revision < current.revision`（`stale_policy_revision`），同 revision 基础内容冲突时拒绝（`policy_revision_conflict`）。
- 同 revision 下允许 `activeDiagnostic` 独立开启、更新、撤销与离线过期自动失效。
- `hydrate()` 在队列外读取存储、在串行队列内经单调守卫应用，彻底消除慢缓存覆盖新策略的竞态。
- 通过 `chrome.storage.onChanged` 无环路传播策略到所有已打开页面（应用时不重复写入 storage）。
- 控制面刷新通过独立 `TELEMETRY_POLICY_REFRESH_ALARM`（默认 15 分钟）调度，本地 `enabled=false` 时零网络请求。

# Phase 10.1-R 回归验证报告（R01–R12）

| 编号 | 问题描述 | 根因修复 | 回归测试 | 本地结果 |
| --- | --- | --- | --- | --- |
| R01 | 关闭全局采集仍写入事件 | 新增 `CollectionGate` 接入 `TelemetryClient.emit()` | `phase10-1r-collection-gate.test.ts` | PASS |
| R02 | 第 22 个动态工作流无法默认发现 | 新增 `RuntimeWorkflowRegistry` 并接入 `plan-builder.ts` + 修复 `catalog.ts` `measurement` 透传 | `phase10-1r-dynamic-discovery.test.ts` | PASS |
| R03 | 源码硬编码公网明文 HTTP | `DEFAULT_TELEMETRY_SERVER_URL = ''`，强制非回环 HTTPS | `phase10-1r-security-and-privacy.test.ts` | PASS |
| R04 | `WorkflowLifecycleBus` 未接管生产链路 | 下沉至 `src/workflow/runtime/` 并幂等注册观察器 | `phase10-1r-lifecycle-and-measurement.test.ts` | PASS |
| R05 | 17 个独立页面手动埋点 | 全部 17 页 + `WorkflowPage.vue` 迁移至共享运行时 | `telemetry-coverage.test.ts` | PASS |
| R06 | `MeasurementProfile.normalize()` 未接入执行链路 | 在 `observer.ts` 的 `business.item.result` 中实际调用 | `phase10-1r-lifecycle-and-measurement.test.ts` | PASS |
| R07 | 旧版本策略可覆盖新版本 | 单调 revision 守卫 + 非阻塞 `hydrate()` 串行队列 | `phase10-1r-policy-hot-reload-and-diagnostics.test.ts` | PASS |
| R08 | 跨浏览器上下文热加载缺失 | `chrome.storage.onChanged` 无环路传播 + `dispose()` | `phase10-1r-policy-hot-reload-and-diagnostics.test.ts` | PASS |
| R09 | 临时诊断未真正控制 SDK | 同 revision 诊断开关 + `CollectionGate` 实时放行/过期阻断 | `phase10-1r-policy-hot-reload-and-diagnostics.test.ts` | PASS |
| R10 | PG CI 未真跑 PostgreSQL 回归 | 新增 `db_factory.py` + `test_phase10_1r_dual_backend.py`，CI 强制 `TELEMETRY_TEST_BACKEND=postgresql` | SQLite 本地 PASS；PG16 由 CI 验证 | 待 CI 确认 |
| R11 | 策略刷新耦合上传 Alarm | 独立 `TELEMETRY_POLICY_REFRESH_ALARM`（15m） | `phase10-1r-policy-hot-reload-and-diagnostics.test.ts` | PASS |
| R12 | 自定义工作流目录泄露原始标题 | 默认脱敏为 `自定义工作流 <4位哈希>` | `phase10-1r-dynamic-discovery.test.ts`, `phase10-1r-security-and-privacy.test.ts` | PASS |

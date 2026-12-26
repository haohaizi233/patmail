# 新增工作流可观测性接入指南

PatMail 可观测性体系采用注册中心与计量目录驱动设计，新增工作流**无需**修改通用上传器、IndexedDB 存储、服务端接收器、投影引擎或管理看板前端代码。

## 接入步骤

1. **在扩展注册中心声明工作流与计量定义**：
   - 在 `patmail-extension/src/workflow/catalog.ts` 注册工作流元数据、`measurementProfile` 及指标定义（`metricId`、`unit`、`measurementVersion`、`aggregation`、`confirmation`）。
   - 使用 `executeWorkflowAction` 包装业务入口，并通过 `handle.recordResult(...)` 上报脱敏后的不透明 `operationId` / `businessItemId`（禁止写入专利申请号、客户案号、文件名等 PII）。
2. **生成并校验可信计量目录**：
   - 运行 `pnpm --dir patmail-extension observability:catalog:generate` 更新 `patmail-telemetry-server/app/catalog/measurement-catalog.json` 与 `bundled-catalog-identity.ts`。
   - 运行 `pnpm --dir patmail-extension observability:catalog:check` 校验语义与摘要一致。
3. **无停机发布与重分类**：
   - 新扩展在服务端尚未激活 N+1 目录前上报的事件会自动带 `catalogDigest` 并安全暂存（`quarantinedEventIds`），不会永久拒绝也不会污染正式统计。
   - 管理员调用 `POST /api/v1/measurement-catalog/activate`（推荐携带 `expectedRevision` 与 `Idempotency-Key`）激活新目录后，执行 `POST /api/v1/measurements/reclassify` 将暂存事件幂等投影至正式指标。
4. **验证参考**：
   - 参见 `patmail-telemetry-server/tests/test_phase10_3r5_synthetic_onboarding.py`（以隔离的 `synthetic-observability-workflow` 完整演练上述生命周期，零侵入生产公共模块）。

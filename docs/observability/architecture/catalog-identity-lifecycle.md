# 计量目录身份生命周期（Catalog Identity Lifecycle）

Phase 10.3-R5（R901 / R902）引入了不可变的事件级目录绑定模型 `EventCatalogBinding`，彻底消除了“按 `extensionVersion` 或上传时当前目录猜测历史事件归属”的问题。

## 四种互斥状态

| 状态 | 含义 | 上传行为 |
| --- | --- | --- |
| `known` | 事件产生时已获取并通过校验的完整 `EventCatalogRef`（含正整数 `schemaVersion`、非空 `catalogVersion`、`catalogDigest`、`extensionVersion`） | 携带 `catalogIdentityState: 'known'` 及完整目录引用，严格按相同 `bindingKey` 同质分批 |
| `legacy_unknown` | 升级前历史 IndexedDB 记录（无 `catalogBinding` 且无 `catalogRef`）或历史下载回执 | 携带 `catalogIdentityState: 'legacy_unknown'`，**不**回填当前目录摘要/版本，进入服务端历史兼容路径 |
| `capture_unavailable` | 新事件在采集时无法读取目录身份（如提供者返回 `null` 或抛错） | **不**回填当前目录；`requireCatalogIdentity=true` 时保持 `pending` 并置 `CATALOG_IDENTITY_UNAVAILABLE`，跳过该组避免阻塞健康的 `known` 批次 |
| `invalid_reference` | 存在 `catalogRef` 或 `catalogBinding` 但字段缺失或非法 | **不**回填当前目录；`requireCatalogIdentity=true` 时保持 `pending` 并置 `INVALID_CATALOG_REFERENCE`，跳过该组避免阻塞健康的 `known` 批次 |

## 冻结与继承规则

1. **产生即冻结**：`TelemetryClient.startWorkflow()` 和 `TelemetryClient.emit()` 在事件入内存队列时即冻结 `catalogBinding`，防止在 `flush()` 前发生目录切换导致历史事件被错误改写。
2. **持久化透传**：`TelemetryOutboxStore.appendEvent()` 在调用 `sanitizeTelemetryEvent()` 前剥离内部 `catalogBinding` 字段（保持线协议 `TelemetryEventV1` 干净），并将绑定关系写入 `OutboxRecord.catalogBinding`。
3. **异步下载回执继承**：`background/index.ts` 处理 `track-download-receipt` 时从后台运行时获取可信目录绑定（不信任任意页面传入的摘要），`DownloadReceiptCoordinator.applyReceipt()` 在所有终态及超时/迟到事件中完整透传 `catalogBinding`。
4. **防队头阻塞**：`claimPendingBatch()` 支持 `excludeBindingKeys` 与有界游标扫描；`TelemetrySyncScheduler` 遇到 `capture_unavailable` / `invalid_reference` 组时会将其加入本轮跳过集合，确保后续健康的 `known` 批次继续上传。
5. **健康可观测**：`TelemetryRuntimeHealthSnapshot` 暴露 `knownCatalogCount`、`legacyUnknownCount`、`captureUnavailableCount`、`invalidCatalogReferenceCount`。

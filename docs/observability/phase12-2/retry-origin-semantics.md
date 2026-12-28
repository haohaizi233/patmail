# PatMail Phase 12.2 — 重试原始来源溯源

- **问题背景**：此前手动触发（`manual`）上传遇到网络中断或 HTTP 5xx 后进入退避重试（`retry`），再次上报时原始触发源丢失。
- **统一修复**：在 [scheduler.ts](file:///d:/Users/Administrator/Desktop/插件/patmail-extension/src/telemetry/sync/scheduler.ts) 中构造统一 `retryOriginPatch`（`pendingRetryRootTrigger` + `pendingRetryParentSessionId`），覆盖网络异常、`HTTP 429/503/500+`、`HTTP 409`、`HTTP 400`、`invalid_json_response`、`validateBatchResponse` 失败及 deferred 重试全部路径。
- **溯源规则**：`manual -> retry` 保持 `rootTrigger='manual'`，不会被提升为 `scheduled`；`scheduled -> retry` 保持 `rootTrigger='scheduled'`；未知历史来源诚实标记 `unknown`。
- **对账语义**：服务端 `windowSyncEvidence` 识别 `retry + rootTrigger` 归类，避免将手动补传误计为自动窗口覆盖。

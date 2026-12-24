# PatMail 有效权限计算模型（Phase 10.2）

唯一纯函数：`patmail-extension/src/telemetry/core/effective-permissions.ts#computeEffectivePermissions()`。

## 核心规则
- **冷启动 fail-closed（R101）**：存在 `chrome.storage.local` 且 `localConfigLoaded === false` 时，所有权限（采集、上传、策略刷新、目录上报、Native Mirror）均为 `false`。
- **本地总开关优先（R102 / R103）**：`local.enabled === false` 时，无论远端策略如何配置，所有能力均为 `false`（包含 `manual` 手动同步）。
- **独立控制**：
  - `canCollect = initialized && local.enabled && local.collectionEnabled && remote.collection.enabled`
  - `canUpload = initialized && local.enabled && local.syncEnabled && remote.sync.enabled && endpointConfigured`
  - `canRefreshPolicy = initialized && local.enabled && local.controlPlaneEnabled && serverBaseUrlConfigured && hasAuthToken`
  - `canMirror = initialized && local.enabled && local.nativeMirrorEnabled`
- **禁止展开覆盖**：严禁 `{ ...localConfig, ...remotePolicy }` 覆盖本地禁用状态。

# 扩展桥接协议

桌面进程拥有仅限当前 Windows 用户 SID、拒绝远程客户端的 Named Pipe。浏览器启动轻量 Native Host 作为转发进程。Host 处理 Chromium 原生消息的 4 字节小端长度和 UTF-8 JSON，限制单帧 64 KiB。标准输出只写协议帧。

请求包含 `protocolVersion`、`requestId`、`messageType`、`command`、`timestamp` 和 `payload`。当前扩展使用 v2，Host 同时接受 v1 和 v2。Host 使用 Chromium 传入的扩展来源填充 `extensionId`，桌面只接受已绑定 ID。响应保留版本和 `requestId`，`messageType` 为原指令加 `_result`。

| 指令 | 当前行为 |
|---|---|
| v2 `hello` | 请求报告 `extensionVersion`，桌面签发本次连接的 `sessionNonce`。新版会话启用后刷新连接时效 |
| v2 `status`、`heartbeat` | 校验本次连接的会话标识并刷新连接时间。状态当前返回 `idle:false` |
| v2 `poll_commands` | 返回当前会话的零条或一条控制消息，包含 `commandId`、`transactionId`、`action`、`issuedAt`、`expiresAt` |
| v2 `ack_command` | 回执关联同一会话、命令 ID 和事务 ID。当前扩展只回 `status:rejected`，原因为 `global_business_admission_unavailable` |
| v1 `hello`、`status`、`heartbeat` | 兼容版本与连接状态报告，`businessReady:false` |
| v1 业务指令 | 返回 `business_admission_unavailable` |

命令由桌面排队，扩展通过轮询取得，再回传拒绝结果。过期会话重新握手，过期命令和不匹配的回执会被拒绝。当前 v2 轮询和回执用于观察更新事务准入，正式 OTA 仍等待下面的验收。[扩展桥](../extension_bridge/native-bridge.js) · [Native Host](../native_host/main.py) · [桌面会话处理](../src/patmail_desktop/infrastructure/native_sessions.py)

## 接入测试环境

1. 将 `extension_bridge/native-bridge.js` 并入经审查的 PatMail MV3 构建，在 Service Worker 中导入并调用 `startDesktopBridge()`，保留 `alarms` 权限并新增 `nativeMessaging`。
2. 用户审查并授权扩展权限、绑定扩展及 ID。管理员在批准的环境中运行 `native_host/register.py`，以 `--host` 指向安装后的 `PatmailNativeHost.exe`。注册工具使用 HKCU 并限制 allowed_origins。生产应固定可信扩展 ID。
3. 重启扩展后，在「本地服务」检查握手。日常使用的浏览器和注册表没有在开发验证时被注册或修改。

## 启用真实 OTA 前的验收

扩展现有 WorkflowWal 只证明接入它的写操作受保护。必须验证后台回执、下载、海牙、知易通和其他作业也受同一全局准入门约束。更新准入应持久化到新旧 Service Worker 均可识别的租约，且必须保证挂起的写操作仍按站点、用户和稳定业务 ID 查验。等到确认安全空闲，才允许扩展对对应事务调用 `chrome.runtime.reload()`。新版、旧版都要提交实际运行健康证据。需在目标 Chrome 和 Edge 版本上验证重载和异常恢复。 [Chrome runtime API](https://developer.chrome.com/docs/extensions/reference/api/runtime/)

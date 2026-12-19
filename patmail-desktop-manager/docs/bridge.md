# 扩展桥接协议

桌面进程拥有仅限当前 Windows 用户 SID、拒绝远程客户端的 Named Pipe。浏览器启动轻量 Native Host 作为转发进程。Host 处理 Chromium 原生消息的 4 字节小端长度和 UTF-8 JSON，限制单帧 64 KiB。标准输出只写协议帧。

请求包含 `protocolVersion`、`requestId`、`messageType`、`command`、`timestamp` 和 `payload`。当前扩展使用 v2，Host 同时接受 v1 和 v2。Host 使用 Chromium 传入的扩展来源填充 `extensionId`，桌面只接受已绑定 ID。响应保留版本和 `requestId`，`messageType` 为原指令加 `_result`。

| 指令 | 当前行为 |
|---|---|
| v2 `hello` | 请求报告 `extensionVersion`，桌面签发本次连接的 `sessionNonce`。新版会话启用后刷新连接时效 |
| v2 `status`、`heartbeat` | 校验本次连接的会话标识并刷新连接时间。状态当前返回 `idle:false` |
| v2 `poll_commands` | 返回当前会话的零条或一条控制消息，包含 `commandId`、`transactionId`、`action`、`issuedAt`、`expiresAt` |
| v2 `ack_command` | 回执关联同一会话、命令 ID 和事务 ID。经全局静默审计通过才回 `status:accepted`，证据**平铺**在回执字段（桌面校验契约），含 `updateLease`/`priorLease`；审计不通过或租约无法持久化一律 `status:rejected` 并附原因 |
| v2 事务副作用 | `prepare` 在回执**前**把更新准入租约写入 `chrome.storage.local`（新旧 Service Worker 均可识别）；`reload` 在回执**送达后**由扩展自己调用 `chrome.runtime.reload()`；`restore` 回执前注销租约。租约 120 秒有效，每次获准命令续期 |
| v1 `hello`、`status`、`heartbeat` | 兼容版本与连接状态报告，`businessReady:false` |
| v1 业务指令 | 返回 `business_admission_unavailable` |

命令由桌面排队，扩展通过轮询取得，再回传带审计证据的回执。过期会话重新握手，过期命令和不匹配的回执会被拒绝。正式 OTA 的准入由扩展回执与桌面侧 `GlobalAdmission` 双向证明，两端各自 fail-closed。[扩展桥](../extension_bridge/native-bridge.js) · [Native Host](../native_host/main.py) · [桌面会话处理](../src/patmail_desktop/infrastructure/native_sessions.py)

## 接入测试环境

1. 将 `extension_bridge/native-bridge.js` 并入经审查的 PatMail MV3 构建，在 Service Worker 中导入并调用 `startDesktopBridge()`，保留 `alarms` 权限并新增 `nativeMessaging`。
2. 用户审查并授权扩展权限、绑定扩展及 ID。管理员在批准的环境中运行 `native_host/register.py`，以 `--host` 指向安装后的 `PatmailNativeHost.exe`（打包前指向 `main.py` 时注册器自动生成 `host.bat` 启动器，因为 Chrome 不能直接启动 Python 源文件）。注册工具使用 HKCU 并限制 allowed_origins，失败时完整回滚、不留半注册。生产应固定可信扩展 ID。
3. 重启扩展后，在「本地服务」检查握手。日常使用的浏览器和注册表没有在开发验证时被注册或修改。

## 启用真实 OTA 前的验收

扩展现有 WorkflowWal 只证明接入它的写操作受保护。必须验证后台回执、下载、海牙、知易通和其他作业也受同一全局准入门约束。更新准入应持久化到新旧 Service Worker 均可识别的租约，且必须保证挂起的写操作仍按站点、用户和稳定业务 ID 查验。等到确认安全空闲，才允许扩展对对应事务调用 `chrome.runtime.reload()`。新版、旧版都要提交实际运行健康证据。需在目标 Chrome 和 Edge 版本上验证重载和异常恢复。 [Chrome runtime API](https://developer.chrome.com/docs/extensions/reference/api/runtime/)

## 卸载/修复业务准入

- Native Messaging 已连接不代表业务空闲。生产扩展审核全账号执行账本、后台消息处理、流式下载会话和 Chrome 实际下载；审核期间出现新活动则拒绝本次准入。读取执行账本为只读，不清除待核验记录。
- WAL 的普通工作台与查询快照以 `snapshot` 证据表示；只有明确的快照槽位可接受该状态。邮件标记只有全部提交已确认才可通过；创建、未知、待核验记录及不可读取的证据保持拒绝。
- 桌面端使用同一个事务 ID 对齐准入请求与活动作业注册，只排除发起请求的安装/修复/卸载任务本身，其他任务和未完成事务仍然阻止操作。
- 此次修复需要同时安装新版桌面程序与新版扩展。旧扩展不具备任务审核能力时，不能通过强制放行来修复；先核实业务已结束并备份必要记录，再组织受控的手动迁移或移除。

# 本机流式下载桥接服务（`patmail-stream-v1`）

本文按扩展当前客户端实现记录本机流式下载桥接 HTTP 服务的接口契约。依据 `patmail-extension/src/background/stream-download.ts` 整理。

## 基础信息

- **监听地址**：`http://127.0.0.1:42843`
- **协议标识**：`patmail-stream-v1`（`version: 2` 支持持久续传与缓存检查点）
- **启动入口**：运行仓库 `start.py`（或历史说明中的 `scripts/download/bridge/start-stream-download.ps1`；当前仓库未保留该脚本目录时以 `start.py` 为准）。
- **设计原则**：任务 URL 稳定（`/download/:taskId`），写入令牌 `token`（64 位十六进制）可轮换；下载中断仅暂停，明确调用丢弃接口才删除任务与缓存。

## 通用请求、超时与重试约定

- **JSON 请求**：`POST`，请求头 `Content-Type: application/json`。
- **超时**：`PUT` 分块写入为 `120_000` ms，其余请求为 `10_000` ms。
- **连接层重试**：捕获 `TypeError`（连接层瞬断、未拿到 HTTP 应答）时最多重发 **2 次**，退避间隔 `250ms`、`500ms`。
- **错误状态**：
  - HTTP `409`：视为缓存或任务版本不一致，立即中止写入并保留原任务。
  - 其他非 2xx：视为本机下载流未就绪或未接收完整，保留任务缓存。
  - `discardTask` / `pauseTask` 对 HTTP `404` 视为任务已不存在，继续清理本地内存状态。

---

## HTTP 端点一览

### 会话与授权

| 方法 | 路径 | 请求头 / 请求体 | 响应 / 说明 |
|---|---|---|---|
| `POST` | `/authority` | JSON `{ "owner": "<owner>" }` | 声明/更新当前拥有者，撤销同源旧拥有者的持久任务权限 |
| `POST` | `/sessions` | JSON `{ "fileName", "owner", "taskId"?, "manifest"? }` | 创建或恢复会话；返回 JSON 须含 `protocol: "patmail-stream-v1"` 及 64 位小写十六进制 `token`；支持续传时含 `version: 2`、`taskId`、`completed?` |

### 下载流读取与写入

| 方法 | 路径 | 请求头 / 请求体 | 说明 |
|---|---|---|---|
| `GET` | `/download/:taskId` | 浏览器 `chrome.downloads.download` 拉取 | v2 持久任务稳定下载 URL |
| `GET` | `/stream/:token` | 浏览器 `chrome.downloads.download` 拉取 | 非持久会话下载 URL |
| `PUT` | `/stream/:token` | 请求头 `X-Patmail-Sequence`（必填）、`X-Patmail-Offset`（可选）；Body 为原始二进制块（单块上限 `256 KB`） | 按序号写入下载流数据块 |
| `DELETE` | `/stream/:token` | 无 | 中止或清理非持久会话流 |

### 持久任务缓存与检查点

| 方法 | 路径 | 请求头 / 请求体 | 说明 |
|---|---|---|---|
| `POST` | `/cache-info/:token/:index` | JSON `{}` | 查询指定缓存分片信息，返回 JSON `info` |
| `POST` | `/cache/:token/:index` | JSON `{ "read": true, "offset": <number>, "limit": 65536 }` | 读取缓存分片字节流（响应原始二进制） |
| `PUT` | `/cache/:token/:index` | 请求头 `X-Patmail-Offset`；Body 为原始二进制 | 写入缓存分片数据 |
| `POST` | `/cache/:token/:index` | JSON `{ ...metadata, "reset": true }` 或 `{ ...metadata, "complete": true }` | 重置或标记缓存分片完成 |
| `POST` | `/manifest/:token` | JSON `{ "offset": <number>, "names": [...] }` | 上报已写入清单偏移与条目检查点 |

### 生命周期与任务控制

| 方法 | 路径 | 请求头 / 请求体 | 说明 |
|---|---|---|---|
| `POST` | `/finish/:token` | JSON `{}` | 通知数据写入完成、封存流并准备浏览器接管/续传 |
| `POST` | `/complete/:token` | JSON `{ "downloadId": <number> }` | 浏览器确认 `state === 'complete'` 后通知清理缓存 |
| `POST` | `/pause/:token` | JSON `{}` | 暂停当前持久任务（保留缓存） |
| `POST` | `/status/:token` | JSON `{}` | 查询任务状态（读取 `sealed` 布尔字段，封存后才允许浏览器续传） |
| `POST` | `/touch/:token` | JSON `{}` | 心跳保活（客户端节流间隔 `15_000` ms） |
| `POST` | `/revoke/:token` | JSON `{}` | 撤销非当前拥有者的会话令牌 |
| `POST` | `/discard-task/:taskId` | JSON `{ "owner": "<owner>" }` | 明确丢弃任务并清理缓存 |
| `POST` | `/pause-task/:taskId` | JSON `{ "owner": "<owner>" }` | 按 `taskId` 暂停任务 |

## 代码依据

- `patmail-extension/src/background/stream-download.ts`：`LocalStreamDownloads` 客户端实现。
- 历史排障归档：`patmail-extension/docs/archive/incidents/download/streaming-download-2026-10-28.md`、`patmail-extension/docs/archive/incidents/download/file-recovery-resume-2026-10-28.md`。

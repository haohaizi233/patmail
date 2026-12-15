# TCL 官文上传 IPMS 工作流

本工作流用于将 **TCL实业** 在 EASY 系统中的未处理官方来文（CPC 文件），通过 **纯接口、无 `sleep`** 的方式按命名模板（默认「中石油官文」）在内存中打包为 ZIP，并直接通过 `preSign` 三步接口上传至 **TCL IPMS（`https://ipms.tcl.com`）** 触发智能解析与归档。

- **动态识别 EASY 系统**：不写死 `.66`，自动复用工作台当前已连接的 EASY 系统与账号。
- **网络要求**：`ipms.tcl.com` 需免 VPN 直连（若开启 Clash/Mihomo TUN 模式，请将 `+.tcl.com` 加入 `fake-ip-filter` 且 `DOMAIN-SUFFIX,tcl.com,DIRECT` 置顶）。

---

## 流程总览

```mermaid
flowchart TD
  start["连接 EASY (动态识别当前站点) 与 TCL IPMS"] --> search["6 路并发流式检索 GetSearchFiles"]
  search --> list["展示未处理 CPC 官文清单 (TCL实业)"]
  list --> action{"操作选择"}
  action -->|导出| export["导出清单 (.xlsx)"]
  action -->|上传本地包| local["选择本地 .zip 分块直传 IPMS"]
  action -->|一键直传| gate{"写开关、EASY 与 IPMS 登录态均通过？"}

  gate -->|否| stop["拦截写入，提示连接或开启写开关"]
  gate -->|是| walCheck{"WAL 跨批次按 fileId 检查"}
  walCheck -->|已有 pending| block["拦截重复上传，先去 IPMS 确认"]
  walCheck -->|全部已 uploaded| skip["幂等跳过重复上传"]
  walCheck -->|待上传| pack["EASY 内存打包: GetFileName -> DownLoad -> FileHandler"]

  pack --> stage["分块暂存到 TCL IPMS 标签页内存"]
  stage --> pre["POST batchPreSign 获取上传签名"]
  pre --> s3["POST/PUT 二进制 ZIP 到对象存储 pre_url"]
  s3 --> confirm["POST uploadPreSign (严格单次，不盲目重放)"]
  confirm --> done{"回执确认成功？"}
  done -->|是| ok["写入 completed 回执，可在 IPMS 查看归档进度"]
  done -->|否或超时| pending["标为 pending_verification，防止重复提交"]

  local --> stage
  class start,search,list,export,local,pack,stage,pre,s3,confirm pmStep
  class action,gate,walCheck,done pmDecision
  class stop,block,pending pmStop
  class skip,ok pmSuccess
```

---

## 1. 默认检索与命名模板

| 参数 | 字段名 | 默认值 | 说明 |
|---|---|---|---|
| 客户名称 | `customer_name_vague` | `TCL实业` | 可在页面微调 |
| 案件流向 | `flow_direction` | `II,OI` | 内-内（`II`）+ 外-内（`OI`） |
| 文件来源 | `fileclass` | `.zip` | 默认检索「官方来文zip」（国知局原始 CPC 压缩包，嵌套 `.zip`）；可切换为 `cpc`（拆解 PDF） |
| 文件状态 | `file_status` | `UN` | 仅检索未处理官文 |
| 上传日期 | `update_s` / `update_e` | `2025-09-22` 至当天 | 可按需调整 |
| 命名模板 | `GetFileTempNameList` | 自动匹配「中石油官文」 | 可切换其他模板或原文件名 |
| IPMS 解析方式 | `naming_rule` | `cpc`（CPC 智能解析） | 默认随 `fileclass` 自动联动（`.zip` → `cpc`，`cpc` → `ocr`）；纯 PDF 压缩包仍会自动纠偏为 `ocr` |

---

## 2. 双端纯接口链路（零 DOM、正常路径零 `sleep`）

### EASY 侧（动态复用当前已连接标签页）
1. `BaseInfo.ashx?Call=GetFileTempNameList`：读取命名模板列表。
2. `CaseInfo.ashx?Call=GetFileName`：按所选模板 **4 路并发** 批量生成格式化文件名（每批 40 条，解析响应字段 `file_names`，数量不匹配立即 fail-closed 拦截，繁忙自动重试）。
3. `CaseInfo.ashx?Call=DownLoad`：原站服务端打包并获取 `file_guid`。
4. `GET /AjaxServers/FileHandler.ashx?guid=<file_guid>`：内存拉取 ZIP 字节流（HTTP 408/429/5xx 或超时自动重试最多 3 次），按 256 KB 分块转交后台（不污染系统默认下载目录）。

### TCL IPMS 侧（`https://ipms.tcl.com`）
- 会话校验：`GET /innoe-webapi/model/user_info/do/my?flat=1`（携带 `Authorization` 与 `X-Consumer-Sub-Company-Sid`）。
- 解析状态回查：`GET /innoe-webapi/archive/patent_archive/upload-result`（返回 `{ error_code: 0, data: { status: "RUNNING" | "INIT" | "MATCHED", result: [...] } }`）。
- 上传三步曲（对齐原站 `archiving.b2a2f8ec.js`）：
  1. `POST /innoe-webapi/upload/patent_archive/do/batchPreSign`
  2. `POST` / `PUT`（按 `window.system.isCloud` 自动切换）原始 `ArrayBuffer` 至 `pre_url`
  3. `POST /innoe-webapi/upload/patent_archive/do/uploadPreSign`（`archive_type: 'cpc'`, `decompression: '1'`，HTTP 502 / 超时严格单次调用，失败后自动回查 `upload-result` 确认是否已入队解析，防止重复归档）。

---

## 3. 双层 WAL 保护

- **`workflow-desk` 工作台快照**：按 `[站点, 登录人]` 隔离保存检索条件、命名模板、解析方式、关键词、官文列表、勾选集合与回执；150ms 防抖落盘，切页卸载前立即刷盘。
- **`workflow-write` 写操作幂等账本**：以 `['tcl-ipms-transfer', easyOrigin, operatorId, batchKey]` 落盘，并在派发前扫描历史 heads 实现 **跨批次按 `fileId` 防重**：
  - 处于 `pending` 且已发起写入 → 直接拦截，提示前往 IPMS 核对。
  - 全部已 `completed` → 直接返回 `uploaded` 跳过重复上传。

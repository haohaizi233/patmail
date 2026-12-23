# TCL IPMS：官文预签名直传与归档状态回查接口契约

本文按扩展当前实现记录 TCL IPMS（`https://ipms.tcl.com`）官文归档上传流程的接口调用与可确认的数据形状。依据 `patmail-extension/src/background/tcl-transfer-page-world.ts` 与 `patmail-extension/docs/workflows/TCL官文上传IPMS.md` 整理，不含任何账号、密码、令牌或客户真实数据。

## 范围、页面路由与会话

- **服务源站**：`https://ipms.tcl.com`（需免 VPN 直连）。
- **相关页面路由**：
  - 上传页：`/innoe-web/archiving/patent_archive/upload`
  - 归档/循环页：`/innoe-web/archiving/patent_archive/loop`
- **鉴权与公共请求头**：
  - 所有 `/innoe-webapi/*` 请求使用浏览器 `fetch`、`credentials: 'include'`。
  - 请求头携带 `Authorization`（取自页面 `localStorage.getItem('authorization')`）。
  - 可选请求头 `X-Consumer-Sub-Company-Sid`：优先读取当前 URL 查询参数 `X-Consumer-Sub-Company-Sid`，缺失时兜底 `localStorage.getItem('company_id')`。
  - JSON POST 请求使用 `Content-Type: application/json;charset=UTF-8`。
- **通用响应约定**：
  - HTTP `401` / `403` 判为登录态过期或无权限。
  - JSON 响应中 `error_code === 0`（或缺失数字型 `error_code`）视为接口成功；非 `0` 读取 `error_message` 作为错误文案。

---

## 核心接口

### 1. 会话校验与当前用户读取

- **方法与路径**：`GET /innoe-webapi/model/user_info/do/my?flat=1`
- **超时**：`15_000` ms
- **读取字段**：
  - `data.display_name`（优先）或 `data.user_name`：当前登录人显示名
  - `data.sid`：当前用户标识
- **失败判定**：HTTP `401`/`403` 返回 `authenticated: false`；其余非 2xx 返回错误。

### 2. 归档解析状态回查

- **方法与路径**：`GET /innoe-webapi/archive/patent_archive/upload-result`
- **超时**：`15_000` ms（恢复探测时传 `5_000` ms / `8_000` ms）
- **读取字段**：
  - `data.status`：常见值 `RUNNING`、`INIT`、`MATCHED`
  - `data.result[]`：解析结果条目数组（代码使用长度参与基线对比）
- **重试规则**：HTTP `408`、`429`、`>=500` 标记为可重试。

### 3. 归档文档列表与汇总数查询

- **方法与路径**：`POST /innoe-webapi/archive/patent_archive/documents`
- **超时**：`20_000` ms（恢复探测内复用外层定时器）
- **请求体（JSON）**：

```json
{
  "page_code": "UPLOAD",
  "iql": "",
  "start": 0,
  "rows": 20,
  "file_name": "<可选，按文件名过滤>",
  "fl": "<可选，例如 sid>"
}
```

- `page_code` 支持 `'UPLOAD' | 'APPROVE' | 'ARCHIVED'`。
- **读取字段**：
  - `data.total`：总条数
  - `data.un_match_count`：未匹配条数
  - `data` 对象内文档列表数据（用于归档状态核验与恢复基线对比）

### 4. 获取对象存储上传预签名

- **方法与路径**：`POST /innoe-webapi/upload/patent_archive/do/batchPreSign`
- **超时**：`30_000` ms
- **请求体（JSON）**：

```json
{
  "pre_sign_files": [
    { "file_name": "<归档ZIP文件名>" }
  ]
}
```

- **读取字段**：优先读取 `data.record.pre_sign_files[0]`，兼容兜底 `record.pre_sign_files[0]`、`data.pre_sign_files[0]`、`pre_sign_files[0]`：
  - `pre_url`：对象存储直传地址（必填，缺失判失败）
  - `uri`：对象存储资源 URI
  - `file_name`：服务端返回的文件名（为空时回退请求文件名）
- **重试规则**：HTTP `408`、`429`、`>=500`、超时或网络异常最多尝试 **4 次**，退避间隔 `500ms` / `1000ms` / `2000ms`。HTTP `401`/`403` 立即中止。

### 5. 直传 ZIP 至对象存储

- **方法与路径**：`PUT` 或 `POST <pre_url>`
- **超时**：`180_000` ms
- **请求头**：`Content-Type: application/octet-stream`
- **请求体**：ZIP 原始二进制 `ArrayBuffer`
- **方法选择与容错**：
  - 初始方法由页面全局变量 `window.system.isCloud` 决定：值为 `'1'` 或 `true` 时使用 `PUT`，否则使用 `POST`。
  - 若返回 HTTP `405` 且尚未切换过方法，自动在 `PUT`/`POST` 间互换一次并重传（不扣减尝试次数）。
  - 若返回 HTTP `403` 且尚未刷新过签名，自动重新调用 `batchPreSign` 刷新签名后重传一次。
  - HTTP `408`、`429`、`>=500`、超时或网络异常最多尝试 **3 次**，线性间隔 `400ms * attempt`。

### 6. 确认归档解析（写接口，严格单次）

- **方法与路径**：`POST /innoe-webapi/archive/patent_archive/do/uploadPreSign`（注意：路径在 `/archive/patent_archive/do/` 下，**不是** `/upload/...`）
- **超时**：`60_000` ms
- **请求体（JSON）**：

```json
{
  "data": {
    "naming_rule": "cpc",
    "archive_type": "cpc",
    "decompression": "1"
  },
  "pre_sign_files": [
    {
      "status": 1,
      "file_name": "<remoteFileName>",
      "uri": "<uri>",
      "pre_url": "<preUrl>"
    }
  ]
}
```

- `data.naming_rule` 取值 `'cpc'` 或 `'ocr'`（对应 `TclParseType`）。
- **单次写入与恢复策略**：
  - 本接口**不自动重放**，防止重复归档。
  - 发起前先采集 `upload-result` + `documents(page_code='UPLOAD', fl='sid', start=0, rows=1)` 基线快照。
  - 若返回 HTTP `>=500` 或请求超时/网络异常，执行有界只读回查 `probeRecovery()`（间隔 `500ms` / `1200ms` / `2000ms`）：
    - 若 `status` 进入 `RUNNING` 或 `INIT`，视为已入队解析；
    - 或基线未在运行且 `resultCount` 较基线增长，视为已新增解析结果。
  - 回查仍无法确认时标记为待核验（`pending_verification`），由人工前往 IPMS 核对。

---

## 写保护与 WAL

- **`workflow-write` 账本**：作用域为 `['tcl-ipms-transfer', easyOrigin, operatorId, batchKey]`。
- **跨批次防重**：派发前扫描历史 heads，按 `fileId` 检查：
  - 若存在 `pending` 且已发起写入记录，直接拦截，提示人工核对。
  - 若全部已 `completed`，按 `uploaded` 幂等跳过。

## 代码依据

- `patmail-extension/src/background/tcl-transfer-page-world.ts`：会话校验、状态回查、`batchPreSign`、对象存储直传、`uploadPreSign` 确认与有界恢复。
- `patmail-extension/docs/workflows/TCL官文上传IPMS.md`：工作流步骤、EASY 侧取件链路与双层 WAL 规则。

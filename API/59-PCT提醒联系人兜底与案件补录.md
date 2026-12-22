# PCT 提醒联系人兜底与案件补录

> **来源与脱敏说明**：基于 2026-12-22 抓包 HAR（`Addcustomer.aspx` → `CaseManage.aspx` → `SearchContact.aspx`）整理。本文档已严格脱敏，不包含 Cookie、Token、客户名、人名、邮箱、电话或真实文号。

## 1. 业务背景

PCT 提醒创建邮件（`writeRecipients`）时，原流程仅读取发文页 `Mail.ashx` 的 6 组联系人来匹配导表中的联系人邮箱。若导表中的联系人属于该客户但尚未绑定到当前案件，发文页查不到邮箱时会直接报错中断。

容灾链路如下（受前端开关 `缺失联系人时从客户联系人兜底并补录案件` 控制，默认开启，持久化键 `patmail.fallbackCustomerContacts.v1`）：

```mermaid
flowchart LR
    A["Mail.ashx 发文联系人<br/>匹配导表联系人"] --> B{"是否属于联系人缺失？"}
    B -- 否 --> Z["沿用原流程保存并提交"]
    B -- 是且开关开启 --> C["Customer.ashx<br/>Call=GetCustomerContact<br/>分页拉取客户全部联系人"]
    C --> D["过滤停用(is_enabled=否)<br/>按邮箱重算收件人/抄送"]
    D --> E{"复检通过？"}
    E -- 否 --> F["报错停发（不调 AddContact）"]
    E -- 是 --> G["PatentAction.ashx<br/>Call=GetCaseContact<br/>读取案件已有联系人去重"]
    G --> H["PatentAction.ashx<br/>Call=AddContact<br/>补录缺失联系人到案件"]
    H --> I["SaveMailInfo + MailSubmit"]
```

---

## 2. 核心接口

### 2.1 查询客户全部联系人（前半部分）

- **端点**：`POST /AjaxServers/Customer.ashx`
- **来源页面**：`Addcustomer.aspx`
- **用途**：分页获取指定客户下的全部联系人（包含邮箱、启用状态、联系人类型、联系人 ID），用于兜底补全导表缺失联系人的邮箱。

> 与邮件页 `Mail.ashx?Call=GetCustomerContact` 同名但并非同一接口；邮件页版本见 [09-期限监控.md](09-期限监控.md)。

| 参数 | 必填 | 示例值 | 说明 |
|---|---|---|---|
| `Call` | 是 | `GetCustomerContact` | 固定动作名 |
| `customer_id` | 是 | `<CUSTOMER_GUID>` | 客户 GUID |
| `order_by` | 否 | `` | 排序字段，留空 |
| `pageSize` | 是 | `10`（页面默认）/ `100`（插件兜底） | 每页条数 |
| `pageIndex` | 是 | `1` | 页码（从 1 开始） |
| `_PK` | 是 | `contact_id` | 主键列名 |
| `searchKey` | 否 | `` | 搜索关键字 |
| `colsel` | 是 | `;sn;case_type;contact_name;contact_type;tel;mobile;is_enabled;email;contact_address_cn;contact_id;` | 返回列选择 |
| `log_pagename` | 是 | `Addcustomer.aspx` | 来源页面 |

**响应结构（脱敏示例）**：

```json
{
  "TableRows": [
    {
      "sn": 1,
      "contact_id": "<CONTACT_GUID>",
      "obj_id": "<CUSTOMER_GUID>",
      "case_type": "专利",
      "contact_name": "<CONTACT_NAME>",
      "contact_type": "业务人员",
      "tel": "",
      "mobile": "",
      "is_enabled": "是",
      "email": "contact@example.com",
      "contact_address_cn": "/"
    }
  ],
  "TableRowsCount": "202",
  "ClientInfo": {
    "IsLogin": true,
    "Status": true,
    "Result": true,
    "Message": null
  }
}
```

**实现注意点**：
- `TableRowsCount` 在 HAR 中为数字字符串（如 `"202"`），解析层同时兼容数字与纯数字字符串。
- 当 `reportedTotal !== null` 时，分页以 `rows.length >= reportedTotal || parsed.rows.length === 0` 收敛，避免服务端单页条数上限小于请求 `pageSize` 时提前截断。
- `is_enabled` 为 `"否"` 时标记 `disabled: true`，兜底匹配与案件补录均跳过停用联系人。

---

### 2.2 读取案件现有联系人（去重）

- **端点**：`POST /AjaxServers/PatentAction.ashx`
- **来源页面**：`CaseManage.aspx`
- **用途**：补录前读取目标案件已绑定的联系人列表，按 `contact_id`（小写）去重，避免重复调用 `AddContact`。

| 参数 | 必填 | 示例值 | 说明 |
|---|---|---|---|
| `Call` | 是 | `GetCaseContact` | 固定动作名 |
| `id` | 是 | `<CASE_GUID>` | 案件 GUID |
| `pageSize` | 是 | `10`（页面默认）/ `100`（插件兜底） | 每页条数 |
| `pageIndex` | 是 | `1` | 页码 |
| `_PK` | 是 | `contact_id` | 主键列名 |
| `searchKey` | 否 | `` | 搜索关键字 |
| `colsel` | 是 | `;contact_name;contact_type;tel;mobile;email;contact_address_cn;contact_id;` | 返回列选择 |
| `log_pagename` | 是 | `CaseManage.aspx` | 来源页面 |

**响应结构（脱敏示例）**：

```json
{
  "TableRows": [
    {
      "sn": 1,
      "contact_id": "<CONTACT_GUID>",
      "obj_id": "<CASE_GUID>",
      "customer_id": "<CUSTOMER_GUID>",
      "contact_name": "<CONTACT_NAME>",
      "contact_type": "技术联系人",
      "email": "contact@example.com"
    }
  ],
  "ClientInfo": {
    "IsLogin": true,
    "Status": true,
    "Result": true,
    "Message": null
  }
}
```

---

### 2.3 补录案件联系人（后半部分，写接口）

- **端点**：`POST /AjaxServers/PatentAction.ashx`
- **来源页面**：`CaseManage.aspx`（前端脚本：`SearchContact.js` → `SearchContact.AddFun`）
- **用途**：将客户联系人绑定到指定案件。**非重试写操作**，已加入 `transport.ts` 的 `NON_RETRYABLE_OPERATIONS` 与 `SLOW_OPERATIONS`（60 秒超时）。

| 参数 | 必填 | 示例值 | 说明 |
|---|---|---|---|
| `Call` | 是 | `AddContact` | 固定动作名 |
| `contactid` | 是 | `<CONTACT_GUID>` | 客户联系人主键 `contact_id` |
| `applyid` | 是 | `<CASE_GUID>` | 案件 GUID（`case_id`） |
| `log_pagename` | 是 | `CaseManage.aspx` | 来源页面 |

**响应结构（脱敏示例）**：

```json
{
  "ClientInfo": {
    "IsLogin": true,
    "Url": null,
    "Status": true,
    "Message": null,
    "OtherInfo": {},
    "IsNewWindow": false,
    "WebPath": "<ORIGIN>",
    "Result": true,
    "ErrorCode": false,
    "Asyn": false
  }
}
```

**判定逻辑**：
- `ClientInfo.IsLogin === false`：登录失效，立即中止提交。
- `ClientInfo.Result === true && ClientInfo.Status !== false`：补录成功。
- 其它拒绝（如无案件编辑权限）：记录告警文案到回执说明，不阻断已复检通过的邮箱写入。

---

## 3. 同页关联接口（HAR 同步记录）

| Handler | `Call` | 关键参数 | 说明 |
|---|---|---|---|
| `PatentAction.ashx` | `DelContact` | `contactid`、`applyid`、`log_pagename=CaseManage.aspx` | 移除案件已绑定联系人（响应同 `AddContact`，仅 `ClientInfo`） |
| `PatentAction.ashx` | `GetContactByCustomer` | `custid`、`case_type_id`、`log_pagename=CaseManage.aspx` | 按客户与案件类型获取候选申请人、联系人、销售及跟进人信息 |
| `PatentAction.ashx` | `SearchContact` | `cust_id`、`pageSize`、`pageIndex`、`_PK=contact_id`、`searchKey`、`colsel`、`log_pagename=SearchContact.aspx` | 案件联系人弹窗分页检索（响应含 `TableRows`、`TableRowsCount`） |

---

## 4. 插件实现映射

| 模块 | 职责 |
|---|---|
| `src/api/transport.ts` | 白名单注册 `addCaseContact`，配置 `customerPageContact` / `addCaseContact` 为慢操作，`addCaseContact` 为非重试写操作 |
| `src/customer/customer-page.ts` | `GetCustomerContact` 分页读取、兼容数字/字符串 `TableRowsCount`、提取停用状态 `is_enabled` |
| `src/customer/limit-mail-contact-fallback.ts` | `FallbackContactCoordinator`（Singleflight + TTL + 账号隔离 + 在途去重）、分级时间预算与优雅降级、缺失判定与 `AddContact` 补录 |
| `src/mail/easy/contracts.ts` | 新增 `loadMailCaseSummary`，单次读取 `GetMailCase` 同时产出 `finishCtrlProc` 与 `caseIds` |
| `src/customer/limit-mail-submit.ts` | `withNetworkPool` 透传 `PermitPool(5)`、整封 `deadlineAt`、集成兜底开关与说明透传 |
| `src/api/client.ts` | 持有 `mailNetworkPool = new PermitPool(5)` 与 `fallbackContacts = new FallbackContactCoordinator()`，登录失效立即清空缓存 |
| `src/shared/message.ts` | `SubmitLimitMail` 消息校验放行 `fallbackCustomerContacts?: true` |
| `src/app/components/WorkflowMailEntry.vue` | 前端开关复选框（默认开启，持久化到 `chrome.storage.local`） |
| `src/app/components/LimitMonitorQuery.vue` | 透传开关至 `planDeadlineMail` |

---

## 5. 并发信号量、时序与容灾策略

| 维度 | 策略 | 参数 / 阈值 |
|---|---|---|
| **同源并发信号量** | `EasyClient.mailNetworkPool = new PermitPool(5)`，所有邮件链路请求统一经 `withNetworkPool` 排队，在 Chrome HTTP/1.1 同源 6 连接上限中预留 1 条给会话探测与页面交互 | 上限 `5` 并发 |
| **整封截止时间** | `submitOne` 建立 `deadlineAt`，较 `full-page-bridge.ts` 的 180s 预留 25s 安全余量，防止超时后产生僵尸协程 | `LETTER_DEADLINE_MS = 155_000` |
| **保存/提交预留预算** | 兜底前与补录前强制扣减，保障 P0 的 `SaveMailInfo` + 流程读取 + `MailSubmit` 不被挤占 | `RESERVE_FOR_SAVE_SUBMIT_MS = 35_000` |
| **客户目录拉取预算** | 独立 `AbortController` 定时 + 每页 `timeoutMs = Math.min(15_000, remaining)`；超时即中止翻页释放连接 | `FALLBACK_DIRECTORY_BUDGET_MS = 35_000` |
| **案件补录预算（P1 降级）** | 循环前检查剩余预算，超时跳过剩余案件补录并附说明，保留已校验邮箱继续提交 | `FALLBACK_BACKFILL_BUDGET_MS = 25_000` |
| **Singleflight 与缓存** | 并发同客户共享同一次 `GetCustomerContact` 分页拉取；目录与案件联系人均带 TTL 缓存；`AddContact` 按 `(caseId, contactId)` 在途去重；切换 `userId` 或登录失效立即清空 | TTL `120_000` ms；目录上限 50 客户，案件上限 500 案 |

---

## 6. 原站实测核验（2026-12-22 CDP，已脱敏）

- `POST /AjaxServers/Customer.ashx` `Call=GetCustomerContact`：支持 `pageSize=100`；大客户实测 2 页返回完整 189 条，`TableRowsCount` 为数字字符串（`"189"`）。
- `POST /AjaxServers/PatentAction.ashx` `Call=GetCaseContact`：HTTP 200，正常返回补录前/后案件联系人列表，按 `contact_id` 去重生效。
- `POST /AjaxServers/PatentAction.ashx` `Call=AddContact`：HTTP 200，`ClientInfo.IsLogin=true`、`Status=true`、`Result=true`，随后回查 `GetCaseContact` 确认已绑定。

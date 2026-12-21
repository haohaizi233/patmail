# 合同 CRM

> **核验说明（2026-12-21）**：本文档已完成 EASY 原站（`http://183.36.43.66:88`）原生 CDP 只读实测与前端 `.aspx`/`.js` 源码交叉核验；所有实测摘要已严格脱敏（不包含 Cookie、Token、客户名、人名、邮箱、电话或真实文件名），保留原 HAR 抓包结构供对照。

这些 Call 都打到 `POST /AjaxServers/CRMAction.ashx`。

公共约定见 [00-通用约定.md](00-通用约定.md)。目录见 [README.md](README.md)。

合同列表本身在 [19-客户-资料与合同.md](19-客户-资料与合同.md) 的 `Customer.ashx`。

## CRMAction.ashx GetContractEditFeeAuth

用途：编辑合同页按 `contract_id` 查询合同费用编辑权限。（前端：`/Scripts/Page/CRM/editcontract.js` / `EidtFeeAuth`）

- 抓包次数：1
- 来源页面：`EditContract.aspx`（1）
- Referer：`/forms/CRM/EditContract.aspx`（1）

```http
/AjaxServers/CRMAction.ashx
Call=GetContractEditFeeAuth
contract_id=fe224313-5459-392d-3742-b866bb114d39
log_pagename=EditContract.aspx
```

| 参数 | 出现 | 空值 | 值形态 | 说明 |
|---|---:|---:|---|---|
| contract_id | 1 | 0 | ascii，长度 36 | 示例 `fe224313-5459-392d-3742-b866bb114d39` |
| log_pagename | 1 | 0 | ascii，长度 17 | 示例 `EditContract.aspx` |

响应：1 种骨架 `obj:ClientInfo`，覆盖这 1 次。样本页面 `EditContract.aspx`，186 字节。

- `ClientInfo`：`IsLogin` true，`Status` true，`Result` true，`Message` null。
- 顶层键只有 `ClientInfo`，没有另行的权限字段。
- null 键：无。空数组键：无。无数组长度。

### 原站核验（2026-12-21 CDP）

- 核验结论：**HTTP 200（当前账号/测试参数下为空）**；响应大小 186 字节；耗时 27 ms
- `ClientInfo`：`IsLogin=true`，`Status=true`，`Result=true`，`Message=null`
- 前端调用：`/Scripts/Page/CRM/editcontract.js`（`EidtFeeAuth`）
- 实测顶层键：`ClientInfo`

## CRMAction.ashx GetContractInfo

用途：编辑合同页按 `contract_id` 读取合同信息，响应键为 `ContractInfo`、`ContractAdv`。（前端：`/Scripts/JSCOMM/public.js` / `success`）

- 抓包次数：1
- 来源页面：`EditContract.aspx`（1）
- Referer：`/forms/CRM/EditContract.aspx`（1）

```http
/AjaxServers/CRMAction.ashx
Call=GetContractInfo
contract_id=fe224313-5459-392d-3742-b866bb114d39
log_pagename=EditContract.aspx
```

| 参数 | 出现 | 空值 | 值形态 | 说明 |
|---|---:|---:|---|---|
| contract_id | 1 | 0 | ascii，长度 36 | 示例 `fe224313-5459-392d-3742-b866bb114d39` |
| log_pagename | 1 | 0 | ascii，长度 17 | 示例 `EditContract.aspx` |

响应：1 种骨架 `obj:ClientInfo,ContractAdv,ContractInfo`，覆盖这 1 次。样本页面 `EditContract.aspx`，226 字节。

- `ClientInfo`：`IsLogin` true，`Status` true，`Result` false，`Message` null。
- 顶层键：`ContractInfo`、`ContractAdv`、`ClientInfo`。
- `ContractInfo`、`ContractAdv` 均为 null。null 键：`ContractInfo`、`ContractAdv`。空数组键：无。无数组长度。

### 原站核验（2026-12-21 CDP）

- 核验结论：**HTTP 200（当前账号/测试参数下为空）**；响应大小 226 字节；耗时 24 ms
- `ClientInfo`：`IsLogin=true`，`Status=true`，`Result=false`，`Message=null`
- 前端调用：`/Scripts/JSCOMM/public.js`（`success`）, `/Scripts/Page/CRM/editcontract.js`（`handler`）
- 实测顶层键：`ContractInfo`, `ContractAdv`, `ClientInfo`
- 实测结构摘要：`ContractInfo`=`null`，`ContractAdv`=`null`

## CRMAction.ashx GetContractVoidEditAuth

用途：编辑合同页按 `role_id` 查询合同作废编辑权限，响应对象为 `EditAuth`。（前端：`/Scripts/Page/CRM/editcontract.js` / `EidtVoidAuth`）

- 抓包次数：1
- 来源页面：`EditContract.aspx`（1）
- Referer：`/forms/CRM/EditContract.aspx`（1）

```http
/AjaxServers/CRMAction.ashx
Call=GetContractVoidEditAuth
role_id
log_pagename=EditContract.aspx
```

| 参数 | 出现 | 空值 | 值形态 | 说明 |
|---|---:|---:|---|---|
| role_id | 1 | 0 | text，长度 147 | 含中文或长文本，原文未收录 |
| log_pagename | 1 | 0 | ascii，长度 17 | 示例 `EditContract.aspx` |

响应：1 种骨架 `obj:ClientInfo,EditAuth`，覆盖这 1 次。样本页面 `EditContract.aspx`，217 字节。

- `ClientInfo`：`IsLogin` true，`Status` true，`Result` false，`Message` null。
- 顶层键：`ClientInfo`、`EditAuth`。
- `EditAuth` 为对象，字段 `authority`（字符串，样本 `RC`，长度 2）。
- `Result` 为 false，`EditAuth` 仍有 `authority`。
- null 键：无。空数组键：无。无数组长度。

### 原站核验（2026-12-21 CDP）

- 核验结论：**HTTP 200（有非空数据返回）**；响应大小 215 字节；耗时 40 ms
- `ClientInfo`：`IsLogin=true`，`Status=true`，`Result=false`，`Message=null`
- 前端调用：`/Scripts/Page/CRM/editcontract.js`（`EidtVoidAuth`）
- 实测顶层键：`ClientInfo`, `EditAuth`
- 实测结构摘要：`EditAuth`=对象(1 键)

## CRMAction.ashx GetPerFlag

用途：案件、商标、版权三个管理页读取权限标记，响应字段为 `perFlag`。（前端：`/Scripts/Page/Patent/CaseToCopy.js` / `ChangeStatusDate1`）

- 抓包次数：3
- 来源页面：`CaseManage.aspx`（1）、`TradeMarkManage.aspx`（1）、`CopyRightManage.aspx`（1）
- Referer：`/Forms/Patent/CaseManage.aspx`（1）、`/Forms/Patent/TradeMarkManage.aspx`（1）、`/Forms/Patent/CopyRightManage.aspx`（1）

三次都只有 `log_pagename`，页面名不同。

```http
/AjaxServers/CRMAction.ashx
Call=GetPerFlag
log_pagename=CaseManage.aspx
```

| 参数 | 出现 | 空值 | 值形态 | 说明 |
|---|---:|---:|---|---|
| log_pagename | 3 | 0 | ascii，长度 15–20 | 示例 `CaseManage.aspx`、`TradeMarkManage.aspx`、`CopyRightManage.aspx` |

响应：1 种骨架 `obj:ClientInfo,perFlag`，该骨架 count 为 3。样本页面 `CaseManage.aspx`，201 字节。

- `ClientInfo`：`IsLogin` true，`Status` true，`Result` true，`Message` null。
- 顶层键：`ClientInfo`、`perFlag`。
- 样本中 `perFlag` 为布尔值 true。
- null 键：无。空数组键：无。无数组长度。

### 原站核验（2026-12-21 CDP）

- 核验结论：**HTTP 200（有非空数据返回）**；响应大小 201 字节；耗时 30 ms
- `ClientInfo`：`IsLogin=true`，`Status=true`，`Result=true`，`Message=null`
- 前端调用：`/Scripts/Page/Patent/CaseToCopy.js`（`ChangeStatusDate1`）, `/Scripts/Page/Patent/CaseToCopy.js`, `/Scripts/Page/Patent/CaseToCopy.js`（`GetPerFlag`）
- 实测顶层键：`ClientInfo`, `perFlag`
- 实测结构摘要：`perFlag`=`true`

## CRMAction.ashx LoadFileType

用途：客户文件列表页按 `official`、`file_desc` 加载文件描述树，响应数组键为 `FileDesc`。（前端：`/Scripts/JSCOMM/public.js` / `Success`）

- 抓包次数：1
- 来源页面：`CustomerFileList.aspx`（1）
- Referer：`/Forms/customer/CustomerFileList.aspx`（1）

```http
/AjaxServers/CRMAction.ashx
Call=LoadFileType
official=1
file_desc
log_pagename=CustomerFileList.aspx
```

| 参数 | 出现 | 空值 | 值形态 | 说明 |
|---|---:|---:|---|---|
| official | 1 | 0 | ascii，长度 1 | 示例 `1` |
| file_desc | 1 | 1 | empty | 本次为空 |
| log_pagename | 1 | 0 | ascii，长度 21 | 示例 `CustomerFileList.aspx` |

响应：1 种骨架 `obj:ClientInfo,FileDesc`，覆盖这 1 次。样本页面 `CustomerFileList.aspx`，182607 字节。

- `ClientInfo`：`IsLogin` true，`Status` true，`Result` false，`Message` null。
- 顶层键：`ClientInfo`、`FileDesc`。
- `FileDesc` 长度 1242。null 键：无。空数组键：无。
- `Result` 为 false，`FileDesc` 仍有 1242 条。
- 元素字段：`seq`（整数，样本 1）、`id`（字符串，长度 36）、`TreeType`（字符串，样本 `Dept`）、`name`（字符串，`<text>`，长度 4）、`pid`（字符串，样本 `0`，长度 1）。

### 原站核验（2026-12-21 CDP）

- 核验结论：**HTTP 200（有非空数据返回）**；响应大小 210101 字节；耗时 76 ms
- `ClientInfo`：`IsLogin=true`，`Status=true`，`Result=false`，`Message=null`
- 前端调用：`/Scripts/JSCOMM/public.js`（`Success`）, `/Scripts/JSCOMM/WadeApiConfig.js`
- 实测顶层键：`ClientInfo`, `FileDesc`
- 实测结构摘要：`FileDesc`=1243 条
- `FileDesc` 关键字段（共 5 个）：`seq`=排序序号；`id`=操作

## 本文件接口

| Call | 次数 |
|---|---:|
| `CRMAction.ashx GetContractEditFeeAuth` | 1 |
| `CRMAction.ashx GetContractInfo` | 1 |
| `CRMAction.ashx GetContractVoidEditAuth` | 1 |
| `CRMAction.ashx GetPerFlag` | 3 |
| `CRMAction.ashx LoadFileType` | 1 |

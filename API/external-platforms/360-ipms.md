# 360 知识产权管理系统（IPMS）：页面路由、答复与附件上传

服务地址：`https://11.139.66.114:8080/`  
运行环境：360 企业安全浏览器（ZTNA 零信任直连，需绕过本地代理）  
技术栈：LinkNet ASP.NET MVC + jQuery + jqGrid + FineUploader (`qqfile`) + zTree  
核对方式：2026-12-08 原生 CDP WebSocket (`127.0.0.1:9223`) 只读探测页面源码与接口契约。

---

## 1. 直连与 CDP 调试启动约定

因本地 `127.0.0.1:7890` 代理会干扰 ZTNA 内网访问，调试 360 IPMS 时需在 360 企业安全浏览器中显式绕过代理：

```powershell
taskkill /f /im 360ent.exe
Start-Process "D:\APP\360ent\Application\360ent.exe" -ArgumentList `
  "--remote-debugging-port=9223", `
  "--no-proxy-server", `
  "--ignore-certificate-errors", `
  "https://11.139.66.114:8080/"
```

---

## 2. 页面路由与弹窗入口

### 2.1 主工作区页面加载：`POST /page/action`

前端通过 `$.loadPage(code, options)` 发起 `POST /page/action`（`Content-Type: application/x-www-form-urlencoded; charset=UTF-8`），参数 `code`：

| `code` | 菜单 / 页面名称 | 用途 |
|---|---|---|
| `0603` | 待我处理 | 流程中心待办 |
| `1401` | 国内申请 | 代理协同国内案件检索主表（`PMPATENTMAIN`） |
| `1402` | 专利答复 | 专利答复列表 |
| `1403` | 国家阶段 | PCT 国家阶段 |
| `1405` | 国际申请 | PCT 国际申请 |
| `1409` | 专利浏览 | 案件详情页（点击 `MANAGERNOClick` 跳转） |

### 2.2 弹窗加载：`POST /page/open`

通过 `$.openDialog(path, options)` 发起 `POST /page/open`，参数 `path`：

| `path` | 弹窗名称 | 用途 |
|---|---|---|
| `Office/OfficeFileUpload` | 普通通知书上传 | 案件详情页点击 `btnFileUpload`（`上传普通通知书`）弹出 |
| `FeeManage/NewEditFee` | 新增费用信息 | 案件详情页点击 `btnAddFee` 弹出 |

---

## 3. 案件列表模型（`PMPATENTMAIN`）与详情动作

### 3.1 国内申请列表（`code=1401`）与只读查询接口（`POST /common/getdataList`）

- 数据源表名：`TableName: "PMPATENTMAIN"`，`QueryType: "1"`，`Mode: 1`
- 固定返回字段（`FixField`）：
  `ID,MANAGERNO,PATENTTITLE,WORKFLOWNAME,TASKNAME,WORKFLOWID.CMUSER,APPTYPE,TRANSACTOR,DELEGATE,APPCOUNTRY,APPNO,APPDATE,STATUSCODE,OFFICEMNGNO,ATTORNEY,PATENTATTRIBUTE,SIGNED`
- 默认过滤条件：`IDEASTATUS = "2"`（申请专利）、`COUNTRYCODE = "CN"` 且 `OFFICECODE = @OFFICECODE`
- **已验证的只读列表查询 RPC（2026-12-08 CDP 实测）**：
  - 请求：`POST /common/getdataList`（`Content-Type: application/x-www-form-urlencoded; charset=UTF-8`）
  - 表单参数：`filters=<JSON 数组字符串>`（后端反序列化为 `LinkNet.Model.QueryOption[]`；**必须为数组**，传单个对象会报 `Cannot deserialize ... into type QueryOption[]`）
  - 按 `MANAGERNO` 精确联查示例：
    `filters=[{"TableName":"PMPATENTMAIN","PageIndex":1,"PageSize":5,"QueryType":"1","FixField":"ID,MANAGERNO,PATENTTITLE,WORKFLOWNAME,TASKNAME,APPTYPE,APPNO,APPDATE,STATUSCODE","Mode":1,"TableFilter":{"And":true,"Not":false,"OperateMode":"3","ChildFilters":[{"And":true,"Not":false,"FilterName":"MANAGERNO","FilterValue":"<客户文号>","OperateMode":"3","ChildFilters":null}]}}]`
  - 响应结构：`{ PMPATENTMAIN: { Count, Total, Data: [ { ID, MANAGERNO, PATENTTITLE, WORKFLOWNAME, TASKNAME, APPTYPE, APPTYPENAME, APPNO, APPDATE, STATUSCODE, STATUSCODENAME } ] } }`

### 3.2 待我处理流程中心（`code=0603`）

- 受理通知书分支在原业务中不走 `1401`，而是进入 `code=0603`（待我处理）。
- 前端 `$CD.gridQuery` 配置：`TableName: "WFOINS"`，`serverId: "000005J9WPJAP0000A63"`，`serverName: "获取需要审批的数据"`，`queryType: "2"`；链接列为 `FINSID.NAME`（按客户文号检索后点击进入审批表单）。

### 3.3 专利浏览详情页（`code=1409`）按钮与动作

| 按钮 ID | 文案 | 前端调用 | 业务用途 |
|---|---|---|---|
| `btnAddAction` | 新建答复 | `$CD.addAction(data, "office")` | 驳回决定、第 N 次审查意见通知书分支 |
| `btnFileUpload` | 上传普通通知书 | `$.openDialog("Office/OfficeFileUpload", op)` | 专利申请受理通知书、其余普通官文分支 |
| `btnSubmit` | 提交 / 保存 | `$$("#formContainer").saveForm({ inputmodule: "PATENT", mustsave: false })` | 提交详情页表单变更 |
| `btnAddFee` | 新建费用 | `$.openDialog("FeeManage/NewEditFee", op)` | 费用录入 |

---

## 4. 普通通知书上传接口（`FineUploader`）

弹窗 `Office/OfficeFileUpload` 内嵌 `qq.FineUploader`，实际上传请求如下：

```http
POST /uploadHandler.ashx?flag=file
Content-Type: multipart/form-data
```

| 表单字段 | 说明 |
|---|---|
| `qqfile` | 上传的官文 PDF 文件二进制流 |
| `BIZTYPE` | 固定 `"Patent"` |
| `MAINID` | 案件主键 `$CD.dataId` |

弹窗确认按钮 `$CD.btnOkClick` 校验 `uploader._netUploadedOrQueued > 0`（若运行工作流则同时校验 `#editComments` 非空）。保存接口为 `POST /Common/SaveData`（或 `SaveData2`），表单参数 `json=<JSON 字符串>`。

---

## 5. 业务 RPC 接口一览（`POST /Common/invoke`，2026-12-09 CDP 实测）

请求格式：`POST /Common/invoke`，表单参数 `funcCode`、`parms`（JSON 数组字符串），`credentials: 'include'`。

| `funcCode` | 用途 | 关键入参 |
|---|---|---|
| `1409:000018IKTOMGI0000A02` | 读取最新代理机构/经办人/代理人 | `[caseId, "NEWESTOFFICECODE,NEWESTTRANSACTOR,COMPOSETYPE,ATTORNEY,ATTORNEYLINK"]` |
| `010515:000005LUUO5NH0000A00` | 生成新主键（`$.getOneId`） | `[]` |
| `010515:000005OMRX5WV0000A00` | 加载表单实体元数据 | `[formId, dataId, defaultInterface, flag]` |
| `1409:000005PZ6CZG50000A00` | 检查普通通知书是否触发采集字段 | `["", appType, countryCode, fileTypeId]` |
| `1409:000005PZG55D30000A01` | 读取触发采集字段的案件实体 | `[caseId, triggerList]` |
| `1409:00001G74242DK0000A00` | 查询上传后需启动的后续流程 ID | `[triggerList]` |
| `1409:000005J8ZUHRY0000A27` | 启动后续流程 | `[runWorkflowId, caseId, null, "", null, null]` |
| `010501:000005K17DGJR0000A00` | 读取 `0603` 待办流程办理元数据 | `[JSON.stringify({ wfOInsId, mode: 3 })]` |
| `010501:000005OWWN1ID0000A00` | 提交 `0603` 流程审批 | `[dataJson, wfOInsId, cmdDataJson, null]` |

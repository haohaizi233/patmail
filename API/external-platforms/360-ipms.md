# 360 知识产权管理系统（IPMS）：页面路由、答复与附件上传

服务地址：`https://11.139.66.114:8080/`  
运行环境：已获授权并登录 360 IPMS 的浏览器会话
技术栈：LinkNet ASP.NET MVC + jQuery + jqGrid + FineUploader (`qqfile`) + zTree  
核对方式：2026-12-08 原生 CDP WebSocket (`127.0.0.1:9223`) 只读探测页面源码与接口契约。

---

## 1. 会话与证据来源

工作台通过既有 IPMS 会话调用接口。「检测 360 会话」向 `/common/getdataList` 读取一条国内专利记录的列表摘要。下文保留历史页面路由，另以当前执行器与离线模拟测试补齐运行期调用。[会话检查](../../patmail-extension/src/api/qihu360-ipms-client.ts) · [执行器](../../patmail-extension/src/api/qihu360-ipms-executor.ts) · [离线测试](../../patmail-extension/tests/unit/api/qihu360-ipms-executor.test.ts)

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

> 说明：`010501:000005K17DGJR0000A00` 与 `010501:000005OWWN1ID0000A00` 同样用于 360 立案「代理机构确认撰写委托」节点写回 `PMPATENTMAIN.OFFICEMNGNO`，完整契约见 [58-360立案.md](../58-360立案.md)。

## 6. 扩展执行器补充契约

以下条目来自当前代码。接口成功响应的完整字段和服务端重复处理语义尚无现场证据。

| 入口或 `funcCode` | 当前入参与回执用途 |
| --- | --- |
| `POST /common/getdataList` 的 `TSACTIONLIMIT` | `filters` 为 JSON 数组。答复阶段按流向、申请类型、有效状态和 `WORKCLASS` 查期限及处理事项配置 |
| `POST /common/getdataList` 的 `TSACTION` | 读取 `TSACTION.Data`，用于通知书及附件类型匹配。普通官文查询包含 `NORMALFILE` 条件 |
| `POST /common/getdataList` 的 `WFOINS` | 受理阶段以 `FINSID.NAME` 查询第一页，读取 `Data` 中的待办 ID、文号、节点名和 `EDATE` |
| `010515:000005PL6C70I0000A00` | 答复附件绑定回读，`parms=["", caseId, actionId, workClassId, null, "notRefrence", 0]`。附件必须唯一匹配 `FILENAME`、`ACTIONNAME` 类型 ID，且具有附件 `ID` 和正数 `FILESIZE`。 |
| `1409:000005PL6C70I0000A00` | IPMS 案件详情「附件列表」的只读接口。`parms=["Patent",caseId,"","",false,"",0]`。2026-12-11 原生 CDP 核验了 `Count`、`Total` 和 `Data`。恢复时要求列表完整，且同名附件唯一，`ACTIONNAME` 匹配通知书类型 ID，并有附件 `ID` 和正数 `FILESIZE` |
| `POST /common/getdataList` 的 `PDACTION` 和 `WFOINS`（`QueryType=1`） | 按 WAL 保存的 `ID` 精确查询。答复核验 `PATENTID`、`WORKCLASS` 和发文日。受理核验结束时间 `EDATE`、流程实例 `FINSID`、节点 `TASKID`，并要求原站出站命令 `OCMD` 与提交命令一致，再回读案件字段和附件。原生 CDP 验证了查询和 `WFOINS` 字段，提交与恢复路径由离线测试覆盖。 |
| `1409:000005OMRX5WV0000A00` | 案件详情表单读回 `parms=["000018EN4HW2S0000A0C",caseId,null,null]`。从 `data.Data` 读取同一案件的受理字段。 |
| `010515:000005PZ6CZG50000A00` | 答复条目的触发判断，`[actionId, appType, countryCode, fileNamesList]`。收到对象时当前执行器设置 `ISALREADYTRIGGER=1` |
| `010501:000005OMRX5WV0000A00` | 受理表单读取，`[formId, dataId, defaultInterface 或 null, null]`。从 `data.Data[0]` 取得目标实体 |
| `POST /Common/SaveData` | 表单字段 `json` 是 `{TableName, Data}` 的 JSON 字符串。答复保存 `PDACTION`，普通官文按触发配置保存 `PMPATENTMAIN`。执行器要求明确成功回执或返回本次保存实体 ID |
| `1409:00001AQRY3FFI0000A00` | 普通官文分支在已有经办人时尝试通知，`[mailMsg, mailAdd, transactor, caseId]`。通知错误仅出现在步骤记录中，官文上传结果单独记录 |

受理流程只接受一条未结束的「代理机构上传受理通知书」待办。待办名称须以完整客户文号匹配相同案号边界，流程元数据须返回当前节点、实例以及唯一提交命令。缺少匹配、命中多条或节点变化时停止。

批量转文由后台 `WorkflowWal` 先记录意图，作用域包括 IPMS 站点、EASY 操作人和稳定文件标识。仅确认无副作用的查询可重试。上传、保存、审批、启动流程和通知各发送一次。受理审批以布尔 `true`、明确且无错误冲突的成功标志或文本「流程已提交」为成功回执。网络断开、回执为空、显式失败或返回未知结构时保留待核验状态。[360 转文](../54-360转文自动化.md)

普通官文恢复用 `1409:000005PZG55D30000A01` 回读当前案件的触发字段，再对照完整附件列表。字段已保存时可从上传续跑。上传结果不明时，只在读到相符附件后继续。旧版无步骤记录需超过两分钟且无需后续流程，才能根据字段和附件回读补做缺失步骤。采集字段冲突、附件重名及无法确认的后续流程保持待核验。

普通官文和受理的附件上传后均回读案件附件列表。驳回、审查意见和受理将原站标识与写入阶段放入 WAL。回执丢失时，附件核验通过才续办尚未发送的步骤。保存或审批已经发送的记录以原站正向证据结案。缺少原站标识的旧记录保留待核验。

执行器在后台只读请求连接失败或超时后，可用同一浏览器中 IPMS 标签页的隔离环境发送同源请求。标签页须仍在 IPMS 原站。回读成功后，本次执行采用该通道。每次写入只选择一个通道，网络异常由 WAL 处理。错误回执标出请求路径和 RPC 编号，便于区分查案、上传和流程阶段。

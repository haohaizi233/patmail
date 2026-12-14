# 美的 IPMS：OA 反馈接口契约

本文按扩展当前实现记录美的 IPMS「国内答复待递交」流程的接口调用与可确认的数据形状。依据 `patmail-extension/src/api/midea-ipms-executor.ts`、`src/shared/midea-oa-channel.ts`、`src/background/midea-oa-page-world.ts`、对应单元测试及工作流说明整理。没有使用现场请求、HAR、账户数据或运行日志。接口字段仅描述代码实际读取或发送的内容，服务器未由代码验证的行为标为未知。

## 范围与会话

- 服务源站为 `https://ipms.midea.com`。请求使用浏览器 `fetch`、`credentials: 'include'` 和当前已登录会话，不在请求体内放置账号、密码或令牌。
- `POST /common/InitUserData` 读取当前会话摘要，请求没有业务表单字段。代码要求 HTTP 成功、未重定向且 JSON 中有 `CurrentUser`。工作台显示名从 `NAME`、`USERNAME`、`FULLNAME`、`USERCODE` 顺序取得，正式写入需要可确认的 `USERCODE`。
- 只读请求为 `POST /common/getdataList`，另有三个 `POST /Common/invoke` 调用，其中前两个读取流程元数据和表单，最后一个提交审批。附件写入使用 `POST /uploadHandler.ashx?flag=file`。
- 表单请求采用 `application/x-www-form-urlencoded; charset=UTF-8`，并设置 `X-Requested-With: XMLHttpRequest`。上传使用浏览器 `FormData`。
- 通用 JSON 请求超时为 25 秒，最多对网络/瞬态错误重试两次，间隔 600ms、1500ms。附件上传与审批调用明确关闭重试，避免结果不明时重复写入。HTTP 非 2xx 视为错误；响应不是 JSON 时按会话未登录或过期处理。顶层 `Error === true` 视为接口错误。

## 待办查询与选择

`POST /common/getdataList` 的表单字段为 `filters`，值是 JSON 数组。当前查询只包含一个过滤对象：

```json
[
  {
    "TableName": "WFOINS",
    "PageIndex": 1,
    "PageSize": 50,
    "QueryType": "2",
    "ServerId": "<国内答复流程服务标识>",
    "Parms": "[\"\",\"\"]",
    "Mode": 1,
    "TableFilter": {
      "And": true,
      "Not": false,
      "OperateMode": "3",
      "ChildFilters": [
        { "And": true, "Not": false, "FilterName": "FINSID.NAME", "FilterValue": "<客户文号>", "OperateMode": "0", "ChildFilters": null }
      ]
    }
  }
]
```

代码读取 `response.WFOINS.Data`。候选记录采用 `ID`、`TASKID`、`TASKIDNAME`、`FINSID`、`FINSIDNAME`、`WORKID`、`EDATE` 字段。客户文号须与 `FINSIDNAME` 完全匹配，或后接下划线、空格、中文或英文左括号。候选须同时满足国内答复 `WORKID`、节点名「代理机构递交」（可带 `(Filed by agency)`）和 `EDATE` 为空，且只能匹配一条。

从第一页开始，每页 50 条，最多 20 页。响应声明总数时，累计条数等于总数才结束。无总数时，读到不足 50 条的一页才结束。重复任务 ID、总数变化、条数与总数冲突或超过页数上限时停止该案。

返回给执行器的任务上下文是 `{ id: ID, name: TASKIDNAME, workflowInstanceId: FINSID, taskId: TASKID }`。从 IPMS 提取的轮次上下文也保存这三个稳定标识，前端完成标记和回执按案件文号与这组标识组合键保存；旧版仅按案件文号保存的标记不会自动完成新轮次。提交载荷携带所选轮次的预期标识，后台在建立 WAL 前核对，执行器还会在重新定位待办后再次核对，避免轮次变化时选中另一条任务。

## 010501 流程与表单读取

`POST /Common/invoke` 的表单字段为 `funcCode` 和 `parms`，其中 `parms` 是 JSON 数组的字符串。

| 用途 | `funcCode` | `parms` | 代码读取的响应字段 |
| --- | --- | --- | --- |
| 读取工作流元数据 | `010501:000005K17DGJR0000A00` | `[JSON.stringify({ wfOInsId: <WFOINS.ID>, mode: 3 })]` | `formId`、`dataId`、`wfFInsId`、`currentTaskId`、`defaultInterface`、`currentTask.NAME` 或 `currentTaskName`、`currentCmds[]` 的 `ID`/`CMDTYPE`/`CMDDIS` |
| 读取表单实体 | `010501:000005OMRX5WV0000A00` | `[formId, dataId, defaultInterface 或 null, null]` | `data.TableName`、`data.Data[0].ID`、`PATENTID`、`WORKCLASSNAME` |
| 提交审批 | `010501:000005OWWN1ID0000A00` | `[dataJson, wfOInsId, cmdData, null]` | 见下方审批回执 |

执行器要求 `formId`、`dataId`、命令 ID、表单实体 `ID` 与 `PATENTID` 存在。`currentTaskId` 和 `wfFInsId` 须分别与待办的 `TASKID`、`FINSID` 一致，节点须仍为「代理机构递交」。命令以 `CMDTYPE=2` 和 `CMDDIS=提交` 识别，两字段只提供其一时允许单字段确认。字段冲突或存在多个提交命令时停止。

表单保存实体时使用响应的 `TableName`，缺失则默认为 `PDACTION`。在原实体上设置 `State: 2`、`ACTIONDATE: <官方发文日>`、`InputModule: "WkflowTrigger"`、`ModifyMemo: "流程<当前任务名>"`。其余字段沿用读取到的实体。代码和测试仅证实这些字段组装方式，不定义服务端字段语义。

## 附件上传

`POST /uploadHandler.ashx?flag=file` 使用 `FormData`，附带业务字段：

| 字段 | 当前值/来源 |
| --- | --- |
| `BIZTYPE` | `PATENT` |
| `MAINID` | 表单实体 `PATENTID` |
| `ACTIONID` | 表单实体 `ID` |
| `GROUPNAME` | 表单实体 `WORKCLASSNAME` |
| `MEMO` | 当前任务名 |
| `FINSID` | 已与待办 `FINSID` 核对的流程元数据 `wfFInsId` |
| `TASKID` | 已与待办 `TASKID` 核对的当前任务 ID |
| `WFOINSID` | 待办 `ID` |
| `LOGICKEY` | 客户文号 |
| `fType` | 由附件类型映射到的 IPMS 文件类型 ID |
| `qquuid` | 每个文件新生成的 UUID（环境不支持时使用本地时间与随机后缀） |
| `qqfilename` | 文件名 |
| `qqtotalfilesize` | Blob 字节数 |
| `qqfile` | 从 base64 构造的 Blob，使用原文件名提交 |

支持的文件类型映射为「官方回执（Official Receipt）」→ `00001KU0KUNP70000A00`，「意见陈述书（OA Response/Argument）」→ `0000188HJ0MSX0000A0G`。UI、后台消息校验和执行器都要求至少一个非空、结构有效的附件；拒绝发生在 WAL 保留与任何 IPMS 写请求之前。实现仅确认上传响应顶层 `error` truthy 或 `success === false` 时失败，其他响应视为上传成功；服务器完整响应结构和附件最终落库/关联规则未知。

## 审批请求与回执

审批的第一个参数是 JSON 字符串 `{ "TableName": <表名>, "Data": [<更新实体>] }`。第三个参数是 JSON 字符串：

```json
{
  "ApprovalState": 2,
  "ApprovalComments": "",
  "CmdId": "<所选命令 ID>",
  "InputTime": "",
  "nextdeadline": ""
}
```

明确成功响应为布尔 `true`、对象 `success: true` 或字符串 `流程已提交`。其他非错误响应（例如下一节点名称）会触发一次只读回查：重新查询同一案件，只有原待办 `ID` 仍匹配且 `EDATE` 非空才确认为结束；否则回执为失败/待核验。对象 `error` truthy 或 `success === false` 判失败，错误文本优先取 `message`。审批请求不自动重试。

对外结果使用 `MideaSubmitCaseReply`：`ok` 布尔值及 `receipt`。回执含案件文号、状态（实现写出 `submitted` 或 `failed`）、可选申请号、步骤数组、完成时间和可选错误。类型还声明 `already_submitted`，但执行器本身不生成该状态；后台可在 WAL 已完成时返回拦截结果。

## 写入保护、重放与恢复

- 工作流稳定标识为 `midea-oa-feedback`。后台再次确认 IPMS 登录人和写开关，将 WAL 范围设为工作流版本、IPMS 源站、登录人代码和待办 ID。
- 写开关与登录人会在每个附件上传和审批之前复核。首次写入前先将 WAL 检查点设为 `writeStarted: true`。WAL 只允许 `writeStarted: false` 的待核验项自动恢复。
- 写请求失败、响应丢失或后台中断后，不会自动重放附件上传或审批；需回到 IPMS 核对附件与流程状态。只有明确审批成功，或只读查询确认同一待办已结束，才返回 `submitted`。
- 查询可重试瞬态错误；上传和审批每次仅发送一次。用户停止执行也不会撤销已发出的请求。

## 已知限制与待确认项

- 现有证据来自实现与模拟响应。服务端分页字段约束、`OperateMode` 的精确定义、附件重复判定、成功字符串的稳定性和完整错误码仍待确认。

## 代码依据

- `patmail-extension/src/api/midea-ipms-executor.ts`：接口封装、候选选择、流程读取、表单装配、上传和审批回执。
- `patmail-extension/src/shared/midea-oa-channel.ts`：调用方载荷、附件和结果类型。
- `patmail-extension/src/background/midea-oa-page-world.ts`：登录人/写开关复核与 WAL 范围、检查点、恢复规则。
- `patmail-extension/tests/unit/api/midea-ipms-executor.test.ts`：模拟接口响应形状、附件字段、表单变更、成功/失败及回查分支。
- `patmail-extension/docs/workflows/美的OA复审补正反馈.md`：用户侧复核和恢复步骤。

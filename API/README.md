# 专利案件管理系统接口文档

这些接口记录以原站抓包、页面和实际接入代码为依据，各专题注明其来源。插件使用说明见仓库根目录 [README](../README.md)。使用范围见 [LICENSE](../LICENSE)。

服务地址：`http://183.36.43.66:88`  
技术栈：ASP.NET WebForms，Ajax `.ashx` Handler  
统一入口：`POST /AjaxServers/*.ashx`  
Content-Type：`application/x-www-form-urlencoded; charset=UTF-8`

业务动作由参数 `Call` 分发。公共约定见 [00-通用约定.md](00-通用约定.md)。

外部客户平台另行记录，不使用本页的 EASY 鉴权和 `Call` 协议，也不计入下述接口数量：

- [季华实验室代理机构管理平台：附件上传与台账更新](external-platforms/jihualab.md)
- [季华平台附件分类与关联字段](external-platforms/jihualab-attachments.md)
- [WIPO eHague：HTTP、JSF、上传与扩展 RPC 契约](external-platforms/hague.md)
- [海牙技术算法：材料解析、并发隔离、检查点与有界容灾](../patmail-extension/docs/mechanisms/海牙接口链与容灾算法.md)
- [360 知识产权管理系统（IPMS）：页面路由、答复与附件上传](external-platforms/360-ipms.md)
- [美的 IPMS：OA 待办、附件上传、审批与回执](external-platforms/midea-ipms.md)
- [腾讯企业邮：吉利委案列表与正文读取](external-platforms/exmail-geely.md)
- [TCL IPMS：官文预签名直传与归档状态回查](external-platforms/tcl-ipms.md)
- [中国人民银行：人民币汇率中间价抓取](external-platforms/pbc-rates.md)
- [本机流式下载桥接服务（patmail-stream-v1）](external-platforms/local-stream-download-bridge.md)

扩展与客户端协议见[桌面 Native Messaging 桥接](../patmail-desktop-manager/docs/bridge.md)。

按「入口 + Call」去重后，本索引共 **596** 个接口。同名但入口不同的分开计算，例如三个 `GetCaseInfo`。`GetPublishConfig` 有三个入口：`Common.ashx`、`BaseInfo.ashx` 与 `Bill.ashx`。

表里的数字指向对应专题。14–43 已于 2026-12-21 完成 EASY 原站原生 CDP 只读实测与前端 `.aspx`/`.js` 源码交叉核验（保留原 HAR 抓包结构并脱敏）；44–50 按 Handler 和 Call 提供请求、参数及回执，工作流时序仍可在各专题中查阅。

索引按扩展代码中的静态路由、仓库已保存的 HAR 请求和历史 EASY 页面脚本交叉核对。只有页面调用证据的接口记录观察到的字段和来源。扩展的通用工具 `call_easy` 另按经确认的只读 Handler 与 Call 组合授权。[历史页面接口](55-历史页面接口.md) · [通用只读调用约定](../patmail-extension/src/api/README.md)

## 文档

| 文档 | 内容 |
|---|---|
| [00-通用约定.md](00-通用约定.md) | 鉴权、公共请求头、公共响应、调用规则 |
| [01-案件信息.md](01-案件信息.md) | 案件详情、销售、流程人员、费用。页面读法 |
| [02-公共数据.md](02-公共数据.md) | 基础枚举、流向、文件类型、部门人员树、分部、标签 |
| [03-历史查询条件.md](03-历史查询条件.md) | 查询条件的列表、保存、删除 |
| [04-文件查询.md](04-文件查询.md) | GetSearchFiles 的请求和响应 |
| [05-文件查询字段映射.md](05-文件查询字段映射.md) | FileSearch DOM / QueryXml 与 GetSearchFiles 的对照 |
| [06-文件操作.md](06-文件操作.md) | 文件名、下载模板、收文、删除、上传、下载 |
| [07-发文与邮件.md](07-发文与邮件.md) | 客户发文、保存邮件、关联文件 |
| [08-流程审批.md](08-流程审批.md) | 发文邮件的缓急、流程信息、提交、结束 |
| [09-期限监控.md](09-期限监控.md) | 期限列表、创建发文、邮件页读取 |
| [10-邮件签名.md](10-邮件签名.md) | 个人签名、发文页签名下拉、邮箱预留段 |
| [11-客户要求.md](11-客户要求.md) | 客户列表、客户资料、客户级要求。不发文 |
| [12-案件流程图.md](12-案件流程图.md) | 子流程当前节点、已办节点、处理事项表 |
| [13-案件查询.md](13-案件查询.md) | ICSearchList。结束的事项仍能对上案子 |
| [14-案件信息-基础与详情.md](14-案件信息-基础与详情.md) | CaseInfo.ashx 基础数据、案件详情、收藏。22 个 Call |
| [15-案件信息-费用流程与文件.md](15-案件信息-费用流程与文件.md) | CaseInfo.ashx 费用、流程列表、文件查询。22 个 Call |
| [16-案件查询与基础枚举.md](16-案件查询与基础枚举.md) | 案件查询、IPGetBasicData、历史查询列表。17 个 Call |
| [17-公共-流程配置与树.md](17-公共-流程配置与树.md) | Common.ashx 待办、发布配置、机构树。22 个 Call |
| [18-公共-字典与列表列.md](18-公共-字典与列表列.md) | Common.ashx 字典和 LoadListColumn。12 个 Call |
| [19-客户-资料与合同.md](19-客户-资料与合同.md) | Customer.ashx 资料、申请人、合同，另加小写 customer.ashx。23 个 Call |
| [20-客户-跟进.md](20-客户-跟进.md) | Customer.ashx 发明人、跟进、催邮。10 个 Call |
| [21-专利动作.md](21-专利动作.md) | PatentAction.ashx。20 个 Call |
| [22-基础信息.md](22-基础信息.md) | BaseInfo.ashx 分部、文件名模板、发布配置。8 个 Call |
| [23-递交.md](23-递交.md) | 专利、商标、CPC 账号、美国递交。13 个 Call |
| [24-数据更新.md](24-数据更新.md) | UDAction.ashx。4 个 Call |
| [25-官文.md](25-官文.md) | Notice.ashx、TNotice.ashx。8 个 Call |
| [26-核稿.md](26-核稿.md) | Eflow.ashx、核稿页，以及一条 404。9 个 Call |
| [27-期限监控列表.md](27-期限监控列表.md) | Report.ashx。页面含义仍看 09。6 个 Call |
| [28-账单与发票.md](28-账单与发票.md) | Bill.ashx、CFInvoice.ashx。4 个 Call |
| [29-合同CRM.md](29-合同CRM.md) | CRMAction.ashx。5 个 Call |
| [30-外联配置.md](30-外联配置.md) | WadeButtAction.ashx。5 个 Call |
| [31-基础信息补充.md](31-基础信息补充.md) | BaseInfo.ashx 新增的基础数据、项目菜单、用户详情。4 个 Call |
| [32-批处理.md](32-批处理.md) | Batch.ashx。5 个 Call |
| [33-账单请款.md](33-账单请款.md) | Bill.ashx 请款、账单草稿和账单文件。10 个 Call |
| [34-账单官费到款.md](34-账单官费到款.md) | Bill.ashx 官费、到款、请款客户。10 个 Call |
| [35-案件客户与专利费用.md](35-案件客户与专利费用.md) | GetKyxAencyList、密级、本所代理、自动费用类型。5 个 Call |
| [36-公共补充.md](36-公共补充.md) | Common.ashx 新增的流程、代理树、费用阶段。7 个 Call |
| [37-登录邮箱与官文通知.md](37-登录邮箱与官文通知.md) | 邮箱设置、代理签名、官文通知，以及编辑器 config。5 个 Call |
| [38-发文列表.md](38-发文列表.md) | Mail.ashx 发文列表、草稿、待办、收件。7 个 Call |
| [39-外部邮件.md](39-外部邮件.md) | MailAction.ashx。3 个 Call |
| [40-报表.md](40-报表.md) | Report.ashx 自定义报表、点数、项目费用。12 个 Call |
| [41-发文页读取.md](41-发文页读取.md) | 发文页 Filing.aspx 打开时的读取。24 个 Call |
| [42-案件页读取.md](42-案件页读取.md) | 案件页 CaseManage.aspx 的权限、读取和留痕。9 个 Call |
| [43-首页与待办.md](43-首页与待办.md) | 首页与流程待办页 ProcessNew.aspx。6 个 Call |
| [44-费用查询.md](44-费用查询.md) | 费用查询 FeeSearch / FeeSearchTotalAmount、初始化与二级弹窗字典、历史查询条件（FeeSearch）与生产站基线 |
| [45-清单导出与模板.md](45-清单导出与模板.md) | 高级导出模板、费用导出、专利与来文导出及取件协议 |
| [46-会话与辅助接口.md](46-会话与辅助接口.md) | 运行期已接入的会话探测、费用辅助树、提案流程、递交版本探测、代理所检索与 FileHandler 取件契约 |
| [47-来文管理.md](47-来文管理.md) | 来文管理 NoticeInfo.aspx 全量 8 个页签查询、字典热加载、CPC 扫码鉴权与轮询、业务写操作、四大导出与压缩包上传 |
| [48-费用减缓递交.md](48-费用减缓递交.md) | 按我方文号检索、读取费减事项及初核人、CPC 建单、XML 转档、提交初核 |
| [49-PCT官文下载与导入.md](49-PCT官文下载与导入.md) | 双系统二次下载清单导出、来文查询、删档、分析轮询和两轮导入 |
| [50-专利查询与导出.md](50-专利查询与导出.md) | 专利查询、语种字典、管控程序、导出模板与全量 Excel |
| [51-货不对板筛查.md](51-货不对板筛查.md) | 大小客户文件查询字典解析、GetSearchFiles 筛查契约与原站导出对照 |
| [52-吉利新建提案.md](52-吉利新建提案.md) | 吉利委托邮件解析、提案管理与开卷/上传接口契约、绝限与代理人推导规则 |
| [53-招商官文转文.md](53-招商官文转文.md) | 招商银行未处理 CPC 官文检索、6 类批量标 FN 规则、8 分支 MailType 映射与收件人正文规则 |
| [54-360转文自动化.md](54-360转文自动化.md) | 360 未处理 CPC 官文检索、4 分支转文路由规则与 360 IPMS 接口联动契约 |
| [55-历史页面接口.md](55-历史页面接口.md) | 历史 EASY 页面脚本中的请求参数与响应读取证据 |
| [56-引用法条备注.md](56-引用法条备注.md) | 处理事项引用法条、版本核验、备注保存和回读 |
| [57-大客户月度报表与统计接口.md](57-大客户月度报表与统计接口.md) | 大客户月度报表双库取数、统计图表、业务查询与官文口径映射 |
| [58-360立案.md](58-360立案.md) | 360 OA 新申请委托读取、附件下载、EASY 提案/子案创建及立案后处理人比对与确认委托契约 |
| [59-PCT提醒联系人兜底与案件补录.md](59-PCT提醒联系人兜底与案件补录.md) | PCT 提醒创建邮件阶段的客户联系人兜底分页查询与案件 `AddContact` 补录契约 |

14–30 是第一段抓包的 210 个 Call。31–40 是第二段抓包里索引原先没有的 68 个，其中 67 个是业务 Call，1 个是编辑器 `controller.ashx?action=config`。01–13 是页面专题，和抓包文档有重叠，不另加个数。41–43 是第三段抓包里索引原先没有的 39 个。44–50 涵盖费用查询、高级导出、运行期补充、来文管理、费减、PCT 官文和专利查询。48–49 的流程步骤与原站接口均可从下表定位。专利查询权限页面、下载清单页面及扩展消息在专题内记录，入口表继续按业务 Handler 与 Call 去重。

## 抓包里需要单独看的几条

第一段 `183.36.43.66.har`（13:17–13:35 UTC）593 条 `POST`，592 条 HTTP 200，1 条 HTTP 404。第二段同名文件（14:37–14:55 UTC）320 条请求，317 条 `POST`、3 条编辑器 `GET`，全部 HTTP 200。两段里已经写过的 Call 没有重复建条目。

- 收藏页是 `CaseInfo.ashx` 的 `GetMyFavoriteCase`，参数名是小写 `call`。
- `Common.ashx` 的 `GetProcessByType_CO` 在 `pageSize=10` 时单条响应约 21MB。
- `customer.ashx`（小写）只有 `GetBrachDept`，响应键是 `BrachDeptinfo`。
- 批量核稿被拼到 `/Forms/Patent/undefined/api/DataPush/BatchEflowList`，HTTP 404。
- 不少接口 `ClientInfo.Result=false` 且 `Status=true`，数组里仍有数据。各文档按样本原样记录。

第三段 `183.36.43.66.har`（06:55–06:57 UTC）628 条请求，219 条 POST，另有 FAQ 跨域 JSONP 3 条全部 HTTP 502。这一段里已经写过的 Call 没有重复建条目。

- 发文页的 `Genetic_Registered` 被拼到 `/AjaxServers/undefined`，HTTP 404。和第二段的 BatchEflowList 一样是前端拼错路径。
- `GetFilingTypeInfo` 的业务键名随 `type_code` 变，`type_code=100108` 时键名是空字符串。
- `GetIPProcessListCount` 的 `where` 是 base64，解码后是 `new_todo`、`center_todo` 这类范围名。
- `GetUnReadPageMessCount` 的 `MessCount`、`RemindCount` 是 DataRow 的序列化形态，不是普通对象。
- `GetResearchGroupInfo` 由页面提交字符串 `undefined` 当 `group_id`，响应 `ResearchGroupInfo` 为 null。

## 入口一览

| 入口 | 接口数 |
|---|---:|
| [CaseInfo.ashx](#caseinfoashx) | 100 |
| [Common.ashx](#commonashx) | 113 |
| [Customer.ashx](#customerashx) | 54 |
| [Mail.ashx](#mailashx) | 28 |
| [Bill.ashx](#billashx) | 23 |
| [PatentAction.ashx](#patentactionashx) | 60 |
| [Report.ashx](#reportashx) | 29 |
| [BaseInfo.ashx](#baseinfoashx) | 28 |
| [Notice.ashx](#noticeashx) | 34 |
| [Login.ashx](#loginashx) | 11 |
| [Eflow.ashx](#eflowashx) | 6 |
| [FilingAction.ashx](#filingactionashx) | 30 |
| [Batch.ashx](#batchashx) | 5 |
| [CRMAction.ashx](#crmactionashx) | 6 |
| [WadeButtAction.ashx](#wadebuttactionashx) | 6 |
| [UDAction.ashx](#udactionashx) | 4 |
| [FilingApiAction.ashx](#filingapiactionashx) | 27 |
| [FilingTradeAction.ashx](#filingtradeactionashx) | 3 |
| [MailAction.ashx](#mailactionashx) | 4 |
| [AgencyEpEflow.aspx](#agencyepeflowaspx) | 2 |
| [AjaxServers/undefined](#ajaxserversundefined) | 1 |
| [BatchEflowList](#batcheflowlist) | 1 |
| [CFInvoice.ashx](#cfinvoiceashx) | 4 |
| [controller.ashx](#controllerashx) | 1 |
| [customer.ashx](#customerashx-lower) | 1 |
| [FileHandlerNew.ashx](#filehandlernewashx) | 1 |
| [FilingUSAction.ashx](#filingusactionashx) | 1 |
| [Rule.ashx](#ruleashx) | 1 |
| [TNotice.ashx](#tnoticeashx) | 2 |
| [UploadFile.aspx](#uploadfileaspx) | 1 |
| [AgencyAction.ashx](#agencyactionashx) | 2 |
| [FileHandler.ashx](#filehandlerashx) | 1 |
| [UploadFile.ashx](#uploadfileashx) | 5 |
| [Forms/MultiUPload/UploadMethod.ashx](#formsmultiuploaduploadmethodashx) | 1 |
| 合计 | 596 |

## 全部接口

<a id="caseinfoashx"></a>

### CaseInfo.ashx

100 个。

| Call | 文档 |
|---|---|
| `AddAnnualAFee` | [55](55-历史页面接口.md#archived-caseinfoashx)。历史页面脚本 |
| `BatchAddProcNoces` | [55](55-历史页面接口.md#archived-caseinfoashx)。历史页面脚本 |
| `BatchUpdatePublishDate` | [55](55-历史页面接口.md#archived-caseinfoashx)。历史页面脚本 |
| `CheckFee` | [55](55-历史页面接口.md#archived-caseinfoashx)。历史页面脚本 |
| `GetContractInfo` | [55](55-历史页面接口.md#archived-caseinfoashx)。历史页面脚本 |
| `LoadWritingType` | [55](55-历史页面接口.md#archived-caseinfoashx)。历史页面脚本 |
| `AddReceiveFile` | [06](06-文件操作.md#上传)。上传完成后挂到收文 |
| `ApplyCaseSearchBaseData` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `BatchDelFile` | [06](06-文件操作.md#删除)。确认后删除，未调用 |
| `BusinessCaseSearch` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `CaseButtonConfig` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `CheckCaseAuthority` | [42](42-案件页读取.md#42-案件页读取.md) |
| `CheckCtrlProc` | [48](48-费用减缓递交.md#caseinfoashx-checkctrlproc)。递交前核对处理事项 |
| `DeptCaseInit` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetAencyList` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) · [10](10-邮件签名.md#getaencylist) |
| `GetAgentBusinessLevel` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetAgentContact` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetAllocateTsFinishedList` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetApplicantDemand` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetApplicantList` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetApplyTags` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) · [02](02-公共数据.md#getapplytags) |
| `GetApprovalByFileNo` | [06](06-文件操作.md#下载)。下载前的审批检查 |
| `GetBasicData` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetBoxSetUpInfo` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetBranchDept` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetCaseAgent` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetCaseBusFlow` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) · [12](12-案件流程图.md#getcasebusflow) |
| `GetCaseDemand` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetCaseInfo` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) · [01](01-案件信息.md#getcaseinfo) |
| `GetCaseInfoBase` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetCaseMailAndPackage` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetCasePriority` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md) |
| `GetCaseSales` | [01](01-案件信息.md#getcasesales) |
| `GetCaseSalesAssistant` | [42](42-案件页读取.md#42-案件页读取.md) |
| `GetCaseSendList` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetColorConfig` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetDefaultApplicantTree` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetDelCaseRoles` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetDelFileInfo` | [06](06-文件操作.md#删除)。删除前的提示，未调用 |
| `GetDictionary` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetEditCustomerFieldRoles` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetFeeListByCase` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) · [01](01-案件信息.md#getfeelistbycase) · [44](44-费用查询.md#caseinfoashx-getfeelistbycase) |
| `GetFileName` | [06](06-文件操作.md#getfilename) |
| `GetFileNameByConfig` | [06](06-文件操作.md#getfilename)。没有配置重命名时的替代 Call，这次没单独调用 |
| `GetFileReceiveInfo` | [06](06-文件操作.md#getfilereceiveinfo) |
| `GetFinishedList` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetFlowdirection` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) · [02](02-公共数据.md#getflowdirection) |
| `GetFlowNodeInfo` | [12](12-案件流程图.md#getflownodeinfo)。只描述已办节点的这一步 |
| `GetFlowUser` | [01](01-案件信息.md#getflowuser) |
| `GetFormPath` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetIPFile` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetIPProcessClaseCount` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetIPProcessList` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetIPProcessListCount` | [43](43-首页与待办.md#43-首页与待办.md) |
| `GetKyxAencyList` | [35](35-案件客户与专利费用.md#35-案件客户与专利费用.md) |
| `GetMyFavoriteCase` | [14](14-案件信息-基础与详情.md#14-案件信息-基础与详情.md)。参数名是小写 call，没有大写 Call |
| `GetMyTsFavoriteCase` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetOfficeInfoForCase` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetPatentFamily` | [42](42-案件页读取.md#42-案件页读取.md) |
| `GetProcInfo` | [48](48-费用减缓递交.md#caseinfoashx-getprocinfo)。已注册路由，业务请求及响应待核对 |
| `GetProcList` | [12](12-案件流程图.md#getproclist)。处理事项表，没有子流程节点 |
| `LoadNoticeInfo` | [56](56-引用法条备注.md)。按事项读取关联来文和引用法条 |
| `GetProcStage` | [42](42-案件页读取.md#42-案件页读取.md) |
| `GetRecentCase` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetRelateUser` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetRightClickMenuPermissionsSjhc` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetSalesAssistant` | [01](01-案件信息.md#getsalesassistant)。现有参数返回系统繁忙 |
| `GetSearchFiles` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) · [04](04-文件查询.md) · [05](05-文件查询字段映射.md) |
| `GetSecretLevel` | [35](35-案件客户与专利费用.md#35-案件客户与专利费用.md) |
| `GetSumFeeListByCase` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetTechRelate` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetTechService` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetTechServiceProcStatus` | [15](15-案件信息-费用流程与文件.md#15-案件信息-费用流程与文件.md) |
| `GetTradeGoods` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `GetTradeRelatedMessage` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `GetTsAllocateList` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `GetTsFinishedList` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `GetTsProcessList` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `GetUnFinishProc` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `GetVoiceFile` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `GetZLLanguage` | [50](50-专利查询与导出.md#caseinfoashx-getzllanguage)。专利语种字典 |
| `HasFavorite` | [42](42-案件页读取.md#42-案件页读取.md) |
| `ICCaseSearchToExcel` | [50](50-专利查询与导出.md#caseinfoashx-iccasesearchtoexcel)。按专利查询条件生成 Excel |
| `ICSearchList` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) · [13](13-案件查询.md#2-icsearchlist) · [50](50-专利查询与导出.md#caseinfoashx-icsearchlist) |
| `ICSearchList1` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `IPCaseSearch` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `IPCaseSearch2` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `IPCaseSearch3` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `IPGetBasicData` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) · [02](02-公共数据.md#ipgetbasicdata) |
| `IPGetBasicDataCustomer` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `LawCaseSearch` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `LawGetBasicData` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) |
| `LoadAgency` | [09](09-期限监控.md#1-打开列表)。期限页代理机构框 |
| `LoadTipCaseStatus` | [42](42-案件页读取.md#42-案件页读取.md) |
| `SaveFileReceiveInfo` | [06](06-文件操作.md#savefilereceiveinfo)。页面参数已核对，未调用 |
| `SearchQueryHisDelete` | [03](03-历史查询条件.md#searchqueryhisdelete) |
| `SearchQueryHisList` | [16](16-案件查询与基础枚举.md#16-案件查询与基础枚举.md) · [03](03-历史查询条件.md#searchqueryhislist) |
| `SearchQueryHisSave` | [03](03-历史查询条件.md#searchqueryhissave) |
| `GetIsNewCPC` | [46](46-会话与辅助接口.md#caseinfoashx-getisnewcpc)。递交流程打开表单前只读探测新旧 CPC 版本 |
| `VerificateFiling` | [48](48-费用减缓递交.md#caseinfoashx-verificatefiling)。新建递交单前预检 |

<a id="commonashx"></a>

### Common.ashx

113 个。

| Call | 文档 |
|---|---|
| `AddFlowRemark` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `AutoDescListInfo` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `AutoSelectHis` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `BatchCheckFilePTE` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `CheckFilePTE` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `DelMailInfoALL` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetChargeByBranch` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetCiphertextValue` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetCtrlProcByCaseId` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetFileTypeAndDesc` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetFlowHandover` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetInnerTreeUser` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetLastTimeInfo` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetLimitCaseInfo` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetPageAuthByParm` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetTabUser` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetTreeCaseType` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetTreeNode` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `GetUserByCharge` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `Limit_Print_Word_Template` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadBusinessClass` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadCaseDetail` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadCountryPPH` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadCtrlProc_Official` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadCurrency` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadFileType` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadFlowDirection` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadIndustry` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadMinMoney` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadNoticeType` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadOfficalNoticeType` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadProduct` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadRelevantPeople` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadReviewStage` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadRoleTree` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadTemplate` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadTradeSearchCase` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `LoadTreeFileUser` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `SaveListColumn` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `SaveUserFavCols` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `SendLimitMonitorEmail` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `template_list` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `ViewEMailOnLine` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `ViewOnLine` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `ViewOnLineNew` | [55](55-历史页面接口.md#archived-commonashx)。历史页面脚本 |
| `AutoMailListInfo` | [09](09-期限监控.md#邮件页其余读取)。另有此入口的历史请求 |
| `GetUserInfo` | [52](52-吉利新建提案.md#geely-easy-current-calls)。读取当前用户信息 |
| `LoadBusinessType` | [52](52-吉利新建提案.md#geely-easy-current-calls)。加载业务类型 |
| `AddCurUserReadLog` | [08](08-流程审批.md#commonashx-addcuruserreadlog)。历史样本中的发文阅读留痕，仅供查阅 |
| `AddUserReadLog` | [42](42-案件页读取.md#42-案件页读取.md) |
| `CheckCaseCustomerAuthority` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `FlowSubmit` | [08](08-流程审批.md#mailsubmit)。通用提交。这次发文没有调用 |
| `GetAccepttype` | [06](06-文件操作.md#上传)。允许的上传扩展名 |
| `GetAllProvinceCity` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetAllPublishConfig` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetApendNextNode` | [08](08-流程审批.md#getflowsubmit)。这次 Result 为 null |
| `GetCtrlProc` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetCustomField` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetFileType` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) · [02](02-公共数据.md#getfiletype) |
| `GetFlowHistory` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) · [08](08-流程审批.md#getflowhistory) |
| `GetFlowInfo` | [08](08-流程审批.md#getflowinfo)。发文邮件审批，不是案件页流程图 |
| `GetFlowLastStatus` | [08](08-流程审批.md#getflowsubmit) |
| `GetFlowSubmit` | [08](08-流程审批.md#getflowsubmit)。Result=false 时节点数组仍可能有数据 |
| `GetGUID` | [36](36-公共补充.md#36-公共补充.md) |
| `GetIPCountByParentMenuId` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetMailType` | [36](36-公共补充.md#36-公共补充.md) |
| `GetMailTypeNew` | [09](09-期限监控.md#4-进入邮件页) |
| `GetPicProcessCount` | [08](08-流程审批.md#getflowsubmit)。只用于显示待办数量 |
| `GetProcess` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetProcessByType` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetProcessByType_AC` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetProcessByType_AP` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetProcessByType_CO` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md)。pageSize=10 时单条响应约 21MB |
| `GetProcessByType_DR` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetProcessByType_EF` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetProcessByType_RE` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetProcessByTypeAC` | [36](36-公共补充.md#36-公共补充.md)。与 GetProcessByType_AC 不是同一个 Call |
| `GetProcessByTypeCO` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetProcessByTypeEF` | [43](43-首页与待办.md#43-首页与待办.md)。与 GetProcessByType_EF 不是同一个 Call |
| `GetProcessNew` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetPublishConfig` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md)。参数名是 cfg_type。与 BaseInfo.ashx、Bill.ashx 的同名 Call 不是一个接口 |
| `GetTreeAgent` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) · [02](02-公共数据.md#gettreeagent) |
| `GetTreeAgentCN` | [36](36-公共补充.md#36-公共补充.md) |
| `GetTreeAgentUser` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `GetTreeUser` | [02](02-公共数据.md#gettreeuser)。与 WadeButtAction.ashx 的同名 Call 不是一个接口 |
| `GetUnReadPageMessCount` | [43](43-首页与待办.md#43-首页与待办.md) |
| `GetUrgencyList` | [08](08-流程审批.md#geturgencylist) |
| `GetWayMode` | [36](36-公共补充.md#36-公共补充.md) |
| `GetWebConfigValue` | [17](17-公共-流程配置与树.md#17-公共-流程配置与树.md) |
| `LoadCountry` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `LoadCtrlProc` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `LoadCtrlProcByCaseType` | [36](36-公共补充.md#36-公共补充.md) |
| `LoadCustomerGroupTree` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `LoadDeptTree` | [02](02-公共数据.md#loaddepttree) |
| `LoadFeeStage` | [36](36-公共补充.md#36-公共补充.md) |
| `LoadFileTypeByCaseType` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) · [02](02-公共数据.md#loadfiletypebycasetype) |
| `LoadFileTypeByTypeID` | [47](47-来文管理.md#commonashx-loadfiletypebytypeid)。来文详情名称树 |
| `LoadListColumn` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `LoadMailType` | [09](09-期限监控.md#3-从列表创建发文) |
| `LoadOAProblem` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `LoadProcStatusNew` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `LoadSearchCase` | [47](47-来文管理.md#commonashx-loadsearchcase)。来文详情改绑案件时按我方文号关键词联想搜索 |
| `LoadSentenceResult` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `LoadTradeLaw` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `LoadTreeIndustryCls` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `LoadTreeSalesUser` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `LoadUserRank` | [18](18-公共-字典与列表列.md#18-公共-字典与列表列.md) |
| `GetProcessByTypeAP` | [46](46-会话与辅助接口.md#commonashx-getprocessbytypeap)。待办中心提案流程列表 |
| `GetQueryOutConfig` | [45](45-清单导出与模板.md#commonashx-getqueryoutconfig)。高级导出模板列表与栏位明细 |
| `LoadTechnical` | [46](46-会话与辅助接口.md#commonashx-loadtechnical)。费用高级查询技术领域树 |
| `ShowUserInfo` | [46](46-会话与辅助接口.md#commonashx-showuserinfo)。办理人悬停浮窗部门与联系方式 |
| `UpdateQueryOutConfig` | [45](45-清单导出与模板.md#commonashx-updatequeryoutconfig)。新建（`ud_type=add`）或删除（`ud_type=del`）导出模板 |
| `UpdateQueryOutConfigNew` | [45](45-清单导出与模板.md#commonashx-updatequeryoutconfignew)。更新已有导出模板（`ud_type=up`） |

<a id="customerashx"></a>

### Customer.ashx

54 个。

| Call | 文档 |
|---|---|
| `GetTeamworkRole` | [55](55-历史页面接口.md#archived-customerashx)。历史页面脚本 |
| `LoadLeadsList` | [55](55-历史页面接口.md#archived-customerashx)。历史页面脚本 |
| `LoadMarketingList` | [55](55-历史页面接口.md#archived-customerashx)。历史页面脚本 |
| `LoadNiche` | [55](55-历史页面接口.md#archived-customerashx)。历史页面脚本 |
| `ApplyBlackList` | [52](52-吉利新建提案.md#geely-easy-page-customer)。提案原页面接口 |
| `GetCustCredit` | [52](52-吉利新建提案.md#geely-easy-page-customer)。提案原页面接口 |
| `GetCustCreditById` | [52](52-吉利新建提案.md#geely-easy-page-customer)。提案原页面接口 |
| `GetCustomerById` | [52](52-吉利新建提案.md#geely-easy-page-customer)。提案原页面接口 |
| `SaveApplicantInfo` | [52](52-吉利新建提案.md)。新建客户申请人 |
| `SaveContactInfo` | [52](52-吉利新建提案.md#geely-easy-current-calls)。保存联系人 |
| `SaveInventorInfo` | [52](52-吉利新建提案.md#geely-easy-current-calls)。保存发明人 |
| `AllowShowCustomer` | [11](11-客户要求.md#allowshowcustomer)。响应正文未保存 |
| `CheckAbutmentCustomer` | [43](43-首页与待办.md#43-首页与待办.md) |
| `ContactInit` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `ContractDraftList` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `ContractFinished` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetAllFileList` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetApplicantList` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetApplicantType` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetApplyContractFinishedList` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetApplyContractList` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetConTotalRecieveAmount` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetContractCaseList` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetContractFlow` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetContractFlowProcessed` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetContractInvoiceList` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetCtrProcInitData` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetCtrProcListList` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetCusCaseTypelistAll` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetCusContractlistAll` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetCustomerBackInfo` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetCustomerBlackList` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetCustomerContact` | [11](11-客户要求.md#getcustomercontact)、[59](59-PCT提醒联系人兜底与案件补录.md#21-查询客户全部联系人前半部分)。与邮件页 Mail.ashx 的同名 Call 不是一个接口 |
| `GetCustomerDemand` | [11](11-客户要求.md#getcustomerdemand)。客户级要求，不发文。响应正文未保存 |
| `GetCustomerInfo` | [11](11-客户要求.md#getcustomerinfo)。响应正文未保存 |
| `GetCustomerInit` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetCustomerlist` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) · [11](11-客户要求.md#getcustomerlist) |
| `GetCustomerVisit` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md) |
| `GetDemandInfo` | [11](11-客户要求.md#getdemandinfo)。这次抓包没有这条请求 |
| `GetInventorInfo` | [52](52-吉利新建提案.md)。读取客户发明人全量栏位 |
| `GetInventorList` | [20](20-客户-跟进.md#20-客户-跟进.md) |
| `GetLocalAgency` | [35](35-案件客户与专利费用.md#35-案件客户与专利费用.md) |
| `GetOfficeClassification` | [35](35-案件客户与专利费用.md#35-案件客户与专利费用.md) |
| `GetPostrecordList` | [20](20-客户-跟进.md#20-客户-跟进.md) |
| `GetRelationship` | [20](20-客户-跟进.md#20-客户-跟进.md) |
| `GetRemidList` | [20](20-客户-跟进.md#20-客户-跟进.md) |
| `GetRequestList` | [20](20-客户-跟进.md#20-客户-跟进.md) |
| `GetResearchGroupInfo` | [42](42-案件页读取.md#42-案件页读取.md) |
| `GetTrControl` | [20](20-客户-跟进.md#20-客户-跟进.md) |
| `GetUrgemaillist` | [20](20-客户-跟进.md#20-客户-跟进.md) |
| `InitContractStatus` | [20](20-客户-跟进.md#20-客户-跟进.md) |
| `InitFollowStatus` | [20](20-客户-跟进.md#20-客户-跟进.md) |
| `LoadFollowList` | [20](20-客户-跟进.md#20-客户-跟进.md) |
| `SkipFAQ` | [41](41-发文页读取.md#41-发文页读取.md) |

<a id="mailashx"></a>

### Mail.ashx

28 个。

| Call | 文档 |
|---|---|
| `CusMailInitData` | [55](55-历史页面接口.md#archived-mailashx)。历史页面脚本 |
| `AutoMailListInfo` | [09](09-期限监控.md#邮件页其余读取)。邮件地址联想。元素字段名脚本没有点出 |
| `EndEmailFlowd` | [08](08-流程审批.md#endemailflowd)。参数已由 mail.js 核对，这次没有调用 |
| `GetCaseAgentContact` | [09](09-期限监控.md#联系人与规则) |
| `GetCaseContact` | [09](09-期限监控.md#联系人与规则)。与 PatentAction.ashx 的同名 Call 不是一个接口 |
| `GetCustomerContact` | [09](09-期限监控.md#联系人与规则)。与 Customer.ashx 的同名 Call 不是一个接口 |
| `GetCustomerflow` | [09](09-期限监控.md#邮件页其余读取) |
| `Getforeignpic` | [09](09-期限监控.md#邮件页其余读取) |
| `GetImapMailList` | [38](38-发文列表.md#38-发文列表.md) |
| `GetMailCase` | [09](09-期限监控.md#getmailcase-getmailfile) |
| `Getmaildo` | [38](38-发文列表.md#38-发文列表.md) |
| `Getmaildraft` | [38](38-发文列表.md#38-发文列表.md) |
| `GetMailFile` | [09](09-期限监控.md#getmailcase-getmailfile) |
| `GetMailFlowNode` | [38](38-发文列表.md#38-发文列表.md) |
| `GetMailInfo` | [09](09-期限监控.md#getmailinfo) |
| `Getmaillist` | [38](38-发文列表.md#38-发文列表.md) |
| `GetMailRule` | [09](09-期限监控.md#联系人与规则) |
| `GetPicsContact` | [09](09-期限监控.md#联系人与规则) |
| `GetReceiveMailBaseData` | [38](38-发文列表.md#38-发文列表.md) |
| `GetReceiveMailList` | [38](38-发文列表.md#38-发文列表.md) |
| `GetRecentContact` | [09](09-期限监控.md#联系人与规则)。第二段样本 RecentContact 共 10 条 |
| `GetSalesContact` | [09](09-期限监控.md#联系人与规则) |
| `GetSignature` | [10](10-邮件签名.md#getsignature)。发文页下拉。个人设置是 Login.ashx。第二段样本 Signature 为 null |
| `GetSJHCMailRule` | [09](09-期限监控.md#邮件页其余读取)。第二段样本 SJHCMailRule 共 12 条 |
| `MailinfoInit` | [09](09-期限监控.md#mailinfoinit)。第二段样本 mailsettinglist 共 29 条，fee_ids 为 null |
| `MailSubmit` | [08](08-流程审批.md#mailsubmit)。成功看 ClientInfo.Result=true |
| `SaveMailInfo` | [07](07-发文与邮件.md#savemailinfo)。成功只看 ClientInfo.Status |
| `SaveMailRalteCaseFile` | [07](07-发文与邮件.md#savemailraltecasefile)。空 file_ids 时 Status=true、Result=false，页面仍继续 |

<a id="billashx"></a>

### Bill.ashx

23 个。

| Call | 文档 |
|---|---|
| `FeeSearchInit` | [33](33-账单请款.md#33-账单请款.md) |
| `GetAccountList` | [33](33-账单请款.md#33-账单请款.md)。与 FilingApiAction.ashx 的同名 Call 不是一个接口 |
| `GetAllBillFileList` | [33](33-账单请款.md#33-账单请款.md) |
| `GetAllOfficeFileList` | [33](33-账单请款.md#33-账单请款.md) |
| `GetAllRequestFileList` | [33](33-账单请款.md#33-账单请款.md) |
| `GetBillInDetail` | [33](33-账单请款.md#33-账单请款.md) |
| `GetBillInDraft` | [33](33-账单请款.md#33-账单请款.md) |
| `GetBillOutDetail` | [33](33-账单请款.md#33-账单请款.md) |
| `GetBillOutDraft` | [33](33-账单请款.md#33-账单请款.md) |
| `GetBillSearchInit` | [33](33-账单请款.md#33-账单请款.md) |
| `GetCliamList` | [34](34-账单官费到款.md#34-账单官费到款.md) |
| `GetFeeListInitData` | [34](34-账单官费到款.md#34-账单官费到款.md) |
| `GetManageList` | [28](28-账单与发票.md#28-账单与发票.md) |
| `GetNodesByDept` | [34](34-账单官费到款.md#34-账单官费到款.md) |
| `GetOfficeDetail` | [34](34-账单官费到款.md#34-账单官费到款.md) |
| `GetOfficeInit` | [34](34-账单官费到款.md#34-账单官费到款.md) |
| `GetOfficeList` | [34](34-账单官费到款.md#34-账单官费到款.md) |
| `GetPaymentPlanList` | [28](28-账单与发票.md#28-账单与发票.md) |
| `GetPublishConfig` | [34](34-账单官费到款.md#34-账单官费到款.md)。与 Common.ashx、BaseInfo.ashx 的同名 Call 不是一个接口 |
| `GetRequestCustomerList` | [34](34-账单官费到款.md#34-账单官费到款.md) |
| `GetRequestDraft` | [34](34-账单官费到款.md#34-账单官费到款.md) |
| `GetRequsetBaseInfo` | [34](34-账单官费到款.md#34-账单官费到款.md) |
| `InitPaymentPlanBase` | [28](28-账单与发票.md#28-账单与发票.md) |

<a id="patentactionashx"></a>

### PatentAction.ashx

60 个。

| Call | 文档 |
|---|---|
| `ApplySubmit` | [52](52-吉利新建提案.md#geely-proposal-apply-submit) · [58](58-360立案.md)。提案提审写入 |
| `GetApplyCaseApplicant` | [58](58-360立案.md)。读取提案子案已绑定申请人（含费减备案信息） |
| `GetApplyInfo` | [58](58-360立案.md)。按 apply_id 回查提案主表 |
| `GetCaseList` | [52](52-吉利新建提案.md) · [58](58-360立案.md)。查询提案下子案列表 |
| `GetCustomerInventors` | [52](52-吉利新建提案.md)。读取客户发明人池 |
| `InsertInventor` | [52](52-吉利新建提案.md)。提案页新建并绑定单条发明人 |
| `InsertInventorNew` | [52](52-吉利新建提案.md)。正式案件批量新建并绑定发明人 |
| `SaveAgent` | [58](58-360立案.md)。保存提案子案代理机构/代理人 |
| `LoadAllCustomer` | [55](55-历史页面接口.md#archived-patentactionashx)。历史页面脚本 |
| `LoadCustomerAgency` | [55](55-历史页面接口.md#archived-patentactionashx)。历史页面脚本 |
| `LoadFromStage` | [55](55-历史页面接口.md#archived-patentactionashx)。历史页面脚本 |
| `LoadHisCustomer` | [55](55-历史页面接口.md#archived-patentactionashx)。历史页面脚本 |
| `ApplyPermissions` | [52](52-吉利新建提案.md#geely-easy-page-proposal)。提案原页面接口 |
| `GetCustContact` | [52](52-吉利新建提案.md#geely-easy-page-proposal)。提案原页面接口 |
| `DelContact` | [52](52-吉利新建提案.md#geely-easy-page-proposal)。提案原页面接口 |
| `GetCustApplicant` | [52](52-吉利新建提案.md#geely-easy-page-proposal)。提案原页面接口 |
| `DelApplicant` | [52](52-吉利新建提案.md#geely-easy-page-proposal)。提案原页面接口 |
| `CaseInfo.ashx / DelApplicant`、`DelCaseInventor`、`ApplicantSort`、`InventorSort` | [52](52-吉利新建提案.md#geely-filing-case-roster)。正式案件解除人员关联与调整顺序 |
| `NewCase` | [52](52-吉利新建提案.md#geely-easy-page-proposal)。提案原页面接口 |
| `UpdatePatentInfo` | [52](52-吉利新建提案.md#geely-easy-page-proposal)。提案原页面接口 |
| `SaveRelation` | [52](52-吉利新建提案.md#geely-easy-page-proposal)。提案原页面接口 |
| `GetCaseVolumeByApplyCaseID` | [52](52-吉利新建提案.md#geely-easy-page-proposal)。提案原页面接口 |
| `GetGUID` | [52](52-吉利新建提案.md#geely-easy-current-calls)。生成提案主键 |
| `LoadCustomer` | [52](52-吉利新建提案.md#geely-easy-current-calls)。选择客户 |
| `Initalization` | [52](52-吉利新建提案.md#geely-easy-current-calls)。读取提案初始化信息 |
| `SaveApplyInfo` | [52](52-吉利新建提案.md#geely-easy-current-calls)。保存提案信息 |
| `SearchContact` | [52](52-吉利新建提案.md#geely-easy-current-calls)。查询联系人 |
| `AddContact` | [52](52-吉利新建提案.md#geely-easy-current-calls)、[59](59-PCT提醒联系人兜底与案件补录.md#23-补录案件联系人后半部分写接口)。绑定提案/案件联系人 |
| `SearchInevntor` | [52](52-吉利新建提案.md#geely-easy-current-calls)。查询发明人 |
| `AddInventor` | [52](52-吉利新建提案.md#geely-easy-current-calls)。绑定提案发明人 |
| `Selectapplicant` | [52](52-吉利新建提案.md#geely-easy-current-calls)。读取可选申请人 |
| `AddApplicant` | [52](52-吉利新建提案.md#geely-easy-current-calls)。关联申请人 |
| `InitNewApplyCase` | [52](52-吉利新建提案.md#geely-easy-current-calls)。初始化建案表单 |
| `SaveUndertaker` | [52](52-吉利新建提案.md#geely-easy-current-calls)。保存承办人 |
| `GetUserDeptInfo` | [52](52-吉利新建提案.md#geely-easy-current-calls)。读取承办人部门 |
| `SaveApplyCase` | [52](52-吉利新建提案.md#geely-easy-current-calls)。提交建案 |
| `ApplyDraftList` | [21](21-专利动作.md#21-专利动作.md) |
| `ApplyEntrustList` | [21](21-专利动作.md#21-专利动作.md) |
| `GetApplyFlowNode` | [21](21-专利动作.md#21-专利动作.md) |
| `GetApplyTags` | [21](21-专利动作.md#21-专利动作.md) |
| `GetCaseApplicant` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetCaseContact` | [21](21-专利动作.md#21-专利动作.md)、[59](59-PCT提醒联系人兜底与案件补录.md#22-读取案件现有联系人去重) |
| `GetCaseInventor` | [21](21-专利动作.md#21-专利动作.md) |
| `GetCasePriority` | [21](21-专利动作.md#21-专利动作.md) |
| `GetCustomerCaseAgency` | [21](21-专利动作.md#21-专利动作.md) |
| `GetDemandBuCaseid` | [21](21-专利动作.md#21-专利动作.md) · [09](09-期限监控.md#4-进入邮件页) |
| `GetFamilyOtherRelatedList` | [21](21-专利动作.md#21-专利动作.md) |
| `GetFieldColumn` | [21](21-专利动作.md#21-专利动作.md) · [09](09-期限监控.md#1-打开列表) |
| `GetFileList` | [21](21-专利动作.md#21-专利动作.md) |
| `GetGoodsType` | [21](21-专利动作.md#21-专利动作.md) |
| `GetIdsBaseInfo` | [21](21-专利动作.md#21-专利动作.md) |
| `GetImagePath` | [21](21-专利动作.md#21-专利动作.md) |
| `GetInnerTradeCase` | [21](21-专利动作.md#21-专利动作.md) |
| `GetOtherRelatedList` | [21](21-专利动作.md#21-专利动作.md) |
| `GetPatentData` | [21](21-专利动作.md#21-专利动作.md) |
| `GetOldUpdateTime` | [56](56-引用法条备注.md)。读取事项版本值 |
| `IsNewInfo` | [56](56-引用法条备注.md)。保存前核对事项版本 |
| `SaveProcInfo` | [56](56-引用法条备注.md)。保存处理事项备注 |
| `GetQuoteTradeList` | [21](21-专利动作.md#21-专利动作.md) |
| `GetTAdvanceList` | [21](21-专利动作.md#21-专利动作.md) |
| `LoadAutoFeeType` | [35](35-案件客户与专利费用.md#35-案件客户与专利费用.md) |

<a id="reportashx"></a>

### Report.ashx

29 个。

| Call | 文档 |
|---|---|
| `GetCaseInfo` | [55](55-历史页面接口.md#archived-reportashx)。历史页面脚本 |
| `GetFlowNodeCF` | [55](55-历史页面接口.md#archived-reportashx)。历史页面脚本 |
| `CustomizedInit` | [40](40-报表.md#40-报表.md) |
| `FeeSearch` | [44](44-费用查询.md#reportashx-feesearch) |
| `FeeSearchTotalAmount` | [44](44-费用查询.md#reportashx-feesearchtotalamount) |
| `FlowMonitorInfo` | [09](09-期限监控.md#2-getlimitmonitorcaselist)。type=flow 时列表 Call 改成这个，响应未核对 |
| `GetBjshBatchMailReportConfig` | [40](40-报表.md#40-报表.md) |
| `GetCommonReportList` | [40](40-报表.md#40-报表.md) |
| `GetCtrlproc` | [40](40-报表.md#40-报表.md) |
| `GetCustomizedInfo` | [40](40-报表.md#40-报表.md) |
| `GetCustomzedReportList` | [40](40-报表.md#40-报表.md) |
| `GetDecimalNum` | [40](40-报表.md#40-报表.md) |
| `GetFlowNode` | [40](40-报表.md#40-报表.md) |
| `GetLimitMonitorCaseList` | [27](27-期限监控列表.md#27-期限监控列表.md) · [09](09-期限监控.md#2-getlimitmonitorcaselist) |
| `GetPointInfo` | [40](40-报表.md#40-报表.md) |
| `GetPointTags` | [27](27-期限监控列表.md#27-期限监控列表.md) |
| `LimitMonitorGetCtrlproc` | [27](27-期限监控列表.md#27-期限监控列表.md) · [09](09-期限监控.md#1-打开列表) · [50](50-专利查询与导出.md#reportashx-limitmonitorgetctrlproc) |
| `LimitMonitorGetCtrlprocNew` | [09](09-期限监控.md#4-进入邮件页)。第二段样本 CtrlProc 共 432 条 |
| `LimitMonitorGetFeeType` | [27](27-期限监控列表.md#27-期限监控列表.md) · [09](09-期限监控.md#1-打开列表) |
| `LimitMonitorGetIdsCtrlproc` | [27](27-期限监控列表.md#27-期限监控列表.md) |
| `LimitMonitorInit` | [27](27-期限监控列表.md#27-期限监控列表.md) · [09](09-期限监控.md#1-打开列表) |
| `PointSearch` | [40](40-报表.md#40-报表.md) |
| `ProjectFeeSearch` | [40](40-报表.md#40-报表.md) |
| `ReportBaseData` | [40](40-报表.md#40-报表.md) |
| `ExcelFeeListByChecked` | [45](45-清单导出与模板.md#reportashx-excelfeelistbychecked)。按勾选 `fee_ids` 服务端生成费用 Excel |
| `ExcelFeeListByCond` | [45](45-清单导出与模板.md#reportashx-excelfeelistbycond)。按当前查询条件服务端生成全量费用 Excel |
| `ExcelFeeListCountByCond` | [45](45-清单导出与模板.md#reportashx-excelfeelistcountbycond)。按案件汇总官费/代理费/第三方费导出 Excel |
| `GetCustomerTreeData` | [46](46-会话与辅助接口.md#reportashx-getcustomertreedata)。费用查询客户选择二级弹窗（`ShowIhgSelect`）检索 |
| `GetTreeApplicant` | [46](46-会话与辅助接口.md#reportashx-gettreeapplicant)。费用查询按已选客户联动加载申请人树 |

<a id="baseinfoashx"></a>

### BaseInfo.ashx

28 个。

| Call | 文档 |
|---|---|
| `AuthorizeFiles` | [55](55-历史页面接口.md#archived-baseinfoashx)。历史页面脚本 |
| `DeleteZipTemp` | [55](55-历史页面接口.md#archived-baseinfoashx)。历史页面脚本 |
| `GetCustomFieldNew` | [55](55-历史页面接口.md#archived-baseinfoashx)。历史页面脚本 |
| `LoadPosition` | [55](55-历史页面接口.md#archived-baseinfoashx)。历史页面脚本 |
| `SaveFileTepmNameZip` | [55](55-历史页面接口.md#archived-baseinfoashx)。历史页面脚本 |
| `SendSms` | [55](55-历史页面接口.md#archived-baseinfoashx)。历史页面脚本 |
| `DeleteTemp` | [06](06-文件操作.md#deletetemp)。2026-11-01 抓包已核对 |
| `DownLoad` | [06](06-文件操作.md#下载)。2026-10-26 抓包已核对：`file_guid` 非空即成功，包内条目名等于 `file_name` |
| `DownLoadFiles` | [06](06-文件操作.md#下载)。没有重新执行 |
| `DownLoadZip` | [06](06-文件操作.md#下载)。没有重新执行 |
| `GetBaseData` | [31](31-基础信息补充.md#31-基础信息补充.md) |
| `GetBaseInfo` | [31](31-基础信息补充.md#31-基础信息补充.md) |
| `GetCaseInfo` | [13](13-案件查询.md#3-点行时的-getcaseinfo)。只返回三个字段，不是案件详情 |
| `GetCustomField` | [22](22-基础信息.md#22-基础信息.md) |
| `GetDeptBranch` | [22](22-基础信息.md#22-基础信息.md) · [02](02-公共数据.md#getdeptbranch) |
| `GetDownloadList` | [50](50-专利查询与导出.md#baseinfoashx-getdownloadlist)。由专利导出专用队列入口读取 |
| `GetFileTempNameList` | [22](22-基础信息.md#22-基础信息.md) · [06](06-文件操作.md#getfiletempnamelist) |
| `GetFileTempZipNameList` | [22](22-基础信息.md#22-基础信息.md) · [06](06-文件操作.md#getfiletempnamelist) |
| `GetHideApplyType` | [22](22-基础信息.md#22-基础信息.md) |
| `GetMenuPermit` | [43](43-首页与待办.md#43-首页与待办.md) |
| `GetProjectMenu` | [31](31-基础信息补充.md#31-基础信息补充.md) |
| `GetProjectTypeDic` | [22](22-基础信息.md#22-基础信息.md) |
| `GetPublishConfig` | [22](22-基础信息.md#22-基础信息.md) · [47](47-来文管理.md#1-初始化字典热加载与角标计数)。参数是成对的 type 和 key |
| `GetSet` | [43](43-首页与待办.md#43-首页与待办.md) |
| `GetStageByProjectTypeID` | [22](22-基础信息.md#22-基础信息.md) |
| `GetUserDetail` | [31](31-基础信息补充.md#31-基础信息补充.md) |
| `SaveFileTepmName` | [06](06-文件操作.md#savefiletepmname)。Call 名里的 Tepm 是页面原文，2026-11-01 抓包已核对 |
| `GetProducts` | [46](46-会话与辅助接口.md#baseinfoashx-getproducts)。费用高级查询产品类别树 |

<a id="noticeashx"></a>

### Notice.ashx

34 个。

| Call | 文档 |
|---|---|
| `ChangeNolaiuto` | [47](47-来文管理.md#noticeashx-changenolaiuto)。切换无需导入状态（`value=1/0`） |
| `CheckImportNotice` | [47](47-来文管理.md#noticeashx-checkimportnotice)。导入前检查重复通知书或费减异常 |
| `GetAgency` | [25](25-官文.md#25-官文.md) · [47](47-来文管理.md#1-初始化字典热加载与角标计数) |
| `GetApplyType` | [25](25-官文.md#25-官文.md) · [47](47-来文管理.md#1-初始化字典热加载与角标计数) |
| `GetCasechargedept` | [47](47-来文管理.md#noticeashx-getcasechargedept)。来文详情选定案件后联动读取承办部门（`DeptInfo.dept_name`） |
| `GetDirectionType` | [25](25-官文.md#25-官文.md) · [47](47-来文管理.md#1-初始化字典热加载与角标计数) |
| `GethandExcelList` | [25](25-官文.md#25-官文.md) · [47](47-来文管理.md#21-页签与接口路由总表) |
| `GetHandHisList` | [47](47-来文管理.md#21-页签与接口路由总表)。异常处理记录页签检索 |
| `GetHandNoticeList` | [25](25-官文.md#25-官文.md) · [47](47-来文管理.md#21-页签与接口路由总表) |
| `GetImportNoticeList` | [47](47-来文管理.md#noticeashx-getimportnoticelist)。导入来文「已完成 `status=1`」页签检索 |
| `GetMailNoticeList` | [37](37-登录邮箱与官文通知.md#37-登录邮箱与官文通知.md) |
| `GetNolaiuto` | [47](47-来文管理.md#21-页签与接口路由总表)。无需导入来文页签检索 |
| `GetNolaiutoCount` | [25](25-官文.md#25-官文.md) · [47](47-来文管理.md#1-初始化字典热加载与角标计数) |
| `GetNoticeCaseType` | [47](47-来文管理.md#noticeashx-getnoticecasetype)。来文详情选定案件后联动读取案件类型（`CaseTypeInfo.case_type_id`） |
| `GetNoticeDetail` | [47](47-来文管理.md#noticeashx-getnoticedetail)。读取来文详情 `NoticeInfo` |
| `GetNoticeduibi` | [47](47-来文管理.md#noticeashx-getnoticeduibi)。来文详情「对比文件」子表（`TableRows[]`） |
| `GetNoticefee` | [47](47-来文管理.md#noticeashx-getnoticefee)。来文详情「官费信息」子表（`TableRows[]`） |
| `GetNoticehebo` | [47](47-来文管理.md#noticeashx-getnoticehebo)。来文详情「核驳信息」子表（`TableRows[]`） |
| `ImportCloseCase` | [47](47-来文管理.md#noticeashx-importclosecase)。结案案件只导文件不建新任务 |
| `ImportNotice` | [47](47-来文管理.md#noticeashx-importnotice)。导入来文到系统 · [49](49-PCT官文下载与导入.md#noticeashx-importnotice) |
| `LimitMailCustomer` | [09](09-期限监控.md#3-从列表创建发文)。Result=false 仍可成功。NeedConfirmFillAgency 要停 |
| `MailCustomer` | [07](07-发文与邮件.md#mailcustomer) · [47](47-来文管理.md#noticeashx-mailcustomer)。成功只看 objid |
| `MailCustomerForProgressing` | [09](09-期限监控.md#3-从列表创建发文)。特定租户才会改用这个 Call |
| `MailCustomerNew` | [07](07-发文与邮件.md#mailcustomer)。不提交 mailtype，打开草稿页 |
| `RecoveryProcessstatus` | [47](47-来文管理.md#noticeashx-recoveryprocessstatus)。恢复未处理状态 |
| `RecoveryStatusAnalyse` | [47](47-来文管理.md#noticeashx-recoverystatusanalyse)。恢复未处理并返还递交助手重新分析 |
| `ReMatchNotice` | [47](47-来文管理.md#noticeashx-rematchnotice)。重新匹配案件 |
| `ReportNoticeExcel` | [47](47-来文管理.md#5-四大服务端-excel-导出接口ihgadvexport-协议)。导出导入来文清单 |
| `SaveNoticeDetail` | [47](47-来文管理.md#noticeashx-savenoticedetail)。保存手工修正后的来文详情 |
| `SearchNotice` | [25](25-官文.md#25-官文.md) · [47](47-来文管理.md#noticeashx-searchnotice) |
| `UpdateCaseName` | [47](47-来文管理.md#noticeashx-updatecasename)。批量更新来文案件名称 |
| `UpdateHandExcel` | [47](47-来文管理.md#noticeashx-updatehandexcel)。更新电子申请清单为已处理 |
| `UpdateProcessstatus` | [47](47-来文管理.md#noticeashx-updateprocessstatus)。更新来文处理状态为已完成 |
| `UploadNoticeExcel` | [47](47-来文管理.md#noticeashx-uploadnoticeexcel)。上传电子申请清单 Excel 参与对比 |

<a id="loginashx"></a>

### Login.ashx

11 个。

| Call | 文档 |
|---|---|
| `ChangeLanguage` | [55](55-历史页面接口.md#archived-loginashx)。历史页面脚本 |
| `DeletSignatureset` | [10](10-邮件签名.md#保存和删除)。Call 的拼写是 Delet。未调用 |
| `GetAgentSignature` | [37](37-登录邮箱与官文通知.md#37-登录邮箱与官文通知.md) |
| `GetBankList` | [37](37-登录邮箱与官文通知.md#37-登录邮箱与官文通知.md) |
| `GetCompanyInfo` | [41](41-发文页读取.md#41-发文页读取.md) |
| `Getmailset` | [10](10-邮件签名.md#getmailset)。第二段抓包有 2 次。页面仍只读 mailsetinfo[0].Signature |
| `GetMailSettingList` | [37](37-登录邮箱与官文通知.md#37-登录邮箱与官文通知.md) |
| `GetMailSignatureSettingList` | [10](10-邮件签名.md#getmailsignaturesettinglist)。第二段抓包 TableRows 为 null，TableRowsCount 为字符串 0 |
| `GetSignatureset` | [10](10-邮件签名.md#getsignatureset)。响应正文未保存 |
| `SaveSignatureset` | [10](10-邮件签名.md#保存和删除)。未调用 |
| `GetUserModel` | [46](46-会话与辅助接口.md#loginashx-getusermodel)。会话心跳与当前登录操作人身份探测（`Result=false` 仍可已登录，掉线可能返回短 HTML） |

<a id="eflowashx"></a>

### Eflow.ashx

6 个。

| Call | 文档 |
|---|---|
| `Geteflowcheck` | [26](26-核稿.md#26-核稿.md) |
| `GeteflowInList` | [26](26-核稿.md#26-核稿.md) |
| `Geteflowwrite` | [26](26-核稿.md#26-核稿.md) |
| `GetTsEflowcheck` | [26](26-核稿.md#26-核稿.md) |
| `GetTsEflowFinishList` | [26](26-核稿.md#26-核稿.md) |
| `GetTsEflowwrite` | [26](26-核稿.md#26-核稿.md) |

<a id="filingactionashx"></a>

### FilingAction.ashx

30 个。

| Call | 文档 |
|---|---|
| `CheckFirstInventor` | [48](48-费用减缓递交.md#filingactionashx-checkfirstinventor)。检查第一发明人 |
| `CheckResult` | [48](48-费用减缓递交.md#filingactionashx-checkresult)。检查递交资料 |
| `CheckSplitPDF` | [48](48-费用减缓递交.md#filingactionashx-checksplitpdf)。检查 PDF 拆分 |
| `ConvertSubmit` | [48](48-费用减缓递交.md#filingactionashx-convertsubmit)。发起 XML 转档 |
| `FilingSubmit` | [48](48-费用减缓递交.md#filingactionashx-filingsubmit)。提交流程人员初核 |
| `GetApplicantFeeReduce` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetAttachFiles` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetAttached` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetCaseByFiling` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetCaseConMail` | [41](41-发文页读取.md#41-发文页读取.md)。数据在 `TableRowsS`，`TableRows` 为 null |
| `GetCaseExpandInfo` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetConvertStatus` | [41](41-发文页读取.md#41-发文页读取.md) · [48](48-费用减缓递交.md#filingactionashx-getconvertstatus) |
| `GetConvertedFile` | [41](41-发文页读取.md#41-发文页读取.md) · [48](48-费用减缓递交.md#filingactionashx-getconvertedfile) |
| `GetFilingFlowNode` | [23](23-递交.md#23-递交.md) |
| `GetFilingInfo` | [41](41-发文页读取.md#41-发文页读取.md)。顶层键随 `Code` 变 |
| `GetFilingInfoBase` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetFilingTypeInfo` | [41](41-发文页读取.md#41-发文页读取.md)。业务键名随 `type_code` 变 |
| `GetFinished` | [23](23-递交.md#23-递交.md) |
| `GetGeneralEntrustFileList` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetHasPriority` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetProcess` | [23](23-递交.md#23-递交.md) |
| `GetProcessDraft` | [23](23-递交.md#23-递交.md) |
| `GetProcessing` | [23](23-递交.md#23-递交.md) |
| `GetRecFileList` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetRespInfoCaseList` | [23](23-递交.md#23-递交.md) |
| `GetRespInfoList` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetSelecteFile` | [41](41-发文页读取.md#41-发文页读取.md) |
| `InitFilingContact` | [41](41-发文页读取.md#41-发文页读取.md) |
| `SaveFeeReduceRspInfo` | [48](48-费用减缓递交.md#filingactionashx-savefeereducerspinfo)。保存费减请求表单 |
| `SaveFilingType` | [48](48-费用减缓递交.md#filingactionashx-savefilingtype)。保存递交文件类型 |

<a id="batchashx"></a>

### Batch.ashx

5 个。

| Call | 文档 |
|---|---|
| `GetBatchList` | [32](32-批处理.md#32-批处理.md) |
| `GetContractAgencyFeeList` | [32](32-批处理.md#32-批处理.md) |
| `GetInitBatchControl` | [32](32-批处理.md#32-批处理.md) |
| `GetUploadAllFile` | [32](32-批处理.md#32-批处理.md) |
| `GetUploadAllFileLog` | [32](32-批处理.md#32-批处理.md) |

<a id="crmactionashx"></a>

### CRMAction.ashx

6 个。

| Call | 文档 |
|---|---|
| `GetContractEditFeeAuth` | [29](29-合同CRM.md#29-合同CRM.md) |
| `GetContractInfo` | [29](29-合同CRM.md#29-合同CRM.md) |
| `GetContractVoidEditAuth` | [29](29-合同CRM.md#29-合同CRM.md) |
| `GetHeadUserId` | [42](42-案件页读取.md#42-案件页读取.md) |
| `GetPerFlag` | [29](29-合同CRM.md#29-合同CRM.md) |
| `LoadFileType` | [29](29-合同CRM.md#29-合同CRM.md) |

<a id="wadebuttactionashx"></a>

### WadeButtAction.ashx

6 个。

| Call | 文档 |
|---|---|
| `LoadCustomerConfig` | [55](55-历史页面接口.md#archived-wadebuttactionashx)。历史页面脚本 |
| `GetCustomerConfigList` | [30](30-外联配置.md#30-外联配置.md) |
| `GetTreeUser` | [30](30-外联配置.md#30-外联配置.md) |
| `LoadAPIURL` | [30](30-外联配置.md#30-外联配置.md) |
| `LoadCustomerConfigNOVPN` | [30](30-外联配置.md#30-外联配置.md) |
| `LoadCustomerConfigVPN` | [30](30-外联配置.md#30-外联配置.md) |

<a id="udactionashx"></a>

### UDAction.ashx

4 个。

| Call | 文档 |
|---|---|
| `GetFinish` | [24](24-数据更新.md#24-数据更新.md) |
| `GetProcessing` | [24](24-数据更新.md#24-数据更新.md) |
| `GetProcessList` | [24](24-数据更新.md#24-数据更新.md) |
| `GetUTypeConfig` | [24](24-数据更新.md#24-数据更新.md) |

<a id="filingapiactionashx"></a>

### FilingApiAction.ashx

27 个。

| Call | 文档 |
|---|---|
| `CheckUserStatus` | [47](47-来文管理.md#41-cpc-账号登录态校验)。检查分支机构 CPC 账号登录状态（需扫码返回 401） |
| `DeleteOaInfoByFids` | [47](47-来文管理.md#42-异步列表拉取解析下载与删除)。按 `fids` 删除待下载通知书记录 |
| `DownloadAndAnalyseCert` | [47](47-来文管理.md#42-异步列表拉取解析下载与删除)。触发下载并解析专利电子证书 |
| `ExportExcelTwoTzsList` | [47](47-来文管理.md#5-四大服务端-excel-导出接口ihgadvexport-协议)。导出「来文二次下载」核对清单 · [49](49-PCT官文下载与导入.md#filingapiactionashx-exportexceltwotzslist) |
| `ExportExcelTzsList` | [47](47-来文管理.md#5-四大服务端-excel-导出接口ihgadvexport-协议)。导出「来文下载」清单 |
| `GetAccountList` | [23](23-递交.md#23-递交.md) |
| `GetAnalyseCertStatus` | [47](47-来文管理.md#42-异步列表拉取解析下载与删除)。轮询电子证书下载解析状态 |
| `GetCertList` | [47](47-来文管理.md#23-其余页签检索参数与静态枚举)。查询专利电子证书下载列表 |
| `GetCertListExport` | [47](47-来文管理.md#5-四大服务端-excel-导出接口ihgadvexport-协议)。导出「专利电子证书下载」清单 |
| `GetCertListStatus` | [47](47-来文管理.md#42-异步列表拉取解析下载与删除)。轮询获取专利电子证书列表状态 |
| `GetCheckInfo` | [41](41-发文页读取.md#41-发文页读取.md) |
| `GetCPCBusineeType` | [41](41-发文页读取.md#41-发文页读取.md) · [48](48-费用减缓递交.md#filingapiactionashx-getcpcbusineetype) |
| `GetCpcCertList` | [47](47-来文管理.md#42-异步列表拉取解析下载与删除)。触发从 CPC 拉取电子证书列表 |
| `GetCpcNoticeAccount` | [23](23-递交.md#23-递交.md) · [47](47-来文管理.md#1-初始化字典热加载与角标计数) |
| `GetCPCTzsDate` | [47](47-来文管理.md#1-初始化字典热加载与角标计数)。读取来文下载默认起始时间 |
| `GetCpcTzsUser` | [47](47-来文管理.md#41-cpc-账号登录态校验)。批量检查 CPC 账号在线时长与扫码过期状态 |
| `GetFileListByAppNo` | [47](47-来文管理.md#43-案件已有官文列表)。按申请号读取该案已入库官文列表（对应原站 `NoHandFileList.aspx`） |
| `GetReaplyTzsStatus` | [47](47-来文管理.md#42-异步列表拉取解析下载与删除)。二次下载后按 `fids` 回查单行状态（原站拼写 `Reaply`） |
| `GetReplayTzsList` | [47](47-来文管理.md#23-其余页签检索参数与静态枚举)。查询来文二次下载云端列表 |
| `GetSubmitList` | [23](23-递交.md#23-递交.md) |
| `GetTzsList` | [47](47-来文管理.md#42-异步列表拉取解析下载与删除)。触发从 CPC 拉取通知书列表 |
| `GetTzsListStatus` | [47](47-来文管理.md#42-异步列表拉取解析下载与删除)。轮询 CPC 通知书列表拉取状态 |
| `GetUnProcessTzsList` | [47](47-来文管理.md#23-其余页签检索参数与静态枚举)。查询来文下载列表 |
| `InsertNewFiling` | [48](48-费用减缓递交.md#filingapiactionashx-insertnewfiling)。新建递交草稿 |
| `ProcessTzsList` | [47](47-来文管理.md#42-异步列表拉取解析下载与删除)。触发分析下载官文通知书 · [49](49-PCT官文下载与导入.md#filingapiactionashx-processtzslist) |
| `ProcessTzsListStatus` | [47](47-来文管理.md#42-异步列表拉取解析下载与删除)。轮询官文通知书分析下载状态 · [49](49-PCT官文下载与导入.md#filingapiactionashx-processtzsliststatus) |
| `SaveCPCType` | [48](48-费用减缓递交.md#filingapiactionashx-savecpctype)。保存 CPC 业务类型 |

<a id="filingtradeactionashx"></a>

### FilingTradeAction.ashx

3 个。

| Call | 文档 |
|---|---|
| `GetAllProvinceCityCode` | [23](23-递交.md#23-递交.md) |
| `GetFinished` | [23](23-递交.md#23-递交.md) |
| `GetProcessDraft` | [23](23-递交.md#23-递交.md) |

<a id="mailactionashx"></a>

### MailAction.ashx

4 个。

| Call | 文档 |
|---|---|
| `IsAttachmentExists` | [55](55-历史页面接口.md#archived-mailactionashx)。历史页面脚本 |
| `gettype` | [39](39-外部邮件.md#39-外部邮件.md) |
| `GetUserMailList` | [39](39-外部邮件.md#39-外部邮件.md) |
| `ReceiveIMAP` | [39](39-外部邮件.md#39-外部邮件.md) |

<a id="agencyepeflowaspx"></a>

### AgencyEpEflow.aspx

2 个。

| Call | 文档 |
|---|---|
| `Geteflowcheck` | [26](26-核稿.md#26-核稿.md)。打到页面自身，响应是 HTML。与 Eflow.ashx 的同名 Call 不是一个接口 |
| `（无 Call）` | [26](26-核稿.md#26-核稿.md)。打到页面自身，响应是 HTML |

<a id="ajaxserversundefined"></a>

### AjaxServers/undefined

1 个。

| Call | 文档 |
|---|---|
| `Genetic_Registered` | [41](41-发文页读取.md#41-发文页读取.md)。前端把入口拼成 `/AjaxServers/undefined`，HTTP 404 |

<a id="batcheflowlist"></a>

### BatchEflowList

1 个。

| Call | 文档 |
|---|---|
| `undefined/api/DataPush/BatchEflowList` | [26](26-核稿.md#26-核稿.md)。前端把路径拼错，HTTP 404 |

<a id="cfinvoiceashx"></a>

### CFInvoice.ashx

4 个。

| Call | 文档 |
|---|---|
| `AddUpdateFeeinfo` | [55](55-历史页面接口.md#archived-cfinvoiceashx)。历史页面脚本 |
| `ChangeFeeinfo` | [55](55-历史页面接口.md#archived-cfinvoiceashx)。历史页面脚本 |
| `UpadteAppFeeStatus` | [55](55-历史页面接口.md#archived-cfinvoiceashx)。历史页面脚本 |
| `GetBiologyList` | [28](28-账单与发票.md#28-账单与发票.md) |

<a id="controllerashx"></a>

### controller.ashx

1 个。

| Call | 文档 |
|---|---|
| `config` | [37](37-登录邮箱与官文通知.md#37-登录邮箱与官文通知.md)。GET /ueditor/controller.ashx?action=config，编辑器配置，不是业务发文接口 |

<a id="customerashx-lower"></a>

### customer.ashx

1 个。

| Call | 文档 |
|---|---|
| `GetBrachDept` | [19](19-客户-资料与合同.md#19-客户-资料与合同.md)。路径是小写 customer.ashx，响应键 BrachDeptinfo |

<a id="filehandlernewashx"></a>

### FileHandlerNew.ashx

1 个。

| Call | 文档 |
|---|---|
| `（guid 下载，无 Call）` | [06](06-文件操作.md#下载)。批量打包，`FileHandlerNew.ashx?guid=` |

<a id="filingusactionashx"></a>

### FilingUSAction.ashx

1 个。

| Call | 文档 |
|---|---|
| `IsUSFilingAvaliable` | [23](23-递交.md#23-递交.md) |

<a id="ruleashx"></a>

### Rule.ashx

1 个。

| Call | 文档 |
|---|---|
| `LoadCustomerMailType` | [09](09-期限监控.md#邮件页其余读取) |

<a id="tnoticeashx"></a>

### TNotice.ashx

2 个。

| Call | 文档 |
|---|---|
| `GetFilePointInfo` | [55](55-历史页面接口.md#archived-tnoticeashx)。历史页面脚本 |
| `SearchUnImportNotices` | [25](25-官文.md#25-官文.md) |

<a id="uploadfileaspx"></a>

### UploadFile.aspx

1 个。

| Call | 文档 |
|---|---|
| `CommUpload` | [06](06-文件操作.md#上传)。页面入口已核对，未上传 |

<a id="agencyactionashx"></a>

### AgencyAction.ashx

2 个。

| Call | 文档 |
|---|---|
| `AgencySearchCase` | [46](46-会话与辅助接口.md#agencyactionashx-agencysearchcase)。按客户文号批量反查案件主键（实体编码 XML `Element`） |
| `GetCaseInfo` | [46](46-会话与辅助接口.md#agencyactionashx-getcaseinfo)。按案件主键读取联系人相关信息 |

<a id="filehandlerashx"></a>

### FileHandler.ashx

1 个。

| Call | 文档 |
|---|---|
| `（guid 取件，无 Call）` | [46](46-会话与辅助接口.md#5-统一文件取件入口filehandlerashx) · [45](45-清单导出与模板.md#41-同步导出响应常规数据量)。打包 ZIP 与高级导出 Excel 统一取件入口，`FileHandler.ashx?guid=` |

<a id="uploadfileashx"></a>

### UploadFile.ashx

5 个。

| Call | 文档 |
|---|---|
| `MUpload` | [52](52-吉利新建提案.md#geely-easy-current-calls)。上传提案附件 |
| `GetUploadProcessDetailList` | [47](47-来文管理.md#6-cpc--国防官文压缩包上传与进度追踪)。按 `record_id` 与处理状态查询单批次官文上传明细 |
| `GetUploadProcessList` | [47](47-来文管理.md#6-cpc--国防官文压缩包上传与进度追踪)。查询官文压缩包上传解析进度列表 |
| `UploadCPCFileNew` | [47](47-来文管理.md#6-cpc--国防官文压缩包上传与进度追踪)。提交普通 CPC 官文压缩包解压分析 |
| `UploadCPCFileNewGF` | [47](47-来文管理.md#6-cpc--国防官文压缩包上传与进度追踪)。提交国防专利官文压缩包解压分析 |

<a id="formsmultiuploaduploadmethodashx"></a>

### Forms/MultiUPload/UploadMethod.ashx

1 个。

| Call | 文档 |
|---|---|
| `（GUID 分片上传，无 Call）` | [47](47-来文管理.md#6-cpc--国防官文压缩包上传与进度追踪)。接收 `multipart/form-data` `.zip` 上传，按 `?GUID=` 暂存 |

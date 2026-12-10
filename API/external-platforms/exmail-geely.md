# 腾讯企业邮：吉利委案列表与正文读取

这组接口用于在已登录且已选中的企业邮标签页内读取吉利委案邮件。扩展后台校验工作台来源和目标站点。下文依据[页面读取实现](../../patmail-extension/src/background/geely-proposal-page-world.ts)、[消息类型](../../patmail-extension/src/shared/geely-proposal-channel.ts)及[模拟响应测试](../../patmail-extension/tests/unit/background/geely-proposal-page-world.test.ts)。

## 邮件列表

`GET /cgi-bin/mail_list` 返回 HTML。扩展使用账号当前会话执行站内搜索，列表范围为 `folderid=all`，页码 `page` 从 0 开始。按文号抓取时以文号搜索。按日期扫描时以发件人过滤条件搜索，再在返回列表上核对主题、日期和发件人。

| 字段或页面信息 | 当前用途 |
| --- | --- |
| `s=search`、`subject`、`sender`、`receiver` | 代码使用同一搜索词填充站内搜索的三个文本字段 |
| `daterange` | 根据起始日期选择站内时段桶。当前代码使用 `1` 至 `7`，对应不超过 1、3、7、14、31、62、186 天 |
| 列表 `input[name=mailid]` | 取该页邮件引用，构造本次正文读取候选 |
| 列表行 `totime`、`fa` | 时间戳可用时按本地日期边界过滤。发件人字段可用时与过滤值匹配 |
| 列表主题与 `当前页/总页数 页` | 排除转发和回复，匹配主题关键词与国内标准文号。识别总页数供工作台进度使用 |

`listExmailDomesticBatch` 的成功结果包含 `candidates`、`scannedEmails`、`skippedForeign`、`totalPages` 和 `hasMore`。候选字段为 `caseNumber`、`mailid`、`subject`。业务工作台以客户文号去重。遇到空页、超过起始日期或到达列表末尾时，当前逻辑结束分页。

## 邮件正文

`GET /cgi-bin/readmail` 使用同一账号会话，依据本次列表返回的 `mailid` 读取邮件，当前请求带 `t=readmail`。响应为 HTML。按响应声明的字符集解码，缺省使用 `gb18030`，解码器不接受该字符集时回退到 UTF-8。

解析器优先读取邮件主题和邮件内容容器，清除脚本、样式等节点后转成纯文本，再检查正文中的案卷编号和申请国家。涉外或衍生案计入 `skippedForeign`。保留项包含 `caseNumber`、`ok`、`subject` 和 `bodyText`。正文读取批次由 `readExmailBodies` 返回，HTTP 失败、登录过期或缺正文时返回 `ok:false`，工作台保留当前分页游标及此前入表记录。

## 分页恢复与诊断

- 工作台在请求首批列表前保存起止日期、查件关键词、发件人过滤和起始页码。整批列表及正文处理完毕才推进游标。旧版游标在恢复时从首批重扫，并按已入表文号去重。
- 列表任意一页返回非 2xx 时，整批报错并保留原游标。识别不到总页数且本批没有读到空页时也会暂停。继续扫描会重读这一批。
- 原站登录跳转或过期页面会报会话过期。日常调查从会话是否有效、页码是否完整和候选是否进入正文阶段着手。复现和测试可使用脱敏的 HTML 结构夹具。

操作步骤见[吉利新建提案](../../patmail-extension/docs/workflows/吉利新建提案.md)。EASY 建案写入见[吉利建案接口](../52-吉利新建提案.md)。

# 美的 OA 复审补正反馈

本工作流从美的 IPMS「待我处理」的国内答复待递交流程取得管理编号，在 EASY 检索官方回执及关联的意见陈述、补正或答复附件，复核后将发文日和附件提交回美的 IPMS。提交结果以审批回执或同一待办的原站核验为准。

IPMS 的提交实现位于 `src/api/midea-ipms-executor.ts`，通过认证态下的接口查询流程、上传附件和提交审批。页面交互脚本只用于会话辅助和国内答复清单导出。工作台使用稳定标识 `midea-oa-feedback` 创建工作流桥接。

## 1. 准备 IPMS 与 EASY 会话

```mermaid
flowchart TD
  open["打开美的 OA 复审补正反馈"] --> detect["检测并选择已打开的 IPMS 标签页"]
  detect --> valid{"IPMS 会话有效？"}
  valid -->|是| reuse["复用当前会话"]
  valid -->|否| login{"有本机智能登录配置？"}
  login -->|是| auto["触发验证码并尝试从已登录企业邮读取"]
  login -->|否| manual["打开 IPMS 登录页，人工登录或配置智能登录"]
  auto --> mail{"验证码及登录确认成功？"}
  mail -->|是| reuse
  mail -->|否| manual
  reuse --> easy{"EASY 已连接？"}
  manual --> detect
  easy -->|否| stop["先连接已登录的 EASY 账号"]
  easy -->|是| ready["可提取 IPMS 待办或导入清单"]
  class open,detect,reuse,auto,manual,ready pmStep
  class valid,login,mail,easy pmDecision
  class stop pmStop
```

- 工作台启动时会检测 IPMS 会话并从符合站点的标签页中选择目标。已有登录会话可直接复用，也可打开 `https://ipms.midea.com/login.html` 手动完成登录。
- 智能登录需要账号、密码和邮箱前缀配置。配置只保存在本机扩展存储。若用户选择从企业邮取码，扩展从已登录的 `https://exmail.qq.com` 标签页读取最新的美的系统验证码。验证码可能显示在界面上，应按敏感凭据处理，不要写入文档、截图或日志。邮箱未登录、未找到新验证码或登录状态未确认时，改为手动完成登录。
- 也可在工作台手动输入验证码。不要在共享材料中粘贴账号、密码、邮箱前缀、验证码、会话内容或带个人信息的业务清单。
- 查件前还需在浏览器连接已登录的 EASY 账号。IPMS 与 EASY 的登录状态分别检查，任一会话失效都应先恢复对应站点登录。

## 2. 获取待反馈案件

```mermaid
flowchart TD
  start["选择获取管理编号方式"] --> ipms["从 IPMS 国内答复提取"]
  start --> xlsx["导入管理编号 Excel"]
  ipms --> session{"IPMS 会话有效？"}
  session -->|否| login["完成 IPMS 登录后重试"]
  login --> ipms
  session -->|是| list["页面辅助进入流程中心待我处理<br/>专利答复 / 国内答复并导出"]
  list --> parse["读取管理编号及待办任务上下文"]
  xlsx --> parseX["扫描前 3 行寻找管理编号列"]
  parseX --> filter["去重，过滤带 -WO 的编号"]
  parse & filter --> result["填入管理编号列表"]
  result --> dates["设定 EASY 查询日期范围"]
  dates --> easy["最多 6 路并发检索 EASY 回执"]
  class start,ipms,xlsx,list,parse,parseX,filter,dates,easy pmStep
  class session pmDecision
  class result pmSuccess
  class login pmStop
```

- 「导航国内答复并提取管理编号」使用已选 IPMS 标签页的页面脚本进入流程中心、待我处理、专利答复、国内答复，并读取待递交任务上下文。可选的 Excel 导出由该页面辅助触发。
- 可改为导入 `Data_export-shijihengcheng*.xlsx`。解析器在前 3 行寻找「管理编号」表头，去重并排除含 `-WO` 的编号，同时显示过滤数量。管理编号也可以在列表中手动粘贴或输入。
- 设置日期起止范围后，按编号并发查询 EASY，最多 6 个任务同时运行。EASY 查件使用内置文件检索模板，限制为支持的处理事项「请求复审」「处理审查意见」「复审意见陈述」「电话补正」，每编号请求首 50 条。日期条件为空时不附加相应筛选。
- 直接导入本地 `文件清单*.xlsx` 时，解析器在前 5 行识别「文件描述」「客户文号」「官方发文日」等列，只收录官方回执描述，并在工作表提供处理事项列时过滤不支持的处理事项。

## 3. 配对回执与附件，完成提交前复核

```mermaid
flowchart TD
  search["取得 EASY 行或导入清单"] --> receipt["筛选电子申请回执及复审/无效程序回执"]
  receipt --> identity["核对客户文号与申请号"]
  identity --> round["结合 IPMS 本轮工作类别与日期边界过滤"]
  round --> companion["关联同案件的意见陈述、补正或答复文件"]
  companion --> sources{"附件来源"}
  sources -->|EASY| easyfiles["记录附件引用，提交时再取回文件"]
  sources -->|本地文件夹| local["按申请号匹配文件名或相对路径"]
  easyfiles --> types["按文件名识别官方回执或意见陈述书"]
  local --> types
  types --> review["核对案件、发文日和附件类型，勾选目标"]
  review --> ready{"所选案件至少有一个匹配附件？"}
  ready -->|否| correct["补充或更正附件来源"]
  ready -->|是| gate["写开关开启并确认提交"]
  correct --> review
  class search,receipt,identity,round,companion,easyfiles,local,types,review,gate pmStep
  class sources,ready pmDecision
  class correct pmWarning
```

- EASY 结果只收录 `电子申请回执` 与 `复审、无效宣告程序中电子文件提交回执`。按客户文号及申请号隔离案件。有 IPMS 待办上下文时，再结合案件工作类别提取的 OA 轮次和流程日期过滤旧轮次或过早记录。
- 对每条回执，工作流可关联同一案件中日期窗口相近的意见陈述、补正、答复等文件，并按可识别的 OA 轮次过滤。匹配意见附件时排除收据、发票和缴费凭证。
- EASY 附件保存为文件引用，在真正提交时再从 EASY 下载。若选择本地解压文件夹，则按申请号在文件名或相对路径中匹配文件。匹配结果来自本地文件名规则，提交前应在列表逐案检查。
- 文件名含「回执」时指定为 `官方回执（Official Receipt）`，其余匹配文件指定为 `意见陈述书（OA Response/Argument）`。EASY 查询还使用模板文件命名规则整理附件名，并保留扩展名。
- 仅有至少一个匹配附件的案件可被选为提交目标。逐案核对客户文号、官方发文日、申请号、附件完整性和文件类型。可导出核对 XLSX 留存结果。提交前必须开启写开关并在确认对话框确认。

## 4. IPMS 待办定位与接口提交

```mermaid
sequenceDiagram
  participant UI as 工作台
  participant BG as 扩展后台与 WAL
  participant IPMS as 美的 IPMS 接口
  UI->>BG: 提交案件及附件
  BG->>IPMS: 查询该案件的待我处理流程
  IPMS-->>BG: 返回未结束的递交待办
  BG->>BG: 按站点、登录人、任务 ID 建立 WAL 意图
  BG->>IPMS: 获取流程元数据与表单实体
  BG->>BG: 持久化首次写入标记
  BG->>IPMS: 上传附件并指定 IPMS 文件类型
  BG->>IPMS: 写入官方发文日并提交审批
  IPMS-->>BG: 返回审批响应
  opt 响应需核验
    BG->>IPMS: 只读回查同一待办的结束状态
    IPMS-->>BG: 返回待办记录
  end
  BG->>BG: 确认成功才完成 WAL
  BG-->>UI: 返回逐案执行步骤与结果
```

- 后台直接通过 `https://ipms.midea.com` 的接口定位「待我处理」中该客户文号的未完成任务，优先选择国内答复工作流且任务名称含递交的记录。没有待递交任务时停止该案。
- 写入前重新检查 IPMS 登录人和写开关。WAL 按工作流标识、IPMS 站点、登录人和待办任务 ID 保护同一次提交。调整查询日期后，同一任务仍沿用原 WAL。
- 任务通过预检后，后台读取流程与表单元数据，装配官方发文日，按指定文件类别上传所选附件，再通过接口提交审批。
- 写入 WAL 的意图先持久化，再派发网络写请求。只有 IPMS 返回可确认的成功结果，或流程回查确认该待办已结束，WAL 才会标记完成。

## 5. WAL 恢复、安全重试与输出

```mermaid
flowchart TD
  begin["开始处理单个 IPMS 待办"] --> wal["持久化 pending 意图"]
  wal --> read["读取流程元数据并装配材料"]
  read --> check{"首次写入的条件通过？"}
  check -->|否| retry["修正输入、连接或写开关后重试"]
  check -->|是| checkpoint["首次附件上传前记录 writeStarted"]
  checkpoint --> writes["上传附件并提交审批"]
  writes --> receipt{"明确成功或查到同一待办已结束？"}
  receipt -->|是| completed["记录 submitted 并完成 WAL"]
  receipt -->|否| verify["保留待核验，到 IPMS 核对附件与审批状态"]
  verify --> state{"原站实际状态"}
  state -->|已提交| reconcile["核对原站结果"]
  state -->|仍待办| manual["核对已有附件，在 IPMS 处理剩余步骤"]
  state -->|不明确| hold["保留待核验"]
  retry --> begin
  class begin,wal,read,checkpoint,writes,reconcile,manual pmStep
  class check,receipt,state pmDecision
  class retry pmWarning
  class completed pmSuccess
  class verify,hold pmStop
```

- `WorkflowWal` 按任务范围保护一次提交。写入意图已保存而写开关关闭时，后台可记录 `not-sent`。首次写入前读取失败或登录人核对失败时，恢复条件后可重试。只读查询允许重试暂时性错误，附件上传和审批每次派发只发送一次。
- 附件上传前，后台将 `writeStarted` 写入 WAL。写入开始后遇到网络错误、后台重启或丢失回执，工作台会拦截重发。先在 IPMS 核对附件、审批和待办状态。结果不明确时保留待核验。
- 成功结果按案件回执显示。失败、已提交或待核验信息保存在本地工作台快照中，快照按 EASY 站点和操作人隔离，包含查询条件、案件列表、选择、回执及完成编号。刷新后可恢复工作台状态，但它不覆盖或替代以 IPMS 任务为范围的 WAL。
- 成功回执会更新工作台完成编号。已完成的 WAL 会拦截同一任务的再次提交。旧版遗留的待核验记录会按客户文号拦截，需人工核对。
- 批量任务逐案处理，显示当前案件、完成数和成功/失败汇总。停止或刷新后，已发出的写入仍可能完成，请先核对 IPMS。导出的 `美的OA反馈核对_日期.xlsx` 列出案件、发文日、申请号、来源、提交状态、时间及说明。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 未检测到 IPMS 会话或标签页 | 打开美的 IPMS 并完成登录，再刷新会话检测。确认选中的是 `https://ipms.midea.com` 标签页。 |
| 智能验证码登录失败 | 检查账号配置和企业邮登录状态，或在 IPMS 手动登录/输入验证码。不要把验证码写入问题报告。 |
| EASY 查件失败或没有回执 | 检查 EASY 是否仍连接、日期范围是否合理、管理编号是否正确，再单独重试查件。每编号首 50 条结果不覆盖更深分页。 |
| 清单没有识别出案件 | 检查 Excel 表头是否位于前 5 行，并包含文件描述、客户文号、官方发文日列。 |
| 案件没有可用附件 | 检查本地文件夹是否已解压、文件名或路径是否含申请号，或改用 EASY 引用并确认相应文件可取回。 |
| 找不到 IPMS 待递交任务 | 在 IPMS 核对「待我处理」的国内答复任务和客户文号。不要通过重复提交来试探任务状态。 |
| 提交结果不明确或提示先核对 IPMS | 停止该案重试，在 IPMS 查看附件与流程审批状态。确认结果前不要清除 WAL、换账号或重新触发同一待办。 |

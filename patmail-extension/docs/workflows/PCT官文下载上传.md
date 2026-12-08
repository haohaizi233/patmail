# PCT官文下载上传

本工作流用于在 **大客户系统** 与 **中小客户系统** 同时在线的前提下，自动完成 PCT 官文的核对清单导出并集、清理 `PCT/` 待下载记录、全量二次分析下载以及两轮导入系统。

原站请求、响应及扩展消息字段见 [PCT 官文下载与导入](../../../API/49-PCT官文下载与导入.md)。

## 步骤 1 · 双系统预检

```mermaid
flowchart TD
  start["打开 PCT 官文下载上传"] --> check["后台并行检查大客户与中小客户 EASY 会话"]
  check --> online{"两站均已登录？"}
  online -->|否| login["打开未就绪系统的原站登录页"]
  login --> check
  online -->|是| same{"两端为同一人登录？"}
  same -->|否| mismatch["提示用同一 EASY 账号登录两端"]
  same -->|是| init["分别读取来文字典、CPC 账号和结案配置"]
  init --> select["按账号名称合并选项<br/>保留各站独立的收文账号 ID"]
  select --> action{"选择执行方式"}
  action -->|仅导出并集清单| read["执行步骤 2，生成并集 XLSX"]
  action -->|执行全流程| write{"写开关已开启？"}
  write -->|否| blocked["提示开启写开关"]
  write -->|是| saved{"原账号组合有未完成批次？"}
  saved -->|有| resume["确认续办，沿用已保存的账号和条件"]
  saved -->|无| begin["确认当前账号和条件，保存新批次"]
  resume & begin --> run["双系统清单齐备后执行步骤 4、5<br/>每轮导入前再次核对"]
  class start,check,init,select,begin,resume,run pmStep
  class online,action,write,saved pmDecision
  class read pmSuccess
  class login,blocked,mismatch pmStop
```

- **双系统同时在线**：浏览器中需同时打开并登录 **大客户** 与 **中小客户** 的 EASY 页面。工作流会在后台静默检测两套系统的登录状态；若任一系统未打开、未登录或会话过期，页面会给出对应系统的一键打开登录指引。
- **同一人登录**：全流程还要求两端由同一人登录，页面比对两端登录名（登录名缺失时比对 EASY 操作人 ID）。不一致时停止执行并提示「请用同一人的 EASY 账号登录两端，再执行或续办全流程。」；分析人员字段随之自动显示当前登录人，不再手动选择。
- **写开关开启**：由于步骤 4、5、6 会执行删除待下载官文、二次下载分析及导入系统等写操作，执行全流程前需在「系统设置」开启写开关（仅执行步骤 2 导出并集清单时，只读即可使用）。
- **分支机构 CPC 账号**：若勾选了带 `_` 的分支机构收文账号，请确保已在原站「来文管理」完成 CPC 扫码登录，否则接口返回 401 时会中止当前账号并提示扫码。

## 步骤 2 · 导出未导入并集清单

```mermaid
flowchart TD
  start["按已选收文账号开始导出"] --> large["大客户按本站账号逐个导出"]
  start --> sme["中小客户按本站账号逐个导出"]
  large & sme --> export["ExportExcelTwoTzsList 生成单账号清单"]
  export --> result{"原站导出回执"}
  result -->|同步取件| inline["FileHandler 读取文件<br/>把字节交给工作流内联解析"]
  result -->|无数据| empty["该账号计为 0 条"]
  result -->|异步排队或取件失败| stop["停止生成并集，按提示核对或调整范围"]
  inline --> filter["保留原站状态用于跨系统核对<br/>筛出未导入行用于并集"]
  filter & empty --> ready{"两站所有账号均已处理？"}
  ready -->|否| export
  ready -->|是| merge["按发文序列号合并去重<br/>缺序列号时使用申请号、来文名称和发文日"]
  merge --> file["生成一份并集 XLSX<br/>页面最多预览 200 行"]
  class start,large,sme,export,inline,filter,merge pmStep
  class result,ready pmDecision
  class empty pmWarning
  class file pmSuccess
  class stop pmStop
```

## 步骤 3 · 双系统并行处理

两套系统先并行导出核对清单。一边导出失败时，保存另一边的清单，步骤 4–6 等待续办。两套清单齐备并可匹配后才下载并集、并行执行步骤 4–5。两边分析完成后才进入导入复核。

刷新工作台后，确认两套 EASY 的站点和登录账号即可恢复批次进度、最近的运行记录和已生成的并集预览。续办从未完成的阶段继续，已经完成并保存的删除和分析阶段会直接跳过。写入回执仍由 WAL 单独核验。

删除回执不明确时，工作流沿用原筛选条件，只读回查实际命中的收文账号。旧批次缺少命中账号时会核验原批次所选账号。续办先核验 WAL 保存的目标，取得完整回查结果后才确认目标已离开本批列表。

回查期间，各系统的运行记录会显示当前收文账号序号、查询范围、页码和耗时。如果一页还在等待 EASY 响应，每 15 秒更新一次等待时间。步骤 5 等待旧删除回执时，同样显示这段回查进度。

步骤 3 标题旁可设置队列空闲等待和失败后新窗口补跑。队列等待默认 10 分钟，可选 5、10 或 20 分钟，先立即查询，随后约每 30 秒核验一次。步骤 5 提交前回查逐条状态，已明确成功的官文直接记账，只有剩余目标进入 EASY 队列。每轮补跑在一个新的 EASY 标签页里批量处理仍明确失败的记录，默认每条最多补跑五次，可选关闭或 1–10 次，已用次数由 WAL 跨续办保留。回执不明的目标继续隔离，历史成功与明确失败分别计数。导入可用原站「已完成」清单回查确认，重新匹配由 WAL 逐条核验。批次存在待处理记录时可「复核待处理记录」，也可用「重新办」从步骤 1 重新查询并核对，已确认的写入仍会跳过。

### 步骤 4、5 · 删除与二次分析

```mermaid
flowchart TD
  start["两套核对清单已齐备"] --> parallel["各站执行下列步骤<br/>按每页 200 条读取，写入每批最多 50 条"]
  parallel --> step4["步骤 4 · GetUnProcessTzsList<br/>按账号查待下载记录"]
  step4 --> candidate{"存在申请号以 PCT/ 开头且有 fid 的行？"}
  candidate -->|有| remove["按 fid 去重<br/>DeleteOaInfoByFids 分批删除"]
  candidate -->|无| step5
  remove --> step5["步骤 5 · GetReplayTzsList<br/>按账号读已导入和未导入的记录"]
  step5 --> hasRows{"本站是否查到可分析的 fid？"}
  hasRows -->|有| analyze["按账号和 fid 去重<br/>每个账号一次提交剩余官文"]
  hasRows -->|无| step6
  analyze --> poll{"ProcessTzsListStatus 的回执"}
  poll -->|处理中且轮询有余量| poll
  poll -->|完成| sync["每 50 条调用 GetReaplyTzsStatus 核验回执<br/>大批次行状态未齐时继续只读回查"]
  poll -->|上限后原站仍在处理| background["记录原站已受理<br/>尝试回查，逐行结果可能仍在更新"]
  poll -->|业务失败或需要登录| stop["停止该系统的后续步骤"]
  sync & background --> more{"还有分析批次？"}
  more -->|有| analyze
  more -->|无| step6["等待两站分析完成<br/>进入步骤 6 导入复核"]
  remove -->|失败或回执待核对| stop
  class start,parallel,step4,remove,step5,analyze,sync pmStep
  class candidate,hasRows,poll,more pmDecision
  class background pmWarning
  class step6 pmSuccess
  class stop pmStop
```

### 步骤 6 两轮导入

每轮先重新获取两站核对清单和待导入列表，仅核对本批次原始范围。发文序列号优先，序列号缺失时用申请号、来文名称、官方发文日匹配。任一站显示已导入、状态不明或身份冲突的官文均跳过。两套待导入列表中恰好只有一条有效的本地案件记录才能分配导入，已经确定的归属不能在续办或第二轮切换。无我方文号且经案件库核验在本站无对应案件的非本系统记录直接跳过，不触发无效重新匹配，也不阻塞批次完成。导入前检查提示涉及的目标暂缓处理。

每笔导入先落账，收到确认成功的回执后才标记完成。第二轮跳过已确认的官文，即使其仍出现在原站列表。若回执待核验且原目标无法确认，批次暂停。

```mermaid
flowchart TD
  start["两站分析完成，进入第 1 轮"] --> step6["复核两站最新导出和 SearchNotice<br/>status=0，仅取未处理记录"]
  step6 --> valid["按双系统核对确定唯一归属<br/>跳过已确认、匹配冲突和无我方文号的行"]
  valid --> eligible{"本轮有有效的导入目标？"}
  eligible -->|无| round
  eligible -->|有| branch{"结案行命中只导文件规则？"}
  branch -->|是| closed["ImportCloseCase 分批导入文件"]
  branch -->|否| normal["其余有效行先 CheckImportNotice<br/>再执行 ImportNotice"]
  closed -->|还有普通导入目标| normal
  closed -->|无剩余目标| round
  normal --> round{"当前轮已结束"}
  round -->|第 1 轮结束| next["进入第 2 轮"]
  next --> step6
  round -->|第 2 轮结束| finish["本站管道结束"]
  closed & normal -->|失败或回执待核对| stop["停止该系统的后续步骤"]
  class start,step6,valid,closed,normal,next pmStep
  class eligible,branch,round pmDecision
  class finish pmSuccess
  class stop pmStop
```

- **步骤 2 · 导出「来文二次下载」未导入并集清单**
   - 大客户与中小客户系统并行工作，按用户勾选的收文账号依次导出「来文二次下载」核对清单 Excel（不刷屏下载原始单账号文件）。
   - 自动解析每个清单，筛选「是否导入系统」为**未导入**的记录，将两系统结果按发文序列号（无序列号时按申请号+来文名称+发文日）去重取并集。Excel 和页面预览同时显示来源系统的导入状态及双系统核对结果。
- **步骤 3 · 双系统并行处理（大客户 ∥ 中小客户）**
   - 双系统核对清单齐备才允许写入，单系统内部依次遍历所有勾选的收文账号。
   - **步骤 4 · 来文下载删 `PCT/`**：按「来文下载」查询条件全量拉取列表，筛选申请号以 `PCT/` 开头的记录并批量删除，避免旧待下载记录阻塞。
   - **步骤 5 · 来文二次下载全量分析**：按「来文二次下载」查询条件全量拉取列表，提交已导入和未导入记录进行分析。轮询到上限时原站可能仍在后台处理，逐行结果以回查状态为准。
   - **步骤 6 · 两轮导入来文**：每轮复核两套清单和待导入列表，按唯一归属导入。第二轮仅处理本批次中仍符合条件且未确认导入的记录。

## 参数说明

- **收文账号（多选）**：将原站下拉框升级为复选框列表，自动合并大小客户系统的 CPC 账号，执行时依次遍历所有勾选项。
- **「来文二次下载」与「来文下载」查询条件**：支持申请类型（默认 `PCT国际阶段`）、发文日期起止（可选同步）、申请号、发明创造名称、来文名称、发文序号、下载状态等。
- **「导入来文」查询条件**：支持官方发文日、下载日期、来文分析日期、申请号、我方文号（含模糊查询）、申请类型、来文类型及全部高级筛选条件；大客户字典选项在发往中小客户时会自动按名称匹配对应的中小客户字典项。

## 4. 刷新恢复与安全续办

```mermaid
flowchart TD
  reopen["刷新工作台，两套原 EASY 账号重新就绪"] --> read["读取上次批次、双通道阶段与计数"]
  read --> saved{"批次状态"}
  saved -->|已完成| done["保留完成结果，允许新建批次"]
  saved -->|未完成| paused["原先执行中的阶段显示已暂停"]
  paused --> confirm["用户确认续办，沿用原批次 ID 和条件"]
  confirm --> available{"上次清单下载已进入派发阶段？"}
  available -->|否| export["按原条件执行清单导出"]
  available -->|是| fetch["重新查询本站业务目标"]
  export --> fetch
  fetch --> outcome{"本站 WAL 中的目标状态"}
  outcome -->|本批已确认| skip["跳过已确认目标"]
  outcome -->|无待核对写入且目标尚未确认| write["先写 WAL 意图，再向 EASY 派发"]
  outcome -->|上次写入回执不明确| stop["停止派发，先在对应 EASY 核对"]
  write -->|回执符合要求| record["记录回执和阶段计数"]
  write -->|回执不明确| stop
  skip & record --> next["继续处理剩余目标"]
  class reopen,read,confirm,export,fetch,write,next pmStep
  class saved,available,outcome pmDecision
  class done,skip,record pmSuccess
  class paused pmWarning
  class stop pmStop
```

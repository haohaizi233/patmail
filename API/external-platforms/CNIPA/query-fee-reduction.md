# CNIPA 费减备案公共查询接口说明（专利事务服务 `zlswfw`）

> **实测日期**：2026-12-31（原生只读 CDP 实测 `LIVE_VERIFIED`）  
> **安全边界**：本模块仅接入**只读公共查询接口** `/zlswfw/fjba/fjbagzcx/list`，严禁调用任何新增、修改、提交、删除或上传类费减备案写接口。所有样例数据均已脱敏。

## 1. 微前端拓扑与前端 JS 定位

通过 `interactive.cponline.cnipa.gov.cn` 调用 `GET https://api.cponline.cnipa.gov.cn/current/menus` 解析 `result.apps` 与菜单树得到：

| 项 | 值 |
| --- | --- |
| 宿主页面 | `https://interactive.cponline.cnipa.gov.cn/` |
| 微应用名称 / `activeRule` | `专利事务服务`（`public-app-zlswfw`） / `/public-app-zlswfw` |
| 微应用真实入口 | `https://cpservice.cponline.cnipa.gov.cn/` |
| 功能路由 | `/public-app-zlswfw/feijianbeian/feijianbaggcx`（费减备案公共查询） |
| 宿主路由 Chunk | `https://interactive.cponline.cnipa.gov.cn/js/chunk-50c8ccda.9fa52776.js`（开发态占位 `http://localhost:9004/`，生产态由 `/current/menus` 下发） |
| 子应用入口 JS | `https://cpservice.cponline.cnipa.gov.cn/js/app.4b380f0d.js` |
| 页面与 API Chunk | `https://cpservice.cponline.cnipa.gov.cn/js/chunk-0ba7e93f.8cb50102.js` |
| Vue 组件模块 / API 表模块 | module `2ba2`（`name: "feijianbaggcx"`） / module `37296` |

> 同属 `/current/menus` `result.apps` 的其余微应用入口（供排查参照）：
> - `我的办公桌` / `国家申请` / `通知书办理` / `手续办理` / `意见陈述/补正` → `https://cn.cponline.cnipa.gov.cn/`
> - `缴费服务` → `https://fee.cponline.cnipa.gov.cn/`（`/public-app-zljffw`）
> - `复审无效办理` → `https://prai.cponline.cnipa.gov.cn/`（`/public-app-zxsq-fswx/fswx`）
> - `PCT国际申请` / `外观设计国际申请` → `https://pct.cponline.cnipa.gov.cn/`

## 2. 费减备案公共查询接口（`LIVE_VERIFIED`）

- **URL**：`POST https://api.cponline.cnipa.gov.cn/zlswfw/fjba/fjbagzcx/list`
- **鉴权**：`credentials: 'include'` + 请求头 `Authorization: <public-token>`（取自 `sessionStorage['public-token']`，JSON 字符串去引号）
- **Content-Type**：`application/json;charset=utf-8`

### 请求体

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `beianrmc` | string | 是 | 备案人名称（前端校验必填） |
| `zhengjianhm` | string | 是 | 备案证件号码 / 统一社会信用代码（前端校验必填） |
| `current` | number | 否 | 页码，从 `1` 开始 |
| `size` | number | 否 | 每页条数（PatMail 使用 `20`–`50`） |

```json
{
  "beianrmc": "示例申请人有限公司",
  "zhengjianhm": "91000000000000000X",
  "current": 1,
  "size": 20
}
```

### 响应体（脱敏样例见 [fixtures/zlswfw-fjbagzcx-live.json](fixtures/zlswfw-fjbagzcx-live.json)）

顶层：`code`（业务成功为 `200`）、`message`、`result: { records, total, size, current }`、`timestamp`。

`result.records[]` 关键字段与表二导表映射：

| 原站字段 | 类型 | 示例（脱敏） | 含义 | 表二对应列 |
| --- | --- | --- | --- | --- |
| `beianrmc` | string | `示例申请人有限公司` | 备案人名称 | `备案人名称` |
| `zhengjianhm` | string | `91000000000000000X` | 备案证件号 | `备案证件号码` |
| `zhengjianlx_` | string | `统一社会信用代码` | 备案证件类型 | 明细列 |
| `beianlx_` | string | `新备案` / `重新备案` | 业务类型 | 明细列 |
| `beianrlx_` | string | `企业` | 备案人类型 | 明细列 |
| `beianrq` | string | `2026-10-13` | 备案日期 | `备案日期` |
| `beiannd` | string | `2026` | 备案年度 | `备案年度` |
| `beianyxr` | string | `20261231` / `""` | 备案有效日（未通过为空） | `备案有效日` |
| `beianzt_` | string | `备案通过` / `备案不通过` | 备案状态文本 | `备案状态` |
| `beianzt` | number | `1`（通过）/ `2`（不通过） | 备案状态码 | — |

## 3. `chunk-0ba7e93f`（module `37296`）全部已发现端点分级

| 导出键 | 路径 | 读写属性 | PatMail 策略 |
| --- | --- | --- | --- |
| `i` | `/zlswfw/fjba/fjbagzcx/list` | **只读（公共查询）** | **已接入（`queryFeeReductionFiling`）** |
| `j` | `/zlswfw/fjba/get_userInfo` | 只读 | `STATIC_VERIFIED`（未启用） |
| `g` | `/zlswfw/fjba/fjbagl/list` | 只读（个人备案管理列表） | `STATIC_VERIFIED`（未启用） |
| `k` | `/zlswfw/fjba/fjbagl/by/id` | 只读 | `STATIC_VERIFIED`（未启用） |
| `f` | `/zlswfw/fjba/bgls/list` | 只读（变更历史） | `STATIC_VERIFIED`（未启用） |
| `e` | `/zlswfw/fjba/file/get/filelist` | 只读 | `STATIC_VERIFIED`（未启用） |
| `l` | `/zlswfw/fjba/wjxx/get/by-id` | 只读 | `STATIC_VERIFIED`（未启用） |
| `h` | `/zlswfw/fjba/yuzhipz/get` | 只读 | `STATIC_VERIFIED`（未启用） |
| `d` | `/zlswfw/fjba/fjbagl/delete` | **写（删除）** | `UNSUPPORTED`（严禁调用） |
| `n` | `/zlswfw/fjba/fjbagl/add` | **写（新增）** | `UNSUPPORTED`（严禁调用） |
| `p` | `/zlswfw/fjba/fjbagl/update` | **写（修改）** | `UNSUPPORTED`（严禁调用） |
| `o` | `/zlswfw/fjba/fjbagl/submit` | **写（提交）** | `UNSUPPORTED`（严禁调用） |
| `r` | `/zlswfw/fjba/xzba/update` | **写（续展备案）** | `UNSUPPORTED`（严禁调用） |
| `b` | `/zlswfw/fjba/cxba/update` | **写（重新备案）** | `UNSUPPORTED`（严禁调用） |
| `a` | `/zlswfw/fjba/babg/update` | **写（备案变更）** | `UNSUPPORTED`（严禁调用） |
| `q` | `/zlswfw/fjba/file/uploadfjba` | **写（上传附件）** | `UNSUPPORTED`（严禁调用） |
| `c` | `/zlswfw/fjba/remove` | **写（移除）** | `UNSUPPORTED`（严禁调用） |
| `m` | `/zlswfw/fjba/fjbagl/rename` | **写（重命名）** | `UNSUPPORTED`（严禁调用） |

## 4. Annuity-R 分页、校验与恢复语义（2026-12-31）

- 费减备案查询由可测试任务服务 `src/annuity/fee-reduction-runner.ts` 执行，按 `ownerScope` 本地隔离并支持 24h TTL 持久化与一键清除。
- 默认 `size=50`、`maxPages=20` 循环翻页至 `uniqueRows >= total`（无可靠 `total` 时采用受控 continuation：`records.length < size` 结束）；遇坏行、`total>0` 但有效记录为 0、重复页签名、`total` 漂移或到达页上限时，覆盖状态标为 `PARTIAL`（绝不输出 `no_record`）。
- 首页、翻页与重试统一经过共享 `cnipa:interactive` 令牌桶调度，无损透传 `Retry-After`（delta-seconds 与 HTTP-date）。
- 操作语义严格分离：新建任务、继续查询（仅 `pendingKeys`）、重试失败项（仅将失败/未知/部分项移回 `pendingKeys`，保留原未执行项）、暂停、取消（保留已核验结果，状态非整批成功）。
